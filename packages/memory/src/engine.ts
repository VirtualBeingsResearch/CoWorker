import { createHash, randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  AGENT_USER_ID,
  MemoryQuerySchema,
  type MemoryQuery,
  type MemoryRecord,
} from '@coworker/contracts'
import {
  idleMemoryMigrationProgress,
  type Embedder,
  type EmbedderDescriptor,
  type MemoryAccess,
  type MemoryBackupCleanupResult,
  type MemoryDeleteOptions,
  type MemoryFactExtractor,
  type MemoryIndexRepairReport,
  type MemoryListFilter,
  type MemoryLogger,
  type MemoryMigrationBackup,
  type MemoryMigrationMode,
  type MemoryMigrationProgress,
  type MemoryMigrationStagingSession,
  type MemoryMigrationStatusSnapshot,
  type MemoryStore,
  type MemoryUpdateOptions,
  type MemoryWriteOptions,
  type MemoryWriteResult,
} from './interfaces.js'
import {
  ScopedMemoryView,
  type ScopedMemoryEngine,
  type ScopedMemoryViewOptions,
} from './scoped.js'
import {
  normalizeRelations,
  type GraphEdge,
  type GraphQueryOptions,
  type GraphQueryResult,
  type MemoryRelationInput,
  type ResolvedMemoryRelation,
} from './graph.js'
import { describeEmbedder } from './embedders.js'
import {
  cleanupChromaDirectoryBackups,
  cleanupFileMemoryBackups,
  listChromaDirectoryBackups,
  listFileMemoryBackups,
} from './stores/file.js'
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
  /** Waits before another embed attempt during an online migration. Defaults to `[1000, 3000]`. */
  migrationRetryDelaysMs?: number[]
  /** Alias kept for callers written before migration retries had a name. */
  reembedRetryDelaysMs?: number[]
}

export interface MemoryEngineMigrateOptions {
  /**
   * Target store and embedder.
   * - For same-backend re-embed (`mem0 -> mem0`), `targetStore` may be omitted (reuses current store) and `targetEmbedder` defaults to current embedder.
   * - For cross-backend switch (`file <-> mem0`), pass the initialized `targetStore` and `targetEmbedder`.
   */
  targetBackend?: string
  targetStore?: MemoryStore
  targetEmbedder?: Embedder
  /** Optional hook invoked right after hot-swap completes (e.g., archive old file/chroma dirs, persist config). */
  onBeforeHotSwapCommit?: (ctx: {
    runId: string
    oldStore: MemoryStore
    newStore: MemoryStore
  }) => Promise<MemoryMigrationBackup[] | void>
  /** Overrides the engine's retry waits for one run. */
  retryDelaysMs?: number[]
  signal?: AbortSignal
  onProgress?: (progress: MemoryMigrationProgress) => void
}

/** Unwinds a migration whose caller aborted; it is reported as cancelled. */
const MIGRATION_ABORTED = new Error('Memory migration stopped')

function throwIfMigrationAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw MIGRATION_ABORTED
}

function pauseMigration(ms: number, signal?: AbortSignal): Promise<void> {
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

/** A compact UTC timestamp such as `20260102T030405000Z`. */
function compactTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[-:.]/g, '')
}

function randomHex6(): string {
  return randomBytes(3).toString('hex')
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) {
    out.push(items.slice(offset, offset + size))
  }
  return out
}

/** Strips the kind prefix of a backup id so both ids and names can be cleaned. */
function backupTokenBase(token: string): string {
  return token.replace(/^(?:file_directory|chroma_directory|chroma_collection):/, '')
}

const isFileBackupName = (token: string): boolean =>
  /^(long_term|entities)__(?:backup|migrate)_/.test(backupTokenBase(token))
const isChromaDirectoryBackupName = (token: string): boolean =>
  backupTokenBase(token).startsWith('chroma__backup_')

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
  private store: MemoryStore
  private embedder: Embedder
  private readonly extractor: MemoryFactExtractor | null
  private readonly defaultUserId: string
  private readonly defaultInfer: boolean
  private readonly logger: MemoryLogger | undefined
  private readonly migrationRetryDelaysMs: number[]
  private activeRetryDelaysMs: number[]
  /** Vector size discovered by a probe or a migration, for embedders that keep it private. */
  private embedderDimension: number | null

  /** Set while an online migration copies and reconciles records. */
  private migrationActive = false
  private migrationPromise: Promise<MemoryMigrationProgress> | null = null
  private progress: MemoryMigrationProgress = idleMemoryMigrationProgress()
  private progressHook: ((progress: MemoryMigrationProgress) => void) | undefined
  private readonly dirtyMemoryIds = new Set<string>()
  private readonly deletedMemoryIds = new Set<string>()
  private dirtyGraphTouched = false
  /** Set while the swap runs: new mutations wait, in-flight ones finish first. */
  private writeBarrier: Promise<void> | null = null
  private inflightMutations = 0
  private mutationIdleWaiters: Array<() => void> = []
  /** Directories that may hold backups of stores this engine used. */
  private readonly backupRoots = new Set<string>()

  constructor(options: MemoryEngineOptions) {
    this.store = options.store
    this.embedder = options.embedder
    this.embedderDimension = options.embedder.dimension
    this.extractor = options.extractor ?? null
    this.defaultUserId = options.defaultUserId ?? AGENT_USER_ID
    this.defaultInfer = options.defaultInfer ?? false
    this.logger = options.logger
    this.migrationRetryDelaysMs = options.migrationRetryDelaysMs ??
      options.reembedRetryDelaysMs ?? [1_000, 3_000]
    this.activeRetryDelaysMs = this.migrationRetryDelaysMs
    // The store stamps this identity into the collections it creates, so a
    // later process can tell which embedder produced their vectors.
    this.store.setEmbedderDescriptor?.(describeEmbedder(this.embedder))
    this.rememberBackupRoots(this.store)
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
      dimension: this.getEmbedderDescriptor().dimension,
      embed: (texts, embedSignal) => this.embedder.embedBatch(texts, embedSignal),
      signal,
    })
  }

  /** The identity of the embedder this engine writes and searches with. */
  getEmbedderDescriptor(): EmbedderDescriptor {
    const descriptor = describeEmbedder(this.embedder)
    return {
      ...descriptor,
      dimension: this.embedderDimension ?? descriptor.dimension,
    }
  }

  /**
   * Reports how the current backend relates to the configured embedder. With
   * `probe`, an embedder that has not discovered its vector size yet embeds one
   * probe text first. Backups recorded by earlier migrations, including
   * directory backups of a backend this engine left, are merged in.
   */
  async inspectMigrationStatus(
    options: { probe?: boolean; extraBackups?: MemoryMigrationBackup[]; signal?: AbortSignal } = {},
  ): Promise<MemoryMigrationStatusSnapshot> {
    const descriptor = this.getEmbedderDescriptor()
    let probeDimension: (() => Promise<number | null>) | undefined
    if (
      options.probe === true &&
      this.embedder.name !== 'noop' &&
      this.getEmbedderDescriptor().dimension === null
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

    let status: Omit<MemoryMigrationStatusSnapshot, 'job'>
    if (this.store.inspectMigrationStatus) {
      status = await this.store.inspectMigrationStatus({
        embedder: descriptor,
        ...(probeDimension ? { probeDimension } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } else {
      status = {
        storeName: this.store.name,
        currentEmbedder: descriptor,
        needsReembed: false,
        canReembed: false,
        collections: [],
        backups: [],
        stagingLeftovers: [],
      }
    }

    if (this.embedderDimension === null && status.currentEmbedder.dimension !== null) {
      this.embedderDimension = status.currentEmbedder.dimension
    }
    const known = await this.knownDirectoryBackups(options.signal)
    const backups = new Map<string, MemoryMigrationBackup>()
    for (const backup of [...status.backups, ...(options.extraBackups ?? []), ...known.backups]) {
      if (!backups.has(backup.id)) backups.set(backup.id, backup)
    }
    const stagingLeftovers = [...new Set([...status.stagingLeftovers, ...known.stagingLeftovers])]
    return {
      ...status,
      backups: [...backups.values()],
      stagingLeftovers,
      job: this.getMigrationProgress(),
    }
  }

  /**
   * Runs one online migration: copy everything into a staging area with the
   * target embedder, reconcile the writes that arrived meanwhile, then swap
   * the live store behind a short write barrier. On any failure or abort the
   * original store and embedder stay live and the staging artifacts are
   * removed.
   */
  async migrateOnline(options: MemoryEngineMigrateOptions = {}): Promise<MemoryMigrationProgress> {
    if (this.migrationPromise) {
      throw new Error('A memory migration is already running')
    }
    // Start after the in-flight promise is visible, so re-entrant calls from a
    // progress callback are rejected rather than starting a second run.
    const run = Promise.resolve().then(() => this.runMigration(options))
    this.migrationPromise = run
    try {
      return await run
    } finally {
      this.migrationPromise = null
    }
  }

  private async runMigration(
    options: MemoryEngineMigrateOptions,
  ): Promise<MemoryMigrationProgress> {
    const signal = options.signal
    const sameStore = !options.targetStore || options.targetStore === this.store
    const targetStore = options.targetStore ?? this.store
    const targetEmbedder = options.targetEmbedder ?? this.embedder
    const mode: MemoryMigrationMode = sameStore ? 'reembed' : 'backend_switch'
    const targetBackend = options.targetBackend ?? targetStore.name
    this.progressHook = options.onProgress
    this.activeRetryDelaysMs = options.retryDelaysMs ?? this.migrationRetryDelaysMs
    this.progress = {
      ...idleMemoryMigrationProgress(),
      state: 'running',
      mode,
      sourceBackend: this.store.name,
      targetBackend,
      targetEmbedder: describeEmbedder(targetEmbedder),
      phase: 'probing',
      startedAt: new Date().toISOString(),
    }
    this.emitProgress()

    let staging: MemoryMigrationStagingSession | undefined
    try {
      throwIfMigrationAborted(signal)
      if (
        !this.store.exportMemories ||
        !this.store.exportGraphEdges ||
        !targetStore.beginMigrationStaging
      ) {
        throw new Error('This memory store does not support online migration')
      }

      // Probe the target embedder before touching anything, so a broken
      // endpoint fails without creating staging collections or directories.
      let targetDimension: number | null = targetEmbedder.dimension
      let targetDescriptor = describeEmbedder(targetEmbedder)
      if (targetStore.usesVectors && targetEmbedder.name !== 'noop') {
        const [probe] = await this.embedMigrationTexts(
          targetEmbedder,
          ['coworker embedder probe'],
          signal,
        )
        if (!probe || probe.length === 0) {
          throw new Error('The target embedder returned no vector for the probe text')
        }
        targetDimension = probe.length
        targetDescriptor = { ...targetDescriptor, dimension: targetDimension }
      }
      const runId = `${compactTimestamp()}_${randomHex6()}`
      this.updateProgress({ runId, targetEmbedder: targetDescriptor })

      const counts = (await this.store.countAllRecords?.(signal)) ?? {
        memories: 0,
        graphEdges: 0,
        stagedMemories: 0,
        stagedGraphEdges: 0,
      }
      const memoriesTotal = counts.memories + counts.stagedMemories
      const graphTotal = counts.graphEdges + counts.stagedGraphEdges
      this.updateProgress({
        memoriesTotal,
        graphTotal,
        totalRecords: memoriesTotal + graphTotal,
        processedRecords: 0,
        memoriesProcessed: 0,
        graphProcessed: 0,
      })

      this.rememberBackupRoots(targetStore)
      this.migrationActive = true
      this.dirtyMemoryIds.clear()
      this.deletedMemoryIds.clear()
      this.dirtyGraphTouched = false
      if (sameStore) this.store.setMigrationStagingActive?.(true)
      staging = await targetStore.beginMigrationStaging({
        runId,
        embedder: targetDescriptor,
        ...(signal ? { signal } : {}),
      })

      const migratedMemoryIds = new Set<string>()
      const migratedGraphIds = new Set<string>()

      // ---- memories ---------------------------------------------------------
      this.setPhase('migrating_memories')
      const seenMemoryIds = new Set<string>()
      for await (const batch of this.store.exportMemories({
        ...(signal ? { signal } : {}),
      })) {
        throwIfMigrationAborted(signal)
        const live: MemoryRecord[] = []
        const seenHere = new Set<string>()
        for (const record of batch) {
          if (this.deletedMemoryIds.has(record.id)) continue
          if (seenMemoryIds.has(record.id) || seenHere.has(record.id)) continue
          seenMemoryIds.add(record.id)
          seenHere.add(record.id)
          live.push(record)
        }
        if (live.length > 0) {
          const items = await this.migrationMemoryItems(
            targetStore,
            targetEmbedder,
            targetDimension,
            live,
            signal,
          )
          await staging.writeMemories(items, signal)
          for (const item of items) migratedMemoryIds.add(item.record.id)
        }
        this.updateProgress({
          memoriesProcessed: this.progress.memoriesProcessed + live.length,
          processedRecords: this.progress.processedRecords + live.length,
        })
      }

      // ---- graph ------------------------------------------------------------
      this.setPhase('migrating_graph')
      const seenGraphIds = new Set<string>()
      for await (const batch of this.store.exportGraphEdges({
        ...(signal ? { signal } : {}),
      })) {
        throwIfMigrationAborted(signal)
        const live = batch.filter((edge) => {
          if (seenGraphIds.has(edge.id)) return false
          seenGraphIds.add(edge.id)
          return true
        })
        if (live.length > 0) {
          const items = await this.migrationGraphItems(
            targetStore,
            targetEmbedder,
            targetDimension,
            live,
            signal,
          )
          await staging.writeGraphEdges(items, signal)
          for (const item of items) migratedGraphIds.add(item.edge.id)
        }
        this.updateProgress({
          graphProcessed: this.progress.graphProcessed + live.length,
          processedRecords: this.progress.processedRecords + live.length,
        })
      }

      // ---- delta reconciliation --------------------------------------------
      this.setPhase('reconciling_delta')
      const reconcileDelta = async (): Promise<void> => {
        const dirty = [...this.dirtyMemoryIds]
        const deleted = [...this.deletedMemoryIds]
        this.dirtyMemoryIds.clear()
        this.deletedMemoryIds.clear()
        let reconciled = deleted.length

        const records: MemoryRecord[] = []
        for (const id of dirty) {
          const record = await this.store.get(id)
          if (record) records.push(record)
          else deleted.push(id)
        }
        for (const chunk of chunked(records, 32)) {
          throwIfMigrationAborted(signal)
          const items = await this.migrationMemoryItems(
            targetStore,
            targetEmbedder,
            targetDimension,
            chunk,
            signal,
          )
          await staging!.writeMemories(items, signal)
          for (const item of items) migratedMemoryIds.add(item.record.id)
          reconciled += items.length
        }

        const allDeleted = [...new Set(deleted)]
        if (allDeleted.length > 0) {
          await staging!.deleteMemories(allDeleted, signal)
          // The lexical siblings may still hold a newer copy; the store's
          // commit removes every id in this set from them.
          for (const id of allDeleted) migratedMemoryIds.add(id)
        }

        if (this.dirtyGraphTouched) {
          this.dirtyGraphTouched = false
          const edges = []
          for await (const batch of this.store.exportGraphEdges!({
            ...(signal ? { signal } : {}),
          })) {
            throwIfMigrationAborted(signal)
            edges.push(...batch)
          }
          for (const chunk of chunked(edges, 32)) {
            throwIfMigrationAborted(signal)
            const items = await this.migrationGraphItems(
              targetStore,
              targetEmbedder,
              targetDimension,
              chunk,
              signal,
            )
            await staging!.writeGraphEdges(items, signal)
            for (const item of items) migratedGraphIds.add(item.edge.id)
            reconciled += items.length
          }
        }

        if (reconciled > 0) {
          this.updateProgress({
            deltaReconciled: this.progress.deltaReconciled + reconciled,
          })
        }
      }
      await reconcileDelta()

      // ---- swap -------------------------------------------------------------
      this.setPhase('swapping')
      let backupsCreated: MemoryMigrationBackup[] = []
      const oldStore = this.store
      const oldEmbedder = this.embedder
      await this.withWriteBarrier(async () => {
        // Mutations are at the gate; one final pass drains everything left.
        await reconcileDelta()
        const committed = await staging!.commit({
          migratedMemoryIds: [...migratedMemoryIds],
          migratedGraphIds: [...migratedGraphIds],
          ...(signal ? { signal } : {}),
        })
        backupsCreated = [...committed.backupsCreated]

        if (!sameStore) {
          this.rememberBackupRoots(this.store)
          const archive = (
            this.store as MemoryStore & {
              archiveCurrentToBackup?: (runId: string) => Promise<MemoryMigrationBackup[]>
            }
          ).archiveCurrentToBackup
          if (typeof archive === 'function') {
            const archived = await archive.call(this.store, runId)
            backupsCreated.push(...archived)
          }
          if (options.onBeforeHotSwapCommit) {
            const extra = await options.onBeforeHotSwapCommit({
              runId,
              oldStore: this.store,
              newStore: targetStore,
            })
            if (Array.isArray(extra)) backupsCreated.push(...extra)
          }
        }

        this.store = targetStore
        this.embedder = targetEmbedder
        this.embedderDimension = targetDimension ?? targetEmbedder.dimension
        this.store.setEmbedderDescriptor?.(targetDescriptor)
        if (sameStore) this.store.setMigrationStagingActive?.(false)
        this.migrationActive = false
      })

      if (!sameStore) {
        try {
          await oldStore.close()
        } catch {
          // The old store is no longer live; a close failure is diagnostic only.
        }
      }
      if (oldEmbedder !== targetEmbedder) {
        try {
          await oldEmbedder.close?.()
        } catch {
          // Same for an embedder the engine no longer uses.
        }
      }
      this.rememberBackupRoots(this.store)
      this.updateProgress({
        state: 'completed',
        phase: 'completed',
        finishedAt: new Date().toISOString(),
        totalRecords: Math.max(
          this.progress.totalRecords,
          this.progress.memoriesProcessed + this.progress.graphProcessed,
        ),
        processedRecords: this.progress.memoriesProcessed + this.progress.graphProcessed,
        backupsCreated,
        hotSwapped: true,
        error: null,
      })
      return this.getMigrationProgress()
    } catch (err) {
      const cancelled = signal?.aborted === true || err === MIGRATION_ABORTED
      this.migrationActive = false
      try {
        this.store.setMigrationStagingActive?.(false)
      } catch {
        // Resetting a flag must never mask the migration failure.
      }
      if (staging) {
        try {
          await staging.abort()
        } catch {
          // Best effort; leftovers are reported by the status check.
        }
      }
      if (!sameStore) {
        try {
          await targetStore.close()
        } catch {
          // The original store remains live either way.
        }
      }
      this.updateProgress({
        state: cancelled ? 'cancelled' : 'failed',
        phase: cancelled ? 'cancelled' : 'failed',
        finishedAt: new Date().toISOString(),
        hotSwapped: false,
        error: cancelled
          ? 'Memory migration cancelled'
          : err instanceof Error
            ? err.message
            : String(err),
      })
      return this.getMigrationProgress()
    } finally {
      this.progressHook = undefined
      this.activeRetryDelaysMs = this.migrationRetryDelaysMs
      this.migrationActive = false
      this.dirtyMemoryIds.clear()
      this.deletedMemoryIds.clear()
      this.dirtyGraphTouched = false
    }
  }

  /** The progress of the latest or running online migration. */
  getMigrationProgress(): MemoryMigrationProgress {
    return {
      ...this.progress,
      backupsCreated: [...this.progress.backupsCreated],
      targetEmbedder: this.progress.targetEmbedder ? { ...this.progress.targetEmbedder } : null,
    }
  }

  /**
   * Deletes backups the user confirmed, including directory backups of a
   * backend this engine used before a hot swap. Staging leftovers are only
   * removed when explicitly asked for.
   */
  async cleanupBackups(
    options: { names?: string[]; includeStagingLeftovers?: boolean; signal?: AbortSignal } = {},
  ): Promise<MemoryBackupCleanupResult> {
    const deleted: string[] = []
    const failed: Array<{ name: string; error: string }> = []
    const absorb = (result: MemoryBackupCleanupResult): void => {
      for (const name of result.deleted) {
        if (!deleted.includes(name)) deleted.push(name)
        const index = failed.findIndex((entry) => entry.name === name)
        if (index >= 0) failed.splice(index, 1)
      }
      for (const failure of result.failed) {
        if (deleted.includes(failure.name)) continue
        if (failed.some((entry) => entry.name === failure.name)) continue
        failed.push(failure)
      }
    }

    const requested = options.names
    if (this.store.cleanupBackups) {
      const storeNames = requested?.filter(
        (name) => !isFileBackupName(name) && !isChromaDirectoryBackupName(name),
      )
      if (!requested || (storeNames && storeNames.length > 0)) {
        absorb(
          await this.store.cleanupBackups({
            ...options,
            ...(requested ? { names: storeNames } : {}),
          }),
        )
      }
    }

    for (const root of this.backupRoots) {
      if (options.signal?.aborted) break
      const remaining = requested ? requested.filter((name) => !deleted.includes(name)) : undefined
      const fileNames = remaining ? remaining.filter(isFileBackupName) : undefined
      if (remaining === undefined || (fileNames && fileNames.length > 0)) {
        absorb(
          cleanupFileMemoryBackups(root, {
            ...(fileNames ? { names: fileNames } : {}),
            ...(options.includeStagingLeftovers === true ? { includeStagingLeftovers: true } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          }),
        )
      }
      const remainingForChroma = requested
        ? requested.filter((name) => !deleted.includes(name))
        : undefined
      const chromaNames = remainingForChroma
        ? remainingForChroma.filter(isChromaDirectoryBackupName)
        : undefined
      if (remainingForChroma === undefined || (chromaNames && chromaNames.length > 0)) {
        absorb(cleanupChromaDirectoryBackups(root, chromaNames))
      }
    }
    return { deleted, failed }
  }

  /** Backups stored beside directories of a store this engine used. */
  private async knownDirectoryBackups(signal?: AbortSignal): Promise<{
    backups: MemoryMigrationBackup[]
    stagingLeftovers: string[]
  }> {
    const backups = new Map<string, MemoryMigrationBackup>()
    const stagingLeftovers = new Set<string>()
    for (const root of this.backupRoots) {
      if (signal?.aborted) break
      const file = listFileMemoryBackups(root)
      for (const backup of file.backups) {
        if (!backups.has(backup.id)) backups.set(backup.id, backup)
      }
      for (const leftover of file.stagingLeftovers) stagingLeftovers.add(leftover)
      for (const backup of listChromaDirectoryBackups(root)) {
        if (!backups.has(backup.id)) backups.set(backup.id, backup)
      }
    }
    return { backups: [...backups.values()], stagingLeftovers: [...stagingLeftovers] }
  }

  /** Remembers the sibling directories a file-backed store may back up into. */
  private rememberBackupRoots(store: MemoryStore): void {
    if (store.name !== 'file') return
    const owners = [this.defaultUserId, SHARED_MEMORY_OWNER]
    const directories = [
      ...(store.readableStorageDirs?.(owners) ?? []),
      ...(store.readableEntityDirs?.(owners) ?? []),
    ]
    for (const directory of directories) {
      const resolved = path.resolve(directory)
      this.backupRoots.add(path.dirname(resolved))
      this.backupRoots.add(path.dirname(path.dirname(resolved)))
    }
  }

  private snapshotProgress(): MemoryMigrationProgress {
    return this.getMigrationProgress()
  }

  private emitProgress(): void {
    const hook = this.progressHook
    if (!hook) return
    try {
      hook(this.snapshotProgress())
    } catch {
      // A progress hook must never break a migration.
    }
  }

  private setPhase(phase: MemoryMigrationProgress['phase']): void {
    this.progress = { ...this.progress, phase }
    this.emitProgress()
  }

  private updateProgress(patch: Partial<MemoryMigrationProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.emitProgress()
  }

  private async waitWriteBarrier(): Promise<void> {
    while (this.writeBarrier) await this.writeBarrier
  }

  private leaveMutation(): void {
    this.inflightMutations -= 1
    if (this.inflightMutations > 0) return
    const waiters = this.mutationIdleWaiters
    this.mutationIdleWaiters = []
    for (const waiter of waiters) waiter()
  }

  private async drainMutations(): Promise<void> {
    if (this.inflightMutations === 0) return
    await new Promise<void>((resolve) => this.mutationIdleWaiters.push(resolve))
  }

  /**
   * Runs the hot swap between two states of the store. New store mutations
   * wait at the gate; those already running finish first and the caller
   * reconciles their delta before the swap. Reads are never blocked.
   */
  private async withWriteBarrier<T>(work: () => Promise<T>): Promise<T> {
    let release!: () => void
    this.writeBarrier = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await this.drainMutations()
      return await work()
    } finally {
      this.writeBarrier = null
      release()
    }
  }

  /** Runs one store mutation behind the current barrier. */
  private async guardMutation<T>(work: () => Promise<T>): Promise<T> {
    for (;;) {
      await this.waitWriteBarrier()
      this.inflightMutations += 1
      // The barrier may have been raised between the wait and the increment;
      // release the slot and wait again so the swap never overlaps a write.
      if (!this.writeBarrier) break
      this.leaveMutation()
    }
    try {
      return await work()
    } finally {
      this.leaveMutation()
    }
  }

  private markMemoryUpserted(id: string): void {
    if (!this.migrationActive) return
    this.dirtyMemoryIds.add(id)
    this.deletedMemoryIds.delete(id)
  }

  private markMemoryDeleted(id: string, hard: boolean): void {
    if (!this.migrationActive) return
    if (hard) {
      this.deletedMemoryIds.add(id)
      this.dirtyMemoryIds.delete(id)
      return
    }
    this.dirtyMemoryIds.add(id)
    this.deletedMemoryIds.delete(id)
  }

  private markGraphTouched(): void {
    if (this.migrationActive) this.dirtyGraphTouched = true
  }

  /** Embeds one migration batch with the configured retry delays. */
  private async embedMigrationTexts(
    embedder: Embedder,
    texts: string[],
    signal?: AbortSignal,
  ): Promise<Array<number[] | null>> {
    if (texts.length === 0) return []
    for (let attempt = 0; ; attempt += 1) {
      throwIfMigrationAborted(signal)
      try {
        const vectors = await embedder.embedBatch(texts, signal)
        if (!Array.isArray(vectors) || vectors.length !== texts.length) {
          throw new Error('The embedder did not return one vector per text')
        }
        return vectors
      } catch (err) {
        if (signal?.aborted) throw MIGRATION_ABORTED
        if (attempt >= this.activeRetryDelaysMs.length) throw err
        await pauseMigration(this.activeRetryDelaysMs[attempt]!, signal)
        if (signal?.aborted) throw MIGRATION_ABORTED
      }
    }
  }

  private async migrationMemoryItems(
    targetStore: MemoryStore,
    targetEmbedder: Embedder,
    targetDimension: number | null,
    records: MemoryRecord[],
    signal?: AbortSignal,
  ): Promise<Array<{ record: MemoryRecord; vector?: number[] | null }>> {
    if (!targetStore.usesVectors || targetEmbedder.name === 'noop') {
      return records.map((record) => ({ record, vector: null }))
    }
    const out: Array<{ record: MemoryRecord; vector?: number[] | null }> = []
    for (const chunk of chunked(records, 32)) {
      throwIfMigrationAborted(signal)
      const vectors = await this.embedMigrationTexts(
        targetEmbedder,
        chunk.map((record) => record.content),
        signal,
      )
      vectors.forEach((vector, index) => {
        if (!vector || vector.length === 0) {
          throw new Error(`The embedder returned no vector for text ${index + 1}`)
        }
        if (targetDimension !== null && vector.length !== targetDimension) {
          throw new Error(
            `The embedder returned a vector of dimension ${vector.length} while it reported ${targetDimension}`,
          )
        }
        out.push({ record: chunk[index]!, vector: normalizeVector(vector) })
      })
    }
    return out
  }

  private async migrationGraphItems(
    targetStore: MemoryStore,
    targetEmbedder: Embedder,
    targetDimension: number | null,
    edges: GraphEdge[],
    signal?: AbortSignal,
  ): Promise<Array<{ edge: GraphEdge; vector?: number[] | null }>> {
    if (!targetStore.usesVectors || targetEmbedder.name === 'noop') {
      return edges.map((edge) => ({ edge, vector: null }))
    }
    const out: Array<{ edge: GraphEdge; vector?: number[] | null }> = []
    for (const chunk of chunked(edges, 32)) {
      throwIfMigrationAborted(signal)
      const vectors = await this.embedMigrationTexts(
        targetEmbedder,
        chunk.map((edge) => `${edge.subject_name} ${edge.predicate} ${edge.object_name}`),
        signal,
      )
      vectors.forEach((vector, index) => {
        if (!vector || vector.length === 0) {
          throw new Error(`The embedder returned no vector for an entity relation`)
        }
        if (targetDimension !== null && vector.length !== targetDimension) {
          throw new Error(
            `The embedder returned a vector of dimension ${vector.length} while it reported ${targetDimension}`,
          )
        }
        out.push({ edge: chunk[index]!, vector: normalizeVector(vector) })
      })
    }
    return out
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
              await this.guardMutation(async () => {
                await this.store.upsert(record, vector)
                this.markMemoryUpserted(record.id)
              })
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
      await this.guardMutation(async () => {
        await this.store.upsert(record, vector)
        this.markMemoryUpserted(record.id)
      })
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
      const deleted = await this.guardMutation(async () => {
        const ok = await this.store.delete(raw, {
          status: 'superseded',
          supersededBy: replacement,
        })
        if (ok) this.markMemoryDeleted(raw, false)
        return ok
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
    return await this.guardMutation(async () => {
      const result = await this.store.applyRelations!(owner, parsed, {
        ...(options.sourceMemoryId ? { sourceMemoryId: options.sourceMemoryId } : {}),
        embed: (texts, embedSignal) => this.embedBatchNormalized(texts, embedSignal),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      this.markGraphTouched()
      return result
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
    const lexicalOnly = this.getEmbedderDescriptor().dimension === null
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
    await this.guardMutation(async () => {
      await this.store.upsert(updated, vector)
      this.markMemoryUpserted(updated.id)
    })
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
    await this.guardMutation(async () => {
      await this.store.upsert(updated, vector)
      this.markMemoryUpserted(updated.id)
    })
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
    const deleted = await this.guardMutation(async () => {
      const ok = await this.store.delete(id, options)
      if (ok) this.markMemoryDeleted(id, options.hard === true)
      return ok
    })
    if (deleted) {
      this.logger?.debug(
        options.hard === true ? `Memory deleted [${id}]` : `Memory archived [${id}]`,
      )
    }
    return deleted
  }

  async restore(id: string): Promise<MemoryRecord | null> {
    const restored = await this.guardMutation(async () => {
      const record = await this.store.restore(id)
      if (record) this.markMemoryUpserted(record.id)
      return record
    })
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
