import type { IncomingEvent } from './incomingContent.js'

const DEFAULT_WINDOW_SECONDS = 180
const DEFAULT_THRESHOLD = 2
const DEFAULT_COOLDOWN_SECONDS = 600

const INTERNAL_SOURCES = new Set([
  'system',
  'system_recovery',
  'alarm',
  'task_reminder',
  'bubble',
  'code_job',
  'file',
  'sleep_interrupt',
  'compress_memory',
  'tick',
  'channel_upload',
  'web_async',
  'progress_reminder',
  'progress_expired',
])

export interface ConcurrencyHint {
  count: number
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
  private readonly events: Array<{ ts: number; key: string }> = []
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

  observe(
    events: Iterable<IncomingEvent>,
    activeBubbles = 0,
    maxConcurrentBubbles = Number.POSITIVE_INFINITY,
  ): ConcurrencyHint | null {
    const now = this.clock()
    for (const event of events) {
      if (INTERNAL_SOURCES.has(event.source)) continue
      const key = `${event.participant_id}\0${event.conversation_id ?? ''}`
      this.events.push({ ts: now, key })
    }
    const cutoff = now - this.windowSeconds
    while (this.events.length > 0 && this.events[0]!.ts < cutoff) {
      this.events.shift()
    }

    const conversations = new Set<string>()
    for (const item of this.events) {
      conversations.add(item.key)
    }

    const count = conversations.size
    const risingEdge = count >= this.threshold && this.lastCount < this.threshold
    this.lastCount = count
    if (!risingEdge) return null
    if (this.lastHintAt !== null && now - this.lastHintAt < this.cooldownSeconds) {
      return null
    }
    if (activeBubbles >= maxConcurrentBubbles) {
      this.lastCount = 0
      return null
    }
    this.lastHintAt = now
    return { count }
  }
}
