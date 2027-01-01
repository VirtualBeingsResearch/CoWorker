import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { ToolCall } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { IncomingAttachment } from './incomingContent.js'
import { getLogger } from '../logger.js'

const log = getLogger('core.interactionLog')

export interface InteractionLogEntry extends Record<string, unknown> {
  seq: number
  ts: string
  type: string
}

export interface InteractionShardInfo {
  name: string
  filePath: string
  size: number
  seqMin: number
  seqMax: number
}

export interface InteractionSequenceSummary {
  first: number | null
  latest: number | null
  total: number
}

export interface InteractionPageResult {
  entries: InteractionLogEntry[]
  nextCursor: string | null
  hasMore: boolean
  scannedBytes: number
  sequence: InteractionSequenceSummary
}

interface ParsedCursor {
  p: string
  o: number
  s: number | null
}

const DEFAULT_PAGE_SCAN_BYTES = 16 * 1024 * 1024
const READ_BLOCK_BYTES = 64 * 1024

function parseLogLine(line: string): InteractionLogEntry | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const seq = typeof rec['seq'] === 'number' && Number.isInteger(rec['seq']) ? rec['seq'] : -1
    return {
      ...rec,
      seq,
      ts: String(rec['ts'] ?? ''),
      type: String(rec['type'] ?? 'unknown'),
    }
  } catch {
    return null
  }
}

function readTailLinesFromFile(filePath: string, maxLines: number): string[] {
  if (maxLines <= 0 || !existsSync(filePath)) return []
  const size = statSync(filePath).size
  if (size === 0) return []
  const fd = openSync(filePath, 'r')
  try {
    let pos = size
    let partial = Buffer.alloc(0)
    let lines: string[] = []
    while (pos > 0 && lines.length < maxLines) {
      const step = Math.min(READ_BLOCK_BYTES, pos)
      pos -= step
      const chunk = Buffer.alloc(step)
      readSync(fd, chunk, 0, step, pos)
      const combined = Buffer.concat([chunk, partial])
      const text = combined.toString('utf8')
      const parts = text.split('\n')
      if (pos > 0) {
        partial = Buffer.from(parts[0] ?? '', 'utf8')
        const complete = parts.slice(1).filter((l) => l.trim().length > 0)
        lines = complete.concat(lines)
      } else {
        partial = Buffer.alloc(0)
        const complete = parts.filter((l) => l.trim().length > 0)
        lines = complete.concat(lines)
      }
      if (lines.length > maxLines) {
        lines = lines.slice(-maxLines)
      }
    }
    return lines.slice(-maxLines)
  } finally {
    closeSync(fd)
  }
}

function readFirstAndLastSeq(filePath: string): { seqMin: number; seqMax: number } | null {
  if (!existsSync(filePath)) return null
  const size = statSync(filePath).size
  if (size === 0) return null
  const fd = openSync(filePath, 'r')
  try {
    const headLen = Math.min(size, 64 * 1024)
    const headBuf = Buffer.alloc(headLen)
    readSync(fd, headBuf, 0, headLen, 0)
    let seqMin: number | null = null
    for (const line of headBuf.toString('utf8').split('\n')) {
      const entry = parseLogLine(line)
      if (entry && entry.seq >= 0) {
        seqMin = entry.seq
        break
      }
    }
    if (seqMin === null) return null

    const tailLines = readTailLinesFromFile(filePath, 16)
    let seqMax = seqMin
    for (let i = tailLines.length - 1; i >= 0; i -= 1) {
      const entry = parseLogLine(tailLines[i]!)
      if (entry && entry.seq >= 0) {
        seqMax = entry.seq
        break
      }
    }
    return { seqMin, seqMax }
  } finally {
    closeSync(fd)
  }
}

export function encodeInteractionCursor(cursor: ParsedCursor | null): string | null {
  if (!cursor) return null
  const raw = JSON.stringify(cursor)
  return Buffer.from(raw, 'utf8').toString('base64url')
}

export function decodeInteractionCursor(value: string | null | undefined): ParsedCursor | null {
  if (!value) return null
  if (value.length > 512) {
    throw new Error('Invalid interaction cursor')
  }
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw new Error('Invalid interaction cursor')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid interaction cursor')
  }
  const rec = payload as Record<string, unknown>
  const p = rec['p']
  const o = rec['o']
  const s = rec['s']
  if (
    typeof p !== 'string' ||
    !p ||
    path.basename(p) !== p ||
    typeof o !== 'number' ||
    !Number.isInteger(o) ||
    o < 0 ||
    (s !== null && s !== undefined && (typeof s !== 'number' || !Number.isInteger(s) || s < 0))
  ) {
    throw new Error('Invalid interaction cursor')
  }
  return { p, o, s: s ?? null }
}

/**
 * Append-only interaction logger with size-based shard rotation and synchronous
 * event tap, aligned with Python's `src/coworker/agent/interaction_log.py`.
 */
export class InteractionLogger {
  readonly filePath: string
  private readonly seqPath: string
  private readonly rotationBytes: number
  private seq: number
  private lastSystemPromptHash: string | null = null
  private readonly listeners = new Set<(entry: InteractionLogEntry) => void>()

  constructor(logPath: string, rotationBytes = 50 * 1024 * 1024) {
    this.filePath = path.resolve(logPath)
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    this.rotationBytes = Math.max(0, Math.trunc(rotationBytes))
    this.seqPath = `${this.filePath}.seq`
    this.seq = this.loadInitialSeq()
  }

  private loadInitialSeq(): number {
    if (existsSync(this.seqPath)) {
      try {
        const parsed = Number.parseInt(readFileSync(this.seqPath, 'utf8').trim(), 10)
        if (Number.isInteger(parsed) && parsed >= 0) return parsed
      } catch {
        // Fallback below
      }
    }
    const bounds = readFirstAndLastSeq(this.filePath)
    return bounds ? bounds.seqMax + 1 : 0
  }

  private persistSeq(): void {
    try {
      writeFileSync(this.seqPath, String(this.seq), 'utf8')
    } catch (err) {
      // Best-effort sidecar persistence
      log.warn(`Failed to persist interaction-log seq to ${this.seqPath}:`, err)
    }
  }

  lastSeq(): number {
    return this.seq
  }

  addListener(fn: (entry: InteractionLogEntry) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private nextArchivePath(): string {
    const dir = path.dirname(this.filePath)
    const ext = path.extname(this.filePath)
    const stem = path.basename(this.filePath, ext)
    const prefix = `${stem}-`
    let highest = 0
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix) || !name.endsWith(ext)) continue
        const mid = name.slice(prefix.length, name.length - ext.length)
        if (/^\d+$/.test(mid)) {
          highest = Math.max(highest, Number.parseInt(mid, 10))
        }
      }
    }
    const nextNum = String(highest + 1).padStart(6, '0')
    return path.join(dir, `${prefix}${nextNum}${ext}`)
  }

  private rotateBeforeWrite(incomingBytes: number): void {
    if (this.rotationBytes <= 0 || !existsSync(this.filePath)) return
    let size: number
    try {
      size = statSync(this.filePath).size
    } catch (err) {
      log.warn(`Failed to stat interaction log ${this.filePath} for rotation:`, err)
      return
    }
    if (size === 0 || size + incomingBytes <= this.rotationBytes) return
    const archivePath = this.nextArchivePath()
    try {
      renameSync(this.filePath, archivePath)
    } catch (err) {
      // Best-effort rotation
      log.warn(`Failed to rotate interaction log ${this.filePath} to ${archivePath}:`, err)
    }
  }

  private write(fields: Record<string, unknown>): InteractionLogEntry {
    const entry: InteractionLogEntry = {
      ...fields,
      seq: this.seq,
      ts: new Date().toISOString(),
      type: String(fields['type'] ?? 'unknown'),
    }
    this.seq += 1
    const line = `${JSON.stringify(entry)}\n`
    const byteLen = Buffer.byteLength(line, 'utf8')
    this.rotateBeforeWrite(byteLen)
    appendFileSync(this.filePath, line, 'utf8')
    this.persistSeq()

    for (const listener of this.listeners) {
      try {
        listener(entry)
      } catch (err) {
        // Listener errors must never affect logging
        log.warn('InteractionLogger listener raised, ignored:', err)
      }
    }
    return entry
  }

  logSystemPrompt(systemPrompt: string): void {
    const hash = createHash('md5').update(systemPrompt, 'utf8').digest('hex')
    if (hash === this.lastSystemPromptHash) return
    this.lastSystemPromptHash = hash
    this.write({ type: 'system_prompt', content: systemPrompt })
  }

  logThinkingStart(cycle: number, thinking?: boolean | null, thinkingEffort?: string | null): void {
    const entry: Record<string, unknown> = { type: 'thinking_start', cycle }
    if (typeof thinking === 'boolean') entry['thinking'] = thinking
    if (thinkingEffort) entry['thinking_effort'] = thinkingEffort
    this.write(entry)
  }

  logMessageTick(content: string): void {
    this.write({ type: 'message_tick', content })
  }

  logMessageIn(params: {
    participant_id: string
    content: string
    source: string
    attachments?: IncomingAttachment[]
    conversation_id?: string | null
  }): void {
    const entry: Record<string, unknown> = {
      type: 'message_in',
      participant_id: params.participant_id,
      source: params.source,
      content: params.content,
    }
    if (params.conversation_id) entry['conversation_id'] = params.conversation_id
    if (params.attachments && params.attachments.length > 0) {
      entry['files'] = params.attachments.map((a) => ({
        filename: a.filename,
        media_type: a.media_type,
        saved_path: a.saved_path ?? null,
      }))
    }
    this.write(entry)
  }

  logLlmResponse(params: {
    reasoning_content: string | null
    content: string
    tool_calls?: ToolCall[]
    stop_reason: string
    model: string
    usage: Record<string, number>
    provider?: string
    thinking?: boolean | null
    thinking_effort?: string | null
    duration_ms?: number | null
  }): void {
    const entry: Record<string, unknown> = {
      type: 'llm_response',
      provider: params.provider ?? 'unknown',
      model: params.model,
      reasoning_content: params.reasoning_content,
      content: params.content,
      tool_calls: (params.tool_calls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      })),
      stop_reason: params.stop_reason,
      usage: params.usage,
    }
    if (typeof params.thinking === 'boolean') entry['thinking'] = params.thinking
    if (params.thinking_effort) entry['thinking_effort'] = params.thinking_effort
    if (typeof params.duration_ms === 'number')
      entry['duration_ms'] = Math.max(0, params.duration_ms)
    this.write(entry)
  }

  logToolCall(
    id: string,
    name: string,
    args: Record<string, unknown>,
    activityKind?: 'explore' | 'communicate' | 'sleep',
  ): void {
    const entry: Record<string, unknown> = { type: 'tool_call', id, name, arguments: args }
    if (activityKind) entry['activity_kind'] = activityKind
    this.write(entry)
  }

  logToolResult(id: string, name: string, content: string, isError: boolean): void {
    this.write({ type: 'tool_result', id, name, content, is_error: isError })
  }

  logPalaceInjection(params: {
    palaces: string[]
    tags: string[]
    critical_skills: string[]
    related_skills: string[]
    recalled: Array<{
      id: string
      category: string
      content: string
      metadata?: Record<string, unknown>
    }>
  }): void {
    this.write({
      type: 'palace_injection',
      palaces: params.palaces,
      tags: params.tags,
      critical_skills: params.critical_skills,
      related_skills: params.related_skills,
      recalled: params.recalled.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        ...(m.metadata && Object.keys(m.metadata).length > 0 ? { extra: m.metadata } : {}),
      })),
    })
  }

  logSubconsciousSpawned(mode: string, bubbleId: string, goal: string): void {
    this.write({
      type: 'subconscious_spawned',
      mode,
      bubble_id: bubbleId,
      goal,
    })
  }

  logSubconsciousDone(params: {
    mode: string
    bubble_id: string
    result: string
    cycles: number
    elapsed_s: number
  }): void {
    this.write({
      type: 'subconscious_done',
      mode: params.mode,
      bubble_id: params.bubble_id,
      result: params.result.slice(0, 200),
      cycles_used: params.cycles,
      elapsed_s: Math.round(params.elapsed_s * 10) / 10,
    })
  }

  writeMeta(meta: Record<string, unknown>): InteractionLogEntry {
    return this.write({ ...meta, __meta__: true })
  }

  logAutoRecall(
    query: string,
    memories: Array<{
      id: string
      category: string
      content: string
      metadata?: Record<string, unknown>
    }>,
  ): void {
    this.write({
      type: 'auto_recall',
      query,
      memories: memories.map((m) => ({
        id: m.id,
        category: m.category,
        content: m.content,
        ...(m.metadata && Object.keys(m.metadata).length > 0 ? { extra: m.metadata } : {}),
      })),
    })
  }

  logMemoryCompression(params: {
    trigger: string
    mode: string
    storage: string
    messages_compressed: number
    duration_ms: number
    summary_calls?: number
    summary_tracked_calls?: number
    summary_input_tokens?: number
    summary_output_tokens?: number
    summary_cached_tokens?: number
    summary_reasoning_tokens?: number
    summary_reasoning_tracked_calls?: number
    summary_content_output_tokens?: number
  }): void {
    const nonneg = (n: number | undefined) =>
      typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
    const inp = nonneg(params.summary_input_tokens)
    const out = nonneg(params.summary_output_tokens)
    const reasoning = Math.min(out, nonneg(params.summary_reasoning_tokens))
    const contentOutput =
      params.summary_content_output_tokens === undefined
        ? Math.max(0, out - reasoning)
        : nonneg(params.summary_content_output_tokens)
    this.write({
      type: 'memory_compression',
      trigger: ['automatic', 'admin', 'tool'].includes(params.trigger) ? params.trigger : 'other',
      mode: ['incremental', 'full'].includes(params.mode) ? params.mode : 'unknown',
      storage: ['tree', 'legacy'].includes(params.storage) ? params.storage : 'unknown',
      messages_compressed: nonneg(params.messages_compressed),
      duration_ms: nonneg(params.duration_ms),
      summary_calls: nonneg(params.summary_calls),
      summary_tracked_calls: nonneg(params.summary_tracked_calls),
      summary_input_tokens: inp,
      summary_output_tokens: out,
      summary_reasoning_tokens: reasoning,
      summary_reasoning_tracked_calls: Math.min(
        nonneg(params.summary_calls),
        nonneg(params.summary_reasoning_tracked_calls),
      ),
      summary_content_output_tokens: contentOutput,
      summary_cached_tokens: nonneg(params.summary_cached_tokens),
      summary_total_tokens: inp + out,
    })
  }

  /** Usage of a summary-model call (`log_summary_llm_response`). */
  logSummaryLlmResponse(params: {
    provider: string
    model: string
    usage: Record<string, number>
    contextHint?: string
    reasoningContent?: string | null
    thinking?: boolean | null
    thinkingEffort?: string | null
  }): void {
    const entry: Record<string, unknown> = {
      type: 'summary_llm_response',
      provider: params.provider,
      model: params.model,
      usage: params.usage,
    }
    if (params.contextHint) entry['context_hint'] = params.contextHint.slice(0, 200)
    const reasoning = reasoningText(params.reasoningContent)
    if (reasoning !== null) entry['reasoning_content'] = reasoning
    if (typeof params.thinking === 'boolean') entry['thinking'] = params.thinking
    if (params.thinkingEffort) entry['thinking_effort'] = params.thinkingEffort
    this.write(entry)
  }

  /** Usage of a vision-model call (`log_vision_llm_response`). */
  logVisionLlmResponse(params: {
    provider: string
    model: string
    usage: Record<string, number>
    label?: string
    reasoningContent?: string | null
    thinking?: boolean | null
    thinkingEffort?: string | null
  }): void {
    const entry: Record<string, unknown> = {
      type: 'vision_llm_response',
      provider: params.provider,
      model: params.model,
      usage: params.usage,
    }
    if (params.label) entry['label'] = params.label.slice(0, 200)
    const reasoning = reasoningText(params.reasoningContent)
    if (reasoning !== null) entry['reasoning_content'] = reasoning
    if (typeof params.thinking === 'boolean') entry['thinking'] = params.thinking
    if (params.thinkingEffort) entry['thinking_effort'] = params.thinkingEffort
    this.write(entry)
  }

  /** Usage of a long-term-memory extraction call (`log_long_term_llm_response`). */
  logLongTermLlmResponse(params: {
    provider: string
    model: string
    usage: Record<string, number>
    usageSource?: string
    operation?: string
    reasoningContent?: string | null
  }): void {
    const entry: Record<string, unknown> = {
      type: 'long_term_llm_response',
      provider: params.provider,
      model: params.model,
      usage: params.usage,
    }
    if (params.usageSource) entry['usage_source'] = params.usageSource.slice(0, 40)
    if (params.operation) entry['operation'] = params.operation.slice(0, 80)
    const reasoning = reasoningText(params.reasoningContent)
    if (reasoning !== null) entry['reasoning_content'] = reasoning
    this.write(entry)
  }

  logTaskReminder(
    tasks: Array<Record<string, unknown>>,
    source: 'cycle' | 'sleep_interrupt' | string,
  ): void {
    this.write({ type: 'task_reminder', source, tasks })
  }

  logPinReinjected(pins: Array<Record<string, unknown>>): void {
    this.write({ type: 'pin_reinjected', pins })
  }
}

/** Non-empty thinking text, or `null` when the provider returned none. */
function reasoningText(value: string | null | undefined): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * Reader over active `interactions.jsonl` and rotated `interactions-NNNNNN.jsonl` shards.
 */
export class InteractionLogStore {
  readonly logsDir: string
  readonly basename: string

  constructor(logsDir: string, basename = 'interactions') {
    this.logsDir = path.resolve(logsDir)
    this.basename = basename
  }

  manifest(): InteractionShardInfo[] {
    if (!existsSync(this.logsDir)) return []
    const activeName = `${this.basename}.jsonl`
    const archiveRegex = new RegExp(`^${this.basename}-(\\d+)\\.jsonl$`)
    const archives: Array<{ num: number; name: string; filePath: string }> = []
    let hasActive = false

    for (const name of readdirSync(this.logsDir)) {
      if (name === activeName) {
        hasActive = true
        continue
      }
      const m = archiveRegex.exec(name)
      if (m) {
        archives.push({
          num: Number.parseInt(m[1]!, 10),
          name,
          filePath: path.join(this.logsDir, name),
        })
      }
    }
    archives.sort((a, b) => b.num - a.num)

    const ordered = [
      ...(hasActive ? [{ name: activeName, filePath: path.join(this.logsDir, activeName) }] : []),
      ...archives.map((a) => ({ name: a.name, filePath: a.filePath })),
    ]

    const shards: InteractionShardInfo[] = []
    for (const item of ordered) {
      const bounds = readFirstAndLastSeq(item.filePath)
      if (!bounds) continue
      shards.push({
        name: item.name,
        filePath: item.filePath,
        size: statSync(item.filePath).size,
        seqMin: bounds.seqMin,
        seqMax: bounds.seqMax,
      })
    }
    return shards
  }

  sequenceSummary(): InteractionSequenceSummary {
    const shards = this.manifest()
    if (shards.length === 0) return { first: null, latest: null, total: 0 }
    let first = shards[0]!.seqMin
    let latest = shards[0]!.seqMax
    for (const s of shards) {
      if (s.seqMin < first) first = s.seqMin
      if (s.seqMax > latest) latest = s.seqMax
    }
    return { first, latest, total: latest + 1 }
  }

  readTail(maxLines: number): InteractionLogEntry[] {
    const shards = this.manifest()
    if (shards.length === 0 || maxLines <= 0) return []
    const collected: InteractionLogEntry[] = []
    // shards are newest-first; gather tail newest-first then slice chronologically
    for (const shard of shards) {
      const need = maxLines - collected.length
      if (need <= 0) break
      const rawLines = readTailLinesFromFile(shard.filePath, need)
      const parsed = rawLines.map(parseLogLine).filter((e): e is InteractionLogEntry => e !== null)
      collected.unshift(...parsed)
    }
    return collected.slice(-maxLines)
  }

  readRecentDays(days: number): InteractionLogEntry[] {
    if (days <= 0) return []
    const cutoff = Date.now() - days * 86_400_000
    const shards = this.manifest()
    const out: InteractionLogEntry[] = []
    for (let i = shards.length - 1; i >= 0; i -= 1) {
      const text = readFileSync(shards[i]!.filePath, 'utf8')
      for (const line of text.split('\n')) {
        const entry = parseLogLine(line)
        if (!entry) continue
        const ms = Date.parse(entry.ts)
        if (!Number.isFinite(ms) || ms >= cutoff) {
          out.push(entry)
        }
      }
    }
    return out
  }

  readBySeq(seq: number): InteractionLogEntry | null {
    if (!Number.isInteger(seq) || seq < 0) return null
    const shards = this.manifest()
    for (const shard of shards) {
      if (seq < shard.seqMin || seq > shard.seqMax) continue
      const text = readFileSync(shard.filePath, 'utf8')
      for (const line of text.split('\n')) {
        const entry = parseLogLine(line)
        if (entry && entry.seq === seq) return entry
      }
    }
    return null
  }

  earliestTimestamp(): string | null {
    const shards = this.manifest()
    for (let i = shards.length - 1; i >= 0; i -= 1) {
      const shard = shards[i]!
      try {
        const size = statSync(shard.filePath).size
        if (size === 0) continue
        const fd = openSync(shard.filePath, 'r')
        try {
          const headLen = Math.min(size, 64 * 1024)
          const buf = Buffer.alloc(headLen)
          readSync(fd, buf, 0, headLen, 0)
          for (const line of buf.toString('utf8').split('\n')) {
            const entry = parseLogLine(line)
            if (entry && entry.ts) return entry.ts
          }
        } finally {
          closeSync(fd)
        }
      } catch {
        // Ignore unreadable shard
      }
    }
    return null
  }

  readHistoryPage(options: {
    limit?: number
    cursor?: string | null
    eventType?: string
    q?: string
    seqStart?: number | null
    seqEnd?: number | null
    startTimeMs?: number | null
    endTimeMs?: number | null
    maxScanBytes?: number
  }): InteractionPageResult {
    const limit = Math.max(1, Math.min(200, options.limit ?? 100))
    const scanBudget = Math.max(1, options.maxScanBytes ?? DEFAULT_PAGE_SCAN_BYTES)
    const parsedCursor = decodeInteractionCursor(options.cursor)
    const selectedType = options.eventType?.trim() ?? ''
    const needle = options.q?.trim().toLowerCase() ?? ''
    const seqStart = options.seqStart ?? null
    const seqEnd = options.seqEnd ?? null
    const startTimeMs = options.startTimeMs ?? null
    const endTimeMs = options.endTimeMs ?? null

    const sequence = this.sequenceSummary()
    let shards = this.manifest()
    if (seqStart !== null) shards = shards.filter((s) => s.seqMax >= seqStart)
    if (seqEnd !== null) shards = shards.filter((s) => s.seqMin <= seqEnd)
    if (shards.length === 0) {
      return { entries: [], nextCursor: null, hasMore: false, scannedBytes: 0, sequence }
    }

    let startIndex = 0
    let startOffset: number | null = null
    let beforeSeq: number | null = null

    if (parsedCursor) {
      const exactIdx = shards.findIndex((s) => s.name === parsedCursor.p)
      if (
        exactIdx >= 0 &&
        (parsedCursor.s === null || parsedCursor.s >= shards[exactIdx]!.seqMin)
      ) {
        startIndex = exactIdx
        startOffset =
          parsedCursor.o <= shards[exactIdx]!.size ? parsedCursor.o : shards[exactIdx]!.size
        beforeSeq = parsedCursor.s
      } else if (parsedCursor.s !== null) {
        const byRange = shards.findIndex(
          (s) => s.seqMin <= parsedCursor.s! && parsedCursor.s! <= s.seqMax,
        )
        if (byRange >= 0) {
          startIndex = byRange
          startOffset =
            parsedCursor.o <= shards[byRange]!.size ? parsedCursor.o : shards[byRange]!.size
          beforeSeq = parsedCursor.s
        } else {
          const older = shards.findIndex((s) => s.seqMax < parsedCursor.s!)
          if (older < 0) {
            return { entries: [], nextCursor: null, hasMore: false, scannedBytes: 0, sequence }
          }
          startIndex = older
          beforeSeq = parsedCursor.s
        }
      } else {
        return { entries: [], nextCursor: null, hasMore: false, scannedBytes: 0, sequence }
      }
    }

    const entries: InteractionLogEntry[] = []
    let scannedBytes = 0

    for (let idx = startIndex; idx < shards.length; idx += 1) {
      const shard = shards[idx]!
      const endOffset = idx === startIndex && startOffset !== null ? startOffset : shard.size
      const { shardEntries, nextOffset, consumedSeq, scanned, exhausted } = readShardReverse(
        shard.filePath,
        {
          endOffset,
          limit: limit - entries.length,
          beforeSeq,
          maxScanBytes: Math.max(1, scanBudget - scannedBytes),
          minSeq: seqStart,
          maxSeq: seqEnd,
          match: (entry) => {
            if (startTimeMs !== null && endTimeMs !== null) {
              const ms = Date.parse(entry.ts)
              if (!Number.isFinite(ms) || ms < startTimeMs || ms > endTimeMs) return false
            }
            if (selectedType && entry.type !== selectedType) return false
            if (needle) {
              const hay = JSON.stringify(entry).toLowerCase()
              if (!hay.includes(needle)) return false
            }
            return true
          },
        },
      )

      entries.push(...shardEntries)
      scannedBytes += scanned
      if (consumedSeq !== null) beforeSeq = consumedSeq

      const stopped = entries.length >= limit || (scannedBytes >= scanBudget && !exhausted)
      if (stopped) {
        if (!exhausted && nextOffset !== null) {
          const cur = encodeInteractionCursor({ p: shard.name, o: nextOffset, s: beforeSeq })
          return { entries, nextCursor: cur, hasMore: true, scannedBytes, sequence }
        }
        const nextShard = shards[idx + 1]
        if (nextShard) {
          const cur = encodeInteractionCursor({
            p: nextShard.name,
            o: nextShard.size,
            s: beforeSeq,
          })
          return { entries, nextCursor: cur, hasMore: true, scannedBytes, sequence }
        }
        return { entries, nextCursor: null, hasMore: false, scannedBytes, sequence }
      }

      if (scannedBytes >= scanBudget && shards[idx + 1]) {
        const nextShard = shards[idx + 1]!
        const cur = encodeInteractionCursor({
          p: nextShard.name,
          o: nextShard.size,
          s: beforeSeq,
        })
        return { entries, nextCursor: cur, hasMore: true, scannedBytes, sequence }
      }
    }

    return { entries, nextCursor: null, hasMore: false, scannedBytes, sequence }
  }

  readAll(): InteractionLogEntry[] {
    const shards = this.manifest()
    const entries: InteractionLogEntry[] = []
    for (const shard of shards) {
      try {
        const text = readFileSync(shard.filePath, 'utf8')
        for (const line of text.split('\n')) {
          const entry = parseLogLine(line)
          if (entry) entries.push(entry)
        }
      } catch (err) {
        // Ignore unreadable shard
        log.warn(`Failed to stream log shard ${shard.filePath}:`, err)
      }
    }
    entries.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1
      return a.seq - b.seq
    })
    return entries
  }

  digestEntries(entries: InteractionLogEntry[]): string | null {
    const lines = entries
      .filter((e) => DIGEST_TYPES.has(e.type))
      .map((e) => formatDigestEntry(e))
      .filter((line) => line.length > 0)
    if (lines.length === 0) return null
    return lines.join('\n')
  }

  backfillChunks(
    options: {
      before?: string | null
      targetChars?: number
      maxChunks?: number
    } = {},
  ): InteractionLogEntry[][] {
    const targetChars = Math.max(1, Math.trunc(options.targetChars ?? 4000))
    const maxChunks = Math.max(1, Math.trunc(options.maxChunks ?? 64))
    const cutoff = options.before ?? null
    const conv = this.readAll().filter(
      (e) => DIGEST_TYPES.has(e.type) && (cutoff === null || e.ts < cutoff),
    )
    if (conv.length === 0) return []
    const sizes = conv.map((e) => formatDigestEntry(e).length || 1)
    const totalSize = sizes.reduce((acc, s) => acc + s, 0)
    const target = Math.max(targetChars, Math.floor(totalSize / maxChunks) + 1)
    const chunks: InteractionLogEntry[][] = []
    let cur: InteractionLogEntry[] = []
    let acc = 0
    for (let i = 0; i < conv.length; i += 1) {
      cur.push(conv[i]!)
      acc += sizes[i]!
      if (acc >= target) {
        chunks.push(cur)
        cur = []
        acc = 0
      }
    }
    if (cur.length > 0) chunks.push(cur)
    return chunks
  }
}

export const DIGEST_TYPES = new Set([
  'message_in',
  'message_tick',
  'llm_response',
  'tool_call',
  'tool_result',
  'task_reminder',
  'subconscious_done',
])

export const MAX_DIGEST_ENTRY_CHARS = 800

function truncateDigestText(value: unknown): string {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value)
  return s.length <= MAX_DIGEST_ENTRY_CHARS
    ? s
    : s.slice(0, MAX_DIGEST_ENTRY_CHARS) + tr('log_digest.truncated')
}

function formatDigestEntry(e: InteractionLogEntry): string {
  const t = e.type
  if (t === 'message_in') {
    return `[${String(e['participant_id'] ?? '?')}] ${truncateDigestText(e['content'] ?? '')}`
  }
  if (t === 'message_tick') {
    return `[tick] ${truncateDigestText(e['content'] ?? '')}`
  }
  if (t === 'llm_response') {
    const parts: string[] = []
    const content = typeof e['content'] === 'string' ? e['content'] : ''
    if (content) {
      parts.push(tr('log_digest.assistant', { content: truncateDigestText(content) }))
    }
    const calls = Array.isArray(e['tool_calls']) ? e['tool_calls'] : []
    for (const rawTc of calls) {
      if (!rawTc || typeof rawTc !== 'object') continue
      const tc = rawTc as Record<string, unknown>
      const argsJson = JSON.stringify(tc['arguments'] ?? {})
      parts.push(
        tr('log_digest.tool_call', {
          name: String(tc['name'] ?? '?'),
          arguments: truncateDigestText(argsJson),
        }),
      )
    }
    return parts.join('\n')
  }
  if (t === 'tool_call') {
    return tr('log_digest.tool_call_bare', { name: String(e['name'] ?? '?') })
  }
  if (t === 'tool_result') {
    const status = tr(e['is_error'] ? 'log_digest.error' : 'log_digest.result')
    return tr('log_digest.tool_result', {
      name: String(e['name'] ?? '?'),
      status,
      content: truncateDigestText(e['content'] ?? ''),
    })
  }
  if (t === 'task_reminder') {
    const count = Array.isArray(e['tasks']) ? e['tasks'].length : 0
    return tr('log_digest.task_reminder', { count })
  }
  if (t === 'subconscious_done') {
    return tr('log_digest.subconscious', {
      mode: String(e['mode'] ?? '?'),
      result: truncateDigestText(e['result'] ?? ''),
    })
  }
  return ''
}

function readShardReverse(
  filePath: string,
  opts: {
    endOffset: number
    limit: number
    beforeSeq: number | null
    maxScanBytes: number
    minSeq: number | null
    maxSeq: number | null
    match: (entry: InteractionLogEntry) => boolean
  },
): {
  shardEntries: InteractionLogEntry[]
  nextOffset: number | null
  consumedSeq: number | null
  scanned: number
  exhausted: boolean
} {
  if (!existsSync(filePath) || opts.endOffset <= 0 || opts.limit <= 0) {
    return {
      shardEntries: [],
      nextOffset: null,
      consumedSeq: opts.beforeSeq,
      scanned: 0,
      exhausted: true,
    }
  }

  const fd = openSync(filePath, 'r')
  const shardEntries: InteractionLogEntry[] = []
  let end = opts.endOffset
  let scanned = 0
  let consumedSeq = opts.beforeSeq
  let lastConsumedStart: number | null = null
  let carry = Buffer.alloc(0)

  try {
    while (end > 0) {
      const step = Math.min(READ_BLOCK_BYTES, end)
      const start = end - step
      const chunk = Buffer.alloc(step)
      readSync(fd, chunk, 0, step, start)
      scanned += step
      const combined = Buffer.concat([chunk, carry])

      // Compute exact byte offsets for newline-delimited slices within `combined`
      const positions: Array<{ offset: number; raw: Buffer }> = []
      let lineStartInCombined = 0
      for (let i = 0; i < combined.length; i += 1) {
        if (combined[i] === 0x0a) {
          positions.push({
            offset: start + lineStartInCombined,
            raw: combined.subarray(lineStartInCombined, i),
          })
          lineStartInCombined = i + 1
        }
      }
      positions.push({
        offset: start + lineStartInCombined,
        raw: combined.subarray(lineStartInCombined),
      })

      const firstComplete = start === 0 ? 0 : 1
      carry = start === 0 ? Buffer.alloc(0) : Buffer.from(positions[0]!.raw)

      for (let i = positions.length - 1; i >= firstComplete; i -= 1) {
        const { offset, raw } = positions[i]!
        lastConsumedStart = offset
        const entry = parseLogLine(raw.toString('utf8'))
        if (!entry) continue
        if (entry.seq >= 0 && (consumedSeq === null || entry.seq < consumedSeq)) {
          consumedSeq = entry.seq
        }
        if (opts.beforeSeq !== null && entry.seq >= opts.beforeSeq) continue
        if (opts.minSeq !== null && entry.seq >= 0 && entry.seq < opts.minSeq) {
          return { shardEntries, nextOffset: null, consumedSeq, scanned, exhausted: true }
        }
        if (opts.maxSeq !== null && entry.seq > opts.maxSeq) continue
        if (!opts.match(entry)) continue
        shardEntries.push(entry)
        if (opts.minSeq !== null && entry.seq === opts.minSeq) {
          return { shardEntries, nextOffset: null, consumedSeq, scanned, exhausted: true }
        }
        if (shardEntries.length >= opts.limit) {
          return {
            shardEntries,
            nextOffset: lastConsumedStart,
            consumedSeq,
            scanned,
            exhausted: false,
          }
        }
      }

      end = start
      if (scanned >= opts.maxScanBytes && end > 0 && lastConsumedStart !== null) {
        return {
          shardEntries,
          nextOffset: lastConsumedStart,
          consumedSeq,
          scanned,
          exhausted: false,
        }
      }
    }
  } finally {
    closeSync(fd)
  }

  return { shardEntries, nextOffset: null, consumedSeq, scanned, exhausted: true }
}

const FEED_TYPES = new Set([
  'message_in',
  'thinking_start',
  'llm_response',
  'tool_call',
  'tool_result',
])

type ArgSpec = Array<[key: string, redact: boolean, maxLen: number]>

const ARG_SPECS: Record<string, ArgSpec> = {
  communicate: [
    ['participant_id', true, 40],
    ['conversation_id', false, 40],
    ['message', true, 80],
  ],
  get_skill: [['skill_name', false, 60]],
  read_file: [['path', false, 80]],
  write_file: [['path', false, 80]],
  list_directory: [['path', false, 80]],
  find_files: [
    ['pattern', false, 60],
    ['root', false, 60],
  ],
  grep_files: [
    ['pattern', false, 60],
    ['path', false, 60],
  ],
  search_web: [['query', true, 80]],
  fetch_url: [['url', false, 100]],
  query_memory: [
    ['query', true, 80],
    ['start', false, 40],
    ['end', false, 40],
  ],
  manage_memory: [
    ['action', false, 20],
    ['content', true, 60],
  ],
  execute_code: [['code', true, 80]],
  sleep: [['seconds', false, 10]],
  task_create: [['description', true, 80]],
  task_update: [
    ['task_id', false, 40],
    ['status', false, 20],
  ],
  set_alarm: [
    ['trigger_at', false, 40],
    ['message', true, 60],
  ],
  bubble_spawn: [['goal', true, 80]],
  switch_model: [['model_id', false, 40]],
}

function truncateFeedText(value: unknown, maxLen: number): string {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value)
  return s.length <= maxLen ? s : `${s.slice(0, maxLen)}…`
}

export interface LiveActivityState {
  isThinking: boolean
  activeToolCallId: string | null
}

export type InterruptedActivityEvent =
  { kind: 'thinking' } | { kind: 'tool_call'; id: string; name: string }

/**
 * Runtime live-feed event collector tapping `InteractionLogger` and feeding `/logs/stream` SSE,
 * aligned with Python's `src/coworker/agent/event_collector.py`.
 */
export class RuntimeEventCollector {
  private readonly subscribers = new Set<(ev: Record<string, unknown>) => void>()
  private liveActivityProvider: (() => LiveActivityState) | null = null

  constructor(
    private readonly logStore: InteractionLogStore,
    private readonly redact: (text: string) => string = (t) => t,
  ) {}

  setLiveActivityProvider(provider: (() => LiveActivityState) | null): void {
    this.liveActivityProvider = provider
  }

  private emit(ev: Record<string, unknown>): void {
    for (const fn of this.subscribers) {
      try {
        fn(ev)
      } catch {
        // Ignore slow/errored subscriber
      }
    }
  }

  notifyInterrupted(evt: InterruptedActivityEvent): void {
    const ts = new Date().toISOString()
    if (evt.kind === 'thinking') {
      this.emit({ ts, type: 'llm_response', content: '' })
      return
    }
    this.emit({
      ts,
      type: 'tool_result',
      id: evt.id,
      name: evt.name,
      is_error: evt.name !== 'sleep',
      content: '',
    })
  }

  subscribe(fn: (ev: Record<string, unknown>) => void): () => void {
    this.subscribers.add(fn)
    return () => {
      this.subscribers.delete(fn)
    }
  }

  subscriberCount(): number {
    return this.subscribers.size
  }

  onEntry = (entry: InteractionLogEntry): void => {
    const mapped = this.mapEntry(entry)
    if (!mapped) return
    this.emit(mapped)
  }

  recent(
    limit: number,
    days?: number | null,
    tailLines?: number | null,
  ): Array<Record<string, unknown>> {
    if (limit <= 0) return []
    let raw: InteractionLogEntry[]
    try {
      if (typeof tailLines === 'number' && tailLines >= 0) {
        raw = this.logStore.readTail(tailLines)
        if (typeof days === 'number' && days > 0) {
          const cutoff = Date.now() - days * 86_400_000
          raw = raw.filter((e) => {
            const ms = Date.parse(e.ts)
            return !Number.isFinite(ms) || ms >= cutoff
          })
        }
      } else if (typeof days === 'number') {
        raw = this.logStore.readRecentDays(days)
      } else {
        raw = this.logStore.readTail(2000)
      }
    } catch (err) {
      // Python answered with no history here; this runtime still hands the error on.
      const source =
        typeof tailLines === 'number' && tailLines >= 0
          ? `read_tail(${tailLines})`
          : typeof days === 'number'
            ? `read_recent_days(${days})`
            : 'read_tail(2000)'
      log.warn(`RuntimeEventCollector.recent ${source} failed:`, err)
      throw err
    }

    const mapped: Array<Record<string, unknown>> = []
    for (const entry of raw) {
      const ev = this.mapEntry(entry)
      if (ev) mapped.push(ev)
    }
    const out = mapped.slice(-limit)
    if (!this.liveActivityProvider || out.length === 0) {
      return out
    }

    const live = this.liveActivityProvider()
    let lastThinkIdx = -1
    let lastLlmIdx = -1
    const resolvedToolIds = new Set<string>()
    for (let i = 0; i < out.length; i += 1) {
      const ev = out[i]!
      if (ev['type'] === 'thinking_start') lastThinkIdx = i
      else if (ev['type'] === 'llm_response') lastLlmIdx = i
      else if (ev['type'] === 'tool_result' && typeof ev['id'] === 'string' && ev['id']) {
        resolvedToolIds.add(ev['id'])
      }
    }

    const settled: Array<Record<string, unknown>> = []
    if (
      lastThinkIdx !== -1 &&
      (lastLlmIdx === -1 || lastLlmIdx < lastThinkIdx) &&
      !live.isThinking
    ) {
      settled.push({
        ts: String(out[lastThinkIdx]!['ts'] ?? new Date().toISOString()),
        type: 'llm_response',
        content: '',
      })
    }
    for (const ev of out) {
      if (ev['type'] !== 'tool_call') continue
      const id = typeof ev['id'] === 'string' ? ev['id'] : ''
      if (!id || resolvedToolIds.has(id) || id === live.activeToolCallId) continue
      resolvedToolIds.add(id)
      const name = String(ev['name'] ?? '')
      settled.push({
        ts: String(ev['ts'] ?? new Date().toISOString()),
        type: 'tool_result',
        id,
        name,
        is_error: name !== 'sleep',
        content: '',
      })
    }

    return settled.length > 0 ? [...out, ...settled] : out
  }

  mapEntry(entry: InteractionLogEntry): Record<string, unknown> | null {
    const t = entry.type
    if (!FEED_TYPES.has(t)) return null
    const base: Record<string, unknown> = {
      seq: entry.seq,
      ts: entry.ts,
      type: t,
    }

    if (t === 'message_in') {
      base['participant_id'] = this.redact(String(entry['participant_id'] ?? ''))
      if (entry['conversation_id']) base['conversation_id'] = String(entry['conversation_id'])
      base['source'] = entry['source'] ?? null
      base['content'] = this.redact(truncateFeedText(entry['content'], 80))
      return base
    }

    if (t === 'thinking_start') {
      base['cycle'] = entry['cycle'] ?? 0
      if ('thinking' in entry) base['thinking'] = Boolean(entry['thinking'])
      if (entry['thinking_effort']) base['thinking_effort'] = String(entry['thinking_effort'])
      return base
    }

    if (t === 'llm_response') {
      base['content'] = this.redact(truncateFeedText(entry['content'], 120))
      if ('thinking' in entry) base['thinking'] = Boolean(entry['thinking'])
      if (entry['thinking_effort']) base['thinking_effort'] = String(entry['thinking_effort'])
      return base
    }

    if (t === 'tool_call') {
      base['id'] = entry['id'] ?? ''
      const name = String(entry['name'] ?? '')
      base['name'] = name
      const activityKind = entry['activity_kind']
      if (
        activityKind === 'explore' ||
        activityKind === 'communicate' ||
        activityKind === 'sleep'
      ) {
        base['activity_kind'] = activityKind
      }
      const spec = ARG_SPECS[name]
      const args = entry['arguments']
      if (spec && args && typeof args === 'object' && !Array.isArray(args)) {
        const rec: Record<string, unknown> = {}
        for (const [k, doRedact, maxLen] of spec) {
          const val = (args as Record<string, unknown>)[k]
          if (val === undefined || val === null || val === '') continue
          const txt = truncateFeedText(val, maxLen)
          rec[k] = doRedact ? this.redact(txt) : txt
        }
        base['arguments'] = rec
      }
      return base
    }

    if (t === 'tool_result') {
      base['id'] = entry['id'] ?? ''
      base['name'] = entry['name'] ?? ''
      base['is_error'] = Boolean(entry['is_error'])
      base['content'] = this.redact(truncateFeedText(entry['content'], 100))
      return base
    }

    return null
  }
}
