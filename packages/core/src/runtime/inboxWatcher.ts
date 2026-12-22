import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import type { IncomingAttachment, IncomingEvent } from '../context/incomingContent.js'
import { getLogger } from '../logger.js'

export type InboundInterceptor = (event: IncomingEvent) => boolean

/**
 * Read-only listener for events that were actually queued into this watcher.
 * Observers never see an event an interceptor claimed (for example a message
 * routed to a sprite), and their failures never disturb inbound delivery.
 */
export type InboundObserver = (event: IncomingEvent) => void

export interface InboxWatcherOptions {
  /**
   * Directory polled for dropped files: `.md` files become inbound messages,
   * images / PDFs and any other file become attachments. Omitted: the watcher
   * is a pure in-memory queue.
   */
  inboxDir?: string
  /** Seconds between two polls (Python default: 2). */
  pollIntervalSeconds?: number
  /**
   * Data directory that receives a copy of every attachment
   * (`<dataDir>/attachments`). Defaults to the parent of `inboxDir`, which is
   * Python's layout (`Path(inbox_dir).parent / "attachments"`).
   */
  dataDir?: string
  /**
   * Reported for a file that could not be processed. The file is retried on
   * every poll, so its failure is reported once while it stays.
   */
  onPollError?: (error: unknown, filePath: string) => void
}

const DEFAULT_POLL_INTERVAL_SECONDS = 2

const log = getLogger('core.inboxWatcher')

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])
const PDF_EXTENSIONS = new Set(['.pdf'])

const MEDIA_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'text/xml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.sh': 'text/x-sh',
}

/** Sender encoded in a dropped file name: `<date>_<time>_<sender>.<ext>`. */
export function extractInboxSender(stem: string): string {
  const parts = stem.split('_')
  return parts.length >= 3 ? parts.slice(2).join('_') || 'unknown' : 'unknown'
}

/**
 * Event-driven inbound queue matching Python's `InboxWatcher`:
 * - Supports interceptors (e.g. participant-bound bubbles)
 * - Supports event cancellation by `event_id`
 * - Supports event-driven wakeups for resting/sleeping `AgentLoop`
 * - Optionally polls a drop directory (`data/inbox`) for messages and files
 */
export class InboxWatcher {
  private readonly queue: IncomingEvent[] = []
  private interceptors: InboundInterceptor[] = []
  private observers: InboundObserver[] = []
  private messageSignaled = false
  private readonly waiters = new Set<() => void>()

  private readonly inboxDir: string | null
  private readonly processedDir: string
  private readonly attachmentsDir: string
  private pollIntervalSeconds: number
  private pollTimer: NodeJS.Timeout | null = null
  private readonly onPollError: ((error: unknown, filePath: string) => void) | null
  /** Files whose failure was reported; one that stays is not reported on every poll. */
  private readonly reportedFailures = new Set<string>()

  constructor(options: InboxWatcherOptions = {}) {
    const inboxDir = options.inboxDir?.trim()
    this.inboxDir = inboxDir ? path.resolve(inboxDir) : null
    this.processedDir = this.inboxDir ? path.join(this.inboxDir, 'processed') : ''
    const dataDir = options.dataDir?.trim()
    this.attachmentsDir = this.inboxDir
      ? path.join(dataDir ? path.resolve(dataDir) : path.dirname(this.inboxDir), 'attachments')
      : ''
    const interval = options.pollIntervalSeconds
    this.pollIntervalSeconds =
      typeof interval === 'number' && Number.isFinite(interval) && interval > 0
        ? interval
        : DEFAULT_POLL_INTERVAL_SECONDS
    this.onPollError = options.onPollError ?? null
  }

  setInterceptor(interceptor: InboundInterceptor | null): void {
    this.interceptors = interceptor ? [interceptor] : []
  }

  addInterceptor(interceptor: InboundInterceptor): void {
    this.interceptors.push(interceptor)
  }

  /**
   * Subscribes to every event queued by this watcher and returns an
   * unsubscribe callback. Observers are notified only after all interceptors
   * let the event through, so a message handed to a sprite is observed by that
   * sprite's watcher only.
   */
  addObserver(observer: InboundObserver): () => void {
    this.observers.push(observer)
    return () => {
      const index = this.observers.indexOf(observer)
      if (index >= 0) this.observers.splice(index, 1)
    }
  }

  private notifyObservers(event: IncomingEvent): void {
    for (const observer of [...this.observers]) {
      try {
        observer(event)
      } catch (err) {
        // An observer must never break inbound delivery.
        log.warn('Inbound observer failed:', err)
      }
    }
  }

  private enqueue(event: IncomingEvent): string {
    const normalized: IncomingEvent = {
      ...event,
      event_id: event.event_id ?? randomBytes(8).toString('hex'),
      timestamp: event.timestamp ?? new Date().toISOString(),
    }
    this.queue.push(normalized)
    this.notifyObservers(normalized)
    return normalized.event_id as string
  }

  push(event: IncomingEvent, options: { wake?: boolean } = {}): string {
    const eventId = event.event_id ?? randomBytes(8).toString('hex')
    const normalized: IncomingEvent = {
      ...event,
      event_id: eventId,
      timestamp: event.timestamp ?? new Date().toISOString(),
    }
    for (const interceptor of this.interceptors) {
      if (interceptor(normalized)) {
        return eventId
      }
    }
    this.queue.push(normalized)
    this.notifyObservers(normalized)
    if (options.wake !== false) {
      this.wake()
    }
    return eventId
  }

  /** Directory being polled, or `null` while the watcher is a memory queue only. */
  get pollingDirectory(): string | null {
    return this.inboxDir
  }

  /** Directory that receives a copy of every dropped attachment. */
  get attachmentsDirectory(): string | null {
    return this.inboxDir ? this.attachmentsDir : null
  }

  get isPolling(): boolean {
    return this.pollTimer !== null
  }

  get pollInterval(): number {
    return this.pollIntervalSeconds
  }

  /** Changes the poll interval; applies to the next tick of a running poller. */
  setPollInterval(seconds: number): void {
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      this.pollIntervalSeconds = seconds
      if (this.pollTimer) {
        this.stop()
        this.start()
      }
    }
  }

  /**
   * Starts polling the drop directory: one poll right away, then every
   * `pollIntervalSeconds`. A no-op without `inboxDir`. The timer never keeps
   * the process alive on its own.
   */
  start(): void {
    if (!this.inboxDir || this.pollTimer) return
    mkdirSync(this.inboxDir, { recursive: true })
    mkdirSync(this.processedDir, { recursive: true })
    mkdirSync(this.attachmentsDir, { recursive: true })
    log.info(`InboxWatcher started, polling ${this.inboxDir}`)
    this.poll()
    const intervalMs = Math.max(50, Math.trunc(this.pollIntervalSeconds * 1000))
    this.pollTimer = setInterval(() => {
      this.poll()
    }, intervalMs)
    this.pollTimer.unref?.()
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
      log.info('InboxWatcher stopped')
    }
  }

  /**
   * Processes every file currently in the drop directory (sorted by name) and
   * returns how many were consumed. A file that cannot be processed is left in
   * place, so the next poll tries again.
   *
   * - `<date>_<time>_<sender>.md` becomes an inbound message from `<sender>`,
   *   then is moved to `<inboxDir>/processed/`. An empty file is deleted.
   * - Images and PDFs become attachments carrying their base64 content; any
   *   other file becomes an attachment without content. The file is copied to
   *   the attachments directory and removed from the inbox.
   */
  poll(): number {
    if (!this.inboxDir || !existsSync(this.inboxDir)) return 0
    let names: string[]
    try {
      names = readdirSync(this.inboxDir).sort()
      // Someone may have removed them since start().
      mkdirSync(this.processedDir, { recursive: true })
      mkdirSync(this.attachmentsDir, { recursive: true })
    } catch {
      return 0
    }
    let processed = 0
    for (const name of names) {
      if (name === '.gitkeep') continue
      const filePath = path.join(this.inboxDir, name)
      try {
        if (!statSync(filePath).isFile()) continue
        const suffix = path.extname(name).toLowerCase()
        if (suffix === '.md') {
          if (this.processMarkdown(filePath, name)) processed += 1
        } else {
          this.processAttachment(
            filePath,
            name,
            IMAGE_EXTENSIONS.has(suffix) || PDF_EXTENSIONS.has(suffix),
          )
          processed += 1
        }
      } catch (err) {
        // Every poll retries the file, so its failure is said once while it stays.
        if (!this.reportedFailures.has(filePath)) {
          this.reportedFailures.add(filePath)
          this.onPollError?.(err, filePath)
        }
      }
    }
    // A file that was fixed or taken away is reported again if it fails anew.
    for (const reported of this.reportedFailures) {
      if (!names.includes(path.basename(reported))) this.reportedFailures.delete(reported)
    }
    return processed
  }

  /** `false` for an empty file, which is deleted without producing an event. */
  private processMarkdown(filePath: string, name: string): boolean {
    const content = readFileSync(filePath, 'utf8').trim()
    if (!content) {
      rmSync(filePath, { force: true })
      return false
    }
    // Move first: if that fails nothing was queued, so the retry on the next
    // poll cannot deliver the message twice.
    renameSync(filePath, path.join(this.processedDir, name))
    const senderId = extractInboxSender(path.basename(name, path.extname(name)))
    this.push({
      participant_id: senderId,
      content,
      source: 'file',
    })
    log.debug(`Inbox: received message from ${senderId}`)
    return true
  }

  private processAttachment(filePath: string, name: string, withData: boolean): void {
    const suffix = path.extname(name).toLowerCase()
    const mediaType = MEDIA_TYPES[suffix] ?? 'application/octet-stream'
    const data = withData ? readFileSync(filePath).toString('base64') : null
    const savedPath = path.join(
      this.attachmentsDir,
      `${randomBytes(9).toString('base64url')}_${name}`,
    )
    copyFileSync(filePath, savedPath)
    rmSync(filePath, { force: true })
    const attachment: IncomingAttachment = {
      filename: name,
      media_type: mediaType,
      saved_path: savedPath,
      data,
    }
    // Attachments always go to the main loop; interceptors only route text.
    const senderId = extractInboxSender(path.basename(name, suffix))
    this.enqueue({
      participant_id: senderId,
      content: '',
      source: 'file',
      attachments: [attachment],
    })
    this.wake()
    log.debug(`Inbox: received ${withData ? '' : 'file '}attachment ${name} from ${senderId}`)
  }

  cancel(eventId: string): boolean {
    const idx = this.queue.findIndex((e) => e.event_id === eventId)
    if (idx < 0) return false
    this.queue.splice(idx, 1)
    if (this.queue.length === 0) {
      this.messageSignaled = false
    }
    return true
  }

  getPending(): IncomingEvent[] {
    if (this.queue.length === 0) {
      this.messageSignaled = false
      return []
    }
    const items = this.queue.splice(0, this.queue.length)
    this.messageSignaled = false
    return items
  }

  requeueFront(events: IncomingEvent[]): void {
    if (events.length === 0) return
    this.queue.unshift(...events)
    this.messageSignaled = true
  }

  get size(): number {
    return this.queue.length
  }

  wake(): void {
    this.messageSignaled = true
    for (const resolve of [...this.waiters]) {
      this.waiters.delete(resolve)
      resolve()
    }
  }

  clearSignal(): void {
    if (this.queue.length === 0) {
      this.messageSignaled = false
    }
  }

  /**
   * Waits until `wake()` is called, ignoring events queued without a wake
   * signal (Python `message_event.wait()` without a timeout). Resolves when
   * `signal` aborts.
   */
  waitForSignal(signal?: AbortSignal): Promise<void> {
    if (this.messageSignaled) {
      this.messageSignaled = false
      return Promise.resolve()
    }
    if (signal?.aborted) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        this.waiters.delete(onWake)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onWake = () => finish()
      const onAbort = () => finish()
      this.waiters.add(onWake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Waits until a message arrives or `wake()` is called, or until `timeoutMs`
   * elapses / `signal` aborts. Returns `true` if woken by an event, `false` on
   * timeout or abort.
   */
  waitForMessage(timeoutMs?: number, signal?: AbortSignal): Promise<boolean> {
    if (this.messageSignaled || this.queue.length > 0) {
      this.messageSignaled = false
      return Promise.resolve(true)
    }
    if (signal?.aborted) {
      return Promise.resolve(false)
    }

    return new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | null = null
      let settled = false

      const finish = (woken: boolean) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.waiters.delete(onWake)
        signal?.removeEventListener('abort', onAbort)
        if (woken && this.queue.length === 0) {
          this.messageSignaled = false
        }
        resolve(woken)
      }

      const onWake = () => finish(true)
      const onAbort = () => finish(false)

      this.waiters.add(onWake)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined && timeoutMs >= 0) {
        timer = setTimeout(() => finish(false), timeoutMs)
      }
    })
  }
}
