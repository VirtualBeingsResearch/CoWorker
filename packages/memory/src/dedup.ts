import type { MemoryRecord } from '@coworker/contracts'
import type { MemoryAccess } from './interfaces.js'
import { tokenizeMemoryText } from './lexical.js'

export interface DuplicateClusterOptions {
  /** Owner namespace to screen; the access scope's default when absent. */
  owner?: string
  /** Only records updated at or after this ISO timestamp are incremental seeds. */
  since?: string
  /** Minimum similarity for two records to belong to the same cluster. */
  threshold?: number
  /** At most this many clusters are returned. */
  maxClusters?: number
  /** At most this many recently updated records seed the screen. */
  maxIncremental?: number
  signal?: AbortSignal
}

export interface DuplicateCluster {
  memories: MemoryRecord[]
  /** Best similarity observed inside the cluster. */
  score: number
  /** Tags the cluster's records share, when they share any. */
  sharedTags: string[]
}

const DEFAULT_THRESHOLD = 0.8
const DEFAULT_MAX_CLUSTERS = 5
const DEFAULT_MAX_INCREMENTAL = 50
/** Upper bound on records a file backend scans in one pass. */
const FILE_SCAN_LIMIT = 500
/** A cluster is meant to be a short, reviewable list. */
const MAX_CLUSTER_SIZE = 5
/** Token overlap that makes two records candidates even without a shared tag. */
const FILE_TOKEN_CANDIDATE = 0.55

function isActive(record: MemoryRecord): boolean {
  return (record.status ?? 'active') === 'active'
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))]
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const token of left) if (right.has(token)) shared += 1
  if (shared === 0) return 0
  return shared / (left.size + right.size - shared)
}

function sharedTagsOf(left: MemoryRecord, right: MemoryRecord): string[] {
  const rightTags = new Set(right.tags)
  return uniqueStrings(left.tags.filter((tag) => rightTags.has(tag)))
}

/** Groups candidate duplicates with a union-find, keeping each cluster small. */
class ClusterBuilder {
  private readonly records = new Map<string, MemoryRecord>()
  private readonly parent = new Map<string, string>()
  private readonly best = new Map<string, number>()

  add(record: MemoryRecord): void {
    if (this.records.has(record.id)) return
    this.records.set(record.id, record)
    this.parent.set(record.id, record.id)
  }

  private root(id: string): string {
    let current = id
    while (this.parent.get(current) !== current) {
      const next = this.parent.get(current)!
      this.parent.set(current, this.parent.get(next)!)
      current = next
    }
    return current
  }

  connect(left: MemoryRecord, right: MemoryRecord, score: number): void {
    this.add(left)
    this.add(right)
    const leftRoot = this.root(left.id)
    const rightRoot = this.root(right.id)
    if (leftRoot !== rightRoot) this.parent.set(rightRoot, leftRoot)
    this.best.set(left.id, Math.max(this.best.get(left.id) ?? 0, score))
    this.best.set(right.id, Math.max(this.best.get(right.id) ?? 0, score))
  }

  clusters(maxClusters: number): DuplicateCluster[] {
    const groups = new Map<string, MemoryRecord[]>()
    for (const record of this.records.values()) {
      const root = this.root(record.id)
      const group = groups.get(root)
      if (group) group.push(record)
      else groups.set(root, [record])
    }
    const out: DuplicateCluster[] = []
    for (const group of groups.values()) {
      if (group.length < 2) continue
      const records = [...group]
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, MAX_CLUSTER_SIZE)
      out.push({
        memories: records,
        score: Math.max(...records.map((record) => this.best.get(record.id) ?? 0)),
        sharedTags: sharedTagsInGroup(records),
      })
    }
    return out
      .sort(
        (left, right) => right.score - left.score || right.memories.length - left.memories.length,
      )
      .slice(0, maxClusters)
  }
}

function sharedTagsInGroup(records: MemoryRecord[]): string[] {
  if (records.length === 0) return []
  let shared = new Set(records[0]!.tags)
  for (const record of records.slice(1)) {
    const tags = new Set(record.tags)
    shared = new Set([...shared].filter((tag) => tags.has(tag)))
  }
  return uniqueStrings([...shared])
}

/**
 * A cheap, deterministic first pass for the background garden. It narrows
 * long-term memory to a handful of candidate duplicate or conflicting
 * clusters without calling a model, so a garden bubble can review only what is
 * worth reviewing. Searchable backends use their own similarity ranking;
 * a file backend falls back to CJK/Latin token Jaccard.
 */
export async function findDuplicateClusters(
  memory: MemoryAccess,
  options: DuplicateClusterOptions = {},
): Promise<DuplicateCluster[]> {
  const threshold =
    typeof options.threshold === 'number' && Number.isFinite(options.threshold)
      ? Math.max(0, Math.min(1, options.threshold))
      : DEFAULT_THRESHOLD
  const maxClusters =
    typeof options.maxClusters === 'number' && Number.isFinite(options.maxClusters)
      ? Math.max(1, Math.trunc(options.maxClusters))
      : DEFAULT_MAX_CLUSTERS
  const maxIncremental =
    typeof options.maxIncremental === 'number' && Number.isFinite(options.maxIncremental)
      ? Math.max(1, Math.trunc(options.maxIncremental))
      : DEFAULT_MAX_INCREMENTAL
  const signal = options.signal
  if (signal?.aborted) return []

  const since = typeof options.since === 'string' ? options.since : ''
  const incremental = (await memory.list(options.owner, maxIncremental, { includeArchived: false }))
    .filter((record) => isActive(record) && (!since || record.updated_at >= since))
    .slice(0, maxIncremental)
  if (incremental.length === 0) return []

  if (memory.supportsSearch) {
    return findWithSearch(memory, incremental, threshold, maxClusters, signal)
  }
  return findWithTokens(memory, options.owner, incremental, threshold, maxClusters, signal)
}

async function findWithSearch(
  memory: MemoryAccess,
  incremental: MemoryRecord[],
  threshold: number,
  maxClusters: number,
  signal?: AbortSignal,
): Promise<DuplicateCluster[]> {
  const builder = new ClusterBuilder()
  for (const record of incremental) {
    if (signal?.aborted) break
    builder.add(record)
    let hits: MemoryRecord[]
    try {
      hits = await memory.search(
        {
          query: record.content,
          user_id: record.user_id,
          top_k: 5,
          threshold,
          include_archived: false,
        },
        signal,
      )
    } catch {
      continue
    }
    for (const hit of hits) {
      if (hit.id === record.id || !isActive(hit)) continue
      const score = hit.score ?? 0
      if (score < threshold) continue
      builder.connect(record, hit, score)
    }
  }
  return builder.clusters(maxClusters)
}

async function findWithTokens(
  memory: MemoryAccess,
  owner: string | undefined,
  incremental: MemoryRecord[],
  threshold: number,
  maxClusters: number,
  signal?: AbortSignal,
): Promise<DuplicateCluster[]> {
  const candidates = (await memory.list(owner, FILE_SCAN_LIMIT, { includeArchived: false }))
    .filter(isActive)
    .slice(0, FILE_SCAN_LIMIT)
  const byId = new Map(candidates.map((record) => [record.id, record]))
  for (const record of incremental) if (!byId.has(record.id)) byId.set(record.id, record)
  const all = [...byId.values()]
  const tokens = new Map(all.map((record) => [record.id, tokenizeMemoryText(record.content)]))
  const tokenIndex = new Map<string, MemoryRecord[]>()
  const tagIndex = new Map<string, MemoryRecord[]>()
  for (const record of all) {
    for (const token of tokens.get(record.id)!) {
      const bucket = tokenIndex.get(token)
      if (bucket) bucket.push(record)
      else tokenIndex.set(token, [record])
    }
    for (const tag of record.tags) {
      const bucket = tagIndex.get(tag)
      if (bucket) bucket.push(record)
      else tagIndex.set(tag, [record])
    }
  }

  const builder = new ClusterBuilder()
  const minimum = Math.min(threshold, FILE_TOKEN_CANDIDATE)
  const seenPairs = new Set<string>()
  for (const record of incremental) {
    if (signal?.aborted) break
    builder.add(record)
    const recordTokens = tokens.get(record.id)!
    const neighbours = new Set<MemoryRecord>()
    for (const token of recordTokens) {
      for (const other of tokenIndex.get(token) ?? []) {
        if (other.id !== record.id) neighbours.add(other)
      }
    }
    for (const tag of record.tags) {
      for (const other of tagIndex.get(tag) ?? []) {
        if (other.id !== record.id) neighbours.add(other)
      }
    }
    for (const other of neighbours) {
      if (signal?.aborted) break
      const pair = record.id < other.id ? `${record.id}|${other.id}` : `${other.id}|${record.id}`
      if (seenPairs.has(pair)) continue
      const score = jaccard(recordTokens, tokens.get(other.id)!)
      const sharedTags = sharedTagsOf(record, other)
      // A shared tag is a candidate by itself; without one, token overlap
      // must be high already.
      if (sharedTags.length === 0 && score < FILE_TOKEN_CANDIDATE) continue
      if (sharedTags.length === 0 && score < minimum) continue
      seenPairs.add(pair)
      builder.connect(record, other, sharedTags.length > 0 ? Math.max(score, minimum) : score)
    }
  }
  return builder.clusters(maxClusters)
}
