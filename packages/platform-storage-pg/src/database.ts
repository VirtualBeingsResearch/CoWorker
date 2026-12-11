/**
 * The platform's SQL over a PostgreSQL connection pool.
 *
 * A statement is written with `?` for each parameter, as it is for SQLite,
 * and numbered here the way PostgreSQL names them. A transaction is one
 * connection of the pool held until it returns, and every statement made
 * inside it (through the repositories, which know nothing of connections)
 * goes to that connection: what a transaction wrote is one unit on either
 * database.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Pool, PoolClient } from 'pg'
import type { SqlDatabase, SqlExecutor, SqlParam, SqlRow } from '@coworker/platform-core'

/**
 * Numbers each `?` of a statement, in order, as PostgreSQL names its
 * parameters. A `?` inside a string, a quoted name or a comment is part of
 * that text and is left alone.
 */
export function numbered(sql: string): string {
  let out = ''
  let at = 0
  for (let i = 0; i < sql.length;) {
    const char = sql[i]!
    if (char === "'" || char === '"') {
      // The string or name runs to its own quote; the quote is doubled inside it.
      let end = i + 1
      while (end < sql.length && (sql[end] !== char || sql[end + 1] === char))
        end += sql[end] === char ? 2 : 1
      out += sql.slice(i, end + 1)
      i = end + 1
    } else if (char === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i)
      const end = newline < 0 ? sql.length : newline
      out += sql.slice(i, end)
      i = end
    } else if (char === '?') {
      out += `$${++at}`
      i += 1
    } else {
      out += char
      i += 1
    }
  }
  return out
}

/** The transaction the current work is inside, and the connection it holds. */
interface Running {
  open: boolean
  client: PoolClient
}

interface Queried {
  rows: SqlRow[]
  rowCount: number | null
}

export class PostgresDatabase implements SqlDatabase {
  readonly dialect = 'postgres' as const

  private readonly inside = new AsyncLocalStorage<Running>()

  /** The pool is the host's to begin with, and is ended by `close`. */
  constructor(readonly pool: Pool) {}

  run(sql: string, params: readonly SqlParam[] = []): Promise<number> {
    return this.query(sql, params).then(({ rowCount }) => rowCount ?? 0)
  }

  get(sql: string, params: readonly SqlParam[] = []): Promise<SqlRow | undefined> {
    return this.query(sql, params).then(({ rows }) => rows[0])
  }

  all(sql: string, params: readonly SqlParam[] = []): Promise<SqlRow[]> {
    return this.query(sql, params).then(({ rows }) => rows)
  }

  async script(sql: string): Promise<void> {
    // With no parameters a script of statements is sent as it is, in one go.
    await this.query(sql)
  }

  async transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const running = this.inside.getStore()
    // A transaction begun inside one is that same transaction.
    if (running?.open) return work(this.executor)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const mine: Running = { open: true, client }
      let result: T
      try {
        result = await this.inside.run(mine, work, this.executor)
      } catch (thrown) {
        mine.open = false
        await client.query('ROLLBACK').catch(() => undefined)
        throw thrown
      }
      mine.open = false
      await client.query('COMMIT')
      return result
    } finally {
      client.release()
    }
  }

  get inTransaction(): boolean {
    return this.inside.getStore()?.open === true
  }

  /** The statements of a transaction; they go to the connection it holds. */
  private readonly executor: SqlExecutor = {
    run: (sql, params) => this.run(sql, params),
    get: (sql, params) => this.get(sql, params),
    all: (sql, params) => this.all(sql, params),
    script: (sql) => this.script(sql),
  }

  isUniqueViolation(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === '23505'
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  /** Asks for a statement on the connection of the transaction this work is in, or on the pool. */
  private async query(sql: string, params?: readonly SqlParam[]): Promise<Queried> {
    const running = this.inside.getStore()
    const text = params === undefined ? sql : numbered(sql)
    const values = params === undefined ? undefined : ([...params] as unknown[])
    if (running?.open) {
      const result = await running.client.query(text, values)
      return { rows: result.rows as SqlRow[], rowCount: result.rowCount }
    }
    const result = await this.pool.query(text, values)
    return { rows: result.rows as SqlRow[], rowCount: result.rowCount }
  }
}
