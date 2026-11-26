import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from './brain.js'

export interface PinnedItem {
  pin_id: string
  label: string
  content: string
  file_path?: string | null
  created_at: string
  system_managed?: boolean
}

export interface MemoryTreeNode {
  id: string
  level: number
  span_start: string
  span_end: string
  msg_count: number
  summary: string
  raw_available: boolean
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
  const text =
    typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
  const toolText = msg.tool_calls ? JSON.stringify(msg.tool_calls) : ''
  return Math.max(1, Math.ceil((text.length + toolText.length) / 4))
}

/**
 * Short-term conversation memory backed by embedded SQLite (node:sqlite)
 * when a dbPath is supplied, or pure in-memory when omitted.
 * Supports:
 * - Pinned context items (reinjected across compression)
 * - Memory tree summary spine (`treeNodes`)
 * - Startup cleanup of trailing incomplete `tool_calls`
 * - Safe `clear()` preserving an in-flight `assistant[tool_calls]` tail
 * - Emergency backup dump on consecutive error recovery
 */
export class ShortTermMemory {
  private messages: WireMessage[] = []
  private pinned: PinnedItem[] = []
  private treeNodes: MemoryTreeNode[] = []
  private earliestTs: string | null = null
  private db: DatabaseSync | null = null
  private _compressGeneration = 0
  private _compressing = false
  contextBudget: ContextBudgetSnapshotLike | null = null
  readonly maxTokens: number
  readonly compressRatio: number
  readonly treeEnabled: boolean

  constructor(
    dbPath?: string,
    options: { maxTokens?: number; compressRatio?: number; treeEnabled?: boolean } = {},
  ) {
    this.maxTokens = options.maxTokens ?? 128_000
    this.compressRatio =
      typeof options.compressRatio === 'number' &&
      options.compressRatio > 0 &&
      options.compressRatio < 1
        ? options.compressRatio
        : 0.3
    this.treeEnabled = options.treeEnabled ?? true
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
          raw_available INTEGER NOT NULL DEFAULT 1
        );
      `)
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
          'SELECT id, level, span_start, span_end, msg_count, summary, raw_available FROM short_term_tree_nodes ORDER BY seq ASC',
        )
        .all() as Array<{
        id: string
        level: number
        span_start: string
        span_end: string
        msg_count: number
        summary: string
        raw_available: number
      }>
      for (const n of nodeRows) {
        this.treeNodes.push({
          id: n.id,
          level: n.level,
          span_start: n.span_start,
          span_end: n.span_end,
          msg_count: n.msg_count,
          summary: n.summary,
          raw_available: n.raw_available !== 0,
        })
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
    return this.treeNodes
  }

  setMessages(messages: WireMessage[]): void {
    this.messages = [...messages]
    this.persistAllMessages()
  }

  setTreeNodes(nodes: MemoryTreeNode[]): void {
    this.treeNodes = [...nodes]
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
    let total = 0
    for (const n of this.treeNodes) {
      total += Math.ceil(n.summary.length / 4)
    }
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
    if (this.treeNodes.length === 0) {
      return [...this.messages]
    }
    const spine: WireMessage[] = this.treeNodes.map((n) => {
      const span = tr('memory.tree.span', { start: n.span_start, end: n.span_end })
      const flag = n.raw_available ? '' : tr('memory.tree.summary_only')
      const header = tr('memory.tree.header', { span, count: n.msg_count, flag })
      return {
        role: 'system',
        content: `${header}\n${n.summary}`,
      }
    })
    return [...spine, ...this.messages]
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

      let summary = ''
      try {
        const res = await brain.think(
          [{ role: 'user', content: transcript }],
          tr('brain.summary.objective_prompt'),
          undefined,
          undefined,
          'summary',
        )
        summary = res.content.trim()
      } catch {
        summary = transcript.slice(0, 800)
      }
      if (!summary) {
        summary = tr('memory.empty_messages')
      }

      if (this.treeEnabled) {
        const spanStart = slice[0]?.timestamp ?? new Date().toISOString()
        const spanEnd = slice.at(-1)?.timestamp ?? spanStart
        const node: MemoryTreeNode = {
          id: `node_${randomBytes(4).toString('hex')}`,
          level: 0,
          span_start: spanStart,
          span_end: spanEnd,
          msg_count: slice.length,
          summary,
          raw_available: true,
        }
        this.treeNodes.push(node)
        this.persistTreeNode(node)
      }
      this.messages = this.messages.slice(cutoff)
      this.persistAllMessages()
      this._compressGeneration += 1
      return slice.length
    } finally {
      this._compressing = false
    }
  }

  saveBackup(backupPath: string): void {
    mkdirSync(path.dirname(path.resolve(backupPath)), { recursive: true })
    writeFileSync(
      backupPath,
      JSON.stringify(
        {
          primary: this.messages,
          pinned_items: this.pinned,
          tree_nodes: this.treeNodes,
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

  private persistTreeNode(node: MemoryTreeNode): void {
    if (!this.db) return
    this.db
      .prepare(
        `INSERT INTO short_term_tree_nodes
         (id, level, span_start, span_end, msg_count, summary, raw_available)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.id,
        node.level,
        node.span_start,
        node.span_end,
        node.msg_count,
        node.summary,
        node.raw_available ? 1 : 0,
      )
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
