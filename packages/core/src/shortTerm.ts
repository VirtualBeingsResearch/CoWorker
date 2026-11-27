import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from './brain.js'
import type { InteractionLogEntry, InteractionLogStore } from './interactionLog.js'
import { atomicWriteJsonSync, readJsonFileSync } from './jsonPersistence.js'
import {
  MemoryBlockTree,
  type MemoryTreeNode,
  type SummarizeFn,
  type TokenCountSource,
  cloneMemoryTreeNode,
  extractContentOutputTokens,
  normalizeMemoryTreeNode,
} from './memoryTree.js'
import { estimateContentTokens, estimateTextTokens } from './tokenUtils.js'

export type { MemoryTreeNode, TokenCountSource }

export interface PinnedItem {
  pin_id: string
  label: string
  content: string
  file_path?: string | null
  created_at: string
  system_managed?: boolean
}

export interface ContextBudgetSnapshotLike {
  window_tokens: number
  model_pin_tokens: number
  thinking_tokens: number
  model_authored_tokens: number
  ratio: number
  threshold: number
  over_budget: boolean
}

export function estimateMessageTokens(msg: WireMessage): number {
  const contentTokens = estimateContentTokens(msg.content as string | unknown[])
  const toolTokens = msg.tool_calls ? estimateTextTokens(JSON.stringify(msg.tool_calls)) : 0
  return Math.max(1, contentTokens + toolTokens)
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
  private earliestTs: string | null = null
  private readonly filePath: string | null
  private _compressGeneration = 0
  private _compressing = false
  contextBudget: ContextBudgetSnapshotLike | null = null
  backfillProgress: { running: boolean; done: number; total: number } = {
    running: false,
    done: 0,
    total: 0,
  }
  readonly maxTokens: number
  readonly compressRatio: number
  readonly treeEnabled: boolean

  constructor(
    filePath?: string,
    options: {
      maxTokens?: number
      compressRatio?: number
      treeEnabled?: boolean
      treeSpineCapFraction?: number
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
    this.tree = new MemoryBlockTree({
      spineCapTokens: Math.max(1024, Math.floor(this.maxTokens * spineCapFraction)),
    })
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    if (this.filePath) {
      const data = readJsonFileSync<Record<string, unknown>>(this.filePath)
      if (data && typeof data === 'object' && !Array.isArray(data)) {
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
            if (!pinId) continue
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
        const rawTree = data['tree']
        if (rawTree && typeof rawTree === 'object' && !Array.isArray(rawTree)) {
          this.tree.load(rawTree as { nodes?: unknown[] })
        } else if (Array.isArray(data['tree_nodes'])) {
          this.tree.load({ nodes: data['tree_nodes'] })
        }
      }
    }
  }

  serialize(): {
    primary: WireMessage[]
    pinned_items: PinnedItem[]
    threads: Record<string, unknown>
    active_provider: string
    active_model: string
    preferred_provider: string
    preferred_model: string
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
      tree: this.tree.serialize(),
    }
  }

  private persist(): void {
    if (!this.filePath) return
    atomicWriteJsonSync(this.filePath, this.serialize())
  }

  get compressGeneration(): number {
    return this._compressGeneration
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
        } catch {
          // keep cached content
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

  compressPreview(keepTailCount?: number): WireMessage[] {
    const total = this.messages.length
    if (total <= 1) return []
    const tailTarget =
      keepTailCount !== undefined
        ? Math.max(0, Math.trunc(keepTailCount))
        : Math.max(1, total - Math.max(1, Math.floor(total * this.compressRatio)))
    const last = this.messages.at(-1)
    const hasOpenToolTail =
      last?.role === 'assistant' && Boolean(last.tool_calls && last.tool_calls.length > 0)
    const minKeep = Math.max(tailTarget, hasOpenToolTail ? 1 : 0)
    let cutoff = total - minKeep
    while (cutoff > 0 && this.messages[cutoff]?.role === 'tool') {
      cutoff -= 1
    }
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
    options: { filePath?: string | null; systemManaged?: boolean } = {},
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
        } catch {
          // keep cached content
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
    if (this.messages.length === 0) return 0
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const msg = this.messages[i]
      if (!msg) continue
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        const expectedIds = new Set(
          msg.tool_calls.map((tc) => String(tc['id'] ?? '')).filter(Boolean),
        )
        const returnedIds = new Set(
          this.messages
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
          const removed = this.messages.length - i
          this.messages = this.messages.slice(0, i)
          this.persist()
          return removed
        }
      } else if (msg.role === 'user' || msg.role === 'system') {
        break
      }
    }
    return 0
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
    this.persist()
    return removed
  }

  /**
   * Compresses older messages into a `MemoryTreeNode` using `brain` (or falls
   * back to a compact digest if no LLM provider is available), keeping the
   * recent tail intact and incrementing `compressGeneration`.
   */
  async compressMessages(
    brain: Brain,
    options: { keepTailCount?: number; trigger?: 'automatic' | 'tool' | 'admin' } = {},
  ): Promise<number> {
    if (this._compressing) return 0
    const keepTailCount = options.keepTailCount ?? 0
    const last = this.messages.at(-1)
    const hasOpenToolTail =
      last?.role === 'assistant' && Boolean(last.tool_calls && last.tool_calls.length > 0)
    const minKeep = Math.max(keepTailCount, hasOpenToolTail ? 1 : 0)
    let cutoff = this.messages.length - minKeep
    // Do not split an assistant[tool_calls] from its tool results
    while (cutoff > 0 && this.messages[cutoff]?.role === 'tool') {
      cutoff -= 1
    }
    if (cutoff <= 0) return 0

    this._compressing = true
    try {
      const slice = this.messages.slice(0, cutoff)
      const transcript = slice
        .map((m) => {
          const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
          return `[${m.role}] ${txt.slice(0, 600)}`
        })
        .join('\n')

      const summarize: SummarizeFn = async (text, hint) => {
        const res = await brain.think(
          [{ role: 'user', content: text }],
          hint,
          undefined,
          undefined,
          'summary',
        )
        return {
          content: res.content.trim(),
          contentOutputTokens: extractContentOutputTokens(res.usage),
        }
      }

      if (this.treeEnabled) {
        const timestamps = slice
          .map((m) => m.timestamp)
          .filter((ts): ts is string => typeof ts === 'string' && Number.isFinite(Date.parse(ts)))
        let tStart = timestamps[0] ?? slice[0]?.timestamp ?? new Date().toISOString()
        let tEnd = tStart
        for (const ts of timestamps) {
          if (Date.parse(ts) < Date.parse(tStart)) tStart = ts
          if (Date.parse(ts) > Date.parse(tEnd)) tEnd = ts
        }
        const budget = this.tree.nodeBudget()
        const target = MemoryBlockTree.summaryTargetTokens(budget)
        const context =
          options.trigger === 'admin'
            ? tr('memory.manual_context')
            : tr('memory.autonomous_context')
        const hint = tr('memory.leaf_hint', { context, target, budget })
        let summaryResult: {
          summary: string
          tokenEstimate: number
          tokenCountSource: TokenCountSource
        }
        try {
          summaryResult = await this.tree.summarizeWithBudget(transcript, hint, budget, summarize)
        } catch {
          const fallback = transcript.slice(0, 800).trim() || tr('memory.empty_messages')
          summaryResult = {
            summary: fallback,
            tokenEstimate: estimateTextTokens(fallback),
            tokenCountSource: 'estimated',
          }
        }
        const leaf: MemoryTreeNode = {
          id: `node_${randomBytes(4).toString('hex')}`,
          level: 0,
          t_start: tStart,
          t_end: tEnd,
          msg_count: slice.length,
          summary: summaryResult.summary,
          token_estimate: summaryResult.tokenEstimate,
          token_count_source: summaryResult.tokenCountSource,
          raw_available: true,
          children: [],
        }
        const safeMergeSummarize: SummarizeFn = async (text, mergeHint) => {
          try {
            return await summarize(text, mergeHint)
          } catch {
            return MemoryBlockTree.clampSummaryToEstimate(text, this.tree.nodeBudget())
          }
        }
        await this.tree.promoteLeaf(leaf, safeMergeSummarize)
      } else {
        try {
          await brain.think(
            [{ role: 'user', content: transcript }],
            tr('brain.summary.objective_prompt'),
            undefined,
            undefined,
            'summary',
          )
        } catch {
          // Best-effort legacy compression
        }
      }
      this.messages = this.messages.slice(cutoff)
      this.persist()
      this._compressGeneration += 1
      return slice.length
    } finally {
      this._compressing = false
    }
  }

  /**
   * Rebuilds the memory block tree online from persistent interaction logs
   * up to `before = earliest primary message timestamp`, preserving any newer
   * spine nodes added while backfill runs.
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
      if (chunks.length === 0) return 0
      this.backfillProgress.total = chunks.length

      const temp = this.tree.cloneEmpty()
      const budget = temp.nodeBudget()
      const target = MemoryBlockTree.summaryTargetTokens(budget)
      const hint = tr('memory.backfill_hint', { target, budget })
      const limit = Math.max(1, Math.trunc(concurrency))

      const summarize: SummarizeFn = async (text, promptHint) => {
        const res = await brain.think(
          [{ role: 'user', content: text }],
          promptHint,
          undefined,
          undefined,
          'summary',
        )
        return {
          content: res.content.trim(),
          contentOutputTokens: extractContentOutputTokens(res.usage),
        }
      }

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
            let summaryResult: {
              summary: string
              tokenEstimate: number
              tokenCountSource: TokenCountSource
            }
            try {
              summaryResult = await temp.summarizeWithBudget(digest, hint, budget, summarize)
            } catch {
              const fallback = digest.slice(0, 800).trim() || tr('memory.empty_logs')
              summaryResult = {
                summary: fallback,
                tokenEstimate: estimateTextTokens(fallback),
                tokenCountSource: 'estimated',
              }
            }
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
      if (builtLeaves.length === 0) return 0

      const safeMergeSummarize: SummarizeFn = async (text, mergeHint) => {
        try {
          return await summarize(text, mergeHint)
        } catch {
          return MemoryBlockTree.clampSummaryToEstimate(text, temp.nodeBudget())
        }
      }
      await temp.buildBalanced(builtLeaves, safeMergeSummarize, limit)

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
      this.persist()
      this._compressGeneration += 1
      return builtLeaves.length
    } finally {
      this.backfillProgress.running = false
    }
  }

  /**
   * Rebalances the persisted memory block tree if the configured budget shrunk
   * or any node exceeds current budget limits, matching Python `rebalance_tree_if_needed`.
   */
  async rebalanceTreeIfNeeded(brain: Brain): Promise<boolean> {
    if (!this.treeEnabled || !this.tree.needsRebalance()) return false
    const safeSummarize: SummarizeFn = async (text, hint) => {
      try {
        const res = await brain.think(
          [{ role: 'user', content: text }],
          hint,
          undefined,
          undefined,
          'summary',
        )
        return {
          content: res.content.trim(),
          contentOutputTokens: extractContentOutputTokens(res.usage),
        }
      } catch {
        return MemoryBlockTree.clampSummaryToEstimate(text, this.tree.nodeBudget())
      }
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!this.treeEnabled || !this.tree.needsRebalance()) return false
      const generation = this._compressGeneration
      const temp = this.tree.cloneEmpty()
      temp.nodes = this.tree.nodes.map((n) => cloneMemoryTreeNode(n))
      const changed = await temp.rebalanceForBudget(safeSummarize)
      if (!changed) return false
      if (this._compressGeneration !== generation) continue
      this.tree.nodes = temp.nodes
      this.persist()
      this._compressGeneration += 1
      return true
    }
    return false
  }

  saveBackup(backupPath: string): void {
    atomicWriteJsonSync(backupPath, {
      ...this.serialize(),
      tree_nodes: this.tree.nodes,
    })
  }

  resetForRecovery(): void {
    this.messages = []
    this.persist()
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
}
