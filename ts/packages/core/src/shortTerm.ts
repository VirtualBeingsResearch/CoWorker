import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from './brain.js'
import type { InteractionLogEntry, InteractionLogStore } from './interactionLog.js'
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
 * Short-term conversation memory backed by embedded SQLite (node:sqlite)
 * when a dbPath is supplied, or pure in-memory when omitted.
 * Supports:
 * - Pinned context items (reinjected across compression)
 * - Multi-resolution Fibonacci memory tree summary spine (`tree`)
 * - Startup cleanup of trailing incomplete `tool_calls`
 * - Safe `clear()` preserving an in-flight `assistant[tool_calls]` tail
 * - Emergency backup dump on consecutive error recovery
 */
export class ShortTermMemory {
  private messages: WireMessage[] = []
  private pinned: PinnedItem[] = []
  readonly tree: MemoryBlockTree
  private activeProvider = ''
  private activeModel = ''
  private preferredProvider = ''
  private preferredModel = ''
  private earliestTs: string | null = null
  private db: DatabaseSync | null = null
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
    dbPath?: string,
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
    if (dbPath) {
      if (dbPath !== ':memory:') {
        mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
      }
      this.db = new DatabaseSync(dbPath)
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS short_term_messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS short_term_pins (
          pin_id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          content TEXT NOT NULL,
          file_path TEXT,
          created_at TEXT NOT NULL,
          system_managed INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS short_term_tree_nodes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL,
          level INTEGER NOT NULL DEFAULT 0,
          span_start TEXT NOT NULL,
          span_end TEXT NOT NULL,
          msg_count INTEGER NOT NULL DEFAULT 0,
          summary TEXT NOT NULL,
          raw_available INTEGER NOT NULL DEFAULT 1,
          token_estimate INTEGER NOT NULL DEFAULT 0,
          token_count_source TEXT NOT NULL DEFAULT 'estimated',
          children_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS short_term_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)
      const treeCols = new Set(
        (
          this.db.prepare('PRAGMA table_info(short_term_tree_nodes)').all() as Array<{
            name: string
          }>
        ).map((col) => col.name),
      )
      if (!treeCols.has('token_estimate')) {
        this.db.exec(
          'ALTER TABLE short_term_tree_nodes ADD COLUMN token_estimate INTEGER NOT NULL DEFAULT 0',
        )
      }
      if (!treeCols.has('token_count_source')) {
        this.db.exec(
          "ALTER TABLE short_term_tree_nodes ADD COLUMN token_count_source TEXT NOT NULL DEFAULT 'estimated'",
        )
      }
      if (!treeCols.has('children_json')) {
        this.db.exec(
          "ALTER TABLE short_term_tree_nodes ADD COLUMN children_json TEXT NOT NULL DEFAULT '[]'",
        )
      }

      const rows = this.db
        .prepare('SELECT timestamp, payload_json FROM short_term_messages ORDER BY seq ASC')
        .all() as Array<{ timestamp: string; payload_json: string }>
      for (const row of rows) {
        if (!this.earliestTs) this.earliestTs = row.timestamp
        this.messages.push(JSON.parse(row.payload_json) as WireMessage)
      }
      const pinRows = this.db
        .prepare(
          'SELECT pin_id, label, content, file_path, created_at, system_managed FROM short_term_pins ORDER BY created_at ASC',
        )
        .all() as Array<{
        pin_id: string
        label: string
        content: string
        file_path: string | null
        created_at: string
        system_managed: number
      }>
      for (const p of pinRows) {
        this.pinned.push({
          pin_id: p.pin_id,
          label: p.label,
          content: p.content,
          file_path: p.file_path,
          created_at: p.created_at,
          system_managed: p.system_managed !== 0,
        })
      }
      const nodeRows = this.db
        .prepare(
          'SELECT id, level, span_start, span_end, msg_count, summary, raw_available, token_estimate, token_count_source, children_json FROM short_term_tree_nodes ORDER BY seq ASC',
        )
        .all() as Array<{
        id: string
        level: number
        span_start: string
        span_end: string
        msg_count: number
        summary: string
        raw_available: number
        token_estimate: number
        token_count_source: string
        children_json: string
      }>
      for (const n of nodeRows) {
        let parsedChildren: unknown[] = []
        if (typeof n.children_json === 'string' && n.children_json.trim()) {
          try {
            const parsed = JSON.parse(n.children_json) as unknown
            if (Array.isArray(parsed)) parsedChildren = parsed
          } catch {
            parsedChildren = []
          }
        }
        this.tree.nodes.push(
          normalizeMemoryTreeNode({
            id: n.id,
            level: n.level,
            t_start: n.span_start,
            t_end: n.span_end,
            msg_count: n.msg_count,
            summary: n.summary,
            raw_available: n.raw_available !== 0,
            token_estimate: n.token_estimate,
            token_count_source: n.token_count_source,
            children: parsedChildren,
          }),
        )
      }
      const metaRows = this.db
        .prepare('SELECT key, value FROM short_term_meta')
        .all() as Array<{ key: string; value: string }>
      for (const row of metaRows) {
        if (row.key === 'active_provider') this.activeProvider = row.value
        else if (row.key === 'active_model') this.activeModel = row.value
        else if (row.key === 'preferred_provider') this.preferredProvider = row.value
        else if (row.key === 'preferred_model') this.preferredModel = row.value
      }
    }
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
    if (this.db) {
      this.db
        .prepare('INSERT INTO short_term_messages (timestamp, payload_json) VALUES (?, ?)')
        .run(ts, JSON.stringify(record))
    }
  }

  replaceLast(message: WireMessage): void {
    const ts = message.timestamp ?? new Date().toISOString()
    const record: WireMessage = { ...message, timestamp: ts }
    if (this.messages.length === 0) {
      this.append(record)
      return
    }
    this.messages[this.messages.length - 1] = record
    this.persistAllMessages()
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
    this.persistAllMessages()
  }

  setTreeNodes(nodes: MemoryTreeNode[]): void {
    this.tree.nodes = nodes.map((n) =>
      normalizeMemoryTreeNode(n as unknown as Record<string, unknown>),
    )
    this.persistAllTreeNodes()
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
    if (!this.db) return
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO short_term_meta (key, value) VALUES (?, ?)',
    )
    stmt.run('active_provider', this.activeProvider)
    stmt.run('active_model', this.activeModel)
    stmt.run('preferred_provider', this.preferredProvider)
    stmt.run('preferred_model', this.preferredModel)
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
    for (const item of this.pinned) {
      this.persistPin(item)
    }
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
      this.persistPin(existing)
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
    this.persistPin(item)
    return { created: true, item }
  }

  unpin(pinId: string): boolean {
    const before = this.pinned.length
    this.pinned = this.pinned.filter((p) => p.pin_id !== pinId)
    if (this.pinned.length === before) return false
    if (this.db) {
      this.db.prepare('DELETE FROM short_term_pins WHERE pin_id = ?').run(pinId)
    }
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
          this.persistPin(item)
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
          this.persistAllMessages()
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
    this.persistAllMessages()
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
        this.persistAllTreeNodes()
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
      this.persistAllMessages()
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
      this.persistAllTreeNodes()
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
      this.persistAllTreeNodes()
      this._compressGeneration += 1
      return true
    }
    return false
  }

  saveBackup(backupPath: string): void {
    mkdirSync(path.dirname(path.resolve(backupPath)), { recursive: true })
    writeFileSync(
      backupPath,
      JSON.stringify(
        {
          primary: this.messages,
          pinned_items: this.pinned,
          tree: this.tree.serialize(),
          tree_nodes: this.tree.nodes,
        },
        null,
        2,
      ),
      'utf8',
    )
  }

  resetForRecovery(): void {
    this.messages = []
    this.persistAllMessages()
  }

  private persistPin(item: PinnedItem): void {
    if (!this.db) return
    this.db
      .prepare(
        `INSERT OR REPLACE INTO short_term_pins
         (pin_id, label, content, file_path, created_at, system_managed)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.pin_id,
        item.label,
        item.content,
        item.file_path ?? null,
        item.created_at,
        item.system_managed ? 1 : 0,
      )
  }

  private persistAllTreeNodes(): void {
    if (!this.db) return
    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM short_term_tree_nodes')
      const stmt = this.db.prepare(
        `INSERT INTO short_term_tree_nodes
         (id, level, span_start, span_end, msg_count, summary, raw_available, token_estimate, token_count_source, children_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const node of this.tree.nodes) {
        const nodeId = node.id ?? `node_${randomBytes(4).toString('hex')}`
        node.id = nodeId
        stmt.run(
          nodeId,
          node.level,
          node.t_start,
          node.t_end,
          node.msg_count,
          node.summary,
          node.raw_available ? 1 : 0,
          node.token_estimate,
          node.token_count_source,
          JSON.stringify(node.children),
        )
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private persistAllMessages(): void {
    if (!this.db) return
    this.db.exec('DELETE FROM short_term_messages')
    const stmt = this.db.prepare(
      'INSERT INTO short_term_messages (timestamp, payload_json) VALUES (?, ?)',
    )
    for (const msg of this.messages) {
      stmt.run(msg.timestamp ?? new Date().toISOString(), JSON.stringify(msg))
    }
  }

  close(): void {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }
}
