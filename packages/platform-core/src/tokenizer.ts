/**
 * The one tokenizer both stores index.
 *
 * The same `search_tokens` text is written on PostgreSQL (`simple` tsvector over
 * a GIN index) and on SQLite (FTS5 `unicode61`), so both stores must cut a text
 * into the same pieces and both engines must treat each piece as one term:
 *
 * - a Han, kana or Hangul run becomes a sliding window of 2-grams; a lone
 *   character is kept as a 1-gram, so a 2-character Chinese word is a term;
 * - a run of letters or digits keeps its word, lowercased;
 * - an identifier whose parts are joined by `-`, `_`, `.`, `/` or `#`, such as
 *   `CORE-108`, also yields the parts glued together, so the whole number stays
 *   one term.
 *
 * A term is therefore only ever `[a-z0-9]+` or two CJK characters. Neither
 * engine re-parses it, and a query built from these terms needs no escaping.
 */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u
const JOINERS = new Set(['-', '_', '.', '/', '#'])

// A Han character is a letter too. It belongs to its own run, never to a word.
const isWord = (char: string) => LETTER_OR_DIGIT.test(char) && !CJK.test(char)

export function tokenize(text: string): string[] {
  const chars = Array.from(text.normalize('NFKC'))
  const tokens: string[] = []
  let index = 0
  while (index < chars.length) {
    const char = chars[index]!
    if (CJK.test(char)) {
      let end = index
      while (end < chars.length && CJK.test(chars[end]!)) end += 1
      const run = chars.slice(index, end)
      if (run.length === 1) tokens.push(run[0]!)
      for (let at = 0; at + 1 < run.length; at += 1) tokens.push(run[at]! + run[at + 1]!)
      index = end
    } else if (isWord(char)) {
      const parts: string[] = []
      let end = index
      while (end < chars.length) {
        if (!isWord(chars[end]!)) {
          // A joiner continues the identifier only when a word follows it.
          if (!parts.length || !JOINERS.has(chars[end]!)) break
          if (end + 1 >= chars.length || !isWord(chars[end + 1]!)) break
          end += 1
          continue
        }
        let word = ''
        while (end < chars.length && isWord(chars[end]!)) word += chars[end++]!
        parts.push(word.toLowerCase())
      }
      tokens.push(...parts)
      if (parts.length > 1) tokens.push(parts.join(''))
      index = end
    } else index += 1
  }
  return tokens
}

/** The indexed form of a text: its terms, once each, separated by single spaces. */
export function searchTokens(text: string): string {
  return [...new Set(tokenize(text))].join(' ')
}
