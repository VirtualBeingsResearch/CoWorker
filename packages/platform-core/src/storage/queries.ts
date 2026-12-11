/**
 * How a repository talks to the database: a statement in, records out.
 */
import type { SqlExecutor, SqlParam, SqlRow } from './sql.js'
import { cell } from './sql.js'
import type { Statement } from './table.js'

/** Reads a row into a record; what the kernel keeps is plain data. */
export type RowReader<T> = (row: SqlRow) => T

/** Writes a record into the values of a row, in the table's column order. */
export type RowWriter<T> = (record: T) => Record<string, SqlParam>

export class Queries {
  constructor(private readonly db: SqlExecutor) {}

  /** The record of the first row, or `undefined`. */
  async one<T>(statement: Statement, read: RowReader<T>): Promise<T | undefined> {
    const row = await this.db.get(statement.sql, statement.params)
    return row && read(row)
  }

  /** The records of every row. */
  async many<T>(statement: Statement, read: RowReader<T>): Promise<T[]> {
    return (await this.db.all(statement.sql, statement.params)).map(read)
  }

  /** Runs a statement. Resolves to how many rows it changed. */
  async write(statement: Statement): Promise<number> {
    return this.db.run(statement.sql, statement.params)
  }

  /** The record of the first row of a statement written out here. */
  async row<T>(
    sql: string,
    params: readonly SqlParam[],
    read: RowReader<T>,
  ): Promise<T | undefined> {
    const found = await this.db.get(sql, params)
    return found && read(found)
  }

  /** The records of every row of a statement written out here. */
  async rows<T>(sql: string, params: readonly SqlParam[], read: RowReader<T>): Promise<T[]> {
    return (await this.db.all(sql, params)).map(read)
  }

  /** Runs a statement written out here. Resolves to how many rows it changed. */
  async run(sql: string, params: readonly SqlParam[] = []): Promise<number> {
    return this.db.run(sql, params)
  }
}

/** Reads the columns of a table into a record through a few plain readers. */
export const readers = {
  required: cell.text,
  text: cell.text,
  int: cell.int,
  bool: cell.bool,
  time: cell.time,
  json: cell.json,
  binary: cell.binary,
  /** A JSON column the kernel passes around as text. */
  jsonText(value: unknown): string | null {
    if (value === null || value === undefined) return null
    return typeof value === 'string' ? value : JSON.stringify(value)
  },
  /** A JSON column that is a list of strings. */
  strings(value: unknown): string[] {
    const parsed = cell.json<unknown>(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  },
}

/**
 * Puts strings in the order of their bytes, which is the same order on either
 * database. A database reads a name in the order of its own locale, and the
 * two do not agree, so a list that people read is put in order here.
 */
export const byBytes = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
