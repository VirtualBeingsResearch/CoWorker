/**
 * One table of the platform's schema, described once.
 *
 * A repository names a table's columns and key here, and gets its statements
 * back. The same description is what the conformance suite reads the two
 * databases against, so a column one of them forgot cannot go unnoticed.
 * Identifiers only ever come from this file's callers: nothing a client sent
 * is ever an identifier, and `Table` refuses any name but its own spelling.
 */
import type { SqlParam } from './sql.js'

export type ColumnType = 'text' | 'integer' | 'boolean' | 'time' | 'json' | 'binary'

export interface Column {
  readonly name: string
  readonly type: ColumnType
}

const text = (name: string): Column => ({ name, type: 'text' })
const integer = (name: string): Column => ({ name, type: 'integer' })
const boolean = (name: string): Column => ({ name, type: 'boolean' })
const time = (name: string): Column => ({ name, type: 'time' })
const json = (name: string): Column => ({ name, type: 'json' })
const binary = (name: string): Column => ({ name, type: 'binary' })
export const column = { text, integer, boolean, time, json, binary }

/** What is written to a table. */
export type Row = Record<string, SqlParam>

/** Equality on each column. An array matches any of its values; an empty one matches nothing. `null` matches an empty column. */
export type Filters = Record<string, SqlParam | readonly SqlParam[]>

export interface SelectOptions {
  /** An `ORDER BY` list of this file's own column names. */
  order?: string
  limit?: number
  offset?: number
}

export interface Statement {
  readonly sql: string
  readonly params: readonly SqlParam[]
}

const IDENTIFIER = /^[a-z][a-z0-9_]*$/

function identifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new TypeError(`Not a column name of this schema: ${name}`)
  return `"${name}"`
}

export class Table {
  private readonly names: readonly string[]
  /** Columns other than the key's, which an upsert writes back. */
  private readonly written: readonly string[]

  constructor(
    readonly name: string,
    readonly columns: readonly Column[],
    readonly key: readonly string[],
  ) {
    identifier(name)
    if (key.length === 0) throw new TypeError(`Table ${name} has no key`)
    this.names = columns.map(({ name: column }) => identifier(column))
    for (const column of key) {
      identifier(column)
      if (!columns.some(({ name: name }) => name === column))
        throw new TypeError(`Table ${name} key column ${column} is not a column`)
    }
    this.written = columns
      .filter(({ name }) => !key.includes(name))
      .map(({ name }) => identifier(name))
  }

  /** The column names, in order, for a `SELECT`. */
  list(): string {
    return this.names.join(', ')
  }

  /** `WHERE ...` for the filters, appending their parameters to `params`. */
  where(filters: Filters, params: SqlParam[]): string {
    const isList = (value: SqlParam | readonly SqlParam[]): value is readonly SqlParam[] =>
      Array.isArray(value)
    const clauses = Object.entries(filters).map(([name, value]) => {
      identifier(name)
      if (!isList(value)) {
        // Nothing equals null: a row is asked for by its column being empty instead.
        if (value === null) return `${identifier(name)} IS NULL`
        params.push(value)
        return `${identifier(name)} = ?`
      }
      if (value.length === 0) return '0 = 1'
      params.push(...value)
      return `${identifier(name)} IN (${value.map(() => '?').join(', ')})`
    })
    return clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
  }

  select(filters: Filters = {}, options: SelectOptions = {}): Statement {
    const params: SqlParam[] = []
    let sql = `SELECT ${this.list()} FROM ${this.name}${this.where(filters, params)}`
    if (options.order) sql += ` ORDER BY ${options.order}`
    if (options.limit !== undefined) {
      sql += ` LIMIT ?`
      params.push(options.limit)
    }
    if (options.offset !== undefined) {
      sql += ` OFFSET ?`
      params.push(options.offset)
    }
    return { sql, params }
  }

  selectByKey(key: Row): Statement {
    return this.select(key)
  }

  /** Inserts the row, or replaces the row with the same key. */
  upsert(row: Row): Statement {
    const statement = this.insert(row)
    const assign = this.written.map((column) => `${column} = excluded.${column}`)
    return {
      sql: `${statement.sql} ON CONFLICT (${this.key.map(identifier).join(', ')}) DO ${assign.length === 0 ? 'NOTHING' : `UPDATE SET ${assign.join(', ')}`}`,
      params: statement.params,
    }
  }

  /**
   * Inserts the row, and lets the database refuse it when a row with the
   * same key is already there: that row is not replaced, and not borrowed.
   */
  insertNew(row: Row): Statement {
    return this.insert(row)
  }

  /** Inserts the row, and leaves the row with the same key as it is. */
  insertOrIgnore(row: Row): Statement {
    return this.insertOrIgnoreOn(row, this.key)
  }

  /**
   * Inserts the row, and leaves it out when a row with the same values of
   * `conflict` (a unique index of the table) is already there.
   */
  insertOrIgnoreOn(row: Row, conflict: readonly string[]): Statement {
    const statement = this.insert(row)
    for (const column of conflict) identifier(column)
    if (conflict.length === 0) throw new TypeError(`Table ${this.name}: a conflict names columns`)
    return {
      sql: `${statement.sql} ON CONFLICT (${conflict.map(identifier).join(', ')}) DO NOTHING`,
      params: statement.params,
    }
  }

  /**
   * Sets each column of `values` on the rows the filters select. An update
   * always names the rows it touches.
   */
  update(values: Row, filters: Filters): Statement {
    const params: SqlParam[] = []
    const sets = Object.entries(values).map(([name, value]) => {
      identifier(name)
      params.push(value)
      return `${identifier(name)} = ?`
    })
    if (sets.length === 0) throw new TypeError(`Table ${this.name}: an update sets nothing`)
    const where = this.where(filters, params)
    if (where.length === 0) throw new TypeError(`Table ${this.name}: an update needs a filter`)
    return { sql: `UPDATE ${this.name} SET ${sets.join(', ')}${where}`, params }
  }

  private insert(row: Row): Statement {
    const params: SqlParam[] = []
    for (const { name } of this.columns) {
      if (!(name in row)) throw new TypeError(`Table ${this.name}: a row has no ${name}`)
      params.push(row[name]!)
    }
    return {
      sql: `INSERT INTO ${this.name} (${this.list()}) VALUES (${this.names.map(() => '?').join(', ')})`,
      params,
    }
  }

  delete(filters: Filters = {}): Statement {
    const params: SqlParam[] = []
    return { sql: `DELETE FROM ${this.name}${this.where(filters, params)}`, params }
  }

  deleteByKey(key: Row): Statement {
    return this.delete(key)
  }
}

const tables = new Map<string, Table>()

/** Names a table and remembers it, so the schema can be read back as a whole. */
export function table(name: string, columns: readonly Column[], key: readonly string[]): Table {
  const described = new Table(name, columns, key)
  tables.set(name, described)
  return described
}

/** Every table the kernel has named, in the order it named them. */
export function platformTables(): readonly Table[] {
  return [...tables.values()]
}
