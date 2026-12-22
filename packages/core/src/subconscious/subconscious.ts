import { randomBytes } from 'node:crypto'
import { BubbleStore } from '../bubble/bubble.js'

export type BubbleStatus =
  'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted' | 'promoted'

export interface BubbleSnapshot {
  id: string
  goal: string
  status: BubbleStatus
  result: string | null
  error: string | null
  created_at: string
  finished_at: string | null
}

interface InternalBubble {
  id: string
  goal: string
  status: BubbleStatus
  result: string | null
  error: string | null
  createdAt: string
  finishedAt: string | null
  controller: AbortController
  inbox: string[]
  promise: Promise<void>
}

export type BubbleExecutor = (ctx: {
  id: string
  goal: string
  signal: AbortSignal
  drainMessages: () => string[]
}) => Promise<string>

/**
 * Coordinates both the Python-aligned `BubbleStore` (for real `BubbleMiniLoop` &
 * subconscious threads) and legacy callback-driven `spawn()` tasks.
 */
export class BubbleManager {
  readonly store: BubbleStore
  private readonly bubbles = new Map<string, InternalBubble>()
  private _maxConcurrent: number

  constructor(
    options: {
      maxConcurrent?: number
      timeoutResumeSeconds?: number
      stateDir?: string | null
      maxPersistedSnapshots?: number
      logsDir?: string | null
      workspaceRoot?: string | null
    } = {},
  ) {
    this._maxConcurrent =
      typeof options.maxConcurrent === 'number' && options.maxConcurrent >= 1
        ? Math.trunc(options.maxConcurrent)
        : 10
    this.store = new BubbleStore({
      maxConcurrent: this._maxConcurrent,
      timeoutResumeSeconds: options.timeoutResumeSeconds,
      stateDir: options.stateDir,
      maxPersistedSnapshots: options.maxPersistedSnapshots,
      logsDir: options.logsDir,
      workspaceRoot: options.workspaceRoot,
    })
  }

  get maxConcurrent(): number {
    return this._maxConcurrent
  }

  setMaxConcurrent(value: number): void {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      this._maxConcurrent = Math.trunc(value)
      this.store.setMaxConcurrent(this._maxConcurrent)
    }
  }

  setTimeoutResumeSeconds(seconds: number): void {
    this.store.setTimeoutResumeSeconds(seconds)
  }

  activeCount(): number {
    let count = this.store.activeCount()
    for (const b of this.bubbles.values()) {
      if (b.status === 'running') count += 1
    }
    return count
  }

  spawn(goal: string, executor: BubbleExecutor): string {
    if (this.activeCount() >= this._maxConcurrent) {
      throw new Error(`Maximum concurrent bubbles (${this._maxConcurrent}) reached`)
    }
    const id = `bubble_${randomBytes(4).toString('hex')}`
    const controller = new AbortController()
    const entry: InternalBubble = {
      id,
      goal,
      status: 'running',
      result: null,
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      controller,
      inbox: [],
      promise: Promise.resolve(),
    }

    entry.promise = (async () => {
      try {
        const result = await executor({
          id,
          goal,
          signal: controller.signal,
          drainMessages: () => entry.inbox.splice(0, entry.inbox.length),
        })
        if (entry.status === 'running') {
          entry.status = controller.signal.aborted ? 'cancelled' : 'completed'
          entry.result = result
          entry.finishedAt = new Date().toISOString()
        }
      } catch (err) {
        if (entry.status === 'running') {
          entry.status = controller.signal.aborted ? 'cancelled' : 'failed'
          entry.error = err instanceof Error ? err.message : String(err)
          entry.finishedAt = new Date().toISOString()
        }
      }
    })()

    this.bubbles.set(id, entry)
    return id
  }

  send(id: string, message: string): boolean {
    const b = this.bubbles.get(id)
    if (!b || b.status !== 'running') return false
    b.inbox.push(message)
    return true
  }

  cancel(id: string): boolean {
    if (this.store.cancel(id)) return true
    const b = this.bubbles.get(id)
    if (!b) return false
    if (b.status === 'running') {
      b.status = 'cancelled'
      b.finishedAt = new Date().toISOString()
      b.controller.abort(new Error('bubble cancelled'))
    }
    return true
  }

  get(id: string): BubbleSnapshot | null {
    const b = this.bubbles.get(id)
    if (b) {
      return {
        id: b.id,
        goal: b.goal,
        status: b.status,
        result: b.result,
        error: b.error,
        created_at: b.createdAt,
        finished_at: b.finishedAt,
      }
    }
    const sb = this.store.get(id)
    if (!sb) return null
    return {
      id: sb.id,
      goal: sb.goal,
      status:
        sb.status === 'done'
          ? 'completed'
          : sb.status === 'running' || sb.status === 'waiting'
            ? 'running'
            : sb.status === 'cancelled'
              ? 'cancelled'
              : sb.status === 'interrupted'
                ? 'interrupted'
                : sb.status === 'promoted'
                  ? 'promoted'
                  : 'failed',
      result: sb.result || null,
      error: sb.error || null,
      created_at: sb.created_at.toISOString(),
      finished_at: sb.finished_at ? sb.finished_at.toISOString() : null,
    }
  }

  list(): BubbleSnapshot[] {
    return [...this.bubbles.keys()]
      .map((id) => this.get(id))
      .filter((item): item is BubbleSnapshot => item !== null)
  }

  async waitFor(id: string): Promise<BubbleSnapshot | null> {
    const b = this.bubbles.get(id)
    if (b) {
      await b.promise
      return this.get(id)
    }
    const sb = this.store.get(id)
    if (sb?.promise) {
      await sb.promise
      return this.get(id)
    }
    return null
  }

  cancelAll(): void {
    this.store.cancelAll()
    for (const id of this.bubbles.keys()) {
      this.cancel(id)
    }
  }
}
