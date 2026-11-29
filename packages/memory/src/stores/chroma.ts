import type { MemoryRecord } from '@coworker/contracts'
import { rankLexically } from '../lexical.js'
import type { MemorySearchOptions, MemoryStore } from '../interfaces.js'
import { canonicalUserId, userIdsEquivalentTo } from '../users.js'

export interface ChromaHttpStoreOptions {
  baseUrl: string
  /** Collection holding real embeddings. Shared with the Python mem0 data. */
  collectionName?: string
  /** Collection for hash vectors written while no embedder is configured. */
  fallbackCollectionName?: string
  tenant?: string
  database?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** Recoverable conditions the operator should know about; each fires once. */
  onWarning?: (warning: ChromaStoreWarning) => void
}

export type ChromaStoreWarning =
  | { code: 'embedding_dimension_mismatch'; detail: string }
  | { code: 'embedding_request_failed'; detail: string }

type Where = Record<string, unknown>

interface CollectionEntry {
  id: string
  doc: string
  meta: Record<string, unknown>
  distance?: number
}

interface CollectionGetResponse {
  ids?: string[]
  documents?: Array<string | null>
  metadatas?: Array<Record<string, unknown> | null>
}

/** A query answers one inner array per query vector; exactly one is always sent. */
interface CollectionQueryResponse {
  ids?: string[][]
  documents?: Array<Array<string | null>>
  metadatas?: Array<Array<Record<string, unknown> | null>>
  distances?: number[][]
}

const FALLBACK_VECTOR_DIM = 128
const DEFAULT_COLLECTION = 'memories'
const DEFAULT_FALLBACK_COLLECTION = 'memories_lexical'
/** Upper bound on records pulled for one lexical pass. */
const LEXICAL_SCAN_LIMIT = 2000
/** Vector candidates requested before tag and time filters narrow them. */
const MAX_VECTOR_CANDIDATES = 100

/**
 * Deterministic normalized n-gram hash projection used as a lexical vector
 * fallback when no external embedding API is configured (`NoopEmbedder`). It is
 * only ever stored in the dedicated fallback collection, so it can never clash
 * with the dimension of real embeddings.
 */
export function lexicalFallbackVector(text: string, dims = FALLBACK_VECTOR_DIM): number[] {
  const vec = new Array<number>(dims).fill(0)
  const normalized = text.trim().toLowerCase()
  if (!normalized) {
    vec[0] = 1
    return vec
  }
  const addFeature = (token: string, weight: number) => {
    let h = 2166136261
    for (let i = 0; i < token.length; i += 1) {
      h ^= token.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    const idx = (h >>> 0) % dims
    const sign = ((h >>> 31) & 1) === 0 ? 1 : -1
    vec[idx] = (vec[idx] ?? 0) + sign * weight
  }
  for (const word of normalized.split(/\s+/).filter(Boolean)) {
    addFeature(`w:${word}`, 1.0)
  }
  for (let i = 0; i <= normalized.length - 3; i += 1) {
    addFeature(`c:${normalized.slice(i, i + 3)}`, 0.5)
  }
  if (normalized.length < 3) {
    addFeature(`s:${normalized}`, 1.0)
  }
  let normSq = 0
  for (let i = 0; i < dims; i += 1) {
    normSq += (vec[i] ?? 0) ** 2
  }
  if (normSq === 0) {
    vec[0] = 1
    return vec
  }
  const norm = Math.sqrt(normSq)
  return vec.map((v) => v / norm)
}

/** Tags were stored as a JSON string by Python and TypeScript alike. */
function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((t) => String(t)).filter(Boolean)
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) return parsed.map((t) => String(t)).filter(Boolean)
  } catch {
    // Fall through: older records may hold a Python list literal.
  }
  return [...raw.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!).filter(Boolean)
}

function firstString(meta: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = meta[key]
    if (typeof value === 'string' && value) return value
  }
  return ''
}

function parseIsoMillis(value: string | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Chroma server store speaking the v2 HTTP API.
 *
 * Two collections keep upgrade and embedder changes safe:
 * - `memories` holds real embeddings and is shared with Python's mem0 data.
 * - `memories_lexical` holds hash vectors written while no embedder is
 *   configured, so adding them can never collide with a 768-dimensional
 *   legacy collection.
 *
 * Without a usable query vector (or when the vector's dimension does not match
 * the collection), search ranks records lexically instead of failing.
 */
export class ChromaHttpMemoryStore implements MemoryStore {
  readonly name = 'chroma'
  readonly usesVectors = true
  private readonly baseUrl: string
  private readonly collectionName: string
  private readonly fallbackCollectionName: string
  private readonly tenant: string
  private readonly database: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly onWarning: ((warning: ChromaStoreWarning) => void) | undefined
  private primaryId: string | null = null
  private fallbackId: string | null = null
  private readonly warned = new Set<string>()

  constructor(options: ChromaHttpStoreOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.collectionName = options.collectionName ?? DEFAULT_COLLECTION
    this.fallbackCollectionName = options.fallbackCollectionName ?? DEFAULT_FALLBACK_COLLECTION
    this.tenant = options.tenant ?? 'default_tenant'
    this.database = options.database ?? 'default_database'
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.onWarning = options.onWarning
  }

  private apiBase(): string {
    return `${this.baseUrl}/api/v2/tenants/${this.tenant}/databases/${this.database}`
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchImpl(url, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new Error(`Chroma HTTP ${res.status} (${url}): ${text}`)
    }
    return (await res.json()) as T
  }

  async probe(): Promise<void> {
    await this.requestJson(`${this.baseUrl}/api/v2/heartbeat`, { method: 'GET' })
  }

  async init(): Promise<void> {
    await this.probe()
    this.primaryId = await this.ensureCollection(this.collectionName)
    this.fallbackId = await this.ensureCollection(this.fallbackCollectionName)
  }

  private async ensureCollection(name: string): Promise<string> {
    const col = await this.requestJson<{ id: string }>(`${this.apiBase()}/collections`, {
      method: 'POST',
      body: JSON.stringify({ name, get_or_create: true }),
    })
    return col.id
  }

  private requirePrimary(): string {
    if (!this.primaryId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.primaryId
  }

  private requireFallback(): string {
    if (!this.fallbackId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.fallbackId
  }

  private warnOnce(warning: ChromaStoreWarning): void {
    if (this.warned.has(warning.code)) return
    this.warned.add(warning.code)
    try {
      this.onWarning?.(warning)
    } catch {
      // A reporting hook must never break memory access.
    }
  }

  private userWhere(userId: string | undefined): Where | null {
    if (!userId) return null
    const ids = userIdsEquivalentTo(userId)
    return ids.length > 1 ? { user_id: { $in: ids } } : { user_id: ids[0] }
  }

  private buildWhere(options: { user_id?: string; category?: string }): Where | undefined {
    const clauses: Where[] = []
    const user = this.userWhere(options.user_id)
    if (user) clauses.push(user)
    if (options.category) clauses.push({ category: options.category })
    if (clauses.length === 0) return undefined
    if (clauses.length === 1) return clauses[0]
    return { $and: clauses }
  }

  private static toEntries(res: CollectionGetResponse): CollectionEntry[] {
    const ids = res.ids ?? []
    return ids.map((id, idx) => ({
      id,
      doc: res.documents?.[idx] ?? '',
      meta: res.metadatas?.[idx] ?? {},
    }))
  }

  private async fetchWhere(
    collectionId: string,
    where: Where | undefined,
    limit: number,
  ): Promise<CollectionEntry[]> {
    const res = await this.requestJson<CollectionGetResponse>(
      `${this.apiBase()}/collections/${collectionId}/get`,
      { method: 'POST', body: JSON.stringify({ ...(where ? { where } : {}), limit }) },
    )
    return ChromaHttpMemoryStore.toEntries(res)
  }

  private async fetchIds(collectionId: string, ids: string[]): Promise<CollectionEntry[]> {
    const res = await this.requestJson<CollectionGetResponse>(
      `${this.apiBase()}/collections/${collectionId}/get`,
      { method: 'POST', body: JSON.stringify({ ids }) },
    )
    return ChromaHttpMemoryStore.toEntries(res)
  }

  private async queryVectors(
    collectionId: string,
    vector: number[],
    where: Where | undefined,
    nResults: number,
  ): Promise<CollectionEntry[]> {
    const res = await this.requestJson<CollectionQueryResponse>(
      `${this.apiBase()}/collections/${collectionId}/query`,
      {
        method: 'POST',
        body: JSON.stringify({ query_embeddings: [vector], n_results: nResults, where }),
      },
    )
    const ids = res.ids?.[0] ?? []
    return ids.map((id, idx) => ({
      id,
      doc: res.documents?.[0]?.[idx] ?? '',
      meta: res.metadatas?.[0]?.[idx] ?? {},
      distance: res.distances?.[0]?.[idx] ?? 0,
    }))
  }

  private isDimensionMismatch(err: unknown): boolean {
    return err instanceof Error && /dimension/i.test(err.message)
  }

  private matchesPostFilters(record: MemoryRecord, options: MemorySearchOptions): boolean {
    if (options.tags && options.tags.length > 0) {
      const tagSet = new Set(record.tags)
      if (!options.tags.some((t) => tagSet.has(t))) return false
    }
    if (options.start || options.end) {
      const ts =
        parseIsoMillis(record.created_at) ??
        parseIsoMillis(record.updated_at) ??
        parseIsoMillis(firstString(record.metadata, 'source_timestamp'))
      if (ts === null) return false
      const startMs = parseIsoMillis(options.start)
      const endMs = parseIsoMillis(options.end)
      if (startMs !== null && ts < startMs) return false
      if (endMs !== null && ts > endMs) return false
    }
    return true
  }

  async upsert(record: MemoryRecord, vector?: number[] | null): Promise<void> {
    const hasRealVector = Boolean(vector && vector.length > 0)
    const collectionId = hasRealVector ? this.requirePrimary() : this.requireFallback()
    const embedding = hasRealVector ? vector! : lexicalFallbackVector(record.content)
    await this.requestJson(`${this.apiBase()}/collections/${collectionId}/upsert`, {
      method: 'POST',
      body: JSON.stringify({
        ids: [record.id],
        embeddings: [embedding],
        documents: [record.content],
        metadatas: [
          {
            data: record.content,
            user_id: record.user_id,
            category: record.category,
            tags: JSON.stringify(record.tags),
            hash: record.hash,
            created_at: record.created_at,
            updated_at: record.updated_at,
          },
        ],
      }),
    })
  }

  async findByHash(userId: string, hash: string): Promise<MemoryRecord | null> {
    const user = this.userWhere(userId)
    const where = user ? { $and: [user, { hash }] } : { hash }
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const [hit] = await this.fetchWhere(collectionId, where, 1)
      if (!hit) continue
      const record = this.toRecord(hit.id, hit.doc, hit.meta)
      if (record.hash === hash) return record
    }
    return null
  }

  async search(options: MemorySearchOptions): Promise<MemoryRecord[]> {
    const where = this.buildWhere(options)
    const topK = options.top_k ?? 8
    const threshold = options.threshold ?? 0.1
    const scored = new Map<string, MemoryRecord>()

    const candidates = Math.min(Math.max(topK * 5, topK), MAX_VECTOR_CANDIDATES)
    const addVectorHits = (hits: CollectionEntry[]): void => {
      for (const hit of hits) {
        const score = 1 / (1 + Math.max(0, hit.distance ?? 0))
        const record = this.toRecord(hit.id, hit.doc, hit.meta, score)
        if (this.matchesPostFilters(record, options)) scored.set(record.id, record)
      }
    }
    const reportVectorFailure = (err: unknown): void => {
      const detail = err instanceof Error ? err.message : String(err)
      this.warnOnce(
        this.isDimensionMismatch(err)
          ? { code: 'embedding_dimension_mismatch', detail }
          : { code: 'embedding_request_failed', detail },
      )
    }

    // Collections the vector passes could not rank are ranked lexically.
    const lexicalTargets: string[] = [this.requirePrimary()]
    if (options.queryVector && options.queryVector.length > 0) {
      try {
        addVectorHits(
          await this.queryVectors(this.requirePrimary(), options.queryVector, where, candidates),
        )
        // The fallback collection holds hash vectors of a different dimension.
        lexicalTargets.length = 0
        lexicalTargets.push(this.requireFallback())
      } catch (err) {
        reportVectorFailure(err)
        lexicalTargets.push(this.requireFallback())
      }
    } else {
      // Without an embedder the fallback collection is still searched through
      // its indexed hash vectors, exactly as it was written.
      try {
        addVectorHits(
          await this.queryVectors(
            this.requireFallback(),
            lexicalFallbackVector(options.query),
            where,
            candidates,
          ),
        )
      } catch (err) {
        reportVectorFailure(err)
        lexicalTargets.push(this.requireFallback())
      }
    }

    for (const collectionId of lexicalTargets) {
      let entries: CollectionEntry[]
      try {
        entries = await this.fetchWhere(collectionId, where, LEXICAL_SCAN_LIMIT)
      } catch (err) {
        // A failed scan must not discard results already ranked.
        reportVectorFailure(err)
        continue
      }
      const scores = rankLexically(
        options.query,
        entries.map((entry) => ({ content: entry.doc, tags: parseTags(entry.meta['tags']) })),
      )
      entries.forEach((entry, idx) => {
        const record = this.toRecord(entry.id, entry.doc, entry.meta)
        if (!this.matchesPostFilters(record, options)) return
        const score = scores[idx] ?? 0
        const existing = scored.get(record.id)
        if (existing && (existing.score ?? 0) >= score) return
        scored.set(record.id, { ...record, score })
      })
    }

    return [...scored.values()]
      .filter((record) => (record.score ?? 0) >= threshold)
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updated_at.localeCompare(a.updated_at))
      .slice(0, topK)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const [hit] = await this.fetchIds(collectionId, [id])
      if (hit) return this.toRecord(hit.id, hit.doc, hit.meta)
    }
    return null
  }

  async list(userId: string, limit = 100): Promise<MemoryRecord[]> {
    const where = this.userWhere(userId) ?? undefined
    const out: MemoryRecord[] = []
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const entries = await this.fetchWhere(collectionId, where, limit)
      for (const entry of entries) out.push(this.toRecord(entry.id, entry.doc, entry.meta))
    }
    out.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return out.slice(0, limit)
  }

  async delete(id: string): Promise<boolean> {
    let existed = false
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const [hit] = await this.fetchIds(collectionId, [id])
      if (!hit) continue
      existed = true
      await this.requestJson(`${this.apiBase()}/collections/${collectionId}/delete`, {
        method: 'POST',
        body: JSON.stringify({ ids: [id] }),
      })
    }
    return existed
  }

  async close(): Promise<void> {
    this.primaryId = null
    this.fallbackId = null
  }

  private toRecord(
    id: string,
    doc: string | null,
    meta: Record<string, unknown> | null,
    score?: number,
  ): MemoryRecord {
    const m = meta ?? {}
    const content =
      typeof m['data'] === 'string' ? m['data'] : (doc ?? firstString(m, 'chroma:document'))
    const createdAt = firstString(m, 'created_at', 'source_timestamp')
    const updatedAt = firstString(m, 'updated_at', 'created_at', 'source_timestamp')
    return {
      id,
      user_id: canonicalUserId(typeof m['user_id'] === 'string' ? m['user_id'] : undefined),
      content,
      category: typeof m['category'] === 'string' && m['category'] ? m['category'] : 'general',
      tags: parseTags(m['tags']),
      hash: typeof m['hash'] === 'string' ? m['hash'] : '',
      created_at: createdAt,
      updated_at: updatedAt,
      metadata: m,
      ...(score !== undefined ? { score } : {}),
    }
  }
}
