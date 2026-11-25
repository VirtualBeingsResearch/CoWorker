import type { MemoryRecord } from '@coworker/contracts'
import type { MemorySearchOptions, MemoryStore } from '../interfaces.js'

export interface ChromaHttpStoreOptions {
  baseUrl: string
  collectionName?: string
  tenant?: string
  database?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

/**
 * Server-profile optional memory store speaking directly to a Chroma HTTP server.
 * Keeps metadata compatibility with Python's `memories` collection (`data`, `user_id`, `hash`).
 */
export class ChromaHttpMemoryStore implements MemoryStore {
  readonly name = 'chroma'
  private readonly baseUrl: string
  private readonly collectionName: string
  private readonly tenant: string
  private readonly database: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private collectionId: string | null = null

  constructor(options: ChromaHttpStoreOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.collectionName = options.collectionName ?? 'memories'
    this.tenant = options.tenant ?? 'default_tenant'
    this.database = options.database ?? 'default_database'
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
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
    const col = await this.requestJson<{ id: string }>(`${this.apiBase()}/collections`, {
      method: 'POST',
      body: JSON.stringify({ name: this.collectionName, get_or_create: true }),
    })
    this.collectionId = col.id
  }

  private requireCollectionId(): string {
    if (!this.collectionId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.collectionId
  }

  async upsert(record: MemoryRecord, vector?: number[] | null): Promise<void> {
    if (!vector || vector.length === 0) {
      throw new Error('ChromaHttpMemoryStore requires a non-empty embedding vector')
    }
    const colId = this.requireCollectionId()
    await this.requestJson(`${this.apiBase()}/collections/${colId}/upsert`, {
      method: 'POST',
      body: JSON.stringify({
        ids: [record.id],
        embeddings: [vector],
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
    const colId = this.requireCollectionId()
    const res = await this.requestJson<{
      ids?: string[]
      documents?: Array<string | null>
      metadatas?: Array<Record<string, unknown> | null>
    }>(`${this.apiBase()}/collections/${colId}/get`, {
      method: 'POST',
      body: JSON.stringify({
        where: { $and: [{ user_id: userId }, { hash }] },
        limit: 1,
      }),
    })
    const id = res.ids?.[0]
    if (!id) return null
    return this.toRecord(id, res.documents?.[0] ?? '', res.metadatas?.[0] ?? {})
  }

  async search(options: MemorySearchOptions): Promise<MemoryRecord[]> {
    if (!options.queryVector || options.queryVector.length === 0) {
      return []
    }
    const colId = this.requireCollectionId()
    const where: Record<string, unknown> = options.category
      ? { $and: [{ user_id: options.user_id }, { category: options.category }] }
      : { user_id: options.user_id }

    const res = await this.requestJson<{
      ids?: string[][]
      documents?: Array<Array<string | null>>
      metadatas?: Array<Array<Record<string, unknown> | null>>
      distances?: number[][]
    }>(`${this.apiBase()}/collections/${colId}/query`, {
      method: 'POST',
      body: JSON.stringify({
        query_embeddings: [options.queryVector],
        n_results: options.top_k,
        where,
      }),
    })

    const ids = res.ids?.[0] ?? []
    const docs = res.documents?.[0] ?? []
    const metas = res.metadatas?.[0] ?? []
    const dists = res.distances?.[0] ?? []

    const out: MemoryRecord[] = []
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]
      if (!id) continue
      const distance = dists[i] ?? 0
      const score = 1 / (1 + Math.max(0, distance))
      if (score >= options.threshold) {
        out.push(this.toRecord(id, docs[i] ?? '', metas[i] ?? {}, score))
      }
    }
    return out
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const colId = this.requireCollectionId()
    const res = await this.requestJson<{
      ids?: string[]
      documents?: Array<string | null>
      metadatas?: Array<Record<string, unknown> | null>
    }>(`${this.apiBase()}/collections/${colId}/get`, {
      method: 'POST',
      body: JSON.stringify({ ids: [id] }),
    })
    const foundId = res.ids?.[0]
    if (!foundId) return null
    return this.toRecord(foundId, res.documents?.[0] ?? '', res.metadatas?.[0] ?? {})
  }

  async list(userId: string, limit = 100): Promise<MemoryRecord[]> {
    const colId = this.requireCollectionId()
    const res = await this.requestJson<{
      ids?: string[]
      documents?: Array<string | null>
      metadatas?: Array<Record<string, unknown> | null>
    }>(`${this.apiBase()}/collections/${colId}/get`, {
      method: 'POST',
      body: JSON.stringify({ where: { user_id: userId }, limit }),
    })
    const ids = res.ids ?? []
    return ids.map((id, idx) =>
      this.toRecord(id, res.documents?.[idx] ?? '', res.metadatas?.[idx] ?? {}),
    )
  }

  async delete(id: string): Promise<boolean> {
    const colId = this.requireCollectionId()
    await this.requestJson(`${this.apiBase()}/collections/${colId}/delete`, {
      method: 'POST',
      body: JSON.stringify({ ids: [id] }),
    })
    return true
  }

  async close(): Promise<void> {
    this.collectionId = null
  }

  private toRecord(
    id: string,
    doc: string | null,
    meta: Record<string, unknown> | null,
    score?: number,
  ): MemoryRecord {
    const m = meta ?? {}
    const content = typeof m['data'] === 'string' ? m['data'] : (doc ?? '')
    let tags: string[] = []
    if (typeof m['tags'] === 'string') {
      try {
        const parsed = JSON.parse(m['tags']) as unknown
        if (Array.isArray(parsed)) tags = parsed.map(String)
      } catch {
        tags = []
      }
    }
    return {
      id,
      user_id: String(m['user_id'] ?? 'coworker'),
      content,
      category: String(m['category'] ?? 'general'),
      tags,
      hash: String(m['hash'] ?? ''),
      created_at: String(m['created_at'] ?? ''),
      updated_at: String(m['updated_at'] ?? ''),
      metadata: m,
      ...(score !== undefined ? { score } : {}),
    }
  }
}
