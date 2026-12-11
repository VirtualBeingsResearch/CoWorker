/**
 * The platform's SQL over one `node:sqlite` connection.
 *
 * A statement is written with `?` for each parameter and sent as it is.
 * Everything goes through the one connection, so the connection is held by
 * one piece of work at a time: a statement waits for the transaction that is
 * running, and the statements of a transaction are the only ones on the
 * connection until it returns.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import type { SqlDatabase, SqlExecutor, SqlParam, SqlRow } from '@coworker/platform-core'

/** The transaction the current work is inside, while it is open. */
interface Running {
  open: boolean
}

const SEAT = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
`

export class SqliteDatabase implements SqlDatabase {
  readonly dialect = 'sqlite' as const

  private readonly connection: DatabaseSync
  private readonly inside = new AsyncLocalStorage<Running>()
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false

  /**
   * Opens (or creates) a database file. The directory of the file is created
   * when it does not exist yet.
   */
  constructor(filePath: string) {
    if (filePath !== ':memory:')
      mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true })
    this.connection = new DatabaseSync(filePath)
    this.connection.exec(SEAT)
  }

  run(sql: string, params: readonly SqlParam[] = []): Promise<number> {
    return this.statement(() => Number(this.connection.prepare(sql).run(...params).changes))
  }

  get(sql: string, params: readonly SqlParam[] = []): Promise<SqlRow | undefined> {
    return this.statement(() => {
      const row = this.connection.prepare(sql).get(...params)
      return row ? { ...row } : undefined
    })
  }

  all(sql: string, params: readonly SqlParam[] = []): Promise<SqlRow[]> {
    return this.statement(() =>
      (this.connection.prepare(sql).all(...params) as object[]).map((row) => ({ ...row })),
    )
  }

  script(sql: string): Promise<void> {
    return this.statement(() => {
      this.connection.exec(sql)
    })
  }

  transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const running = this.inside.getStore()
    // A transaction begun inside one is that same transaction.
    if (running?.open) return work(this.executor)
    const mine: Running = { open: true }
    return this.exclusive(async () => {
      this.assertOpen()
      this.connection.exec('BEGIN')
      let result: T
      try {
        result = await this.inside.run(mine, work, this.executor)
      } catch (thrown) {
        mine.open = false
        this.connection.exec('ROLLBACK')
        throw thrown
      }
      mine.open = false
      this.connection.exec('COMMIT')
      return result
    })
  }

  get inTransaction(): boolean {
    return this.inside.getStore()?.open === true
  }

  /** The statements of a transaction; they run on the connection it holds. */
  private readonly executor: SqlExecutor = {
    run: (sql, params) => this.run(sql, params),
    get: (sql, params) => this.get(sql, params),
    all: (sql, params) => this.all(sql, params),
    script: (sql) => this.script(sql),
  }

  isUniqueViolation(error: unknown): boolean {
    return error instanceof Error && /UNIQUE constraint failed/.test(error.message)
  }

  close(): Promise<void> {
    return this.exclusive(() => {
      if (this.closed) return
      this.connection.close()
      this.closed = true
    })
  }

  /**
   * Makes a statement now when the connection is held by the transaction
   * this work belongs to, and otherwise in its turn.
   */
  private statement<T>(work: () => T): Promise<T> {
    if (this.inside.getStore()?.open) return Promise.resolve().then(work)
    return this.exclusive(work)
  }

  /** Queues `work` to run alone, after everything queued before it. */
  private exclusive<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(work, work)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('The database is closed')
  }
}
