import { tr } from '@coworker/i18n'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import type { BeforeCompressInfo, ShortTermMemory } from '../context/shortTerm.js'
import { getLogger } from '../logger.js'

const log = getLogger('core.attention.feedback')

export type AttentionFeedbackItemKind = 'wake' | 'deferred_read'

export interface AttentionFeedbackItem {
  event_id: string
  owner_id: string
  channel_key: string
  channel_label?: string
  kind: AttentionFeedbackItemKind
  preview: string
  created_at_ms: number
  compress_generation: number
}

export interface AttentionFeedbackScheduleInput {
  event_id: string
  owner_id: string
  channel_key: string
  channel_label?: string
  kind: AttentionFeedbackItemKind
  preview: string
  created_at_ms?: number
  compress_generation?: number
}

export interface AttentionFeedbackTarget {
  inbox: InboxWatcher
  shortTerm: ShortTermMemory
  /** Current sleeping state of the owning life; sleeping targets are never woken for feedback. */
  getIsSleeping?: () => boolean
}

export interface AttentionFeedbackSchedulerOptions {
  /** How long an original experience stays fresh before the follow-up may be asked. */
  delayMs?: number
  /** After this window the question is dropped for good. */
  expiryMs?: number
  /** A compression may settle only items observed for at least this long. */
  minObservationMs?: number
  now?: () => number
}

const DEFAULT_DELAY_MS = 60_000
const DEFAULT_EXPIRY_MS = 10 * 60_000
const DEFAULT_MIN_OBSERVATION_MS = 5_000
const NOTICE_SOURCE = 'attention_feedback'
const NOTICE_PARTICIPANT = 'attention:feedback'

function normalizePreview(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact
}

/**
 * Compression-aware feedback follow-up queue.
 *
 * An item is only ever asked while the short-term generation it belongs to is
 * still current. Once a compression advances the generation (or the item ages
 * past its expiry), it is discarded and never mentioned again. A sleeping
 * owner is never woken for a follow-up; the item simply waits for a later
 * awake sweep and is dropped when it expires.
 */
export class AttentionFeedbackScheduler {
  private readonly delayMs: number
  private readonly expiryMs: number
  private readonly minObservationMs: number
  private readonly now: () => number
  private readonly targets = new Map<string, AttentionFeedbackTarget>()
  private readonly installedHooks = new Map<
    string,
    (info: BeforeCompressInfo) => void | Promise<void>
  >()
  private readonly previousHooks = new Map<
    string,
    ((info: BeforeCompressInfo) => void | Promise<void>) | null
  >()
  private readonly items = new Map<string, AttentionFeedbackItem>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly retryTimers = new Map<string, NodeJS.Timeout>()
  private closed = false

  constructor(options: AttentionFeedbackSchedulerOptions = {}) {
    this.delayMs = Math.max(0, Math.trunc(options.delayMs ?? DEFAULT_DELAY_MS))
    this.expiryMs = Math.max(1, Math.trunc(options.expiryMs ?? DEFAULT_EXPIRY_MS))
    this.minObservationMs = Math.max(
      0,
      Math.trunc(options.minObservationMs ?? DEFAULT_MIN_OBSERVATION_MS),
    )
    this.now = options.now ?? (() => Date.now())
  }

  registerTarget(ownerId: string, target: AttentionFeedbackTarget): void {
    const owner = ownerId.trim()
    if (!owner) throw new Error('owner_id is required')
    this.unregisterTarget(owner)
    this.targets.set(owner, target)
    const hook = async (info: BeforeCompressInfo): Promise<void> => {
      await this.flushBeforeCompress(owner, info)
    }
    const previous = target.shortTerm.onBeforeCompress
    this.previousHooks.set(owner, previous)
    this.installedHooks.set(owner, hook)
    target.shortTerm.setOnBeforeCompress(hook)
  }

  unregisterTarget(ownerId: string): void {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const installed = this.installedHooks.get(owner)
    if (target && installed && target.shortTerm.onBeforeCompress === installed) {
      target.shortTerm.setOnBeforeCompress(this.previousHooks.get(owner) ?? null)
    }
    this.targets.delete(owner)
    this.installedHooks.delete(owner)
    this.previousHooks.delete(owner)
    for (const [eventId, item] of [...this.items]) {
      if (item.owner_id === owner) this.removeItem(eventId)
    }
    const retry = this.retryTimers.get(owner)
    if (retry) clearTimeout(retry)
    this.retryTimers.delete(owner)
  }

  schedule(input: AttentionFeedbackScheduleInput): AttentionFeedbackItem {
    if (this.closed) throw new Error('AttentionFeedbackScheduler is closed')
    const target = this.targets.get(input.owner_id.trim())
    if (!target) throw new Error(`no attention target registered for ${input.owner_id}`)
    const eventId = input.event_id.trim()
    if (!eventId) throw new Error('event_id is required')
    const item: AttentionFeedbackItem = {
      event_id: eventId,
      owner_id: input.owner_id.trim(),
      channel_key: input.channel_key.trim(),
      ...(input.channel_label ? { channel_label: input.channel_label } : {}),
      kind: input.kind,
      preview: normalizePreview(input.preview),
      created_at_ms: input.created_at_ms ?? this.now(),
      compress_generation: input.compress_generation ?? target.shortTerm.compressGeneration,
    }
    const existing = this.items.get(eventId)
    if (existing) {
      const timer = this.timers.get(eventId)
      if (timer) clearTimeout(timer)
    }
    this.items.set(eventId, item)
    const timer = setTimeout(() => {
      this.timers.delete(eventId)
      this.sweep(item.owner_id)
    }, this.delayMs)
    timer.unref?.()
    this.timers.set(eventId, timer)
    return { ...item }
  }

  /** Marks an asked item as answered by feedback. */
  complete(eventId: string): boolean {
    const id = eventId.trim()
    if (!this.items.has(id)) return false
    this.removeItem(id)
    return true
  }

  listPending(ownerId?: string): AttentionFeedbackItem[] {
    const owner = ownerId?.trim()
    return [...this.items.values()]
      .filter((item) => !owner || item.owner_id === owner)
      .sort((a, b) => a.created_at_ms - b.created_at_ms)
      .map((item) => ({ ...item }))
  }

  /**
   * The last-moment hook. Items from the current generation that already passed
   * the observation minimum are merged into one non-waking notice before the
   * experience is compressed. Older generations are discarded immediately.
   */
  flushBeforeCompress(ownerId: string, _info?: BeforeCompressInfo): void {
    this.sweepOwner(ownerId, 'compress')
  }

  /** Timer-driven sweep for one owner; exposed for deterministic tests. */
  sweep(ownerId: string): void {
    this.sweepOwner(ownerId, 'due')
  }

  private sweepOwner(ownerId: string, source: 'due' | 'compress'): void {
    if (this.closed) return
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    if (!target) return
    const now = this.now()
    const generation = target.shortTerm.compressGeneration
    const dropped = new Set<string>()
    for (const item of [...this.items.values()]) {
      if (item.owner_id !== owner) continue
      if (generation > item.compress_generation || now - item.created_at_ms > this.expiryMs) {
        this.removeItem(item.event_id)
        dropped.add(item.event_id)
      }
    }
    const candidates = [...this.items.values()].filter((item) => {
      if (item.owner_id !== owner || dropped.has(item.event_id)) return false
      const age = now - item.created_at_ms
      if (source === 'compress') {
        return item.compress_generation === generation && age >= this.minObservationMs
      }
      return age >= this.delayMs
    })
    if (candidates.length === 0) return
    if (target.getIsSleeping?.() === true) {
      this.scheduleRetry(owner)
      return
    }
    this.deliver(owner, candidates, source)
  }

  private scheduleRetry(ownerId: string): void {
    if (this.retryTimers.has(ownerId) || this.closed) return
    const retryIn = Math.max(10, Math.min(this.delayMs || 10, 30_000))
    const timer = setTimeout(() => {
      this.retryTimers.delete(ownerId)
      this.sweep(ownerId)
    }, retryIn)
    timer.unref?.()
    this.retryTimers.set(ownerId, timer)
  }

  private deliver(
    ownerId: string,
    candidates: AttentionFeedbackItem[],
    source: 'due' | 'compress',
  ): void {
    const target = this.targets.get(ownerId)
    if (!target) return
    const ordered = [...candidates].sort((a, b) => a.created_at_ms - b.created_at_ms)
    const lines = [
      tr('attention.feedback.notice_header', { count: ordered.length }),
      ...ordered.map((item) =>
        tr('attention.feedback.notice_item', {
          event_id: item.event_id,
          channel: item.channel_label || item.channel_key,
          kind: item.kind,
          preview: item.preview,
        }),
      ),
      tr('attention.feedback.notice_hint'),
    ]
    const eventIds = ordered.map((item) => item.event_id)
    target.inbox.push(
      {
        participant_id: NOTICE_PARTICIPANT,
        content: lines.join('\n'),
        conversation_id: null,
        source: NOTICE_SOURCE,
        raw: {
          kind: 'attention_feedback',
          trigger: source,
          event_ids: eventIds,
          compress_generation: target.shortTerm.compressGeneration,
        },
      },
      // Follow-ups are low-priority: they wait for the next natural turn.
      { wake: false },
    )
    for (const item of ordered) this.removeItem(item.event_id)
    log.debug(`Attention feedback follow-up delivered for ${ownerId}`, {
      count: eventIds.length,
      trigger: source,
      event_ids: eventIds,
    })
  }

  private removeItem(eventId: string): void {
    this.items.delete(eventId)
    const timer = this.timers.get(eventId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(eventId)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.timers.clear()
    this.retryTimers.clear()
    this.items.clear()
    for (const owner of [...this.targets.keys()]) this.unregisterTarget(owner)
  }
}
