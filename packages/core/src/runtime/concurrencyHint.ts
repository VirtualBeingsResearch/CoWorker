import type { IncomingEvent } from '../context/incomingContent.js'

const DEFAULT_WINDOW_SECONDS = 180
const DEFAULT_THRESHOLD = 2
const DEFAULT_COOLDOWN_SECONDS = 600

/**
 * Events of internal producers do not stand for an external conversation.
 * Every channel source counts by default; a new internal source has to be
 * registered here.
 */
const INTERNAL_SOURCES = new Set([
  'system',
  'system_error',
  'system_recovery',
  'alarm',
  'task_reminder',
  'attention_digest',
  'attention_feedback',
  'attention_tray',
  'bubble',
  'sprite',
  'code_job',
  'file',
  'sleep_interrupt',
  'compress_memory',
  'skill_warning',
  'model_switch',
  'auto_recall',
  'concurrency_hint',
  'tick',
  'channel_upload',
  'web_async',
  'capability_change',
])

function isInternalParticipant(participantId: string): boolean {
  const pid = participantId.trim()
  return (
    pid === 'system' ||
    pid === 'alarm' ||
    pid === 'main' ||
    pid.startsWith('attention:') ||
    pid.startsWith('bubble:') ||
    pid.startsWith('sprite:')
  )
}

export interface ConcurrencyHint {
  count: number
}

/** What the tracker needs to know about the active bubbles (`BubbleStore`). */
export interface ConcurrencyHintBubbles {
  /** The one active bubble an inbound message is bound to, if there is exactly one. */
  findActiveForMessage(participantId: string, conversationId: string | null): unknown
  listActive(): readonly unknown[]
  readonly maxConcurrent: number
}

export interface ConcurrencyHintTrackerOptions {
  windowSeconds?: number
  threshold?: number
  cooldownSeconds?: number
  clock?: () => number
}

/**
 * Multi-conversation concurrency spike detector aligned with Python's
 * `src/coworker/agent/concurrency_hint.py`.
 */
export class ConcurrencyHintTracker {
  private windowSeconds: number
  private threshold: number
  private cooldownSeconds: number
  private readonly clock: () => number
  private readonly events: Array<{
    ts: number
    participantId: string
    conversationId: string
  }> = []
  private lastCount = 0
  private lastHintAt: number | null = null

  constructor(options: ConcurrencyHintTrackerOptions = {}) {
    this.windowSeconds =
      typeof options.windowSeconds === 'number' && options.windowSeconds > 0
        ? options.windowSeconds
        : DEFAULT_WINDOW_SECONDS
    this.threshold =
      typeof options.threshold === 'number' && options.threshold >= 1
        ? Math.trunc(options.threshold)
        : DEFAULT_THRESHOLD
    this.cooldownSeconds =
      typeof options.cooldownSeconds === 'number' && options.cooldownSeconds >= 0
        ? options.cooldownSeconds
        : DEFAULT_COOLDOWN_SECONDS
    this.clock = options.clock ?? (() => Date.now() / 1000)
  }

  configure(patch: { windowSeconds?: number; threshold?: number; cooldownSeconds?: number }): void {
    if (
      typeof patch.windowSeconds === 'number' &&
      Number.isFinite(patch.windowSeconds) &&
      patch.windowSeconds > 0
    ) {
      this.windowSeconds = patch.windowSeconds
    }
    if (
      typeof patch.threshold === 'number' &&
      Number.isFinite(patch.threshold) &&
      patch.threshold >= 1
    ) {
      this.threshold = Math.trunc(patch.threshold)
    }
    if (
      typeof patch.cooldownSeconds === 'number' &&
      Number.isFinite(patch.cooldownSeconds) &&
      patch.cooldownSeconds >= 0
    ) {
      this.cooldownSeconds = patch.cooldownSeconds
    }
  }

  /**
   * Records a batch of events and tells whether the concurrency hint should
   * be injected now.
   *
   * A conversation an active bubble has taken over is not counted, so the
   * hint condition goes away by itself once the partner binds a bubble as
   * asked. Without `bubbles` nothing is excluded and capacity is unlimited.
   */
  observe(
    events: Iterable<IncomingEvent>,
    bubbles?: ConcurrencyHintBubbles,
  ): ConcurrencyHint | null {
    const now = this.clock()
    for (const event of events) {
      if (INTERNAL_SOURCES.has(event.source) || isInternalParticipant(event.participant_id))
        continue
      this.events.push({
        ts: now,
        participantId: event.participant_id,
        conversationId: event.conversation_id ?? '',
      })
    }
    const cutoff = now - this.windowSeconds
    while (this.events.length > 0 && this.events[0]!.ts < cutoff) {
      this.events.shift()
    }

    const conversations = new Map<string, { participantId: string; conversationId: string }>()
    for (const item of this.events) {
      conversations.set(`${item.participantId}\0${item.conversationId}`, item)
    }
    let active = [...conversations.values()]
    if (bubbles) {
      active = active.filter(
        (conversation) =>
          bubbles.findActiveForMessage(
            conversation.participantId,
            conversation.conversationId || null,
          ) == null,
      )
    }

    const count = active.length
    const risingEdge = count >= this.threshold && this.lastCount < this.threshold
    this.lastCount = count
    if (!risingEdge) return null
    if (this.lastHintAt !== null && now - this.lastHintAt < this.cooldownSeconds) {
      return null
    }
    if (bubbles && bubbles.listActive().length >= bubbles.maxConcurrent) {
      // At capacity the hint would only ask for a bubble that cannot be
      // started: start the edge over once there is room again.
      this.lastCount = 0
      return null
    }
    this.lastHintAt = now
    return { count }
  }
}
