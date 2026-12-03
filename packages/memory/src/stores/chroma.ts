import { createHash, randomUUID } from 'node:crypto'
import type { MemoryRecord } from '@coworker/contracts'
import { includesArchived } from '../filter.js'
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
import { rankLexically } from '../lexical.js'
import { DEFAULT_LOCAL_EMBED_MODEL } from '../embedders.js'
import {
  idleReembedProgress,
  type BackupCollectionInfo,
  type CollectionEmbedderStatus,
  type EmbedderCompatibilityState,
  type EmbedderDescriptor,
  type MemoryDeleteOptions,
  type MemoryIndexRepairOptions,
  type MemoryIndexRepairProblem,
  type MemoryIndexRepairReport,
  type MemoryListFilter,
  type MemorySearchOptions,
  type MemoryStore,
  type ReembedBackupCleanupResult,
  type ReembedPhase,
  type ReembedProgress,
  type ReembedRunOptions,
  type ReembedStatusSnapshot,
} from '../interfaces.js'
import { canonicalUserId, userIdsEquivalentTo } from '../users.js'
import { isNormalized, normalizeVector } from '../vectors.js'

export interface ChromaHttpStoreOptions {
  baseUrl: string
  /** Collection holding real embeddings. Shared with the Python mem0 data. */
  collectionName?: string
  /** Collection for hash vectors written while no embedder is configured. */
  fallbackCollectionName?: string
  /** Collection holding temporal entity-relation edges. */
  graphCollectionName?: string
  /** Collection for graph edges written without a real embedding. */
  graphFallbackCollectionName?: string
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
  /** Waits before an embedding or a write is tried again during `reembedOnline`. */
  reembedRetryDelaysMs?: number[]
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

/** The distance function a collection was created with. */
export type DistanceSpace = 'l2' | 'cosine' | 'ip'

interface CollectionGetResponse {
  ids?: string[]
  documents?: Array<string | null>
  metadatas?: Array<Record<string, unknown> | null>
  embeddings?: Array<number[] | null>
}

interface CollectionResponse {
  id: string
  name?: string
  dimension?: number | null
  configuration_json?: {
    hnsw_configuration?: { space?: unknown }
  }
  configuration?: {
    hnsw?: { space?: unknown }
  }
  metadata?: Record<string, unknown>
}

/** What this store knows about one collection between requests. */
interface CollectionState {
  name: string
  dimension: number | null
  metadata: Record<string, unknown>
}

interface EnsuredCollection {
  id: string
  dimension: number | null
  space: DistanceSpace
}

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
const DEFAULT_GRAPH_COLLECTION = 'graph_edges'
const DEFAULT_GRAPH_FALLBACK_COLLECTION = 'graph_edges_lexical'
/** Entity rows read per page while rebuilding the lightweight alias map. */
const ENTITY_ALIAS_PAGE = 1_000
/** Vector candidates requested per beam step. */
const GRAPH_HOP_RESULTS = 5
/** Neighbor entities followed from the first hop. */
const GRAPH_HOP_NEIGHBORS = 3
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
/** Records read and rewritten per metadata/vector backfill page. */
const METADATA_BACKFILL_PAGE = 200
const REPAIR_RETRY_DELAYS_MS = [1_000, 3_000]
/** Records read per page while a re-embed copies a collection. */
const REEMBED_PAGE = 200
/** Records embedded and written per request during a re-embed. */
const REEMBED_BATCH = 32
/** Ids deleted from a lexical collection per request after a swap. */
const REEMBED_DELETE_PAGE = 200
/** Waits before an embedding or a staging write is tried again during a re-embed. */
const REEMBED_RETRY_DELAYS_MS = [250, 500]
/** Passes over the concurrent-write delta before the final write barrier. */
const REEMBED_DELTA_PASSES = 50
/** Collection metadata written by the store; read back by a status check. */
const EMBEDDER_KIND_KEY = 'coworker:embedder_kind'
const EMBEDDER_MODEL_KEY = 'coworker:embedder_model'
const EMBEDDER_DIMENSION_KEY = 'coworker:embedder_dimension'
const EMBEDDER_FINGERPRINT_KEY = 'coworker:embedder_fingerprint'
const REEMBED_RUN_KEY = 'coworker:reembed_run_id'
const BACKUP_SOURCE_KEY = 'coworker:backup_source'
const BACKUP_CREATED_AT_KEY = 'coworker:backup_created_at'
/** The error Chroma answers when its vector index cannot resolve a filtered record. */
const UNRESOLVED_ID_TEXT = 'Error finding id'
/** Unwinds a repair that was asked to stop; it is not a failure. */
const REPAIR_STOPPED = new Error('Memory index repair stopped')
/** Unwinds a re-embed whose caller aborted; it is reported as cancelled. */
const REEMBED_ABORTED = new Error('Memory re-embed stopped')

type RepairStop = { problem: MemoryIndexRepairProblem; detail?: string }

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hasVector(vector: number[] | null): vector is number[] {
  return vector !== null && vector.length > 0
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Chroma accepts only scalar metadata values, so a key the caller or a legacy
 * row left empty is dropped instead of failing the whole request.
 */
function scalarMetadata(
  metadata: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value === 'string' || typeof value === 'boolean') out[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

/** The metadata stamped on collections whose vectors one embedder produced. */
function embedderCollectionMetadata(
  embedder: EmbedderDescriptor,
  dimension: number | null,
): Record<string, string | number> {
  const meta: Record<string, string | number> = {
    [EMBEDDER_KIND_KEY]: embedder.kind,
    [EMBEDDER_MODEL_KEY]: embedder.model ?? '',
    [EMBEDDER_FINGERPRINT_KEY]: embedder.fingerprint,
  }
  const resolved = dimension ?? embedder.dimension
  if (resolved !== null) meta[EMBEDDER_DIMENSION_KEY] = resolved
  return meta
}

function metadataString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key]
  return typeof value === 'string' && value ? value : null
}

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) {
    out.push(items.slice(offset, offset + size))
  }
  return out
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw REEMBED_ABORTED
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

function epochMillis(value: unknown): number | null {
  return typeof value === 'string' ? parseIsoMillis(value) : null
}

function distanceSpace(value: unknown): DistanceSpace | null {
  const space = String(value ?? '')
    .trim()
    .toLowerCase()
  if (space === 'cosine') return 'cosine'
  if (space === 'ip' || space === 'inner_product') return 'ip'
  if (space === 'l2' || space === 'l2_squared' || space === 'squared_l2') return 'l2'
  return null
}

/**
 * The distance a collection reports, read back as the cosine similarity of
 * the unit vectors this store writes. Squared L2 on unit vectors is
 * `d = 2 - 2*cos`; cosine distance is `1 - cos`; inner-product distance is
 * `1 - dot`.
 */
export function cosineSimilarityFromDistance(
  distance: number | undefined,
  space: DistanceSpace,
): number {
  const d = Math.max(0, distance ?? 0)
  const cosine = space === 'l2' ? 1 - d / 2 : 1 - d
  return Math.max(0, Math.min(1, cosine))
}

/**
 * A stable, Chroma-safe metadata key for a tag. Tags are free text, so the
 * normalized slug is only a readable prefix; the digest keeps distinct tags
 * distinct.
 */
export function tagKey(tag: string): string {
  const normalized = String(tag).normalize('NFKC').trim().toLowerCase()
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 10)
  return `tag__${slug ? `${slug}__` : ''}${digest}`
}

function isActiveRecord(record: Pick<MemoryRecord, 'status'>): boolean {
  return (record.status ?? 'active') === 'active'
}

/** Up to this many tags get a boolean metadata key for filter pushdown. */
const MAX_TAG_KEYS = 20

/**
 * The complete metadata of one record. Every field this store owns is
 * rewritten, and stale tag keys are dropped.
 */
function metadataForRecord(record: MemoryRecord): Record<string, unknown> {
  const meta: Record<string, unknown> = {}
  meta['data'] = record.content
  meta['user_id'] = record.user_id
  meta['category'] = record.category
  meta['tags'] = JSON.stringify(record.tags)
  meta['hash'] = record.hash
  meta['created_at'] = record.created_at
  meta['updated_at'] = record.updated_at
  const createdMs = epochMillis(record.created_at) ?? epochMillis(record.updated_at)
  if (createdMs !== null) meta['created_at_ms'] = createdMs
  const updatedMs = epochMillis(record.updated_at)
  if (updatedMs !== null) meta['updated_at_ms'] = updatedMs
  meta['status'] = record.status ?? 'active'
  if (record.superseded_by) meta['superseded_by'] = record.superseded_by
  addTagKeys(meta, record.tags)
  return meta
}

function addTagKeys(meta: Record<string, unknown>, tags: readonly string[]): void {
  for (const key of Object.keys(meta)) {
    if (key.startsWith('tag__')) delete meta[key]
  }
  const seen = new Set<string>()
  let written = 0
  for (const tag of tags) {
    if (written >= MAX_TAG_KEYS) break
    if (typeof tag !== 'string' || !tag.trim()) continue
    const key = tagKey(tag)
    if (seen.has(key)) continue
    seen.add(key)
    meta[key] = true
    written += 1
  }
}

/**
 * Completes a stored record's metadata without changing any field it already
 * carries: only the scalars this store derives and the derived tag keys are
 * added or refreshed.
 */
function backfilledMetadata(
  record: MemoryRecord,
  previous: Record<string, unknown>,
): Record<string, unknown> {
  const meta: Record<string, unknown> = { ...previous }
  if (!Number.isInteger(meta['created_at_ms'])) {
    const createdMs = epochMillis(record.created_at) ?? epochMillis(record.updated_at)
    if (createdMs !== null) meta['created_at_ms'] = createdMs
  }
  if (!Number.isInteger(meta['updated_at_ms'])) {
    const updatedMs = epochMillis(record.updated_at)
    if (updatedMs !== null) meta['updated_at_ms'] = updatedMs
  }
  if (
    meta['status'] !== 'active' &&
    meta['status'] !== 'superseded' &&
    meta['status'] !== 'archived'
  ) {
    meta['status'] = record.status ?? 'active'
  }
  if (typeof meta['tags'] !== 'string') meta['tags'] = JSON.stringify(record.tags)
  addTagKeys(meta, record.tags)
  return meta
}

/** Whether a stored record is missing a field the current writer always adds. */
function needsMetadataBackfill(meta: Record<string, unknown>): boolean {
  if (!Number.isInteger(meta['created_at_ms'])) return true
  if (!Number.isInteger(meta['updated_at_ms'])) return true
  if (
    meta['status'] !== 'active' &&
    meta['status'] !== 'superseded' &&
    meta['status'] !== 'archived'
  ) {
    return true
  }
  const expected = new Set(parseTags(meta['tags']).slice(0, MAX_TAG_KEYS).map(tagKey))
  if ([...expected].some((key) => meta[key] !== true)) return true
  return Object.keys(meta).some((key) => key.startsWith('tag__') && !expected.has(key))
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
  private readonly graphCollectionName: string
  private readonly graphFallbackCollectionName: string
  private readonly tenant: string
  private readonly database: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly onWarning: ((warning: ChromaStoreWarning) => void) | undefined
  private readonly onIndexRepair: ((report: MemoryIndexRepairReport) => void) | undefined
  private readonly repairRetryDelaysMs: number[]
  private readonly reembedRetryDelaysMs: number[]
  private primaryId: string | null = null
  private fallbackId: string | null = null
  private graphId: string | null = null
  private graphFallbackId: string | null = null
  /** The embedder writes are built with, once the engine told the store. */
  private embedder: EmbedderDescriptor | null = null
  /** Name, vector size, and metadata of every collection this store touched. */
  private readonly collectionState = new Map<string, CollectionState>()
  private readonly warned = new Set<string>()
  /** Lowercased entity name -> id/name per owner; never edge documents or vectors. */
  private readonly entityAliases = new Map<string, Map<string, { id: string; name: string }>>()
  private readonly entityAliasesLoaded = new Set<string>()
  /** The repair in flight, shared by every caller while it runs. */
  private indexRepair: Promise<MemoryIndexRepairReport[]> | null = null
  /** Ids deleted while that repair runs, which it must not write again. */
  private readonly deletedDuringRepair = new Set<string>()
  /** Distance function each collection was created with, by collection id. */
  private readonly spacesById = new Map<string, DistanceSpace>()
  /** Collections whose scalar metadata has been completed by a repair pass. */
  private readonly metadataBackfilled = new Set<string>()
  /**
   * Set while a blue-green re-embed runs. Writes then stage into the lexical
   * collection and are recorded for the delta reconciliation.
   */
  private reembedActive = false
  private reembedProgressHook: ((progress: ReembedProgress) => void) | undefined
  private progress: ReembedProgress = idleReembedProgress()
  private readonly dirtyMemoryIds = new Set<string>()
  private readonly deletedMemoryIds = new Set<string>()
  private readonly dirtyGraphIds = new Set<string>()
  private readonly deletedGraphIds = new Set<string>()
  /** Set while the swap runs: new writes wait, in-flight writes finish first. */
  private writeGate: Promise<void> | null = null
  private inflightWrites = 0
  private writerIdleWaiters: Array<() => void> = []

  constructor(options: ChromaHttpStoreOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.collectionName = options.collectionName ?? DEFAULT_COLLECTION
    this.fallbackCollectionName = options.fallbackCollectionName ?? DEFAULT_FALLBACK_COLLECTION
    this.graphCollectionName = options.graphCollectionName ?? DEFAULT_GRAPH_COLLECTION
    this.graphFallbackCollectionName =
      options.graphFallbackCollectionName ?? DEFAULT_GRAPH_FALLBACK_COLLECTION
    this.tenant = options.tenant ?? 'default_tenant'
    this.database = options.database ?? 'default_database'
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.onWarning = options.onWarning
    this.onIndexRepair = options.onIndexRepair
    this.repairRetryDelaysMs = options.repairRetryDelaysMs ?? REPAIR_RETRY_DELAYS_MS
    this.reembedRetryDelaysMs = options.reembedRetryDelaysMs ?? REEMBED_RETRY_DELAYS_MS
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

  /**
   * A request whose success carries no body: Chroma answers renames and
   * deletes with 204/204-style empty responses, which must not be parsed.
   */
  private async requestVoid(url: string, init?: RequestInit): Promise<void> {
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
    await res.text().catch(() => '')
  }

  async probe(): Promise<void> {
    await this.requestJson(`${this.baseUrl}/api/v2/heartbeat`, { method: 'GET' })
  }

  /** Every collection the server holds; fakes may not implement it. */
  private async listCollections(signal?: AbortSignal): Promise<CollectionResponse[]> {
    const res = await this.requestJson<unknown>(`${this.apiBase()}/collections`, {
      method: 'GET',
      signal,
    })
    return Array.isArray(res) ? (res as CollectionResponse[]) : []
  }

  private rememberCollections(collections: CollectionResponse[]): void {
    for (const col of collections) {
      if (!col || typeof col.id !== 'string' || !col.id) continue
      const previous = this.collectionState.get(col.id)
      const dimension =
        typeof col.dimension === 'number' && col.dimension > 0
          ? col.dimension
          : (previous?.dimension ?? null)
      const name =
        typeof col.name === 'string' && col.name
          ? col.name
          : (previous?.name ?? this.collectionName)
      this.collectionState.set(col.id, {
        name,
        dimension,
        metadata: col.metadata ?? previous?.metadata ?? {},
      })
      const space =
        distanceSpace(col.configuration_json?.hnsw_configuration?.space) ??
        distanceSpace(col.configuration?.hnsw?.space) ??
        distanceSpace(col.metadata?.['hnsw:space'])
      if (space) this.spacesById.set(col.id, space)
    }
  }

  async init(): Promise<void> {
    await this.probe()
    // A server that cannot list collections still supports every other call;
    // its collection dimensions are learned from the create/get answers.
    try {
      this.rememberCollections(await this.listCollections())
    } catch {
      // Listing is an enhancement, not a requirement of init.
    }
    const primary = await this.ensureCollection(this.collectionName)
    const fallback = await this.ensureCollection(this.fallbackCollectionName)
    // A new edge collection is asked for cosine space; an existing one keeps
    // whichever space its response reports, exactly like the memory collections.
    const graph = await this.ensureCollection(this.graphCollectionName, undefined, {
      'hnsw:space': 'cosine',
    })
    const graphFallback = await this.ensureCollection(this.graphFallbackCollectionName, undefined, {
      'hnsw:space': 'cosine',
    })
    this.primaryId = primary.id
    this.fallbackId = fallback.id
    this.graphId = graph.id
    this.graphFallbackId = graphFallback.id
  }

  private async ensureCollection(
    name: string,
    signal?: AbortSignal,
    metadata?: Record<string, unknown>,
  ): Promise<EnsuredCollection> {
    const col = await this.requestJson<CollectionResponse>(`${this.apiBase()}/collections`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        get_or_create: true,
        ...(metadata ? { metadata: scalarMetadata(metadata) } : {}),
      }),
      signal,
    })
    const previous = this.collectionState.get(col.id)
    const dimension =
      typeof col.dimension === 'number' && col.dimension > 0
        ? col.dimension
        : (previous?.dimension ?? null)
    const space =
      distanceSpace(col.configuration_json?.hnsw_configuration?.space) ??
      distanceSpace(col.configuration?.hnsw?.space) ??
      distanceSpace(col.metadata?.['hnsw:space']) ??
      this.spacesById.get(col.id) ??
      'l2'
    this.spacesById.set(col.id, space)
    this.collectionState.set(col.id, {
      name: typeof col.name === 'string' && col.name ? col.name : name,
      dimension,
      metadata: {
        ...(previous?.metadata ?? {}),
        ...(col.metadata ?? {}),
        ...(metadata ? scalarMetadata(metadata) : {}),
      },
    })
    return {
      id: col.id,
      dimension,
      space,
    }
  }

  /** Tells the store which embedder writes and searches are built with. */
  setEmbedderDescriptor(embedder: EmbedderDescriptor): void {
    this.embedder = embedder
  }

  private spaceFor(collectionId: string): DistanceSpace {
    return this.spacesById.get(collectionId) ?? 'l2'
  }

  private requirePrimary(): string {
    if (!this.primaryId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.primaryId
  }

  private requireFallback(): string {
    if (!this.fallbackId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.fallbackId
  }

  private requireGraph(): string {
    if (!this.graphId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.graphId
  }

  private requireGraphFallback(): string {
    if (!this.graphFallbackId) throw new Error('ChromaHttpMemoryStore not initialized')
    return this.graphFallbackId
  }

  private collectionDimension(collectionId: string | null): number | null {
    if (!collectionId) return null
    return this.collectionState.get(collectionId)?.dimension ?? null
  }

  private warnDimensionMismatch(expected: number | null, got: number, collection: string): void {
    const detail =
      expected === null
        ? `Collection ${collection} rejected an embedding with dimension ${got}`
        : `Collection ${collection} expects embedding with dimension of ${expected}, got ${got}`
    this.warnOnce({ code: 'embedding_dimension_mismatch', detail })
  }

  /**
   * Whether a real vector must go to the lexical collection instead of the
   * primary one. A running migration stages every write; a dimension mismatch
   * stages the vectors that do not fit, keeping writes usable until a manual
   * re-embed is started.
   */
  private shouldStageMemoryWrite(vector: number[]): boolean {
    if (this.reembedActive) return true
    const expected = this.collectionDimension(this.primaryId)
    if (expected !== null && vector.length !== expected) {
      this.warnDimensionMismatch(expected, vector.length, this.collectionName)
      return true
    }
    return false
  }

  /**
   * Reserves one place among the writes in flight. A write started while the
   * final barrier is up waits for it, so it lands in the new collections.
   */
  private async enterWrite(): Promise<void> {
    while (this.writeGate) await this.writeGate
    this.inflightWrites += 1
  }

  private leaveWrite(): void {
    this.inflightWrites -= 1
    if (this.inflightWrites > 0) return
    const waiters = this.writerIdleWaiters
    this.writerIdleWaiters = []
    for (const waiter of waiters) waiter()
  }

  private async drainWriters(): Promise<void> {
    if (this.inflightWrites === 0) return
    await new Promise<void>((resolve) => this.writerIdleWaiters.push(resolve))
  }

  /**
   * Runs the swap between two states of the collections. New writes wait at
   * the gate; writes already running are allowed to finish, and the caller
   * reconciles their delta before swapping. The gate is released afterwards,
   * so a write can never see a half-renamed pair of collections.
   */
  private async withWriteBarrier<T>(work: () => Promise<T>): Promise<T> {
    let release!: () => void
    this.writeGate = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await this.drainWriters()
      return await work()
    } finally {
      this.writeGate = null
      release()
    }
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

  /** Graph rows carry `owner` rather than `user_id`. */
  private ownerWhere(owner: string): Where {
    const ids = userIdsEquivalentTo(owner)
    return ids.length > 1 ? { owner: { $in: ids } } : { owner: ids[0] }
  }

  private buildWhere(options: {
    user_id?: string
    category?: string
    tags?: string[]
    start?: string
    end?: string
    include_archived?: boolean
  }): Where | undefined {
    const clauses: Where[] = []
    const user = this.userWhere(options.user_id)
    if (user) clauses.push(user)
    if (options.category) clauses.push({ category: options.category })
    if (options.include_archived !== true) clauses.push({ status: 'active' })
    const startMs = parseIsoMillis(options.start)
    if (startMs !== null) clauses.push({ created_at_ms: { $gte: startMs } })
    const endMs = parseIsoMillis(options.end)
    if (endMs !== null) clauses.push({ created_at_ms: { $lte: endMs } })
    const tagClauses = (options.tags ?? [])
      .filter((tag) => typeof tag === 'string' && tag.trim().length > 0)
      .map((tag) => ({ [tagKey(tag)]: true }))
    if (tagClauses.length === 1) clauses.push(tagClauses[0]!)
    else if (tagClauses.length > 1) clauses.push({ $or: tagClauses })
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
    signal?: AbortSignal,
  ): Promise<CollectionEntry[]> {
    const res = await this.requestJson<CollectionQueryResponse>(
      `${this.apiBase()}/collections/${collectionId}/query`,
      {
        method: 'POST',
        body: JSON.stringify({
          query_embeddings: [normalizeVector(vector)],
          n_results: nResults,
          where,
        }),
        signal,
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
    if (options.include_archived !== true && !isActiveRecord(record)) return false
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

  /** Writes one record with an already computed vector. */
  private async upsertMemoryEmbedding(
    collectionId: string,
    record: MemoryRecord,
    embedding: number[],
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.requestJson(`${this.apiBase()}/collections/${collectionId}/upsert`, {
      method: 'POST',
      body: JSON.stringify({
        ids: [record.id],
        embeddings: [embedding],
        documents: [record.content],
        metadatas: [metadata],
      }),
    })
  }

  async upsert(record: MemoryRecord, vector?: number[] | null): Promise<void> {
    await this.enterWrite()
    try {
      const hasRealVector = Boolean(vector && vector.length > 0)
      // A running migration, and a collection whose vector size does not match
      // the embedder, both keep new writes in the 128-dim lexical collection:
      // the write is immediately readable instead of failing with HTTP 400.
      let staged = !hasRealVector || this.shouldStageMemoryWrite(vector!)
      const metadata = metadataForRecord(record)
      const lexical = normalizeVector(lexicalFallbackVector(record.content))
      if (staged) {
        await this.upsertMemoryEmbedding(this.requireFallback(), record, lexical, metadata)
      } else {
        try {
          await this.upsertMemoryEmbedding(
            this.requirePrimary(),
            record,
            normalizeVector(vector!),
            metadata,
          )
        } catch (err) {
          if (!this.isDimensionMismatch(err)) throw err
          this.warnDimensionMismatch(
            this.collectionDimension(this.primaryId),
            vector!.length,
            this.collectionName,
          )
          staged = true
          await this.upsertMemoryEmbedding(this.requireFallback(), record, lexical, metadata)
        }
      }
      if (this.reembedActive) {
        this.dirtyMemoryIds.add(record.id)
        this.deletedMemoryIds.delete(record.id)
      }
    } finally {
      this.leaveWrite()
    }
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
      if (total === 0) {
        // An empty collection has no legacy metadata left to backfill.
        this.metadataBackfilled.add(collection.id)
        return report
      }
      if (signal?.aborted) return report
      const ensured = await this.ensureCollection(collection.name, signal)
      const dimension = collection.lexical ? FALLBACK_VECTOR_DIM : ensured.dimension
      // A server that holds records without naming their vector size is older than the supported Chroma.
      if (dimension === null) return { ...report, problem: 'unsupported_server' }
      probe = unitVector(dimension)
      missing = await this.findLostIds(collection.id, total, probe, signal)
    } catch (err) {
      return signal?.aborted
        ? report
        : { ...report, problem: 'scan_failed', detail: errorText(err) }
    }
    if (missing.length > 0) {
      report.orphans = missing.length
      const outcome = await this.rewriteMissing(collection, missing, probe, options)
      report.orphans = outcome.orphans
      report.repaired = outcome.repaired
      if (outcome.stop) {
        report.problem = outcome.stop.problem
        if (outcome.stop.detail !== undefined) report.detail = outcome.stop.detail
      }
    }
    if (!signal?.aborted) {
      const backfill = await this.backfillMetadata(collection.id, signal)
      if (backfill !== null) {
        if (backfill.metadataUpdated > 0) report.metadataUpdated = backfill.metadataUpdated
        if (backfill.vectorsNormalized > 0) report.vectorsNormalized = backfill.vectorsNormalized
        this.metadataBackfilled.add(collection.id)
      }
    }
    return report
  }

  /**
   * Completes the scalar metadata of every record and normalizes vectors that
   * predate the unit-vector convention. It reads stored vectors and writes
   * them back unchanged in direction, so no embedding model is involved.
   * Returns null when the pass could not finish; the next repair retries it.
   */
  private async backfillMetadata(
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<{ metadataUpdated: number; vectorsNormalized: number } | null> {
    let offset = 0
    let metadataUpdated = 0
    let vectorsNormalized = 0
    try {
      for (;;) {
        if (signal?.aborted) return null
        const res = await this.requestJson<CollectionGetResponse>(
          `${this.apiBase()}/collections/${collectionId}/get`,
          {
            method: 'POST',
            body: JSON.stringify({
              offset,
              limit: METADATA_BACKFILL_PAGE,
              include: ['metadatas', 'documents', 'embeddings'],
            }),
            signal,
          },
        )
        const ids = res.ids ?? []
        if (ids.length === 0) break
        const metadataUpdates: Array<{ id: string; metadata: Record<string, unknown> }> = []
        const vectorUpdates: Array<{ id: string; embedding: number[] }> = []
        ids.forEach((id, idx) => {
          const metadata = res.metadatas?.[idx] ?? {}
          const embedding = res.embeddings?.[idx]
          const needsMetadata = needsMetadataBackfill(metadata)
          const needsVector =
            Array.isArray(embedding) && embedding.length > 0 && !isNormalized(embedding)
          if (needsMetadata) {
            const record = this.toRecord(id, res.documents?.[idx] ?? null, metadata)
            metadataUpdates.push({ id, metadata: backfilledMetadata(record, metadata) })
          }
          if (needsVector) vectorUpdates.push({ id, embedding: normalizeVector(embedding!) })
        })
        if (metadataUpdates.length > 0) {
          await this.requestJson(`${this.apiBase()}/collections/${collectionId}/update`, {
            method: 'POST',
            body: JSON.stringify({
              ids: metadataUpdates.map((entry) => entry.id),
              metadatas: metadataUpdates.map((entry) => entry.metadata),
            }),
            signal,
          })
          metadataUpdated += metadataUpdates.length
        }
        if (vectorUpdates.length > 0) {
          await this.requestJson(`${this.apiBase()}/collections/${collectionId}/update`, {
            method: 'POST',
            body: JSON.stringify({
              ids: vectorUpdates.map((entry) => entry.id),
              embeddings: vectorUpdates.map((entry) => entry.embedding),
            }),
            signal,
          })
          vectorsNormalized += vectorUpdates.length
        }
        offset += ids.length
        if (ids.length < METADATA_BACKFILL_PAGE) break
      }
      return { metadataUpdated, vectorsNormalized }
    } catch {
      // The search fallback stays in place until a later repair completes the pass.
      return null
    }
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
        vectors = embedded.value.map(normalizeVector)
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
      const hits = await this.fetchWhere(collectionId, where, 100)
      for (const hit of hits) {
        const record = this.toRecord(hit.id, hit.doc, hit.meta)
        // Archived records do not block writing the fact again.
        if (record.hash === hash && isActiveRecord(record)) return record
      }
    }
    return null
  }

  /** Whether legacy records could still be hidden by a pushed-down clause. */
  private hasPushedClauses(options: MemorySearchOptions): boolean {
    if (options.include_archived !== true) return true
    if ((options.tags ?? []).some((tag) => typeof tag === 'string' && tag.trim().length > 0)) {
      return true
    }
    return parseIsoMillis(options.start) !== null || parseIsoMillis(options.end) !== null
  }

  async search(options: MemorySearchOptions): Promise<MemoryRecord[]> {
    const where = this.buildWhere(options)
    const broadWhere = this.buildWhere({
      user_id: options.user_id,
      category: options.category,
      include_archived: true,
    })
    const topK = options.top_k ?? 8
    const threshold = options.threshold ?? 0.1
    const pushed = this.hasPushedClauses(options)
    const scored = new Map<string, MemoryRecord>()

    const candidates = Math.min(Math.max(topK * 5, topK), MAX_VECTOR_CANDIDATES)
    const addVectorHits = (collectionId: string, hits: CollectionEntry[]): void => {
      const space = this.spaceFor(collectionId)
      for (const hit of hits) {
        const score = cosineSimilarityFromDistance(hit.distance, space)
        const record = this.toRecord(hit.id, hit.doc, hit.meta, score)
        if (!this.matchesPostFilters(record, options)) continue
        const existing = scored.get(record.id)
        if (existing && (existing.score ?? 0) >= score) continue
        scored.set(record.id, record)
      }
    }
    /**
     * Legacy records written before `status`, `created_at_ms`, and `tag__*`
     * existed disappear from a pushed-down query. Until the collection has
     * been backfilled, a sparse answer is retried with only the scalar
     * owner/category filter and the remaining clauses applied in process.
     */
    const completeSparseAnswer = async (
      collectionId: string,
      vector: number[],
      hits: CollectionEntry[],
    ): Promise<void> => {
      if (!pushed || hits.length >= topK) return
      if (this.metadataBackfilled.has(collectionId)) return
      try {
        const broad = await this.queryVectors(collectionId, vector, broadWhere, LEXICAL_SCAN_LIMIT)
        addVectorHits(collectionId, broad)
      } catch (err) {
        reportVectorFailure(err)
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
      const primary = this.requirePrimary()
      try {
        const hits = await this.queryVectors(primary, options.queryVector, where, candidates)
        addVectorHits(primary, hits)
        await completeSparseAnswer(primary, options.queryVector, hits)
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
      const fallback = this.requireFallback()
      const vector = lexicalFallbackVector(options.query)
      try {
        const hits = await this.queryVectors(fallback, vector, where, candidates)
        addVectorHits(fallback, hits)
        await completeSparseAnswer(fallback, vector, hits)
      } catch (err) {
        reportVectorFailure(err)
        lexicalTargets.push(fallback)
      }
    }

    const lexicalWhere = where
    for (const collectionId of lexicalTargets) {
      let entries: CollectionEntry[]
      try {
        const scanWhere =
          pushed && !this.metadataBackfilled.has(collectionId) ? broadWhere : lexicalWhere
        entries = await this.fetchWhere(collectionId, scanWhere, LEXICAL_SCAN_LIMIT)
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
    let newest: MemoryRecord | null = null
    // A write staged during a migration is newer than the copy it replaces.
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const [hit] = await this.fetchIds(collectionId, [id])
      if (!hit) continue
      const record = this.toRecord(hit.id, hit.doc, hit.meta)
      if (!newest || record.updated_at.localeCompare(newest.updated_at) > 0) newest = record
    }
    return newest
  }

  /** Adds one name to the tiny per-owner dictionary used to find seed entities. */
  private rememberEntityAlias(owner: string, id: string, name: string): void {
    let map = this.entityAliases.get(owner)
    if (!map) {
      map = new Map()
      this.entityAliases.set(owner, map)
    }
    map.set(normalizeEntityName(name), { id, name: displayEntityName(name) })
  }

  /**
   * Reads only `metadatas` from both edge collections, in pages, to rebuild an
   * owner's entity dictionary. A relation added while a re-embed runs is in the
   * lexical collection, so both are read; no documents or vectors are kept.
   */
  private async loadEntityAliases(
    owner: string,
    signal?: AbortSignal,
  ): Promise<Map<string, { id: string; name: string }>> {
    let map = this.entityAliases.get(owner)
    if (!map) {
      map = new Map()
      this.entityAliases.set(owner, map)
    }
    if (this.entityAliasesLoaded.has(owner)) return map
    const collectionIds = [this.requireGraph()]
    if (this.graphFallbackId) collectionIds.push(this.graphFallbackId)
    const where = this.ownerWhere(owner)
    for (const collectionId of collectionIds) {
      let offset = 0
      for (;;) {
        const res = await this.requestJson<CollectionGetResponse>(
          `${this.apiBase()}/collections/${collectionId}/get`,
          {
            method: 'POST',
            body: JSON.stringify({
              where,
              offset,
              limit: ENTITY_ALIAS_PAGE,
              include: ['metadatas'],
            }),
            signal,
          },
        )
        const ids = res.ids ?? []
        if (ids.length === 0) break
        ids.forEach((_id, index) => {
          const meta = res.metadatas?.[index] ?? {}
          const subjectId = firstString(meta, 'subject_id')
          const subjectName = firstString(meta, 'subject_name')
          const objectId = firstString(meta, 'object_id')
          const objectName = firstString(meta, 'object_name')
          if (subjectId && subjectName) this.rememberEntityAlias(owner, subjectId, subjectName)
          if (objectId && objectName) this.rememberEntityAlias(owner, objectId, objectName)
        })
        offset += ids.length
        if (ids.length < ENTITY_ALIAS_PAGE) break
      }
    }
    this.entityAliasesLoaded.add(owner)
    return map
  }

  /** Both edge collections, the formal one first. */
  private graphCollectionIds(): string[] {
    const ids = [this.requireGraph()]
    if (this.graphFallbackId) ids.push(this.graphFallbackId)
    return ids
  }

  private async upsertGraphEdge(
    collectionId: string,
    id: string,
    vector: number[],
    document: string,
    metadata: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson(`${this.apiBase()}/collections/${collectionId}/upsert`, {
      method: 'POST',
      body: JSON.stringify({
        ids: [id],
        embeddings: [vector],
        documents: [document],
        metadatas: [metadata],
      }),
      signal,
    })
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
    await this.enterWrite()
    try {
      return await this.applyRelationsLocked(owner, relations, options)
    } finally {
      this.leaveWrite()
    }
  }

  private async applyRelationsLocked(
    owner: string,
    relations: MemoryRelationInput[],
    options: {
      sourceMemoryId?: string
      now?: string
      embed?: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
      signal?: AbortSignal
    },
  ): Promise<{ added: number; invalidated: number }> {
    const ownerId = canonicalUserId(owner)
    const now = options.now ?? new Date().toISOString()
    const nowMs = parseIsoMillis(now) ?? Date.now()
    const graphId = this.requireGraph()
    const graphFallbackId = this.requireGraphFallback()
    const collections = this.graphCollectionIds()
    const additions: Array<{
      subjectId: string
      objectId: string
      subject: string
      object: string
      predicate: string
      document: string
    }> = []
    const seenAdditions = new Set<string>()

    for (const relation of relations) {
      if (relation.op !== 'add') continue
      const subject = displayEntityName(relation.subject)
      const predicate = displayEntityName(relation.predicate)
      const object = displayEntityName(relation.object)
      if (!subject || !predicate || !object) continue
      const subjectId = canonicalEntityId(subject)
      const objectId = canonicalEntityId(object)
      if (!subjectId || !objectId) continue
      const key = `${subjectId}\u0000${predicate.normalize('NFKC').toLowerCase()}\u0000${objectId}`
      if (seenAdditions.has(key)) continue
      // A relation staged in the lexical collection is just as active as one in
      // the formal collection, so both are checked before adding a duplicate.
      let active = false
      for (const collectionId of collections) {
        const matches = await this.fetchWhere(
          collectionId,
          {
            $and: [
              this.ownerWhere(ownerId),
              { subject_id: subjectId },
              { predicate },
              { object_id: objectId },
              { valid_to_ms: 0 },
            ],
          },
          1,
        )
        if (matches.length > 0) {
          active = true
          break
        }
      }
      if (active) continue
      seenAdditions.add(key)
      additions.push({
        subjectId,
        objectId,
        subject,
        object,
        predicate,
        document: `${subject} ${predicate} ${object}`,
      })
    }

    let vectors: Array<number[] | null> = additions.map(() => null)
    if (additions.length > 0 && options.embed) {
      try {
        vectors = await options.embed(
          additions.map(({ document }) => document),
          options.signal,
        )
      } catch {
        // The lexical projection keeps relation search working without an embedder.
      }
    }

    let added = 0
    for (const [index, addition] of additions.entries()) {
      if (options.signal?.aborted) break
      const embedded = vectors[index]
      const hasRealVector = Boolean(embedded && embedded.length > 0)
      const edgeId = `edge_${randomUUID()}`
      const metadata = {
        owner: ownerId,
        subject_id: addition.subjectId,
        subject_name: addition.subject,
        predicate: addition.predicate,
        object_id: addition.objectId,
        object_name: addition.object,
        valid_from: now,
        valid_from_ms: nowMs,
        valid_to: '',
        valid_to_ms: 0,
        source_memory_id: options.sourceMemoryId ?? '',
      }
      const lexical = normalizeVector(lexicalFallbackVector(addition.document))
      let staged = !hasRealVector || this.reembedActive
      const expected = this.collectionDimension(this.graphId)
      if (!staged && hasRealVector && expected !== null && embedded!.length !== expected) {
        this.warnDimensionMismatch(expected, embedded!.length, this.graphCollectionName)
        staged = true
      }
      if (staged) {
        await this.upsertGraphEdge(
          graphFallbackId,
          edgeId,
          lexical,
          addition.document,
          metadata,
          options.signal,
        )
      } else {
        try {
          await this.upsertGraphEdge(
            graphId,
            edgeId,
            normalizeVector(embedded!),
            addition.document,
            metadata,
            options.signal,
          )
        } catch (err) {
          if (!this.isDimensionMismatch(err)) throw err
          this.warnDimensionMismatch(
            this.collectionDimension(this.graphId),
            embedded!.length,
            this.graphCollectionName,
          )
          await this.upsertGraphEdge(
            graphFallbackId,
            edgeId,
            lexical,
            addition.document,
            metadata,
            options.signal,
          )
        }
      }
      if (this.reembedActive) {
        this.dirtyGraphIds.add(edgeId)
        this.deletedGraphIds.delete(edgeId)
      }
      this.rememberEntityAlias(ownerId, addition.subjectId, addition.subject)
      this.rememberEntityAlias(ownerId, addition.objectId, addition.object)
      added += 1
    }

    let invalidated = 0
    for (const relation of relations) {
      if (relation.op !== 'invalidate' || options.signal?.aborted) continue
      const subject = displayEntityName(relation.subject)
      const predicate = displayEntityName(relation.predicate)
      const object = displayEntityName(relation.object)
      if (!subject || !predicate || !object) continue
      const subjectId = canonicalEntityId(subject)
      const objectId = canonicalEntityId(object)
      if (!subjectId || !objectId) continue
      for (const collectionId of collections) {
        const matches = await this.fetchWhere(
          collectionId,
          {
            $and: [
              this.ownerWhere(ownerId),
              { subject_id: subjectId },
              { predicate },
              { object_id: objectId },
              { valid_to_ms: 0 },
            ],
          },
          100,
        )
        for (const match of matches) {
          await this.patchMetadata(collectionId, match.id, match.meta, {
            valid_to: now,
            valid_to_ms: nowMs,
          })
          if (this.reembedActive) this.dirtyGraphIds.add(match.id)
          invalidated += 1
        }
      }
    }

    return { added, invalidated }
  }

  private toGraphEdge(id: string, meta: Record<string, unknown>, score?: number): GraphEdge | null {
    const owner = firstString(meta, 'owner')
    const subjectId = firstString(meta, 'subject_id')
    const subjectName = firstString(meta, 'subject_name')
    const predicate = firstString(meta, 'predicate')
    const objectId = firstString(meta, 'object_id')
    const objectName = firstString(meta, 'object_name')
    const validFrom = firstString(meta, 'valid_from')
    if (!owner || !subjectId || !objectId || !predicate || !validFrom) return null
    const validTo = firstString(meta, 'valid_to')
    const sourceMemoryId = firstString(meta, 'source_memory_id')
    return {
      id,
      owner: canonicalUserId(owner),
      subject_id: subjectId,
      subject_name: subjectName,
      predicate,
      object_id: objectId,
      object_name: objectName,
      valid_from: validFrom,
      valid_to: validTo || null,
      ...(sourceMemoryId ? { source_memory_id: sourceMemoryId } : {}),
      ...(score !== undefined ? { score } : {}),
    }
  }

  /** Owner and temporal clauses shared by every graph query. */
  private graphWhere(
    owners: string[],
    start: string | undefined,
    end: string | undefined,
    extra?: Where,
  ): Where {
    const ownerIds = [...new Set(owners.flatMap((owner) => userIdsEquivalentTo(owner)))]
    const clauses: Where[] = [
      ownerIds.length > 1 ? { owner: { $in: ownerIds } } : { owner: ownerIds[0] },
    ]
    if (!start && !end) {
      clauses.push({ valid_to_ms: 0 })
    } else {
      const endMs = parseIsoMillis(end)
      if (endMs !== null) clauses.push({ valid_from_ms: { $lte: endMs } })
    }
    if (extra) clauses.push(extra)
    return clauses.length === 1 ? clauses[0]! : { $and: clauses }
  }

  /**
   * One beam step over both edge collections. A real query vector is used when
   * it fits the formal collection; a different dimension, a missing embedder,
   * or a failed vector query falls back to ranking the edge documents
   * lexically, so a graph read never fails on a stale collection.
   */
  private async graphHop(
    owners: string[],
    frontier: string[],
    query: string,
    queryVector: number[] | null,
    start: string | undefined,
    end: string | undefined,
    signal?: AbortSignal,
  ): Promise<GraphEdge[]> {
    if (frontier.length === 0) return []
    const where = this.graphWhere(owners, start, end, {
      $or: [{ subject_id: { $in: frontier } }, { object_id: { $in: frontier } }],
    })
    const found = new Map<string, GraphEdge>()
    const absorbEdge = (edge: GraphEdge): void => {
      const existing = found.get(edge.id)
      if (existing && (existing.score ?? 0) >= (edge.score ?? 0)) return
      found.set(edge.id, edge)
    }
    const queryCollection = async (collectionId: string, vector: number[]): Promise<void> => {
      const hits = await this.queryVectors(collectionId, vector, where, GRAPH_HOP_RESULTS, signal)
      const space = this.spaceFor(collectionId)
      for (const hit of hits) {
        const edge = this.toGraphEdge(
          hit.id,
          hit.meta,
          cosineSimilarityFromDistance(hit.distance, space),
        )
        if (!edge || !edgeMatchesTimeWindow(edge, start, end)) continue
        absorbEdge(edge)
      }
    }
    const rankEdgeDocuments = async (collectionId: string): Promise<void> => {
      try {
        const entries = await this.fetchWhere(collectionId, where, LEXICAL_SCAN_LIMIT)
        const scores = rankLexically(
          query,
          entries.map((entry) => ({ content: entry.doc })),
        )
        entries.forEach((entry, idx) => {
          const edge = this.toGraphEdge(entry.id, entry.meta, scores[idx] ?? 0)
          if (!edge || !edgeMatchesTimeWindow(edge, start, end)) return
          absorbEdge(edge)
        })
      } catch (err) {
        this.warnOnce({ code: 'embedding_request_failed', detail: errorText(err) })
      }
    }
    const reportVectorFailure = (err: unknown, collectionId: string): void => {
      if (this.isDimensionMismatch(err)) {
        const expected = this.collectionDimension(collectionId)
        const got = queryVector?.length ?? FALLBACK_VECTOR_DIM
        this.warnDimensionMismatch(
          expected,
          got,
          collectionId === this.graphId
            ? this.graphCollectionName
            : this.graphFallbackCollectionName,
        )
        return
      }
      this.warnOnce({ code: 'embedding_request_failed', detail: errorText(err) })
    }

    const graphId = this.requireGraph()
    const realVector = queryVector && queryVector.length > 0 ? queryVector : null
    const graphDimension = this.collectionDimension(graphId)
    if (realVector) {
      if (graphDimension !== null && realVector.length !== graphDimension) {
        this.warnDimensionMismatch(graphDimension, realVector.length, this.graphCollectionName)
        await rankEdgeDocuments(graphId)
      } else {
        try {
          await queryCollection(graphId, realVector)
        } catch (err) {
          reportVectorFailure(err, graphId)
          await rankEdgeDocuments(graphId)
        }
      }
    } else if (graphDimension === FALLBACK_VECTOR_DIM) {
      // Older versions wrote lexical edges into the formal collection itself.
      try {
        await queryCollection(graphId, lexicalFallbackVector(query))
      } catch (err) {
        reportVectorFailure(err, graphId)
        await rankEdgeDocuments(graphId)
      }
    } else {
      // Without a real vector the formal collection cannot be queried by
      // similarity unless it was built from lexical 128-dim vectors.
      await rankEdgeDocuments(graphId)
    }

    if (this.graphFallbackId) {
      try {
        await queryCollection(this.graphFallbackId, lexicalFallbackVector(query))
      } catch (err) {
        reportVectorFailure(err, this.graphFallbackId)
        await rankEdgeDocuments(this.graphFallbackId)
      }
    }

    return [...found.values()]
  }

  /**
   * Vector-guided beam search over `graph_edges`:
   * 1. match entity names in the query (longest first) and seed from memories;
   * 2. rank relations touching the seeds;
   * 3. follow up to three newly discovered entities for one more hop.
   */
  async queryGraph(
    options: GraphQueryOptions & { owners: string[] },
    signal?: AbortSignal,
  ): Promise<GraphQueryResult> {
    const owners = [
      ...new Set(
        options.owners
          .map((owner) => String(owner ?? '').trim())
          .filter((owner) => owner.length > 0)
          .map((owner) => canonicalUserId(owner)),
      ),
    ]
    if (owners.length === 0 || !this.graphId) return { edges: [], memoryIds: [] }

    const dictionaries = await Promise.all(
      owners.map((owner) => this.loadEntityAliases(owner, signal)),
    )
    // The same name may exist in two readable namespaces; both ids can seed.
    const dictionary = new Map<string, { id: string; name: string }>()
    for (const entries of dictionaries) {
      for (const [key, value] of entries) dictionary.set(`${key}\u0000${value.id}`, value)
    }
    const queryLower = options.query.toLowerCase()
    const names = [...dictionary.values()]
      .map((entry) => ({ id: entry.id, name: entry.name.toLowerCase() }))
      .filter((entry) => entry.name.length > 0)
      .sort((left, right) => right.name.length - left.name.length)
    const seeds = new Set<string>()
    const matchedNames: string[] = []
    for (const entry of names) {
      if (!queryLower.includes(entry.name)) continue
      // A shorter entity already inside a longer matched name is partial noise.
      if (matchedNames.some((existing) => existing.includes(entry.name))) continue
      seeds.add(entry.id)
      matchedNames.push(entry.name)
    }

    const seedMemoryIds = options.seedMemoryIds ?? []
    if (seedMemoryIds.length > 0) {
      const where = this.graphWhere(owners, options.start, options.end, {
        source_memory_id: { $in: seedMemoryIds },
      })
      try {
        for (const collectionId of this.graphCollectionIds()) {
          const entries = await this.fetchWhere(collectionId, where, 500)
          for (const entry of entries) {
            const edge = this.toGraphEdge(entry.id, entry.meta)
            if (!edge || !edgeMatchesTimeWindow(edge, options.start, options.end)) continue
            seeds.add(edge.subject_id)
            seeds.add(edge.object_id)
          }
        }
      } catch {
        // Seeded entities are optional; the name matches still seed the walk.
      }
    }
    if (seeds.size === 0) return { edges: [], memoryIds: [] }

    // Only a vector from the configured embedder may be sent to the formal
    // collection. Without one the hop ranks edge documents lexically.
    const queryVector =
      options.queryVector && options.queryVector.length > 0 ? options.queryVector : null
    const found = new Map<string, GraphEdge>()
    const absorb = (edges: GraphEdge[]): GraphEdge[] => {
      for (const edge of edges) {
        const existing = found.get(edge.id)
        if (existing && (existing.score ?? 0) >= (edge.score ?? 0)) continue
        found.set(edge.id, edge)
      }
      return edges
    }
    const visited = new Set(seeds)
    const hopOne = absorb(
      await this.graphHop(
        owners,
        [...seeds],
        options.query,
        queryVector,
        options.start,
        options.end,
        signal,
      ),
    )
    const neighborScores = new Map<string, number>()
    for (const edge of hopOne) {
      for (const id of [edge.subject_id, edge.object_id]) {
        if (visited.has(id)) continue
        neighborScores.set(id, Math.max(neighborScores.get(id) ?? 0, edge.score ?? 0))
      }
    }
    const frontier = [...neighborScores.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, GRAPH_HOP_NEIGHBORS)
      .map(([id]) => id)
    for (const id of frontier) visited.add(id)

    if ((options.maxHops ?? 2) >= 2 && frontier.length > 0) {
      absorb(
        await this.graphHop(
          owners,
          frontier,
          options.query,
          queryVector,
          options.start,
          options.end,
          signal,
        ),
      )
    }

    const maxEdges = options.maxEdges ?? 10
    const edges = [...found.values()]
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

  async list(userId: string, limit = 100, filter?: MemoryListFilter): Promise<MemoryRecord[]> {
    // Active records are selected in process so legacy rows without `status`
    // stay visible and archived rows never crowd out the requested limit.
    const where = this.buildWhere({
      user_id: userId,
      ...(filter?.category ? { category: filter.category } : {}),
      include_archived: true,
    })
    const includeArchived = includesArchived(filter)
    // Tag metadata holds a JSON literal, so tags are matched after fetching.
    // A tag filter therefore scans as far as the lexical fallback does.
    const fetchLimit =
      filter?.tags && filter.tags.length > 0
        ? LEXICAL_SCAN_LIMIT
        : includeArchived
          ? limit
          : LEXICAL_SCAN_LIMIT
    const tagFilter = filter?.tags && filter.tags.length > 0 ? filter.tags : null
    const out: MemoryRecord[] = []
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      const entries = await this.fetchWhere(collectionId, where, fetchLimit)
      for (const entry of entries) {
        const record = this.toRecord(entry.id, entry.doc, entry.meta)
        if (!includeArchived && !isActiveRecord(record)) continue
        if (tagFilter && !tagFilter.some((tag) => record.tags.includes(tag))) continue
        out.push(record)
      }
    }
    out.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return out.slice(0, limit)
  }

  /** Rewrites a record's metadata without touching its stored embedding. */
  private async patchMetadata(
    collectionId: string,
    id: string,
    previous: Record<string, unknown>,
    patch: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const metadata: Record<string, unknown> = { ...previous }
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete metadata[key]
      else metadata[key] = value
    }
    await this.requestJson(`${this.apiBase()}/collections/${collectionId}/update`, {
      method: 'POST',
      body: JSON.stringify({ ids: [id], metadatas: [metadata] }),
      signal,
    })
  }

  async delete(id: string, options: MemoryDeleteOptions = {}): Promise<boolean> {
    await this.enterWrite()
    const hard = options.hard === true
    // A repair in flight must not write this record again once it is gone.
    if (hard && this.indexRepair) this.deletedDuringRepair.add(id)
    try {
      let existed = false
      for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
        const [hit] = await this.fetchIds(collectionId, [id])
        if (!hit) continue
        existed = true
        if (hard) {
          await this.requestJson(`${this.apiBase()}/collections/${collectionId}/delete`, {
            method: 'POST',
            body: JSON.stringify({ ids: [id] }),
          })
        } else {
          await this.patchMetadata(collectionId, id, hit.meta, {
            status: options.status ?? 'archived',
            superseded_by: options.supersededBy,
          })
        }
      }
      // The delta reconciliation copies the archived state (or removes the id)
      // into the staging collections before the swap.
      if (this.reembedActive) {
        if (hard) {
          this.deletedMemoryIds.add(id)
          this.dirtyMemoryIds.delete(id)
        } else if (existed) {
          this.dirtyMemoryIds.add(id)
        }
      }
      return existed
    } finally {
      this.leaveWrite()
    }
  }

  async restore(id: string): Promise<MemoryRecord | null> {
    await this.enterWrite()
    try {
      let restored: MemoryRecord | null = null
      for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
        const [hit] = await this.fetchIds(collectionId, [id])
        if (!hit) continue
        const record = this.toRecord(hit.id, hit.doc, hit.meta)
        if (!isActiveRecord(record)) {
          await this.patchMetadata(collectionId, id, hit.meta, {
            status: 'active',
            superseded_by: undefined,
          })
        }
        const candidate: MemoryRecord = { ...record, status: 'active' }
        delete candidate.superseded_by
        if (!restored || candidate.updated_at.localeCompare(restored.updated_at) > 0) {
          restored = candidate
        }
      }
      if (this.reembedActive && restored) this.dirtyMemoryIds.add(id)
      return restored
    } finally {
      this.leaveWrite()
    }
  }

  // ---------------------------------------------------------------------------
  // Embedder compatibility and online blue-green re-embedding
  // ---------------------------------------------------------------------------

  private snapshotProgress(): ReembedProgress {
    return { ...this.progress, backupsCreated: [...this.progress.backupsCreated] }
  }

  getReembedProgress(): ReembedProgress {
    return this.snapshotProgress()
  }

  private emitProgress(): void {
    const hook = this.reembedProgressHook
    if (!hook) return
    try {
      hook(this.snapshotProgress())
    } catch {
      // A progress hook must never break a migration.
    }
  }

  private setPhase(phase: ReembedPhase): void {
    this.progress = { ...this.progress, phase }
    this.emitProgress()
  }

  private updateProgress(patch: Partial<ReembedProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.emitProgress()
  }

  /** `GET /collections` may carry a collection the create answer did not name. */
  private describeCollection(
    name: string,
    fallbackId: string | null,
    listed: CollectionResponse | undefined,
  ): { id: string; dimension: number | null; metadata: Record<string, unknown> } {
    const id = listed?.id ?? fallbackId ?? ''
    const cached = id ? this.collectionState.get(id) : undefined
    const dimension =
      typeof listed?.dimension === 'number' && listed.dimension > 0
        ? listed.dimension
        : (cached?.dimension ?? null)
    return {
      id,
      dimension,
      metadata: { ...(cached?.metadata ?? {}), ...(listed?.metadata ?? {}) },
    }
  }

  private async safeCount(collectionId: string): Promise<number> {
    try {
      return await this.countRecords(collectionId)
    } catch {
      return 0
    }
  }

  private compatibilityStatus(input: {
    recordCount: number
    stagedLexicalCount: number
    dimension: number | null
    metadata: Record<string, unknown>
    descriptor: EmbedderDescriptor
    available: boolean
  }): EmbedderCompatibilityState {
    if (input.recordCount === 0 && input.stagedLexicalCount === 0) return 'compatible'
    if (!input.available) return 'embedder_unavailable'
    const currentDimension = input.descriptor.dimension
    if (
      input.recordCount > 0 &&
      input.dimension !== null &&
      currentDimension !== null &&
      input.dimension !== currentDimension
    ) {
      return 'dimension_mismatch'
    }
    const storedFingerprint = metadataString(input.metadata, EMBEDDER_FINGERPRINT_KEY)
    if (
      input.recordCount > 0 &&
      storedFingerprint !== null &&
      storedFingerprint !== input.descriptor.fingerprint
    ) {
      return 'model_mismatch'
    }
    if (
      input.recordCount > 0 &&
      storedFingerprint === null &&
      input.descriptor.model !== DEFAULT_LOCAL_EMBED_MODEL
    ) {
      return 'legacy_unverified'
    }
    if (input.stagedLexicalCount > 0) return 'pending_lexical'
    return 'compatible'
  }

  /**
   * Reports how the collections relate to one embedder without touching a
   * record. The status is exact: the counts come from `/count`, the vector
   * sizes from the collection responses, and the model from the metadata this
   * store stamps when it creates or migrates a collection.
   */
  async inspectEmbedderStatus(options: {
    embedder: EmbedderDescriptor
    probeDimension?: () => Promise<number | null>
    signal?: AbortSignal
  }): Promise<ReembedStatusSnapshot> {
    let descriptor: EmbedderDescriptor = { ...options.embedder }
    let probed = true
    if (options.probeDimension) {
      let dimension: number | null
      try {
        dimension = await options.probeDimension()
      } catch {
        dimension = null
      }
      probed = dimension !== null
      if (dimension !== null) descriptor = { ...descriptor, dimension }
    }
    const available = descriptor.kind !== 'noop' && probed

    let listed: CollectionResponse[] | null
    try {
      listed = await this.listCollections(options.signal)
      this.rememberCollections(listed)
    } catch {
      // Servers and fakes without a collection listing still answer counts;
      // the collection ids and dimensions learned at init remain usable.
      listed = null
    }
    const byName = new Map<string, CollectionResponse>()
    for (const col of listed ?? []) {
      if (typeof col?.name === 'string' && col.name) byName.set(col.name, col)
    }

    const describeEntry = async (
      name: string,
      id: string | null,
      stagedName: string,
      stagedId: string | null,
    ): Promise<CollectionEmbedderStatus> => {
      const info = this.describeCollection(name, id, byName.get(name))
      const staged = this.describeCollection(stagedName, stagedId, byName.get(stagedName))
      const recordCount = info.id ? await this.safeCount(info.id) : 0
      const stagedLexicalCount = staged.id ? await this.safeCount(staged.id) : 0
      return {
        name,
        recordCount,
        stagedLexicalCount,
        dimension: info.dimension,
        embedderKind: metadataString(info.metadata, EMBEDDER_KIND_KEY),
        embedderModel: metadataString(info.metadata, EMBEDDER_MODEL_KEY),
        embedderFingerprint: metadataString(info.metadata, EMBEDDER_FINGERPRINT_KEY),
        status: this.compatibilityStatus({
          recordCount,
          stagedLexicalCount,
          dimension: info.dimension,
          metadata: info.metadata,
          descriptor,
          available,
        }),
      }
    }

    const collections = [
      await describeEntry(
        this.collectionName,
        this.primaryId,
        this.fallbackCollectionName,
        this.fallbackId,
      ),
      await describeEntry(
        this.graphCollectionName,
        this.graphId,
        this.graphFallbackCollectionName,
        this.graphFallbackId,
      ),
    ]

    const backupPattern = new RegExp(
      `^(${escapeRegExp(this.collectionName)}|${escapeRegExp(this.graphCollectionName)})__backup_`,
    )
    const stagingPattern = new RegExp(
      `^(${escapeRegExp(this.collectionName)}|${escapeRegExp(this.graphCollectionName)})__reembed_`,
    )
    const backups: BackupCollectionInfo[] = []
    const stagingLeftovers: string[] = []
    for (const col of listed ?? []) {
      if (typeof col?.name !== 'string' || !col.name || typeof col.id !== 'string') continue
      if (backupPattern.test(col.name)) {
        backups.push({
          name: col.name,
          sourceCollection: col.name.startsWith(`${this.collectionName}__backup_`)
            ? 'memories'
            : 'graph_edges',
          id: col.id,
          recordCount: await this.safeCount(col.id),
          dimension: typeof col.dimension === 'number' && col.dimension > 0 ? col.dimension : null,
          embedderModel: metadataString(col.metadata ?? {}, EMBEDDER_MODEL_KEY),
          createdAt:
            metadataString(col.metadata ?? {}, BACKUP_CREATED_AT_KEY) ??
            metadataString(col.metadata ?? {}, 'coworker:created_at'),
        })
      } else if (stagingPattern.test(col.name)) {
        stagingLeftovers.push(col.name)
      }
    }

    const needsMigration = collections.some(
      (entry) =>
        entry.status === 'dimension_mismatch' ||
        entry.status === 'model_mismatch' ||
        entry.status === 'pending_lexical',
    )
    const totalRecords = collections.reduce(
      (total, entry) => total + entry.recordCount + entry.stagedLexicalCount,
      0,
    )
    return {
      supported: true,
      currentEmbedder: descriptor,
      needsMigration,
      canStart: available && totalRecords > 0,
      collections,
      backups,
      stagingLeftovers,
      job: this.snapshotProgress(),
    }
  }

  /** Reads every row of one collection, in pages, with its documents and metadata. */
  private async pageEntries(
    collectionId: string,
    signal?: AbortSignal,
  ): Promise<CollectionEntry[]> {
    const out: CollectionEntry[] = []
    let offset = 0
    for (;;) {
      throwIfAborted(signal)
      const res = await this.requestJson<CollectionGetResponse>(
        `${this.apiBase()}/collections/${collectionId}/get`,
        {
          method: 'POST',
          body: JSON.stringify({
            offset,
            limit: REEMBED_PAGE,
            include: ['documents', 'metadatas'],
          }),
          signal,
        },
      )
      const ids = res.ids ?? []
      if (ids.length === 0) break
      out.push(...ChromaHttpMemoryStore.toEntries(res))
      offset += ids.length
      if (ids.length < REEMBED_PAGE) break
    }
    return out
  }

  /**
   * The union of records in one collection and its lexical sibling. An id in
   * both is taken from the newer copy, which is normally the lexical one:
   * updates made while no embedder was configured were staged there.
   */
  private async collectMemoryRecords(
    signal?: AbortSignal,
  ): Promise<Array<{ record: MemoryRecord; metadata: Record<string, unknown> }>> {
    const byId = new Map<string, { record: MemoryRecord; metadata: Record<string, unknown> }>()
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      for (const entry of await this.pageEntries(collectionId, signal)) {
        const record = this.toRecord(entry.id, entry.doc, entry.meta)
        const previous = byId.get(record.id)
        if (previous && previous.record.updated_at > record.updated_at) continue
        const metadata = scalarMetadata(backfilledMetadata(record, entry.meta))
        if (typeof metadata['data'] !== 'string') metadata['data'] = record.content
        byId.set(record.id, { record, metadata })
      }
    }
    return [...byId.values()]
  }

  /** The union of edge rows in `graph_edges` and its lexical sibling. */
  private async collectGraphRecords(signal?: AbortSignal): Promise<
    Array<{
      id: string
      document: string
      metadata: Record<string, unknown>
      order: string
    }>
  > {
    const byId = new Map<
      string,
      { id: string; document: string; metadata: Record<string, unknown>; order: string }
    >()
    const collectionIds = [this.requireGraph()]
    if (this.graphFallbackId) collectionIds.push(this.graphFallbackId)
    for (const collectionId of collectionIds) {
      for (const entry of await this.pageEntries(collectionId, signal)) {
        const document =
          entry.doc ||
          firstString(entry.meta, 'data') ||
          [
            firstString(entry.meta, 'subject_name'),
            firstString(entry.meta, 'predicate'),
            firstString(entry.meta, 'object_name'),
          ]
            .filter(Boolean)
            .join(' ')
        if (!document) continue
        const order = firstString(entry.meta, 'updated_at', 'valid_from')
        const previous = byId.get(entry.id)
        if (previous && previous.order > order) continue
        byId.set(entry.id, {
          id: entry.id,
          document,
          metadata: scalarMetadata(entry.meta),
          order,
        })
      }
    }
    return [...byId.values()]
  }

  /**
   * Embeds one batch, retrying a transport failure. An empty vector is a
   * failure too: writing it would leave the collection unable to resolve the
   * record, so the run stops and the staging collections are removed.
   */
  private async embedForReembed(
    options: ReembedRunOptions,
    texts: string[],
    signal?: AbortSignal,
  ): Promise<number[][]> {
    if (texts.length === 0) return []
    for (let attempt = 0; ; attempt += 1) {
      throwIfAborted(signal)
      try {
        const vectors = await options.embed(texts, signal)
        if (!Array.isArray(vectors) || vectors.length !== texts.length) {
          throw new Error('The embedder did not return one vector per text')
        }
        return vectors.map((vector, index) => {
          if (!vector || vector.length === 0) {
            throw new Error(`The embedder returned no vector for text ${index + 1}`)
          }
          return normalizeVector(vector)
        })
      } catch (err) {
        if (signal?.aborted) throw REEMBED_ABORTED
        if (attempt >= this.reembedRetryDelaysMs.length) throw err
        await pause(this.reembedRetryDelaysMs[attempt]!, signal)
        if (signal?.aborted) throw REEMBED_ABORTED
      }
    }
  }

  private assertTargetDimension(vectors: number[][], targetDimension: number): void {
    const wrong = vectors.find((vector) => vector.length !== targetDimension)
    if (!wrong) return
    throw new Error(
      `The embedder returned a vector of dimension ${wrong.length} while it reported ${targetDimension}`,
    )
  }

  private asRawRecord(entry: {
    id: string
    document: string
    metadata: Record<string, unknown>
  }): RawRecord {
    return {
      id: entry.id,
      document: entry.document,
      text: entry.document,
      metadata: entry.metadata,
    }
  }

  private async deleteIds(
    collectionId: string,
    ids: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    for (const chunk of chunked(ids, REEMBED_DELETE_PAGE)) {
      await this.requestJson(`${this.apiBase()}/collections/${collectionId}/delete`, {
        method: 'POST',
        body: JSON.stringify({ ids: chunk }),
        signal,
      })
    }
  }

  private async fetchMemoryRecordsByIds(
    ids: string[],
  ): Promise<Map<string, { record: MemoryRecord; metadata: Record<string, unknown> }>> {
    const byId = new Map<string, { record: MemoryRecord; metadata: Record<string, unknown> }>()
    if (ids.length === 0) return byId
    for (const collectionId of [this.requirePrimary(), this.requireFallback()]) {
      for (const chunk of chunked(ids, REEMBED_DELETE_PAGE)) {
        let entries: CollectionEntry[]
        try {
          entries = await this.fetchIds(collectionId, chunk)
        } catch {
          continue
        }
        for (const entry of entries) {
          const record = this.toRecord(entry.id, entry.doc, entry.meta)
          const previous = byId.get(record.id)
          if (previous && previous.record.updated_at > record.updated_at) continue
          const metadata = scalarMetadata(backfilledMetadata(record, entry.meta))
          if (typeof metadata['data'] !== 'string') metadata['data'] = record.content
          byId.set(record.id, { record, metadata })
        }
      }
    }
    return byId
  }

  private async fetchGraphRecordsByIds(
    ids: string[],
  ): Promise<Map<string, { id: string; document: string; metadata: Record<string, unknown> }>> {
    const byId = new Map<
      string,
      { id: string; document: string; metadata: Record<string, unknown> }
    >()
    if (ids.length === 0) return byId
    const collectionIds = [this.requireGraph()]
    if (this.graphFallbackId) collectionIds.push(this.graphFallbackId)
    for (const collectionId of collectionIds) {
      for (const chunk of chunked(ids, REEMBED_DELETE_PAGE)) {
        let entries: CollectionEntry[]
        try {
          entries = await this.fetchIds(collectionId, chunk)
        } catch {
          continue
        }
        for (const entry of entries) {
          const document =
            entry.doc ||
            firstString(entry.meta, 'data') ||
            [
              firstString(entry.meta, 'subject_name'),
              firstString(entry.meta, 'predicate'),
              firstString(entry.meta, 'object_name'),
            ]
              .filter(Boolean)
              .join(' ')
          if (!document) continue
          byId.set(entry.id, {
            id: entry.id,
            document,
            metadata: scalarMetadata(entry.meta),
          })
        }
      }
    }
    return byId
  }

  /**
   * Copies the writes that arrived during the copy into the staging
   * collections. Returns whether anything was pending. Ids are taken from the
   * shared sets first so a write racing this pass is never lost: it either
   * lands in this snapshot or leaves the sets non-empty for the next pass.
   */
  private async reconcileReembedDelta(input: {
    memoriesStagingId: string
    graphStagingId: string
    targetDimension: number
    options: ReembedRunOptions
    migratedMemoryIds: Set<string>
    migratedGraphIds: Set<string>
  }): Promise<boolean> {
    const memoryIds = [...this.dirtyMemoryIds]
    const deletedMemories = [...this.deletedMemoryIds]
    const graphIds = [...this.dirtyGraphIds]
    const deletedGraphs = [...this.deletedGraphIds]
    this.dirtyMemoryIds.clear()
    this.deletedMemoryIds.clear()
    this.dirtyGraphIds.clear()
    this.deletedGraphIds.clear()
    if (memoryIds.length + deletedMemories.length + graphIds.length + deletedGraphs.length === 0) {
      return false
    }

    const signal = input.options.signal
    let reconciled = 0
    const deletedMemorySet = new Set(deletedMemories)
    if (deletedMemories.length > 0) {
      await this.deleteIds(input.memoriesStagingId, deletedMemories, signal)
      for (const id of deletedMemories) input.migratedMemoryIds.add(id)
    }
    const liveMemoryIds = memoryIds.filter((id) => !deletedMemorySet.has(id))
    const memoryRecords = await this.fetchMemoryRecordsByIds(liveMemoryIds)
    for (const batch of chunked([...memoryRecords.values()], REEMBED_BATCH)) {
      throwIfAborted(signal)
      const vectors = await this.embedForReembed(
        input.options,
        batch.map((entry) => entry.record.content),
        signal,
      )
      this.assertTargetDimension(vectors, input.targetDimension)
      await this.upsertRaw(
        input.memoriesStagingId,
        batch.map((entry) => ({
          record: this.asRawRecord({
            id: entry.record.id,
            document: entry.record.content,
            metadata: entry.metadata,
          }),
          text: entry.record.content,
        })),
        vectors,
        signal,
      )
      for (const entry of batch) {
        input.migratedMemoryIds.add(entry.record.id)
        reconciled += 1
      }
    }

    const deletedGraphSet = new Set(deletedGraphs)
    if (deletedGraphs.length > 0) {
      await this.deleteIds(input.graphStagingId, deletedGraphs, signal)
      for (const id of deletedGraphs) input.migratedGraphIds.add(id)
    }
    const liveGraphIds = graphIds.filter((id) => !deletedGraphSet.has(id))
    const graphRecords = await this.fetchGraphRecordsByIds(liveGraphIds)
    for (const batch of chunked([...graphRecords.values()], REEMBED_BATCH)) {
      throwIfAborted(signal)
      const vectors = await this.embedForReembed(
        input.options,
        batch.map((entry) => entry.document),
        signal,
      )
      this.assertTargetDimension(vectors, input.targetDimension)
      await this.upsertRaw(
        input.graphStagingId,
        batch.map((entry) => ({
          record: this.asRawRecord(entry),
          text: entry.document,
        })),
        vectors,
        signal,
      )
      for (const entry of batch) {
        input.migratedGraphIds.add(entry.id)
        reconciled += 1
      }
    }

    if (reconciled > 0) {
      this.updateProgress({ deltaReconciled: this.progress.deltaReconciled + reconciled })
    }
    return true
  }

  private rememberRename(id: string, name: string): void {
    const previous = this.collectionState.get(id)
    this.collectionState.set(id, {
      name,
      dimension: previous?.dimension ?? null,
      metadata: previous?.metadata ?? {},
    })
  }

  private forgetCollection(id: string): void {
    this.collectionState.delete(id)
    this.spacesById.delete(id)
    this.metadataBackfilled.delete(id)
  }

  private renameCollection(
    id: string,
    name: string,
    metadata?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.requestVoid(`${this.apiBase()}/collections/${id}`, {
      method: 'PUT',
      body: JSON.stringify({
        new_name: name,
        ...(metadata ? { new_metadata: scalarMetadata(metadata) } : {}),
      }),
      signal,
    })
  }

  /**
   * Renames the formal collections to backups and the staging collections to
   * their formal names, then removes the ids now living in the new collections
   * from the lexical siblings. Old collections with records are always kept as
   * backups until the user confirms cleanup; an empty one is removed instead,
   * which also frees a vector size the old embedder locked in. A rename that
   * fails halfway is compensated, so a failed swap leaves the original names
   * usable.
   */
  private async swapReembeddedCollections(input: {
    runId: string
    targetDimension: number
    embedder: EmbedderDescriptor
    memoriesStaging: EnsuredCollection
    graphStaging: EnsuredCollection
    migratedMemoryIds: Set<string>
    migratedGraphIds: Set<string>
    signal?: AbortSignal
  }): Promise<string[]> {
    const signal = input.signal
    const now = new Date().toISOString()
    const backups: string[] = []
    const embedderMeta = embedderCollectionMetadata(input.embedder, input.targetDimension)
    const memoriesStagingName = `${this.collectionName}__reembed_${input.runId}`
    const graphStagingName = `${this.graphCollectionName}__reembed_${input.runId}`

    const primaryId = this.requirePrimary()
    const primaryCount = await this.countRecords(primaryId, signal)
    let memoryBackupId: string | null = null
    if (primaryCount > 0) {
      const previous = this.collectionState.get(primaryId)
      await this.renameCollection(
        primaryId,
        `${this.collectionName}__backup_${input.runId}`,
        {
          ...(previous?.metadata ?? {}),
          [BACKUP_SOURCE_KEY]: this.collectionName,
          [BACKUP_CREATED_AT_KEY]: now,
          [REEMBED_RUN_KEY]: input.runId,
        },
        signal,
      )
      memoryBackupId = primaryId
      this.rememberRename(primaryId, `${this.collectionName}__backup_${input.runId}`)
      backups.push(`${this.collectionName}__backup_${input.runId}`)
    }
    try {
      if (primaryCount === 0) {
        await this.requestVoid(
          `${this.apiBase()}/collections/${encodeURIComponent(this.collectionName)}`,
          { method: 'DELETE', signal },
        )
        this.forgetCollection(primaryId)
      }
      await this.renameCollection(input.memoriesStaging.id, this.collectionName, undefined, signal)
    } catch (err) {
      await this.restoreMemoryCollectionName({
        backupId: memoryBackupId,
        stagingId: input.memoriesStaging.id,
        stagingName: memoriesStagingName,
        hadRecords: primaryCount > 0,
      })
      throw err
    }
    this.primaryId = input.memoriesStaging.id
    this.collectionState.set(input.memoriesStaging.id, {
      name: this.collectionName,
      dimension: input.targetDimension,
      metadata: {
        ...(this.collectionState.get(input.memoriesStaging.id)?.metadata ?? {}),
        ...embedderMeta,
      },
    })
    this.spacesById.set(input.memoriesStaging.id, 'cosine')
    this.metadataBackfilled.add(input.memoriesStaging.id)

    const graphId = this.requireGraph()
    let graphBackupId: string | null = null
    try {
      const graphCount = await this.countRecords(graphId, signal)
      if (graphCount > 0) {
        const previous = this.collectionState.get(graphId)
        await this.renameCollection(
          graphId,
          `${this.graphCollectionName}__backup_${input.runId}`,
          {
            ...(previous?.metadata ?? {}),
            [BACKUP_SOURCE_KEY]: this.graphCollectionName,
            [BACKUP_CREATED_AT_KEY]: now,
            [REEMBED_RUN_KEY]: input.runId,
          },
          signal,
        )
        graphBackupId = graphId
        this.rememberRename(graphId, `${this.graphCollectionName}__backup_${input.runId}`)
        backups.push(`${this.graphCollectionName}__backup_${input.runId}`)
      } else {
        await this.requestVoid(
          `${this.apiBase()}/collections/${encodeURIComponent(this.graphCollectionName)}`,
          { method: 'DELETE', signal },
        )
        this.forgetCollection(graphId)
      }
      await this.renameCollection(
        input.graphStaging.id,
        this.graphCollectionName,
        undefined,
        signal,
      )
    } catch (err) {
      // The graph half did not land; put the memory half back as well so both
      // original collections stay usable.
      await this.restoreCollectionName({
        formalName: this.graphCollectionName,
        backupId: graphBackupId,
        stagingId: input.graphStaging.id,
        stagingName: graphStagingName,
      })
      if (graphBackupId) {
        const index = backups.indexOf(`${this.graphCollectionName}__backup_${input.runId}`)
        if (index >= 0) backups.splice(index, 1)
      }
      await this.restoreMemoryCollectionName({
        backupId: memoryBackupId,
        stagingId: input.memoriesStaging.id,
        stagingName: memoriesStagingName,
        hadRecords: primaryCount > 0,
        swapped: true,
      })
      throw err
    }
    this.graphId = input.graphStaging.id
    this.collectionState.set(input.graphStaging.id, {
      name: this.graphCollectionName,
      dimension: input.targetDimension,
      metadata: {
        ...(this.collectionState.get(input.graphStaging.id)?.metadata ?? {}),
        ...embedderMeta,
      },
    })
    this.spacesById.set(input.graphStaging.id, 'cosine')
    this.metadataBackfilled.add(input.graphStaging.id)
    this.entityAliases.clear()
    this.entityAliasesLoaded.clear()

    // Records now in the swapped-in collections are removed from the lexical
    // siblings. A failure here only leaves readable duplicates behind; it must
    // not turn a completed swap into a failed migration.
    try {
      await this.deleteIds(this.requireFallback(), [...input.migratedMemoryIds], signal)
    } catch {
      // The next repair or a later re-embed reconciles the leftovers.
    }
    if (this.graphFallbackId) {
      try {
        await this.deleteIds(this.graphFallbackId, [...input.migratedGraphIds], signal)
      } catch {
        // Same as above for the lexical graph collection.
      }
    }
    return backups
  }

  /**
   * Puts the formal memories collection name back on the old collection after
   * a failed swap. A collection with records is renamed back from its backup;
   * an empty one is recreated, as it had nothing to preserve.
   */
  private async restoreMemoryCollectionName(input: {
    backupId: string | null
    stagingId: string
    stagingName: string
    hadRecords: boolean
    swapped?: boolean
  }): Promise<void> {
    if (input.swapped) {
      try {
        await this.renameCollection(input.stagingId, input.stagingName)
        this.rememberRename(input.stagingId, input.stagingName)
      } catch {
        // Leave the new name in place; the outer cleanup still reports failure.
      }
    }
    if (input.backupId) {
      try {
        await this.renameCollection(input.backupId, this.collectionName)
        this.primaryId = input.backupId
        this.rememberRename(input.backupId, this.collectionName)
      } catch {
        // Keep the primary id pointing at the old collection either way.
        this.primaryId = input.backupId
      }
      return
    }
    if (input.hadRecords) return
    try {
      const recreated = await this.ensureCollection(this.collectionName)
      this.primaryId = recreated.id
    } catch {
      this.primaryId = null
    }
  }

  /** The same compensation for the graph collection after a failed rename. */
  private async restoreCollectionName(input: {
    formalName: string
    backupId: string | null
    stagingId: string
    stagingName: string
  }): Promise<void> {
    if (input.backupId) {
      try {
        await this.renameCollection(input.backupId, input.formalName)
        if (input.formalName === this.graphCollectionName) this.graphId = input.backupId
        this.rememberRename(input.backupId, input.formalName)
      } catch {
        if (input.formalName === this.graphCollectionName) this.graphId = input.backupId
      }
      return
    }
    try {
      await this.renameCollection(input.stagingId, input.stagingName)
      this.rememberRename(input.stagingId, input.stagingName)
    } catch {
      // Nothing more can be done without a server that accepts renames.
    }
    try {
      const recreated = await this.ensureCollection(input.formalName)
      if (input.formalName === this.graphCollectionName) this.graphId = recreated.id
    } catch {
      if (input.formalName === this.graphCollectionName) this.graphId = null
    }
  }

  private async removeStagingCollections(names: string[]): Promise<void> {
    for (const name of [...names].reverse()) {
      try {
        await this.requestVoid(`${this.apiBase()}/collections/${encodeURIComponent(name)}`, {
          method: 'DELETE',
        })
      } catch {
        // Best effort: a leftover is reported by the status check and can be
        // removed later with `cleanupReembedBackups`.
        continue
      }
      for (const [id, state] of this.collectionState) {
        if (state.name === name) this.forgetCollection(id)
      }
    }
  }

  /**
   * Copies every record into new collections with the configured embedder,
   * reconciles the writes that arrived meanwhile, and swaps the collections
   * while new writes wait at a short barrier. The server stays live: reads
   * keep answering from the old or the new collection throughout. On any
   * failure before the swap the staging collections are removed and the
   * originals are left untouched.
   */
  async reembedOnline(options: ReembedRunOptions): Promise<ReembedProgress> {
    if (this.reembedActive) return this.snapshotProgress()
    const runId = randomUUID()
    this.reembedActive = true
    this.dirtyMemoryIds.clear()
    this.deletedMemoryIds.clear()
    this.dirtyGraphIds.clear()
    this.deletedGraphIds.clear()
    this.progress = {
      ...idleReembedProgress(),
      state: 'running',
      runId,
      phase: 'probing',
      startedAt: new Date().toISOString(),
    }
    this.reembedProgressHook = options.onProgress
    this.emitProgress()
    const run = this.runReembed(runId, options)
    try {
      return await run
    } finally {
      this.reembedActive = false
      this.reembedProgressHook = undefined
      this.dirtyMemoryIds.clear()
      this.deletedMemoryIds.clear()
      this.dirtyGraphIds.clear()
      this.deletedGraphIds.clear()
    }
  }

  private async runReembed(runId: string, options: ReembedRunOptions): Promise<ReembedProgress> {
    const signal = options.signal
    const stagingNames: string[] = []
    const migratedMemoryIds = new Set<string>()
    const migratedGraphIds = new Set<string>()
    let memoriesStaging: EnsuredCollection | null = null
    let graphStaging: EnsuredCollection | null = null
    let swapped = false
    try {
      throwIfAborted(signal)
      // A new embedder discovers its vector size with one probe text; a probe
      // that answers no vector cannot build a collection and fails cleanly.
      let targetDimension = options.embedder.dimension
      if (targetDimension === null) {
        const [probe] = await this.embedForReembed(options, ['coworker embedder probe'], signal)
        if (!probe || probe.length === 0) {
          throw new Error('The embedder returned no vector for the probe text')
        }
        targetDimension = probe.length
      }
      if (!(targetDimension > 0)) {
        throw new Error('The embedder reported no usable vector dimension')
      }

      const stagingMetadata = {
        'hnsw:space': 'cosine',
        ...embedderCollectionMetadata(options.embedder, targetDimension),
      }
      const memoriesStagingName = `${this.collectionName}__reembed_${runId}`
      const graphStagingName = `${this.graphCollectionName}__reembed_${runId}`
      stagingNames.push(memoriesStagingName, graphStagingName)
      memoriesStaging = await this.ensureCollection(memoriesStagingName, signal, stagingMetadata)
      graphStaging = await this.ensureCollection(graphStagingName, signal, stagingMetadata)

      this.setPhase('reembedding_memories')
      const memories = await this.collectMemoryRecords(signal)
      this.updateProgress({
        memoriesTotal: memories.length,
        totalRecords: memories.length,
        processedRecords: 0,
        memoriesProcessed: 0,
      })
      let memoriesProcessed = 0
      for (const batch of chunked(memories, REEMBED_BATCH)) {
        throwIfAborted(signal)
        const live = batch.filter((entry) => !this.deletedMemoryIds.has(entry.record.id))
        if (live.length > 0) {
          const vectors = await this.embedForReembed(
            options,
            live.map((entry) => entry.record.content),
            signal,
          )
          this.assertTargetDimension(vectors, targetDimension)
          await this.upsertRaw(
            memoriesStaging.id,
            live.map((entry) => ({
              record: this.asRawRecord({
                id: entry.record.id,
                document: entry.record.content,
                metadata: entry.metadata,
              }),
              text: entry.record.content,
            })),
            vectors,
            signal,
          )
          for (const entry of live) migratedMemoryIds.add(entry.record.id)
        }
        memoriesProcessed += batch.length
        this.updateProgress({
          memoriesProcessed,
          processedRecords: memoriesProcessed,
        })
      }

      this.setPhase('reembedding_graph')
      const graphRecords = await this.collectGraphRecords(signal)
      this.updateProgress({
        graphTotal: graphRecords.length,
        totalRecords: memories.length + graphRecords.length,
        processedRecords: memoriesProcessed,
      })
      let graphProcessed = 0
      for (const batch of chunked(graphRecords, REEMBED_BATCH)) {
        throwIfAborted(signal)
        const live = batch.filter((entry) => !this.deletedGraphIds.has(entry.id))
        if (live.length > 0) {
          const vectors = await this.embedForReembed(
            options,
            live.map((entry) => entry.document),
            signal,
          )
          this.assertTargetDimension(vectors, targetDimension)
          await this.upsertRaw(
            graphStaging.id,
            live.map((entry) => ({
              record: this.asRawRecord(entry),
              text: entry.document,
            })),
            vectors,
            signal,
          )
          for (const entry of live) migratedGraphIds.add(entry.id)
        }
        graphProcessed += batch.length
        this.updateProgress({
          graphProcessed,
          processedRecords: memoriesProcessed + graphProcessed,
        })
      }

      this.setPhase('reconciling_delta')
      for (let pass = 0; pass < REEMBED_DELTA_PASSES; pass += 1) {
        const pending = await this.reconcileReembedDelta({
          memoriesStagingId: memoriesStaging.id,
          graphStagingId: graphStaging.id,
          targetDimension,
          options,
          migratedMemoryIds,
          migratedGraphIds,
        })
        if (!pending) break
        throwIfAborted(signal)
      }

      await this.withWriteBarrier(async () => {
        // Writes are at the gate, so one final pass drains everything left.
        await this.reconcileReembedDelta({
          memoriesStagingId: memoriesStaging!.id,
          graphStagingId: graphStaging!.id,
          targetDimension,
          options,
          migratedMemoryIds,
          migratedGraphIds,
        })
        this.setPhase('swapping')
        const backups = await this.swapReembeddedCollections({
          runId,
          targetDimension,
          embedder: options.embedder,
          memoriesStaging: memoriesStaging!,
          graphStaging: graphStaging!,
          migratedMemoryIds,
          migratedGraphIds,
          signal,
        })
        swapped = true
        // Released writes must land in the new collections, not the lexical
        // fallback, so the migration state ends before the gate opens.
        this.reembedActive = false
        this.warned.delete('embedding_dimension_mismatch')
        this.metadataBackfilled.add(this.requirePrimary())
        this.metadataBackfilled.add(this.requireGraph())
        this.updateProgress({
          state: 'completed',
          phase: 'completed',
          finishedAt: new Date().toISOString(),
          processedRecords: this.progress.memoriesTotal + this.progress.graphTotal,
          backupsCreated: backups,
          error: null,
        })
      })
      return this.snapshotProgress()
    } catch (err) {
      const cancelled = options.signal?.aborted === true || err === REEMBED_ABORTED
      this.updateProgress({
        state: cancelled ? 'cancelled' : 'failed',
        phase: cancelled ? 'cancelled' : 'failed',
        finishedAt: new Date().toISOString(),
        error: cancelled ? 'Re-embed cancelled' : errorText(err),
      })
      if (!swapped) await this.removeStagingCollections(stagingNames)
      return this.snapshotProgress()
    }
  }

  /** Deletes backup collections, and optionally failed-run staging leftovers. */
  private removableCollections(includeStagingLeftovers: boolean): RegExp {
    const base = `(${escapeRegExp(this.collectionName)}|${escapeRegExp(this.graphCollectionName)})`
    const kinds = includeStagingLeftovers ? 'backup|reembed' : 'backup'
    return new RegExp(`^${base}__(?:${kinds})_`)
  }

  async cleanupReembedBackups(
    options: { names?: string[]; includeStagingLeftovers?: boolean; signal?: AbortSignal } = {},
  ): Promise<ReembedBackupCleanupResult> {
    const includeStaging = options.includeStagingLeftovers === true
    const pattern = this.removableCollections(includeStaging)
    let names = options.names ? [...options.names] : null
    if (!names) {
      const listed = await this.listCollections(options.signal)
      names = listed
        .map((col) => col.name)
        .filter((name): name is string => typeof name === 'string' && name.length > 0)
        .filter((name) => pattern.test(name))
    }
    const deleted: string[] = []
    const failed: Array<{ name: string; error: string }> = []
    for (const name of names) {
      if (!pattern.test(name)) {
        failed.push({
          name,
          error: 'Refusing to delete a live or unrelated collection',
        })
        continue
      }
      try {
        await this.requestVoid(`${this.apiBase()}/collections/${encodeURIComponent(name)}`, {
          method: 'DELETE',
          signal: options.signal,
        })
      } catch (err) {
        failed.push({ name, error: errorText(err) })
        continue
      }
      deleted.push(name)
      for (const [id, state] of this.collectionState) {
        if (state.name === name) this.forgetCollection(id)
      }
    }
    if (deleted.length > 0) {
      this.updateProgress({
        backupsCreated: this.progress.backupsCreated.filter((name) => !deleted.includes(name)),
      })
    }
    return { deleted, failed }
  }

  async close(): Promise<void> {
    this.primaryId = null
    this.fallbackId = null
    this.graphId = null
    this.graphFallbackId = null
    this.collectionState.clear()
    this.spacesById.clear()
    this.entityAliases.clear()
    this.entityAliasesLoaded.clear()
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
    const status =
      m['status'] === 'active' || m['status'] === 'superseded' || m['status'] === 'archived'
        ? m['status']
        : undefined
    const supersededBy =
      typeof m['superseded_by'] === 'string' && m['superseded_by'] ? m['superseded_by'] : undefined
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
      ...(status !== undefined ? { status } : {}),
      ...(supersededBy !== undefined ? { superseded_by: supersededBy } : {}),
    }
  }
}
