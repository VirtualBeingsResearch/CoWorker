import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getLogger, tr } from '@coworker/core'
import { ChannelDeliveryError } from './delivery.js'
import { attachmentDisplayName } from './outboundUpload.js'
import type { ChannelRegistry } from './registry.js'
import type {
  ChannelAdapter,
  InboundChannelMessage,
  OutboundChannelMessage,
  ProgressTransport,
} from './types.js'

const log = getLogger('channels.progress')

const OPEN_TIMEOUT_MS = 10_000
/** Bounded wait for closing one placeholder when its channel is stopping. */
const CHANNEL_CLOSE_TIMEOUT_MS = 3_000
const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000
const NO_PLACEHOLDER_SOURCES = new Set(['channel_upload', 'progress_reminder', 'progress_expired'])
const CUT_PREVIEW_LIMIT = 60
/** Version of the on-disk record of unanswered placeholders. */
const PROGRESS_STATE_VERSION = 1

/**
 * How far a placeholder reply's remaining content got (Python
 * `ProgressTailDelivery`). The counts cover only what this delivery was asked
 * to send: the first text chunk already went into the placeholder itself.
 */
export interface ProgressTailDelivery {
  chunksSent: number
  chunksTotal: number
  attachmentsSent: number
  attachmentsTotal: number
  /** Why delivery stopped; absent when everything was sent. */
  error?: string
}

export function tailDeliveryComplete(delivery: ProgressTailDelivery): boolean {
  return delivery.error === undefined
}

/** Name the first piece of content that never reached the recipient (Python `cut_point_note`). */
export function cutPointNote(
  chunks: readonly string[],
  attachments: readonly Record<string, unknown>[],
  delivery: ProgressTailDelivery,
): string {
  if (delivery.chunksSent < delivery.chunksTotal) {
    const firstMissingChunk = chunks[delivery.chunksSent + 1] ?? ''
    return tr('tool_result.communicate.cut_at_text', {
      preview: previewText(firstMissingChunk),
    })
  }
  const firstMissingAttachment = attachments[delivery.attachmentsSent] ?? {}
  return tr('tool_result.communicate.cut_at_attachment', {
    filename: attachmentDisplayName(firstMissingAttachment),
  })
}

/**
 * Describe exactly where a partial reply stopped, so the model can resume from
 * there (Python `partial_delivery_note`). Naming the first unsent chunk or
 * attachment by content is what makes "resend only the rest" possible.
 */
export function partialDeliveryNote(
  sentKey:
    'tool_result.communicate.telegram_sent_partial' | 'tool_result.communicate.wecom_sent_partial',
  participantId: string,
  chunks: readonly string[],
  attachments: readonly Record<string, unknown>[],
  delivery: ProgressTailDelivery,
): string {
  return tr(sentKey, {
    participant: participantId,
    chunks_sent: delivery.chunksSent + 1,
    chunks_total: delivery.chunksTotal + 1,
    attachments_sent: delivery.attachmentsSent,
    attachments_total: delivery.attachmentsTotal,
    cut: cutPointNote(chunks, attachments, delivery),
    error: delivery.error ?? '',
  })
}

function previewText(text: string, limit = CUT_PREVIEW_LIMIT): string {
  const collapsed = text.split(/\s+/).join(' ').trim()
  if (collapsed.length <= limit) return collapsed
  return `${collapsed.slice(0, limit)}…`
}

export interface ChannelProgressConfig {
  enabled: boolean
  replyReminderSeconds: number
  timeoutSeconds: number
}

export type ClosePlaceholdersReason = 'shutdown' | 'restart' | 'channel_stopped'

export interface ClosePlaceholdersOptions {
  /**
   * Why placeholders are closing; `'restart'` uses the restarting notice,
   * `'channel_stopped'` the channel-stopped notice, everything else the
   * generic expiry notice.
   */
  reason?: ClosePlaceholdersReason
  /** Explicit replacement text; overrides the reason-based default when provided. */
  notice?: string
}

export interface ProgressPlaceholder {
  participant_id: string
  conversation_id: string | null
  openedAtMs: number
  /**
   * How the channel addresses the placeholder. `null` for a placeholder a
   * restart restored when its channel could not address it again.
   */
  transport: ProgressTransport | null
  reminded: boolean
  /** Text shown while someone else handles the conversation, e.g. a handoff. */
  handler: string | null
}

export interface ChannelProgressCoordinatorOptions {
  registry: ChannelRegistry
  config?: Partial<ChannelProgressConfig>
  isPaused?: () => boolean
  isSetup?: () => boolean
  onNotice?: (event: InboundChannelMessage) => Promise<void> | void
  maintenanceIntervalMs?: number
  clock?: () => number
  /**
   * File that keeps the placeholders nobody answered yet. Without it they
   * live in memory only and a restart loses both the reminder and the record.
   */
  statePath?: string
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('channel progress timeout')), timeoutMs)
    timer.unref?.()
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * Inbound thinking placeholders and reply-timeout reminders aligned with
 * Python's `src/coworker/channels/progress.py`.
 */
export class ChannelProgressCoordinator {
  private readonly registry: ChannelRegistry
  private config: ChannelProgressConfig
  private readonly isPaused: () => boolean
  private readonly isSetup: () => boolean
  private readonly onNotice?: (event: InboundChannelMessage) => Promise<void> | void
  private readonly maintenanceIntervalMs: number
  private readonly clock: () => number
  private readonly statePath: string | null

  private readonly placeholders = new Map<string, ProgressPlaceholder>()
  /** Who handles a participant right now, for placeholders opened from now on. */
  private readonly handlers = new Map<string, string>()
  private readonly locks = new Map<string, Promise<void>>()
  private maintenanceTimer: NodeJS.Timeout | null = null
  /** The unanswered placeholders of a previous process are restored once. */
  private restored = false
  private restoring: Promise<void> = Promise.resolve()

  constructor(options: ChannelProgressCoordinatorOptions) {
    this.registry = options.registry
    this.statePath = options.statePath?.trim() || null
    this.config = {
      enabled: options.config?.enabled ?? false,
      replyReminderSeconds:
        typeof options.config?.replyReminderSeconds === 'number' &&
        options.config.replyReminderSeconds >= 0
          ? Math.trunc(options.config.replyReminderSeconds)
          : 60,
      timeoutSeconds:
        typeof options.config?.timeoutSeconds === 'number' && options.config.timeoutSeconds >= 0
          ? Math.trunc(options.config.timeoutSeconds)
          : 600,
    }
    this.isPaused = options.isPaused ?? (() => false)
    this.isSetup = options.isSetup ?? (() => false)
    this.onNotice = options.onNotice
    this.maintenanceIntervalMs = options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS
    this.clock = options.clock ?? (() => Date.now())
  }

  getConfig(): ChannelProgressConfig {
    return { ...this.config }
  }

  configure(patch: Partial<ChannelProgressConfig>): void {
    if (typeof patch.enabled === 'boolean') {
      this.config.enabled = patch.enabled
    }
    if (
      typeof patch.replyReminderSeconds === 'number' &&
      Number.isFinite(patch.replyReminderSeconds) &&
      patch.replyReminderSeconds >= 0
    ) {
      this.config.replyReminderSeconds = Math.trunc(patch.replyReminderSeconds)
    }
    if (
      typeof patch.timeoutSeconds === 'number' &&
      Number.isFinite(patch.timeoutSeconds) &&
      patch.timeoutSeconds >= 0
    ) {
      this.config.timeoutSeconds = Math.trunc(patch.timeoutSeconds)
    }
  }

  start(): void {
    if (this.maintenanceTimer) return
    this.maintenanceTimer = setInterval(() => {
      void this.maintain().catch((err) => {
        log.warn('maintenance failed:', err)
      })
    }, this.maintenanceIntervalMs)
    this.maintenanceTimer.unref?.()
    this.restoring = this.restoreUnanswered().catch((err) => {
      log.warn('restoring unanswered placeholders failed:', err)
    })
  }

  stop(): void {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = null
    }
  }

  livePlaceholders(): ProgressPlaceholder[] {
    return [...this.placeholders.values()]
  }

  private isProgressAllowed(): boolean {
    return this.config.enabled && !this.isPaused() && !this.isSetup()
  }

  private serializeFor<T>(participantId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(participantId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
      () => {
        if (this.locks.get(participantId) === cleanup) {
          this.locks.delete(participantId)
        }
      },
      () => {
        if (this.locks.get(participantId) === cleanup) {
          this.locks.delete(participantId)
        }
      },
    )
    this.locks.set(participantId, cleanup)
    return next
  }

  async flush(participantId?: string): Promise<void> {
    if (participantId) {
      const { canonical } = this.registry.resolveParticipant(participantId)
      const pending = this.locks.get(canonical)
      if (pending) await pending
      return
    }
    await this.restoring
    const all = [...this.locks.values()]
    if (all.length > 0) await Promise.allSettled(all)
  }

  async onInbound(event: InboundChannelMessage): Promise<void> {
    if (NO_PLACEHOLDER_SOURCES.has(event.source ?? event.channel)) return
    if (!this.isProgressAllowed()) return
    const { canonical } = this.registry.resolveParticipant(event.participant_id)
    try {
      await this.serializeFor(canonical, async () => {
        await this.openPlaceholder(event)
      })
    } catch (err) {
      log.warn(`skipped participant=${event.participant_id}:`, err)
    }
  }

  private async openPlaceholder(event: InboundChannelMessage): Promise<void> {
    const { canonical, adapter } = this.registry.resolveParticipant(event.participant_id)
    const target = adapter ?? this.registry.fallbackChannel
    if (!target || !target.openProgress) return
    const caps = target.capabilitiesFor?.(canonical)
    if (!caps?.progress) return

    const existing = this.placeholders.get(canonical)
    if (existing) {
      await this.closeTransport(existing, target, tr('channel.progress.replaced'))
      this.discard(existing)
    }

    // A participant handed to someone else keeps showing that, so the user
    // reads who is thinking rather than a generic placeholder again.
    const handler = this.handlers.get(canonical) ?? null
    const text = handler ?? tr('channel.progress.thinking')
    let transport: ProgressTransport | null
    try {
      transport = await withTimeout(
        target.openProgress({ ...event, participant_id: canonical }, text),
        OPEN_TIMEOUT_MS,
      )
    } catch (err) {
      log.warn(`open failed participant=${canonical}:`, err)
      return
    }
    if (!transport) return
    this.placeholders.set(canonical, {
      participant_id: canonical,
      conversation_id: event.conversation_id ?? null,
      openedAtMs: this.clock(),
      transport,
      reminded: false,
      handler,
    })
    this.persistState()
  }

  /**
   * Names who handles a participant from now on, e.g. "handed to X; X is
   * thinking". A live placeholder is reworded in place and stays open for the
   * reply; a placeholder opened later starts with the same text. `null`
   * returns to the ordinary placeholder. Resolves to `true` when a live
   * placeholder was reworded.
   */
  async setHandler(participantId: string, text: string | null): Promise<boolean> {
    const { canonical } = this.registry.resolveParticipant(participantId)
    return this.serializeFor(canonical, async () => {
      if (text === null) this.handlers.delete(canonical)
      else this.handlers.set(canonical, text)
      const placeholder = this.placeholders.get(canonical)
      if (!placeholder?.transport) {
        this.persistState()
        return false
      }
      if (placeholder.handler === text) return true
      const reworded = await this.retitle(placeholder, text ?? tr('channel.progress.thinking'))
      if (reworded) placeholder.handler = text
      this.persistState()
      return reworded
    })
  }

  private async retitle(placeholder: ProgressPlaceholder, text: string): Promise<boolean> {
    if (!placeholder.transport) return false
    try {
      const { adapter } = this.registry.resolveParticipant(placeholder.participant_id)
      const target = adapter ?? this.registry.fallbackChannel
      if (!target?.updateProgress) return false
      await withTimeout(target.updateProgress(placeholder.transport, text), OPEN_TIMEOUT_MS)
      return true
    } catch (err) {
      log.warn(`retitle failed participant=${placeholder.participant_id}:`, err)
      return false
    }
  }

  /** Writes the unanswered placeholders down, so a restart can still remind. */
  private persistState(): void {
    if (!this.statePath) return
    const temporary = `${this.statePath}.${process.pid}.tmp`
    try {
      mkdirSync(path.dirname(this.statePath), { recursive: true })
      writeFileSync(
        temporary,
        JSON.stringify(
          {
            version: PROGRESS_STATE_VERSION,
            pending: [...this.placeholders.values()].map((placeholder) => ({
              participant_id: placeholder.participant_id,
              conversation_id: placeholder.conversation_id,
              opened_at_ms: placeholder.openedAtMs,
              reminded: placeholder.reminded,
              handler: placeholder.handler,
              // Only a Telegram placeholder can be addressed again after a
              // restart; a WeCom stream needs the frame the old process held.
              transport: restorableTransport(placeholder.transport),
            })),
          },
          null,
          2,
        ),
      )
      renameSync(temporary, this.statePath)
    } catch (err) {
      rmSync(temporary, { force: true })
      log.warn('failed to persist channel progress state:', err)
    }
  }

  /**
   * Brings back the placeholders a previous process left unanswered and
   * reminds the agent about each one at once: a restart is itself an
   * interruption, whatever the reminder timer would have said.
   */
  private async restoreUnanswered(): Promise<void> {
    if (!this.statePath || this.restored) return
    this.restored = true
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.statePath, 'utf8'))
    } catch {
      return
    }
    const state = parsed as { version?: unknown; pending?: unknown } | null
    if (!state || state.version !== PROGRESS_STATE_VERSION || !Array.isArray(state.pending)) {
      return
    }
    for (const item of state.pending) {
      const record = item as Record<string, unknown> | null
      if (!record || typeof record !== 'object') continue
      const participantId =
        typeof record['participant_id'] === 'string' ? record['participant_id'] : ''
      if (!participantId || this.placeholders.has(participantId)) continue
      const openedAtMs =
        typeof record['opened_at_ms'] === 'number' && Number.isFinite(record['opened_at_ms'])
          ? record['opened_at_ms']
          : this.clock()
      const placeholder: ProgressPlaceholder = {
        participant_id: participantId,
        conversation_id:
          typeof record['conversation_id'] === 'string' ? record['conversation_id'] : null,
        openedAtMs,
        transport: restorableTransport(record['transport'] as ProgressTransport | null),
        reminded: record['reminded'] === true,
        // Whoever handled the conversation did not survive the restart; a
        // resumed handler names itself again.
        handler: null,
      }
      this.placeholders.set(participantId, placeholder)
      if (placeholder.reminded || !this.isProgressAllowed()) continue
      placeholder.reminded = true
      await this.announce(
        placeholder,
        tr('loop.reply_reminder_restart', {
          participant: participantId,
          seconds: Math.max(0, Math.floor((this.clock() - openedAtMs) / 1000)),
        }),
        'progress_reminder',
      )
    }
    this.persistState()
  }

  async overwriteOrSend(
    canonical: string,
    adapter: ChannelAdapter,
    outbound: OutboundChannelMessage,
  ): Promise<string | void> {
    return this.serializeFor(canonical, async () => {
      const placeholder = this.placeholders.get(canonical)
      if (!placeholder?.transport || !adapter.overwriteProgress) {
        const result = await adapter.send(outbound)
        // Sent as a new message, the reply still answers the participant.
        if (placeholder) this.discard(placeholder)
        return result
      }
      try {
        const outcome = await adapter.overwriteProgress(placeholder.transport, outbound)
        this.discard(placeholder)
        if (outcome.ok) {
          return outcome.result
        }
        // The channel could not put the reply into the placeholder and tidied
        // it up itself: send normally.
        return adapter.send(outbound)
      } catch (err) {
        this.discard(placeholder)
        // A send the channel has already reported (a delivery failure, or a
        // reply that went out only in part) is passed on as is. Sending again
        // would repeat what did reach the recipient.
        if (err instanceof ChannelDeliveryError) throw err
        log.warn(`overwrite failed participant=${canonical}:`, err)
        return adapter.send(outbound)
      }
    })
  }

  async maintain(): Promise<void> {
    await this.expireUnanswered()
    await this.emitReplyReminders()
  }

  async emitReplyReminders(): Promise<string[]> {
    const reminderSec = this.config.replyReminderSeconds
    if (!this.config.enabled || reminderSec <= 0) return []
    const now = this.clock()
    const emitted: string[] = []
    for (const placeholder of this.placeholders.values()) {
      if (placeholder.reminded) continue
      const elapsed = Math.floor((now - placeholder.openedAtMs) / 1000)
      if (elapsed < reminderSec) continue
      placeholder.reminded = true
      const content = tr('loop.reply_reminder', {
        participant: placeholder.participant_id,
        seconds: elapsed,
      })
      await this.announce(placeholder, content, 'progress_reminder')
      emitted.push(content)
    }
    return emitted
  }

  async expireUnanswered(): Promise<string[]> {
    const timeoutSec = this.config.timeoutSeconds
    if (!this.config.enabled || timeoutSec <= 0) return []
    const now = this.clock()
    const due: ProgressPlaceholder[] = []
    for (const [pid, placeholder] of [...this.placeholders.entries()]) {
      if ((now - placeholder.openedAtMs) / 1000 < timeoutSec) continue
      this.placeholders.delete(pid)
      due.push(placeholder)
    }
    const expired: string[] = []
    for (const placeholder of due) {
      if (!placeholder.transport) {
        // A restart restored this one without its channel message; the agent
        // was told then, and there is nothing on the channel to close.
        continue
      }
      const notice = tr('channel.progress.expired')
      await this.closePlaceholder(placeholder, notice)
      const seconds = Math.floor((this.clock() - placeholder.openedAtMs) / 1000)
      const content = tr('loop.placeholder_expired', {
        participant: placeholder.participant_id,
        seconds,
        notice,
      })
      await this.announce(placeholder, content, 'progress_expired')
      expired.push(content)
    }
    this.persistState()
    return expired
  }

  /**
   * Ends every placeholder on its channel for a shutdown or restart. The
   * records stay: nobody answered yet, so the next process still has to remind
   * the agent.
   */
  async closeAllPlaceholders(options: ClosePlaceholdersOptions = {}): Promise<void> {
    await this.flush()
    const live = [...this.placeholders.values()]
    if (live.length === 0) return
    const notice =
      options.notice ??
      tr(options.reason === 'restart' ? 'channel.progress.restarting' : 'channel.progress.expired')
    await Promise.allSettled(
      live.map(async (placeholder) => {
        if (!placeholder.transport) return
        try {
          await this.closeOnChannel(placeholder, notice)
        } finally {
          placeholder.transport = null
        }
      }),
    )
    this.persistState()
  }

  /**
   * Ends every placeholder that belongs to one channel, before its adapter
   * stops (Python has no equivalent: channels there are process-long). The
   * records stay: nobody answered yet, so the agent is still on the hook.
   */
  async closeChannelPlaceholders(
    channelId: string,
    options: ClosePlaceholdersOptions = {},
  ): Promise<void> {
    await this.flush()
    const targets = [...this.placeholders.values()].filter(
      (placeholder) => this.placeholderChannelId(placeholder) === channelId,
    )
    if (targets.length === 0) return
    // Closing one channel's placeholders is what "this channel stopped" means;
    // callers may still downgrade to the restart/shutdown wording.
    const reason = options.reason ?? 'channel_stopped'
    const notice =
      options.notice ??
      tr(
        reason === 'restart'
          ? 'channel.progress.restarting'
          : reason === 'channel_stopped'
            ? 'channel.progress.channel_stopped'
            : 'channel.progress.expired',
      )
    const adapter = this.registry.get(channelId) ?? null
    await Promise.allSettled(
      targets.map(async (placeholder) => {
        if (!placeholder.transport) return
        try {
          if (adapter) {
            await withTimeout(
              this.closeTransport(placeholder, adapter, notice),
              CHANNEL_CLOSE_TIMEOUT_MS,
            )
          }
        } catch (err) {
          log.warn(`channel close failed participant=${placeholder.participant_id}:`, err)
        } finally {
          placeholder.transport = null
        }
      }),
    )
    this.persistState()
  }

  /** Which registered channel a placeholder belongs to (`null` when unknown). */
  private placeholderChannelId(placeholder: ProgressPlaceholder): string | null {
    try {
      const { adapter } = this.registry.resolveParticipant(placeholder.participant_id)
      if (adapter) return adapter.name
    } catch {
      // Fall through to the transport's own channel marker.
    }
    return placeholder.transport?.channel ?? null
  }

  private async closePlaceholder(placeholder: ProgressPlaceholder, text: string): Promise<void> {
    await this.closeOnChannel(placeholder, text)
    this.discard(placeholder)
  }

  /** Closes the placeholder on its channel; the record is left to the caller. */
  private async closeOnChannel(placeholder: ProgressPlaceholder, text: string): Promise<void> {
    let target: ChannelAdapter | null
    try {
      const { adapter } = this.registry.resolveParticipant(placeholder.participant_id)
      target = adapter ?? this.registry.fallbackChannel
    } catch (err) {
      log.warn(`expiry could not resolve participant=${placeholder.participant_id}:`, err)
      throw err
    }
    if (target) {
      await withTimeout(this.closeTransport(placeholder, target, text), OPEN_TIMEOUT_MS).catch(
        (err) => {
          log.warn(`expiry close failed participant=${placeholder.participant_id}:`, err)
        },
      )
    }
  }

  private async closeTransport(
    placeholder: ProgressPlaceholder,
    adapter: ChannelAdapter,
    text: string,
  ): Promise<void> {
    if (!placeholder.transport || !adapter.closeProgress) return
    try {
      await adapter.closeProgress(placeholder.transport, text)
    } catch (err) {
      log.warn(`close failed participant=${placeholder.participant_id}:`, err)
    }
  }

  private async announce(
    placeholder: ProgressPlaceholder,
    content: string,
    source: 'progress_reminder' | 'progress_expired',
  ): Promise<void> {
    if (!this.onNotice) {
      log.warn(`notice dropped (no inbound sink) participant=${placeholder.participant_id}`)
      return
    }
    try {
      await this.onNotice({
        channel: source,
        participant_id: placeholder.participant_id,
        conversation_id: placeholder.conversation_id,
        content,
      })
    } catch (err) {
      log.warn(`notice failed participant=${placeholder.participant_id}:`, err)
    }
  }

  private discard(placeholder: ProgressPlaceholder): void {
    if (this.placeholders.get(placeholder.participant_id) === placeholder) {
      this.placeholders.delete(placeholder.participant_id)
      this.persistState()
    }
  }
}

/**
 * A transport a restart can address again: the message of a Telegram
 * placeholder. A WeCom stream needs the frame the previous process held.
 */
function restorableTransport(value: unknown): ProgressTransport | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Partial<ProgressTransport>
  if (record.telegram_chat_id == null || record.telegram_message_id == null) return null
  return {
    channel: typeof record.channel === 'string' ? record.channel : 'telegram',
    participant_id: typeof record.participant_id === 'string' ? record.participant_id : '',
    telegram_chat_id: record.telegram_chat_id,
    telegram_message_id: record.telegram_message_id,
  }
}
