/**
 * Full-text search over the tokens of the tokenizer (`tokenizer.ts`).
 *
 * A searchable table keeps its text as `search_tokens` and indexes them in
 * the database's own way: PostgreSQL as a `simple` tsvector, SQLite with an
 * FTS5 `unicode61` table beside it. Both are fed the same space-separated
 * tokens and asked for the same thing, so they find the same rows.
 */
import type { SqlDialect } from './sql.js'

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
