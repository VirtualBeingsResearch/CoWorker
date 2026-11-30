import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from './brain.js'
import type { IncomingEvent } from './incomingContent.js'
import type { InboundInterceptor } from './inboxWatcher.js'
import { getLogger } from './logger.js'
import type { MemoryTreeNode, PinnedItem } from './shortTerm.js'

const log = getLogger('core.bubble')

export type BubbleRunStatus = 'running' | 'done' | 'error' | 'cancelled' | 'timeout'

/**
 * Token usage accumulated by one bubble over its whole lifetime, including
 * resumed runs and the summary/vision calls made on its behalf.
 */
export interface BubbleTokenUsage {
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
}

/** Live step a bubble is on, so the parent and the admin UI can show progress. */
export type BubbleActivity = 'idle' | 'thinking' | 'summarizing' | `tool:${string}`

export function emptyBubbleTokenUsage(): BubbleTokenUsage {
  return { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 }
}

function usageCount(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
}

export type BubbleInboxItem =
  | { kind: 'inbound_event'; event: IncomingEvent }
  | { kind: 'bubble_message'; sender_id: string; message: string }

export interface PalaceInjectionRecord {
  palaces: string[]
  tags: string[]
  critical_skills: string[]
  related_skills: string[]
  recalled: Array<{
    id: string
    category: string
    content: string
    metadata?: Record<string, unknown>
  }>
}

function formatBubbleTimestampId(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yy = String(date.getFullYear()).slice(-2)
  return `bbl_${yy}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * Stateful Bubble execution record matching Python `src/coworker/agent/bubble.py`.
 */
export class Bubble {
  readonly id: string
  readonly goal: string
  provider: string
  model: string
  status: BubbleRunStatus = 'running'
  mode: string
  /**
   * Whether the bubble started from a fresh context (`bubble_spawn(
   * fresh_start=true)`). A forked bubble keeps the parent's prompt and tool
   * schemas byte-identical to reuse its prefix cache, so only a fresh bubble
   * hides intercepted tools.
   */
  fresh_start = false
  token_usage: BubbleTokenUsage = emptyBubbleTokenUsage()
  /** What the bubble is doing right now; reset to `idle` when it ends. */
  activity: BubbleActivity = 'idle'
  /**
   * The last step the bubble actually reached. Unlike `activity`, it is kept
   * when the bubble goes idle or terminates, so a failed, cancelled, or timed
   * out bubble still reports where it stopped.
   */
  last_activity: BubbleActivity = 'idle'
  forked_context: WireMessage[]
  forked_tree: MemoryTreeNode[]
  /**
   * Whether the bubble's own short-term memory has compressed. Once true, the
   * live primary no longer starts with `forked_context`, so a resume restores
   * `compressed_context` instead of appending `inner_messages` to the old fork.
   */
  stm_compressed = false
  /**
   * The bubble's full primary memory at the end of a run that compressed it,
   * including the surviving messages and any reinjected identity pin. Kept in
   * memory for the timeout-resume path of this milestone.
   */
  compressed_context: WireMessage[] | null = null
  inner_messages: WireMessage[] = []
  result = ''
  error = ''
  max_cycles: number
  initial_max_cycles: number
  cycles_used = 0
  participant_id = ''
  conversation_id = ''
  handoff_transparency = false
  handoff_notice_active = false
  palaces: string[] = []
  palace_tags: string[] = []
  palace_injection: PalaceInjectionRecord | null = null
  created_at: Date
  finished_at: Date | null = null
  partial_results: string[] = []
  checkpoint_count = 0
  resume_count = 0
  last_resumed_at: Date | null = null
  pinned_items: PinnedItem[] = []
  readonly inbox: BubbleInboxItem[] = []
  controller: AbortController
  promise: Promise<void> | null = null
  brain: Brain | null = null

  constructor(options: {
    id: string
    goal: string
    forkedContext?: WireMessage[]
    maxCycles?: number
    provider?: string
    model?: string
    mode?: string
    createdAt?: Date
  }) {
    this.id = options.id
    this.goal = options.goal
    this.forked_context = [...(options.forkedContext ?? [])]
    this.forked_tree = []
    this.max_cycles = Math.max(1, Math.trunc(options.maxCycles ?? 10))
    this.initial_max_cycles = this.max_cycles
    this.provider = options.provider ?? ''
    this.model = options.model ?? ''
    this.mode = options.mode ?? ''
    this.created_at = options.createdAt ?? new Date()
    this.controller = new AbortController()
  }

  isTerminal(): boolean {
    return (
      this.status === 'done' ||
      this.status === 'error' ||
      this.status === 'cancelled' ||
      this.status === 'timeout'
    )
  }

  elapsedSeconds(now = new Date()): number {
    const end = this.finished_at ?? now
    return Math.max(0, (end.getTime() - this.created_at.getTime()) / 1000)
  }

  /** Adds one provider call's usage to the bubble's lifetime totals. */
  recordTokenUsage(usage: Record<string, number> | null | undefined): void {
    if (!usage) return
    const output = usageCount(usage['output_tokens'])
    this.token_usage.input_tokens += usageCount(usage['input_tokens'])
    this.token_usage.output_tokens += output
    this.token_usage.cached_tokens += usageCount(usage['cached_tokens'])
    // Reasoning tokens are part of output tokens; never let the two contradict.
    this.token_usage.reasoning_tokens += Math.min(output, usageCount(usage['reasoning_tokens']))
  }

  /**
   * Records what the bubble is doing right now and keeps the last non-idle
   * step for the merge message and the completed-bubble history.
   */
  setActivity(activity: BubbleActivity): void {
    this.activity = activity
    if (activity !== 'idle') {
      this.last_activity = activity
    }
  }
}

/**
 * Concurrency-bounded Bubble lifecycle registry with timeout resume & participant routing.
 */
export class BubbleStore {
  private static readonly MAX_HISTORY = 20

  private readonly active = new Map<string, Bubble>()
  private history: Bubble[] = []
  private _maxConcurrent: number
  private _timeoutResumeSeconds: number
  private _paused = false
  private readonly resumeWaiters = new Set<() => void>()

  constructor(options: { maxConcurrent?: number; timeoutResumeSeconds?: number } = {}) {
    this._maxConcurrent =
      typeof options.maxConcurrent === 'number' && options.maxConcurrent >= 1
        ? Math.trunc(options.maxConcurrent)
        : 10
    this._timeoutResumeSeconds =
      typeof options.timeoutResumeSeconds === 'number' &&
      Number.isFinite(options.timeoutResumeSeconds)
        ? Math.max(0, Math.trunc(options.timeoutResumeSeconds))
        : 300
  }

  get maxConcurrent(): number {
    return this._maxConcurrent
  }

  setMaxConcurrent(value: number): void {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      this._maxConcurrent = Math.trunc(value)
    }
  }

  get timeoutResumeSeconds(): number {
    return this._timeoutResumeSeconds
  }

  setTimeoutResumeSeconds(seconds: number): void {
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      this._timeoutResumeSeconds = Math.max(0, Math.trunc(seconds))
    }
  }

  /** Whether running bubbles are parked; see `setPaused`. */
  get paused(): boolean {
    return this._paused
  }

  /**
   * Parks every running bubble until `setPaused(false)`: each stops before its
   * next cycle or tool call, the way an admin pause stops the main loop. A
   * model request or tool call already in progress is left to finish.
   */
  setPaused(paused: boolean): void {
    this._paused = paused
    if (paused) return
    for (const resolve of [...this.resumeWaiters]) {
      this.resumeWaiters.delete(resolve)
      resolve()
    }
  }

  /**
   * Resolves once the store is not paused. A cancelled bubble must still clean
   * up, so an abort of `signal` ends the wait as well.
   */
  waitWhilePaused(signal?: AbortSignal): Promise<void> {
    if (!this._paused || signal?.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        this.resumeWaiters.delete(finish)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      this.resumeWaiters.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  activeCount(): number {
    return this.active.size
  }

  create(options: {
    goal: string
    forkedContext: WireMessage[]
    maxCycles: number
    provider?: string
    model?: string
    mode?: string
  }): Bubble | string {
    if (this.active.size >= this._maxConcurrent) {
      return tr('tool_result.bubble.create_concurrency', {
        max: this._maxConcurrent,
        active: [...this.active.keys()].join(', '),
      })
    }
    const now = new Date()
    const baseId = formatBubbleTimestampId(now)
    let bubbleId = baseId
    let n = 2
    while (this.active.has(bubbleId) || this.history.some((b) => b.id === bubbleId)) {
      bubbleId = `${baseId}_${n}`
      n += 1
    }
    const bubble = new Bubble({
      id: bubbleId,
      goal: options.goal,
      forkedContext: options.forkedContext,
      maxCycles: options.maxCycles,
      provider: options.provider,
      model: options.model,
      mode: options.mode,
      createdAt: now,
    })
    this.active.set(bubbleId, bubble)
    return bubble
  }

  get(bubbleId: string): Bubble | undefined {
    return this.active.get(bubbleId) ?? this.history.find((b) => b.id === bubbleId)
  }

  listActive(): Bubble[] {
    return [...this.active.values()]
  }

  listHistory(): Bubble[] {
    return [...this.history]
  }

  listAll(): Bubble[] {
    return [...this.active.values(), ...this.history]
  }

  /**
   * Return the unambiguous active bubble bound to an inbound message.
   * Mirrors Python `BubbleStore.find_active_for_message`.
   */
  findActiveForMessage(participantId: string, conversationId?: string | null): Bubble | null {
    const candidates = [...this.active.values()].filter(
      (b) => !b.isTerminal() && b.participant_id === participantId,
    )
    if (candidates.length === 0) return null

    if (conversationId) {
      const exact = candidates.filter((b) => b.conversation_id === conversationId)
      if (exact.length === 1) return exact[0]!
      if (exact.length > 1) return null
    }

    const participantOnly = candidates.filter((b) => !b.conversation_id)
    return participantOnly.length === 1 ? participantOnly[0]! : null
  }

  markDone(bubble: Bubble): void {
    if (!bubble.finished_at) {
      bubble.finished_at = new Date()
    }
    this.active.delete(bubble.id)
    this.history = this.history.filter((b) => b.id !== bubble.id)
    this.history.push(bubble)
    if (this.history.length > BubbleStore.MAX_HISTORY) {
      this.history = this.history.slice(-BubbleStore.MAX_HISTORY)
    }
  }

  resume(
    bubbleId: string,
    options: { additionalCycles: number; maxCyclesCap: number },
  ): Bubble | string {
    const bubble = this.get(bubbleId)
    if (!bubble) {
      return tr('tool_result.bubble.missing', { id: bubbleId })
    }
    if (bubble.status !== 'timeout') {
      return tr('tool_result.bubble.resume_wrong_status', {
        id: bubbleId,
        status: bubble.status,
      })
    }
    if (this.active.has(bubble.id)) {
      return tr('tool_result.bubble.resume_ending_cleanup', { id: bubbleId })
    }
    if (!bubble.finished_at) {
      return tr('tool_result.bubble.resume_missing_finished_at', { id: bubbleId })
    }
    if (this._timeoutResumeSeconds <= 0) {
      return tr('tool_result.bubble.resume_disabled')
    }
    const now = new Date()
    const elapsed = Math.max(0, (now.getTime() - bubble.finished_at.getTime()) / 1000)
    if (elapsed > this._timeoutResumeSeconds) {
      return tr('tool_result.bubble.resume_expired', {
        id: bubbleId,
        elapsed: elapsed.toFixed(0),
        window: this._timeoutResumeSeconds,
      })
    }
    if (this.active.size >= this._maxConcurrent) {
      return tr('tool_result.bubble.resume_concurrency', {
        max: this._maxConcurrent,
        active: [...this.active.keys()].join(', '),
      })
    }
    const requested = Math.max(1, Math.trunc(options.additionalCycles))
    const nextMaxCycles = Math.min(options.maxCyclesCap, bubble.max_cycles + requested)
    if (nextMaxCycles <= bubble.cycles_used) {
      return tr('tool_result.bubble.resume_cycle_cap', {
        id: bubbleId,
        cap: options.maxCyclesCap,
      })
    }

    this.history = this.history.filter((b) => b !== bubble)
    this.active.set(bubble.id, bubble)
    bubble.status = 'running'
    bubble.error = ''
    bubble.finished_at = null
    bubble.max_cycles = nextMaxCycles
    bubble.resume_count += 1
    bubble.last_resumed_at = now
    bubble.controller = new AbortController()
    return bubble
  }

  cancel(bubbleId: string): boolean {
    const bubble = this.active.get(bubbleId)
    if (!bubble || bubble.isTerminal()) return false
    bubble.status = 'cancelled'
    bubble.error = tr('bubble.cancelled')
    bubble.finished_at = new Date()
    bubble.controller.abort(new Error('bubble cancelled'))
    return true
  }

  cancelAll(): void {
    for (const id of [...this.active.keys()]) {
      this.cancel(id)
    }
  }
}

const INTERNAL_ROUTER_SOURCES = new Set([
  'alarm',
  'bubble',
  'code_job',
  'compress_memory',
  'system',
  'task_reminder',
  'web_async',
])

/**
 * InboxWatcher interceptor routing participant-bound inbound events directly
 * to an unambiguous active bubble, matching `src/coworker/agent/bubble_router.py`.
 */
export function createBubbleMessageRouter(store: BubbleStore): InboundInterceptor {
  return (event: IncomingEvent): boolean => {
    if (INTERNAL_ROUTER_SOURCES.has(event.source) || !event.participant_id) {
      return false
    }
    const bubble = store.findActiveForMessage(event.participant_id, event.conversation_id)
    if (!bubble) return false
    bubble.inbox.push({ kind: 'inbound_event', event })
    log.info(
      `Routed inbound message from ${event.participant_id}` +
        `${event.conversation_id ? `/${event.conversation_id}` : ''} directly to bubble ${bubble.id}`,
    )
    return true
  }
}
