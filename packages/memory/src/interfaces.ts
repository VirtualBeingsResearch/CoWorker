import type { MemoryQuery, MemoryRecord } from '@coworker/contracts'
import type { GraphQueryOptions, GraphQueryResult, MemoryRelationInput } from './graph.js'

/**
 * Where this package reports its diagnostic lines. It is the shape of a scoped
 * logger of the runtime, so `getLogger('memory')` can be handed over directly;
 * a store or engine without one reports nothing.
 *
 * `error` is the cause when it is an `Error` or text; any other value in that
 * position is the context.
 */
export interface MemoryLogger {
  debug(message: string, error?: unknown, context?: Record<string, unknown>): void
  info(message: string, error?: unknown, context?: Record<string, unknown>): void
  warn(message: string, error?: unknown, context?: Record<string, unknown>): void
  error(message: string, error?: unknown, context?: Record<string, unknown>): void
}

export interface Embedder {
  readonly name: string
  /** The model id behind the vectors, when the embedder has one. */
  readonly model?: string | null
  readonly dimension: number | null
  embed(text: string, signal?: AbortSignal): Promise<number[] | null>
  embedBatch(texts: string[], signal?: AbortSignal): Promise<Array<number[] | null>>
  /** Releases any background runtime the embedder owns. */
  close?(): Promise<void>
}

/**
 * The identity of the embedder a collection's vectors were built with. The
 * fingerprint is what a later process compares against, so a same-dimension
 * model switch is detected as well as a dimension change.
 */
export interface EmbedderDescriptor {
  kind: string
  model: string | null
  dimension: number | null
  fingerprint: string
}

/** How one collection's stored vectors relate to the embedder in use. */
export type EmbedderCompatibilityState =
  /** Stored vectors, metadata, and the configured embedder all agree. */
  | 'compatible'
  /** The collection's vector size differs from the embedder's. */
  | 'dimension_mismatch'
  /** Same vector size, but the stored fingerprint names another model. */
  | 'model_mismatch'
  /** Records predate embedder fingerprinting and need a manual verification. */
  | 'legacy_unverified'
  /** New records were staged in the lexical fallback and await a re-embed. */
  | 'pending_lexical'
  /** No usable embedder, so records cannot be re-embedded right now. */
  | 'embedder_unavailable'

export interface CollectionEmbedderStatus {
  name: string
  recordCount: number
  stagedLexicalCount: number
  dimension: number | null
  embedderKind: string | null
  embedderModel: string | null
  embedderFingerprint: string | null
  status: EmbedderCompatibilityState
}

/** A backup collection kept after a blue-green re-embed, until the user removes it. */
export interface BackupCollectionInfo {
  name: string
  sourceCollection: 'memories' | 'graph_edges'
  id: string
  recordCount: number
  dimension: number | null
  embedderModel: string | null
  createdAt: string | null
}

export type ReembedPhase =
  | 'idle'
  | 'probing'
  | 'reembedding_memories'
  | 'reembedding_graph'
  | 'reconciling_delta'
  | 'swapping'
  | 'completed'
  | 'failed'
  | 'cancelled'

/** The state one online re-embed run reports to the caller. */
export interface ReembedProgress {
  state: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled'
  runId: string | null
  phase: ReembedPhase
  startedAt: string | null
  finishedAt: string | null
  totalRecords: number
  processedRecords: number
  memoriesTotal: number
  memoriesProcessed: number
  graphTotal: number
  graphProcessed: number
  deltaReconciled: number
  backupsCreated: string[]
  error: string | null
}

export interface ReembedStatusSnapshot {
  supported: boolean
  currentEmbedder: EmbedderDescriptor
  needsMigration: boolean
  canStart: boolean
  collections: CollectionEmbedderStatus[]
  backups: BackupCollectionInfo[]
  stagingLeftovers: string[]
  job: ReembedProgress
}

export interface ReembedRunOptions {
  embedder: EmbedderDescriptor
  embed: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
  signal?: AbortSignal
  onProgress?: (progress: ReembedProgress) => void
}

export interface ReembedBackupCleanupResult {
  deleted: string[]
  failed: Array<{ name: string; error: string }>
}

/** The progress of a store that has never run an online re-embed. */
export function idleReembedProgress(): ReembedProgress {
  return {
    state: 'idle',
    runId: null,
    phase: 'idle',
    startedAt: null,
    finishedAt: null,
    totalRecords: 0,
    processedRecords: 0,
    memoriesTotal: 0,
    memoriesProcessed: 0,
    graphTotal: 0,
    graphProcessed: 0,
    deltaReconciled: 0,
    backupsCreated: [],
    error: null,
  }
}

/** Stores accept a raw query; defaults for `top_k` and `threshold` are applied by each store. */
export interface MemorySearchOptions extends Partial<MemoryQuery> {
  query: string
  queryVector?: number[] | null
}

/** Why records the vector index lost were not all written again. */
export type MemoryIndexRepairProblem =
  /** The check itself failed, so nothing was written. */
  | 'scan_failed'
  /** The server is older than the supported Chroma, so nothing was written. */
  | 'unsupported_server'
  /** No embedding produced vectors for the stored texts. */
  | 'embed_unavailable'
  /** The current embedding does not fit the collection. */
  | 'dimension_mismatch'
  /** Records were written again and the vector index still cannot resolve them. */
  | 'write_ignored'
  /** A request while writing records again failed. */
  | 'failed'

export interface MemoryIndexRepairReport {
  collection: string
  /** Records the metadata store holds that the vector index could not resolve. */
  orphans: number
  /** Orphans written again and resolved by the vector index afterwards. */
  repaired: number
  problem?: MemoryIndexRepairProblem
  /** Error text behind the problem, when there is one. */
  detail?: string
  /** Records whose scalar metadata was completed during the lossless backfill. */
  metadataUpdated?: number
  /** Records whose stored vector was normalized in place, without an embedder call. */
  vectorsNormalized?: number
}

export interface MemoryIndexRepairOptions {
  /** Dimension of the vectors `embed` returns; null while the embedder is not ready or absent. */
  dimension: number | null
  /** Embeds stored texts; a null entry is a text that could not be embedded. */
  embed: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
  signal?: AbortSignal
}

/**
 * Narrows `list` without a lexical query. `tags` matches any of the given tags;
 * `category` requires an exact category. Records are ordered by update time,
 * newest first.
 */
export interface MemoryListFilter {
  tags?: string[]
  category?: string
  /** Lists archived and superseded records too. Defaults to active records only. */
  includeArchived?: boolean
  /** Snake-case spelling accepted by query-shaped callers. */
  include_archived?: boolean
}

/** How a `delete` treats the record. The default is a soft archive. */
export interface MemoryDeleteOptions {
  /** Physically removes the record instead of archiving it. */
  hard?: boolean
  /** Soft-archive status to set; `archived` when absent. */
  status?: 'archived' | 'superseded'
  /** Id of the memory that replaced this one, stored with a superseded status. */
  supersededBy?: string
}

export interface MemoryStore {
  readonly name: string
  /** False when the store ranks lexically and never consumes vectors. */
  readonly usesVectors: boolean
  /**
   * False when the backend has no search engine of its own. Callers then list
   * or inspect the records instead of asking for a ranked match.
   */
  readonly supportsSearch: boolean
  init(): Promise<void>
  upsert(record: MemoryRecord, vector?: number[] | null): Promise<void>
  findByHash(userId: string, hash: string): Promise<MemoryRecord | null>
  search(options: MemorySearchOptions): Promise<MemoryRecord[]>
  get(id: string): Promise<MemoryRecord | null>
  list(userId: string, limit?: number, filter?: MemoryListFilter): Promise<MemoryRecord[]>
  /**
   * Directories this store keeps the given namespaces in, for a model that
   * inspects a non-searchable backend itself. Absent for stores without files.
   */
  readableStorageDirs?(owners: string[]): string[]
  /**
   * Directories holding the Obsidian entity cards of the given namespaces.
   * Absent for stores that keep no entity files.
   */
  readableEntityDirs?(owners: string[]): string[]
  /**
   * Records temporal entity relations against an owner's entity cards. The
   * source memory id is embedded in a file backend and stored as metadata in
   * a vector backend.
   */
  applyRelations?(
    owner: string,
    relations: MemoryRelationInput[],
    options: {
      sourceMemoryId?: string
      now?: string
      embed?: (texts: string[], signal?: AbortSignal) => Promise<Array<number[] | null>>
      signal?: AbortSignal
    },
  ): Promise<{ added: number; invalidated: number }>
  /** Walks active (or windowed) relations from entity and memory seeds. */
  queryGraph?(
    options: GraphQueryOptions & { owners: string[] },
    signal?: AbortSignal,
  ): Promise<GraphQueryResult>
  /** Soft-archives the record by default; `hard: true` removes it physically. */
  delete(id: string, options?: MemoryDeleteOptions): Promise<boolean>
  /** Returns an archived or superseded record to `active`, or null when absent. */
  restore(id: string): Promise<MemoryRecord | null>
  /**
   * Writes again the records the vector index lost, so filtered searches stop
   * failing on them. Absent when the store keeps no vector index.
   */
  repairIndex?(options: MemoryIndexRepairOptions): Promise<MemoryIndexRepairReport[]>
  /** Tells the store which embedder writes are built with, for metadata stamping. */
  setEmbedderDescriptor?(embedder: EmbedderDescriptor): void
  /**
   * Reports how each vector collection relates to `embedder`, and how many
   * records are staged in the lexical fallback. Absent for stores without
   * embedder-aware collections.
   */
  inspectEmbedderStatus?(options: {
    embedder: EmbedderDescriptor
    probeDimension?: () => Promise<number | null>
    signal?: AbortSignal
  }): Promise<ReembedStatusSnapshot>
  /** Re-embeds every record into new collections and swaps them in online. */
  reembedOnline?(options: ReembedRunOptions): Promise<ReembedProgress>
  /** The progress of the latest or running online re-embed. */
  getReembedProgress?(): ReembedProgress
  /**
   * Deletes backup collections the user confirmed removing, and optionally
   * staging collections left behind by a failed run.
   */
  cleanupReembedBackups?(options?: {
    names?: string[]
    includeStagingLeftovers?: boolean
    signal?: AbortSignal
  }): Promise<ReembedBackupCleanupResult>
  close(): Promise<void>
}

export interface ExtractedFact {
  content: string
  category?: string
  tags?: string[]
}

export interface ReconciledMemoryOp {
  action: 'ADD' | 'UPDATE' | 'DELETE' | 'NONE'
  id?: string
  content?: string
  category?: string
  tags?: string[]
}

export interface MemoryFactExtractor {
  extractFacts(
    input: string,
    signal?: AbortSignal,
  ): Promise<{ facts: ExtractedFact[]; usage?: Record<string, number> }>
  reconcileFacts?(
    facts: ExtractedFact[],
    existing: MemoryRecord[],
    signal?: AbortSignal,
  ): Promise<{ ops: ReconciledMemoryOp[]; usage?: Record<string, number> }>
}

export interface MemoryWriteOptions {
  userId?: string
  /** Writes into the shared namespace regardless of the target owner. */
  shared?: boolean
  category?: string
  tags?: string[]
  metadata?: Record<string, unknown>
  infer?: boolean
  /** Existing memories this write replaces; they are soft-marked as superseded. */
  supersedes?: string[]
  /** Temporal entity relations recorded alongside the memory. */
  relations?: Array<string | MemoryRelationInput>
  /** Overrides the engine's default fact extractor so callers (e.g. sprites) attribute LLM usage to themselves. */
  extractor?: MemoryFactExtractor | null
  signal?: AbortSignal
}

export interface MemoryWriteResult {
  status: 'stored' | 'duplicate' | 'empty'
  ids: string[]
  updatedIds?: string[]
  deletedIds?: string[]
  /** Ids of older memories marked `superseded` by this write. */
  supersededIds?: string[]
  usage?: Record<string, number>
}

export interface MemoryUpdateOptions {
  tags?: string[]
  category?: string
  /** Temporal entity relations recorded alongside the updated memory. */
  relations?: Array<string | MemoryRelationInput>
  signal?: AbortSignal
}

/**
 * The read/write surface an agent runtime needs from long-term memory.
 * `MemoryEngine` and a namespace-scoped view both implement it, so a runtime
 * can be handed a scoped view without changing how it recalls or stores.
 */
export interface MemoryAccess {
  readonly storeName: string
  readonly embedderName: string
  /** False when long-term memory must be inspected directly instead of searched. */
  readonly supportsSearch: boolean
  write(content: string, options?: MemoryWriteOptions): Promise<MemoryWriteResult>
  search(
    input: Partial<MemoryQuery> & { query: string },
    signal?: AbortSignal,
  ): Promise<MemoryRecord[]>
  get(id: string): Promise<MemoryRecord | null>
  update(id: string, content: string, options?: MemoryUpdateOptions): Promise<MemoryRecord | null>
  associateTags(id: string, tags: string[], signal?: AbortSignal): Promise<string[] | null>
  list(userId?: string, limit?: number, filter?: MemoryListFilter): Promise<MemoryRecord[]>
  /**
   * The directories long-term memories readable in this access scope live in.
   * Empty for stores that keep no files. Passing an owner narrows the answer to
   * that namespace when this scope may read it.
   */
  readableStorageDirs(requestedOwner?: string): string[]
  /**
   * Directories holding the entity cards readable in this access scope. A
   * scoped view only reports its own namespace and `shared`.
   */
  readableEntityDirs(requestedOwner?: string): string[]
  /** Walks the temporal entity-relation graph inside this access scope. */
  queryGraph(options: GraphQueryOptions, signal?: AbortSignal): Promise<GraphQueryResult>
  /**
   * Records temporal entity relations directly, without a memory write.
   * `shared: true` writes to the shared namespace; a scoped view otherwise
   * stays inside its own owner.
   */
  applyRelations(
    relations: Array<string | MemoryRelationInput>,
    options?: {
      userId?: string
      shared?: boolean
      sourceMemoryId?: string
      signal?: AbortSignal
    },
  ): Promise<{ added: number; invalidated: number }>
  /** Soft-archives the record by default; `hard: true` removes it physically. */
  delete(id: string, options?: MemoryDeleteOptions): Promise<boolean>
  /** Returns an archived or superseded record to `active`, or null when absent. */
  restore(id: string): Promise<MemoryRecord | null>
  /** Identity of the embedder that writes and searches this scope. */
  getEmbedderDescriptor?(): EmbedderDescriptor
  /** Reports embedder/collection compatibility, when the backing store knows. */
  inspectEmbedderStatus?(options?: {
    probe?: boolean
    signal?: AbortSignal
  }): Promise<ReembedStatusSnapshot>
  /** Re-embeds all records online; absent for stores without vector collections. */
  reembedOnline?(options?: {
    signal?: AbortSignal
    onProgress?: (progress: ReembedProgress) => void
  }): Promise<ReembedProgress>
  /** The progress of the latest or running online re-embed. */
  getReembedProgress?(): ReembedProgress
  /** Deletes user-confirmed backup collections of earlier re-embeds. */
  cleanupReembedBackups?(options?: {
    names?: string[]
    includeStagingLeftovers?: boolean
    signal?: AbortSignal
  }): Promise<ReembedBackupCleanupResult>
}
