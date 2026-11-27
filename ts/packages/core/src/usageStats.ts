import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ModelPriceSpec } from './config.js'

const DEFAULT_SCOPES = ['main', 'bubble', 'summary', 'vision', 'mem0'] as const

export interface SkillUsageStats {
  explicit_attempts: number
  explicit_successes: number
  explicit_errors: number
  explicit_incomplete: number
  automatic_loads: number
}

export interface UsageModelStats {
  llm_calls: number
  tracked_calls: number
  exact_calls: number
  untracked_calls: number
  estimated_calls: number
  tracking_coverage: number | null
  exact_coverage: number | null
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  content_output_tokens: number
  reasoning_tracked_calls: number
  reasoning_tracking_coverage: number | null
  reasoning_output_share: number | null
  total_tokens: number
  avg_tokens_per_call: number | null
  avg_reasoning_tokens_per_call: number | null
  cache_rate: number | null
  thinking_calls: number
  thinking_seconds: number
  avg_thinking_seconds: number | null
}

export interface UsageBucketSummary extends UsageModelStats {
  estimated_costs: Record<string, number>
  priced_tokens: number
  unpriced_tokens: number
  pricing_coverage: number | null
  tool_calls: number
  tool_successes: number
  tool_errors: number
  tool_incomplete: number
  tool_success_rate: number | null
  skill_load_attempts: number
  skill_load_successes: number
  skill_load_errors: number
  skill_load_incomplete: number
  automatic_skill_loads: number
  bubble_runs: number
  bubble_done: number
  bubble_errors: number
  bubble_timeouts: number
  bubble_cancelled: number
  bubble_cycles: number
  bubble_elapsed_seconds: number
  avg_bubble_cycles: number | null
  avg_bubble_seconds: number | null
  bubble_resumes: number
  bubble_max_cycles_reached: number
  memory_compressions: number
  messages_compressed: number
  memory_compression_duration_ms: number
  avg_memory_compression_duration_ms: number | null
  memory_compression_summary_calls: number
  memory_compression_summary_tracked_calls: number
  memory_compression_summary_untracked_calls: number
  memory_compression_summary_tracking_coverage: number | null
  memory_compression_input_tokens: number
  memory_compression_output_tokens: number
  memory_compression_reasoning_tokens: number
  memory_compression_content_output_tokens: number
  memory_compression_reasoning_compressions: number
  memory_compression_reasoning_coverage: number | null
  memory_compression_cached_tokens: number
  memory_compression_total_tokens: number
  avg_memory_compression_content_tokens: number | null
  avg_memory_compression_reasoning_tokens: number | null
  memory_compression_triggers: Record<'automatic' | 'admin' | 'tool' | 'other', number>
  last_memory_compression_at: string | null
  by_model: Record<string, UsageModelStats>
  by_provider_model: Record<
    string,
    UsageModelStats & {
      provider: string
      model: string
      currency: string | null
      estimated_cost: number | null
    }
  >
  tools: Record<string, number>
  tool_outcomes: Record<
    string,
    {
      calls: number
      successes: number
      errors: number
      incomplete: number
      success_rate: number | null
    }
  >
  skills: Record<string, SkillUsageStats>
}

export interface UsageWindowSummary extends UsageBucketSummary {
  by_scope: Record<string, UsageBucketSummary>
}

export interface DailyUsageBucket extends UsageWindowSummary {
  date: string
}

export interface IntradayUsageBucket extends UsageWindowSummary {
  start_time: string
  end_time: string
}

export interface UsageDateRangeReport {
  start_date: string
  end_date: string
  previous_start_date: string
  previous_end_date: string
  stats: UsageWindowSummary
  previous: UsageWindowSummary
  daily: DailyUsageBucket[]
  intraday?: IntradayUsageBucket[]
}

export interface UsageStatsReport {
  today: UsageWindowSummary
  last_7_days: UsageWindowSummary
  last_30_days: UsageWindowSummary
  lifetime: UsageWindowSummary
  previous: {
    today: UsageWindowSummary
    last_7_days: UsageWindowSummary
    last_30_days: UsageWindowSummary
  }
  daily: DailyUsageBucket[]
  today_intraday: IntradayUsageBucket[]
  selected_range?: UsageDateRangeReport
  generated_at: string
  tracking_since: string | null
  compression_tracking_since: string | null
}

interface LlmRow {
  timestamp: string
  scope: string
  provider: string
  model: string
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  duration_ms: number
}

interface ToolRow {
  timestamp: string
  tool_name: string
  is_error: number
  scope: string
}

interface BubbleRow {
  timestamp: string
  scope: string
  status: string
  cycles: number
  elapsed_seconds: number
  resumed: number
  max_cycles_reached: number
}

interface CompressionRow {
  timestamp: string
  trigger: string
  messages_compressed: number
  duration_ms: number
  summary_calls: number
  summary_input_tokens: number
  summary_output_tokens: number
  summary_reasoning_tokens: number
  summary_cached_tokens: number
}

interface SkillRow {
  timestamp: string
  skill_name: string
  mode: string
  is_error: number
  scope: string
}

interface MutableModelStats extends UsageModelStats {
  reasoningTrackedOutputTokens: number
  thinkingMs: number
}

export function localDateKey(date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function parseUsageDateKey(raw: string): string | null {
  const trimmed = raw.trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (!match) return null
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  const dt = new Date(y, m - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return null
  }
  return trimmed
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number)
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays))
  return dt.toISOString().slice(0, 10)
}

function diffDaysInclusive(startKey: string, endKey: string): number {
  const [sy, sm, sd] = startKey.split('-').map(Number)
  const [ey, em, ed] = endKey.split('-').map(Number)
  const startUtc = Date.UTC(sy!, sm! - 1, sd!)
  const endUtc = Date.UTC(ey!, em! - 1, ed!)
  return Math.max(1, Math.round((endUtc - startUtc) / 86_400_000) + 1)
}

function localDayBoundsIso(dateKey: string): { startIso: string; endIso: string } {
  const [y, m, d] = dateKey.split('-').map(Number)
  return {
    startIso: new Date(y!, m! - 1, d!, 0, 0, 0, 0).toISOString(),
    endIso: new Date(y!, m! - 1, d! + 1, 0, 0, 0, 0).toISOString(),
  }
}

function localHourBoundsIso(
  dateKey: string,
  hour: number,
): { startTime: string; endTime: string; startIso: string; endIso: string } {
  const [y, m, d] = dateKey.split('-').map(Number)
  const start = new Date(y!, m! - 1, d!, hour, 0, 0, 0)
  const next = new Date(y!, m! - 1, d!, hour + 1, 0, 0, 0)
  const end = new Date(next.getTime() - 1)
  return {
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    startIso: start.toISOString(),
    endIso: next.toISOString(),
  }
}

function createEmptyMutableModelStats(): MutableModelStats {
  return {
    llm_calls: 0,
    tracked_calls: 0,
    exact_calls: 0,
    untracked_calls: 0,
    estimated_calls: 0,
    tracking_coverage: null,
    exact_coverage: null,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    reasoning_tokens: 0,
    content_output_tokens: 0,
    reasoning_tracked_calls: 0,
    reasoning_tracking_coverage: null,
    reasoning_output_share: null,
    total_tokens: 0,
    avg_tokens_per_call: null,
    avg_reasoning_tokens_per_call: null,
    cache_rate: null,
    thinking_calls: 0,
    thinking_seconds: 0,
    avg_thinking_seconds: null,
    reasoningTrackedOutputTokens: 0,
    thinkingMs: 0,
  }
}

function addLlmToMutableStats(target: MutableModelStats, row: LlmRow): void {
  target.llm_calls += 1
  if (row.input_tokens > 0 || row.output_tokens > 0) {
    target.tracked_calls += 1
    target.exact_calls += 1
  }
  target.input_tokens += row.input_tokens
  target.output_tokens += row.output_tokens
  target.cached_tokens += row.cached_tokens
  target.reasoning_tokens += row.reasoning_tokens
  if (row.reasoning_tokens > 0) {
    target.reasoning_tracked_calls += 1
    target.reasoningTrackedOutputTokens += row.output_tokens
  }
  if (row.duration_ms > 0 || row.reasoning_tokens > 0) {
    target.thinking_calls += 1
    target.thinkingMs += Math.max(0, row.duration_ms)
  }
}

function finalizeModelStats(src: MutableModelStats): UsageModelStats {
  const total = src.input_tokens + src.output_tokens
  const untracked = Math.max(0, src.llm_calls - src.tracked_calls)
  const thinkingSeconds = Number((src.thinkingMs / 1000).toFixed(3))
  return {
    llm_calls: src.llm_calls,
    tracked_calls: src.tracked_calls,
    exact_calls: src.exact_calls,
    untracked_calls: untracked,
    estimated_calls: src.estimated_calls,
    tracking_coverage: src.llm_calls > 0 ? src.tracked_calls / src.llm_calls : null,
    exact_coverage: src.llm_calls > 0 ? src.exact_calls / src.llm_calls : null,
    input_tokens: src.input_tokens,
    output_tokens: src.output_tokens,
    cached_tokens: src.cached_tokens,
    reasoning_tokens: src.reasoning_tokens,
    content_output_tokens: Math.max(0, src.output_tokens - src.reasoning_tokens),
    reasoning_tracked_calls: src.reasoning_tracked_calls,
    reasoning_tracking_coverage:
      src.tracked_calls > 0 ? src.reasoning_tracked_calls / src.tracked_calls : null,
    reasoning_output_share:
      src.reasoningTrackedOutputTokens > 0
        ? src.reasoning_tokens / src.reasoningTrackedOutputTokens
        : null,
    total_tokens: total,
    avg_tokens_per_call: src.tracked_calls > 0 ? total / src.tracked_calls : null,
    avg_reasoning_tokens_per_call:
      src.reasoning_tracked_calls > 0
        ? src.reasoning_tokens / src.reasoning_tracked_calls
        : null,
    cache_rate: src.input_tokens > 0 ? src.cached_tokens / src.input_tokens : null,
    thinking_calls: src.thinking_calls,
    thinking_seconds: thinkingSeconds,
    avg_thinking_seconds:
      src.thinking_calls > 0 ? Number((thinkingSeconds / src.thinking_calls).toFixed(3)) : null,
  }
}

export function applyPricingToWindow<
  T extends Pick<UsageBucketSummary, 'by_provider_model' | 'input_tokens' | 'output_tokens'> & {
    estimated_costs: Record<string, number>
    priced_tokens: number
    unpriced_tokens: number
    pricing_coverage: number | null
  },
>(win: T, modelPrices: readonly ModelPriceSpec[]): T {
  const catalog = new Map<string, ModelPriceSpec>()
  for (const spec of modelPrices) {
    catalog.set(`${spec.provider}\0${spec.model}`, spec)
  }

  const estimatedCosts: Record<string, number> = {}
  let pricedTokens = 0
  let unpricedTokens = 0

  for (const [pmKey, entry] of Object.entries(win.by_provider_model)) {
    const slash = pmKey.indexOf('/')
    const provider = entry.provider || (slash >= 0 ? pmKey.slice(0, slash) : 'unknown')
    const model = entry.model || (slash >= 0 ? pmKey.slice(slash + 1) : 'unknown')
    const total = entry.input_tokens + entry.output_tokens
    const spec = catalog.get(`${provider}\0${model}`)
    if (!spec) {
      entry.currency = null
      entry.estimated_cost = null
      unpricedTokens += total
      continue
    }
    const cached = Math.min(entry.input_tokens, entry.cached_tokens)
    const uncached = Math.max(0, entry.input_tokens - cached)
    const cachedRate =
      spec.cached_input_per_million !== null && spec.cached_input_per_million !== undefined
        ? spec.cached_input_per_million
        : spec.input_per_million
    const cost =
      (uncached * spec.input_per_million +
        cached * cachedRate +
        entry.output_tokens * spec.output_per_million) /
      1_000_000
    entry.currency = spec.currency
    entry.estimated_cost = cost
    pricedTokens += total
    estimatedCosts[spec.currency] = (estimatedCosts[spec.currency] ?? 0) + cost
  }

  const totalTokens = win.input_tokens + win.output_tokens
  unpricedTokens += Math.max(0, totalTokens - pricedTokens - unpricedTokens)

  win.estimated_costs = Object.fromEntries(
    Object.entries(estimatedCosts).sort(([a], [b]) => a.localeCompare(b)),
  )
  win.priced_tokens = pricedTokens
  win.unpriced_tokens = unpricedTokens
  win.pricing_coverage = totalTokens > 0 ? pricedTokens / totalTokens : null
  return win
}

interface RawWindowRows {
  llmRows: LlmRow[]
  toolRows: ToolRow[]
  bubbleRows: BubbleRow[]
  compressionRows: CompressionRow[]
  skillRows: SkillRow[]
}

function summarizeBucketRows(
  rows: RawWindowRows,
  prices: readonly ModelPriceSpec[],
): UsageBucketSummary {
  const overall = createEmptyMutableModelStats()
  const byModel = new Map<string, MutableModelStats>()
  const byProviderModel = new Map<
    string,
    { stats: MutableModelStats; provider: string; model: string }
  >()

  for (const row of rows.llmRows) {
    addLlmToMutableStats(overall, row)

    const mStats = byModel.get(row.model) ?? createEmptyMutableModelStats()
    addLlmToMutableStats(mStats, row)
    byModel.set(row.model, mStats)

    const pmKey = `${row.provider}/${row.model}`
    const pm = byProviderModel.get(pmKey) ?? {
      stats: createEmptyMutableModelStats(),
      provider: row.provider,
      model: row.model,
    }
    addLlmToMutableStats(pm.stats, row)
    byProviderModel.set(pmKey, pm)
  }

  const overallFinal = finalizeModelStats(overall)
  const byModelObj: Record<string, UsageModelStats> = {}
  for (const [k, v] of byModel.entries()) byModelObj[k] = finalizeModelStats(v)
  const byPmObj: UsageBucketSummary['by_provider_model'] = {}
  for (const [k, v] of byProviderModel.entries()) {
    byPmObj[k] = {
      ...finalizeModelStats(v.stats),
      provider: v.provider,
      model: v.model,
      currency: null,
      estimated_cost: null,
    }
  }

  let toolCalls = 0
  let toolSuccesses = 0
  let toolErrors = 0
  const toolsCount: Record<string, number> = {}
  const toolOutcomes: UsageBucketSummary['tool_outcomes'] = {}

  for (const row of rows.toolRows) {
    toolCalls += 1
    const isErr = row.is_error !== 0
    if (isErr) toolErrors += 1
    else toolSuccesses += 1
    toolsCount[row.tool_name] = (toolsCount[row.tool_name] ?? 0) + 1
    const o = toolOutcomes[row.tool_name] ?? {
      calls: 0,
      successes: 0,
      errors: 0,
      incomplete: 0,
      success_rate: null,
    }
    o.calls += 1
    if (isErr) o.errors += 1
    else o.successes += 1
    o.success_rate = o.calls > 0 ? o.successes / o.calls : null
    toolOutcomes[row.tool_name] = o
  }

  let skillLoadAttempts = 0
  let skillLoadSuccesses = 0
  let skillLoadErrors = 0
  let automaticSkillLoads = 0
  const skills: Record<string, SkillUsageStats> = {}

  for (const row of rows.skillRows) {
    const s = skills[row.skill_name] ?? {
      explicit_attempts: 0,
      explicit_successes: 0,
      explicit_errors: 0,
      explicit_incomplete: 0,
      automatic_loads: 0,
    }
    if (row.mode === 'automatic') {
      automaticSkillLoads += 1
      s.automatic_loads += 1
    } else {
      skillLoadAttempts += 1
      s.explicit_attempts += 1
      if (row.is_error !== 0) {
        skillLoadErrors += 1
        s.explicit_errors += 1
      } else {
        skillLoadSuccesses += 1
        s.explicit_successes += 1
      }
    }
    skills[row.skill_name] = s
  }

  let bubbleRuns = 0
  let bubbleDone = 0
  let bubbleErrors = 0
  let bubbleTimeouts = 0
  let bubbleCancelled = 0
  let bubbleCycles = 0
  let bubbleElapsedSeconds = 0
  let bubbleResumes = 0
  let bubbleMaxCyclesReached = 0

  for (const row of rows.bubbleRows) {
    bubbleRuns += 1
    if (row.status === 'done') bubbleDone += 1
    else if (row.status === 'error') bubbleErrors += 1
    else if (row.status === 'timeout') bubbleTimeouts += 1
    else if (row.status === 'cancelled') bubbleCancelled += 1
    bubbleCycles += Math.max(0, row.cycles)
    bubbleElapsedSeconds += Math.max(0, row.elapsed_seconds)
    if (row.resumed !== 0) bubbleResumes += 1
    if (row.max_cycles_reached !== 0) bubbleMaxCyclesReached += 1
  }

  let memoryCompressions = 0
  let messagesCompressed = 0
  let compressionDurationMs = 0
  let summaryCalls = 0
  let summaryInputTokens = 0
  let summaryOutputTokens = 0
  let summaryReasoningTokens = 0
  let summaryCachedTokens = 0
  let reasoningCompressions = 0
  let lastCompressionAt: string | null = null
  const compressionTriggers: Record<'automatic' | 'admin' | 'tool' | 'other', number> = {
    automatic: 0,
    admin: 0,
    tool: 0,
    other: 0,
  }

  for (const row of rows.compressionRows) {
    memoryCompressions += 1
    messagesCompressed += Math.max(0, row.messages_compressed)
    compressionDurationMs += Math.max(0, row.duration_ms)
    summaryCalls += Math.max(0, row.summary_calls)
    summaryInputTokens += Math.max(0, row.summary_input_tokens)
    summaryOutputTokens += Math.max(0, row.summary_output_tokens)
    summaryReasoningTokens += Math.max(0, row.summary_reasoning_tokens)
    summaryCachedTokens += Math.max(0, row.summary_cached_tokens)
    if (row.summary_reasoning_tokens > 0) reasoningCompressions += 1
    const trig =
      row.trigger === 'automatic' || row.trigger === 'admin' || row.trigger === 'tool'
        ? row.trigger
        : 'other'
    compressionTriggers[trig] += 1
    if (!lastCompressionAt || row.timestamp > lastCompressionAt) {
      lastCompressionAt = row.timestamp
    }
  }

  const summaryTrackedCalls = summaryInputTokens > 0 || summaryOutputTokens > 0 ? summaryCalls : 0
  const summaryContentOutputTokens = Math.max(0, summaryOutputTokens - summaryReasoningTokens)
  const roundedBubbleElapsed = Number(bubbleElapsedSeconds.toFixed(3))

  const summary: UsageBucketSummary = {
    ...overallFinal,
    estimated_costs: {},
    priced_tokens: 0,
    unpriced_tokens: overallFinal.total_tokens,
    pricing_coverage: null,
    tool_calls: toolCalls,
    tool_successes: toolSuccesses,
    tool_errors: toolErrors,
    tool_incomplete: 0,
    tool_success_rate: toolCalls > 0 ? toolSuccesses / toolCalls : null,
    skill_load_attempts: skillLoadAttempts,
    skill_load_successes: skillLoadSuccesses,
    skill_load_errors: skillLoadErrors,
    skill_load_incomplete: Math.max(0, skillLoadAttempts - skillLoadSuccesses - skillLoadErrors),
    automatic_skill_loads: automaticSkillLoads,
    bubble_runs: bubbleRuns,
    bubble_done: bubbleDone,
    bubble_errors: bubbleErrors,
    bubble_timeouts: bubbleTimeouts,
    bubble_cancelled: bubbleCancelled,
    bubble_cycles: bubbleCycles,
    bubble_elapsed_seconds: roundedBubbleElapsed,
    avg_bubble_cycles: bubbleRuns > 0 ? bubbleCycles / bubbleRuns : null,
    avg_bubble_seconds: bubbleRuns > 0 ? roundedBubbleElapsed / bubbleRuns : null,
    bubble_resumes: bubbleResumes,
    bubble_max_cycles_reached: bubbleMaxCyclesReached,
    memory_compressions: memoryCompressions,
    messages_compressed: messagesCompressed,
    memory_compression_duration_ms: compressionDurationMs,
    avg_memory_compression_duration_ms:
      memoryCompressions > 0 ? compressionDurationMs / memoryCompressions : null,
    memory_compression_summary_calls: summaryCalls,
    memory_compression_summary_tracked_calls: summaryTrackedCalls,
    memory_compression_summary_untracked_calls: Math.max(0, summaryCalls - summaryTrackedCalls),
    memory_compression_summary_tracking_coverage:
      summaryCalls > 0 ? summaryTrackedCalls / summaryCalls : null,
    memory_compression_input_tokens: summaryInputTokens,
    memory_compression_output_tokens: summaryOutputTokens,
    memory_compression_reasoning_tokens: summaryReasoningTokens,
    memory_compression_content_output_tokens: summaryContentOutputTokens,
    memory_compression_reasoning_compressions: reasoningCompressions,
    memory_compression_reasoning_coverage:
      memoryCompressions > 0 ? reasoningCompressions / memoryCompressions : null,
    memory_compression_cached_tokens: summaryCachedTokens,
    memory_compression_total_tokens: summaryInputTokens + summaryOutputTokens,
    avg_memory_compression_content_tokens:
      memoryCompressions > 0 ? summaryContentOutputTokens / memoryCompressions : null,
    avg_memory_compression_reasoning_tokens:
      reasoningCompressions > 0 ? summaryReasoningTokens / reasoningCompressions : null,
    memory_compression_triggers: compressionTriggers,
    last_memory_compression_at: lastCompressionAt,
    by_model: byModelObj,
    by_provider_model: byPmObj,
    tools: toolsCount,
    tool_outcomes: toolOutcomes,
    skills,
  }

  return applyPricingToWindow(summary, prices)
}

function summarizeWindowRows(
  rows: RawWindowRows,
  prices: readonly ModelPriceSpec[],
): UsageWindowSummary {
  const overall = summarizeBucketRows(rows, prices)
  const scopeNames = new Set<string>(DEFAULT_SCOPES)
  const groupByScope = new Map<string, RawWindowRows>()

  const ensureScope = (rawScope: string): RawWindowRows => {
    const scope = rawScope.trim() || 'main'
    scopeNames.add(scope)
    let bucket = groupByScope.get(scope)
    if (!bucket) {
      bucket = { llmRows: [], toolRows: [], bubbleRows: [], compressionRows: [], skillRows: [] }
      groupByScope.set(scope, bucket)
    }
    return bucket
  }

  for (const name of DEFAULT_SCOPES) ensureScope(name)
  for (const r of rows.llmRows) ensureScope(r.scope).llmRows.push(r)
  for (const r of rows.toolRows) ensureScope(r.scope).toolRows.push(r)
  for (const r of rows.bubbleRows) ensureScope(r.scope).bubbleRows.push(r)
  for (const r of rows.skillRows) ensureScope(r.scope).skillRows.push(r)
  if (rows.compressionRows.length > 0) {
    ensureScope('summary').compressionRows.push(...rows.compressionRows)
  }

  const byScope: Record<string, UsageBucketSummary> = {}
  for (const scope of scopeNames) {
    const bucket = groupByScope.get(scope) ?? {
      llmRows: [],
      toolRows: [],
      bubbleRows: [],
      compressionRows: [],
      skillRows: [],
    }
    byScope[scope] = summarizeBucketRows(bucket, prices)
  }

  return {
    ...overall,
    by_scope: byScope,
  }
}

/**
 * Persistent SQLite-backed UsageStatsStore surviving restarts with genuine
 * time-windowed aggregations (`today`, `last_7_days`, `last_30_days`, `lifetime`,
 * `previous`, `daily`, `today_intraday`, `selected_range`, and `by_scope`).
 */
export class UsageStatsStore {
  private db: DatabaseSync
  readonly trackingSince: string
  private modelPrices: ModelPriceSpec[]

  constructor(dbPath = ':memory:', options: { modelPrices?: ModelPriceSpec[] } = {}) {
    this.modelPrices = [...(options.modelPrices ?? [])]
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS llm_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        scope TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_llm_usage_ts ON llm_usage_events (timestamp);
      CREATE TABLE IF NOT EXISTS tool_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        is_error INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'main'
      );
      CREATE INDEX IF NOT EXISTS idx_tool_usage_ts ON tool_usage_events (timestamp);
      CREATE TABLE IF NOT EXISTS bubble_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        cycles INTEGER NOT NULL DEFAULT 0,
        elapsed_seconds REAL NOT NULL DEFAULT 0,
        resumed INTEGER NOT NULL DEFAULT 0,
        max_cycles_reached INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_bubble_usage_ts ON bubble_usage_events (timestamp);
      CREATE TABLE IF NOT EXISTS compression_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        trigger TEXT NOT NULL,
        messages_compressed INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        summary_calls INTEGER NOT NULL DEFAULT 0,
        summary_input_tokens INTEGER NOT NULL DEFAULT 0,
        summary_output_tokens INTEGER NOT NULL DEFAULT 0,
        summary_reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        summary_cached_tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_compression_usage_ts ON compression_usage_events (timestamp);
      CREATE TABLE IF NOT EXISTS skill_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        mode TEXT NOT NULL,
        is_error INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'main'
      );
      CREATE INDEX IF NOT EXISTS idx_skill_usage_ts ON skill_usage_events (timestamp);
    `)
    // Zero-loss migration for existing tool_usage_events tables created before `scope` existed
    const toolCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(tool_usage_events)').all() as Array<{
          name: string
        }>
      ).map((col) => col.name),
    )
    if (!toolCols.has('scope')) {
      this.db.exec("ALTER TABLE tool_usage_events ADD COLUMN scope TEXT NOT NULL DEFAULT 'main'")
    }

    const earliest = this.db
      .prepare('SELECT MIN(timestamp) AS ts FROM llm_usage_events')
      .get() as { ts?: string | null } | undefined
    this.trackingSince = earliest?.ts ?? new Date().toISOString()
  }

  setModelPrices(prices: ModelPriceSpec[]): void {
    this.modelPrices = [...prices]
  }

  getModelPrices(): ModelPriceSpec[] {
    return [...this.modelPrices]
  }

  recordLlmCall(entry: {
    scope?: string
    provider: string
    model: string
    usage: Record<string, number>
    durationMs?: number
    timestamp?: string
  }): void {
    const ts = entry.timestamp ?? new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO llm_usage_events
         (timestamp, scope, provider, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        entry.scope || 'main',
        entry.provider || 'unknown',
        entry.model || 'unknown',
        Math.max(0, Math.trunc(entry.usage['input_tokens'] ?? 0)),
        Math.max(0, Math.trunc(entry.usage['output_tokens'] ?? 0)),
        Math.max(0, Math.trunc(entry.usage['cached_tokens'] ?? 0)),
        Math.max(0, Math.trunc(entry.usage['reasoning_tokens'] ?? 0)),
        Math.max(0, Math.trunc(entry.durationMs ?? 0)),
      )
  }

  recordToolCall(entry: {
    toolName: string
    isError: boolean
    scope?: string
    timestamp?: string
  }): void {
    const ts = entry.timestamp ?? new Date().toISOString()
    this.db
      .prepare(
        'INSERT INTO tool_usage_events (timestamp, tool_name, is_error, scope) VALUES (?, ?, ?, ?)',
      )
      .run(ts, entry.toolName, entry.isError ? 1 : 0, entry.scope || 'main')
  }

  recordBubbleOutcome(entry: {
    scope?: string
    status: string
    cycles?: number
    elapsedSeconds?: number
    resumed?: boolean
    maxCyclesReached?: boolean
    timestamp?: string
  }): void {
    const ts = entry.timestamp ?? new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO bubble_usage_events
         (timestamp, scope, status, cycles, elapsed_seconds, resumed, max_cycles_reached)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        entry.scope || 'bubble',
        entry.status,
        Math.max(0, Math.trunc(entry.cycles ?? 0)),
        Math.max(0, entry.elapsedSeconds ?? 0),
        entry.resumed ? 1 : 0,
        entry.maxCyclesReached ? 1 : 0,
      )
  }

  recordCompression(entry: {
    trigger?: string
    messagesCompressed?: number
    durationMs?: number
    summaryCalls?: number
    summaryInputTokens?: number
    summaryOutputTokens?: number
    summaryReasoningTokens?: number
    summaryCachedTokens?: number
    timestamp?: string
  }): void {
    const ts = entry.timestamp ?? new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO compression_usage_events
         (timestamp, trigger, messages_compressed, duration_ms, summary_calls, summary_input_tokens, summary_output_tokens, summary_reasoning_tokens, summary_cached_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        entry.trigger || 'automatic',
        Math.max(0, Math.trunc(entry.messagesCompressed ?? 0)),
        Math.max(0, Math.trunc(entry.durationMs ?? 0)),
        Math.max(0, Math.trunc(entry.summaryCalls ?? 0)),
        Math.max(0, Math.trunc(entry.summaryInputTokens ?? 0)),
        Math.max(0, Math.trunc(entry.summaryOutputTokens ?? 0)),
        Math.max(0, Math.trunc(entry.summaryReasoningTokens ?? 0)),
        Math.max(0, Math.trunc(entry.summaryCachedTokens ?? 0)),
      )
  }

  recordSkillLoad(entry: {
    skillName: string
    mode?: 'explicit' | 'automatic'
    isError?: boolean
    scope?: string
    timestamp?: string
  }): void {
    const name = entry.skillName.trim()
    if (!name) return
    const ts = entry.timestamp ?? new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO skill_usage_events
         (timestamp, skill_name, mode, is_error, scope)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        name,
        entry.mode ?? 'explicit',
        entry.isError ? 1 : 0,
        entry.scope || 'main',
      )
  }

  private queryRows(startIso: string | null, endIso: string | null): RawWindowRows {
    const runQuery = <T>(baseSql: string): T[] => {
      if (startIso && endIso) {
        return this.db
          .prepare(`${baseSql} WHERE timestamp >= ? AND timestamp < ?`)
          .all(startIso, endIso) as unknown as T[]
      }
      if (startIso) {
        return this.db
          .prepare(`${baseSql} WHERE timestamp >= ?`)
          .all(startIso) as unknown as T[]
      }
      return this.db.prepare(baseSql).all() as unknown as T[]
    }

    return {
      llmRows: runQuery<LlmRow>(
        'SELECT timestamp, scope, provider, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens, duration_ms FROM llm_usage_events',
      ),
      toolRows: runQuery<ToolRow>(
        'SELECT timestamp, tool_name, is_error, scope FROM tool_usage_events',
      ),
      bubbleRows: runQuery<BubbleRow>(
        'SELECT timestamp, scope, status, cycles, elapsed_seconds, resumed, max_cycles_reached FROM bubble_usage_events',
      ),
      compressionRows: runQuery<CompressionRow>(
        'SELECT timestamp, trigger, messages_compressed, duration_ms, summary_calls, summary_input_tokens, summary_output_tokens, summary_reasoning_tokens, summary_cached_tokens FROM compression_usage_events',
      ),
      skillRows: runQuery<SkillRow>(
        'SELECT timestamp, skill_name, mode, is_error, scope FROM skill_usage_events',
      ),
    }
  }

  private summarizeRange(
    startIso: string | null,
    endIso: string | null,
    prices: readonly ModelPriceSpec[],
  ): UsageWindowSummary {
    return summarizeWindowRows(this.queryRows(startIso, endIso), prices)
  }

  private dailyRange(
    startKey: string,
    endKey: string,
    prices: readonly ModelPriceSpec[],
  ): DailyUsageBucket[] {
    const startBound = localDayBoundsIso(startKey).startIso
    const endBound = localDayBoundsIso(endKey).endIso
    const all = this.queryRows(startBound, endBound)

    const span = diffDaysInclusive(startKey, endKey)
    const buckets = new Map<string, RawWindowRows>()
    for (let i = 0; i < span; i += 1) {
      const dayKey = shiftDateKey(startKey, i)
      buckets.set(dayKey, {
        llmRows: [],
        toolRows: [],
        bubbleRows: [],
        compressionRows: [],
        skillRows: [],
      })
    }

    const bucketForTs = (ts: string): RawWindowRows | undefined => {
      const ms = Date.parse(ts)
      if (!Number.isFinite(ms)) return undefined
      return buckets.get(localDateKey(new Date(ms)))
    }

    for (const r of all.llmRows) bucketForTs(r.timestamp)?.llmRows.push(r)
    for (const r of all.toolRows) bucketForTs(r.timestamp)?.toolRows.push(r)
    for (const r of all.bubbleRows) bucketForTs(r.timestamp)?.bubbleRows.push(r)
    for (const r of all.compressionRows) bucketForTs(r.timestamp)?.compressionRows.push(r)
    for (const r of all.skillRows) bucketForTs(r.timestamp)?.skillRows.push(r)

    const out: DailyUsageBucket[] = []
    for (const [date, rows] of buckets.entries()) {
      out.push({
        date,
        ...summarizeWindowRows(rows, prices),
      })
    }
    return out
  }

  private intradayRange(
    dateKey: string,
    prices: readonly ModelPriceSpec[],
  ): IntradayUsageBucket[] {
    const { startIso, endIso } = localDayBoundsIso(dateKey)
    const all = this.queryRows(startIso, endIso)
    const hourly: RawWindowRows[] = Array.from({ length: 24 }, () => ({
      llmRows: [],
      toolRows: [],
      bubbleRows: [],
      compressionRows: [],
      skillRows: [],
    }))

    const hourBucketForTs = (ts: string): RawWindowRows | undefined => {
      const ms = Date.parse(ts)
      if (!Number.isFinite(ms)) return undefined
      const d = new Date(ms)
      if (localDateKey(d) !== dateKey) return undefined
      return hourly[d.getHours()]
    }

    for (const r of all.llmRows) hourBucketForTs(r.timestamp)?.llmRows.push(r)
    for (const r of all.toolRows) hourBucketForTs(r.timestamp)?.toolRows.push(r)
    for (const r of all.bubbleRows) hourBucketForTs(r.timestamp)?.bubbleRows.push(r)
    for (const r of all.compressionRows) hourBucketForTs(r.timestamp)?.compressionRows.push(r)
    for (const r of all.skillRows) hourBucketForTs(r.timestamp)?.skillRows.push(r)

    return hourly.map((rows, hour) => {
      const bounds = localHourBoundsIso(dateKey, hour)
      return {
        start_time: bounds.startTime,
        end_time: bounds.endTime,
        ...summarizeWindowRows(rows, prices),
      }
    })
  }

  report(
    options: {
      startDate?: string | null
      endDate?: string | null
      modelPrices?: readonly ModelPriceSpec[]
      now?: Date
    } = {},
  ): UsageStatsReport {
    const now = options.now ?? new Date()
    const prices = options.modelPrices ?? this.modelPrices
    const todayKey = localDateKey(now)
    const todayBounds = localDayBoundsIso(todayKey)
    const yesterdayKey = shiftDateKey(todayKey, -1)
    const last7StartKey = shiftDateKey(todayKey, -6)
    const prev7StartKey = shiftDateKey(todayKey, -13)
    const last30StartKey = shiftDateKey(todayKey, -29)
    const prev30StartKey = shiftDateKey(todayKey, -59)

    const earliestAnyRow = this.db
      .prepare('SELECT MIN(timestamp) AS ts FROM llm_usage_events')
      .get() as { ts?: string | null } | undefined
    const earliestCompRow = this.db
      .prepare('SELECT MIN(timestamp) AS ts FROM compression_usage_events')
      .get() as { ts?: string | null } | undefined

    const trackingSinceDate = earliestAnyRow?.ts
      ? localDateKey(new Date(earliestAnyRow.ts))
      : null
    const compressionSinceDate = earliestCompRow?.ts
      ? localDateKey(new Date(earliestCompRow.ts))
      : todayKey

    let selectedRange: UsageDateRangeReport | undefined
    if (options.startDate || options.endDate) {
      const rawStart = (options.startDate ?? options.endDate ?? '').trim()
      const rawEnd = (options.endDate ?? options.startDate ?? '').trim()
      const parsedStart = parseUsageDateKey(rawStart)
      const parsedEnd = parseUsageDateKey(rawEnd)
      if (!parsedStart || !parsedEnd || parsedStart > parsedEnd) {
        throw new Error('invalid_usage_date_range')
      }
      const span = diffDaysInclusive(parsedStart, parsedEnd)
      const prevEnd = shiftDateKey(parsedStart, -1)
      const prevStart = shiftDateKey(prevEnd, -(span - 1))
      const selStartIso = localDayBoundsIso(parsedStart).startIso
      const selEndIso = localDayBoundsIso(parsedEnd).endIso
      const prevStartIso = localDayBoundsIso(prevStart).startIso
      const prevEndIso = localDayBoundsIso(prevEnd).endIso
      selectedRange = {
        start_date: parsedStart,
        end_date: parsedEnd,
        previous_start_date: prevStart,
        previous_end_date: prevEnd,
        stats: this.summarizeRange(selStartIso, selEndIso, prices),
        previous: this.summarizeRange(prevStartIso, prevEndIso, prices),
        daily: this.dailyRange(parsedStart, parsedEnd, prices),
        ...(parsedStart === parsedEnd
          ? { intraday: this.intradayRange(parsedStart, prices) }
          : {}),
      }
    }

    return {
      today: this.summarizeRange(todayBounds.startIso, todayBounds.endIso, prices),
      last_7_days: this.summarizeRange(
        localDayBoundsIso(last7StartKey).startIso,
        todayBounds.endIso,
        prices,
      ),
      last_30_days: this.summarizeRange(
        localDayBoundsIso(last30StartKey).startIso,
        todayBounds.endIso,
        prices,
      ),
      lifetime: this.summarizeRange(null, null, prices),
      previous: {
        today: this.summarizeRange(
          localDayBoundsIso(yesterdayKey).startIso,
          todayBounds.startIso,
          prices,
        ),
        last_7_days: this.summarizeRange(
          localDayBoundsIso(prev7StartKey).startIso,
          localDayBoundsIso(last7StartKey).startIso,
          prices,
        ),
        last_30_days: this.summarizeRange(
          localDayBoundsIso(prev30StartKey).startIso,
          localDayBoundsIso(last30StartKey).startIso,
          prices,
        ),
      },
      daily: this.dailyRange(last30StartKey, todayKey, prices),
      today_intraday: this.intradayRange(todayKey, prices),
      ...(selectedRange ? { selected_range: selectedRange } : {}),
      generated_at: now.toISOString(),
      tracking_since: trackingSinceDate,
      compression_tracking_since: compressionSinceDate,
    }
  }

  snapshot(now = new Date(), modelPrices?: readonly ModelPriceSpec[]): Record<string, unknown> {
    return this.report({ now, modelPrices }) as unknown as Record<string, unknown>
  }

  close(): void {
    this.db.close()
  }
}
