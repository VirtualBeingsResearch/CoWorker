import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ModelPriceSpec } from './config.js'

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
  total_tokens: number
  avg_tokens_per_call: number | null
  cache_rate: number | null
}

export interface UsageWindowSummary extends UsageModelStats {
  estimated_costs: Record<string, number>
  priced_tokens: number
  unpriced_tokens: number
  pricing_coverage: number | null
  tool_calls: number
  tool_successes: number
  tool_errors: number
  tool_incomplete: number
  tool_success_rate: number | null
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
  skills: Record<string, number>
  by_scope: Record<string, UsageModelStats>
}

export interface DailyUsageBucket {
  date: string
  llm_calls: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  total_tokens: number
  tool_calls: number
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
}

interface ToolRow {
  timestamp: string
  tool_name: string
  is_error: number
}

function createEmptyModelStats(): UsageModelStats {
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
    total_tokens: 0,
    avg_tokens_per_call: null,
    cache_rate: null,
  }
}

function finalizeModelStats(s: UsageModelStats): UsageModelStats {
  const total = s.input_tokens + s.output_tokens
  s.total_tokens = total
  s.content_output_tokens = Math.max(0, s.output_tokens - s.reasoning_tokens)
  s.untracked_calls = Math.max(0, s.llm_calls - s.tracked_calls)
  s.tracking_coverage = s.llm_calls > 0 ? s.tracked_calls / s.llm_calls : null
  s.exact_coverage = s.llm_calls > 0 ? s.exact_calls / s.llm_calls : null
  s.avg_tokens_per_call = s.llm_calls > 0 ? Math.round(total / s.llm_calls) : null
  s.cache_rate = s.input_tokens > 0 ? s.cached_tokens / s.input_tokens : null
  return s
}

function addLlmToStats(target: UsageModelStats, row: LlmRow): void {
  target.llm_calls += 1
  if (row.input_tokens > 0 || row.output_tokens > 0) {
    target.tracked_calls += 1
    target.exact_calls += 1
  }
  target.input_tokens += row.input_tokens
  target.output_tokens += row.output_tokens
  target.cached_tokens += row.cached_tokens
  target.reasoning_tokens += row.reasoning_tokens
}

export function applyPricingToWindow(
  win: UsageWindowSummary,
  modelPrices: readonly ModelPriceSpec[],
): UsageWindowSummary {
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

/**
 * Persistent SQLite-backed UsageStatsStore surviving restarts with genuine
 * time-windowed aggregations (`today`, `last_7_days`, `last_30_days`, `lifetime`,
 * `previous`, `daily`, and `by_scope`).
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
        is_error INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_tool_usage_ts ON tool_usage_events (timestamp);
    `)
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

  recordToolCall(entry: { toolName: string; isError: boolean; timestamp?: string }): void {
    const ts = entry.timestamp ?? new Date().toISOString()
    this.db
      .prepare('INSERT INTO tool_usage_events (timestamp, tool_name, is_error) VALUES (?, ?, ?)')
      .run(ts, entry.toolName, entry.isError ? 1 : 0)
  }

  private summarizeRange(
    startIso: string | null,
    endIso: string | null,
    prices: readonly ModelPriceSpec[],
  ): UsageWindowSummary {
    const llmRows = (
      startIso && endIso
        ? this.db
            .prepare(
              'SELECT timestamp, scope, provider, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens FROM llm_usage_events WHERE timestamp >= ? AND timestamp < ?',
            )
            .all(startIso, endIso)
        : startIso
          ? this.db
              .prepare(
                'SELECT timestamp, scope, provider, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens FROM llm_usage_events WHERE timestamp >= ?',
              )
              .all(startIso)
          : this.db
              .prepare(
                'SELECT timestamp, scope, provider, model, input_tokens, output_tokens, cached_tokens, reasoning_tokens FROM llm_usage_events',
              )
              .all()
    ) as unknown as LlmRow[]

    const toolRows = (
      startIso && endIso
        ? this.db
            .prepare(
              'SELECT timestamp, tool_name, is_error FROM tool_usage_events WHERE timestamp >= ? AND timestamp < ?',
            )
            .all(startIso, endIso)
        : startIso
          ? this.db
              .prepare(
                'SELECT timestamp, tool_name, is_error FROM tool_usage_events WHERE timestamp >= ?',
              )
              .all(startIso)
          : this.db.prepare('SELECT timestamp, tool_name, is_error FROM tool_usage_events').all()
    ) as unknown as ToolRow[]

    const overall = createEmptyModelStats()
    const byModel = new Map<string, UsageModelStats>()
    const byProviderModel = new Map<
      string,
      UsageModelStats & {
        provider: string
        model: string
        currency: string | null
        estimated_cost: number | null
      }
    >()
    const byScope = new Map<string, UsageModelStats>()

    for (const row of llmRows) {
      addLlmToStats(overall, row)

      const mStats = byModel.get(row.model) ?? createEmptyModelStats()
      addLlmToStats(mStats, row)
      byModel.set(row.model, mStats)

      const pmKey = `${row.provider}/${row.model}`
      const pmStats = byProviderModel.get(pmKey) ?? {
        ...createEmptyModelStats(),
        provider: row.provider,
        model: row.model,
        currency: null,
        estimated_cost: null,
      }
      addLlmToStats(pmStats, row)
      byProviderModel.set(pmKey, pmStats)

      const sStats = byScope.get(row.scope) ?? createEmptyModelStats()
      addLlmToStats(sStats, row)
      byScope.set(row.scope, sStats)
    }

    finalizeModelStats(overall)
    const byModelObj: Record<string, UsageModelStats> = {}
    for (const [k, v] of byModel.entries()) byModelObj[k] = finalizeModelStats(v)
    const byPmObj: UsageWindowSummary['by_provider_model'] = {}
    for (const [k, v] of byProviderModel.entries()) {
      finalizeModelStats(v)
      byPmObj[k] = v
    }
    const byScopeObj: Record<string, UsageModelStats> = {}
    for (const [k, v] of byScope.entries()) byScopeObj[k] = finalizeModelStats(v)

    let toolCalls = 0
    let toolSuccesses = 0
    let toolErrors = 0
    const toolsCount: Record<string, number> = {}
    const toolOutcomes: UsageWindowSummary['tool_outcomes'] = {}

    for (const row of toolRows) {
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

    return applyPricingToWindow(
      {
        ...overall,
        estimated_costs: {},
        priced_tokens: 0,
        unpriced_tokens: overall.total_tokens,
        pricing_coverage: null,
        tool_calls: toolCalls,
        tool_successes: toolSuccesses,
        tool_errors: toolErrors,
        tool_incomplete: 0,
        tool_success_rate: toolCalls > 0 ? toolSuccesses / toolCalls : null,
        by_model: byModelObj,
        by_provider_model: byPmObj,
        tools: toolsCount,
        tool_outcomes: toolOutcomes,
        skills: {},
        by_scope: byScopeObj,
      },
      prices,
    )
  }

  private dailyBuckets(startIso: string): DailyUsageBucket[] {
    const llmRows = this.db
      .prepare(
        'SELECT timestamp, input_tokens, output_tokens, cached_tokens FROM llm_usage_events WHERE timestamp >= ?',
      )
      .all(startIso) as unknown as Array<{
      timestamp: string
      input_tokens: number
      output_tokens: number
      cached_tokens: number
    }>
    const toolRows = this.db
      .prepare('SELECT timestamp FROM tool_usage_events WHERE timestamp >= ?')
      .all(startIso) as unknown as Array<{ timestamp: string }>

    const byDate = new Map<string, DailyUsageBucket>()
    const ensure = (day: string) => {
      let b = byDate.get(day)
      if (!b) {
        b = {
          date: day,
          llm_calls: 0,
          input_tokens: 0,
          output_tokens: 0,
          cached_tokens: 0,
          total_tokens: 0,
          tool_calls: 0,
        }
        byDate.set(day, b)
      }
      return b
    }

    for (const r of llmRows) {
      const b = ensure(r.timestamp.slice(0, 10))
      b.llm_calls += 1
      b.input_tokens += r.input_tokens
      b.output_tokens += r.output_tokens
      b.cached_tokens += r.cached_tokens
      b.total_tokens += r.input_tokens + r.output_tokens
    }
    for (const r of toolRows) {
      ensure(r.timestamp.slice(0, 10)).tool_calls += 1
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
  }

  snapshot(now = new Date(), modelPrices?: readonly ModelPriceSpec[]): Record<string, unknown> {
    const prices = modelPrices ?? this.modelPrices
    const startOfToday = new Date(now)
    startOfToday.setHours(0, 0, 0, 0)
    const dayMs = 86_400_000

    const todayStart = startOfToday.toISOString()
    const yesterdayStart = new Date(startOfToday.getTime() - dayMs).toISOString()
    const last7Start = new Date(startOfToday.getTime() - 6 * dayMs).toISOString()
    const prev7Start = new Date(startOfToday.getTime() - 13 * dayMs).toISOString()
    const last30Start = new Date(startOfToday.getTime() - 29 * dayMs).toISOString()
    const prev30Start = new Date(startOfToday.getTime() - 59 * dayMs).toISOString()

    return {
      today: this.summarizeRange(todayStart, null, prices),
      last_7_days: this.summarizeRange(last7Start, null, prices),
      last_30_days: this.summarizeRange(last30Start, null, prices),
      lifetime: this.summarizeRange(null, null, prices),
      previous: {
        today: this.summarizeRange(yesterdayStart, todayStart, prices),
        last_7_days: this.summarizeRange(prev7Start, last7Start, prices),
        last_30_days: this.summarizeRange(prev30Start, last30Start, prices),
      },
      daily: this.dailyBuckets(last30Start),
      today_intraday: [],
      generated_at: now.toISOString(),
      tracking_since: this.trackingSince,
      compression_tracking_since: null,
    }
  }

  close(): void {
    this.db.close()
  }
}
