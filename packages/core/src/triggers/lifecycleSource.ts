import type { TriggerRecord } from '@coworker/contracts'
import type { BubbleEventKind, BubbleLifecycleEvent, BubbleStore } from '../bubble/bubble.js'
import type { TaskChangeEvent, TaskStore } from '../runtime/taskStore.js'
import { truncateTriggerContext } from './policy.js'
import type { CodeJobDoneSnapshot, CodeJobEventSource } from './codeJobEvents.js'
import type {
  TriggerCandidateSink,
  TriggerMatchCandidate,
  TriggerRecordOf,
  TriggerSource,
} from './types.js'

type LifecycleRecord = TriggerRecordOf<'lifecycle'>

/** Compact excerpt length for a bubble conclusion or code job output. */
const EXCERPT_MAX_CHARS = 500

/** Bubble statuses that count as a terminal transition. */
const TERMINAL_BUBBLE_EVENTS: ReadonlySet<BubbleEventKind> = new Set([
  'done',
  'timeout',
  'error',
  'cancelled',
  'interrupted',
  'promoted',
])

/** Runtime components a lifecycle source can observe; every one is optional. */
export interface LifecycleTriggerDependencies {
  tasks?: TaskStore
  bubbles?: BubbleStore
  codeJobs?: CodeJobEventSource
}

/** Options accepted by the constructor; `sink` may live here or be the second argument. */
export interface LifecycleTriggerSourceOptions extends LifecycleTriggerDependencies {
  sink?: TriggerCandidateSink
}

function excerptOf(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return text ? truncateTriggerContext(text, EXCERPT_MAX_CHARS) : ''
}

/**
 * Turns internal lifecycle transitions into trigger candidates:
 * `startup` (reported by the runtime once its recovery finished),
 * `task_status` (TaskStore mutations), `bubble_terminal` (BubbleStore
 * lifecycle events), and `code_job_done` (finished code jobs published by the
 * runtime's tool scope via `CodeJobEventSource`).
 *
 * The source only observes. It never mutates the stores it watches, and the
 * owning runtime passes its own instances, so a sprite never sees the main
 * line's tasks, bubbles, or jobs.
 */
export class LifecycleTriggerSource implements TriggerSource<'lifecycle'> {
  readonly kind = 'lifecycle' as const

  private readonly sink: TriggerCandidateSink
  private readonly tasks: TaskStore | undefined
  private readonly bubbles: BubbleStore | undefined
  private readonly codeJobs: CodeJobEventSource | undefined
  private readonly unsubscribers: Array<() => void> = []
  private records: LifecycleRecord[] = []
  private started = false
  /** A runtime boot reports `startup` exactly once, even across stop/start. */
  private startupNotified = false

  constructor(dependencies: LifecycleTriggerDependencies, sink?: TriggerCandidateSink)
  constructor(options: LifecycleTriggerSourceOptions)
  constructor(
    dependencies: LifecycleTriggerDependencies | LifecycleTriggerSourceOptions,
    maybeSink?: TriggerCandidateSink,
  ) {
    const options = dependencies as LifecycleTriggerSourceOptions
    this.tasks = options.tasks
    this.bubbles = options.bubbles
    this.codeJobs = options.codeJobs
    const sink = maybeSink ?? options.sink
    if (!sink) {
      throw new Error('LifecycleTriggerSource requires a TriggerCandidateSink')
    }
    this.sink = sink
  }

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is LifecycleRecord =>
        record.trigger.kind === 'lifecycle' && record.state.status === 'active',
    )
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.subscribe()
  }

  stop(): void {
    this.started = false
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch {
        // A misbehaving observer must not keep the others attached.
      }
    }
  }

  /**
   * Reports the runtime's startup once. Called by `AgentRuntime.startLoop`
   * after startup recovery, so startup triggers see the recovered state.
   */
  notifyStartup(context: Record<string, unknown> = {}): void {
    if (this.startupNotified) return
    this.startupNotified = true
    for (const record of [...this.records]) {
      if (record.trigger.event !== 'startup') continue
      this.sink.handleCandidate({
        recordId: record.id,
        reason: 'matched',
        matchedAt: new Date(),
        context: { event: 'startup', ...context },
      })
    }
  }

  private subscribe(): void {
    if (this.tasks) {
      this.unsubscribers.push(
        this.tasks.onTaskChange((event) => {
          this.handleTaskChange(event)
        }),
      )
    }
    if (this.bubbles) {
      this.unsubscribers.push(
        this.bubbles.subscribe((event) => {
          this.handleBubbleEvent(event)
        }),
      )
    }
    if (this.codeJobs) {
      this.unsubscribers.push(
        this.codeJobs.onJobFinished((snapshot) => {
          this.handleCodeJobFinished(snapshot)
        }),
      )
    }
  }

  private matches(
    record: LifecycleRecord,
    targetId: string | null,
    status: string | null,
  ): boolean {
    const trimmedTarget = record.trigger.target_id?.trim()
    if (trimmedTarget && trimmedTarget !== targetId) return false
    const statuses = record.trigger.target_statuses
    if (statuses && statuses.length > 0) {
      if (!status) return false
      if (!statuses.some((candidate) => candidate.trim() === status)) return false
    }
    return true
  }

  private handleTaskChange(event: TaskChangeEvent): void {
    const candidates = this.records.filter(
      (record) =>
        record.trigger.event === 'task_status' && this.matches(record, event.taskId, event.status),
    )
    if (candidates.length === 0) return
    for (const record of candidates) {
      this.submit(record, {
        event: 'task_status',
        task_id: event.taskId,
        status: event.status,
        previous_status: event.previousStatus,
        description: event.description,
      })
    }
  }

  private handleBubbleEvent(event: BubbleLifecycleEvent): void {
    if (!TERMINAL_BUBBLE_EVENTS.has(event.kind)) return
    const bubbleId = String(event.bubble['id'] ?? '').trim()
    if (!bubbleId) return
    const status = event.kind
    const candidates = this.records.filter(
      (record) =>
        record.trigger.event === 'bubble_terminal' && this.matches(record, bubbleId, status),
    )
    if (candidates.length === 0) return
    const conclusion = excerptOf(event.bubble['result']) || excerptOf(event.bubble['error'])
    for (const record of candidates) {
      this.submit(record, {
        event: 'bubble_terminal',
        bubble_id: bubbleId,
        status,
        conclusion_excerpt: conclusion,
      })
    }
  }

  private handleCodeJobFinished(snapshot: CodeJobDoneSnapshot): void {
    if (
      snapshot.status !== 'done' &&
      snapshot.status !== 'killed' &&
      snapshot.status !== 'timed_out'
    ) {
      return
    }
    const candidates = this.records.filter(
      (record) =>
        record.trigger.event === 'code_job_done' &&
        this.matches(record, snapshot.job_id, snapshot.status),
    )
    if (candidates.length === 0) return
    const context = {
      event: 'code_job_done',
      job_id: snapshot.job_id,
      language: snapshot.language,
      status: snapshot.status,
      exit_code: snapshot.exit_code,
      stdout_excerpt: excerptOf(snapshot.stdout),
      stderr_excerpt: excerptOf(snapshot.stderr),
    }
    for (const record of candidates) {
      this.submit(record, context)
    }
  }

  private submit(record: LifecycleRecord, context: Record<string, unknown>): void {
    const candidate: TriggerMatchCandidate = {
      recordId: record.id,
      reason: 'matched',
      matchedAt: new Date(),
      context,
    }
    this.sink.handleCandidate(candidate)
  }
}
