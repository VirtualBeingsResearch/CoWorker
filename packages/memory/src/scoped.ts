import type { MemoryQuery, MemoryRecord } from '@coworker/contracts'
import type {
  MemoryAccess,
  MemoryBackupCleanupResult,
  MemoryDeleteOptions,
  MemoryFactExtractor,
  MemoryListFilter,
  MemoryMigrationBackup,
  MemoryMigrationProgress,
  MemoryMigrationStatusSnapshot,
  MemoryUpdateOptions,
  MemoryWriteOptions,
  MemoryWriteResult,
} from './interfaces.js'
import type { GraphQueryOptions, GraphQueryResult, MemoryRelationInput } from './graph.js'
import type { MemoryEngine } from './engine.js'
import { SHARED_MEMORY_OWNER } from './namespaces.js'
import { canonicalUserId, isSameMemoryUser } from './users.js'

export interface ScopedMemoryViewOptions {
  /** Namespace explicit writes land in, normally `sprite:<id>` or the main owner. */
  owner: string
  /**
   * Extra namespaces this view may read. Defaults to the shared namespace;
   * the owner itself is always readable.
   */
  readableOwners?: string[]
  /**
   * Tags describing the palaces a sprite claims. When a lookup reaches the
   * shared namespace these tags are added to the query, so shared knowledge
   * stays inside the claimed domains.
   */
  sharedTags?: string[]
  /**
   * Optional fact extractor used when writes through this view infer facts
   * (e.g. a sprite's own Brain so `memory_extract` usage stays attributed to
   * that sprite).
   */
  extractor?: MemoryFactExtractor | null
}

/** A write that can deliberately target the shared namespace instead of the owner. */
export interface ScopedMemoryWriteOptions extends MemoryWriteOptions {
  shared?: boolean
}
/**
 * A namespace-scoped view of one `MemoryEngine`. It is the same long-term
 * store, but automatic recall and explicit writes cannot leak into the main
 * line's owner or another sprite's owner.
 */
export interface ScopedMemoryEngine extends MemoryAccess {
  readonly owner: string
  readonly readableOwners: readonly string[]
  readonly sharedTags: readonly string[]
  write(content: string, options?: ScopedMemoryWriteOptions): Promise<MemoryWriteResult>
}

function uniqueNonEmpty(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const trimmed = String(value ?? '').trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function mergeTags(left?: string[], right?: readonly string[]): string[] | undefined {
  const merged = uniqueNonEmpty([...(left ?? []), ...(right ?? [])])
  return merged.length > 0 ? merged : undefined
}

/** Higher relevance first, then the more recently updated memory. */
function compareHits(left: MemoryRecord, right: MemoryRecord): number {
  const byScore = (right.score ?? 0) - (left.score ?? 0)
  if (byScore !== 0) return byScore
  return right.updated_at.localeCompare(left.updated_at)
}

export class ScopedMemoryView implements ScopedMemoryEngine {
  readonly owner: string
  readonly readableOwners: readonly string[]
  readonly sharedTags: readonly string[]
  private readonly extractor: MemoryFactExtractor | null | undefined

  constructor(
    private readonly engine: MemoryEngine,
    options: ScopedMemoryViewOptions,
  ) {
    const owner = String(options.owner ?? '').trim()
    if (!owner) throw new Error('Scoped memory view requires an owner')
    this.owner = owner
    const readable = uniqueNonEmpty([owner, ...(options.readableOwners ?? [SHARED_MEMORY_OWNER])])
    this.readableOwners = readable
    this.sharedTags = uniqueNonEmpty(options.sharedTags ?? [])
    this.extractor = options.extractor
  }

  get storeName(): string {
    return this.engine.storeName
  }

  get embedderName(): string {
    return this.engine.embedderName
  }

  get supportsSearch(): boolean {
    return this.engine.supportsSearch
  }

  private ownersForSearch(): string[] {
    return [...this.readableOwners]
  }

  private isReadable(recordOwner: string): boolean {
    return this.readableOwners.some((owner) => isSameMemoryUser(recordOwner, owner))
  }

  private isWritable(recordOwner: string): boolean {
    return (
      isSameMemoryUser(recordOwner, this.owner) ||
      isSameMemoryUser(recordOwner, SHARED_MEMORY_OWNER)
    )
  }

  async write(content: string, options: ScopedMemoryWriteOptions = {}): Promise<MemoryWriteResult> {
    const { shared, ...rest } = options
    const extractor = rest.extractor !== undefined ? rest.extractor : this.extractor
    return this.engine.write(content, {
      ...rest,
      ...(extractor !== undefined ? { extractor } : {}),
      userId: shared === true ? SHARED_MEMORY_OWNER : this.owner,
    })
  }

  async search(
    input: Partial<MemoryQuery> & { query: string },
    signal?: AbortSignal,
  ): Promise<MemoryRecord[]> {
    const owners = this.ownersForSearch()
    const topK =
      typeof input.top_k === 'number' && Number.isFinite(input.top_k) && input.top_k > 0
        ? Math.trunc(input.top_k)
        : 8
    // A single namespace keeps the engine's exact behavior, including its
    // lexical-backend threshold handling.
    if (owners.length === 1) {
      return this.engine.search({ ...input, user_id: owners[0]! }, signal)
    }

    const merged = new Map<string, MemoryRecord>()
    for (const owner of owners) {
      const tags =
        owner === SHARED_MEMORY_OWNER && this.sharedTags.length > 0
          ? mergeTags(input.tags, this.sharedTags)
          : input.tags
      const hits = await this.engine.search(
        {
          ...input,
          user_id: owner,
          ...(tags !== undefined ? { tags } : {}),
        },
        signal,
      )
      for (const hit of hits) {
        const existing = merged.get(hit.id)
        if (!existing || compareHits(hit, existing) < 0) {
          merged.set(hit.id, hit)
        }
      }
    }
    return [...merged.values()].sort(compareHits).slice(0, topK)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const record = await this.engine.get(id)
    return record && this.isReadable(record.user_id) ? record : null
  }

  async update(
    id: string,
    content: string,
    options: MemoryUpdateOptions = {},
  ): Promise<MemoryRecord | null> {
    const existing = await this.engine.get(id)
    if (!existing || !this.isWritable(existing.user_id)) return null
    return this.engine.update(id, content, options)
  }

  async associateTags(id: string, tags: string[], signal?: AbortSignal): Promise<string[] | null> {
    const existing = await this.engine.get(id)
    if (!existing || !this.isWritable(existing.user_id)) return null
    return this.engine.associateTags(id, tags, signal)
  }

  async list(userId?: string, limit = 100, filter?: MemoryListFilter): Promise<MemoryRecord[]> {
    if (userId !== undefined) {
      return this.isReadable(userId) ? this.listOwner(userId, limit, filter) : []
    }
    const merged = new Map<string, MemoryRecord>()
    for (const owner of this.ownersForSearch()) {
      for (const record of await this.listOwner(owner, limit, filter)) {
        merged.set(record.id, record)
      }
    }
    return [...merged.values()]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, limit)
  }

  /**
   * Lists one readable namespace. A shared listing keeps the claimed palace
   * tags, so a sprite never pulls shared knowledge outside its domains.
   */
  private async listOwner(
    owner: string,
    limit: number,
    filter?: MemoryListFilter,
  ): Promise<MemoryRecord[]> {
    if (owner === SHARED_MEMORY_OWNER && this.sharedTags.length > 0) {
      return this.engine.list(owner, limit, {
        ...(filter ?? {}),
        tags: mergeTags(filter?.tags, this.sharedTags),
      })
    }
    return this.engine.list(owner, limit, filter)
  }

  /**
   * Directories of the namespaces this view may read. A sprite view therefore
   * reports its own directory and `shared`, never the main line's or another
   * sprite's directory.
   */
  readableStorageDirs(requestedOwner?: string): string[] {
    const named = typeof requestedOwner === 'string' ? requestedOwner.trim() : ''
    if (named) {
      const owner = canonicalUserId(named)
      return this.isReadable(owner) ? this.engine.storageDirsForOwners([owner]) : []
    }
    return this.engine.storageDirsForOwners(this.readableOwners)
  }

  /**
   * Directories of the entity cards this view may read. A sprite view reports
   * its own `entities/sprite_<id>/` and `entities/shared/`, never the main
   * line's or another sprite's entity directory.
   */
  readableEntityDirs(requestedOwner?: string): string[] {
    const named = typeof requestedOwner === 'string' ? requestedOwner.trim() : ''
    if (named) {
      const owner = canonicalUserId(named)
      return this.isReadable(owner) ? this.engine.entityDirsForOwners([owner]) : []
    }
    return this.engine.entityDirsForOwners(this.readableOwners)
  }

  /**
   * Walks the relation graph only inside the namespaces this view may read.
   * Explicitly requested owners are filtered, so asking for `main` from a
   * sprite view returns nothing instead of falling back to its own owners.
   */
  async queryGraph(options: GraphQueryOptions, signal?: AbortSignal): Promise<GraphQueryResult> {
    const requested = uniqueNonEmpty(options.owners ?? []).map((owner) => canonicalUserId(owner))
    const owners =
      requested.length > 0
        ? requested.filter((owner) => this.isReadable(owner))
        : [...this.readableOwners]
    if (owners.length === 0) return { edges: [], memoryIds: [] }
    return this.engine.queryGraph({ ...options, owners }, signal)
  }

  /**
   * Records relations only in this view's owner, or in `shared` when the
   * caller asks for it explicitly. A requested `userId` can never redirect a
   * sprite write to `main` or another sprite.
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
    return this.engine.applyRelations(relations, {
      userId: this.owner,
      shared: options.shared === true,
      ...(options.sourceMemoryId ? { sourceMemoryId: options.sourceMemoryId } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  async delete(id: string, options: MemoryDeleteOptions = {}): Promise<boolean> {
    const existing = await this.engine.get(id)
    if (!existing || !this.isWritable(existing.user_id)) return false
    return this.engine.delete(id, options)
  }

  async restore(id: string): Promise<MemoryRecord | null> {
    const existing = await this.engine.get(id)
    if (!existing || !this.isWritable(existing.user_id)) return null
    return this.engine.restore(id)
  }

  /** Migration status is engine-wide: a scoped view sees the whole backend. */
  async inspectMigrationStatus(
    options: {
      probe?: boolean
      extraBackups?: MemoryMigrationBackup[]
      signal?: AbortSignal
    } = {},
  ): Promise<MemoryMigrationStatusSnapshot> {
    return this.engine.inspectMigrationStatus(options)
  }

  getMigrationProgress(): MemoryMigrationProgress {
    return this.engine.getMigrationProgress()
  }

  async cleanupBackups(
    options: {
      names?: string[]
      includeStagingLeftovers?: boolean
      signal?: AbortSignal
    } = {},
  ): Promise<MemoryBackupCleanupResult> {
    return this.engine.cleanupBackups(options)
  }
}
