import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { MemoryRecord } from '@coworker/contracts'
import type { MemorySearchOptions, MemoryStore } from '../interfaces.js'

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

function contentSha256(content: string): string {
  return createHash('sha256').update(content.trim(), 'utf8').digest('hex')
}

function parseIsoMillis(value: string | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * File-backed long-term memory store with an inverted-index query, aligned
 * with Python's `src/coworker/memory/backends/file.py` (`FileBackend`).
 * Compatible with both Python (`timestamp`) and TypeScript (`created_at`/`updated_at`) JSON records.
 */
export class FileMemoryStore implements MemoryStore {
  readonly name = 'file'
  private readonly records = new Map<string, MemoryRecord>()
  private readonly postings = new Map<string, Set<string>>()
  private readonly docTerms = new Map<string, Set<string>>()

  constructor(private readonly directory: string) {}

  async init(): Promise<void> {
    mkdirSync(this.directory, { recursive: true })
    this.records.clear()
    this.postings.clear()
    this.docTerms.clear()

    let files: string[]
    try {
      files = readdirSync(this.directory).filter((name) => name.endsWith('.json'))
    } catch {
      return
    }

    for (const file of files) {
      const fullPath = path.join(this.directory, file)
      try {
        const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>
        const id =
          typeof raw['id'] === 'string' && raw['id'] ? raw['id'] : path.basename(file, '.json')
        const content = typeof raw['content'] === 'string' ? raw['content'] : ''
        if (!content) continue
        const fallbackTs =
          typeof raw['timestamp'] === 'string' && raw['timestamp']
            ? raw['timestamp']
            : new Date().toISOString()
        const createdAt =
          typeof raw['created_at'] === 'string' && raw['created_at']
            ? raw['created_at']
            : fallbackTs
        const updatedAt =
          typeof raw['updated_at'] === 'string' && raw['updated_at'] ? raw['updated_at'] : createdAt
        const tags = Array.isArray(raw['tags'])
          ? [...new Set(raw['tags'].map((t) => String(t)).filter(Boolean))]
          : []
        const record: MemoryRecord = {
          id,
          user_id:
            typeof raw['user_id'] === 'string' && raw['user_id'] ? raw['user_id'] : 'coworker',
          content,
          category:
            typeof raw['category'] === 'string' && raw['category'] ? raw['category'] : 'general',
          tags,
          hash:
            typeof raw['hash'] === 'string' && raw['hash'] ? raw['hash'] : contentSha256(content),
          created_at: createdAt,
          updated_at: updatedAt,
          metadata:
            raw['metadata'] &&
            typeof raw['metadata'] === 'object' &&
            !Array.isArray(raw['metadata'])
              ? (raw['metadata'] as Record<string, unknown>)
              : {},
        }
        this.records.set(record.id, record)
        this.indexAdd(record)
      } catch {
        // Ignore unreadable file
      }
    }
  }

  private writeRecordFile(record: MemoryRecord): void {
    mkdirSync(this.directory, { recursive: true })
    const target = path.join(this.directory, `${record.id}.json`)
    const tmp = `${target}.tmp`
    const payload = {
      id: record.id,
      user_id: record.user_id,
      content: record.content,
      category: record.category,
      tags: record.tags,
      hash: record.hash,
      timestamp: record.updated_at || record.created_at,
      created_at: record.created_at,
      updated_at: record.updated_at,
      metadata: record.metadata,
    }
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    renameSync(tmp, target)
  }

  private indexAdd(record: MemoryRecord): void {
    const terms = tokenizeMemoryText(record.content)
    for (const tag of record.tags) {
      for (const term of tokenizeMemoryText(tag)) {
        terms.add(term)
      }
    }
    this.docTerms.set(record.id, terms)
    for (const term of terms) {
      let bucket = this.postings.get(term)
      if (!bucket) {
        bucket = new Set()
        this.postings.set(term, bucket)
      }
      bucket.add(record.id)
    }
  }

  private indexRemove(id: string): void {
    const prev = this.docTerms.get(id)
    this.docTerms.delete(id)
    if (!prev) return
    for (const term of prev) {
      const bucket = this.postings.get(term)
      if (!bucket) continue
      bucket.delete(id)
      if (bucket.size === 0) {
        this.postings.delete(term)
      }
    }
  }

  async upsert(record: MemoryRecord, _vector?: number[] | null): Promise<void> {
    this.indexRemove(record.id)
    this.records.set(record.id, record)
    this.indexAdd(record)
    this.writeRecordFile(record)
  }

  async findByHash(userId: string, hash: string): Promise<MemoryRecord | null> {
    for (const record of this.records.values()) {
      if (record.user_id === userId && record.hash === hash) {
        return record
      }
    }
    return null
  }

  private matchesFilters(record: MemoryRecord, options: MemorySearchOptions): boolean {
    if (options.user_id && record.user_id !== options.user_id) return false
    if (options.category && record.category !== options.category) return false
    if (options.tags && options.tags.length > 0) {
      const tagSet = new Set(record.tags)
      if (!options.tags.some((t) => tagSet.has(t))) return false
    }
    if (options.start || options.end) {
      const ts = parseIsoMillis(record.created_at) ?? parseIsoMillis(record.updated_at)
      if (ts === null) return false
      const startMs = parseIsoMillis(options.start)
      const endMs = parseIsoMillis(options.end)
      if (startMs !== null && ts < startMs) return false
      if (endMs !== null && ts > endMs) return false
    }
    return true
  }

  private scoreRecord(queryText: string, queryTerms: Set<string>, id: string): number {
    const docTerms = this.docTerms.get(id)
    if (!docTerms) return 0
    const n = Math.max(this.records.size, 1)
    let rawScore = 0
    let maxPossible = 0
    for (const term of queryTerms) {
      const df = this.postings.get(term)?.size ?? 0
      const idf = Math.log((n - df + 0.5) / (df + 0.5) + 1.0)
      maxPossible += idf
      if (docTerms.has(term)) {
        rawScore += idf
      }
    }
    const record = this.records.get(id)
    const needle = queryText.trim().toLowerCase()
    const exactHit = Boolean(record && needle && record.content.toLowerCase().includes(needle))
    if (exactHit) {
      rawScore += queryTerms.size + 1
      maxPossible += queryTerms.size + 1
    }
    if (maxPossible <= 0) return exactHit ? 1 : 0
    return Math.min(1, rawScore / maxPossible)
  }

  async search(options: MemorySearchOptions): Promise<MemoryRecord[]> {
    const queryText = options.query.trim()
    const queryTerms = tokenizeMemoryText(queryText)

    let candidateIds: Iterable<string>
    if (queryTerms.size === 0) {
      candidateIds = this.records.keys()
    } else {
      const hitSet = new Set<string>()
      for (const term of queryTerms) {
        const bucket = this.postings.get(term)
        if (!bucket) continue
        for (const id of bucket) hitSet.add(id)
      }
      candidateIds = hitSet
    }

    const scored: MemoryRecord[] = []
    for (const id of candidateIds) {
      const record = this.records.get(id)
      if (!record || !this.matchesFilters(record, options)) continue
      const score = queryText ? this.scoreRecord(queryText, queryTerms, id) : 1
      if (queryText && score < (options.threshold ?? 0.1)) continue
      scored.push({ ...record, score })
    }

    scored.sort(
      (a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updated_at.localeCompare(a.updated_at),
    )
    return scored.slice(0, options.top_k ?? 8)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.records.get(id) ?? null
  }

  async list(userId: string, limit = 100): Promise<MemoryRecord[]> {
    const out: MemoryRecord[] = []
    for (const record of this.records.values()) {
      if (record.user_id === userId) out.push(record)
    }
    out.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return out.slice(0, limit)
  }

  async delete(id: string): Promise<boolean> {
    const existed = this.records.delete(id)
    if (existed) {
      this.indexRemove(id)
      try {
        rmSync(path.join(this.directory, `${id}.json`), { force: true })
      } catch {
        // Ignore removal errors
      }
    }
    return existed
  }

  async close(): Promise<void> {
    this.records.clear()
    this.postings.clear()
    this.docTerms.clear()
  }
}
