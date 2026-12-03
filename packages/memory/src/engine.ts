import { createHash, randomUUID } from 'node:crypto'
import {
  AGENT_USER_ID,
  MemoryQuerySchema,
  type MemoryQuery,
  type MemoryRecord,
} from '@coworker/contracts'
import {
  idleReembedProgress,
  type Embedder,
  type EmbedderDescriptor,
  type MemoryAccess,
  type MemoryDeleteOptions,
  type MemoryFactExtractor,
  type MemoryIndexRepairReport,
  type MemoryListFilter,
  type MemoryLogger,
  type MemoryStore,
  type MemoryUpdateOptions,
  type MemoryWriteOptions,
  type MemoryWriteResult,
  type ReembedBackupCleanupResult,
  type ReembedProgress,
  type ReembedStatusSnapshot,
} from './interfaces.js'
import {
  ScopedMemoryView,
  type ScopedMemoryEngine,
  type ScopedMemoryViewOptions,
} from './scoped.js'
import {
  normalizeRelations,
  type GraphQueryOptions,
  type GraphQueryResult,
  type MemoryRelationInput,
  type ResolvedMemoryRelation,
} from './graph.js'
import { describeEmbedder } from './embedders.js'
import { SHARED_MEMORY_OWNER } from './namespaces.js'
import { canonicalUserId, isSameMemoryUser } from './users.js'
import { normalizeVector } from './vectors.js'

export interface MemoryEngineOptions {
  store: MemoryStore
  embedder: Embedder
  extractor?: MemoryFactExtractor | null
  defaultUserId?: string
  defaultInfer?: boolean
  /** Receives one debug line per memory that already exists, is written, updated, tagged or deleted. */
  logger?: MemoryLogger
}

/** The first 60 characters of a memory, the preview the Python mem0 backend logged. */
function preview(text: string): string {
  return `${text.slice(0, 60)}...`
}

function contentHash(text: string): string {
  return createHash('md5').update(text.trim(), 'utf8').digest('hex')
}

function normalizeTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of tags) {
    const cleaned = String(t).trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

function mergeUsage(
  target: Record<string, number> | undefined,
  addition: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!addition) return target
  const out: Record<string, number> = { ...(target ?? {}) }
  for (const [k, v] of Object.entries(addition)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = (out[k] ?? 0) + v
    }
  }
  return out
}

/**
 * First-party lightweight MemoryEngine replacing the opaque mem0ai black box.
 * - Fact extraction & reconciliation delegates to Coworker's own Brain (preserving usage, fallback, AbortSignal).
 * - Embedding & vector storage are cleanly pluggable for both Desktop (file store) and Server (Chroma/TEI).
 */
export class MemoryEngine implements MemoryAccess {
  private readonly store: MemoryStore
  private readonly embedder: Embedder
  private readonly extractor: MemoryFactExtractor | null
  private readonly defaultUserId: string
  private readonly defaultInfer: boolean
  private readonly logger: MemoryLogger | undefined

  constructor(options: MemoryEngineOptions) {
    this.store = options.store
    this.embedder = options.embedder
    this.extractor = options.extractor ?? null
    this.defaultUserId = options.defaultUserId ?? AGENT_USER_ID
    this.defaultInfer = options.defaultInfer ?? false
    this.logger = options.logger
    // The store stamps this identity into the collections it creates, so a
    // later process can tell which embedder produced their vectors.
    this.store.setEmbedderDescriptor?.(describeEmbedder(this.embedder))
  }

  get storeName(): string {
    return this.store.name
  }

  get embedderName(): string {
    return this.embedder.name
  }

  get supportsSearch(): boolean {
    return this.store.supportsSearch
  }

  async init(): Promise<void> {
    await this.store.init()
  }

  /**
   * Repairs records the store's vector index lost. Only a vector store has
   * anything to repair; the answer says what each of its collections needed.
   */
  async repairIndex(signal?: AbortSignal): Promise<MemoryIndexRepairReport[] | null> {
    if (!this.store.repairIndex) return null
    return this.store.repairIndex({
      dimension: this.embedder.dimension,
      embed: (texts, embedSignal) => this.embedder.embedBatch(texts, embedSignal),
      signal,
    })
  }

  /** The identity of the embedder this engine writes and searches with. */
  getEmbedderDescriptor(): EmbedderDescriptor {
    return describeEmbedder(this.embedder)
  }

  /**
   * Reports how the store's vector collections relate to the configured
   * embedder. With `probe`, an embedder that has not discovered its vector size
   * yet (an OpenAI-compatible endpoint or a local sidecar) embeds one probe
   * text first. Stores without embedder-aware collections report
   * `supported: false` instead of pretending to be migratable.
   */
  async inspectEmbedderStatus(
    options: { probe?: boolean; signal?: AbortSignal } = {},
  ): Promise<ReembedStatusSnapshot> {
    const descriptor = this.getEmbedderDescriptor()
    if (!this.store.inspectEmbedderStatus) {
      return {
        supported: false,
        currentEmbedder: descriptor,
        needsMigration: false,
        canStart: false,
        collections: [],
        backups: [],
        stagingLeftovers: [],
        job: idleReembedProgress(),
      }
    }
    let probeDimension: (() => Promise<number | null>) | undefined
    if (
      options.probe === true &&
      this.embedder.name !== 'noop' &&
      this.embedder.dimension === null
    ) {
      probeDimension = async (): Promise<number | null> => {
        try {
          const vector = await this.embed('coworker embedder probe', options.signal)
          return vector && vector.length > 0 ? vector.length : null
        } catch {
          return null
        }
      }
    }
    return this.store.inspectEmbedderStatus({
      embedder: descriptor,
      ...(probeDimension ? { probeDimension } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  /**
   * Re-embeds every record with the configured embedder into new collections
   * and swaps them in without stopping the server. Concurrent writes are
   * staged and reconciled before the swap, and the old collections are kept as
   * backups until the user removes them.
   */
  async reembedOnline(
    options: { signal?: AbortSignal; onProgress?: (progress: ReembedProgress) => void } = {},
  ): Promise<ReembedProgress> {
    if (!this.store.reembedOnline) {
      return {
        ...idleReembedProgress(),
        state: 'failed',
        phase: 'failed',
        finishedAt: new Date().toISOString(),
        error: 'This memory store does not support online re-embedding',
      }
    }
    return this.store.reembedOnline({
      embedder: this.getEmbedderDescriptor(),
      embed: (texts, embedSignal) => this.embedBatchNormalized(texts, embedSignal),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    })
  }

  /** The progress of the latest or running online re-embed. */
  getReembedProgress(): ReembedProgress {
    return this.store.getReembedProgress?.() ?? idleReembedProgress()
  }

  /** Deletes backup collections of earlier re-embeds after user confirmation. */
  async cleanupReembedBackups(
    options: { names?: string[]; includeStagingLeftovers?: boolean; signal?: AbortSignal } = {},
  ): Promise<ReembedBackupCleanupResult> {
    if (!this.store.cleanupReembedBackups) return { deleted: [], failed: [] }
    return this.store.cleanupReembedBackups(options)
  }

  async write(content: string, options: MemoryWriteOptions = {}): Promise<MemoryWriteResult> {
    const trimmed = content.trim()
    if (!trimmed) return { status: 'empty', ids: [] }

    const userId =
      options.shared === true ? SHARED_MEMORY_OWNER : (options.userId ?? this.defaultUserId)
    const shouldInfer = options.infer ?? this.defaultInfer
    let usage: Record<string, number> | undefined
    let items: Array<{ content: string; category: string; tags: string[] }>

    const extractor = options.extractor !== undefined ? options.extractor : this.extractor
    if (shouldInfer && extractor) {
      const extracted = await extractor.extractFacts(trimmed, options.signal)
      usage = mergeUsage(usage, extracted.usage)
      items = extracted.facts
        .map((f) => ({
          content: f.content.trim(),
          category: f.category ?? options.category ?? 'general',
          tags: normalizeTags(f.tags ?? options.tags),
        }))
        .filter((f) => f.content.length > 0)
      if (items.length === 0) return { status: 'empty', ids: [], ...(usage ? { usage } : {}) }

      // A store without a search engine cannot offer reconciliation candidates;
      // the extracted facts are still written and deduplicated by hash below.
      if (this.store.supportsSearch && typeof extractor.reconcileFacts === 'function') {
        const candidateMap = new Map<string, MemoryRecord>()
        for (const item of items) {
          if (candidateMap.size >= 15) break
          const hits = await this.search(
            { user_id: userId, query: item.content, top_k: 5 },
            options.signal,
          )
          for (const hit of hits) {
            if (!candidateMap.has(hit.id)) {
              candidateMap.set(hit.id, hit)
              if (candidateMap.size >= 15) break
            }
          }
        }
        const candidates = [...candidateMap.values()]
        const reconciled = await extractor.reconcileFacts(items, candidates, options.signal)
        usage = mergeUsage(usage, reconciled.usage)
        if (reconciled.ops.length > 0) {
          const ids: string[] = []
          const updatedIds: string[] = []
          const deletedIds: string[] = []
          let mutated = false
          const now = new Date().toISOString()

          for (const op of reconciled.ops) {
            if (op.action === 'ADD') {
              const text = (op.content ?? '').trim()
              if (!text) continue
              const hash = contentHash(text)
              const existing = await this.store.findByHash(userId, hash)
              if (existing) {
                this.logger?.debug(
                  `Memory already exists [${op.category ?? options.category ?? 'general'}]: ${preview(text)}`,
                  undefined,
                  { memory_id: existing.id },
                )
                ids.push(existing.id)
                continue
              }
              mutated = true
              const vector = await this.embed(text, options.signal)
              const record: MemoryRecord = {
                id: randomUUID(),
                user_id: userId,
                content: text,
                category: op.category ?? options.category ?? 'general',
                tags: normalizeTags(op.tags ?? options.tags),
                hash,
                created_at: now,
                updated_at: now,
                metadata: options.metadata ?? {},
              }
              await this.store.upsert(record, vector)
              ids.push(record.id)
              this.logger?.debug(
                `Memory written [${record.category}]: ${preview(record.content)}`,
                undefined,
                { memory_id: record.id },
              )
            } else if (op.action === 'UPDATE') {
              const targetId = (op.id ?? '').trim()
              const nextContent = (op.content ?? '').trim()
              if (!targetId || !nextContent) continue
              const existing = await this.store.get(targetId)
              if (!existing) continue
              const mergedTags = normalizeTags([
                ...existing.tags,
                ...(op.tags ?? []),
                ...(options.tags ?? []),
              ])
              const updated = await this.update(targetId, nextContent, {
                tags: mergedTags,
                category: op.category ?? existing.category,
                signal: options.signal,
              })
              if (updated) {
                mutated = true
                ids.push(updated.id)
                updatedIds.push(updated.id)
              }
            } else if (op.action === 'DELETE') {
              const targetId = (op.id ?? '').trim()
              if (!targetId) continue
              const deleted = await this.delete(targetId)
              if (deleted) {
                mutated = true
                deletedIds.push(targetId)
              }
            } else if (op.action === 'NONE') {
              const targetId = (op.id ?? '').trim()
              if (targetId) ids.push(targetId)
            }
          }

          const supersededIds = await this.applySupersedes(ids, options.supersedes, userId)
          await this.applyRelationsForWrite(userId, options.relations, ids[0], options.signal)
          return {
            status: mutated ? 'stored' : ids.length > 0 ? 'duplicate' : 'empty',
            ids,
            ...(updatedIds.length > 0 ? { updatedIds } : {}),
            ...(deletedIds.length > 0 ? { deletedIds } : {}),
            ...(supersededIds.length > 0 ? { supersededIds } : {}),
            ...(usage ? { usage } : {}),
          }
        }
      }
    } else {
      items = [
        {
          content: trimmed,
          category: options.category ?? 'general',
          tags: normalizeTags(options.tags),
        },
      ]
    }

    const ids: string[] = []
    let allDuplicate = true
    const now = new Date().toISOString()

    for (const item of items) {
      const hash = contentHash(item.content)
      const existing = await this.store.findByHash(userId, hash)
      if (existing) {
        this.logger?.debug(
          `Memory already exists [${item.category}]: ${preview(item.content)}`,
          undefined,
          { memory_id: existing.id },
        )
        ids.push(existing.id)
        continue
      }
      allDuplicate = false
      const vector = await this.embed(item.content, options.signal)
      const record: MemoryRecord = {
        id: randomUUID(),
        user_id: userId,
        content: item.content,
        category: item.category,
        tags: item.tags,
        hash,
        created_at: now,
        updated_at: now,
        metadata: options.metadata ?? {},
      }
      await this.store.upsert(record, vector)
      ids.push(record.id)
      this.logger?.debug(
        `Memory written [${record.category}]: ${preview(record.content)}`,
        undefined,
        { memory_id: record.id },
      )
    }

    const supersededIds = await this.applySupersedes(ids, options.supersedes, userId)
    await this.applyRelationsForWrite(userId, options.relations, ids[0], options.signal)
    return {
      status: allDuplicate ? 'duplicate' : 'stored',
      ids,
      ...(supersededIds.length > 0 ? { supersededIds } : {}),
      ...(usage ? { usage } : {}),
    }
  }

  /**
   * Marks older memories as replaced by a write. Only memories of the same
   * owner are touched, so a sprite view cannot supersede the main line's
   * records even when it passes their ids.
   */
  private async applySupersedes(
    newIds: string[],
    requested: string[] | undefined,
    owner: string,
  ): Promise<string[]> {
    if (!requested || requested.length === 0) return []
    const replacement = newIds[0]
    if (!replacement) return []
    const applied: string[] = []
    for (const raw of new Set(requested.map((id) => String(id).trim()))) {
      if (!raw || newIds.includes(raw)) continue
      const existing = await this.store.get(raw)
      if (!existing || !isSameMemoryUser(existing.user_id, owner)) continue
      const deleted = await this.store.delete(raw, {
        status: 'superseded',
        supersededBy: replacement,
      })
      if (!deleted) continue
      applied.push(raw)
      this.logger?.debug(`Memory superseded [${raw}] -> [${replacement}]`)
    }
    return applied
  }

  /**
   * Records temporal entity relations directly, without writing a memory.
   * `shared: true` targets the shared namespace; otherwise the explicit
   * `userId` or this engine's default owner is used. Malformed entries are
   * skipped, and stores without a graph return zero counts.
   */
  async applyRelations(
    relations: Array<string | MemoryRelationInput>,
    options: {
      userId?: string
      shared?: boolean
      sourceMemoryId?: string
      signal?: AbortSignal
    } = {},
  ): Promise<{ added: number; invalidated: number }> {
    if (!this.store.applyRelations) return { added: 0, invalidated: 0 }
    const parsed: ResolvedMemoryRelation[] = normalizeRelations(relations)
    if (parsed.length === 0) return { added: 0, invalidated: 0 }
    const requested = options.userId?.trim()
    const owner = options.shared === true ? SHARED_MEMORY_OWNER : requested || this.defaultUserId
    return this.store.applyRelations(owner, parsed, {
      ...(options.sourceMemoryId ? { sourceMemoryId: options.sourceMemoryId } : {}),
      embed: (texts, embedSignal) => this.embedBatchNormalized(texts, embedSignal),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  /**
   * Records this write's entity relations in the store's graph. Relations are
   * secondary evidence: a graph failure is logged and never loses the memory
   * that was just written.
   */
  private async applyRelationsForWrite(
    owner: string,
    relations: Array<string | MemoryRelationInput> | undefined,
    sourceMemoryId: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const parsed = normalizeRelations(relations)
    if (parsed.length === 0) return
    try {
      await this.applyRelations(parsed, {
        userId: owner,
        ...(sourceMemoryId ? { sourceMemoryId } : {}),
        ...(signal ? { signal } : {}),
      })
    } catch (err) {
      this.logger?.warn('Long-term memory relations were not stored', err)
    }
  }

  async search(
    input: Partial<MemoryQuery> & { query: string },
    signal?: AbortSignal,
  ): Promise<MemoryRecord[]> {
    const parsed = MemoryQuerySchema.parse({
      user_id: this.defaultUserId,
      ...input,
    })
    // Lexical ranking has no calibrated similarity: without a real embedder every
    // ranked hit is kept and only `top_k` bounds the result, as Python's file
    // backend does. Documents that share nothing with the query never match.
    const lexicalOnly = this.embedder.dimension === null
    const defaultThreshold = input.threshold === undefined
    if (lexicalOnly && defaultThreshold) parsed.threshold = 0
    const queryVector = this.store.usesVectors
      ? await this.embedder.embed(parsed.query, signal)
      : null
    const hits = await this.store.search({ ...parsed, queryVector })
    return lexicalOnly && defaultThreshold ? hits.filter((hit) => (hit.score ?? 0) > 0) : hits
  }

  /**
   * Searches several owner namespaces and returns one relevance-ranked list.
   * Every store backend is searched through its own `search`, so file, sqlite,
   * and Chroma keep their existing ranking; hits are deduplicated by id,
   * ordered by relevance and update time, and truncated to `top_k`.
   */
  async searchAcrossOwners(
    owners: string[],
    query: Omit<MemoryQuery, 'user_id'>,
    signal?: AbortSignal,
  ): Promise<MemoryRecord[]> {
    const unique = [
      ...new Set(
        owners
          .map((owner) => String(owner ?? '').trim())
          .filter((owner): owner is string => owner.length > 0),
      ),
    ]
    if (unique.length === 0) return []

    const merged = new Map<string, MemoryRecord>()
    for (const owner of unique) {
      const hits = await this.search({ ...query, user_id: owner }, signal)
      for (const hit of hits) {
        const existing = merged.get(hit.id)
        if (
          !existing ||
          (hit.score ?? 0) > (existing.score ?? 0) ||
          ((hit.score ?? 0) === (existing.score ?? 0) &&
            hit.updated_at.localeCompare(existing.updated_at) > 0)
        ) {
          merged.set(hit.id, hit)
        }
      }
    }

    const topK =
      typeof query.top_k === 'number' && Number.isFinite(query.top_k) && query.top_k > 0
        ? Math.trunc(query.top_k)
        : 8
    return [...merged.values()]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updated_at.localeCompare(a.updated_at))
      .slice(0, topK)
  }

  /**
   * A long-term memory view bound to one owner namespace. A sprite gets its own
   * view so its writes and automatic recall stay out of the main line's owner,
   * and the main line keeps the bare engine.
   */
  createScopedView(options: ScopedMemoryViewOptions): ScopedMemoryEngine {
    return new ScopedMemoryView(this, options)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.store.get(id)
  }

  async update(
    id: string,
    content: string,
    options: MemoryUpdateOptions = {},
  ): Promise<MemoryRecord | null> {
    const existing = await this.store.get(id)
    if (!existing) return null
    const trimmed = content.trim()
    if (!trimmed) {
      throw new Error('Memory content cannot be empty')
    }
    const vector = await this.embed(trimmed, options.signal)
    const updated: MemoryRecord = {
      ...existing,
      content: trimmed,
      hash: contentHash(trimmed),
      tags: options.tags !== undefined ? normalizeTags(options.tags) : existing.tags,
      category: options.category !== undefined ? options.category : existing.category,
      updated_at: new Date().toISOString(),
    }
    await this.store.upsert(updated, vector)
    await this.applyRelationsForWrite(
      existing.user_id,
      options.relations,
      updated.id,
      options.signal,
    )
    this.logger?.debug(`Memory updated [${id}]: ${preview(updated.content)}`)
    return updated
  }

  async associateTags(id: string, tags: string[], signal?: AbortSignal): Promise<string[] | null> {
    const existing = await this.store.get(id)
    if (!existing) return null
    const merged = normalizeTags([...existing.tags, ...tags])
    const vector = await this.embed(existing.content, signal)
    const updated: MemoryRecord = {
      ...existing,
      tags: merged,
      updated_at: new Date().toISOString(),
    }
    await this.store.upsert(updated, vector)
    // Reported only when the call added a tag, as the Python mem0 backend did.
    const added = merged.filter((tag) => !existing.tags.includes(tag))
    if (added.length > 0) {
      this.logger?.debug(
        `Memory tags associated [${id}]: +${added.length} → ${merged.length}`,
        undefined,
        { added, tags: merged },
      )
    }
    return merged
  }

  async list(
    userId = this.defaultUserId,
    limit = 100,
    filter?: MemoryListFilter,
  ): Promise<MemoryRecord[]> {
    return this.store.list(userId, limit, filter)
  }

  /**
   * Directories the store keeps the requested namespace in, or the default
   * scope (this owner plus the shared namespace) when none is named. Empty for
   * stores without files.
   */
  readableStorageDirs(requestedOwner?: string): string[] {
    const named = typeof requestedOwner === 'string' ? requestedOwner.trim() : ''
    const owners = named ? [canonicalUserId(named)] : [this.defaultUserId, SHARED_MEMORY_OWNER]
    return this.storageDirsForOwners(owners)
  }

  /** Storage directories for explicit namespaces, used by scoped views too. */
  storageDirsForOwners(owners: readonly string[]): string[] {
    if (!this.store.readableStorageDirs) return []
    return this.store.readableStorageDirs([
      ...new Set(owners.map((owner) => canonicalUserId(owner))),
    ])
  }

  /**
   * Directories holding the entity cards of the requested namespace, or of the
   * default scope (this owner plus `shared`) when none is named.
   */
  readableEntityDirs(requestedOwner?: string): string[] {
    const named = typeof requestedOwner === 'string' ? requestedOwner.trim() : ''
    const owners = named ? [canonicalUserId(named)] : [this.defaultUserId, SHARED_MEMORY_OWNER]
    return this.entityDirsForOwners(owners)
  }

  /** Entity-card directories for explicit namespaces, used by scoped views too. */
  entityDirsForOwners(owners: readonly string[]): string[] {
    if (!this.store.readableEntityDirs) return []
    return this.store.readableEntityDirs([
      ...new Set(owners.map((owner) => canonicalUserId(owner))),
    ])
  }

  /**
   * Walks temporal entity relations. Without an explicit owner the default
   * namespace and `shared` are read, matching `readableStorageDirs`; scoped
   * views pass their readable owners instead.
   */
  async queryGraph(options: GraphQueryOptions, signal?: AbortSignal): Promise<GraphQueryResult> {
    if (!this.store.queryGraph) return { edges: [], memoryIds: [] }
    const named = [
      ...new Set(
        (options.owners ?? [])
          .map((owner) => String(owner ?? '').trim())
          .filter((owner) => owner.length > 0)
          .map((owner) => canonicalUserId(owner)),
      ),
    ]
    const owners =
      named.length > 0
        ? named
        : [...new Set([this.defaultUserId, SHARED_MEMORY_OWNER].map(canonicalUserId))]
    // Callers such as automatic recall do not embed the query themselves; the
    // engine must, or the store would send a 128-dim lexical vector to a
    // real-embedding collection and Chroma would reject the request.
    let queryVector = options.queryVector
    if (queryVector === undefined && this.store.usesVectors) {
      try {
        queryVector = await this.embed(options.query, signal)
      } catch {
        queryVector = null
      }
    }
    return this.store.queryGraph({ ...options, owners, queryVector }, signal)
  }

  async delete(id: string, options: MemoryDeleteOptions = {}): Promise<boolean> {
    const deleted = await this.store.delete(id, options)
    if (deleted) {
      this.logger?.debug(
        options.hard === true ? `Memory deleted [${id}]` : `Memory archived [${id}]`,
      )
    }
    return deleted
  }

  async restore(id: string): Promise<MemoryRecord | null> {
    const restored = await this.store.restore(id)
    if (restored) this.logger?.debug(`Memory restored [${id}]`)
    return restored
  }

  /** Stores that rank lexically never need a vector, so the embedder is left idle. */
  private async embed(text: string, signal?: AbortSignal): Promise<number[] | null> {
    if (!this.store.usesVectors) return null
    const vector = await this.embedder.embed(text, signal)
    return vector && vector.length > 0 ? normalizeVector(vector) : vector
  }

  /**
   * Embeds relation documents through the same embedder as memories and
   * normalizes every vector. Null entries stay null so the graph backend can
   * fall back to its lexical projection.
   */
  private async embedBatchNormalized(
    texts: string[],
    signal?: AbortSignal,
  ): Promise<Array<number[] | null>> {
    if (texts.length === 0) return []
    const vectors = await this.embedder.embedBatch(texts, signal)
    return vectors.map((vector) =>
      vector && vector.length > 0 ? normalizeVector(vector) : (vector ?? null),
    )
  }

  async close(): Promise<void> {
    await this.store.close()
    await this.embedder.close?.()
  }
}
