import type { MemoryRecord } from '@coworker/contracts'
import { rankLexically } from '../lexical.js'
import type {
  MemoryIndexRepairOptions,
  MemoryIndexRepairProblem,
  MemoryIndexRepairReport,
  MemoryListFilter,
  MemorySearchOptions,
  MemoryStore,
} from '../interfaces.js'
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
  /** Receives the outcome of `repairIndex` for every collection it checks. */
  onIndexRepair?: (report: MemoryIndexRepairReport) => void
  /** Waits before an embedding or a write is tried again during `repairIndex`. */
  repairRetryDelaysMs?: number[]
}

export type ChromaStoreWarning =
  | { code: 'embedding_dimension_mismatch'; detail: string }
  | { code: 'embedding_request_failed'; detail: string }
  /** A search selected records the vector index lost; the next start writes them again. */
  | { code: 'vector_index_incomplete'; detail: string }

/** A non-2xx answer from Chroma. `status` and `body` tell failures apart. */
export class ChromaHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message)
  }
}

/** Chroma's answer when a filter names a record its vector index cannot resolve. */
function isUnresolvedId(err: unknown): boolean {
  return (
    err instanceof ChromaHttpError && err.status === 500 && err.body.includes(UNRESOLVED_ID_TEXT)
  )
}

type Where = Record<string, unknown>

/** A record as Chroma holds it, which is what a repair has to write back. */
interface RawRecord {
  id: string
  document: string | null
  /** The text that was vectorized: Python and TypeScript both kept it in `data`. */
  text: string | null
  metadata: Record<string, unknown>
}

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
/** Oldest Chroma server the store supports; `pyproject.toml` asks for the same version. */
export const MIN_CHROMA_VERSION = '1.5'
/**
 * Ids listed in one request while checking for lost records. Listing skips
 * the rows before its offset, so few large pages cost less than many small
 * ones; the size keeps what is held at once bounded.
 */
const INDEX_REPAIR_LIST_PAGE = 250_000
/**
 * Ids offered to the vector index in one request. Chroma searches until it
 * meets one of the ids a filtered query names, so a large block is answered
 * fast and a small one slowly.
 */
const INDEX_REPAIR_PAGE = 50_000
/**
 * Below this size a block is asked for its stored vectors instead, which
 * costs no search: a handful of milliseconds where the search takes two
 * hundred. The vectors come back with the answer, which keeps the block small.
 */
const INDEX_REPAIR_SMALL = 500
/** Records written again per request, which is also the local embedder's batch size. */
const INDEX_REPAIR_BATCH = 32
const REPAIR_RETRY_DELAYS_MS = [1_000, 3_000]
/** The error Chroma answers when its vector index cannot resolve a filtered record. */
const UNRESOLVED_ID_TEXT = 'Error finding id'
/** Unwinds a repair that was asked to stop; it is not a failure. */
const REPAIR_STOPPED = new Error('Memory index repair stopped')

type RepairStop = { problem: MemoryIndexRepairProblem; detail?: string }

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hasVector(vector: number[] | null): vector is number[] {
  return vector !== null && vector.length > 0
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    if (signal?.aborted) finish()
    else signal?.addEventListener('abort', finish)
  })
}

/** Any vector of the collection's dimension lets a filtered query name ids; its direction does not matter. */
function unitVector(dimension: number): number[] {
  const vector = new Array<number>(dimension).fill(0)
  vector[0] = 1
  return vector
}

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
  readonly supportsSearch = true
  private readonly baseUrl: string
  private readonly collectionName: string
  private readonly fallbackCollectionName: string
  private readonly tenant: string
  private readonly database: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly onWarning: ((warning: ChromaStoreWarning) => void) | undefined
  private readonly onIndexRepair: ((report: MemoryIndexRepairReport) => void) | undefined
  private readonly repairRetryDelaysMs: number[]
  private primaryId: string | null = null
  private fallbackId: string | null = null
  private readonly warned = new Set<string>()
  /** The repair in flight, shared by every caller while it runs. */
  private indexRepair: Promise<MemoryIndexRepairReport[]> | null = null
  /** Ids deleted while that repair runs, which it must not write again. */
  private readonly deletedDuringRepair = new Set<string>()

  constructor(options: ChromaHttpStoreOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.collectionName = options.collectionName ?? DEFAULT_COLLECTION
    this.fallbackCollectionName = options.fallbackCollectionName ?? DEFAULT_FALLBACK_COLLECTION
    this.tenant = options.tenant ?? 'default_tenant'
    this.database = options.database ?? 'default_database'
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.onWarning = options.onWarning
    this.onIndexRepair = options.onIndexRepair
    this.repairRetryDelaysMs = options.repairRetryDelaysMs ?? REPAIR_RETRY_DELAYS_MS
  }

  private apiBase(): string {
    return `${this.baseUrl}/api/v2/tenants/${this.tenant}/databases/${this.database}`
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const res = await this.fetchImpl(url, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText)
      throw new ChromaHttpError(`Chroma HTTP ${res.status} (${url}): ${text}`, res.status, text)
    }
    return (await res.json()) as T
  }

  async probe(): Promise<void> {
    await this.requestJson(`${this.baseUrl}/api/v2/heartbeat`, { method: 'GET' })
  }

  async init(): Promise<void> {
    await this.probe()
    this.primaryId = (await this.ensureCollection(this.collectionName)).id
    this.fallbackId = (await this.ensureCollection(this.fallbackCollectionName)).id
  }

  private async ensureCollection(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; dimension: number | null }> {
    const col = await this.requestJson<{ id: string; dimension?: number | null }>(
      `${this.apiBase()}/collections`,
      { method: 'POST', body: JSON.stringify({ name, get_or_create: true }), signal },
    )
    return {
      id: col.id,
      dimension: typeof col.dimension === 'number' && col.dimension > 0 ? col.dimension : null,
    }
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

  /**
   * Writes again the records Chroma's vector index lost. A filtered search
   * names every record it selects before it searches and fails as a whole
   * when the vector index cannot resolve one of them, so every id the
   * metadata store holds is listed page by page and offered the same way, in
   * blocks; a failing block is split until its missing ids are known. Each is
   * then stored again with its document and metadata as they are and a new
   * vector. The work grows with the number of records, so it belongs beside a
   * running instance rather than on the path that brings one up.
   */
  async repairIndex(options: MemoryIndexRepairOptions): Promise<MemoryIndexRepairReport[]> {
    if (this.indexRepair) return this.indexRepair
    const run = this.runIndexRepair(options)
    this.indexRepair = run
    try {
      return await run
    } finally {
      this.indexRepair = null
      this.deletedDuringRepair.clear()
    }
  }

  private async runIndexRepair(
    options: MemoryIndexRepairOptions,
  ): Promise<MemoryIndexRepairReport[]> {
    const reports: MemoryIndexRepairReport[] = []
    // The lexical collection derives its vectors from the text, so it is
    // repaired even when no embedding is available for the other one.
    for (const collection of [
      { name: this.fallbackCollectionName, id: this.requireFallback(), lexical: true },
      { name: this.collectionName, id: this.requirePrimary(), lexical: false },
    ]) {
      const report = await this.repairCollection(collection, options)
      reports.push(report)
      // A run that was asked to stop reports nothing: the next start checks again.
      if (!options.signal?.aborted) {
        try {
          this.onIndexRepair?.(report)
        } catch {
          // A reporting hook must never break memory access.
        }
      }
    }
    return reports
  }

  private async repairCollection(
    collection: { name: string; id: string; lexical: boolean },
    options: MemoryIndexRepairOptions,
  ): Promise<MemoryIndexRepairReport> {
    const report: MemoryIndexRepairReport = { collection: collection.name, orphans: 0, repaired: 0 }
    const signal = options.signal
    let missing: string[]
    let probe: number[]
    try {
      const total = await this.countRecords(collection.id, signal)
      if (total === 0 || signal?.aborted) return report
      const dimension = collection.lexical
        ? FALLBACK_VECTOR_DIM
        : (await this.ensureCollection(collection.name, signal)).dimension
      // A server that holds records without naming their vector size is older than the supported Chroma.
      if (dimension === null) return { ...report, problem: 'unsupported_server' }
      probe = unitVector(dimension)
      missing = await this.findLostIds(collection.id, total, probe, signal)
    } catch (err) {
      return signal?.aborted
        ? report
        : { ...report, problem: 'scan_failed', detail: errorText(err) }
    }
    if (missing.length === 0) return report
    report.orphans = missing.length
    const outcome = await this.rewriteMissing(collection, missing, probe, options)
    report.orphans = outcome.orphans
    report.repaired = outcome.repaired
    if (outcome.stop) {
      report.problem = outcome.stop.problem
      if (outcome.stop.detail !== undefined) report.detail = outcome.stop.detail
    }
    return report
  }

  /**
   * Writes the missing records again. A record deleted meanwhile is gone by
   * request, so it is neither expected back nor counted; of the rest, only
   * what the vector index resolves afterwards counts as repaired.
   */
  private async rewriteMissing(
    collection: { id: string; lexical: boolean },
    missing: string[],
    probe: number[],
    options: MemoryIndexRepairOptions,
  ): Promise<{ orphans: number; repaired: number; stop?: RepairStop }> {
    const signal = options.signal
    // A mismatch known up front saves the embedding of texts that could not be stored.
    if (!collection.lexical && options.dimension !== null && options.dimension !== probe.length) {
      return { orphans: missing.length, repaired: 0, stop: { problem: 'dimension_mismatch' } }
    }
    const written: string[] = []
    // Ids a batch reached and found gone, deleted by someone else while the repair ran.
    const absent = new Set<string>()
    const stop = await this.writeMissingBatches(
      collection,
      missing,
      probe,
      options,
      written,
      absent,
    )
    const expecting = missing.filter((id) => !this.deletedDuringRepair.has(id) && !absent.has(id))
    if (signal?.aborted) return { orphans: expecting.length, repaired: 0 }
    const stored = new Set(written)
    // What was not written is unresolved as well, so only the written ids are offered.
    const storedIds = expecting.filter((id) => stored.has(id))
    try {
      const unresolved = await this.findMissingIds(collection.id, storedIds, probe, signal)
      const repaired = storedIds.length - unresolved.length
      return repaired === expecting.length || stop
        ? { orphans: expecting.length, repaired, stop }
        : {
            orphans: expecting.length,
            repaired,
            stop: { problem: 'write_ignored', detail: UNRESOLVED_ID_TEXT },
          }
    } catch (err) {
      return signal?.aborted
        ? { orphans: expecting.length, repaired: 0 }
        : {
            orphans: expecting.length,
            repaired: 0,
            stop: stop ?? { problem: 'failed', detail: errorText(err) },
          }
    }
  }

  private async writeMissingBatches(
    collection: { id: string; lexical: boolean },
    missing: string[],
    probe: number[],
    options: MemoryIndexRepairOptions,
    written: string[],
    absent: Set<string>,
  ): Promise<RepairStop | undefined> {
    const signal = options.signal
    for (let offset = 0; offset < missing.length; offset += INDEX_REPAIR_BATCH) {
      if (signal?.aborted) return undefined
      const wanted = missing.slice(offset, offset + INDEX_REPAIR_BATCH)
      let records: RawRecord[]
      try {
        // Reading right before writing already leaves out a record deleted meanwhile.
        records = await this.fetchRaw(collection.id, wanted, signal)
      } catch (err) {
        return signal?.aborted ? undefined : { problem: 'failed', detail: errorText(err) }
      }
      const returned = new Set(records.map((record) => record.id))
      for (const id of wanted) if (!returned.has(id)) absent.add(id)
      const live = records.flatMap((record) =>
        record.text !== null && !this.deletedDuringRepair.has(record.id)
          ? [{ record, text: record.text }]
          : [],
      )
      if (live.length === 0) continue
      let vectors: number[][]
      if (collection.lexical) {
        vectors = live.map(({ text }) => lexicalFallbackVector(text))
      } else {
        const embedded = await this.retryDuringRepair(
          () =>
            options.embed(
              live.map(({ text }) => text),
              signal,
            ),
          signal,
        )
        if ('problem' in embedded) return embedded
        // An embedder that cannot run answers with null vectors instead of failing.
        if (!embedded.value.every(hasVector)) return { problem: 'embed_unavailable' }
        vectors = embedded.value
        if (vectors.some((vector) => vector.length !== probe.length)) {
          return { problem: 'dimension_mismatch' }
        }
      }
      // Embedding takes time, during which a record may have been deleted, or the run asked to stop.
      if (signal?.aborted) return undefined
      const keeping = live.flatMap((entry, idx) =>
        this.deletedDuringRepair.has(entry.record.id) || !vectors[idx]
          ? []
          : [{ entry, vector: vectors[idx]! }],
      )
      if (keeping.length === 0) continue
      const stored = await this.retryDuringRepair(
        () =>
          this.upsertRaw(
            collection.id,
            keeping.map(({ entry }) => entry),
            keeping.map(({ vector }) => vector),
            signal,
          ),
        signal,
      )
      if ('problem' in stored) return stored
      const ids = keeping.map(({ entry }) => entry.record.id)
      // A write accepted is not a record indexed. A server with nothing left to
      // rebuild its index from takes the write and loses it, so each batch is
      // checked before the next one is paid for.
      const ignored = await this.confirmWritten(collection.id, ids, probe, signal)
      if (ignored) return ignored
      written.push(...ids)
    }
    return undefined
  }

  /**
   * Whether the vector index resolves the records just written, asked once
   * more after a pause when it does not, as a server may still be applying the
   * write. Returns what to report when they stay unresolved, or when asking
   * itself keeps failing.
   */
  private async confirmWritten(
    collectionId: string,
    ids: string[],
    probe: number[],
    signal?: AbortSignal,
  ): Promise<RepairStop | undefined> {
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) return undefined
      // The batch is asked about as a whole, in one request: which of its records
      // are missing is not the question here. A rejection hands back its cause.
      const outcome: boolean | unknown = await (
        ids.length <= INDEX_REPAIR_SMALL
          ? this.storedVectorsResolve(collectionId, ids, signal)
          : this.vectorIndexResolves(collectionId, ids, probe, signal)
      ).then(
        (found) => found,
        (err: unknown) => err,
      )
      if (signal?.aborted) return undefined
      if (outcome === true) return undefined
      if (attempt > 0) {
        return outcome === false
          ? { problem: 'write_ignored', detail: UNRESOLVED_ID_TEXT }
          : { problem: 'failed', detail: errorText(outcome) }
      }
      await pause(this.repairRetryDelaysMs[0] ?? 0, signal)
    }
  }

  /** Tries an embedding or a write again after a failure, unless asked to stop. */
  private async retryDuringRepair<T>(
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<{ value: T } | RepairStop> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return { value: await work() }
      } catch (err) {
        if (signal?.aborted || attempt >= this.repairRetryDelaysMs.length) {
          return { problem: 'failed', detail: errorText(err) }
        }
        await pause(this.repairRetryDelaysMs[attempt]!, signal)
      }
    }
  }

  /**
   * The ids of a collection its vector index cannot resolve, found without
   * ever holding the whole collection: each page of ids is listed and offered
   * to the index in turn, and only a block that fails is kept for splitting.
   */
  private async findLostIds(
    collectionId: string,
    total: number,
    probe: number[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const lost: string[] = []
    for (let offset = 0; offset < total; offset += INDEX_REPAIR_LIST_PAGE) {
      if (signal?.aborted) throw REPAIR_STOPPED
      const page = await this.fetchIdPage(collectionId, offset, signal)
      if (page.length === 0) break
      lost.push(...(await this.findMissingIds(collectionId, page, probe, signal)))
    }
    return lost
  }

  /**
   * The ids the vector index cannot resolve, out of those offered. A passing
   * block clears all of its ids. A failing one is split, which stays cheap
   * while its lost records sit on one side; once both halves fail, the block
   * is riddled, and asking each small piece of it for its stored vectors
   * costs less than searching again and again.
   */
  private async findMissingIds(
    collectionId: string,
    ids: string[],
    probe: number[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const missing: string[] = []
    const failing: string[][] = []
    const ask = async (block: string[]): Promise<boolean> => {
      // A large block is cheapest to ask through a search, a small one by its stored vectors.
      return block.length <= INDEX_REPAIR_SMALL
        ? await this.storedVectorsResolve(collectionId, block, signal)
        : await this.vectorIndexResolves(collectionId, block, probe, signal)
    }
    for (let offset = 0; offset < ids.length; offset += INDEX_REPAIR_PAGE) {
      if (signal?.aborted) throw REPAIR_STOPPED
      const page = ids.slice(offset, offset + INDEX_REPAIR_PAGE)
      if (!(await ask(page))) failing.push(page)
    }
    while (failing.length > 0) {
      if (signal?.aborted) throw REPAIR_STOPPED
      const block = failing.pop()!
      if (block.length === 1) {
        missing.push(block[0]!)
        continue
      }
      const middle = block.length >> 1
      const firstFound = await ask(block.slice(0, middle))
      const secondFound = await ask(block.slice(middle))
      if (!firstFound && !secondFound && block.length > INDEX_REPAIR_SMALL) {
        for (let offset = 0; offset < block.length; offset += INDEX_REPAIR_SMALL) {
          failing.push(block.slice(offset, offset + INDEX_REPAIR_SMALL))
        }
        continue
      }
      if (!firstFound) failing.push(block.slice(0, middle))
      if (!secondFound) failing.push(block.slice(middle))
    }
    return missing
  }

  /** Whether the vector index resolves every id, asked the way a filtered search names them. */
  private async vectorIndexResolves(
    collectionId: string,
    ids: string[],
    probe: number[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      await this.requestJson(`${this.apiBase()}/collections/${collectionId}/query`, {
        method: 'POST',
        body: JSON.stringify({ ids, query_embeddings: [probe], n_results: 1, include: [] }),
        signal,
      })
      return true
    } catch (err) {
      if (isUnresolvedId(err)) return false
      throw err
    }
  }

  /**
   * Whether the vector index still holds every record, asked for their stored
   * vectors. No search is involved, which is what makes this the cheaper
   * question for a small block. A record deleted meanwhile is left out of the
   * answer instead of failing it.
   */
  private async storedVectorsResolve(
    collectionId: string,
    ids: string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const res = await this.requestJson<
        CollectionGetResponse & { embeddings?: Array<number[] | null> }
      >(`${this.apiBase()}/collections/${collectionId}/get`, {
        method: 'POST',
        body: JSON.stringify({ ids, include: ['embeddings'] }),
        signal,
      })
      return (res.embeddings ?? []).every((vector) => Array.isArray(vector) && vector.length > 0)
    } catch (err) {
      if (isUnresolvedId(err)) return false
      throw err
    }
  }

  private async countRecords(collectionId: string, signal?: AbortSignal): Promise<number> {
    const count = await this.requestJson<unknown>(
      `${this.apiBase()}/collections/${collectionId}/count`,
      { method: 'GET', signal },
    )
    return typeof count === 'number' && count > 0 ? count : 0
  }

  private async fetchIdPage(
    collectionId: string,
    offset: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const res = await this.requestJson<CollectionGetResponse>(
      `${this.apiBase()}/collections/${collectionId}/get`,
      {
        method: 'POST',
        body: JSON.stringify({ offset, limit: INDEX_REPAIR_LIST_PAGE, include: [] }),
        signal,
      },
    )
    return res.ids ?? []
  }

  private async fetchRaw(
    collectionId: string,
    ids: string[],
    signal?: AbortSignal,
  ): Promise<RawRecord[]> {
    const res = await this.requestJson<CollectionGetResponse>(
      `${this.apiBase()}/collections/${collectionId}/get`,
      { method: 'POST', body: JSON.stringify({ ids }), signal },
    )
    return (res.ids ?? []).map((id, idx) => {
      const metadata = res.metadatas?.[idx] ?? {}
      const document = res.documents?.[idx] ?? null
      const data = metadata['data']
      return {
        id,
        document,
        text: typeof data === 'string' && data ? data : document,
        metadata,
      }
    })
  }

  private async upsertRaw(
    collectionId: string,
    records: Array<{ record: RawRecord; text: string }>,
    vectors: number[][],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson(`${this.apiBase()}/collections/${collectionId}/upsert`, {
      method: 'POST',
      body: JSON.stringify({
        ids: records.map(({ record }) => record.id),
        embeddings: vectors,
        documents: records.map(({ record, text }) => record.document ?? text),
        metadatas: records.map(({ record }) => record.metadata),
      }),
      signal,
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
          : isUnresolvedId(err)
            ? { code: 'vector_index_incomplete', detail }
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

  async list(userId: string, limit = 100, filter?: MemoryListFilter): Promise<MemoryRecord[]> {
    const where = this.buildWhere({
      user_id: userId,
      ...(filter?.category ? { category: filter.category } : {}),
    })
    // Tag metadata holds a JSON literal, so tags are matched after fetching.
    // A tag filter therefore scans as far as the lexical fallback does.
    const fetchLimit = filter?.tags && filter.tags.length > 0 ? LEXICAL_SCAN_LIMIT : limit
    const tagFilter = filter?.tags && filter.tags.length > 0 ? filter.tags : null
    const out: MemoryRecord[] = []
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const entries = await this.fetchWhere(collectionId, where, fetchLimit)
      for (const entry of entries) {
        const record = this.toRecord(entry.id, entry.doc, entry.meta)
        if (tagFilter && !tagFilter.some((tag) => record.tags.includes(tag))) continue
        out.push(record)
      }
    }
    out.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return out.slice(0, limit)
  }

  async delete(id: string): Promise<boolean> {
    // A repair in flight must not write this record again once it is gone.
    if (this.indexRepair) this.deletedDuringRepair.add(id)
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
