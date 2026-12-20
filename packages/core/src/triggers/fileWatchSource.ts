import {
  closeSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import path from 'node:path'
import type { FileTriggerEvent, TriggerRecord } from '@coworker/contracts'
import { getLogger } from '../logger.js'
import { truncateTriggerContext } from './policy.js'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'
import {
  DEFAULT_FILE_TRIGGER_EVENTS,
  isDeniedWorkspaceWatchPath,
  resolveWorkspaceWatchPath,
  validateSafeRegex,
  type TriggerSpecValidationOptions,
} from './validation.js'

const log = getLogger('core.triggers.fileWatch')

type FileRecord = TriggerRecordOf<'file'>

/** The most content a `content_pattern` inspection reads from one file. */
export const FILE_WATCH_CONTENT_LIMIT_BYTES = 256 * 1024

/** Coalescing window used when the record's policy does not set `debounce_ms`. */
export const DEFAULT_FILE_WATCH_DEBOUNCE_MS = 300

/** Longest matched-line excerpt placed in a trigger candidate's context. */
const EXCERPT_MAX_CHARS = 300

interface FileSnapshot {
  exists: boolean
  isDirectory: boolean
  mtimeMs: number
  size: number
}

interface PathSubscription {
  recordId: string
  targetPath: string
  events: ReadonlySet<FileTriggerEvent>
  pattern: string | null
  regex: RegExp | null
  debounceMs: number
  signature: string
  watcher: FSWatcher | null
  watchDir: string | null
  mode: 'file' | 'dir' | 'missing'
  snapshots: Map<string, FileSnapshot>
}

interface PendingEvent {
  subscription: PathSubscription
  filePath: string
  change: FileTriggerEvent
  timer: NodeJS.Timeout | null
}

export interface FileWatchTriggerSourceOptions {
  /** Root used to resolve relative watched paths and, unless advisory, enforce a boundary. */
  workspaceRoot: string
  sink: TriggerCandidateSink
  /** Let watched paths and `..` leave the workspace; the root is then only a base. */
  allowOutsideWorkspace?: boolean
  /** Additional paths this runtime must not observe. */
  blockedPaths?: readonly string[]
  /** Runtime data directory, used to recognize self-triggering state files. */
  dataDir?: string
  /** Runtime log directories that must never be watched. */
  logsDirs?: readonly string[]
  /** Changes the default debounce for records without `policy.debounce_ms`. */
  defaultDebounceMs?: number
}

function isWithinPath(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (relative === '') return true
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function statSnapshot(filePath: string): FileSnapshot | null {
  try {
    const stats = statSync(filePath)
    return {
      exists: true,
      isDirectory: stats.isDirectory(),
      mtimeMs: stats.mtimeMs,
      size: stats.size,
    }
  } catch {
    return null
  }
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
  return (
    left.isDirectory === right.isDirectory &&
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size
  )
}

/**
 * Nearest existing directory at or above `start`. It stays below `root` unless
 * outside-workspace watching is enabled for an advisory workspace.
 */
function nearestExistingDirectory(
  start: string,
  root: string,
  allowOutsideWorkspace = false,
): string | null {
  let current = start
  for (;;) {
    if (allowOutsideWorkspace || isWithinPath(root, current)) {
      const snapshot = statSnapshot(current)
      if (snapshot?.exists && snapshot.isDirectory) return current
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  const rootSnapshot = statSnapshot(root)
  return rootSnapshot?.exists && rootSnapshot.isDirectory ? root : null
}

/** Reads at most {@link FILE_WATCH_CONTENT_LIMIT_BYTES}; `null` for binary files. */
function readTextPrefix(filePath: string): string | null {
  let descriptor: number | null = null
  try {
    descriptor = openSync(filePath, 'r')
    const buffer = Buffer.alloc(FILE_WATCH_CONTENT_LIMIT_BYTES)
    const read = readSync(descriptor, buffer, 0, FILE_WATCH_CONTENT_LIMIT_BYTES, 0)
    const bytes = buffer.subarray(0, read)
    // A regular file with a NUL byte in its prefix is treated as binary.
    if (bytes.includes(0)) return null
    return bytes.toString('utf8')
  } catch {
    return null
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor)
      } catch {
        // The file may have been replaced between open and close.
      }
    }
  }
}

/**
 * Matches `content` and returns a compact excerpt of the matched line, or
 * `null` when the pattern does not match.
 */
function matchContent(content: string, pattern: string, regex: RegExp | null): string | null {
  let index: number
  let length: number
  if (regex) {
    const match = regex.exec(content)
    if (!match) return null
    index = match.index
    length = Math.max(1, match[0].length)
  } else {
    index = content.toLowerCase().indexOf(pattern.toLowerCase())
    if (index < 0) return null
    length = Math.max(1, pattern.length)
  }

  const lineStart = content.lastIndexOf('\n', index) + 1
  const lineEndBreak = content.indexOf('\n', index + length)
  const lineEnd = lineEndBreak < 0 ? content.length : lineEndBreak
  const line = content.slice(lineStart, lineEnd).trim()
  if (line.length <= EXCERPT_MAX_CHARS) return line

  const relative = Math.max(0, index - lineStart)
  const from = Math.max(0, relative - 80)
  const snippet = line.slice(from, from + EXCERPT_MAX_CHARS)
  return `${from > 0 ? '…' : ''}${snippet}${from + EXCERPT_MAX_CHARS < line.length ? '…' : ''}`
}

/**
 * Watches workspace paths for `file` triggers.
 *
 * `fs.watch` reports raw `rename`/`change` hints whose meaning differs across
 * platforms, so every event is compared against a small stat snapshot to
 * classify it as `create`, `modify`, or `delete`. A target that does not exist
 * yet is observed through its nearest existing ancestor, and a target that
 * appears switches the watcher onto its own parent (or itself for a directory).
 * Bursty events are coalesced per `(record, file)` before a candidate is sent.
 */
export class FileWatchTriggerSource implements TriggerSource<'file'> {
  readonly kind = 'file' as const

  private readonly workspaceRoot: string
  private readonly sink: TriggerCandidateSink
  private readonly validationOptions: TriggerSpecValidationOptions
  private readonly defaultDebounceMs: number
  private readonly subscriptions = new Map<string, PathSubscription>()
  private readonly pending = new Map<string, PendingEvent>()
  private records: TriggerRecord[] = []
  private started = false

  constructor(options: FileWatchTriggerSourceOptions)
  constructor(
    workspaceRoot: string,
    sink: TriggerCandidateSink,
    options?: Omit<FileWatchTriggerSourceOptions, 'workspaceRoot' | 'sink'>,
  )
  constructor(
    optionsOrRoot: FileWatchTriggerSourceOptions | string,
    maybeSink?: TriggerCandidateSink,
    maybeOptions: Omit<FileWatchTriggerSourceOptions, 'workspaceRoot' | 'sink'> = {},
  ) {
    const options: FileWatchTriggerSourceOptions =
      typeof optionsOrRoot === 'string'
        ? { ...maybeOptions, workspaceRoot: optionsOrRoot, sink: maybeSink as TriggerCandidateSink }
        : optionsOrRoot
    if (!options.sink) {
      throw new Error('FileWatchTriggerSource requires a TriggerCandidateSink')
    }
    this.workspaceRoot = path.resolve(options.workspaceRoot)
    this.sink = options.sink
    this.validationOptions = {
      workspaceRoot: this.workspaceRoot,
      allowOutsideWorkspace: options.allowOutsideWorkspace,
      blockedPaths: options.blockedPaths,
      dataDir: options.dataDir,
      logsDirs: options.logsDirs,
    }
    this.defaultDebounceMs =
      typeof options.defaultDebounceMs === 'number' && Number.isFinite(options.defaultDebounceMs)
        ? Math.max(0, Math.trunc(options.defaultDebounceMs))
        : DEFAULT_FILE_WATCH_DEBOUNCE_MS
  }

  sync(records: readonly TriggerRecord[]): void {
    this.records = [...records]
    const desired = this.buildDesiredSubscriptions()

    for (const [key, subscription] of [...this.subscriptions]) {
      const next = desired.get(key)
      if (!next || next.signature !== subscription.signature) {
        this.removeSubscription(key)
      }
    }

    for (const [key, next] of desired) {
      if (this.subscriptions.has(key)) continue
      this.subscriptions.set(key, {
        ...next,
        watcher: null,
        watchDir: null,
        mode: 'missing',
        snapshots: new Map(),
      })
    }

    if (!this.started) return
    for (const subscription of this.subscriptions.values()) {
      if (!subscription.watcher) this.arm(subscription)
    }
  }

  start(): void {
    if (this.started) return
    this.started = true
    // Rebuild from the last synced records; `sync` while stopped only tracks them.
    this.sync(this.records)
  }

  stop(): void {
    this.started = false
    this.clearPendingTimers()
    for (const key of [...this.subscriptions.keys()]) {
      this.removeSubscription(key)
    }
    this.subscriptions.clear()
  }

  private buildDesiredSubscriptions(): Map<
    string,
    Omit<PathSubscription, 'watcher' | 'watchDir' | 'mode' | 'snapshots'>
  > {
    const desired = new Map<
      string,
      Omit<PathSubscription, 'watcher' | 'watchDir' | 'mode' | 'snapshots'>
    >()
    for (const record of this.records) {
      if (record.trigger.kind !== 'file' || record.state.status !== 'active') continue
      const trigger = record.trigger as FileRecord['trigger']
      const events: FileTriggerEvent[] =
        trigger.events && trigger.events.length > 0
          ? [...trigger.events]
          : [...DEFAULT_FILE_TRIGGER_EVENTS]
      const pattern = trigger.content_pattern?.trim() || null
      let regex: RegExp | null = null
      if (pattern && trigger.match_mode === 'regex') {
        try {
          regex = validateSafeRegex(pattern)
        } catch (err) {
          // A persisted unsafe pattern is inert instead of crashing the watcher.
          log.warn(`Ignoring unsafe file trigger pattern ${record.id}:`, err)
          continue
        }
      }
      const policyDebounce = record.policy.debounce_ms
      const debounceMs =
        policyDebounce === null || policyDebounce === undefined
          ? this.defaultDebounceMs
          : Math.max(0, Math.trunc(policyDebounce))
      const signature = JSON.stringify([
        [...events].sort(),
        pattern,
        trigger.match_mode ?? 'contains',
        debounceMs,
      ])
      for (const rawPath of trigger.paths) {
        let targetPath: string
        try {
          targetPath = resolveWorkspaceWatchPath(rawPath, this.validationOptions)
        } catch (err) {
          // Validation at creation time rejects these; a record restored from
          // an older file is skipped rather than crashing the runtime.
          log.warn(`Skipping invalid file trigger path on ${record.id}:`, err)
          continue
        }
        const key = `${record.id}\u0000${targetPath}`
        if (desired.has(key)) continue
        desired.set(key, {
          recordId: record.id,
          targetPath,
          events: new Set(events),
          pattern,
          regex,
          debounceMs,
          signature,
        })
      }
    }
    return desired
  }

  private arm(subscription: PathSubscription): void {
    this.closeWatcher(subscription)
    subscription.snapshots.clear()

    const targetSnapshot = statSnapshot(subscription.targetPath)
    let watchDir: string | null
    if (targetSnapshot?.exists) {
      if (targetSnapshot.isDirectory) {
        subscription.mode = 'dir'
        watchDir = subscription.targetPath
        this.snapshotDirectory(subscription, watchDir)
      } else {
        subscription.mode = 'file'
        watchDir = path.dirname(subscription.targetPath)
        subscription.snapshots.set(subscription.targetPath, targetSnapshot)
      }
    } else {
      subscription.mode = 'missing'
      watchDir = nearestExistingDirectory(
        path.dirname(subscription.targetPath),
        this.workspaceRoot,
        this.validationOptions.allowOutsideWorkspace,
      )
    }
    if (!watchDir) {
      log.warn(`No existing directory to watch for ${subscription.targetPath}`)
      return
    }
    subscription.watchDir = watchDir
    try {
      const watcher = watch(
        watchDir,
        { persistent: false },
        (_eventType: 'rename' | 'change', filename: string | null) => {
          this.handleRawEvent(subscription, filename)
        },
      )
      watcher.on('error', (err) => {
        log.warn(`File watcher failed for ${subscription.targetPath}:`, err)
        this.closeWatcher(subscription)
      })
      subscription.watcher = watcher
    } catch (err) {
      // A directory can disappear between the stat and the watch call.
      log.warn(`Failed to watch ${watchDir}:`, err)
      subscription.watcher = null
    }
  }

  private snapshotDirectory(subscription: PathSubscription, directory: string): void {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      return
    }
    for (const name of names) {
      const child = path.join(directory, name)
      const snapshot = statSnapshot(child)
      if (snapshot?.exists) subscription.snapshots.set(child, snapshot)
    }
  }

  private handleRawEvent(subscription: PathSubscription, filename: string | null): void {
    if (!this.started) return
    if (
      this.subscriptions.get(`${subscription.recordId}\u0000${subscription.targetPath}`) !==
      subscription
    ) {
      return
    }

    if (subscription.mode === 'missing') {
      const targetSnapshot = statSnapshot(subscription.targetPath)
      if (targetSnapshot?.exists) {
        this.classifyAndEmit(subscription, subscription.targetPath)
        // The target now exists: watch it (or its parent) directly so later
        // modifications are reported instead of just its creation.
        this.arm(subscription)
        return
      }
      const watchDir = nearestExistingDirectory(
        path.dirname(subscription.targetPath),
        this.workspaceRoot,
        this.validationOptions.allowOutsideWorkspace,
      )
      if (watchDir && watchDir !== subscription.watchDir) {
        this.arm(subscription)
      }
      return
    }

    if (subscription.mode === 'file') {
      this.classifyAndEmit(subscription, subscription.targetPath)
      return
    }

    // Directory target: a named event is a direct child; a nameless one means
    // the platform could not name the entry, so diff the whole directory.
    if (filename) {
      const child = path.join(subscription.watchDir ?? subscription.targetPath, filename)
      this.classifyAndEmit(subscription, child)
    } else {
      this.rescanDirectory(subscription)
    }

    if (!statSnapshot(subscription.targetPath)?.exists) {
      // The watched directory itself disappeared; fall back to its ancestor.
      this.arm(subscription)
    }
  }

  private rescanDirectory(subscription: PathSubscription): void {
    const directory = subscription.watchDir ?? subscription.targetPath
    const seen = new Set<string>()
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      names = []
    }
    for (const name of names) {
      const child = path.join(directory, name)
      seen.add(child)
      this.classifyAndEmit(subscription, child)
    }
    for (const known of [...subscription.snapshots.keys()]) {
      if (path.dirname(known) !== directory || seen.has(known)) continue
      this.classifyAndEmit(subscription, known)
    }
  }

  /**
   * Compares the current stat of `filePath` with the subscription's snapshot,
   * updates the snapshot, and schedules a debounced candidate when the
   * classified transition is one this record watches.
   */
  private classifyAndEmit(subscription: PathSubscription, filePath: string): void {
    if (isDeniedWorkspaceWatchPath(filePath, this.validationOptions)) return
    const before = subscription.snapshots.get(filePath)
    const after = statSnapshot(filePath)

    let change: FileTriggerEvent | null = null
    if (!before?.exists && after?.exists) {
      change = 'create'
    } else if (before?.exists && !after?.exists) {
      change = 'delete'
    } else if (before?.exists && after?.exists) {
      if (before.isDirectory !== after.isDirectory) {
        change = 'delete'
      } else if (!sameSnapshot(before, after)) {
        change = 'modify'
      }
    }

    if (!change) return
    if (after?.exists) subscription.snapshots.set(filePath, after)
    else subscription.snapshots.delete(filePath)
    if (!subscription.events.has(change)) return
    this.schedule(subscription, filePath, change)
  }

  private schedule(
    subscription: PathSubscription,
    filePath: string,
    change: FileTriggerEvent,
  ): void {
    const key = `${subscription.recordId}\u0000${filePath}`
    const existing = this.pending.get(key)
    if (existing) {
      // Trailing-edge debounce: a burst yields one candidate once the writes
      // settle. A file created and then modified stays a `create`; a later
      // deletion wins because the file is gone by the time it fires.
      if (change === 'delete' || existing.change !== 'create') existing.change = change
      if (existing.timer) clearTimeout(existing.timer)
      if (subscription.debounceMs <= 0) {
        this.flush(key)
        return
      }
      existing.timer = setTimeout(() => this.flush(key), subscription.debounceMs)
      existing.timer.unref?.()
      return
    }
    const pending: PendingEvent = { subscription, filePath, change, timer: null }
    this.pending.set(key, pending)
    if (subscription.debounceMs <= 0) {
      this.flush(key)
      return
    }
    pending.timer = setTimeout(() => this.flush(key), subscription.debounceMs)
    pending.timer.unref?.()
  }

  private flush(key: string): void {
    const pending = this.pending.get(key)
    if (!pending) return
    this.pending.delete(key)
    if (pending.timer) clearTimeout(pending.timer)
    const { subscription, filePath, change } = pending
    if (!this.started) return
    if (
      this.subscriptions.get(`${subscription.recordId}\u0000${subscription.targetPath}`) !==
      subscription
    ) {
      return
    }

    let excerpt: string | null = null
    if (change !== 'delete') {
      const snapshot = statSnapshot(filePath)
      if (!snapshot?.exists || snapshot.isDirectory) return
      if (subscription.pattern) {
        const content = readTextPrefix(filePath)
        if (content === null) return
        excerpt = matchContent(content, subscription.pattern, subscription.regex)
        if (excerpt === null) return
      }
    }

    const relative = path.relative(this.workspaceRoot, filePath)
    const displayPath = (relative || path.basename(filePath)).split(path.sep).join('/')
    const context: Record<string, unknown> = {
      event: 'file',
      path: displayPath,
      file_path: filePath,
      absolute_path: filePath,
      change,
    }
    if (excerpt !== null) context['excerpt'] = truncateTriggerContext(excerpt, EXCERPT_MAX_CHARS)
    const candidate: TriggerMatchCandidate = {
      recordId: subscription.recordId,
      reason: 'matched',
      matchedAt: new Date(),
      context,
    }
    this.sink.handleCandidate(candidate)
  }

  private removeSubscription(key: string): void {
    const subscription = this.subscriptions.get(key)
    if (!subscription) return
    for (const [pendingKey, pending] of [...this.pending]) {
      if (pending.subscription !== subscription) continue
      if (pending.timer) clearTimeout(pending.timer)
      this.pending.delete(pendingKey)
    }
    this.closeWatcher(subscription)
    this.subscriptions.delete(key)
  }

  private closeWatcher(subscription: PathSubscription): void {
    const watcher = subscription.watcher
    subscription.watcher = null
    subscription.watchDir = null
    if (!watcher) return
    try {
      watcher.close()
    } catch {
      // Already closed by an error handler or the underlying directory.
    }
  }

  private clearPendingTimers(): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    this.pending.clear()
  }
}
