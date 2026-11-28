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
const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000
const NO_PLACEHOLDER_SOURCES = new Set(['channel_upload', 'progress_reminder', 'progress_expired'])
const CUT_PREVIEW_LIMIT = 60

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

export interface ProgressPlaceholder {
  participant_id: string
  conversation_id: string | null
  openedAtMs: number
  transport: ProgressTransport
  reminded: boolean
}

export interface ChannelProgressCoordinatorOptions {
  registry: ChannelRegistry
  config?: Partial<ChannelProgressConfig>
  isPaused?: () => boolean
  isSetup?: () => boolean
  onNotice?: (event: InboundChannelMessage) => Promise<void> | void
  maintenanceIntervalMs?: number
  clock?: () => number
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

  private readonly placeholders = new Map<string, ProgressPlaceholder>()
  private readonly locks = new Map<string, Promise<void>>()
  private maintenanceTimer: NodeJS.Timeout | null = null

  constructor(options: ChannelProgressCoordinatorOptions) {
    this.registry = options.registry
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
        log.warn('[channel-progress] maintenance failed:', {
          error: err instanceof Error ? err.message : String(err),
        })
      })
    }, this.maintenanceIntervalMs)
    this.maintenanceTimer.unref?.()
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
      log.warn(`[channel-progress] skipped participant=${event.participant_id}:`, {
        error: err instanceof Error ? err.message : String(err),
      })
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

    const text = tr('channel.progress.thinking')
    let transport: ProgressTransport | null
    try {
      transport = await withTimeout(
        target.openProgress({ ...event, participant_id: canonical }, text),
        OPEN_TIMEOUT_MS,
      )
    } catch (err) {
      log.warn(`[channel-progress] open failed participant=${canonical}:`, {
        error: err instanceof Error ? err.message : String(err),
      })
      return
    }
    if (!transport) return
    this.placeholders.set(canonical, {
      participant_id: canonical,
      conversation_id: event.conversation_id ?? null,
      openedAtMs: this.clock(),
      transport,
      reminded: false,
    })
  }

  async overwriteOrSend(
    canonical: string,
    adapter: ChannelAdapter,
    outbound: OutboundChannelMessage,
  ): Promise<string | void> {
    return this.serializeFor(canonical, async () => {
      const placeholder = this.placeholders.get(canonical)
      if (!placeholder || !adapter.overwriteProgress) {
        return adapter.send(outbound)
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
        log.warn(`[channel-progress] overwrite failed participant=${canonical}:`, {
          error: err instanceof Error ? err.message : String(err),
        })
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
    return expired
  }

  async closeAllPlaceholders(): Promise<void> {
    await this.flush()
    const live = [...this.placeholders.values()]
    this.placeholders.clear()
    if (live.length === 0) return
    const notice = tr('channel.progress.expired')
    await Promise.allSettled(live.map((p) => this.closePlaceholder(p, notice)))
  }

  private async closePlaceholder(placeholder: ProgressPlaceholder, text: string): Promise<void> {
    const { adapter } = this.registry.resolveParticipant(placeholder.participant_id)
    const target = adapter ?? this.registry.fallbackChannel
    if (target) {
      await withTimeout(this.closeTransport(placeholder, target, text), OPEN_TIMEOUT_MS).catch(
        (err) => {
          log.warn(
            `[channel-progress] expiry close failed participant=${placeholder.participant_id}:`,
            err,
          )
        },
      )
    }
    this.discard(placeholder)
  }

  private async closeTransport(
    placeholder: ProgressPlaceholder,
    adapter: ChannelAdapter,
    text: string,
  ): Promise<void> {
    if (!adapter.closeProgress) return
    try {
      await adapter.closeProgress(placeholder.transport, text)
    } catch (err) {
      log.warn(`[channel-progress] close failed participant=${placeholder.participant_id}:`, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async announce(
    placeholder: ProgressPlaceholder,
    content: string,
    source: 'progress_reminder' | 'progress_expired',
  ): Promise<void> {
    if (!this.onNotice) return
    try {
      await this.onNotice({
        channel: source,
        participant_id: placeholder.participant_id,
        conversation_id: placeholder.conversation_id,
        content,
      })
    } catch (err) {
      log.warn(`[channel-progress] notice failed participant=${placeholder.participant_id}:`, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private discard(placeholder: ProgressPlaceholder): void {
    if (this.placeholders.get(placeholder.participant_id) === placeholder) {
      this.placeholders.delete(placeholder.participant_id)
    }
  }
}
