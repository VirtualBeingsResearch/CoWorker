/**
 * Full-text search over the tokens of the tokenizer (`tokenizer.ts`).
 *
 * A searchable table keeps its text as `search_tokens` and indexes them in
 * the database's own way: PostgreSQL as a `simple` tsvector, SQLite with an
 * FTS5 `unicode61` table beside it. Both are fed the same space-separated
 * tokens and asked for the same thing, so they find the same rows.
 */
import type { SqlDatabase, SqlDialect } from './sql.js'
import { cell } from './sql.js'

export interface SearchTerms {
  /** Star the last token, so a word still being typed finds its completions. */
  prefixLast?: boolean
}

/**
 * What to ask the database for: every token must appear. `null` when the
 * words gave nothing to search for, which matches nothing rather than all.
 */
export function searchParam(
  dialect: SqlDialect,
  tokens: readonly string[],
  terms: SearchTerms = {},
): string | null {
  const words = [...new Set(tokens.map((token) => token.replace(/[^\p{L}\p{N}]/gu, '')))].filter(
    (token) => token.length > 0,
  )
  if (words.length === 0) return null
  if (dialect === 'postgres') {
    if (terms.prefixLast) words[words.length - 1] = `${words[words.length - 1]}:*`
    return words.join(' & ')
  }
  const quoted = (word: string) => `"${word.replaceAll('"', '""')}"`
  const last = words.length - 1
  return words
    .map((word, at) => (terms.prefixLast && at === last ? `${quoted(word)}*` : quoted(word)))
    .join(' ')
}

/**
 * The predicate of a match, for a table that keeps `search_tokens`. It takes
 * one parameter: the result of `searchParam`.
 */
export function searchPredicate(dialect: SqlDialect, table: string): string {
  return dialect === 'postgres'
    ? `${table}."search_vector" @@ to_tsquery('simple', ?)`
    : `${table}."rowid" IN (SELECT "rowid" FROM ${table}_fts WHERE ${table}_fts MATCH ?)`
}

/** A part of the platform that can be searched: one table that keeps `search_tokens`. */
export interface SearchSource {
  readonly module: 'im' | 'doc' | 'work' | 'drive'
  readonly table: string
  /** A column of the row, or columns joined to write an object's canonical URI. */
  readonly uri: string
  /** The column of what a hit is called. */
  readonly title: string
  /** The column of when it last changed. The newest hit comes first. */
  readonly updated_at: string
  /** The column of the Space a row belongs to. */
  readonly space: string
  /** The column that says when a row was archived. An archived row is not a candidate. */
  readonly archived_at?: string
}

export interface SearchInput {
  space_id: string
  /** Words already cut into tokens by the tokenizer. */
  tokens: readonly string[]
  modules?: readonly SearchSource['module'][]
  terms?: SearchTerms
  limit?: number
}

/** Something in a Space that matches. Whether the caller may see it is not decided here. */
export interface SearchHit {
  module: SearchSource['module']
  object_uri: string
  title: string
  updated_at: string | null
}

/** A column name, or column names and string literals joined with `||`. Nothing else is a column. */
const COLUMN =
  /^(?:[a-z][a-z0-9_]*|"[a-z_]+"|'[^']*')(?:\s*\|\|\s*(?:[a-z][a-z0-9_]*|"[a-z_]+"|'[^']*'))*$/

const column = (expression: string): string => {
  if (!COLUMN.test(expression))
    throw new TypeError(`Not a column of a searchable table: ${expression}`)
  return expression
}

/**
 * Asks every searchable table for what matches the same tokens, and puts
 * the newest first. Each module registers its tables here. A hit is only a
 * candidate: who may see it is the caller's to decide, object by object.
 */
export class SearchIndex {
  private readonly sources: SearchSource[] = []

  constructor(private readonly db: SqlDatabase) {}

  /** Registers a table to be searched. Registering the same table again changes nothing. */
  add(source: SearchSource): this {
    for (const part of [
      source.uri,
      source.title,
      source.updated_at,
      source.space,
      source.table,
      source.archived_at,
    ])
      if (part) column(part)
    if (!this.sources.some((known) => known.table === source.table)) this.sources.push(source)
    return this
  }

  /** What the modules registered. */
  registered(): readonly SearchSource[] {
    return this.sources
  }

  async search(input: SearchInput): Promise<SearchHit[]> {
    const limit = input.limit ?? 50
    const param = searchParam(this.db.dialect, input.tokens, input.terms)
    // Words that gave no token match nothing: an empty search is not every object.
    if (param === null) return []
    const sources = this.sources.filter(
      (source) => !input.modules || input.modules.includes(source.module),
    )
    const hits = (
      await Promise.all(
        sources.map(async (source) => {
          const sql =
            `SELECT ${source.uri} AS object_uri, ${source.title} AS title, ` +
            `${source.updated_at} AS updated_at FROM ${source.table}` +
            ` WHERE ${source.space} = ? AND ${searchPredicate(this.db.dialect, source.table)}` +
            (source.archived_at ? ` AND ${source.table}.${source.archived_at} IS NULL` : '') +
            // The newest matches are the ones a limit keeps. Which rows a
            // database hands over when asked for none in particular is its own
            // affair, and is not the same from one to the next.
            ` ORDER BY ${source.updated_at} DESC, ${source.uri} LIMIT ?`
          const rows = await this.db.all(sql, [input.space_id, param, limit])
          return rows.map((row): SearchHit => ({
            module: source.module,
            object_uri: cell.text(row.object_uri)!,
            title: cell.text(row.title)!,
            updated_at: cell.time(row.updated_at),
          }))
        }),
      )
    ).flat()
    return hits
      .sort((left, right) =>
        (right.updated_at ?? '') < (left.updated_at ?? '')
          ? -1
          : (right.updated_at ?? '') > (left.updated_at ?? '')
            ? 1
            : Buffer.compare(Buffer.from(left.object_uri), Buffer.from(right.object_uri)),
      )
      .slice(0, limit)
  }
}
