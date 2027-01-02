import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import {
  PrefixEpochSnapshotSchema,
  type PrefixEpochSnapshot,
  type WireMessage,
} from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from '../brain.js'
import type { InteractionLogEntry, InteractionLogStore } from './interactionLog.js'
import { atomicWriteJsonSync, readJsonFileSync } from '../runtime/jsonPersistence.js'
import { getLogger } from '../logger.js'
import {
  MemoryBlockTree,
  type MemoryTreeNode,
  type MessageSummarizeFn,
  type SummarizeFn,
  type SummaryResult,
  type SummarizeOutcome,
  type TokenCountSource,
  cloneMemoryTreeNode,
  extractContentOutputTokens,
  normalizeMemoryTreeNode,
} from './memoryTree.js'
import { estimateContentTokens, estimateTextTokens } from './tokenUtils.js'

const log = getLogger('core.shortTerm')

export type { MemoryTreeNode, TokenCountSource }

export interface PinnedItem {
  pin_id: string
  label: string
  content: string
  file_path?: string | null
  created_at: string
  system_managed?: boolean
}

export type ContextResetReason = 'clear' | 'recovery' | 'compression'

export interface ContextBudgetSnapshotLike {
  window_tokens: number
  model_pin_tokens: number
  thinking_tokens: number
  model_authored_tokens: number
  ratio: number
  threshold: number
  over_budget: boolean
}

/** The state just before a real compression pass begins. */
export interface BeforeCompressInfo {
  /** Compression generation the pass starts from; incremented after a successful pass. */
  generation: number
  /** How many leading primary messages this pass will compress. */
  message_count: number
  trigger: 'automatic' | 'tool' | 'admin' | 'other'
}

/** Token usage of the summary calls made by one compression (`short_term.py:_CompressionUsage`). */
export interface CompressionUsage {
  summaryCalls: number
  summaryTrackedCalls: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  reasoningTrackedCalls: number
  cachedTokens: number
}

export function createCompressionUsage(): CompressionUsage {
  return {
    summaryCalls: 0,
    summaryTrackedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    reasoningTrackedCalls: 0,
    cachedTokens: 0,
  }
}

function tokenValue(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
}

/** Adds one summary call to a compression's usage. */
export function recordCompressionUsage(usage: CompressionUsage, result: SummaryResult): void {
  usage.summaryCalls += 1
  const callUsage = result.usage
  if (!callUsage) return
  if (
    callUsage['input_tokens'] !== undefined ||
    callUsage['output_tokens'] !== undefined ||
    callUsage['cached_tokens'] !== undefined
  ) {
    usage.summaryTrackedCalls += 1
  }
  const outputTokens = tokenValue(callUsage['output_tokens'])
  const reasoningTokens = tokenValue(callUsage['reasoning_tokens'])
  usage.inputTokens += tokenValue(callUsage['input_tokens'])
  usage.outputTokens += outputTokens
  // Reasoning tokens are part of output tokens; never let the two contradict.
  usage.reasoningTokens += Math.min(outputTokens, reasoningTokens)
  if (callUsage['reasoning_tokens'] !== undefined) {
    usage.reasoningTrackedCalls += 1
  }
  usage.cachedTokens += tokenValue(callUsage['cached_tokens'])
}

/** Log-field form of a compression's usage (`_CompressionUsage` → `log_memory_compression`). */
export function compressionUsageFields(usage: CompressionUsage): {
  summary_calls: number
  summary_tracked_calls: number
  summary_input_tokens: number
  summary_output_tokens: number
  summary_reasoning_tokens: number
  summary_reasoning_tracked_calls: number
  summary_content_output_tokens: number
  summary_cached_tokens: number
} {
  return {
    summary_calls: usage.summaryCalls,
    summary_tracked_calls: usage.summaryTrackedCalls,
    summary_input_tokens: usage.inputTokens,
    summary_output_tokens: usage.outputTokens,
    summary_reasoning_tokens: usage.reasoningTokens,
    summary_reasoning_tracked_calls: usage.reasoningTrackedCalls,
    summary_content_output_tokens: Math.max(0, usage.outputTokens - usage.reasoningTokens),
    summary_cached_tokens: usage.cachedTokens,
  }
}

export function estimateMessageTokens(msg: WireMessage): number {
  const contentTokens = estimateContentTokens(msg.content as string | unknown[])
  const toolTokens = msg.tool_calls ? estimateTextTokens(JSON.stringify(msg.tool_calls)) : 0
  return Math.max(1, contentTokens + toolTokens)
}

/** First index whose value is not less than `x` in an ascending numeric array. */
function lowerBound(values: readonly number[], x: number): number {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (values[mid]! < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** First index whose value is greater than `x` in an ascending numeric array. */
function upperBound(values: readonly number[], x: number): number {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (values[mid]! <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Removes a trailing `assistant[tool_calls]` chain whose tool results never
 * came back, mirroring Python `ShortTermMemory.cleanup_incomplete_tool_calls`.
 * The scan starts at the end and stops at the first user/system message, so a
 * complete history before the crash is preserved. Used for live short-term
 * memory and for the message slices of a persisted bubble snapshot.
 */
export function cleanupIncompleteToolCalls(messages: readonly WireMessage[]): {
  messages: WireMessage[]
  removed: number
} {
  if (messages.length === 0) return { messages: [], removed: 0 }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const expectedIds = new Set(
        msg.tool_calls.map((tc) => String(tc['id'] ?? '')).filter(Boolean),
      )
      const returnedIds = new Set(
        messages
          .slice(i + 1)
          .filter((m) => m.role === 'tool' && m.tool_call_id)
          .map((m) => m.tool_call_id as string),
      )
      let allReturned = true
      for (const id of expectedIds) {
        if (!returnedIds.has(id)) {
          allReturned = false
          break
        }
      }
      if (!allReturned) {
        return { messages: messages.slice(0, i), removed: messages.length - i }
      }
    } else if (msg.role === 'user' || msg.role === 'system') {
      break
    }
  }
  return { messages: [...messages], removed: 0 }
}

/**
 * Short-term conversation memory backed by Python-compatible atomic JSON snapshot
 * (`short_term_snapshot.json`) when a filePath is supplied, or pure in-memory when omitted.
 * Supports:
 * - Pinned context items (reinjected across compression)
 * - Multi-resolution Fibonacci memory tree summary spine (`tree`)
 * - Thread state round-trip compatibility (`threads`)
 * - Startup cleanup of trailing incomplete `tool_calls`
 * - Safe `clear()` preserving an in-flight `assistant[tool_calls]` tail
 * - Emergency backup dump on consecutive error recovery
 */
export class ShortTermMemory {
  private messages: WireMessage[] = []
  private pinned: PinnedItem[] = []
  private threads: Record<string, unknown> = {}
  readonly tree: MemoryBlockTree
  private activeProvider = ''
  private activeModel = ''
  private preferredProvider = ''
  private preferredModel = ''
  private prefixEpoch: PrefixEpochSnapshot | null = null
  private earliestTs: string | null = null
  private readonly filePath: string | null
  private _compressGeneration = 0
  private _compressing = false
  private beforeCompressHook: ((info: BeforeCompressInfo) => void | Promise<void>) | null = null
  private readonly contextResetHooks = new Set<(reason: ContextResetReason) => void>()
  private treeLock: Promise<unknown> = Promise.resolve()
  private readonly logStore: InteractionLogStore | null
  contextBudget: ContextBudgetSnapshotLike | null = null
  backfillProgress: { running: boolean; done: number; total: number } = {
    running: false,
    done: 0,
    total: 0,
  }
  readonly maxTokens: number
  readonly compressRatio: number
  readonly treeEnabled: boolean
  /** Share of `maxTokens` the memory-tree spine may occupy (`MEMORY__TREE_SPINE_CAP_FRACTION`). */
  readonly treeSpineCapFraction: number
  /**
   * A valid snapshot file was found and read at construction: this process
   * continues an earlier one (Python `is_restart = snapshot_valid`), whatever
   * the reason of the restart was.
   */
  readonly loadedFromSnapshot: boolean = false

  constructor(
    filePath?: string,
    options: {
      maxTokens?: number
      compressRatio?: number
      treeEnabled?: boolean
      treeSpineCapFraction?: number
      /** How many levels a merge may reach down for finer material (`MEMORY__TREE_MERGE_REACH_DEPTH`). */
      treeMergeReachDepth?: number
      /** Extra summary attempts while over budget (`MEMORY__SUMMARY_BUDGET_RETRIES`). */
      summaryBudgetRetries?: number
      /** Accepted overshoot of a node budget (`MEMORY__SUMMARY_BUDGET_TOLERANCE`). */
      summaryBudgetTolerance?: number
      /** Raw interaction logs, for repairing legacy tree nodes on load. */
      logStore?: InteractionLogStore
    } = {},
  ) {
    this.maxTokens = options.maxTokens ?? 128_000
    this.compressRatio =
      typeof options.compressRatio === 'number' &&
      options.compressRatio > 0 &&
      options.compressRatio < 1
        ? options.compressRatio
        : 0.3
    this.treeEnabled = options.treeEnabled ?? true
    const spineCapFraction =
      typeof options.treeSpineCapFraction === 'number' &&
      options.treeSpineCapFraction > 0 &&
      options.treeSpineCapFraction < 1
        ? options.treeSpineCapFraction
        : 0.3
    this.treeSpineCapFraction = spineCapFraction
    this.tree = new MemoryBlockTree({
      spineCapTokens: Math.max(1024, Math.floor(this.maxTokens * spineCapFraction)),
      ...(options.treeMergeReachDepth !== undefined
        ? { reachDepth: options.treeMergeReachDepth }
        : {}),
      ...(options.summaryBudgetRetries !== undefined
        ? { summaryBudgetRetries: options.summaryBudgetRetries }
        : {}),
      ...(options.summaryBudgetTolerance !== undefined
        ? { summaryBudgetTolerance: options.summaryBudgetTolerance }
        : {}),
    })
    this.logStore = options.logStore ?? null
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    if (this.filePath) {
      const data = readJsonFileSync<Record<string, unknown>>(this.filePath)
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        this.loadedFromSnapshot = true
        if (Array.isArray(data['primary'])) {
          for (const rawMsg of data['primary']) {
            if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) continue
            const msg = rawMsg as WireMessage
            if (!this.earliestTs && typeof msg.timestamp === 'string' && msg.timestamp) {
              this.earliestTs = msg.timestamp
            }
            this.messages.push({ ...msg })
          }
        }
        if (Array.isArray(data['pinned_items'])) {
          for (const rawPin of data['pinned_items']) {
            if (!rawPin || typeof rawPin !== 'object' || Array.isArray(rawPin)) continue
            const p = rawPin as Record<string, unknown>
            const pinId = String(p['pin_id'] ?? '').trim()
            if (!pinId) {
              log.warn('Failed to restore pinned item: pin_id is missing', {
                label: typeof p['label'] === 'string' ? p['label'] : '',
              })
              continue
            }
            this.pinned.push({
              pin_id: pinId,
              label: String(p['label'] ?? ''),
              content: String(p['content'] ?? ''),
              file_path: typeof p['file_path'] === 'string' ? p['file_path'] : null,
              created_at:
                typeof p['created_at'] === 'string' && p['created_at']
                  ? p['created_at']
                  : new Date().toISOString(),
              system_managed: Boolean(p['system_managed']),
            })
          }
        }
        if (
          data['threads'] &&
          typeof data['threads'] === 'object' &&
          !Array.isArray(data['threads'])
        ) {
          this.threads = { ...(data['threads'] as Record<string, unknown>) }
        }
        if (typeof data['active_provider'] === 'string')
          this.activeProvider = data['active_provider']
        if (typeof data['active_model'] === 'string') this.activeModel = data['active_model']
        if (typeof data['preferred_provider'] === 'string') {
          this.preferredProvider = data['preferred_provider']
        }
        if (typeof data['preferred_model'] === 'string')
          this.preferredModel = data['preferred_model']
        if (data['prefix_epoch'] !== undefined && data['prefix_epoch'] !== null) {
          const parsedEpoch = PrefixEpochSnapshotSchema.safeParse(data['prefix_epoch'])
          if (parsedEpoch.success) {
            this.prefixEpoch = parsedEpoch.data
          } else {
            log.warn('Ignoring invalid prefix_epoch in short-term snapshot')
          }
        }
        const rawTree = data['tree']
        if (rawTree && typeof rawTree === 'object' && !Array.isArray(rawTree)) {
          this.tree.load(rawTree as { nodes?: unknown[] })
        } else if (Array.isArray(data['tree_nodes'])) {
          this.tree.load({ nodes: data['tree_nodes'] })
        }
      }
    }
    this.healLegacyTreeNodes()
  }

  /**
   * Repairs tree nodes written by older (buggy) versions, matching Python
   * `_heal_legacy_tree_nodes`:
   *  - reversed spans (`t_start > t_end`) are swapped;
   *  - nodes marked `raw_available = false` are flipped back when the raw log
   *    still holds drill-down-able entries for their span, so the "cannot be
   *    re-summarized" flag stops spreading to their parents.
   * Idempotent; returns the number of repaired nodes.
   */
  healLegacyTreeNodes(logStore: InteractionLogStore | null = this.logStore): number {
    const nodes = this.tree.nodes
    if (nodes.length === 0) return 0
    let healed = 0
    for (const node of nodes) {
      if (node.t_start > node.t_end) {
        const swap = node.t_start
        node.t_start = node.t_end
        node.t_end = swap
        healed += 1
      }
    }
    const stale = nodes.filter((n) => !n.raw_available)
    if (stale.length > 0 && logStore) {
      const entries = logStore.readAll()
      if (entries.length > 0) {
        const stamped = entries
          .map((entry) => ({ entry, ms: Date.parse(entry.ts) }))
          .filter((item) => Number.isFinite(item.ms))
          .sort((a, b) => a.ms - b.ms)
        const stamps = stamped.map((item) => item.ms)
        for (const node of stale) {
          const startMs = Date.parse(node.t_start)
          const endMs = Date.parse(node.t_end)
          if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue
          const lo = lowerBound(stamps, startMs)
          const hi = upperBound(stamps, endMs)
          if (hi > lo && logStore.digestEntries(stamped.slice(lo, hi).map((item) => item.entry))) {
            node.raw_available = true
            healed += 1
          }
        }
      }
    }
    if (healed > 0) {
      this.persist()
      log.info(`Healed ${healed} legacy memory-tree node fixup(s) on load`)
    }
    return healed
  }

  serialize(): {
    primary: WireMessage[]
    pinned_items: PinnedItem[]
    threads: Record<string, unknown>
    active_provider: string
    active_model: string
    preferred_provider: string
    preferred_model: string
    prefix_epoch: PrefixEpochSnapshot | null
    tree: { nodes: MemoryTreeNode[] }
  } {
    return {
      primary: this.messages.map((m) => ({ ...m })),
      pinned_items: this.pinned.map((p) => ({ ...p })),
      threads: { ...this.threads },
      active_provider: this.activeProvider,
      active_model: this.activeModel,
      preferred_provider: this.preferredProvider,
      preferred_model: this.preferredModel,
      prefix_epoch: this.prefixEpoch ? structuredClone(this.prefixEpoch) : null,
      tree: this.tree.serialize(),
    }
  }

  getPrefixEpoch(): PrefixEpochSnapshot | null {
    return this.prefixEpoch ? structuredClone(this.prefixEpoch) : null
  }

  setPrefixEpoch(epoch: PrefixEpochSnapshot | null): void {
    this.prefixEpoch = epoch ? structuredClone(epoch) : null
    this.persist()
  }

  private persist(): void {
    if (!this.filePath) return
    atomicWriteJsonSync(this.filePath, this.serialize())
  }

  get compressGeneration(): number {
    return this._compressGeneration
  }

  onContextReset(listener: (reason: ContextResetReason) => void): () => void {
    this.contextResetHooks.add(listener)
    return () => this.contextResetHooks.delete(listener)
  }

  private notifyContextReset(reason: ContextResetReason): void {
    for (const listener of this.contextResetHooks) {
      try {
        listener(reason)
      } catch (err) {
        log.warn(`Context reset listener failed: ${String(err)}`)
      }
    }
  }

  /**
   * Installs (or clears) the last-moment hook run immediately before a real
   * compression pass starts. The attention follow-up scheduler uses it to settle
   * feedback questions while the original experience still exists. A failing
   * hook is logged and never blocks compression.
   */
  setOnBeforeCompress(hook: ((info: BeforeCompressInfo) => void | Promise<void>) | null): void {
    this.beforeCompressHook = hook
  }

  get onBeforeCompress(): ((info: BeforeCompressInfo) => void | Promise<void>) | null {
    return this.beforeCompressHook
  }

  set onBeforeCompress(hook: ((info: BeforeCompressInfo) => void | Promise<void>) | null) {
    this.beforeCompressHook = hook
  }

  get compressionInProgress(): boolean {
    return this._compressing
  }

  append(message: WireMessage): void {
    const ts = message.timestamp ?? new Date().toISOString()
    const record: WireMessage = { ...message, timestamp: ts }
    if (!this.earliestTs) this.earliestTs = ts
    this.messages.push(record)
    this.persist()
  }

  replaceLast(message: WireMessage): void {
    const ts = message.timestamp ?? new Date().toISOString()
    const record: WireMessage = { ...message, timestamp: ts }
    if (this.messages.length === 0) {
      this.append(record)
      return
    }
    this.messages[this.messages.length - 1] = record
    this.persist()
  }

  all(): readonly WireMessage[] {
    return this.messages
  }

  listPinned(): readonly PinnedItem[] {
    return this.pinned
  }

  listTreeNodes(): readonly MemoryTreeNode[] {
    return this.tree.nodes
  }

  setMessages(messages: WireMessage[]): void {
    this.messages = [...messages]
    this.prefixEpoch = null
    this.notifyContextReset('clear')
    this.persist()
  }

  setTreeNodes(nodes: MemoryTreeNode[]): void {
    this.tree.nodes = nodes.map((n) =>
      normalizeMemoryTreeNode(n as unknown as Record<string, unknown>),
    )
    this.persist()
  }

  saveModelState(state: {
    activeProvider: string
    activeModel: string
    preferredProvider?: string
    preferredModel?: string
  }): void {
    this.activeProvider = state.activeProvider.trim()
    this.activeModel = state.activeModel.trim()
    this.preferredProvider = (state.preferredProvider ?? '').trim()
    this.preferredModel = (state.preferredModel ?? '').trim()
    this.persist()
  }

  getModelState(): {
    activeProvider: string
    activeModel: string
    preferredProvider: string
    preferredModel: string
  } {
    return {
      activeProvider: this.activeProvider,
      activeModel: this.activeModel,
      preferredProvider: this.preferredProvider,
      preferredModel: this.preferredModel,
    }
  }

  setPinnedItems(items: PinnedItem[]): void {
    this.pinned = items.map((item) => ({ ...item }))
    this.persist()
  }

  pinnedAsMessages(): WireMessage[] {
    return this.pinned.map((item) => {
      let content = item.content
      if (item.file_path && existsSync(item.file_path)) {
        try {
          content = readFileSync(item.file_path, 'utf8')
        } catch (err) {
          // keep cached content
          log.warn(
            `Pin '${item.pin_id}': failed to re-read ${item.file_path}, using cached content:`,
            err,
          )
        }
      }
      return {
        role: 'user',
        content: `[${item.label}]\n${content}`,
        pin_id: item.pin_id,
        source: 'pinned_context',
      }
    })
  }

  compressionBudgetReached(observedInputTokens: number): boolean {
    if (this.maxTokens <= 0) return false
    const tokens = observedInputTokens > 0 ? observedInputTokens : this.estimateTokens()
    return tokens >= this.maxTokens
  }

  /** Token estimate of the primary messages only (the tree spine lives outside them). */
  private primaryTokens(): number {
    let total = 0
    for (const m of this.messages) total += estimateMessageTokens(m)
    return total
  }

  /**
   * Index such that `messages[:cutoff]` is what a compression would consume; 0
   * means nothing is compressible (`short_term.py:_compress_cutoff`).
   *
   * Proportional selection walks forward over the oldest messages while they
   * fit in `compressRatio` of the primary tokens, so freshly appended messages
   * always stay in the tail. Unlike Python, the oldest message is selected even
   * when it alone exceeds that share: leaving an over-budget context untouched
   * because one large message does not fit would only push it further over.
   * An explicit `keepTailCount` keeps that many trailing messages instead
   * (0 = everything, the "full" compression).
   */
  compressionCutoff(keepTailCount?: number): number {
    const total = this.messages.length
    let cutoff: number
    if (keepTailCount === undefined) {
      const last = this.messages.at(-1)
      const hasOpenToolTail =
        last?.role === 'assistant' && Boolean(last.tool_calls && last.tool_calls.length > 0)
      // An open `assistant[tool_calls]` tail must stay: its results are pending.
      const limit = hasOpenToolTail ? Math.max(0, total - 1) : total
      const budget = Math.trunc(this.primaryTokens() * this.compressRatio)
      let accumulated = 0
      cutoff = 0
      for (let i = 0; i < limit; i += 1) {
        const tokens = estimateMessageTokens(this.messages[i]!)
        if (accumulated + tokens > budget) break
        accumulated += tokens
        cutoff = i + 1
      }
      cutoff = Math.max(cutoff, Math.min(1, limit))
      // Extend over the whole trailing tool-result run: never split an
      // assistant[tool_calls] message from part of its results.
      while (cutoff < limit && this.messages[cutoff]?.role === 'tool') cutoff += 1
      return cutoff
    }
    const last = this.messages.at(-1)
    const hasOpenToolTail =
      last?.role === 'assistant' && Boolean(last.tool_calls && last.tool_calls.length > 0)
    const minKeep = Math.max(Math.max(0, Math.trunc(keepTailCount)), hasOpenToolTail ? 1 : 0)
    cutoff = total - minKeep
    // Do not split an assistant[tool_calls] from its tool results
    while (cutoff > 0 && this.messages[cutoff]?.role === 'tool') {
      cutoff -= 1
    }
    return cutoff
  }

  /**
   * Best-effort preview of the messages the next compression would compress.
   * Without `keepTailCount` the slice is chosen by token share, so a preview
   * taken before an `await` never grows to include messages appended after it.
   */
  compressPreview(keepTailCount?: number): WireMessage[] {
    const cutoff = this.compressionCutoff(keepTailCount)
    return cutoff > 0 ? this.messages.slice(0, cutoff) : []
  }

  get earliestTimestamp(): string | null {
    return this.earliestTs
  }

  estimateTokens(): number {
    let total = this.tree.spineTokens()
    for (const m of this.messages) {
      total += estimateMessageTokens(m)
    }
    return total
  }

  pin(
    pinId: string,
    label: string,
    content: string,
    options: {
      filePath?: string | null
      systemManaged?: boolean
    } = {},
  ): { created: boolean; item: PinnedItem } {
    const existing = this.pinned.find((p) => p.pin_id === pinId)
    if (existing) {
      existing.label = label
      existing.content = content
      existing.file_path = options.filePath ?? null
      existing.system_managed = options.systemManaged ?? false
      this.persist()
      return { created: false, item: existing }
    }
    const item: PinnedItem = {
      pin_id: pinId,
      label,
      content,
      file_path: options.filePath ?? null,
      created_at: new Date().toISOString(),
      system_managed: options.systemManaged ?? false,
    }
    this.pinned.push(item)
    this.persist()
    return { created: true, item }
  }

  unpin(pinId: string): boolean {
    const before = this.pinned.length
    this.pinned = this.pinned.filter((p) => p.pin_id !== pinId)
    if (this.pinned.length === before) return false
    this.persist()
    return true
  }

  reinjectMissingPins(): PinnedItem[] {
    if (this.pinned.length === 0) return []
    const present = new Set(this.messages.map((m) => m.pin_id).filter(Boolean))
    const reinjected: PinnedItem[] = []
    for (const item of this.pinned) {
      if (present.has(item.pin_id)) continue
      let content = item.content
      if (item.file_path && existsSync(item.file_path)) {
        try {
          content = readFileSync(item.file_path, 'utf8')
          item.content = content
        } catch (err) {
          // keep cached content
          log.warn(
            `Pin '${item.pin_id}': failed to re-read ${item.file_path}, using cached content:`,
            err,
          )
        }
      }
      this.append({
        role: 'user',
        content: `[${item.label}]\n${content}`,
        pin_id: item.pin_id,
        source: 'pinned_context',
      })
      reinjected.push(item)
    }
    if (reinjected.length > 0) {
      log.debug(`Reinjected ${reinjected.length} pinned message(s)`, undefined, {
        pin_ids: reinjected.map((item) => item.pin_id),
      })
    }
    return reinjected
  }

  /**
   * Builds the full model-facing context: memory tree spine (as `system` summary
   * messages to avoid user timestamp re-prefixing) followed by primary messages.
   */
  buildContext(): WireMessage[] {
    if (this.tree.nodes.length === 0) {
      return [...this.messages]
    }
    return [...this.tree.render(), ...this.messages]
  }

  /**
   * Recovers pending `restart_self` and `sleep` tool calls left open across a
   * graceful process restart, matching Python `application.py` startup recovery.
   * Returns `true` if a pending `restart_self` call was recovered.
   */
  recoverPendingRestartToolCalls(
    options: {
      alarmCount?: number
      nowStr?: string
      environment?: string
      onRecovered?: (entry: {
        id: string
        toolName: 'restart_self' | 'sleep'
        content: string
      }) => void
    } = {},
  ): boolean {
    if (this.messages.length === 0) return false
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const nowStr =
      options.nowStr ??
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    const alarmCount = Math.max(0, Math.trunc(options.alarmCount ?? 0))

    let recoveredRestart = false
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const msg = this.messages[i]
      if (!msg) continue
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        const returnedIds = new Set(
          this.messages
            .slice(i + 1)
            .filter((m) => m.role === 'tool' && m.tool_call_id)
            .map((m) => m.tool_call_id as string),
        )
        for (const tc of msg.tool_calls) {
          const id = String(tc['id'] ?? '')
          if (!id || returnedIds.has(id)) continue
          const fn = tc['function']
          const fnName =
            fn && typeof fn === 'object' && !Array.isArray(fn)
              ? String((fn as Record<string, unknown>)['name'] ?? '')
              : ''
          if (fnName === 'restart_self') {
            const content = tr('startup.restart_tool_result', {
              time: nowStr,
              messages: this.messages.length,
              alarms: alarmCount > 0 ? tr('startup.alarm_fragment', { count: alarmCount }) : '',
              environment: options.environment ?? '',
            })
            this.append({
              role: 'tool',
              tool_call_id: id,
              content,
              source: 'tool',
            })
            options.onRecovered?.({ id, toolName: 'restart_self', content })
            returnedIds.add(id)
            recoveredRestart = true
          } else if (fnName === 'sleep') {
            const content = tr('startup.sleep_interrupted', { time: nowStr })
            this.append({
              role: 'tool',
              tool_call_id: id,
              content,
              source: 'tool',
            })
            options.onRecovered?.({ id, toolName: 'sleep', content })
            returnedIds.add(id)
          }
        }
        break
      } else if (msg.role === 'user' || msg.role === 'system') {
        break
      }
    }
    return recoveredRestart
  }

  /**
   * Removes trailing incomplete `tool_calls` chains (e.g. after a crash or
   * mid-tool restart), matching Python `ShortTermMemory.cleanup_incomplete_tool_calls`.
   */
  cleanupIncompleteToolCalls(): number {
    const result = cleanupIncompleteToolCalls(this.messages)
    if (result.removed === 0) return 0
    this.messages = result.messages
    this.persist()
    return result.removed
  }

  /**
   * Clears primary messages while keeping a trailing `assistant[tool_calls]`
   * message if currently executing a tool call so the subsequent `tool` result
   * remains structurally valid.
   */
  clear(): number {
    const last = this.messages.at(-1)
    const keepTail =
      last && last.role === 'assistant' && last.tool_calls && last.tool_calls.length > 0
        ? [last]
        : []
    const removed = this.messages.length - keepTail.length
    this.messages = keepTail
    this.prefixEpoch = null
    this.notifyContextReset('clear')
    this.persist()
    return removed
  }

  /**
   * Serializes tree mutations (compression, online backfill, rebalance) the way
   * Python's `_compress_lock` does, so a leaf promoted while a long backfill or
   * rebalance runs is never overwritten by a stale tree.
   */
  private withTreeLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.treeLock.then(fn, fn)
    this.treeLock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Whether primary still starts with exactly the messages that were selected
   * for compression (`short_term.py:_promoted_slice_intact`).
   *
   * A compression summarizes across `await`s, during which the main loop may
   * clear, truncate or rewrite the head of primary. The splice works by index,
   * so it is only allowed while the summarized objects are still in place.
   */
  private promotedSliceIntact(slice: readonly WireMessage[]): boolean {
    if (this.messages.length < slice.length) return false
    for (let i = 0; i < slice.length; i += 1) {
      if (this.messages[i] !== slice[i]) return false
    }
    return true
  }

  /** Summary adapter for tree merges (`_make_summarize_fn`): the input is a summary and needs no spine. */
  private makeSummarizeFn(
    brain: Brain,
    agentSystemPrompt: string,
    usage?: CompressionUsage,
  ): SummarizeFn {
    return async (text, hint) => {
      const result = await brain.summarizeDetailed([{ role: 'user', content: text }], {
        contextHint: hint,
        agentSystemPrompt,
      })
      if (usage) recordCompressionUsage(usage, result)
      return {
        content: result.content.trim(),
        contentOutputTokens: extractContentOutputTokens(result.usage),
        usage: result.usage,
      }
    }
  }

  /** Summary adapter for raw message slices; the spine is given as context in subjective mode. */
  private makeMessageSummarizeFn(
    brain: Brain,
    agentSystemPrompt: string,
    stmContext: WireMessage[] | undefined,
    usage?: CompressionUsage,
  ): MessageSummarizeFn {
    return async (messages, hint) => {
      const result = await brain.summarizeDetailed(messages, {
        contextHint: hint,
        agentSystemPrompt,
        stmContext,
      })
      if (usage) recordCompressionUsage(usage, result)
      return {
        content: result.content,
        contentOutputTokens: extractContentOutputTokens(result.usage),
        usage: result.usage,
      }
    }
  }

  /** min/max time envelope of a slice (insertion order is not timestamp order). */
  private sliceSpan(slice: readonly WireMessage[]): { tStart: string; tEnd: string } {
    let tStart = slice[0]?.timestamp ?? new Date().toISOString()
    let startMs = Date.parse(tStart)
    if (!Number.isFinite(startMs)) {
      tStart = new Date().toISOString()
      startMs = Date.parse(tStart)
    }
    let endMs = startMs
    let tEnd = tStart
    for (const m of slice) {
      const ms = Date.parse(m.timestamp ?? '')
      if (!Number.isFinite(ms)) continue
      if (ms < startMs) {
        startMs = ms
        tStart = m.timestamp as string
      }
      if (ms > endMs) {
        endMs = ms
        tEnd = m.timestamp as string
      }
    }
    return { tStart, tEnd }
  }

  /**
   * Compresses the oldest primary messages, keeping the recent tail intact and
   * bumping `compressGeneration` (`short_term.py:_do_compress`).
   *
   * With the memory tree enabled the slice becomes a leaf. Without it the slice
   * is replaced by a single `memory_summary` anchor message.
   *
   * The slice is selected when this call runs, never from a tail count computed
   * earlier by the caller: messages that arrived in between must stay in the
   * tail. Before anything is removed the slice is verified to still be the head
   * of primary; otherwise the pass is abandoned and reported as 0.
   *
   * A failing summary call propagates: nothing is removed, so the caller can
   * retry later instead of losing the messages behind a truncated transcript.
   */
  async compressMessages(
    brain: Brain,
    options: {
      keepTailCount?: number
      trigger?: 'automatic' | 'tool' | 'admin' | 'other'
      /** Select the oldest messages by token share instead of `keepTailCount`. */
      proportional?: boolean
      /**
       * Compress exactly this prefix of primary (typically an earlier
       * `compressPreview()`), instead of selecting a slice now. The pass is
       * abandoned when primary no longer starts with these messages.
       */
      expectedSlice?: readonly WireMessage[]
      /** The agent's own system prompt: makes the summary first-person. */
      agentSystemPrompt?: string
      /** Filled with the token usage of the summary calls when supplied. */
      usage?: CompressionUsage
    } = {},
  ): Promise<number> {
    // The latch is set before any await, so a second caller cannot start
    // another pass while this one waits for the lock.
    if (this._compressing) return 0
    this._compressing = true
    try {
      return await this.withTreeLock(() => this.compressLocked(brain, options))
    } finally {
      this._compressing = false
    }
  }

  private async compressLocked(
    brain: Brain,
    options: {
      keepTailCount?: number
      trigger?: 'automatic' | 'tool' | 'admin' | 'other'
      proportional?: boolean
      expectedSlice?: readonly WireMessage[]
      agentSystemPrompt?: string
      usage?: CompressionUsage
    },
  ): Promise<number> {
    let cutoff: number
    if (options.expectedSlice) {
      // Exactly the previewed prefix is compressed, so messages that arrived
      // since the preview can never be swept into the summary.
      if (!this.promotedSliceIntact(options.expectedSlice)) return 0
      cutoff = options.expectedSlice.length
    } else {
      cutoff = this.compressionCutoff(
        options.proportional ? undefined : (options.keepTailCount ?? 0),
      )
      if (cutoff <= 0) return 0
    }
    const slice = this.messages.slice(0, cutoff)
    if (this.beforeCompressHook) {
      try {
        await this.beforeCompressHook({
          generation: this._compressGeneration,
          message_count: cutoff,
          trigger: options.trigger ?? 'other',
        })
      } catch (err) {
        log.warn('Before-compression hook failed; compression continues:', err)
      }
    }
    const usage = options.usage
    const agentSystemPrompt = options.agentSystemPrompt ?? ''
    const context = tr(
      options.trigger === 'automatic' ? 'memory.autonomous_context' : 'memory.manual_context',
    )
    // A full pass (the tool and the admin endpoint) keeps nothing but an open
    // tool-call tail and is reported in its own words.
    const fullPass =
      options.expectedSlice === undefined &&
      !options.proportional &&
      (options.keepTailCount ?? 0) === 0

    if (!this.treeEnabled) {
      // Legacy single-anchor path (tree_enabled=False).
      log.debug(
        fullPass
          ? `Compressing all ${slice.length} live messages to summary anchor`
          : `Compressing ${slice.length} messages`,
      )
      const summary = await brain.summarizeDetailed(slice, {
        contextHint: context,
        agentSystemPrompt,
      })
      if (usage) recordCompressionUsage(usage, summary)
      if (!this.promotedSliceIntact(slice)) {
        log.warn(
          fullPass
            ? 'Full compression aborted: primary prefix changed during summarize'
            : 'Compress aborted: primary prefix changed during summarize',
        )
        return 0
      }
      this.messages.splice(0, cutoff, {
        role: 'user',
        content: tr('memory.legacy_anchor', { summary: summary.content }),
        source: 'memory_summary',
      })
      this.prefixEpoch = null
      this.persist()
      this._compressGeneration += 1
      this.notifyContextReset('compression')
      log.info(
        fullPass
          ? `Compressed all ${slice.length} live messages to summary anchor`
          : `Compressed ${slice.length} messages to summary anchor`,
      )
      return slice.length
    }

    // The leaf is summarized from the live slice; in subjective mode the
    // rendered spine is injected first so old material can be placed against
    // what the agent already knows.
    log.debug(
      fullPass
        ? `Promoting all ${slice.length} live messages into memory tree`
        : `Promoting ${slice.length} messages into memory tree`,
    )
    const budget = this.tree.nodeBudget()
    const leafSummary: SummarizeOutcome = await this.tree.summarizeMessagesWithBudget(
      slice,
      context,
      budget,
      this.makeMessageSummarizeFn(
        brain,
        agentSystemPrompt,
        agentSystemPrompt ? this.tree.render() : undefined,
        usage,
      ),
    )
    // The main loop may have changed the head of primary while summarizing:
    // abandon the pass rather than splicing by a stale index.
    if (!this.promotedSliceIntact(slice)) {
      log.warn(
        fullPass
          ? 'Full promotion aborted: primary prefix changed during summarize'
          : 'Promotion aborted: primary prefix changed during summarize',
      )
      return 0
    }
    const { tStart, tEnd } = this.sliceSpan(slice)
    const leaf: MemoryTreeNode = {
      id: `node_${randomBytes(4).toString('hex')}`,
      level: 0,
      t_start: tStart,
      t_end: tEnd,
      msg_count: slice.length,
      summary: leafSummary.summary,
      token_estimate: leafSummary.tokenEstimate,
      token_count_source: leafSummary.tokenCountSource,
      raw_available: true,
      children: [],
    }
    // Carry on a temporary tree: the live tree never shows an intermediate
    // state, and a failed merge leaves it untouched.
    const temp = this.tree.cloneEmpty()
    temp.nodes.push(...this.tree.nodes)
    await temp.promoteLeaf(leaf, this.makeSummarizeFn(brain, agentSystemPrompt, usage))
    if (!this.promotedSliceIntact(slice)) {
      log.warn(
        fullPass
          ? 'Full promotion aborted: primary prefix changed during fib_carry'
          : 'Promotion aborted: primary prefix changed during fib_carry',
      )
      return 0
    }
    // Atomic replace: there is no await between here and the splice.
    this.tree.nodes = temp.nodes
    this.messages.splice(0, cutoff)
    this.prefixEpoch = null
    this.persist()
    this._compressGeneration += 1
    this.notifyContextReset('compression')
    log.info(
      fullPass
        ? `Promoted all ${slice.length} live messages; tree now ${this.tree.nodes.length} node(s), ~${this.tree.spineTokens()} spine tokens`
        : `Promoted ${slice.length} messages; tree now ${this.tree.nodes.length} node(s), ~${this.tree.spineTokens()} spine tokens`,
    )
    return slice.length
  }

  /**
   * Rebuilds the memory block tree online from persistent interaction logs
   * up to `before = earliest primary message timestamp`, preserving any newer
   * spine nodes added while backfill runs.
   *
   * The tree is built in a temporary and swapped in under the tree lock, so a
   * compression that finished meanwhile is kept instead of overwritten. A
   * failing summary call aborts the backfill and leaves the live tree as is.
   */
  async backfillTreeOnline(
    brain: Brain,
    logStore: InteractionLogStore,
    maxLeaves = 64,
    concurrency = 5,
  ): Promise<number> {
    if (!this.treeEnabled) return 0
    this.backfillProgress = { running: true, done: 0, total: 0 }
    try {
      const before = this.messages[0]?.timestamp ?? null
      const chunks = logStore.backfillChunks({ before, maxChunks: maxLeaves })
      if (chunks.length === 0) {
        log.info(tr('log.backfill_empty'))
        return 0
      }
      this.backfillProgress.total = chunks.length
      log.info(tr('log.backfill_summarizing', { count: chunks.length }))

      const temp = this.tree.cloneEmpty()
      const budget = temp.nodeBudget()
      const target = MemoryBlockTree.summaryTargetTokens(budget)
      const hint = tr('memory.backfill_hint', { target, budget })
      const limit = Math.max(1, Math.trunc(concurrency))
      const summarize = this.makeSummarizeFn(brain, '')

      const chunkSpan = (chunk: InteractionLogEntry[]): { tStart: string; tEnd: string } => {
        let minIso = chunk[0]?.ts ?? new Date().toISOString()
        let minMs = Date.parse(minIso)
        let maxIso = minIso
        let maxMs = minMs
        for (const e of chunk) {
          const ms = Date.parse(e.ts)
          if (!Number.isFinite(ms)) continue
          if (!Number.isFinite(minMs) || ms < minMs) {
            minMs = ms
            minIso = e.ts
          }
          if (!Number.isFinite(maxMs) || ms > maxMs) {
            maxMs = ms
            maxIso = e.ts
          }
        }
        return { tStart: minIso, tEnd: maxIso }
      }

      const leaves = new Array<MemoryTreeNode | null>(chunks.length).fill(null)
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (true) {
          const idx = cursor
          cursor += 1
          if (idx >= chunks.length) return
          const chunk = chunks[idx]!
          const digest = logStore.digestEntries(chunk)
          if (digest) {
            const summaryResult = await temp.summarizeWithBudget(digest, hint, budget, summarize)
            const { tStart, tEnd } = chunkSpan(chunk)
            leaves[idx] = {
              id: `node_${randomBytes(4).toString('hex')}`,
              level: 0,
              t_start: tStart,
              t_end: tEnd,
              msg_count: chunk.length,
              summary: summaryResult.summary,
              token_estimate: summaryResult.tokenEstimate,
              token_count_source: summaryResult.tokenCountSource,
              raw_available: true,
              children: [],
            }
          }
          this.backfillProgress.done += 1
        }
      }

      const workers = Array.from({ length: Math.min(limit, chunks.length) }, () => worker())
      await Promise.all(workers)

      const builtLeaves = leaves.filter((n): n is MemoryTreeNode => n !== null)
      log.info(tr('log.backfill_reducing', { count: builtLeaves.length }))
      if (builtLeaves.length === 0) return 0

      await temp.buildBalanced(builtLeaves, summarize, limit)

      await this.withTreeLock(() => {
        if (before !== null) {
          const beforeMs = Date.parse(before)
          for (const existing of this.tree.nodes) {
            const endMs = Date.parse(existing.t_end)
            const isPostCutoff =
              Number.isFinite(beforeMs) && Number.isFinite(endMs)
                ? endMs >= beforeMs
                : existing.t_end >= before
            if (isPostCutoff) {
              temp.nodes.push(existing)
            }
          }
        }
        this.tree.nodes = temp.nodes
        this.prefixEpoch = null
        this.persist()
        this._compressGeneration += 1
      })
      log.info(
        `Online-backfilled ${builtLeaves.length} leaves; spine now ${this.tree.nodes.length} node(s)`,
      )
      return builtLeaves.length
    } finally {
      this.backfillProgress.running = false
    }
  }

  /**
   * Rebalances the persisted memory block tree if the configured budget shrunk
   * or any node exceeds current budget limits, matching Python
   * `rebalance_tree_if_needed`: the shape is inspected and the result swapped
   * in under the tree lock, and a tree that changed meanwhile is retried on its
   * latest shape. A failing summary call propagates and changes nothing.
   */
  async rebalanceTreeIfNeeded(brain: Brain): Promise<boolean> {
    if (!this.treeEnabled || !this.tree.needsRebalance()) return false
    const summarize = this.makeSummarizeFn(brain, '')

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = await this.withTreeLock(() => {
        if (!this.treeEnabled || !this.tree.needsRebalance()) return null
        const temp = this.tree.cloneEmpty()
        temp.nodes = this.tree.nodes.map((n) => cloneMemoryTreeNode(n))
        return { generation: this._compressGeneration, temp }
      })
      if (!snapshot) return false
      const changed = await snapshot.temp.rebalanceForBudget(summarize)
      if (!changed) return false
      const applied = await this.withTreeLock(() => {
        if (this._compressGeneration !== snapshot.generation) return false
        this.tree.nodes = snapshot.temp.nodes
        this.prefixEpoch = null
        this.persist()
        this._compressGeneration += 1
        return true
      })
      if (applied) {
        log.info(
          `Rebalanced memory tree for current budget: ${this.tree.nodes.length} node(s), ~${this.tree.spineTokens()} spine tokens`,
        )
        // Only a store backed by a snapshot file has anything to save.
        if (this.filePath) log.debug('Snapshot saved after background memory-tree rebalance')
        return true
      }
      log.info(
        `Memory tree changed during budget rebalance; retrying on latest tree (${attempt + 1}/2)`,
      )
    }
    log.warn('Skipped memory tree budget rebalance because the tree changed repeatedly')
    return false
  }

  /**
   * Whether short-term memory holds real conversation/tool/event content worth
   * backing up, as opposed to only internal error/recovery/tick notices.
   */
  hasSubstantiveContent(): boolean {
    return this.messages.some(
      (m) => m.source !== 'system_recovery' && m.source !== 'system_error' && m.source !== 'tick',
    )
  }

  saveBackup(backupPath: string): void {
    atomicWriteJsonSync(backupPath, {
      ...this.serialize(),
      tree_nodes: this.tree.nodes,
    })
  }

  resetForRecovery(): void {
    this.messages = []
    this.prefixEpoch = null
    this.notifyContextReset('recovery')
    this.persist()
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
}
