import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import {
  type Bubble,
  type BubbleArtifact,
  type BubbleContextMode,
  type BubbleTokenUsage,
  emptyBubbleTokenUsage,
  normalizeBubbleArtifacts,
  normalizeBubbleContextFiles,
  normalizeBubbleOutputSchema,
} from './bubble.js'
import { normalizeBubbleWorkspaceMode, type BubbleWorkspaceMode } from './bubbleWorkspace.js'

export const BUBBLE_INDEX_FILENAME = 'bubble_index.json'
export const BUBBLE_INDEX_VERSION = 3
/** Version 2 indexes predate the token-usage and activity fields. */
const LEGACY_BUBBLE_INDEX_VERSION = 2

const TERMINAL_STATUSES = new Set(['done', 'error', 'cancelled', 'timeout', 'interrupted'])
const TAIL_READ_BYTES = 16 * 1024

export interface CompletedBubbleSummary {
  id: string
  log_id: string
  mode: string
  goal: string
  status: string
  provider: string
  model: string
  cycles_used: number
  max_cycles: number
  participant_id: string
  conversation_id: string
  handoff_transparency: boolean
  resume_count: number
  palaces: string[]
  context_mode: BubbleContextMode
  context_files: string[]
  output_schema: Record<string, unknown> | null
  artifacts: BubbleArtifact[]
  parent_id: string | null
  root_id: string
  depth: number
  workspace_mode: BubbleWorkspaceMode
  workspace_path: string
  workspace_branch: string
  workspace_diff_stat: string
  created_at: string
  finished_at: string
  elapsed_seconds: number
  result: string
  error: string
  token_usage: BubbleTokenUsage
  activity: string
  last_activity: string
}

function normalizeActivity(raw: unknown, fallback = 'idle'): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value || fallback
}

function normalizeParentId(raw: unknown): string | null {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value || null
}

function normalizeRootId(raw: unknown, id: string): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value || id
}

function normalizeDepth(raw: unknown): number {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 1
}

function normalizeWorkspaceText(raw: unknown): string {
  return typeof raw === 'string' ? raw : ''
}

function normalizeTokenUsage(raw: unknown): BubbleTokenUsage {
  const usage = emptyBubbleTokenUsage()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return usage
  const rec = raw as Record<string, unknown>
  const count = (value: unknown): number => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
  }
  usage.input_tokens = count(rec['input_tokens'])
  usage.output_tokens = count(rec['output_tokens'])
  usage.cached_tokens = count(rec['cached_tokens'])
  usage.reasoning_tokens = Math.min(usage.output_tokens, count(rec['reasoning_tokens']))
  return usage
}

function normalizeCompletedBubbleSummary(record: Record<string, unknown>): CompletedBubbleSummary {
  const activity = normalizeActivity(record['activity'])
  const freshStart = record['fresh_start'] === true
  const rawMode = typeof record['context_mode'] === 'string' ? record['context_mode'] : ''
  const contextMode: BubbleContextMode =
    rawMode === 'full' || rawMode === 'participant' || rawMode === 'fresh'
      ? rawMode
      : freshStart
        ? 'fresh'
        : 'full'
  return {
    ...(record as unknown as CompletedBubbleSummary),
    palaces: Array.isArray(record['palaces']) ? record['palaces'].map((v) => String(v)) : [],
    context_mode: contextMode,
    context_files: normalizeBubbleContextFiles(record['context_files']),
    output_schema: normalizeBubbleOutputSchema(record['output_schema']),
    artifacts: normalizeBubbleArtifacts(record['artifacts']),
    parent_id: normalizeParentId(record['parent_id']),
    root_id: normalizeRootId(record['root_id'], String(record['id'] ?? '')),
    depth: normalizeDepth(record['depth']),
    workspace_mode: normalizeBubbleWorkspaceMode(record['workspace_mode']),
    workspace_path: normalizeWorkspaceText(record['workspace_path']),
    workspace_branch: normalizeWorkspaceText(record['workspace_branch']),
    workspace_diff_stat: normalizeWorkspaceText(record['workspace_diff_stat']),
    token_usage: normalizeTokenUsage(record['token_usage']),
    activity,
    last_activity: normalizeActivity(record['last_activity'], activity),
  }
}

export function bubbleToDict(bubble: Bubble): Record<string, unknown> {
  return {
    id: bubble.id,
    goal: bubble.goal,
    status: bubble.status,
    provider: bubble.provider,
    model: bubble.model,
    thinking: bubble.thinking,
    thinking_effort: bubble.thinking_effort,
    timeout_seconds: bubble.timeout_seconds,
    max_input_tokens: bubble.max_input_tokens,
    stop_reason: bubble.stop_reason,
    cycles_used: bubble.cycles_used,
    max_cycles: bubble.max_cycles,
    participant_id: bubble.participant_id,
    conversation_id: bubble.conversation_id,
    handoff_transparency: bubble.handoff_transparency,
    resume_count: bubble.resume_count,
    fresh_start: bubble.fresh_start,
    context_mode: bubble.context_mode,
    context_files: [...bubble.context_files],
    output_schema: bubble.output_schema ? { ...bubble.output_schema } : null,
    artifacts: normalizeBubbleArtifacts(bubble.artifacts),
    parent_id: bubble.parent_id,
    root_id: bubble.root_id,
    depth: bubble.depth,
    workspace_mode: bubble.workspace_mode,
    workspace_path: bubble.workspace_path,
    workspace_branch: bubble.workspace_branch,
    workspace_diff_stat: bubble.workspace_diff_stat,
    palaces: bubble.palaces,
    created_at: bubble.created_at.toISOString(),
    finished_at: bubble.finished_at ? bubble.finished_at.toISOString() : null,
    elapsed_seconds: bubble.elapsedSeconds(),
    token_usage: { ...bubble.token_usage },
    activity: bubble.activity,
    last_activity: bubble.last_activity,
    result: bubble.result,
    error: bubble.error,
  }
}

export function bubbleToSnapshotEvent(bubble: Bubble): Record<string, unknown> {
  return {
    type: 'bubble_snapshot',
    status: bubble.status,
    goal: bubble.goal,
    result: bubble.result,
    error: bubble.error,
    participant_id: bubble.participant_id,
    conversation_id: bubble.conversation_id,
    handoff_transparency: bubble.handoff_transparency,
    resume_count: bubble.resume_count,
    context_mode: bubble.context_mode,
    context_files: [...bubble.context_files],
    output_schema: bubble.output_schema ? { ...bubble.output_schema } : null,
    artifacts: normalizeBubbleArtifacts(bubble.artifacts),
    parent_id: bubble.parent_id,
    root_id: bubble.root_id,
    depth: bubble.depth,
    workspace_mode: bubble.workspace_mode,
    workspace_path: bubble.workspace_path,
    workspace_branch: bubble.workspace_branch,
    workspace_diff_stat: bubble.workspace_diff_stat,
    token_usage: { ...bubble.token_usage },
    activity: bubble.activity,
    last_activity: bubble.last_activity,
    stop_reason: bubble.stop_reason,
    content:
      bubble.status === 'running' || bubble.status === 'waiting'
        ? tr('api.admin.detail_log_pending')
        : tr('api.admin.detail_log_unavailable'),
    ts: bubble.created_at.toISOString(),
  }
}

export function buildCompletedBubbleSummary(
  bubble: Bubble,
  logPath: string,
): CompletedBubbleSummary {
  const logId = path.basename(logPath, path.extname(logPath))
  const mode = logId.startsWith(`${bubble.id}_`) ? logId.slice(bubble.id.length + 1) : bubble.mode
  const finishedAt = bubble.finished_at ?? new Date()
  return {
    id: bubble.id,
    log_id: logId,
    mode,
    goal: bubble.goal,
    status: bubble.status,
    provider: bubble.provider,
    model: bubble.model,
    cycles_used: bubble.cycles_used,
    max_cycles: bubble.max_cycles,
    participant_id: bubble.participant_id,
    conversation_id: bubble.conversation_id,
    handoff_transparency: bubble.handoff_transparency,
    resume_count: bubble.resume_count,
    palaces: [...bubble.palaces],
    context_mode: bubble.context_mode,
    context_files: [...bubble.context_files],
    output_schema: bubble.output_schema ? { ...bubble.output_schema } : null,
    artifacts: normalizeBubbleArtifacts(bubble.artifacts),
    parent_id: bubble.parent_id,
    root_id: bubble.root_id,
    depth: bubble.depth,
    workspace_mode: bubble.workspace_mode,
    workspace_path: bubble.workspace_path,
    workspace_branch: bubble.workspace_branch,
    workspace_diff_stat: bubble.workspace_diff_stat,
    created_at: bubble.created_at.toISOString(),
    finished_at: finishedAt.toISOString(),
    elapsed_seconds: Math.max(0, (finishedAt.getTime() - bubble.created_at.getTime()) / 1000),
    result: bubble.result,
    error: bubble.error,
    token_usage: { ...bubble.token_usage },
    activity: bubble.activity,
    last_activity: bubble.last_activity,
  }
}

export function loadCompletedBubbleIndex(logsRoot: string): CompletedBubbleSummary[] | null {
  const indexPath = path.join(logsRoot, BUBBLE_INDEX_FILENAME)
  if (!existsSync(indexPath)) return null
  try {
    const payload = JSON.parse(readFileSync(indexPath, 'utf8')) as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    const rec = payload as Record<string, unknown>
    const version = rec['version']
    if (version !== BUBBLE_INDEX_VERSION && version !== LEGACY_BUBBLE_INDEX_VERSION) {
      return null
    }
    const records = rec['records']
    if (!records || typeof records !== 'object' || Array.isArray(records)) return null
    const loaded = Object.values(records as Record<string, unknown>)
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
      )
      .map(normalizeCompletedBubbleSummary)
    if (version === LEGACY_BUBBLE_INDEX_VERSION) {
      try {
        const migrated: Record<string, CompletedBubbleSummary> = {}
        for (const item of loaded) {
          if (item.log_id) migrated[item.log_id] = item
        }
        writeCompletedIndex(logsRoot, migrated)
      } catch {
        // The cache can be rebuilt on a later read; a read must not fail here.
      }
    }
    return loaded
  } catch {
    return null
  }
}

function writeCompletedIndex(
  logsRoot: string,
  records: Record<string, CompletedBubbleSummary>,
): void {
  mkdirSync(logsRoot, { recursive: true })
  const target = path.join(logsRoot, BUBBLE_INDEX_FILENAME)
  const tmp = path.join(logsRoot, `.${BUBBLE_INDEX_FILENAME}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(tmp, JSON.stringify({ version: BUBBLE_INDEX_VERSION, records }), 'utf8')
    renameSync(tmp, target)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export function upsertCompletedBubbleIndex(logsRoot: string, record: CompletedBubbleSummary): void {
  if (!record.log_id) return
  const existing = loadCompletedBubbleIndex(logsRoot) ?? []
  const byLogId: Record<string, CompletedBubbleSummary> = {}
  for (const item of existing) {
    if (item.log_id) byLogId[item.log_id] = item
  }
  byLogId[record.log_id] = record
  writeCompletedIndex(logsRoot, byLogId)
}

export function synchronizeCompletedBubbleIndex(
  logsRoot: string,
  logDir: string,
  discovered: CompletedBubbleSummary[],
): CompletedBubbleSummary[] {
  const present = new Set<string>()
  if (existsSync(logDir)) {
    for (const name of readdirSync(logDir)) {
      if (name.endsWith('.jsonl')) {
        present.add(name.slice(0, -'.jsonl'.length))
      }
    }
  }
  const existing = loadCompletedBubbleIndex(logsRoot) ?? []
  const byLogId: Record<string, CompletedBubbleSummary> = {}
  for (const item of existing) {
    if (item.log_id && present.has(item.log_id)) {
      byLogId[item.log_id] = item
    }
  }
  for (const item of discovered) {
    if (item.log_id && present.has(item.log_id)) {
      byLogId[item.log_id] = item
    }
  }
  writeCompletedIndex(logsRoot, byLogId)
  return Object.values(byLogId)
}

export function isTerminalBubbleLog(filePath: string): boolean {
  if (!existsSync(filePath)) return false
  try {
    const size = statSync(filePath).size
    if (size <= 0) return false
    const start = Math.max(0, size - TAIL_READ_BYTES)
    const len = size - start
    const buf = Buffer.alloc(len)
    const fd = openSync(filePath, 'r')
    try {
      readSync(fd, buf, 0, len, start)
    } finally {
      closeSync(fd)
    }
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i]?.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      if (!rec['__meta__']) return false
      return TERMINAL_STATUSES.has(String(rec['status'] ?? '').toLowerCase())
    }
  } catch {
    return false
  }
  return false
}

export function readBubbleLog(filePath: string): Array<Record<string, unknown>> {
  if (!existsSync(filePath)) return []
  try {
    const raw = readFileSync(filePath, 'utf8')
    const out: Array<Record<string, unknown>> = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push(parsed as Record<string, unknown>)
        }
      } catch {
        // skip malformed line
      }
    }
    return out
  } catch {
    return []
  }
}

export function readBubbleLogSummary(filePath: string): CompletedBubbleSummary | null {
  if (!existsSync(filePath)) return null
  let first: Record<string, unknown> | null = null
  let meta: Record<string, unknown> | null = null
  let llmProvider = ''
  let llmModel = ''
  let result = ''
  try {
    const raw = readFileSync(filePath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const entry = parsed as Record<string, unknown>
      if (!first) first = entry
      if (entry['__meta__']) meta = entry
      if (entry['type'] === 'llm_response') {
        llmProvider = llmProvider || String(entry['provider'] ?? '')
        llmModel = llmModel || String(entry['model'] ?? '')
      }
      if (entry['type'] === 'tool_call' && entry['name'] === 'bubble_done') {
        const args = entry['arguments']
        if (args && typeof args === 'object' && !Array.isArray(args)) {
          const recArgs = args as Record<string, unknown>
          if (!recArgs['checkpoint'] && recArgs['result'] !== undefined) {
            result = String(recArgs['result'])
          }
        }
      }
    }
  } catch {
    return null
  }
  if (!meta) return null
  const stem = path.basename(filePath, path.extname(filePath))
  const bubbleId = String(meta['id'] ?? stem)
  const mode = stem.startsWith(`${bubbleId}_`) ? stem.slice(bubbleId.length + 1) : ''
  const activity = normalizeActivity(meta['activity'])
  const rawMode = typeof meta['context_mode'] === 'string' ? meta['context_mode'] : ''
  const contextMode: BubbleContextMode =
    rawMode === 'full' || rawMode === 'participant' || rawMode === 'fresh'
      ? rawMode
      : meta['fresh_start'] === true
        ? 'fresh'
        : 'full'
  return {
    id: bubbleId,
    log_id: stem,
    mode,
    goal: String(meta['goal'] ?? tr('api.admin.goal_unrecorded')),
    status: String(meta['status'] ?? 'done'),
    provider: String(meta['provider'] ?? llmProvider),
    model: String(meta['model'] ?? llmModel),
    cycles_used: Number(meta['cycles_used'] ?? 0) || 0,
    max_cycles: Number(meta['max_cycles'] ?? 0) || 0,
    participant_id: String(meta['participant_id'] ?? ''),
    conversation_id: String(meta['conversation_id'] ?? ''),
    handoff_transparency: Boolean(meta['handoff_transparency']),
    resume_count: Number(meta['resume_count'] ?? 0) || 0,
    palaces: Array.isArray(meta['palaces']) ? meta['palaces'].map((v) => String(v)) : [],
    context_mode: contextMode,
    context_files: normalizeBubbleContextFiles(meta['context_files']),
    output_schema: normalizeBubbleOutputSchema(meta['output_schema']),
    artifacts: normalizeBubbleArtifacts(meta['artifacts']),
    parent_id: normalizeParentId(meta['parent_id']),
    root_id: normalizeRootId(meta['root_id'], bubbleId),
    depth: normalizeDepth(meta['depth']),
    workspace_mode: normalizeBubbleWorkspaceMode(meta['workspace_mode']),
    workspace_path: normalizeWorkspaceText(meta['workspace_path']),
    workspace_branch: normalizeWorkspaceText(meta['workspace_branch']),
    workspace_diff_stat: normalizeWorkspaceText(meta['workspace_diff_stat']),
    created_at: String((first ?? meta)['ts'] ?? ''),
    finished_at: String(meta['ts'] ?? ''),
    elapsed_seconds: Number(meta['elapsed_seconds'] ?? 0) || 0,
    result: String(meta['result'] ?? result),
    error: String(meta['error'] ?? ''),
    token_usage: normalizeTokenUsage(meta['token_usage']),
    activity,
    last_activity: normalizeActivity(meta['last_activity'], activity),
  }
}

export function completedBubbleSummaries(logDir: string): CompletedBubbleSummary[] {
  const indexRoot = path.dirname(logDir)
  const records = loadCompletedBubbleIndex(indexRoot)
  if (!existsSync(logDir)) {
    if (records && records.length > 0) {
      synchronizeCompletedBubbleIndex(indexRoot, logDir, [])
    }
    return []
  }

  const logPaths = new Map<string, string>()
  for (const name of readdirSync(logDir)) {
    if (name.endsWith('.jsonl')) {
      logPaths.set(name.slice(0, -'.jsonl'.length), path.join(logDir, name))
    }
  }

  const indexed = (records ?? []).filter((r) => Boolean(r.log_id && logPaths.has(r.log_id)))
  const indexedIds = new Set(indexed.map((r) => r.log_id))
  const recovered: CompletedBubbleSummary[] = []
  for (const [logId, filePath] of logPaths.entries()) {
    if (indexedIds.has(logId) || !isTerminalBubbleLog(filePath)) continue
    const summary = readBubbleLogSummary(filePath)
    if (summary) recovered.push(summary)
  }

  if (recovered.length > 0 || records === null || indexed.length !== records.length) {
    return synchronizeCompletedBubbleIndex(indexRoot, logDir, recovered)
  }
  return indexed
}
