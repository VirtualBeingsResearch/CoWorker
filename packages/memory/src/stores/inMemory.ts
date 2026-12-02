import { randomUUID } from 'node:crypto'
import type { MemoryRecord } from '@coworker/contracts'
import { includesArchived, matchesMemoryListFilter } from '../filter.js'
import {
  canonicalEntityId,
  displayEntityName,
  edgeMatchesTimeWindow,
  normalizeEntityName,
  type GraphEdge,
  type GraphQueryOptions,
  type GraphQueryResult,
  type MemoryRelationInput,
} from '../graph.js'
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

interface StoredEdge {
  edge: GraphEdge
  vector: Float32Array | null
  document: string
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
  private readonly edges = new Map<string, StoredEdge>()
  /** Lowercased entity name -> id/name, per owner, used for seed matching. */
  private readonly aliases = new Map<string, Map<string, { id: string; name: string }>>()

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

  private rememberAlias(owner: string, id: string, name: string): void {
    let map = this.aliases.get(owner)
    if (!map) {
      map = new Map()
      this.aliases.set(owner, map)
    }
    map.set(normalizeEntityName(name), { id, name: displayEntityName(name) })
  }

  private aliasesFor(owners: string[]): Map<string, { id: string; name: string }> {
    for (const stored of this.edges.values()) {
      if (!owners.some((owner) => isSameMemoryUser(stored.edge.owner, owner))) continue
      this.rememberAlias(stored.edge.owner, stored.edge.subject_id, stored.edge.subject_name)
      this.rememberAlias(stored.edge.owner, stored.edge.object_id, stored.edge.object_name)
    }
    const merged = new Map<string, { id: string; name: string }>()
    for (const owner of owners) {
      const map = this.aliases.get(owner)
      if (!map) continue
      for (const [key, value] of map) merged.set(`${key}|${value.id}`, value)
    }
    return merged
  }

  async applyRelations(
    owner: string,
    relations: MemoryRelationInput[],
    options: {
      sourceMemoryId?: string
      now?: string
      embed?: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
      signal?: AbortSignal
    } = {},
  ): Promise<{ added: number; invalidated: number }> {
    const ownerId = canonicalUserId(owner)
    const now = options.now ?? new Date().toISOString()
    const additions: Array<{
      edge: GraphEdge
      vector: number[] | null
      document: string
    }> = []
    const seenAdditions = new Set<string>()

    for (const relation of relations) {
      const subject = displayEntityName(relation.subject)
      const predicate = displayEntityName(relation.predicate)
      const object = displayEntityName(relation.object)
      if (!subject || !predicate || !object) continue
      const subjectId = canonicalEntityId(subject)
      const objectId = canonicalEntityId(object)
      if (!subjectId || !objectId) continue
      if (relation.op === 'invalidate') continue
      const key = `${subjectId}\u0000${predicate.normalize('NFKC').toLowerCase()}\u0000${objectId}`
      if (seenAdditions.has(key)) continue
      const duplicate = [...this.edges.values()].some(
        ({ edge }) =>
          isSameMemoryUser(edge.owner, ownerId) &&
          edge.valid_to === null &&
          edge.subject_id === subjectId &&
          edge.object_id === objectId &&
          edge.predicate.normalize('NFKC').trim().toLowerCase() ===
            predicate.normalize('NFKC').trim().toLowerCase(),
      )
      if (duplicate) continue
      seenAdditions.add(key)
      additions.push({
        edge: {
          id: `edge_${randomUUID()}`,
          owner: ownerId,
          subject_id: subjectId,
          subject_name: subject,
          predicate,
          object_id: objectId,
          object_name: object,
          valid_from: now,
          valid_to: null,
          ...(options.sourceMemoryId ? { source_memory_id: options.sourceMemoryId } : {}),
        },
        vector: null,
        document: `${subject} ${predicate} ${object}`,
      })
    }

    if (additions.length > 0 && options.embed) {
      try {
        const vectors = await options.embed(
          additions.map(({ document }) => document),
          options.signal,
        )
        additions.forEach((addition, index) => {
          const vector = vectors[index]
          addition.vector = vector && vector.length > 0 ? vector : null
        })
      } catch {
        // Lexical scoring still works when the embedder is unavailable.
      }
    }
    for (const addition of additions) {
      this.edges.set(addition.edge.id, {
        edge: addition.edge,
        vector: toVector(addition.vector),
        document: addition.document,
      })
      this.rememberAlias(ownerId, addition.edge.subject_id, addition.edge.subject_name)
      this.rememberAlias(ownerId, addition.edge.object_id, addition.edge.object_name)
    }

    let invalidated = 0
    for (const [id, stored] of this.edges) {
      const { edge } = stored
      if (!isSameMemoryUser(edge.owner, ownerId) || edge.valid_to !== null) continue
      const match = relations.some(
        (relation) =>
          relation.op === 'invalidate' &&
          canonicalEntityId(displayEntityName(relation.subject)) === edge.subject_id &&
          canonicalEntityId(displayEntityName(relation.object)) === edge.object_id &&
          displayEntityName(relation.predicate).normalize('NFKC').trim().toLowerCase() ===
            edge.predicate.normalize('NFKC').trim().toLowerCase(),
      )
      if (!match) continue
      this.edges.set(id, { ...stored, edge: { ...edge, valid_to: now } })
      invalidated += 1
    }

    return { added: additions.length, invalidated }
  }

  private scoreEdges(
    candidates: StoredEdge[],
    query: string,
    queryVector: number[] | null,
  ): Array<{ stored: StoredEdge; score: number }> {
    const lexical = rankLexically(
      query,
      candidates.map(({ document }) => ({ content: document })),
    )
    return candidates.map((stored, index) => {
      let score = lexical[index] ?? 0
      if (
        queryVector &&
        queryVector.length > 0 &&
        stored.vector &&
        stored.vector.length === queryVector.length
      ) {
        score = 0.8 * cosineSimilarity(queryVector, stored.vector) + 0.2 * score
      }
      return { stored, score }
    })
  }

  private touchingEdges(owners: string[], frontier: Set<string>): StoredEdge[] {
    const out: StoredEdge[] = []
    for (const stored of this.edges.values()) {
      const { edge } = stored
      if (!owners.some((owner) => isSameMemoryUser(edge.owner, owner))) continue
      if (!frontier.has(edge.subject_id) && !frontier.has(edge.object_id)) continue
      out.push(stored)
    }
    return out
  }

  async queryGraph(
    options: GraphQueryOptions & { owners: string[] },
    _signal?: AbortSignal,
  ): Promise<GraphQueryResult> {
    const owners = [
      ...new Set(
        options.owners
          .map((owner) => String(owner ?? '').trim())
          .filter((owner) => owner.length > 0)
          .map((owner) => canonicalUserId(owner)),
      ),
    ]
    if (owners.length === 0) return { edges: [], memoryIds: [] }

    const seeds = new Set<string>()
    const query = options.query.toLowerCase()
    const names = [...this.aliasesFor(owners).values()]
      .map((entry) => ({
        id: entry.id,
        name: entry.name.toLowerCase(),
      }))
      .filter((entry) => entry.name.length > 0)
      .sort((left, right) => right.name.length - left.name.length)
    const matchedNames: string[] = []
    for (const entry of names) {
      if (!query.includes(entry.name)) continue
      if (matchedNames.some((existing) => existing.includes(entry.name))) continue
      seeds.add(entry.id)
      matchedNames.push(entry.name)
    }

    if (options.seedMemoryIds && options.seedMemoryIds.length > 0) {
      const wanted = new Set(options.seedMemoryIds)
      for (const { edge } of this.edges.values()) {
        if (!wanted.has(edge.source_memory_id ?? '')) continue
        if (!owners.some((owner) => isSameMemoryUser(edge.owner, owner))) continue
        if (!edgeMatchesTimeWindow(edge, options.start, options.end)) continue
        seeds.add(edge.subject_id)
        seeds.add(edge.object_id)
      }
    }
    if (seeds.size === 0) return { edges: [], memoryIds: [] }

    const queryVector = options.queryVector ?? null
    const found = new Map<string, { edge: GraphEdge; score: number }>()
    const visited = new Set(seeds)
    const absorb = (
      scored: Array<{ stored: StoredEdge; score: number }>,
    ): Array<{ stored: StoredEdge; score: number }> => {
      for (const { stored, score } of scored) {
        const existing = found.get(stored.edge.id)
        if (existing && existing.score >= score) continue
        found.set(stored.edge.id, { edge: { ...stored.edge, score }, score })
      }
      return scored
    }

    const hopOne = absorb(
      this.scoreEdges(
        this.touchingEdges(owners, seeds).filter(({ edge }) =>
          edgeMatchesTimeWindow(edge, options.start, options.end),
        ),
        options.query,
        queryVector,
      ),
    )
    const neighborScore = new Map<string, number>()
    for (const { stored, score } of hopOne) {
      for (const id of [stored.edge.subject_id, stored.edge.object_id]) {
        if (visited.has(id)) continue
        neighborScore.set(id, Math.max(neighborScore.get(id) ?? 0, score))
      }
    }
    const frontier = [...neighborScore.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, 3)
      .map(([id]) => id)
    for (const id of frontier) visited.add(id)

    const maxHops = options.maxHops ?? 2
    if (maxHops >= 2 && frontier.length > 0) {
      absorb(
        this.scoreEdges(
          this.touchingEdges(owners, new Set(frontier)).filter(({ edge }) =>
            edgeMatchesTimeWindow(edge, options.start, options.end),
          ),
          options.query,
          queryVector,
        ),
      )
    }

    const maxEdges = options.maxEdges ?? 10
    const edges = [...found.values()]
      .map(({ edge, score }) => ({ ...edge, score }))
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) || right.valid_from.localeCompare(left.valid_from),
      )
      .slice(0, maxEdges)
    const memoryIds = [
      ...new Set(edges.map((edge) => edge.source_memory_id ?? '').filter((id) => id.length > 0)),
    ]
    return { edges, memoryIds }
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
    this.edges.clear()
    this.aliases.clear()
  }
}
