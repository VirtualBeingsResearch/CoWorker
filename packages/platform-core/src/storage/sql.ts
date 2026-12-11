/**
 * The least a SQL database gives the platform's repositories.
 *
 * Every statement is written once, here in the kernel, in the SQL both
 * databases speak: `?` marks a parameter, and a value is a string, a number,
 * `null` or bytes. A timestamp is an ISO-8601 string, a flag is `1` or `0`,
 * a JSON document is its text, and a document's CRDT state is its bytes.
 * The two stores differ only in how they keep those, which is why one
 * conformance suite can hold both to the same behaviour.
 */
export type SqlParam = string | number | null | Uint8Array

/** A row as a database returns it: column names and whatever the driver reads back. */
export type SqlRow = Record<string, unknown>

export interface SqlExecutor {
  /** Runs a statement that returns no rows. Resolves to how many rows it changed. */
  run(sql: string, params?: readonly SqlParam[]): Promise<number>
  /** The first row of a query, or `undefined` when there is none. */
  get(sql: string, params?: readonly SqlParam[]): Promise<SqlRow | undefined>
  /** Every row of a query. */
  all(sql: string, params?: readonly SqlParam[]): Promise<SqlRow[]>
  /** Runs a script of statements with no parameters, such as a migration. */
  script(sql: string): Promise<void>
}

export type SqlDialect = 'sqlite' | 'postgres'

export interface SqlDatabase extends SqlExecutor {
  readonly dialect: SqlDialect
  /**
   * Runs `work` on one connection, with everything it writes held until it
   * returns. Nothing it wrote stays when it throws. Called from within a
   * transaction, it joins that transaction.
   */
  transaction<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T>
  /** Whether the code asking is inside a transaction that has not committed yet. */
  readonly inTransaction: boolean
  /** Whether a failed statement was refused for a value a unique index already holds. */
  isUniqueViolation(error: unknown): boolean
  close(): Promise<void>
}

/**
 * Runs `work`, and reports a value a unique index already holds as the
 * platform's own error for it. Any other failure is left as it is.
 */
export async function uniqueAs<T>(
  db: Pick<SqlDatabase, 'isUniqueViolation'>,
  conflict: () => Error,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work()
  } catch (thrown) {
    throw db.isUniqueViolation(thrown) ? conflict() : thrown
  }
}

/** Reads what a driver returns as the value the kernel works with. */
export const cell = {
  text(value: unknown): string | null {
    if (value === null || value === undefined) return null
    return typeof value === 'string' ? value : String(value)
  },
  int(value: unknown): number {
    // PostgreSQL reads a 64-bit integer back as text; the number still fits.
    return Number(value)
  },
  /** A flag: PostgreSQL reads a boolean, SQLite an integer. */
  bool(value: unknown): boolean {
    return value === true || value === 1 || value === '1' || value === 't'
  },
  /** A timestamp as it was written, whatever precision the database kept. */
  time(value: unknown): string | null {
    if (value === null || value === undefined) return null
    return value instanceof Date ? value.toISOString() : String(value)
  },
  /** A JSON document. PostgreSQL has already parsed it; SQLite kept the text. */
  json<T>(value: unknown): T {
    return (typeof value === 'string' ? (JSON.parse(value) as T) : (value as T)) as T
  },
  /** Bytes, as either driver reads a BLOB or a BYTEA back: plain bytes, never a driver’s own kind. */
  binary(value: unknown): Uint8Array | null {
    if (value === null || value === undefined) return null
    if (!(value instanceof Uint8Array)) return Uint8Array.from(value as Iterable<number>)
    // PostgreSQL reads a BYTEA back as a Buffer, which compares unequal to the bytes written.
    return value.constructor === Uint8Array ? value : new Uint8Array(value)
  },
}
