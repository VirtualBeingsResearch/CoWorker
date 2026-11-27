const LATIN_WORD = /[a-z0-9]+/g
const CJK_RUN = /[\u4e00-\u9fff]+/g
const STEM_SUFFIXES = [
  'ational',
  'tional',
  'ization',
  'fulness',
  'ousness',
  'iveness',
  'ingly',
  'edly',
  'ally',
  'ation',
  'ment',
  'ness',
  'able',
  'ible',
  'ical',
  'ing',
  'ers',
  'ied',
  'ies',
  'ed',
  'ly',
  'es',
  's',
  'ic',
  'al',
  'y',
] as const

function stemWord(word: string): string {
  if (word.length < 5) return word
  for (const suffix of STEM_SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      return word.slice(0, -suffix.length)
    }
  }
  return word
}

/** Lower-cased Latin word stems plus CJK unigrams and bigrams. */
export function tokenizeMemoryText(text: string): Set<string> {
  const folded = text.toLowerCase()
  const terms = new Set<string>()
  for (const match of folded.matchAll(LATIN_WORD)) {
    const word = match[0]
    terms.add(word)
    const stemmed = stemWord(word)
    if (stemmed !== word) terms.add(stemmed)
  }
  for (const match of folded.matchAll(CJK_RUN)) {
    const run = match[0]
    for (let i = 0; i < run.length; i += 1) {
      terms.add(run[i]!)
      if (i + 1 < run.length) {
        terms.add(run.slice(i, i + 2))
      }
    }
  }
  return terms
}

export interface LexicalDoc {
  content: string
  tags?: string[]
}

/**
 * Lexical relevance for stores that cannot (or need not) run a vector query.
 * Each document scores the share of query weight it contains, where weight is
 * the inverse document frequency inside the scored set, plus a bonus for an
 * exact substring match. Scores stay within [0, 1]; an empty query ranks every
 * document equally.
 */
export function rankLexically(query: string, docs: LexicalDoc[]): number[] {
  const queryText = query.trim()
  const queryTerms = tokenizeMemoryText(queryText)
  if (!queryText || queryTerms.size === 0) {
    return docs.map(() => 1)
  }

  const docTerms = docs.map((doc) => {
    const terms = tokenizeMemoryText(doc.content)
    for (const tag of doc.tags ?? []) {
      for (const term of tokenizeMemoryText(tag)) terms.add(term)
    }
    return terms
  })

  const n = Math.max(docs.length, 1)
  const docFrequency = new Map<string, number>()
  for (const terms of docTerms) {
    for (const term of terms) docFrequency.set(term, (docFrequency.get(term) ?? 0) + 1)
  }

  const needle = queryText.toLowerCase()
  return docs.map((doc, idx) => {
    const terms = docTerms[idx]!
    let raw = 0
    let max = 0
    for (const term of queryTerms) {
      const df = docFrequency.get(term) ?? 0
      const idf = Math.log((n - df + 0.5) / (df + 0.5) + 1.0)
      max += idf
      if (terms.has(term)) raw += idf
    }
    const exact = doc.content.toLowerCase().includes(needle)
    if (exact) {
      raw += queryTerms.size + 1
      max += queryTerms.size + 1
    }
    if (max <= 0) return exact ? 1 : 0
    return Math.min(1, raw / max)
  })
}
