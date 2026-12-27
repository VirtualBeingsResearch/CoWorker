import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react'
import { DataTable, FilterBar } from '@coworker/ui/patterns'
import { Tag, Button, ProgressBar } from '@coworker/ui/primitives'
import {
  ArrowUpRight,
  CalendarRange,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Download,
  FileJson,
  FileText,
  Hammer,
  Orbit,
  RefreshCw,
  Sparkles,
  SquareArrowOutUpRight,
  TriangleAlert,
  X,
} from 'lucide-react'

import type {
  UsageIntradayStats,
  UsageModelStats,
  UsageProviderModelStats,
  UsageStats,
  UsageSubjectReport,
  UsageWindowStats,
} from '../api/types'
import { t, useAdminI18n } from '../i18n/admin'
import { formatDate, formatDateTime, formatTime, localDateKey } from '../lib/dateTime'
import {
  ADMIN_USAGE_WINDOWS,
  USAGE_SCOPE_LABELS,
  USAGE_SCOPE_ORDER,
  clampPercent,
  costEntries,
  formatCacheRate,
  formatCount,
  formatCostSummary,
  formatCurrencyAmount,
  formatTokenUnits,
  totalFromModelStats,
  usageModelLabel,
  usageCost,
  usageScopeClassName,
  type UsageWindowKey,
} from '../lib/usageStats'
import { CurrencyCostSummary } from './CurrencyCostSummary'
import { usePageChrome } from './pageChrome'

type AdminUsageAnalyticsProps = {
  stats: UsageStats | null
  loading: boolean
  error: string
  onReload: () => void | Promise<void>
  onLoadRange: (startDate: string, endDate: string) => Promise<UsageStats>
  onOpenLogs: (startTime?: string, endTime?: string, eventType?: string) => void
  pricingHref: string
  /** Subject switcher published to the shell's topbar, next to the page title. */
  subjectPicker?: ReactNode
  /** Per-subject summaries shown alongside the combined report. */
  subjects?: UsageSubjectReport[]
  /** Id of the subject highlighted in the breakdown ('all', 'main', or a sprite id). */
  activeSubjectId?: string
  onSwitchSubject?: (subjectId: string) => void
}

const DETAIL_LIMIT = 8

type AnalyticsWindowKey = UsageWindowKey | 'custom'
type DateSelectionMode = 'single' | 'range'
type UsageScopeKey = 'all' | string
type UsageDailyStats = UsageWindowStats & { date: string }
type UsageTrendMetric = 'tokens' | `currency:${string}`

function finite(value?: number | null): number {
  const numeric = Number(value ?? 0)
  return Number.isFinite(numeric) ? numeric : 0
}

function formatDurationSeconds(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  const rounded = Math.round(value)
  if (rounded >= 60) {
    return t('{{minutes}}分 {{seconds}}秒', {
      minutes: Math.floor(rounded / 60),
      seconds: String(rounded % 60).padStart(2, '0'),
    })
  }
  if (value < 10 && Math.abs(value - rounded) >= 0.05) {
    return t('{{seconds}}秒', { seconds: value.toFixed(1) })
  }
  return t('{{seconds}}秒', { seconds: rounded })
}

function formatOptionalTokenUnits(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatTokenUnits(value) : '—'
}

function shiftIsoDate(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number)
  const shifted = new Date(Date.UTC(year, month - 1, day + days))
  return shifted.toISOString().slice(0, 10)
}

function latestReportDate(stats: UsageStats): string {
  return localDateKey(stats.generated_at || new Date())
}

function scopedWindow(
  stats: UsageWindowStats | undefined,
  scope: UsageScopeKey,
): UsageWindowStats | undefined {
  if (!stats || scope === 'all') return stats
  return stats.by_scope?.[scope] || {}
}

function scopedDaily(items: UsageDailyStats[], scope: UsageScopeKey): UsageDailyStats[] {
  if (scope === 'all') return items
  return items.map((item) => ({ date: item.date, ...(item.by_scope?.[scope] || {}) }))
}

function scopedIntraday(items: UsageIntradayStats[], scope: UsageScopeKey): UsageIntradayStats[] {
  if (scope === 'all') return items
  return items.map((item) => ({
    start_time: item.start_time,
    end_time: item.end_time,
    ...(item.by_scope?.[scope] || {}),
  }))
}

function comparisonFor(
  current: number,
  previous: number | null | undefined,
  previousValue: string,
) {
  if (typeof previous !== 'number' || !Number.isFinite(previous)) {
    return { label: '—', detail: t('暂无可比基线') }
  }
  if (previous === 0) {
    if (current === 0) return { label: '0%', detail: t('与上一周期持平') }
    return { label: t('新增'), detail: t('上一周期为零') }
  }
  const rate = ((current - previous) / previous) * 100
  return {
    label: `${rate > 0 ? '+' : ''}${rate.toFixed(1)}%`,
    detail: t('上一周期 {{value}}', { value: previousValue }),
  }
}

function metricCurrency(metric: UsageTrendMetric): string | null {
  return metric === 'tokens' ? null : metric.slice('currency:'.length)
}

function trendValue(stats: UsageWindowStats | undefined, metric: UsageTrendMetric): number {
  const currency = metricCurrency(metric)
  return currency ? usageCost(stats, currency) : finite(stats?.total_tokens)
}

function formatTrendValue(value: number, metric: UsageTrendMetric, language: 'zh' | 'en'): string {
  const currency = metricCurrency(metric)
  return currency ? formatCurrencyAmount(currency, value, language) : formatTokenUnits(value)
}

function csvCell(value: string | number): string {
  const text = String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function downloadText(filename: string, content: string, type: string) {
  const blob = new Blob([content], { type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

function exportCsv(
  stats: UsageStats,
  daily: Array<UsageWindowStats & { date: string }> = stats.daily || [],
  scope: UsageScopeKey = 'all',
  windowStats?: UsageWindowStats,
) {
  const currencies = Array.from(
    new Set([
      ...costEntries(windowStats?.estimated_costs).map(([currency]) => currency),
      ...daily.flatMap((item) => costEntries(item.estimated_costs).map(([currency]) => currency)),
    ]),
  ).sort()
  const columns = [
    'date',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'reasoning_tokens',
    'content_output_tokens',
    'reasoning_output_share',
    'reasoning_tracking_coverage',
    'avg_reasoning_tokens_per_call',
    'total_tokens',
    'llm_calls',
    'exact_calls',
    'estimated_calls',
    'untracked_calls',
    'tool_calls',
    'tool_successes',
    'tool_errors',
    'skill_load_attempts',
    'skill_load_errors',
    'automatic_skill_loads',
    'bubble_runs',
    'bubble_done',
    'bubble_errors',
    'bubble_timeouts',
    'memory_compressions',
    'messages_compressed',
    'memory_compression_summary_calls',
    'memory_compression_total_tokens',
    'memory_compression_reasoning_tokens',
    'memory_compression_content_output_tokens',
    'avg_memory_compression_content_tokens',
    'avg_memory_compression_reasoning_tokens',
    'memory_compression_reasoning_coverage',
    'priced_tokens',
    'unpriced_tokens',
    'pricing_coverage',
    ...currencies.map((currency) => `estimated_cost_${currency.toLowerCase()}`),
  ]
  const rows = daily.map((item) =>
    columns
      .map((column) => {
        if (column === 'date') return csvCell(item.date)
        if (column === 'pricing_coverage') return csvCell(item.pricing_coverage ?? '')
        if (column.startsWith('estimated_cost_')) {
          const currency = column.slice('estimated_cost_'.length).toUpperCase()
          return csvCell(item.estimated_costs?.[currency] ?? '')
        }
        return csvCell(finite(item[column as keyof UsageWindowStats] as number))
      })
      .join(','),
  )
  const stamp = localDateKey(stats.generated_at || new Date())
  const scopeSuffix = scope === 'all' ? '' : `-${scope}`
  downloadText(
    `coworker-runtime${scopeSuffix}-${stamp}.csv`,
    `\uFEFF${columns.join(',')}\n${rows.join('\n')}\n`,
    'text/csv;charset=utf-8',
  )
}

function exportJson(
  stats: UsageStats,
  scope: UsageScopeKey = 'all',
  windowKey?: AnalyticsWindowKey,
  windowStats?: UsageWindowStats,
  daily: UsageDailyStats[] = [],
) {
  const stamp = localDateKey(stats.generated_at || new Date())
  const payload =
    scope === 'all'
      ? stats
      : {
          scope,
          window: windowKey,
          generated_at: stats.generated_at,
          tracking_since: stats.tracking_since,
          compression_tracking_since: stats.compression_tracking_since,
          stats: windowStats,
          daily,
        }
  downloadText(
    `coworker-runtime${scope === 'all' ? '' : `-${scope}`}-${stamp}.json`,
    `${JSON.stringify(payload, null, 2)}\n`,
    'application/json;charset=utf-8',
  )
}

function MetricCard({
  label,
  value,
  detail,
  onActivate,
  actionLabel,
}: {
  label: string
  value: ReactNode
  detail: ReactNode
  onActivate?: () => void
  actionLabel?: string
}) {
  const className = 'hub-metric usage-analytics-metric'
  const content = (
    <>
      <span className="usage-metric-label">{label}</span>
      <span className="usage-metric-glyph" aria-hidden="true">
        <SquareArrowOutUpRight size={14} />
      </span>
      <strong className="usage-analytics-metric-value">{value}</strong>
      <small>{detail}</small>
    </>
  )
  if (onActivate) {
    return (
      <button
        type="button"
        className={className}
        onClick={onActivate}
        aria-label={actionLabel || label}
        title={actionLabel}
      >
        {content}
      </button>
    )
  }
  return <article className={className}>{content}</article>
}

function DetailToggle({
  expanded,
  label,
  total,
  onToggle,
}: {
  expanded: boolean
  label: string
  total: number
  onToggle: () => void
}) {
  if (total <= DETAIL_LIMIT) return null
  const accessibleLabel = expanded
    ? t('{{section}}：收起', { section: label })
    : t('{{section}}：查看全部 {{count}} 项', { section: label, count: formatCount(total) })
  return (
    <button
      type="button"
      className="usage-list-toggle"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={accessibleLabel}
    >
      {expanded ? t('收起') : t('查看全部 {{count}} 项', { count: formatCount(total) })}
      {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
    </button>
  )
}

function TrendMetricToggle({
  currencies,
  metric,
  onChange,
}: {
  currencies: string[]
  metric: UsageTrendMetric
  onChange: (metric: UsageTrendMetric) => void
}) {
  if (!currencies.length) return null
  return (
    <FilterBar<UsageTrendMetric>
      className="usage-trend-metric-toggle"
      label={t('趋势指标')}
      activeClassName="active"
      appearance="inherit"
      value={metric}
      options={[
        { value: 'tokens', label: 'Token' },
        ...currencies.map((currency) => ({
          value: `currency:${currency}` as const,
          label: currency,
        })),
      ]}
      onChange={onChange}
    />
  )
}

function IntradayTrend({
  items,
  selected,
  metric,
  currencies,
  language,
  onMetricChange,
  onSelect,
  onOpenLogs,
}: {
  items: UsageIntradayStats[]
  selected: UsageIntradayStats
  metric: UsageTrendMetric
  currencies: string[]
  language: 'zh' | 'en'
  onMetricChange: (metric: UsageTrendMetric) => void
  onSelect: (startTime: string) => void
  onOpenLogs: (startTime: string, endTime: string) => void
}) {
  const currency = metricCurrency(metric)
  const maximum = Math.max(1e-12, ...items.map((item) => trendValue(item, metric)))
  const total = items.reduce((sum, item) => sum + trendValue(item, metric), 0)
  let cumulative = 0
  const cumulativePoints = [
    '0,96',
    ...items.map((item, index) => {
      cumulative += trendValue(item, metric)
      const x = ((index + 0.5) / Math.max(1, items.length)) * 1000
      const y = 96 - (cumulative / Math.max(1e-12, total)) * 82
      return `${x.toFixed(1)},${y.toFixed(1)}`
    }),
  ].join(' ')
  const peak = items.reduce<UsageIntradayStats | null>(
    (current, item) =>
      !current || trendValue(item, metric) > trendValue(current, metric) ? item : current,
    null,
  )
  const date = formatDate(selected.start_time)
  const selectedLabel = `${formatTime(selected.start_time, [], { hour: '2-digit', minute: '2-digit' })}–${formatTime(selected.end_time, [], { hour: '2-digit', minute: '2-digit' })}`

  return (
    <section className="admin-panel usage-trend-panel usage-intraday-panel">
      <header>
        <div>
          <h2>{t('{{date}} 日内 {{metric}} 变化', { date, metric: currency || 'Token' })}</h2>
          <p>{t('按本地小时查看增量，并用折线显示当日累计')}</p>
        </div>
        <div className="usage-trend-head-meta">
          {peak && (
            <span>
              {t('峰值')} <b>{formatTrendValue(trendValue(peak, metric), metric, language)}</b> ·{' '}
              {formatTime(peak.start_time, [], { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <TrendMetricToggle currencies={currencies} metric={metric} onChange={onMetricChange} />
          <div className="usage-trend-legend">
            {currency ? (
              <span>
                <i className="cost" />
                {t('本地估算')}
              </span>
            ) : (
              <>
                <span>
                  <i className="input" />
                  {t('输入')}
                </span>
                <span>
                  <i className="output" />
                  {t('输出')}
                </span>
              </>
            )}
            <span>
              <i className="cumulative" />
              {t('累计趋势')}
            </span>
          </div>
        </div>
      </header>
      <div className="usage-intraday-scroll">
        <div
          className="usage-intraday-stage"
          role="group"
          aria-label={t('{{date}} 的 24 小时 {{metric}} 变化', {
            date,
            metric: currency || 'Token',
          })}
        >
          <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
            <polyline points={cumulativePoints} />
          </svg>
          <div className="usage-intraday-bars">
            {items.map((item, index) => {
              const input = finite(item.input_tokens)
              const output = finite(item.output_tokens)
              const itemTotal = trendValue(item, metric)
              const active = item.start_time === selected.start_time
              return (
                <button
                  type="button"
                  className={active ? 'active' : ''}
                  aria-pressed={active}
                  aria-label={
                    currency
                      ? t('{{time}}：本地估算 {{cost}}', {
                          time: formatTime(item.start_time, [], {
                            hour: '2-digit',
                            minute: '2-digit',
                          }),
                          cost: formatTrendValue(itemTotal, metric, language),
                        })
                      : t('{{time}}：输入 {{input}}，输出 {{output}}，共 {{total}} Token', {
                          time: formatTime(item.start_time, [], {
                            hour: '2-digit',
                            minute: '2-digit',
                          }),
                          input: formatCount(input),
                          output: formatCount(output),
                          total: formatCount(itemTotal),
                        })
                  }
                  onClick={() => onSelect(item.start_time)}
                  key={item.start_time}
                >
                  <b>{itemTotal > 0 ? formatTrendValue(itemTotal, metric, language) : ''}</b>
                  <span className="usage-intraday-column">
                    <span
                      className="usage-trend-stack"
                      style={{ '--h': clampPercent((itemTotal / maximum) * 100) } as CSSProperties}
                    >
                      {currency ? (
                        itemTotal > 0 && <i className="cost" style={{ flexGrow: itemTotal }} />
                      ) : (
                        <>
                          {input > 0 && <i className="input" style={{ flexGrow: input }} />}
                          {output > 0 && <i className="output" style={{ flexGrow: output }} />}
                        </>
                      )}
                    </span>
                  </span>
                  <small>
                    {index % 3 === 0
                      ? formatTime(item.start_time, [], { hour: '2-digit', minute: '2-digit' })
                      : ''}
                  </small>
                </button>
              )
            })}
          </div>
        </div>
      </div>
      <div className="usage-intraday-detail">
        <div>
          <span>{t('所选时段')}</span>
          <strong>
            {date} · {selectedLabel}
          </strong>
        </div>
        <div>
          <span>{currency || 'Token'}</span>
          <strong>{formatTrendValue(trendValue(selected, metric), metric, language)}</strong>
          <small>
            {currency
              ? t('定价覆盖率 {{coverage}}', {
                  coverage: formatCacheRate(selected.pricing_coverage),
                })
              : finite(selected.reasoning_tokens) > 0
                ? t('输入 {{input}} / 输出 {{output}} / 思考 {{reasoning}}', {
                    input: formatTokenUnits(selected.input_tokens),
                    output: formatTokenUnits(selected.output_tokens),
                    reasoning: formatTokenUnits(selected.reasoning_tokens),
                  })
                : t('输入 {{input}} / 输出 {{output}}', {
                    input: formatTokenUnits(selected.input_tokens),
                    output: formatTokenUnits(selected.output_tokens),
                  })}
          </small>
        </div>
        <div>
          <span>{t('模型调用')}</span>
          <strong>{formatCount(selected.llm_calls)}</strong>
          <small>
            {finite(selected.avg_reasoning_tokens_per_call) > 0
              ? t('缓存 Token {{count}} · 思考 {{thinking}}/次', {
                  count: formatTokenUnits(selected.cached_tokens),
                  thinking: formatOptionalTokenUnits(selected.avg_reasoning_tokens_per_call),
                })
              : t('缓存 Token {{count}}', { count: formatTokenUnits(selected.cached_tokens) })}
          </small>
        </div>
        <button
          type="button"
          className="ghost mini"
          onClick={() => onOpenLogs(selected.start_time, selected.end_time)}
        >
          <FileText size={13} />
          {t('查看该时段日志')}
        </button>
      </div>
    </section>
  )
}

export function AdminUsageAnalytics({
  stats,
  loading,
  error,
  onReload,
  onLoadRange,
  onOpenLogs,
  pricingHref,
  subjectPicker,
  subjects,
  activeSubjectId,
  onSwitchSubject,
}: AdminUsageAnalyticsProps) {
  const { language } = useAdminI18n()
  const modelTableTitle = useId()
  const [windowKey, setWindowKey] = useState<AnalyticsWindowKey>('last_7_days')
  const [scopeKey, setScopeKey] = useState<UsageScopeKey>('all')
  const [expandedModels, setExpandedModels] = useState(false)
  const [expandedTools, setExpandedTools] = useState(false)
  const [expandedSkills, setExpandedSkills] = useState(false)
  const [dateSelectionMode, setDateSelectionMode] = useState<DateSelectionMode>('range')
  const [rangePickerOpen, setRangePickerOpen] = useState(false)
  const [rangeStart, setRangeStart] = useState('')
  const [rangeEnd, setRangeEnd] = useState('')
  const [rangeLoading, setRangeLoading] = useState(false)
  const [rangeError, setRangeError] = useState('')
  const [customStats, setCustomStats] = useState<UsageStats | null>(null)
  const [selectedIntradayStart, setSelectedIntradayStart] = useState('')
  const [trendMetric, setTrendMetric] = useState<UsageTrendMetric>('tokens')
  // Switching subject invalidates any previously loaded custom date range.
  useEffect(() => {
    setCustomStats(null)
    setRangeError('')
    setSelectedIntradayStart('')
    if (windowKey === 'custom') setWindowKey('last_7_days')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSubjectId])
  const selectedRange = customStats?.selected_range
  const baseWindowStats = windowKey === 'custom' ? selectedRange?.stats : stats?.[windowKey]
  const windowStats = scopedWindow(baseWindowStats, scopeKey)
  const basePreviousStats =
    windowKey === 'custom'
      ? selectedRange?.previous || undefined
      : windowKey === 'lifetime'
        ? undefined
        : stats?.previous?.[windowKey]
  const previousStats = scopedWindow(basePreviousStats, scopeKey)
  const baseDaily = windowKey === 'custom' ? selectedRange?.daily || [] : stats?.daily || []
  const daily = scopedDaily(baseDaily, scopeKey)
  const baseIntraday =
    windowKey === 'today'
      ? stats?.today_intraday || []
      : windowKey === 'custom' && selectedRange?.start_date === selectedRange?.end_date
        ? selectedRange?.intraday || []
        : []
  const intraday = scopedIntraday(baseIntraday, scopeKey)
  const currencies = useMemo(
    () =>
      Array.from(
        new Set([
          ...costEntries(windowStats?.estimated_costs).map(([currency]) => currency),
          ...daily.flatMap((item) =>
            costEntries(item.estimated_costs).map(([currency]) => currency),
          ),
          ...intraday.flatMap((item) =>
            costEntries(item.estimated_costs).map(([currency]) => currency),
          ),
        ]),
      ).sort(),
    [windowStats, daily, intraday],
  )
  const activeTrendMetric =
    trendMetric === 'tokens' || currencies.includes(metricCurrency(trendMetric) || '')
      ? trendMetric
      : 'tokens'
  const currentTrendValue = trendValue(windowStats, activeTrendMetric)
  const previousTrendValue = previousStats
    ? trendValue(previousStats, activeTrendMetric)
    : undefined
  const comparison = comparisonFor(
    currentTrendValue,
    previousTrendValue,
    previousTrendValue === undefined
      ? '—'
      : formatTrendValue(previousTrendValue, activeTrendMetric, language),
  )
  const peakIntraday = intraday.reduce<UsageIntradayStats | null>(
    (peak, item) =>
      !peak || trendValue(item, activeTrendMetric) > trendValue(peak, activeTrendMetric)
        ? item
        : peak,
    null,
  )
  const selectedIntraday =
    intraday.find((item) => item.start_time === selectedIntradayStart) || peakIntraday
  const visibleDaily =
    windowKey !== 'custom' && (windowKey === 'today' || windowKey === 'last_7_days')
      ? daily.slice(-7)
      : daily
  const trendLabelStep = Math.max(1, Math.ceil(visibleDaily.length / 7))
  const maxDailyValue = Math.max(
    1e-12,
    ...visibleDaily.map((item) => trendValue(item, activeTrendMetric)),
  )
  const peakDaily = visibleDaily.reduce<(UsageWindowStats & { date: string }) | null>(
    (peak, item) =>
      !peak || trendValue(item, activeTrendMetric) > trendValue(peak, activeTrendMetric)
        ? item
        : peak,
    null,
  )
  const scopeOptions = useMemo(() => {
    const scopes = baseWindowStats?.by_scope || {}
    const extraScopes = Object.keys(scopes)
      .filter((name) => !USAGE_SCOPE_ORDER.includes(name) && name !== 'unknown')
      .sort()
    const keys = [...USAGE_SCOPE_ORDER, ...extraScopes]
    if (scopes.unknown) keys.push('unknown')
    return keys.filter((name, index) => keys.indexOf(name) === index)
  }, [baseWindowStats])
  // A scope picked in one window or subject may not exist in another (e.g.
  // `memory_extract` before the first extraction); fall back to `all` instead
  // of keeping an empty filter.
  useEffect(() => {
    if (scopeKey !== 'all' && !scopeOptions.includes(scopeKey)) {
      setScopeKey('all')
    }
  }, [scopeKey, scopeOptions])
  const allModelEntries = useMemo(() => {
    if (!windowStats) return []
    const buckets: Record<string, UsageModelStats | UsageProviderModelStats> =
      windowStats.by_provider_model || windowStats.by_model || {}
    return Object.entries(buckets)
      .filter(([, item]) => finite(item.llm_calls) > 0 || totalFromModelStats(item) > 0)
      .sort(
        ([, left], [, right]) =>
          totalFromModelStats(right) - totalFromModelStats(left) ||
          finite(right.llm_calls) - finite(left.llm_calls),
      )
  }, [windowStats])
  const allToolEntries = useMemo(
    () =>
      Object.entries(windowStats?.tool_outcomes || {}).sort(
        ([, left], [, right]) => finite(right.calls) - finite(left.calls),
      ),
    [windowStats],
  )
  const allSkillEntries = useMemo(
    () =>
      Object.entries(windowStats?.skills || {}).sort(
        ([, left], [, right]) =>
          finite(right.explicit_attempts) +
          finite(right.automatic_loads) -
          finite(left.explicit_attempts) -
          finite(left.automatic_loads),
      ),
    [windowStats],
  )
  const modelEntries = expandedModels ? allModelEntries : allModelEntries.slice(0, DETAIL_LIMIT)
  const activeSubjects = useMemo(() => {
    const raw = (windowKey === 'custom' ? customStats?.subjects : stats?.subjects) ?? subjects ?? []
    if (raw.length <= 1) return []
    return raw
      .map((item) => {
        const baseWin = windowKey === 'custom' ? item.selected_range : item[windowKey]
        const metrics = scopeKey === 'all' ? baseWin : baseWin?.by_scope?.[scopeKey]
        return { item, metrics: metrics || {} }
      })
      .filter(
        ({ metrics }) =>
          finite(metrics.total_tokens) > 0 ||
          finite(metrics.llm_calls) > 0 ||
          finite(metrics.tool_calls) > 0 ||
          finite(metrics.bubble_runs) > 0 ||
          finite(metrics.memory_compressions) > 0,
      )
      .sort(
        (left, right) =>
          finite(right.metrics.total_tokens) - finite(left.metrics.total_tokens) ||
          finite(right.metrics.llm_calls) - finite(left.metrics.llm_calls) ||
          (left.item.kind === 'main'
            ? -1
            : right.item.kind === 'main'
              ? 1
              : left.item.name.localeCompare(right.item.name)),
      )
  }, [windowKey, customStats?.subjects, stats?.subjects, subjects, scopeKey])
  const toolEntries = expandedTools ? allToolEntries : allToolEntries.slice(0, DETAIL_LIMIT)
  const skillEntries = expandedSkills ? allSkillEntries : allSkillEntries.slice(0, DETAIL_LIMIT)

  const initializeRange = () => {
    if (!stats || rangeStart || rangeEnd) return
    const latest = latestReportDate(stats)
    const earliest = stats.tracking_since || ''
    const suggestedStart = shiftIsoDate(latest, -6)
    setRangeStart(earliest && suggestedStart < earliest ? earliest : suggestedStart)
    setRangeEnd(latest)
  }

  const selectDateMode = (mode: DateSelectionMode) => {
    if (!stats) return
    const latest = latestReportDate(stats)
    if (mode === 'single') {
      const selectedDate = rangeEnd || rangeStart || latest
      setRangeStart(selectedDate)
      setRangeEnd(selectedDate)
    } else if (!rangeStart || rangeStart === rangeEnd) {
      const earliest = stats.tracking_since || ''
      const selectedEnd = rangeEnd || rangeStart || latest
      const suggestedStart = shiftIsoDate(selectedEnd, -6)
      setRangeStart(earliest && suggestedStart < earliest ? earliest : suggestedStart)
      setRangeEnd(selectedEnd)
    }
    setDateSelectionMode(mode)
    setRangeError('')
  }

  const toggleRangePicker = () => {
    initializeRange()
    setRangeError('')
    if (selectedRange?.stats) setWindowKey('custom')
    setRangePickerOpen((value) => !value)
  }

  const loadSelectedRange = async (startDate: string, endDate: string, close: boolean) => {
    setRangeLoading(true)
    setRangeError('')
    try {
      const next = await onLoadRange(startDate, endDate)
      if (!next.selected_range?.stats) throw new Error(t('所选范围暂不可用'))
      setCustomStats(next)
      setWindowKey('custom')
      if (close) setRangePickerOpen(false)
    } catch (loadError) {
      setRangeError(loadError instanceof Error ? loadError.message : t('读取所选范围失败'))
    } finally {
      setRangeLoading(false)
    }
  }

  const applySelectedRange = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const selectedStart = rangeStart
    const selectedEnd = dateSelectionMode === 'single' ? rangeStart : rangeEnd
    if (!selectedStart || !selectedEnd) {
      setRangeError(t('请选择日期'))
      return
    }
    if (selectedStart > selectedEnd) {
      setRangeError(t('起始日期不能晚于结束日期'))
      return
    }
    setRangeEnd(selectedEnd)
    void loadSelectedRange(selectedStart, selectedEnd, true)
  }

  const reloadAnalytics = async () => {
    await onReload()
    if (windowKey === 'custom' && selectedRange) {
      await loadSelectedRange(selectedRange.start_date, selectedRange.end_date, false)
    }
  }

  // The shell renders the page title and subject picker; the export/refresh
  // actions are published there too instead of rebuilding a page header card.
  const exportStats = windowKey === 'custom' && customStats ? customStats : stats
  const canExport = Boolean(exportStats)
  const unpricedModelCount = allModelEntries.filter(
    ([, item]) => !(item as UsageProviderModelStats).currency,
  ).length
  // Kept in a ref so the published chrome does not change on every render.
  const exportSnapshot = useRef({
    stats: exportStats,
    daily,
    scope: scopeKey,
    windowKey,
    windowStats,
  })
  exportSnapshot.current = { stats: exportStats, daily, scope: scopeKey, windowKey, windowStats }
  const refreshSnapshot = useRef(reloadAnalytics)
  refreshSnapshot.current = reloadAnalytics
  const chromeActions = useMemo(
    () => (
      <div className="usage-analytics-actions usage-topbar-actions">
        <button
          type="button"
          disabled={!canExport}
          onClick={() => {
            const snapshot = exportSnapshot.current
            if (snapshot.stats)
              exportCsv(snapshot.stats, snapshot.daily, snapshot.scope, snapshot.windowStats)
          }}
        >
          <Download size={14} />
          CSV
        </button>
        <button
          type="button"
          disabled={!canExport}
          onClick={() => {
            const snapshot = exportSnapshot.current
            if (snapshot.stats)
              exportJson(
                snapshot.stats,
                snapshot.scope,
                snapshot.windowKey,
                snapshot.windowStats,
                snapshot.daily,
              )
          }}
        >
          <FileJson size={14} />
          JSON
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={() => void refreshSnapshot.current()}
          disabled={loading || rangeLoading}
          title={t('刷新运行分析')}
          aria-label={t('刷新运行分析')}
        >
          <RefreshCw size={15} />
        </button>
      </div>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t() reads module-level active language; language refreshes localized action labels
    [canExport, loading, rangeLoading, language],
  )
  usePageChrome({ subject: subjectPicker, actions: chromeActions }, [subjectPicker, chromeActions])

  if (loading && !stats)
    return (
      <div className="state-box">
        <span className="state-pulse" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>{t('正在读取运行分析…')}</span>
      </div>
    )
  if (error && !stats)
    return (
      <div className="state-box error" role="alert">
        <TriangleAlert size={17} />
        <span>{error}</span>
      </div>
    )
  if (!stats || !baseWindowStats || !windowStats)
    return (
      <div className="state-box error" role="alert">
        <TriangleAlert size={17} />
        <span>{t('运行分析暂不可用')}</span>
      </div>
    )

  const totalTokens = finite(windowStats.total_tokens)
  const llmCalls = finite(windowStats.llm_calls)
  const exactCalls = finite(windowStats.exact_calls)
  const estimatedCalls = finite(windowStats.estimated_calls)
  const untrackedCalls = finite(windowStats.untracked_calls)
  const reportStats = windowKey === 'custom' && customStats ? customStats : stats
  const generatedAt = reportStats.generated_at
    ? formatDateTime(reportStats.generated_at, language === 'zh' ? 'zh-CN' : 'en-US')
    : '—'
  const rangeLabel = selectedRange
    ? selectedRange.start_date === selectedRange.end_date
      ? selectedRange.start_date
      : `${selectedRange.start_date} – ${selectedRange.end_date}`
    : ''
  const previousRangeLabel =
    selectedRange?.previous_start_date && selectedRange.previous_end_date
      ? selectedRange.previous_start_date === selectedRange.previous_end_date
        ? selectedRange.previous_start_date
        : `${selectedRange.previous_start_date} – ${selectedRange.previous_end_date}`
      : ''
  const comparisonDetail = previousRangeLabel
    ? `${previousRangeLabel} · ${comparison.detail}`
    : comparison.detail
  const reportDate = latestReportDate(stats)
  const compressionTriggers = windowStats.memory_compression_triggers || {
    automatic: 0,
    admin: 0,
    tool: 0,
    other: 0,
  }
  const lastCompressionAt = windowStats.last_memory_compression_at
    ? formatDateTime(windowStats.last_memory_compression_at, language === 'zh' ? 'zh-CN' : 'en-US')
    : t('尚无压缩事件')
  const compressionActionLabel = t(
    '查看压缩事件；{{automatic}} 自动 · {{admin}} 管理员 · {{tool}} 工具 · 最近 {{time}} · 平均 {{duration}}',
    {
      automatic: formatCount(compressionTriggers.automatic),
      admin: formatCount(compressionTriggers.admin),
      tool: formatCount(compressionTriggers.tool),
      time: lastCompressionAt,
      duration: formatDurationSeconds(
        typeof windowStats.avg_memory_compression_duration_ms === 'number'
          ? windowStats.avg_memory_compression_duration_ms / 1000
          : null,
      ),
    },
  )
  const allBubbleScopes = [
    ['bubble', baseWindowStats.by_scope?.bubble],
    ['subconscious', baseWindowStats.by_scope?.subconscious],
  ] as const
  const bubbleScopes =
    scopeKey === 'all' ? allBubbleScopes : allBubbleScopes.filter(([name]) => name === scopeKey)

  return (
    <div className="page-stack usage-analytics-page">
      <section className="usage-filter-bar">
        <div className="usage-scope-filter">
          <span>{t('职责范围')}</span>
          <FilterBar
            label={t('按职责筛选统计')}
            activeClassName="active"
            appearance="inherit"
            value={scopeKey}
            options={[
              { value: 'all', label: t('全部') },
              ...scopeOptions.map((name) => ({
                value: name,
                label: t(USAGE_SCOPE_LABELS[name] || name),
              })),
            ]}
            onChange={(name) => {
              setScopeKey(name)
              setSelectedIntradayStart('')
            }}
          />
        </div>
        <div className="usage-filter-meta">
          {windowKey === 'custom' && rangeLabel && (
            <span className="usage-filter-range">
              {t('所选范围')} <b>{rangeLabel}</b>
            </span>
          )}
          <span className="usage-filter-stat" title={comparisonDetail}>
            {t('较上一周期')} <b>{comparison.label}</b>
          </span>
          <span className="usage-filter-sep" aria-hidden="true">
            ·
          </span>
          <span className="usage-filter-stat">
            {t('缓存 Token 占比')} <b>{formatCacheRate(windowStats.cache_rate)}</b>
          </span>
        </div>
        <div className="usage-analytics-windows" role="group" aria-label={t('统计窗口')}>
          {ADMIN_USAGE_WINDOWS.map((item) => (
            <button
              type="button"
              className={windowKey === item.key ? 'active' : ''}
              aria-pressed={windowKey === item.key}
              onClick={() => {
                setWindowKey(item.key)
                setRangePickerOpen(false)
                setRangeError('')
              }}
              key={item.key}
            >
              {t(item.label)}
            </button>
          ))}
          <button
            type="button"
            className={windowKey === 'custom' || rangePickerOpen ? 'active' : ''}
            aria-pressed={windowKey === 'custom'}
            aria-expanded={rangePickerOpen}
            onClick={toggleRangePicker}
          >
            <CalendarRange size={12} />
            {t('自定义')}
          </button>
        </div>
      </section>
      {rangePickerOpen && (
        <form className="usage-date-range" onSubmit={applySelectedRange}>
          <div className="usage-date-range-mode" role="group" aria-label={t('日期选择方式')}>
            <button
              type="button"
              className={dateSelectionMode === 'single' ? 'active' : ''}
              aria-pressed={dateSelectionMode === 'single'}
              onClick={() => selectDateMode('single')}
            >
              {t('单日')}
            </button>
            <button
              type="button"
              className={dateSelectionMode === 'range' ? 'active' : ''}
              aria-pressed={dateSelectionMode === 'range'}
              onClick={() => selectDateMode('range')}
            >
              {t('日期区间')}
            </button>
          </div>
          <div className={`usage-date-range-fields ${dateSelectionMode}`}>
            <label>
              <span>{t(dateSelectionMode === 'single' ? '日期' : '开始日期')}</span>
              <input
                type="date"
                required
                min={stats.tracking_since || undefined}
                max={reportDate}
                value={rangeStart}
                onInput={(event) => {
                  setRangeStart(event.currentTarget.value)
                  if (dateSelectionMode === 'single') setRangeEnd(event.currentTarget.value)
                  setRangeError('')
                }}
              />
            </label>
            {dateSelectionMode === 'range' && (
              <label>
                <span>{t('结束日期')}</span>
                <input
                  type="date"
                  required
                  min={rangeStart || stats.tracking_since || undefined}
                  max={reportDate}
                  value={rangeEnd}
                  onInput={(event) => {
                    setRangeEnd(event.currentTarget.value)
                    setRangeError('')
                  }}
                />
              </label>
            )}
          </div>
          <div className="usage-date-range-actions">
            <Button type="submit" variant="primary" size="sm" disabled={rangeLoading}>
              {rangeLoading ? t('正在读取…') : t('应用')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setRangePickerOpen(false)
                setRangeError('')
              }}
            >
              <X size={12} />
              {t('取消')}
            </Button>
          </div>
          {rangeError && (
            <span className="usage-date-range-error" role="alert">
              <TriangleAlert size={13} />
              {rangeError}
            </span>
          )}
        </form>
      )}
      <div className="usage-analytics-metrics">
        <MetricCard
          label={t('总 Token')}
          value={formatTokenUnits(totalTokens)}
          detail={
            finite(windowStats.reasoning_tokens) > 0
              ? t('输入 {{input}} / 输出 {{output}} / 思考 {{reasoning}}', {
                  input: formatTokenUnits(windowStats.input_tokens),
                  output: formatTokenUnits(windowStats.output_tokens),
                  reasoning: formatTokenUnits(windowStats.reasoning_tokens),
                })
              : t('输入 {{input}} / 输出 {{output}}', {
                  input: formatTokenUnits(windowStats.input_tokens),
                  output: formatTokenUnits(windowStats.output_tokens),
                })
          }
        />
        <MetricCard
          label={t('预估消费')}
          value={
            <CurrencyCostSummary
              costs={windowStats.estimated_costs}
              language={language}
              limit={1}
            />
          }
          detail={
            <>
              {t('定价覆盖 {{rate}} · {{count}} 未定价 Token', {
                rate: formatCacheRate(windowStats.pricing_coverage),
                count: formatTokenUnits(windowStats.unpriced_tokens),
              })}
              <a className="usage-metric-link" href={pricingHref}>
                {t('管理定价')}
                <ArrowUpRight size={11} />
              </a>
            </>
          }
        />
        <MetricCard
          label={t('模型调用')}
          value={formatCount(llmCalls)}
          detail={
            finite(windowStats.avg_reasoning_tokens_per_call) > 0
              ? t('单次平均 {{count}} Token · 思考 {{thinking}} Token/次', {
                  count: formatOptionalTokenUnits(windowStats.avg_tokens_per_call),
                  thinking: formatOptionalTokenUnits(windowStats.avg_reasoning_tokens_per_call),
                })
              : t('单次平均 {{count}} Token', {
                  count: formatOptionalTokenUnits(windowStats.avg_tokens_per_call),
                })
          }
        />
        <MetricCard
          label={t('缓存 Token')}
          value={formatTokenUnits(windowStats.cached_tokens)}
          detail={t('命中率 {{rate}}', { rate: formatCacheRate(windowStats.cache_rate) })}
        />
        <MetricCard
          label={t('工具执行')}
          value={formatCount(windowStats.tool_calls)}
          detail={t('{{success}} 成功 · {{errors}} 错误 · {{pending}} 未结算', {
            success: formatCount(windowStats.tool_successes),
            errors: formatCount(windowStats.tool_errors),
            pending: formatCount(windowStats.tool_incomplete),
          })}
        />
        <MetricCard
          label={t('技能加载')}
          value={formatCount(
            finite(windowStats.skill_load_attempts) + finite(windowStats.automatic_skill_loads),
          )}
          detail={t('{{explicit}} 显式 · {{automatic}} 自动 · {{errors}} 失败', {
            explicit: formatCount(windowStats.skill_load_attempts),
            automatic: formatCount(windowStats.automatic_skill_loads),
            errors: formatCount(windowStats.skill_load_errors),
          })}
        />
        <MetricCard
          label={t('自主执行')}
          value={formatCount(windowStats.bubble_runs)}
          detail={t('{{done}} 完成 · {{errors}} 错误 · {{timeouts}} 超时', {
            done: formatCount(windowStats.bubble_done),
            errors: formatCount(windowStats.bubble_errors),
            timeouts: formatCount(windowStats.bubble_timeouts),
          })}
        />
        <MetricCard
          label={t('记忆压缩')}
          value={formatCount(windowStats.memory_compressions)}
          detail={
            finite(windowStats.memory_compression_reasoning_tokens) > 0
              ? t('{{messages}} 条消息 · 摘要 {{content}} · 思考 {{reasoning}}（均 {{avg}}/次）', {
                  messages: formatCount(windowStats.messages_compressed),
                  content: formatTokenUnits(windowStats.memory_compression_content_output_tokens),
                  reasoning: formatTokenUnits(windowStats.memory_compression_reasoning_tokens),
                  avg: formatOptionalTokenUnits(
                    windowStats.avg_memory_compression_reasoning_tokens,
                  ),
                })
              : t('{{messages}} 条消息 · {{tokens}} Token', {
                  messages: formatCount(windowStats.messages_compressed),
                  tokens: formatTokenUnits(windowStats.memory_compression_total_tokens),
                })
          }
          onActivate={() => onOpenLogs('', '', 'memory_compression')}
          actionLabel={compressionActionLabel}
        />
      </div>
      <section className="usage-quality">
        <span className="usage-quality-label">{t('数据可信度')}</span>
        <div className="usage-quality-track" aria-hidden="true">
          <i
            style={
              { '--w': clampPercent(llmCalls ? (exactCalls / llmCalls) * 100 : 0) } as CSSProperties
            }
          />
        </div>
        <span className="usage-quality-legend">
          {llmCalls
            ? t('{{exact}} 精确 · {{estimated}} 估算 · {{unknown}} 未追踪', {
                exact: formatCount(exactCalls),
                estimated: formatCount(estimatedCalls),
                unknown: formatCount(untrackedCalls),
              })
            : t('暂无模型调用')}
        </span>
        <div className="usage-confidence-alerts">
          {unpricedModelCount > 0 && (
            <a className="usage-alert-link" href={pricingHref}>
              <Tag shape="pill" tone="warning" dot>
                {t('定价覆盖 {{count}} 项未定价', { count: formatCount(unpricedModelCount) })}
              </Tag>
            </a>
          )}
          {finite(windowStats.tool_errors) > 0 && (
            <button
              type="button"
              className="usage-alert-link"
              onClick={() => onOpenLogs('', '', 'tool_result')}
            >
              <Tag shape="pill" tone="danger" dot>
                {t('{{count}} 次工具错误', { count: formatCount(windowStats.tool_errors) })}
              </Tag>
            </button>
          )}
          {finite(windowStats.bubble_timeouts) > 0 && (
            <button type="button" className="usage-alert-link" onClick={() => onOpenLogs()}>
              <Tag shape="pill" tone="warning" dot>
                {t('{{count}} 次自主超时', { count: formatCount(windowStats.bubble_timeouts) })}
              </Tag>
            </button>
          )}
          {unpricedModelCount === 0 &&
            finite(windowStats.tool_errors) === 0 &&
            finite(windowStats.bubble_timeouts) === 0 && (
              <Tag shape="pill" tone="success" dot>
                {t('暂无异常')}
              </Tag>
            )}
        </div>
      </section>

      <div className={`usage-dashboard${activeSubjects.length ? '' : ' single'}`}>
        {intraday.length > 0 && selectedIntraday ? (
          <IntradayTrend
            items={intraday}
            selected={selectedIntraday}
            metric={activeTrendMetric}
            currencies={currencies}
            language={language}
            onMetricChange={setTrendMetric}
            onSelect={setSelectedIntradayStart}
            onOpenLogs={onOpenLogs}
          />
        ) : (
          <section className="admin-panel usage-trend-panel">
            <header>
              <div>
                <h2>{t('{{days}} 日趋势', { days: visibleDaily.length })}</h2>
              </div>
              <div className="usage-trend-head-meta">
                {peakDaily && (
                  <span>
                    {t('峰值')}{' '}
                    <b>
                      {formatTrendValue(
                        trendValue(peakDaily, activeTrendMetric),
                        activeTrendMetric,
                        language,
                      )}
                    </b>{' '}
                    · {peakDaily.date.slice(5).replace('-', '/')}
                  </span>
                )}
                <TrendMetricToggle
                  currencies={currencies}
                  metric={activeTrendMetric}
                  onChange={setTrendMetric}
                />
                <div className="usage-trend-legend">
                  {metricCurrency(activeTrendMetric) ? (
                    <span>
                      <i className="cost" />
                      {t('本地估算')}
                    </span>
                  ) : (
                    <>
                      <span>
                        <i className="input" />
                        {t('输入')}
                      </span>
                      <span>
                        <i className="output" />
                        {t('输出')}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </header>
            <div
              className="usage-trend-chart"
              role="img"
              aria-label={t('{{days}} 日 {{metric}} 趋势', {
                days: visibleDaily.length,
                metric: metricCurrency(activeTrendMetric) || 'Token',
              })}
              style={{ '--usage-days': Math.max(1, visibleDaily.length) } as CSSProperties}
            >
              {visibleDaily.map((item, index) => {
                const input = finite(item.input_tokens)
                const output = finite(item.output_tokens)
                const total = trendValue(item, activeTrendMetric)
                const currency = metricCurrency(activeTrendMetric)
                const showLabel =
                  visibleDaily.length <= 7 ||
                  index % trendLabelStep === 0 ||
                  index === visibleDaily.length - 1
                return (
                  <article
                    aria-label={
                      currency
                        ? t('{{date}}：本地估算 {{cost}}', {
                            date: item.date,
                            cost: formatTrendValue(total, activeTrendMetric, language),
                          })
                        : t('{{date}}：输入 {{input}}，输出 {{output}}', {
                            date: item.date,
                            input: formatCount(input),
                            output: formatCount(output),
                          })
                    }
                    key={item.date}
                  >
                    <div
                      className="usage-trend-column"
                      style={
                        { '--h': clampPercent((total / maxDailyValue) * 100) } as CSSProperties
                      }
                    >
                      <b>{formatTrendValue(total, activeTrendMetric, language)}</b>
                      <div className="usage-trend-stack">
                        {currency ? (
                          total > 0 && <i className="cost" style={{ flexGrow: total }} />
                        ) : (
                          <>
                            {input > 0 && <i className="input" style={{ flexGrow: input }} />}
                            {output > 0 && <i className="output" style={{ flexGrow: output }} />}
                          </>
                        )}
                      </div>
                    </div>
                    <span>{showLabel ? item.date.slice(5).replace('-', '/') : ''}</span>
                  </article>
                )
              })}
            </div>
          </section>
        )}

        {activeSubjects.length > 0 && (
          <section className="admin-panel usage-subjects-panel">
            <header>
              <div>
                <h2>{t('主体分布')}</h2>
              </div>
            </header>
            <div className="usage-subject-cards">
              {activeSubjects.map(({ item, metrics: win }) => {
                const share = totalTokens > 0 ? finite(win.total_tokens) / totalTokens : 0
                const active =
                  activeSubjectId === (item.kind === 'main' ? 'main' : item.sprite_id || item.id)
                return (
                  <button
                    type="button"
                    className={active ? 'active' : ''}
                    aria-pressed={active}
                    data-kind={item.kind}
                    onClick={() =>
                      onSwitchSubject?.(item.kind === 'main' ? 'main' : item.sprite_id || item.id)
                    }
                    key={item.id}
                  >
                    <span className="usage-subject-head">
                      <span className="usage-subject-title">
                        <span>
                          {t(item.kind === 'main' ? '主线' : '精灵')} · {item.name}
                        </span>
                        {item.status !== 'active' && (
                          <em className="usage-subject-status">
                            （{t(item.status === 'archived' ? '已归档' : '休眠')}）
                          </em>
                        )}
                      </span>
                      <span className="usage-subject-value">
                        {formatTokenUnits(win.total_tokens)}
                        <small>({formatCacheRate(share)})</small>
                      </span>
                    </span>
                    <ProgressBar
                      className="usage-source-track"
                      size="sm"
                      value={Math.min(100, Math.max(0, share * 100))}
                      max={100}
                      tone={item.kind === 'main' ? 'accent' : 'neutral'}
                      label={t('主体占比')}
                      valueText={formatCacheRate(share)}
                    />
                    <small className="usage-subject-meta">
                      {t(
                        '{{cost}} 本地估算 · {{calls}} 次调用 · {{tools}} 次工具 · {{bubbles}} 次自主执行',
                        {
                          cost: formatCostSummary(win.estimated_costs, language),
                          calls: formatCount(win.llm_calls),
                          tools: formatCount(win.tool_calls),
                          bubbles: formatCount(win.bubble_runs),
                        },
                      )}
                    </small>
                  </button>
                )
              })}
            </div>
          </section>
        )}

        <section className="admin-panel usage-model-table-panel">
          <header>
            <div>
              <h2 id={modelTableTitle}>{t('模型与 Provider')}</h2>
            </div>
            <div className="usage-panel-actions">
              <span className="usage-panel-note">{t('资源消耗驱动，按当前窗口 Token 排序')}</span>
              <DetailToggle
                expanded={expandedModels}
                label={t('模型与 Provider')}
                total={allModelEntries.length}
                onToggle={() => setExpandedModels((value) => !value)}
              />
            </div>
          </header>
          <DataTable
            labelledBy={modelTableTitle}
            className="usage-model-table"
            scrollClassName="usage-model-table-wrap"
            rows={modelEntries}
            rowKey={([key]) => key}
            empty={t('暂无模型调用')}
            columns={[
              {
                id: 'model',
                header: t('模型'),
                cell: ([key, item]) => {
                  const scoped = item as UsageProviderModelStats
                  return scoped.provider && scoped.model
                    ? `${scoped.provider} / ${scoped.model}`
                    : usageModelLabel(key, item)
                },
                cellProps: ([key, item]) => {
                  const scoped = item as UsageProviderModelStats
                  return {
                    title:
                      scoped.provider && scoped.model
                        ? `${scoped.provider} / ${scoped.model}`
                        : usageModelLabel(key, item),
                  }
                },
              },
              { id: 'calls', header: t('调用'), cell: ([, item]) => formatCount(item.llm_calls) },
              {
                id: 'tokens',
                header: 'Token',
                sort: 'descending',
                cell: ([, item]) => formatTokenUnits(item.total_tokens),
              },
              {
                id: 'cost',
                header: t('预估消费'),
                cell: ([, item]) =>
                  (item as UsageProviderModelStats).currency
                    ? formatCurrencyAmount(
                        (item as UsageProviderModelStats).currency || '',
                        (item as UsageProviderModelStats).estimated_cost,
                        language,
                      )
                    : t('未定价'),
              },
              {
                id: 'average',
                header: t('单次平均'),
                cell: ([, item]) => formatOptionalTokenUnits(item.avg_tokens_per_call),
              },
              {
                id: 'reasoning',
                header: t('思考/次'),
                cell: ([, item]) => formatOptionalTokenUnits(item.avg_reasoning_tokens_per_call),
                cellProps: ([, item]) => ({
                  title:
                    finite(item.reasoning_output_share) > 0
                      ? finite(item.reasoning_tracking_coverage) < 1
                        ? t('占输出 {{share}} · 思考覆盖 {{coverage}}', {
                            share: formatCacheRate(item.reasoning_output_share),
                            coverage: formatCacheRate(item.reasoning_tracking_coverage),
                          })
                        : t('占输出 {{share}}', {
                            share: formatCacheRate(item.reasoning_output_share),
                          })
                      : undefined,
                }),
              },
              {
                id: 'cacheRate',
                header: t('缓存 Token 占比'),
                cell: ([, item]) => formatCacheRate(item.cache_rate),
              },
              {
                id: 'exactCoverage',
                header: t('精确'),
                cell: ([, item]) => formatCacheRate(item.exact_coverage),
              },
            ]}
          />
        </section>
      </div>

      <div className="usage-execution-grid">
        <section className="admin-panel usage-tools-panel">
          <header>
            <div>
              <h2>{t('工具执行')}</h2>
              <p>{t('按调用结果统计，不推断效率')}</p>
            </div>
            <div className="usage-panel-actions">
              <span className="usage-panel-total">
                <Hammer size={15} />
                {formatCount(windowStats.tool_calls)}
              </span>
              <DetailToggle
                expanded={expandedTools}
                label={t('工具执行')}
                total={allToolEntries.length}
                onToggle={() => setExpandedTools((value) => !value)}
              />
            </div>
          </header>
          <div className="usage-outcome-summary">
            <span className="success">
              <CheckCircle2 size={13} />
              {t('{{count}} 成功', { count: formatCount(windowStats.tool_successes) })}
            </span>
            <span className="error">
              <TriangleAlert size={13} />
              {t('{{count}} 错误', { count: formatCount(windowStats.tool_errors) })}
            </span>
            <span>
              <CircleAlert size={13} />
              {t('{{count}} 未结算', { count: formatCount(windowStats.tool_incomplete) })}
            </span>
          </div>
          <div className="usage-execution-list">
            {toolEntries.length ? (
              toolEntries.map(([name, item]) => {
                const calls = Math.max(1, finite(item.calls))
                return (
                  <article
                    className={
                      finite(item.errors) > 0
                        ? 'has-error'
                        : finite(item.incomplete) > 0
                          ? 'has-pending'
                          : ''
                    }
                    key={name}
                  >
                    <div>
                      <strong title={name}>{name}</strong>
                      <b>{formatCount(item.calls)}</b>
                    </div>
                    <div className="usage-outcome-track" aria-hidden="true">
                      <i
                        className="success"
                        style={
                          {
                            '--w': clampPercent((finite(item.successes) / calls) * 100),
                          } as CSSProperties
                        }
                      />
                      <i
                        className="error"
                        style={
                          {
                            '--w': clampPercent((finite(item.errors) / calls) * 100),
                          } as CSSProperties
                        }
                      />
                      <i
                        className="pending"
                        style={
                          {
                            '--w': clampPercent((finite(item.incomplete) / calls) * 100),
                          } as CSSProperties
                        }
                      />
                    </div>
                    <small>
                      {t('{{success}} 成功 · {{errors}} 错误 · {{pending}} 未结算', {
                        success: formatCount(item.successes),
                        errors: formatCount(item.errors),
                        pending: formatCount(item.incomplete),
                      })}
                    </small>
                  </article>
                )
              })
            ) : (
              <p>{t('暂无工具调用')}</p>
            )}
          </div>
        </section>

        <section className="admin-panel usage-skills-panel">
          <header>
            <div>
              <h2>{t('技能加载')}</h2>
              <p>{t('显式请求与 Palace 自动加载分开统计')}</p>
            </div>
            <div className="usage-panel-actions">
              <span className="usage-panel-total">
                <Sparkles size={15} />
                {formatCount(
                  finite(windowStats.skill_load_attempts) +
                    finite(windowStats.automatic_skill_loads),
                )}
              </span>
              <DetailToggle
                expanded={expandedSkills}
                label={t('技能加载')}
                total={allSkillEntries.length}
                onToggle={() => setExpandedSkills((value) => !value)}
              />
            </div>
          </header>
          <div className="usage-outcome-summary">
            <span className="success">
              <CheckCircle2 size={13} />
              {t('{{count}} 显式成功', { count: formatCount(windowStats.skill_load_successes) })}
            </span>
            <span className="error">
              <TriangleAlert size={13} />
              {t('{{count}} 显式失败', { count: formatCount(windowStats.skill_load_errors) })}
            </span>
            <span>
              <Orbit size={13} />
              {t('{{count}} 自动加载', { count: formatCount(windowStats.automatic_skill_loads) })}
            </span>
          </div>
          <div className="usage-skill-list">
            {skillEntries.length ? (
              skillEntries.map(([name, item]) => (
                <article
                  className={
                    finite(item.explicit_errors) > 0
                      ? 'has-error'
                      : finite(item.explicit_incomplete) > 0
                        ? 'has-pending'
                        : ''
                  }
                  key={name}
                >
                  <strong title={name}>{name}</strong>
                  <span>
                    {t('{{success}} / {{attempts}} 显式成功', {
                      success: formatCount(item.explicit_successes),
                      attempts: formatCount(item.explicit_attempts),
                    })}
                  </span>
                  <b>{t('{{count}} 自动', { count: formatCount(item.automatic_loads) })}</b>
                  {(finite(item.explicit_errors) > 0 || finite(item.explicit_incomplete) > 0) && (
                    <small>
                      {t('{{errors}} 失败 · {{pending}} 未结算', {
                        errors: formatCount(item.explicit_errors),
                        pending: formatCount(item.explicit_incomplete),
                      })}
                    </small>
                  )}
                </article>
              ))
            ) : (
              <p>{t('暂无技能加载记录')}</p>
            )}
          </div>
        </section>
      </div>

      <section className="admin-panel usage-bubble-panel">
        <header>
          <div>
            <h2>{t('自主执行')}</h2>
            <p>{t('Bubble 与潜意识的技术终态，不评价结果质量')}</p>
          </div>
          <span className="usage-panel-total">
            <Orbit size={15} />
            {formatCount(windowStats.bubble_runs)}
          </span>
        </header>
        <div className="usage-bubble-statuses">
          <span className="success">
            <b>{formatCount(windowStats.bubble_done)}</b>
            {t('完成')}
          </span>
          <span className="error">
            <b>{formatCount(windowStats.bubble_errors)}</b>
            {t('错误')}
          </span>
          <span className="amber">
            <b>{formatCount(windowStats.bubble_timeouts)}</b>
            {t('超时')}
          </span>
          <span>
            <b>{formatCount(windowStats.bubble_cancelled)}</b>
            {t('取消')}
          </span>
        </div>
        <div className="usage-bubble-modes">
          {bubbleScopes.length ? (
            bubbleScopes.map(([name, item]) => (
              <article key={name}>
                <div>
                  <i className={usageScopeClassName(name)} />
                  <strong>{t(USAGE_SCOPE_LABELS[name])}</strong>
                  <b>{formatCount(item?.bubble_runs)}</b>
                </div>
                <p>
                  {t('{{done}} 完成 · {{errors}} 错误 · {{timeouts}} 超时', {
                    done: formatCount(item?.bubble_done),
                    errors: formatCount(item?.bubble_errors),
                    timeouts: formatCount(item?.bubble_timeouts),
                  })}
                </p>
                <small>
                  {t('平均 {{duration}} · {{cycles}} 轮 · {{resumes}} 次恢复', {
                    duration: formatDurationSeconds(item?.avg_bubble_seconds),
                    cycles: finite(item?.avg_bubble_cycles).toFixed(
                      item?.avg_bubble_cycles ? 1 : 0,
                    ),
                    resumes: formatCount(item?.bubble_resumes),
                  })}
                </small>
              </article>
            ))
          ) : (
            <p>{t('当前职责暂无自主执行记录')}</p>
          )}
        </div>
      </section>

      <footer className="usage-analytics-foot">
        <span>{t('开始追踪：{{date}}', { date: reportStats.tracking_since || '—' })}</span>
        <span>{t('生成时间：{{date}}', { date: generatedAt })}</span>
        <span>{t('仅保存脱敏聚合，不向前端返回日志正文')}</span>
      </footer>
    </div>
  )
}
