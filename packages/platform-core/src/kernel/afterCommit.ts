/**
 * What must follow a write, once the write cannot be taken back.
 *
 * A service writes inside `run` and schedules what tells the rest of the
 * platform of it: an event, a push to a live connection. That runs only after
 * the transaction has committed, so nothing is ever told of a write that was
 * rolled back. A write made inside a transaction that was already open joins
 * that one, and what it schedules waits for the commit of the outermost.
 *
 * Every write of the kernel goes through here. A transaction opened on the
 * database directly leaves no place to keep what should follow it, so `run`
 * refuses to schedule inside one rather than let it run before the commit.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { SqlDatabase } from '../storage/sql.js'

export type CommitEffect = () => void | Promise<void>

export type ScheduleEffect = (effect: CommitEffect) => void

export interface AfterCommitOptions {
  /** Told when what was scheduled to follow a commit failed. The write is kept either way. */
  onEffectError?: (error: unknown) => void
}

export class AfterCommit {
  private readonly pending = new AsyncLocalStorage<CommitEffect[]>()

  constructor(
    private readonly db: Pick<SqlDatabase, 'transaction' | 'inTransaction'>,
    private readonly options: AfterCommitOptions = {},
  ) {}

  /**
   * Runs `work` in one transaction. What `work` schedules with the function it
   * is given runs after that transaction has committed, in the order it was
   * scheduled, and each on its own: one that fails keeps the next from
   * nothing.
   */
  async run<T>(work: (schedule: ScheduleEffect) => Promise<T>): Promise<T> {
    const outer = this.pending.getStore()
    if (outer) {
      if (!this.db.inTransaction)
        throw new TypeError('AfterCommit.run was called from outside the transaction it belongs to')
      // Part of a transaction opened around this one: its commit is what is waited for.
      return work((effect) => {
        outer.push(effect)
      })
    }
    if (this.db.inTransaction)
      throw new TypeError(
        'A write inside a transaction has to be made through AfterCommit.run, or what follows the commit would run before it',
      )
    const effects: CommitEffect[] = []
    const result = await this.db.transaction(() =>
      // Inside the transaction the work is also inside its own list of effects,
      // so that a write made there knows it is part of this one.
      this.pending.run(effects, () =>
        work((effect) => {
          effects.push(effect)
        }),
      ),
    )
    for (const effect of effects) {
      try {
        await effect()
      } catch (error) {
        this.options.onEffectError?.(error)
      }
    }
    return result
  }
}
