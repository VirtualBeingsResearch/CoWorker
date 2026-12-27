import { existsSync, readFileSync } from 'node:fs'
import type { ModelPriceSpec } from './config.js'
import { atomicWriteJsonSync } from './jsonPersistence.js'
import { getLogger } from '../logger.js'

const log = getLogger('core.usageStats')

const SCHEMA_VERSION = 11
const DEFAULT_SCOPES = [
  'main',
  'summary',
  'vision',
  'bubble',
  'subconscious',
  'memory_extract',
] as const

const METRIC_KEYS = [
  'llm_calls',
  'tracked_calls',
  'estimated_calls',
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'reasoning_tokens',
  'reasoning_tracked_calls',
  'reasoning_tracked_output_tokens',
  'tool_calls',
  'tool_successes',
  'tool_errors',
  'skill_load_attempts',
  'skill_load_successes',
  'skill_load_errors',
  'automatic_skill_loads',
  'bubble_runs',
  'bubble_done',
  'bubble_errors',
  'bubble_timeouts',
  'bubble_cancelled',
  'bubble_cycles',
  'bubble_resumes',
  'bubble_max_cycles_reached',
  'thinking_calls',
  'memory_compressions',
  'messages_compressed',
  'memory_compression_duration_ms',
  'memory_compression_summary_calls',
  'memory_compression_summary_tracked_calls',
  'memory_compression_input_tokens',
  'memory_compression_output_tokens',
  'memory_compression_reasoning_tokens',
  'memory_compression_content_output_tokens',
  'memory_compression_reasoning_compressions',
  'memory_compression_cached_tokens',
] as const

const MODEL_BUCKET_KEYS = [
  'llm_calls',
  'tracked_calls',
  'estimated_calls',
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'reasoning_tokens',
  'reasoning_tracked_calls',
  'reasoning_tracked_output_tokens',
  'thinking_calls',
] as const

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

export interface UsageSubjectMetrics {
  llm_calls: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  total_tokens: number
  cache_rate: number | null
  estimated_costs: Record<string, number>
  tool_calls: number
  tool_errors: number
  bubble_runs: number
  memory_compressions: number
}

export interface UsageSubjectWindowMetrics extends UsageSubjectMetrics {
  by_scope: Record<string, UsageSubjectMetrics>
}

export interface UsageSubjectReport {
  id: string
  kind: 'main' | 'sprite'
  sprite_id: string | null
  name: string
  status: 'active' | 'sleeping' | 'archived'
  today: UsageSubjectWindowMetrics
  last_7_days: UsageSubjectWindowMetrics
  last_30_days: UsageSubjectWindowMetrics
  lifetime: UsageSubjectWindowMetrics
  selected_range?: UsageSubjectWindowMetrics
}

export interface UsageReportSubjectMeta {
  mode: 'all' | 'main' | 'sprite'
  sprite_id: string | null
  name: string
  archived?: boolean
  sprite_count?: number
  active_sprite_count?: number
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
  subject?: UsageReportSubjectMeta
  subjects?: UsageSubjectReport[]
}

interface RawModelBucket {
  llm_calls: number
  tracked_calls: number
  estimated_calls: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  reasoning_tracked_calls: number
  reasoning_tracked_output_tokens: number
  thinking_calls?: number
  thinking_seconds?: number
}

interface RawProviderModelBucket extends RawModelBucket {
  provider: string
  model: string
}

interface RawToolOutcomeBucket {
  calls: number
  successes: number
  errors: number
}

interface RawSkillBucket {
  explicit_attempts: number
  explicit_successes: number
  explicit_errors: number
  automatic_loads: number
}

interface RawUsageBucket {
  llm_calls: number
  tracked_calls: number
  estimated_calls: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  reasoning_tokens: number
  reasoning_tracked_calls: number
  reasoning_tracked_output_tokens: number
  tool_calls: number
  tool_successes: number
  tool_errors: number
  skill_load_attempts: number
  skill_load_successes: number
  skill_load_errors: number
  automatic_skill_loads: number
  bubble_runs: number
  bubble_done: number
  bubble_errors: number
  bubble_timeouts: number
  bubble_cancelled: number
  bubble_cycles: number
  bubble_elapsed_seconds: number
  bubble_resumes: number
  bubble_max_cycles_reached: number
  thinking_calls: number
  thinking_seconds: number
  memory_compressions: number
  messages_compressed: number
  memory_compression_duration_ms: number
  memory_compression_summary_calls: number
  memory_compression_summary_tracked_calls: number
  memory_compression_input_tokens: number
  memory_compression_output_tokens: number
  memory_compression_reasoning_tokens: number
  memory_compression_content_output_tokens: number
  memory_compression_reasoning_compressions: number
  memory_compression_cached_tokens: number
  memory_compression_triggers: Record<'automatic' | 'admin' | 'tool' | 'other', number>
  last_memory_compression_at: string | null
  by_model: Record<string, RawModelBucket>
  by_provider_model: Record<string, RawProviderModelBucket>
  tools: Record<string, number>
  tool_outcomes: Record<string, RawToolOutcomeBucket>
  skills: Record<string, RawSkillBucket>
}

interface PersistedUsageStatsState {
  schema_version: number
  updated_at: string
  checkpoint: Record<string, unknown>
  checkpoints: Record<string, unknown>
  pending_thinking_starts: Record<string, unknown>
  pending_tool_calls: Record<string, unknown>
  compression_tracking_since: string | null
  bubble_history: Record<string, unknown>
  lifetime: RawUsageBucket
  days: Record<string, RawUsageBucket>
  hours: Record<string, RawUsageBucket>
  hours_by_scope: Record<string, Record<string, RawUsageBucket>>
  lifetime_by_scope: Record<string, RawUsageBucket>
  days_by_scope: Record<string, Record<string, RawUsageBucket>>
}

function intVal(value: unknown): number {
  const num = Number(value ?? 0)
  return Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : 0
}

function floatVal(value: unknown): number {
  const num = Number(value ?? 0)
  return Number.isFinite(num) ? Math.max(0, num) : 0
}

function normPart(value: unknown, fallback: string): string {
  const text = String(value ?? '').trim()
  return text || fallback
}

/**
 * Canonical usage scope of a raw scope key: the historical per-mode
 * `subconscious:<mode>` keys collapse into the single `subconscious` bucket,
 * and the retired Python-era `long_term` / `mem0` scopes fold into
 * `memory_extract` (the TS runtime's memory extraction scope).
 */
export function normalizeUsageScope(raw: unknown, fallback = 'main'): string {
  const text = normPart(raw, fallback)
  if (text === 'subconscious' || text.startsWith('subconscious:')) return 'subconscious'
  if (text === 'long_term' || text === 'mem0') return 'memory_extract'
  return text
}

function splitProviderModelKey(key: string): { provider: string; model: string } {
  const slash = key.indexOf('/')
  if (slash < 0) {
    return { provider: 'unknown', model: normPart(key, 'unknown') }
  }
  return {
    provider: normPart(key.slice(0, slash), 'unknown'),
    model: normPart(key.slice(slash + 1), 'unknown'),
  }
}

export function localDateKey(date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function localHourKey(date = new Date()): string {
  return `${localDateKey(date)}T${String(date.getHours()).padStart(2, '0')}:00:00`
}

function normalizeHourKey(raw: string): string | null {
  const trimmed = raw.trim()
  const localMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2})/.exec(trimmed)
  if (localMatch && !trimmed.endsWith('Z') && !/[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return `${localMatch[1]}T${localMatch[2]}:00:00`
  }
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return null
  return localHourKey(new Date(ms))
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

function localHourBoundsIso(dateKey: string, hour: number): { startTime: string; endTime: string } {
  const [y, m, d] = dateKey.split('-').map(Number)
  const start = new Date(y!, m! - 1, d!, hour, 0, 0, 0)
  const next = new Date(y!, m! - 1, d!, hour + 1, 0, 0, 0)
  const end = new Date(next.getTime() - 1)
  return {
    startTime: start.toISOString(),
    endTime: end.toISOString(),
  }
}

function newModelBucket(): RawModelBucket {
  return {
    llm_calls: 0,
    tracked_calls: 0,
    estimated_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    reasoning_tokens: 0,
    reasoning_tracked_calls: 0,
    reasoning_tracked_output_tokens: 0,
    thinking_calls: 0,
    thinking_seconds: 0,
  }
}

function newProviderModelBucket(provider: string, model: string): RawProviderModelBucket {
  return {
    provider,
    model,
    ...newModelBucket(),
  }
}

function newRawBucket(): RawUsageBucket {
  return {
    llm_calls: 0,
    tracked_calls: 0,
    estimated_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    reasoning_tokens: 0,
    reasoning_tracked_calls: 0,
    reasoning_tracked_output_tokens: 0,
    tool_calls: 0,
    tool_successes: 0,
    tool_errors: 0,
    skill_load_attempts: 0,
    skill_load_successes: 0,
    skill_load_errors: 0,
    automatic_skill_loads: 0,
    bubble_runs: 0,
    bubble_done: 0,
    bubble_errors: 0,
    bubble_timeouts: 0,
    bubble_cancelled: 0,
    bubble_cycles: 0,
    bubble_elapsed_seconds: 0,
    bubble_resumes: 0,
    bubble_max_cycles_reached: 0,
    thinking_calls: 0,
    thinking_seconds: 0,
    memory_compressions: 0,
    messages_compressed: 0,
    memory_compression_duration_ms: 0,
    memory_compression_summary_calls: 0,
    memory_compression_summary_tracked_calls: 0,
    memory_compression_input_tokens: 0,
    memory_compression_output_tokens: 0,
    memory_compression_reasoning_tokens: 0,
    memory_compression_content_output_tokens: 0,
    memory_compression_reasoning_compressions: 0,
    memory_compression_cached_tokens: 0,
    memory_compression_triggers: {
      automatic: 0,
      admin: 0,
      tool: 0,
      other: 0,
    },
    last_memory_compression_at: null,
    by_model: {},
    by_provider_model: {},
    tools: {},
    tool_outcomes: {},
    skills: {},
  }
}

function newScopeBuckets(): Record<string, RawUsageBucket> {
  const scopes: Record<string, RawUsageBucket> = {}
  for (const scope of DEFAULT_SCOPES) {
    scopes[scope] = newRawBucket()
  }
  return scopes
}

function mergeModelBucket(dst: RawModelBucket, src: Record<string, unknown>): void {
  for (const key of MODEL_BUCKET_KEYS) {
    dst[key] = (dst[key] ?? 0) + intVal(src[key])
  }
  dst.thinking_seconds = (dst.thinking_seconds ?? 0) + floatVal(src['thinking_seconds'])
}

function mergeRawBucket(dst: RawUsageBucket, src: unknown): void {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return
  const rec = src as Record<string, unknown>
  for (const key of METRIC_KEYS) {
    dst[key] += intVal(rec[key])
  }
  dst.thinking_seconds += floatVal(rec['thinking_seconds'])
  dst.bubble_elapsed_seconds += floatVal(rec['bubble_elapsed_seconds'])

  const rawTriggers = rec['memory_compression_triggers']
  if (rawTriggers && typeof rawTriggers === 'object' && !Array.isArray(rawTriggers)) {
    for (const [trig, count] of Object.entries(rawTriggers as Record<string, unknown>)) {
      const name = trig === 'automatic' || trig === 'admin' || trig === 'tool' ? trig : 'other'
      dst.memory_compression_triggers[name] += intVal(count)
    }
  }
  const lastCompressionAt =
    typeof rec['last_memory_compression_at'] === 'string' ? rec['last_memory_compression_at'] : ''
  if (lastCompressionAt && lastCompressionAt > (dst.last_memory_compression_at ?? '')) {
    dst.last_memory_compression_at = lastCompressionAt
  }

  const byModel = rec['by_model']
  if (byModel && typeof byModel === 'object' && !Array.isArray(byModel)) {
    for (const [rawModel, rawBucket] of Object.entries(byModel as Record<string, unknown>)) {
      if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
      const model = normPart(rawModel, 'unknown')
      const dstModel = dst.by_model[model] ?? (dst.by_model[model] = newModelBucket())
      mergeModelBucket(dstModel, rawBucket as Record<string, unknown>)
    }
  }

  const byPm = rec['by_provider_model']
  if (byPm && typeof byPm === 'object' && !Array.isArray(byPm) && Object.keys(byPm).length > 0) {
    for (const [rawKey, rawBucket] of Object.entries(byPm as Record<string, unknown>)) {
      if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
      const bRec = rawBucket as Record<string, unknown>
      const parsed = splitProviderModelKey(rawKey)
      const provider = normPart(bRec['provider'], parsed.provider)
      const model = normPart(bRec['model'], parsed.model)
      const pmKey = `${provider}/${model}`
      const dstPm =
        dst.by_provider_model[pmKey] ??
        (dst.by_provider_model[pmKey] = newProviderModelBucket(provider, model))
      mergeModelBucket(dstPm, bRec)
    }
  } else if (byModel && typeof byModel === 'object' && !Array.isArray(byModel)) {
    for (const [rawModel, rawBucket] of Object.entries(byModel as Record<string, unknown>)) {
      if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
      const model = normPart(rawModel, 'unknown')
      const pmKey = `unknown/${model}`
      const dstPm =
        dst.by_provider_model[pmKey] ??
        (dst.by_provider_model[pmKey] = newProviderModelBucket('unknown', model))
      mergeModelBucket(dstPm, rawBucket as Record<string, unknown>)
    }
  }

  const tools = rec['tools']
  if (tools && typeof tools === 'object' && !Array.isArray(tools)) {
    for (const [tool, count] of Object.entries(tools as Record<string, unknown>)) {
      dst.tools[tool] = (dst.tools[tool] ?? 0) + intVal(count)
    }
  }

  const toolOutcomes = rec['tool_outcomes']
  if (toolOutcomes && typeof toolOutcomes === 'object' && !Array.isArray(toolOutcomes)) {
    for (const [rawTool, rawOutcome] of Object.entries(toolOutcomes as Record<string, unknown>)) {
      if (!rawOutcome || typeof rawOutcome !== 'object' || Array.isArray(rawOutcome)) continue
      const oRec = rawOutcome as Record<string, unknown>
      const name = normPart(rawTool, 'unknown')
      const dstOut =
        dst.tool_outcomes[name] ?? (dst.tool_outcomes[name] = { calls: 0, successes: 0, errors: 0 })
      dstOut.calls += intVal(oRec['calls'])
      dstOut.successes += intVal(oRec['successes'])
      dstOut.errors += intVal(oRec['errors'])
    }
  }

  const skills = rec['skills']
  if (skills && typeof skills === 'object' && !Array.isArray(skills)) {
    for (const [rawSkill, rawItem] of Object.entries(skills as Record<string, unknown>)) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
      const sRec = rawItem as Record<string, unknown>
      const name = normPart(rawSkill, 'unknown')
      const dstSkill =
        dst.skills[name] ??
        (dst.skills[name] = {
          explicit_attempts: 0,
          explicit_successes: 0,
          explicit_errors: 0,
          automatic_loads: 0,
        })
      dstSkill.explicit_attempts += intVal(sRec['explicit_attempts'])
      dstSkill.explicit_successes += intVal(sRec['explicit_successes'])
      dstSkill.explicit_errors += intVal(sRec['explicit_errors'])
      dstSkill.automatic_loads += intVal(sRec['automatic_loads'])
    }
  }
}

function loadScopeMap(data: unknown): Record<string, RawUsageBucket> {
  const scopes = newScopeBuckets()
  if (!data || typeof data !== 'object' || Array.isArray(data)) return scopes
  for (const [rawScope, bucket] of Object.entries(data as Record<string, unknown>)) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    // Legacy `subconscious:<mode>` / `long_term` / `mem0` keys fold into their
    // canonical buckets; top-level totals are untouched, so nothing counts twice.
    const scope = normalizeUsageScope(rawScope)
    const dst = scopes[scope] ?? (scopes[scope] = newRawBucket())
    mergeRawBucket(dst, bucket)
  }
  return scopes
}

function mergeScopeMaps(
  dst: Record<string, RawUsageBucket>,
  src: Record<string, RawUsageBucket>,
): void {
  for (const [rawScope, bucket] of Object.entries(src)) {
    const scope = normalizeUsageScope(rawScope)
    const target = dst[scope] ?? (dst[scope] = newRawBucket())
    mergeRawBucket(target, bucket)
  }
}

function bucketHasData(bucket: RawUsageBucket): boolean {
  for (const key of METRIC_KEYS) {
    if (bucket[key] > 0) return true
  }
  return false
}

function finalizeModelBucket(src: RawModelBucket): UsageModelStats {
  const inputTokens = intVal(src.input_tokens)
  const outputTokens = intVal(src.output_tokens)
  const cachedTokens = intVal(src.cached_tokens)
  const reasoningTokens = Math.min(outputTokens, intVal(src.reasoning_tokens))
  const llmCalls = intVal(src.llm_calls)
  const trackedCalls = Math.min(llmCalls, intVal(src.tracked_calls))
  const estimatedCalls = Math.min(trackedCalls, intVal(src.estimated_calls))
  const exactCalls = Math.max(0, trackedCalls - estimatedCalls)
  const reasoningTrackedCalls = Math.min(trackedCalls, intVal(src.reasoning_tracked_calls))
  const reasoningTrackedOutputTokens = intVal(src.reasoning_tracked_output_tokens)
  const thinkingCalls = intVal(src.thinking_calls)
  const thinkingSeconds = Number(floatVal(src.thinking_seconds).toFixed(3))
  const totalTokens = inputTokens + outputTokens

  return {
    llm_calls: llmCalls,
    tracked_calls: trackedCalls,
    exact_calls: exactCalls,
    untracked_calls: Math.max(0, llmCalls - trackedCalls),
    estimated_calls: estimatedCalls,
    tracking_coverage: llmCalls > 0 ? trackedCalls / llmCalls : null,
    exact_coverage: llmCalls > 0 ? exactCalls / llmCalls : null,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    reasoning_tokens: reasoningTokens,
    content_output_tokens: Math.max(0, outputTokens - reasoningTokens),
    reasoning_tracked_calls: reasoningTrackedCalls,
    reasoning_tracking_coverage: trackedCalls > 0 ? reasoningTrackedCalls / trackedCalls : null,
    reasoning_output_share:
      reasoningTrackedOutputTokens > 0
        ? Math.min(1, reasoningTokens / reasoningTrackedOutputTokens)
        : null,
    total_tokens: totalTokens,
    avg_tokens_per_call: trackedCalls > 0 ? totalTokens / trackedCalls : null,
    avg_reasoning_tokens_per_call:
      reasoningTrackedCalls > 0 ? reasoningTokens / reasoningTrackedCalls : null,
    cache_rate: inputTokens > 0 ? cachedTokens / inputTokens : null,
    thinking_calls: thinkingCalls,
    thinking_seconds: thinkingSeconds,
    avg_thinking_seconds:
      thinkingCalls > 0 ? Number((thinkingSeconds / thinkingCalls).toFixed(3)) : null,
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

function finalizeBucket(
  bucket: RawUsageBucket,
  prices: readonly ModelPriceSpec[],
): UsageBucketSummary {
  const overall = finalizeModelBucket(bucket)

  const byModel: Record<string, UsageModelStats> = {}
  for (const model of Object.keys(bucket.by_model).sort()) {
    byModel[model] = finalizeModelBucket(bucket.by_model[model]!)
  }

  const byProviderModel: UsageBucketSummary['by_provider_model'] = {}
  for (const pmKey of Object.keys(bucket.by_provider_model).sort()) {
    const pm = bucket.by_provider_model[pmKey]!
    byProviderModel[pmKey] = {
      ...finalizeModelBucket(pm),
      provider: pm.provider,
      model: pm.model,
      currency: null,
      estimated_cost: null,
    }
  }

  const toolsCount: Record<string, number> = {}
  for (const [name, count] of Object.entries(bucket.tools).sort((a, b) => {
    const diff = b[1] - a[1]
    return diff !== 0 ? diff : a[0].localeCompare(b[0])
  })) {
    toolsCount[name] = intVal(count)
  }

  const toolOutcomes: UsageBucketSummary['tool_outcomes'] = {}
  for (const [name, outcome] of Object.entries(bucket.tool_outcomes).sort((a, b) => {
    const diff = b[1].calls - a[1].calls
    return diff !== 0 ? diff : a[0].localeCompare(b[0])
  })) {
    const calls = intVal(outcome.calls)
    const successes = Math.min(calls, intVal(outcome.successes))
    const errors = Math.min(Math.max(0, calls - successes), intVal(outcome.errors))
    const settled = successes + errors
    toolOutcomes[name] = {
      calls,
      successes,
      errors,
      incomplete: Math.max(0, calls - settled),
      success_rate: settled > 0 ? successes / settled : null,
    }
  }

  const skills: Record<string, SkillUsageStats> = {}
  for (const [name, item] of Object.entries(bucket.skills).sort((a, b) => {
    const diff =
      b[1].explicit_attempts +
      b[1].automatic_loads -
      (a[1].explicit_attempts + a[1].automatic_loads)
    return diff !== 0 ? diff : a[0].localeCompare(b[0])
  })) {
    const attempts = intVal(item.explicit_attempts)
    const successes = Math.min(attempts, intVal(item.explicit_successes))
    const errors = Math.min(Math.max(0, attempts - successes), intVal(item.explicit_errors))
    skills[name] = {
      explicit_attempts: attempts,
      explicit_successes: successes,
      explicit_errors: errors,
      explicit_incomplete: Math.max(0, attempts - successes - errors),
      automatic_loads: intVal(item.automatic_loads),
    }
  }

  const toolCalls = intVal(bucket.tool_calls)
  const toolSuccesses = Math.min(toolCalls, intVal(bucket.tool_successes))
  const toolErrors = Math.min(Math.max(0, toolCalls - toolSuccesses), intVal(bucket.tool_errors))
  const settledTools = toolSuccesses + toolErrors

  const skillAttempts = intVal(bucket.skill_load_attempts)
  const skillSuccesses = Math.min(skillAttempts, intVal(bucket.skill_load_successes))
  const skillErrors = Math.min(
    Math.max(0, skillAttempts - skillSuccesses),
    intVal(bucket.skill_load_errors),
  )

  const bubbleRuns = intVal(bucket.bubble_runs)
  const bubbleCycles = intVal(bucket.bubble_cycles)
  const roundedBubbleElapsed = Number(floatVal(bucket.bubble_elapsed_seconds).toFixed(3))

  const compressions = intVal(bucket.memory_compressions)
  const compressionDurationMs = intVal(bucket.memory_compression_duration_ms)
  const summaryCalls = intVal(bucket.memory_compression_summary_calls)
  const summaryTrackedCalls = Math.min(
    summaryCalls,
    intVal(bucket.memory_compression_summary_tracked_calls),
  )
  const summaryInputTokens = intVal(bucket.memory_compression_input_tokens)
  const summaryOutputTokens = intVal(bucket.memory_compression_output_tokens)
  const summaryReasoningTokens = Math.min(
    summaryOutputTokens,
    intVal(bucket.memory_compression_reasoning_tokens),
  )
  const reasoningCompressions = Math.min(
    compressions,
    intVal(bucket.memory_compression_reasoning_compressions),
  )
  const summaryContentOutputTokens = Math.min(
    Math.max(0, summaryOutputTokens - summaryReasoningTokens),
    intVal(bucket.memory_compression_content_output_tokens),
  )

  const summary: UsageBucketSummary = {
    ...overall,
    estimated_costs: {},
    priced_tokens: 0,
    unpriced_tokens: overall.total_tokens,
    pricing_coverage: null,
    tool_calls: toolCalls,
    tool_successes: toolSuccesses,
    tool_errors: toolErrors,
    tool_incomplete: Math.max(0, toolCalls - settledTools),
    tool_success_rate: settledTools > 0 ? toolSuccesses / settledTools : null,
    skill_load_attempts: skillAttempts,
    skill_load_successes: skillSuccesses,
    skill_load_errors: skillErrors,
    skill_load_incomplete: Math.max(0, skillAttempts - skillSuccesses - skillErrors),
    automatic_skill_loads: intVal(bucket.automatic_skill_loads),
    bubble_runs: bubbleRuns,
    bubble_done: Math.min(bubbleRuns, intVal(bucket.bubble_done)),
    bubble_errors: Math.min(bubbleRuns, intVal(bucket.bubble_errors)),
    bubble_timeouts: Math.min(bubbleRuns, intVal(bucket.bubble_timeouts)),
    bubble_cancelled: Math.min(bubbleRuns, intVal(bucket.bubble_cancelled)),
    bubble_cycles: bubbleCycles,
    bubble_elapsed_seconds: roundedBubbleElapsed,
    avg_bubble_cycles: bubbleRuns > 0 ? bubbleCycles / bubbleRuns : null,
    avg_bubble_seconds: bubbleRuns > 0 ? roundedBubbleElapsed / bubbleRuns : null,
    bubble_resumes: intVal(bucket.bubble_resumes),
    bubble_max_cycles_reached: intVal(bucket.bubble_max_cycles_reached),
    memory_compressions: compressions,
    messages_compressed: intVal(bucket.messages_compressed),
    memory_compression_duration_ms: compressionDurationMs,
    avg_memory_compression_duration_ms:
      compressions > 0 ? compressionDurationMs / compressions : null,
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
      compressions > 0 ? reasoningCompressions / compressions : null,
    memory_compression_cached_tokens: intVal(bucket.memory_compression_cached_tokens),
    memory_compression_total_tokens: summaryInputTokens + summaryOutputTokens,
    avg_memory_compression_content_tokens:
      compressions > 0 ? summaryContentOutputTokens / compressions : null,
    avg_memory_compression_reasoning_tokens:
      reasoningCompressions > 0 ? summaryReasoningTokens / reasoningCompressions : null,
    memory_compression_triggers: { ...bucket.memory_compression_triggers },
    last_memory_compression_at: bucket.last_memory_compression_at || null,
    by_model: byModel,
    by_provider_model: byProviderModel,
    tools: toolsCount,
    tool_outcomes: toolOutcomes,
    skills,
  }

  return applyPricingToWindow(summary, prices)
}

function finalizeWindow(
  bucket: RawUsageBucket,
  scopes: Record<string, RawUsageBucket>,
  prices: readonly ModelPriceSpec[],
): UsageWindowSummary {
  const overall = finalizeBucket(bucket, prices)
  const byScope: Record<string, UsageBucketSummary> = {}
  for (const scope of DEFAULT_SCOPES) {
    byScope[scope] = finalizeBucket(scopes[scope] ?? newRawBucket(), prices)
  }
  for (const scope of Object.keys(scopes).sort()) {
    if (scope in byScope) continue
    const scopeBucket = scopes[scope]
    if (scopeBucket && bucketHasData(scopeBucket)) {
      byScope[scope] = finalizeBucket(scopeBucket, prices)
    }
  }
  return {
    ...overall,
    by_scope: byScope,
  }
}

function pickSubjectMetrics(bucket: UsageBucketSummary): UsageSubjectMetrics {
  return {
    llm_calls: bucket.llm_calls,
    input_tokens: bucket.input_tokens,
    output_tokens: bucket.output_tokens,
    cached_tokens: bucket.cached_tokens,
    reasoning_tokens: bucket.reasoning_tokens,
    total_tokens: bucket.total_tokens,
    cache_rate: bucket.cache_rate,
    estimated_costs: { ...bucket.estimated_costs },
    tool_calls: bucket.tool_calls,
    tool_errors: bucket.tool_errors,
    bubble_runs: bucket.bubble_runs,
    memory_compressions: bucket.memory_compressions,
  }
}

export function summarizeUsageWindowForSubject(
  window: UsageWindowSummary,
): UsageSubjectWindowMetrics {
  const byScope: Record<string, UsageSubjectMetrics> = {}
  for (const [scope, bucket] of Object.entries(window.by_scope)) {
    if (
      bucket.llm_calls > 0 ||
      bucket.total_tokens > 0 ||
      bucket.tool_calls > 0 ||
      bucket.bubble_runs > 0 ||
      bucket.memory_compressions > 0
    ) {
      byScope[scope] = pickSubjectMetrics(bucket)
    }
  }
  return {
    ...pickSubjectMetrics(window),
    by_scope: byScope,
  }
}

export function summarizeUsageReportForSubject(
  meta: Pick<UsageSubjectReport, 'id' | 'kind' | 'sprite_id' | 'name' | 'status'>,
  report: UsageStatsReport,
): UsageSubjectReport {
  return {
    ...meta,
    today: summarizeUsageWindowForSubject(report.today),
    last_7_days: summarizeUsageWindowForSubject(report.last_7_days),
    last_30_days: summarizeUsageWindowForSubject(report.last_30_days),
    lifetime: summarizeUsageWindowForSubject(report.lifetime),
    ...(report.selected_range
      ? { selected_range: summarizeUsageWindowForSubject(report.selected_range.stats) }
      : {}),
  }
}

/**
 * Persistent JSON-backed UsageStatsStore (`logs/usage_stats.json`) matching Python's
 * `UsageStatsCollector` (`schema_version: 11`) with genuine time-windowed aggregations
 * (`today`, `last_7_days`, `last_30_days`, `lifetime`, `previous`, `daily`,
 * `today_intraday`, `selected_range`, and `by_scope`).
 */
export class UsageStatsStore {
  private readonly filePath: string | null
  private modelPrices: ModelPriceSpec[]
  private lifetime: RawUsageBucket = newRawBucket()
  private days: Record<string, RawUsageBucket> = {}
  private hours: Record<string, RawUsageBucket> = {}
  private lifetimeByScope: Record<string, RawUsageBucket> = newScopeBuckets()
  private daysByScope: Record<string, Record<string, RawUsageBucket>> = {}
  private hoursByScope: Record<string, Record<string, RawUsageBucket>> = {}
  private compressionTrackingSince: string | null = null
  private checkpoint: Record<string, unknown> = { seq: -1 }
  private checkpoints: Record<string, unknown> = {}
  private pendingThinkingStarts: Record<string, unknown> = {}
  private pendingToolCalls: Record<string, unknown> = {}
  private bubbleHistory: Record<string, unknown> = { scanned: false }
  readonly trackingSince: string

  constructor(filePath = ':memory:', options: { modelPrices?: readonly ModelPriceSpec[] } = {}) {
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    this.modelPrices = [...(options.modelPrices ?? [])]
    if (this.filePath) {
      this.loadState(this.filePath)
    }
    const activeDays = Object.keys(this.days)
      .filter((d) => bucketHasData(this.days[d]!))
      .sort()
    this.trackingSince = activeDays[0] ?? new Date().toISOString()
  }

  private loadState(filePath: string): void {
    // A missing file is a first run; one that exists but cannot be parsed is not.
    if (!existsSync(filePath)) return
    let data: Record<string, unknown> | null
    try {
      data = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    } catch (err) {
      log.warn(`Failed to read usage stats state ${filePath}:`, err)
      return
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    if (data['schema_version'] !== SCHEMA_VERSION) return

    if (typeof data['compression_tracking_since'] === 'string') {
      this.compressionTrackingSince = parseUsageDateKey(data['compression_tracking_since'])
    }
    if (
      data['checkpoint'] &&
      typeof data['checkpoint'] === 'object' &&
      !Array.isArray(data['checkpoint'])
    ) {
      this.checkpoint = { ...(data['checkpoint'] as Record<string, unknown>) }
    }
    if (
      data['checkpoints'] &&
      typeof data['checkpoints'] === 'object' &&
      !Array.isArray(data['checkpoints'])
    ) {
      this.checkpoints = { ...(data['checkpoints'] as Record<string, unknown>) }
    }
    if (
      data['pending_thinking_starts'] &&
      typeof data['pending_thinking_starts'] === 'object' &&
      !Array.isArray(data['pending_thinking_starts'])
    ) {
      this.pendingThinkingStarts = {
        ...(data['pending_thinking_starts'] as Record<string, unknown>),
      }
    }
    if (
      data['pending_tool_calls'] &&
      typeof data['pending_tool_calls'] === 'object' &&
      !Array.isArray(data['pending_tool_calls'])
    ) {
      this.pendingToolCalls = { ...(data['pending_tool_calls'] as Record<string, unknown>) }
    }
    if (
      data['bubble_history'] &&
      typeof data['bubble_history'] === 'object' &&
      !Array.isArray(data['bubble_history'])
    ) {
      this.bubbleHistory = { ...(data['bubble_history'] as Record<string, unknown>) }
    }

    this.lifetime = newRawBucket()
    mergeRawBucket(this.lifetime, data['lifetime'])

    this.days = {}
    const rawDays = data['days']
    if (rawDays && typeof rawDays === 'object' && !Array.isArray(rawDays)) {
      for (const [dayKey, bucket] of Object.entries(rawDays as Record<string, unknown>)) {
        const parsedDay = parseUsageDateKey(dayKey)
        if (!parsedDay) continue
        const target = this.days[parsedDay] ?? (this.days[parsedDay] = newRawBucket())
        mergeRawBucket(target, bucket)
      }
    }

    this.hours = {}
    const rawHours = data['hours']
    if (rawHours && typeof rawHours === 'object' && !Array.isArray(rawHours)) {
      for (const [rawHourKey, bucket] of Object.entries(rawHours as Record<string, unknown>)) {
        const hourKey = normalizeHourKey(rawHourKey)
        if (!hourKey) continue
        const target = this.hours[hourKey] ?? (this.hours[hourKey] = newRawBucket())
        mergeRawBucket(target, bucket)
      }
    }

    this.lifetimeByScope = loadScopeMap(data['lifetime_by_scope'])

    this.daysByScope = {}
    const rawDaysByScope = data['days_by_scope']
    if (rawDaysByScope && typeof rawDaysByScope === 'object' && !Array.isArray(rawDaysByScope)) {
      for (const [dayKey, scopes] of Object.entries(rawDaysByScope as Record<string, unknown>)) {
        const parsedDay = parseUsageDateKey(dayKey)
        if (!parsedDay) continue
        const loaded = loadScopeMap(scopes)
        const existing = this.daysByScope[parsedDay]
        if (existing) {
          mergeScopeMaps(existing, loaded)
        } else {
          this.daysByScope[parsedDay] = loaded
        }
      }
    }

    this.hoursByScope = {}
    const rawHoursByScope = data['hours_by_scope']
    if (rawHoursByScope && typeof rawHoursByScope === 'object' && !Array.isArray(rawHoursByScope)) {
      for (const [rawHourKey, scopes] of Object.entries(
        rawHoursByScope as Record<string, unknown>,
      )) {
        const hourKey = normalizeHourKey(rawHourKey)
        if (!hourKey) continue
        const loaded = loadScopeMap(scopes)
        const existing = this.hoursByScope[hourKey]
        if (existing) {
          mergeScopeMaps(existing, loaded)
        } else {
          this.hoursByScope[hourKey] = loaded
        }
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return
    const sortRecord = <V>(rec: Record<string, V>): Record<string, V> =>
      Object.fromEntries(Object.entries(rec).sort(([a], [b]) => a.localeCompare(b)))

    const payload: PersistedUsageStatsState = {
      schema_version: SCHEMA_VERSION,
      updated_at: new Date().toISOString(),
      checkpoint: this.checkpoint,
      checkpoints: this.checkpoints,
      pending_thinking_starts: this.pendingThinkingStarts,
      pending_tool_calls: this.pendingToolCalls,
      compression_tracking_since: this.compressionTrackingSince,
      bubble_history: this.bubbleHistory,
      lifetime: this.lifetime,
      days: sortRecord(this.days),
      hours: sortRecord(this.hours),
      hours_by_scope: sortRecord(this.hoursByScope),
      lifetime_by_scope: this.lifetimeByScope,
      days_by_scope: sortRecord(this.daysByScope),
    }
    try {
      atomicWriteJsonSync(this.filePath, payload)
    } catch (err) {
      log.warn(`Failed to persist usage stats state ${this.filePath}:`, err)
      throw err
    }
  }

  private dayBucket(dayKey: string): RawUsageBucket {
    return (this.days[dayKey] ??= newRawBucket())
  }

  private hourBucket(hourKey: string): RawUsageBucket {
    return (this.hours[hourKey] ??= newRawBucket())
  }

  private dayScopeBucket(dayKey: string, scope: string): RawUsageBucket {
    const scopes = (this.daysByScope[dayKey] ??= newScopeBuckets())
    return (scopes[scope] ??= newRawBucket())
  }

  private hourScopeBucket(hourKey: string, scope: string): RawUsageBucket {
    const scopes = (this.hoursByScope[hourKey] ??= newScopeBuckets())
    return (scopes[scope] ??= newRawBucket())
  }

  private lifetimeScopeBucket(scope: string): RawUsageBucket {
    return (this.lifetimeByScope[scope] ??= newRawBucket())
  }

  private eventBuckets(
    timestamp: string | undefined,
    scope: string,
  ): { dayKey: string; targets: RawUsageBucket[] } {
    const ms = timestamp ? Date.parse(timestamp) : Number.NaN
    const dt = Number.isFinite(ms) ? new Date(ms) : new Date()
    const dayKey = localDateKey(dt)
    const hourKey = localHourKey(dt)
    return {
      dayKey,
      targets: [
        this.dayBucket(dayKey),
        this.hourBucket(hourKey),
        this.lifetime,
        this.dayScopeBucket(dayKey, scope),
        this.hourScopeBucket(hourKey, scope),
        this.lifetimeScopeBucket(scope),
      ],
    }
  }

  setModelPrices(prices: ModelPriceSpec[]): void {
    this.modelPrices = [...prices]
  }

  getModelPrices(): ModelPriceSpec[] {
    return [...this.modelPrices]
  }

  /**
   * Lifetime average wall-clock seconds of one model call in `scope`: for
   * `provider/model` when it has timed samples, else for `model`, else for the
   * whole scope. `null` when nothing was timed.
   */
  averageThinkingSeconds(scope: string, provider: string, model: string): number | null {
    const bucket = this.lifetimeByScope[normalizeUsageScope(scope, 'main')]
    if (!bucket) return null
    const average = (calls: number | undefined, seconds: number | undefined): number | null =>
      calls !== undefined && seconds !== undefined && calls > 0 && seconds > 0
        ? seconds / calls
        : null
    const modelKey = normPart(model, 'unknown')
    const byProviderModel = bucket.by_provider_model[`${normPart(provider, 'unknown')}/${modelKey}`]
    const byModel = bucket.by_model[modelKey]
    return (
      (byProviderModel &&
        average(byProviderModel.thinking_calls, byProviderModel.thinking_seconds)) ??
      (byModel && average(byModel.thinking_calls, byModel.thinking_seconds)) ??
      average(bucket.thinking_calls, bucket.thinking_seconds)
    )
  }

  recordLlmCall(entry: {
    scope?: string
    provider: string
    model: string
    usage: Record<string, number>
    durationMs?: number
    timestamp?: string
  }): void {
    const scope = normalizeUsageScope(entry.scope, 'main')
    const provider = normPart(entry.provider, 'unknown')
    const model = normPart(entry.model, 'unknown')
    const inputTokens = intVal(entry.usage['input_tokens'])
    const outputTokens = intVal(entry.usage['output_tokens'])
    const cachedTokens = intVal(entry.usage['cached_tokens'])
    const reasoningTokens = intVal(entry.usage['reasoning_tokens'])
    const durationMs = Math.max(0, Math.trunc(entry.durationMs ?? 0))
    const tracked = inputTokens > 0 || outputTokens > 0
    const hasReasoning = reasoningTokens > 0
    const hasThinking = durationMs > 0 || reasoningTokens > 0
    const pmKey = `${provider}/${model}`

    const { targets } = this.eventBuckets(entry.timestamp, scope)
    const applyLlmToModel = (m: RawModelBucket) => {
      m.llm_calls += 1
      if (tracked) m.tracked_calls += 1
      m.input_tokens += inputTokens
      m.output_tokens += outputTokens
      m.cached_tokens += cachedTokens
      m.reasoning_tokens += reasoningTokens
      if (hasReasoning) {
        m.reasoning_tracked_calls += 1
        m.reasoning_tracked_output_tokens += outputTokens
      }
      if (hasThinking) {
        m.thinking_calls = (m.thinking_calls ?? 0) + 1
        m.thinking_seconds = (m.thinking_seconds ?? 0) + durationMs / 1000
      }
    }

    for (const bucket of targets) {
      bucket.llm_calls += 1
      if (tracked) bucket.tracked_calls += 1
      bucket.input_tokens += inputTokens
      bucket.output_tokens += outputTokens
      bucket.cached_tokens += cachedTokens
      bucket.reasoning_tokens += reasoningTokens
      if (hasReasoning) {
        bucket.reasoning_tracked_calls += 1
        bucket.reasoning_tracked_output_tokens += outputTokens
      }
      if (hasThinking) {
        bucket.thinking_calls += 1
        bucket.thinking_seconds += durationMs / 1000
      }

      const mBucket = bucket.by_model[model] ?? (bucket.by_model[model] = newModelBucket())
      applyLlmToModel(mBucket)

      const pmBucket =
        bucket.by_provider_model[pmKey] ??
        (bucket.by_provider_model[pmKey] = newProviderModelBucket(provider, model))
      applyLlmToModel(pmBucket)
    }

    this.persist()
  }

  recordToolCall(entry: {
    toolName: string
    isError: boolean
    scope?: string
    timestamp?: string
  }): void {
    const scope = normalizeUsageScope(entry.scope, 'main')
    const toolName = normPart(entry.toolName, 'unknown')
    const { targets } = this.eventBuckets(entry.timestamp, scope)

    for (const bucket of targets) {
      bucket.tool_calls += 1
      if (entry.isError) bucket.tool_errors += 1
      else bucket.tool_successes += 1
      bucket.tools[toolName] = (bucket.tools[toolName] ?? 0) + 1
      const outcome =
        bucket.tool_outcomes[toolName] ??
        (bucket.tool_outcomes[toolName] = { calls: 0, successes: 0, errors: 0 })
      outcome.calls += 1
      if (entry.isError) outcome.errors += 1
      else outcome.successes += 1
    }

    this.persist()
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
    const scope = normalizeUsageScope(entry.scope, 'bubble')
    const cycles = intVal(entry.cycles)
    const elapsedSeconds = floatVal(entry.elapsedSeconds)
    const { targets } = this.eventBuckets(entry.timestamp, scope)

    for (const bucket of targets) {
      bucket.bubble_runs += 1
      if (entry.status === 'done') bucket.bubble_done += 1
      else if (entry.status === 'error') bucket.bubble_errors += 1
      else if (entry.status === 'timeout') bucket.bubble_timeouts += 1
      else if (entry.status === 'cancelled') bucket.bubble_cancelled += 1
      bucket.bubble_cycles += cycles
      bucket.bubble_elapsed_seconds += elapsedSeconds
      if (entry.resumed) bucket.bubble_resumes += 1
      if (entry.maxCyclesReached) bucket.bubble_max_cycles_reached += 1
    }

    this.persist()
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
    const trig =
      entry.trigger === 'automatic' || entry.trigger === 'admin' || entry.trigger === 'tool'
        ? entry.trigger
        : 'other'
    const messagesCompressed = intVal(entry.messagesCompressed)
    const durationMs = intVal(entry.durationMs)
    const summaryCalls = intVal(entry.summaryCalls)
    const summaryInputTokens = intVal(entry.summaryInputTokens)
    const summaryOutputTokens = intVal(entry.summaryOutputTokens)
    const summaryReasoningTokens = Math.min(
      summaryOutputTokens,
      intVal(entry.summaryReasoningTokens),
    )
    const summaryCachedTokens = intVal(entry.summaryCachedTokens)
    const summaryTrackedCalls = summaryInputTokens > 0 || summaryOutputTokens > 0 ? summaryCalls : 0
    const summaryContentOutputTokens = Math.max(0, summaryOutputTokens - summaryReasoningTokens)

    const { dayKey, targets } = this.eventBuckets(ts, 'summary')
    if (this.compressionTrackingSince === null || dayKey < this.compressionTrackingSince) {
      this.compressionTrackingSince = dayKey
    }

    for (const bucket of targets) {
      bucket.memory_compressions += 1
      bucket.messages_compressed += messagesCompressed
      bucket.memory_compression_duration_ms += durationMs
      bucket.memory_compression_summary_calls += summaryCalls
      bucket.memory_compression_summary_tracked_calls += summaryTrackedCalls
      bucket.memory_compression_input_tokens += summaryInputTokens
      bucket.memory_compression_output_tokens += summaryOutputTokens
      bucket.memory_compression_reasoning_tokens += summaryReasoningTokens
      bucket.memory_compression_content_output_tokens += summaryContentOutputTokens
      if (summaryReasoningTokens > 0) bucket.memory_compression_reasoning_compressions += 1
      bucket.memory_compression_cached_tokens += summaryCachedTokens
      bucket.memory_compression_triggers[trig] += 1
      if (!bucket.last_memory_compression_at || ts > bucket.last_memory_compression_at) {
        bucket.last_memory_compression_at = ts
      }
    }

    this.persist()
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
    const scope = normalizeUsageScope(entry.scope, 'main')
    const mode = entry.mode ?? 'explicit'
    const { targets } = this.eventBuckets(entry.timestamp, scope)

    for (const bucket of targets) {
      const skill =
        bucket.skills[name] ??
        (bucket.skills[name] = {
          explicit_attempts: 0,
          explicit_successes: 0,
          explicit_errors: 0,
          automatic_loads: 0,
        })
      if (mode === 'automatic') {
        bucket.automatic_skill_loads += 1
        skill.automatic_loads += 1
      } else {
        bucket.skill_load_attempts += 1
        skill.explicit_attempts += 1
        if (entry.isError) {
          bucket.skill_load_errors += 1
          skill.explicit_errors += 1
        } else {
          bucket.skill_load_successes += 1
          skill.explicit_successes += 1
        }
      }
    }

    this.persist()
  }

  private summarizeDateRange(
    startKey: string,
    endKey: string,
    prices: readonly ModelPriceSpec[],
  ): UsageWindowSummary {
    const aggBucket = newRawBucket()
    const aggScopes = newScopeBuckets()
    for (const [dayKey, dayBucket] of Object.entries(this.days)) {
      if (dayKey >= startKey && dayKey <= endKey) {
        mergeRawBucket(aggBucket, dayBucket)
      }
    }
    for (const [dayKey, dayScopes] of Object.entries(this.daysByScope)) {
      if (dayKey >= startKey && dayKey <= endKey) {
        mergeScopeMaps(aggScopes, dayScopes)
      }
    }
    return finalizeWindow(aggBucket, aggScopes, prices)
  }

  private dailyRange(
    startKey: string,
    endKey: string,
    prices: readonly ModelPriceSpec[],
  ): DailyUsageBucket[] {
    const span = diffDaysInclusive(startKey, endKey)
    const out: DailyUsageBucket[] = []
    for (let i = 0; i < span; i += 1) {
      const dayKey = shiftDateKey(startKey, i)
      const dayBucket = this.days[dayKey] ?? newRawBucket()
      const dayScopes = this.daysByScope[dayKey] ?? newScopeBuckets()
      out.push({
        date: dayKey,
        ...finalizeWindow(dayBucket, dayScopes, prices),
      })
    }
    return out
  }

  private intradayRange(dateKey: string, prices: readonly ModelPriceSpec[]): IntradayUsageBucket[] {
    const out: IntradayUsageBucket[] = []
    for (let hour = 0; hour < 24; hour += 1) {
      const hourKey = `${dateKey}T${String(hour).padStart(2, '0')}:00:00`
      const bounds = localHourBoundsIso(dateKey, hour)
      const hourBucket = this.hours[hourKey] ?? newRawBucket()
      const hourScopes = this.hoursByScope[hourKey] ?? newScopeBuckets()
      out.push({
        start_time: bounds.startTime,
        end_time: bounds.endTime,
        ...finalizeWindow(hourBucket, hourScopes, prices),
      })
    }
    return out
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
    const yesterdayKey = shiftDateKey(todayKey, -1)
    const last7StartKey = shiftDateKey(todayKey, -6)
    const prev7StartKey = shiftDateKey(todayKey, -13)
    const prev7EndKey = shiftDateKey(todayKey, -7)
    const last30StartKey = shiftDateKey(todayKey, -29)
    const prev30StartKey = shiftDateKey(todayKey, -59)
    const prev30EndKey = shiftDateKey(todayKey, -30)

    const trackedDays = Object.entries(this.days)
      .filter(([, bucket]) => bucketHasData(bucket))
      .map(([dayKey]) => dayKey)
      .sort()
    const trackingSinceDate = trackedDays[0] ?? null
    const compressionSinceDate = this.compressionTrackingSince ?? todayKey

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
      selectedRange = {
        start_date: parsedStart,
        end_date: parsedEnd,
        previous_start_date: prevStart,
        previous_end_date: prevEnd,
        stats: this.summarizeDateRange(parsedStart, parsedEnd, prices),
        previous: this.summarizeDateRange(prevStart, prevEnd, prices),
        daily: this.dailyRange(parsedStart, parsedEnd, prices),
        ...(parsedStart === parsedEnd ? { intraday: this.intradayRange(parsedStart, prices) } : {}),
      }
    }

    return {
      today: this.summarizeDateRange(todayKey, todayKey, prices),
      last_7_days: this.summarizeDateRange(last7StartKey, todayKey, prices),
      last_30_days: this.summarizeDateRange(last30StartKey, todayKey, prices),
      lifetime: finalizeWindow(this.lifetime, this.lifetimeByScope, prices),
      previous: {
        today: this.summarizeDateRange(yesterdayKey, yesterdayKey, prices),
        last_7_days: this.summarizeDateRange(prev7StartKey, prev7EndKey, prices),
        last_30_days: this.summarizeDateRange(prev30StartKey, prev30EndKey, prices),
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

  /**
   * Builds an in-memory `UsageStatsStore` whose raw lifetime, daily, hourly,
   * and per-scope buckets are the sum of all given stores. Ratios (cache rate,
   * averages, pricing coverage) are computed afterwards during `report()`.
   */
  static merge(
    stores: readonly UsageStatsStore[],
    options: { modelPrices?: readonly ModelPriceSpec[] } = {},
  ): UsageStatsStore {
    const merged = new UsageStatsStore(':memory:', {
      modelPrices: options.modelPrices ? [...options.modelPrices] : [],
    })
    for (const store of stores) {
      mergeRawBucket(merged.lifetime, store.lifetime)
      mergeScopeMaps(merged.lifetimeByScope, store.lifetimeByScope)
      for (const [dayKey, bucket] of Object.entries(store.days)) {
        mergeRawBucket(merged.dayBucket(dayKey), bucket)
      }
      for (const [dayKey, scopes] of Object.entries(store.daysByScope)) {
        mergeScopeMaps((merged.daysByScope[dayKey] ??= newScopeBuckets()), scopes)
      }
      for (const [hourKey, bucket] of Object.entries(store.hours)) {
        mergeRawBucket(merged.hourBucket(hourKey), bucket)
      }
      for (const [hourKey, scopes] of Object.entries(store.hoursByScope)) {
        mergeScopeMaps((merged.hoursByScope[hourKey] ??= newScopeBuckets()), scopes)
      }
      if (
        store.compressionTrackingSince &&
        (merged.compressionTrackingSince === null ||
          store.compressionTrackingSince < merged.compressionTrackingSince)
      ) {
        merged.compressionTrackingSince = store.compressionTrackingSince
      }
    }
    return merged
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
}
