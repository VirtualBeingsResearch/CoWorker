import type { MemoryRecord } from '@coworker/contracts'
import { includesArchived, matchesMemoryListFilter } from '../filter.js'
import type {
  MemoryDeleteOptions,
  MemoryListFilter,
  MemorySearchOptions,
  MemoryStore,
} from '../interfaces.js'
import { rankLexically } from '../lexical.js'
import { canonicalUserId, isSameMemoryUser } from '../users.js'

interface StoredMemory {
  record: MemoryRecord
  vector: Float32Array | null
}

function isActive(record: MemoryRecord): boolean {
  return (record.status ?? 'active') === 'active'
}

function cloneRecord(record: MemoryRecord): MemoryRecord {
  return {
    ...record,
    tags: [...record.tags],
    metadata: { ...record.metadata },
  }
}

function toVector(vector?: number[] | null): Float32Array | null {
  if (!vector || vector.length === 0) return null
  return new Float32Array(vector)
}

function cosineSimilarity(query: number[], stored: Float32Array): number {
  if (query.length !== stored.length || query.length === 0) return 0
  let dot = 0
  let queryNorm = 0
  let storedNorm = 0
  for (let i = 0; i < query.length; i += 1) {
    const q = query[i] ?? 0
    const s = stored[i] ?? 0
    dot += q * s
    queryNorm += q * q
    storedNorm += s * s
  }
  const denominator = Math.sqrt(queryNorm) * Math.sqrt(storedNorm)
  if (denominator === 0) return 0
  // Cosine similarity mapped to [0, 1], as the other vector stores score it.
  return Math.max(0, Math.min(1, (dot / denominator + 1) / 2))
}

function parseIsoMillis(value: string | undefined): number | null {
  if (!value) return null
  const millis = Date.parse(value)
  return Number.isFinite(millis) ? millis : null
}

/** Inclusive ISO bounds on creation time, falling back to the update time. */
function matchesTimeRange(record: MemoryRecord, start?: string, end?: string): boolean {
  if (!start && !end) return true
  const timestamp = parseIsoMillis(record.created_at) ?? parseIsoMillis(record.updated_at)
  if (timestamp === null) return false
  const startMillis = parseIsoMillis(start)
  const endMillis = parseIsoMillis(end)
  if (startMillis !== null && timestamp < startMillis) return false
  if (endMillis !== null && timestamp > endMillis) return false
  return true
}

/**
 * Lightweight in-process memory store used by tests that need a
 * `MemoryStore` accepting vectors without touching disk or `node:sqlite`.
 *
 * It is deliberately not a selectable runtime backend: production runs with
 * `FileMemoryStore` (the `file` backend) or `ChromaHttpMemoryStore` (the
 * `mem0`/Chroma backend). Records and optional Float32 vectors live in a
 * `Map` for the lifetime of the instance; `close()` discards them.
 *
 * Search mirrors the lexical and hybrid behavior the removed SQLite store
 * exposed: owner aliases are equivalent, filters are applied before ranking,
 * and a matching query vector contributes `0.8 * vector + 0.2 * lexical`.
 */
export class InMemoryMemoryStore implements MemoryStore {
  readonly name = 'memory'
  readonly usesVectors = true
  readonly supportsSearch = true
  private readonly records = new Map<string, StoredMemory>()

  async init(): Promise<void> {
    // The map is ready from construction; there is nothing to open.
  }

  async upsert(record: MemoryRecord, vector?: number[] | null): Promise<void> {
    this.records.set(record.id, {
      record: cloneRecord(record),
      vector: toVector(vector),
    })
  }

  async findByHash(userId: string, hash: string): Promise<MemoryRecord | null> {
    for (const stored of this.records.values()) {
      if (
        isActive(stored.record) &&
        stored.record.hash === hash &&
        isSameMemoryUser(stored.record.user_id, userId)
      ) {
        return cloneRecord(stored.record)
      }
    }
    return null
  }

  async search(options: MemorySearchOptions): Promise<MemoryRecord[]> {
    const owner = options.user_id ? canonicalUserId(options.user_id) : null
    const filterTags = options.tags && options.tags.length > 0 ? options.tags : null
    const candidates: StoredMemory[] = []

    for (const stored of this.records.values()) {
      const { record } = stored
      if (options.include_archived !== true && !isActive(record)) continue
      if (owner && !isSameMemoryUser(record.user_id, owner)) continue
      if (options.category && record.category !== options.category) continue
      if (filterTags) {
        const recordTags = new Set(record.tags)
        if (!filterTags.some((tag) => recordTags.has(tag))) continue
      }
      if (!matchesTimeRange(record, options.start, options.end)) continue
      candidates.push(stored)
    }

    const lexical = rankLexically(
      options.query,
      candidates.map(({ record }) => ({ content: record.content, tags: record.tags })),
    )
    const threshold = options.threshold ?? 0.1
    const queryVector = options.queryVector ?? null
    const scored: Array<{ record: MemoryRecord; score: number }> = []

    for (const [index, candidate] of candidates.entries()) {
      const lexicalScore = lexical[index] ?? 0
      let score = lexicalScore
      if (queryVector && candidate.vector && candidate.vector.length === queryVector.length) {
        score = 0.8 * cosineSimilarity(queryVector, candidate.vector) + 0.2 * lexicalScore
      }
      if (score < threshold) continue
      scored.push({
        record: { ...cloneRecord(candidate.record), score: Number(score.toFixed(4)) },
        score,
      })
    }

    // Newest first among equals, as the file and Chroma stores rank ties.
    scored.sort(
      (left, right) =>
        right.score - left.score || right.record.updated_at.localeCompare(left.record.updated_at),
    )
    return scored.slice(0, options.top_k ?? 8).map(({ record }) => record)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const stored = this.records.get(id)
    return stored ? cloneRecord(stored.record) : null
  }

  async list(userId: string, limit = 100, filter?: MemoryListFilter): Promise<MemoryRecord[]> {
    const matches: MemoryRecord[] = []
    for (const { record } of this.records.values()) {
      if (!includesArchived(filter) && !isActive(record)) continue
      if (!isSameMemoryUser(record.user_id, userId)) continue
      if (!matchesMemoryListFilter(record, filter)) continue
      matches.push(cloneRecord(record))
    }
    matches.sort((left, right) => right.updated_at.localeCompare(left.updated_at))
    return matches.slice(0, limit)
  }

  async delete(id: string, options: MemoryDeleteOptions = {}): Promise<boolean> {
    const stored = this.records.get(id)
    if (!stored) return false
    if (options.hard === true) return this.records.delete(id)
    const record: MemoryRecord = {
      ...stored.record,
      status: options.status ?? 'archived',
    }
    if (options.supersededBy) record.superseded_by = options.supersededBy
    else delete record.superseded_by
    this.records.set(id, { ...stored, record })
    return true
  }

  async restore(id: string): Promise<MemoryRecord | null> {
    const stored = this.records.get(id)
    if (!stored) return null
    const restored: MemoryRecord = { ...stored.record, status: 'active' }
    delete restored.superseded_by
    this.records.set(id, { ...stored, record: restored })
    return cloneRecord(restored)
  }

  async close(): Promise<void> {
    this.records.clear()
  }
}
