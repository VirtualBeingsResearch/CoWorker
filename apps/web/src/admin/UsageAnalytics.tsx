import { ac } from './adminStyles'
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
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { localDateKey } from '../lib/dateTime'
import { useDateTime } from '../lib/DateTimeContext'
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

function formatDurationSeconds(value: number | null | undefined, t: TranslateFn): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  const rounded = Math.round(value)
  if (rounded >= 60) {
    return t('common.minutes_min_seconds_sec', {
      minutes: Math.floor(rounded / 60),
      seconds: String(rounded % 60).padStart(2, '0'),
    })
  }
  if (value < 10 && Math.abs(value - rounded) >= 0.05) {
    return t('common.seconds_sec', { seconds: value.toFixed(1) })
  }
  return t('common.seconds_sec', { seconds: rounded })
}

function formatOptionalTokenUnits(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatTokenUnits(value) : '—'
}

function shiftIsoDate(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number)
  const shifted = new Date(Date.UTC(year, month - 1, day + days))
  return shifted.toISOString().slice(0, 10)
}

function latestReportDate(stats: UsageStats, localDateKey: (v?: string | Date) => string): string {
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
  t: TranslateFn,
) {
  if (typeof previous !== 'number' || !Number.isFinite(previous)) {
    return { label: '—', detail: t('usage.no_comparable_baseline') }
  }
  if (previous === 0) {
    if (current === 0) return { label: '0%', detail: t('usage.unchanged_from_the_previous_period') }
    return { label: t('common.new'), detail: t('usage.the_previous_period_was_zero') }
  }
  const rate = ((current - previous) / previous) * 100
  return {
    label: `${rate > 0 ? '+' : ''}${rate.toFixed(1)}%`,
    detail: t('usage.previous_period_value', { value: previousValue }),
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
      <span className={ac('usage-metric-label')}>{label}</span>
      <span className={ac('usage-metric-glyph')} aria-hidden="true">
        <SquareArrowOutUpRight size={14} />
      </span>
      <strong className={ac('usage-analytics-metric-value')}>{value}</strong>
      <small>{detail}</small>
    </>
  )
  if (onActivate) {
    return (
      <button
        type="button"
        className={ac(className)}
        onClick={onActivate}
        aria-label={actionLabel || label}
        title={actionLabel}
      >
        {content}
      </button>
    )
  }
  return <article className={ac(className)}>{content}</article>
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
  const { t } = useAdminI18n()
  if (total <= DETAIL_LIMIT) return null
  const accessibleLabel = expanded
    ? t('usage.section_collapse', { section: label })
    : t('usage.section_show_all_count', { section: label, count: formatCount(total) })
  return (
    <button
      type="button"
      className={ac('usage-list-toggle')}
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={accessibleLabel}
    >
      {expanded ? t('common.collapse') : t('usage.show_all_count', { count: formatCount(total) })}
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
  const { t } = useAdminI18n()
  if (!currencies.length) return null
  return (
    <FilterBar<UsageTrendMetric>
      className={ac('usage-trend-metric-toggle')}
      label={t('usage.trend_metric')}
      activeClassName={ac('active')}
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
  const { t } = useAdminI18n()
  const { formatDate, formatTime } = useDateTime()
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
    <section className={ac('admin-panel usage-trend-panel usage-intraday-panel')}>
      <header>
        <div>
          <h2>{t('usage.date_intraday_metric_changes', { date, metric: currency || 'Token' })}</h2>
          <p>{t('usage.hourly_increments_in_local_time_with_a_line_for')}</p>
        </div>
        <div className={ac('usage-trend-head-meta')}>
          {peak && (
            <span>
              {t('usage.peak')}{' '}
              <b>{formatTrendValue(trendValue(peak, metric), metric, language)}</b> ·{' '}
              {formatTime(peak.start_time, [], { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <TrendMetricToggle currencies={currencies} metric={metric} onChange={onMetricChange} />
          <div className={ac('usage-trend-legend')}>
            {currency ? (
              <span>
                <i className={ac('cost')} />
                {t('usage.local_estimate')}
              </span>
            ) : (
              <>
                <span>
                  <i className={ac('input')} />
                  {t('common.input')}
                </span>
                <span>
                  <i className={ac('output')} />
                  {t('common.output')}
                </span>
              </>
            )}
            <span>
              <i className={ac('cumulative')} />
              {t('usage.cumulative')}
            </span>
          </div>
        </div>
      </header>
      <div className={ac('usage-intraday-scroll')}>
        <div
          className={ac('usage-intraday-stage')}
          role="group"
          aria-label={t('usage.n_24_hour_metric_changes_for_date', {
            date,
            metric: currency || 'Token',
          })}
        >
          <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
            <polyline points={cumulativePoints} />
          </svg>
          <div className={ac('usage-intraday-bars')}>
            {items.map((item, index) => {
              const input = finite(item.input_tokens)
              const output = finite(item.output_tokens)
              const itemTotal = trendValue(item, metric)
              const active = item.start_time === selected.start_time
              return (
                <button
                  type="button"
                  className={ac(active ? 'active' : '')}
                  aria-pressed={active}
                  aria-label={
                    currency
                      ? t('usage.time_cost_local_estimate', {
                          time: formatTime(item.start_time, [], {
                            hour: '2-digit',
                            minute: '2-digit',
                          }),
                          cost: formatTrendValue(itemTotal, metric, language),
                        })
                      : t('usage.time_input_input_output_output_total_tokens', {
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
                  <span className={ac('usage-intraday-column')}>
                    <span
                      className={ac('usage-trend-stack')}
                      style={{ '--h': clampPercent((itemTotal / maximum) * 100) } as CSSProperties}
                    >
                      {currency ? (
                        itemTotal > 0 && (
                          <i className={ac('cost')} style={{ flexGrow: itemTotal }} />
                        )
                      ) : (
                        <>
                          {input > 0 && <i className={ac('input')} style={{ flexGrow: input }} />}
                          {output > 0 && (
                            <i className={ac('output')} style={{ flexGrow: output }} />
                          )}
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
      <div className={ac('usage-intraday-detail')}>
        <div>
          <span>{t('usage.selected_interval')}</span>
          <strong>
            {date} · {selectedLabel}
          </strong>
        </div>
        <div>
          <span>{currency || 'Token'}</span>
          <strong>{formatTrendValue(trendValue(selected, metric), metric, language)}</strong>
          <small>
            {currency
              ? t('usage.coverage_pricing_coverage', {
                  coverage: formatCacheRate(selected.pricing_coverage),
                })
              : finite(selected.reasoning_tokens) > 0
                ? t('usage.input_input_output_output_thinking_reasoning', {
                    input: formatTokenUnits(selected.input_tokens),
                    output: formatTokenUnits(selected.output_tokens),
                    reasoning: formatTokenUnits(selected.reasoning_tokens),
                  })
                : t('usage.input_input_output_output', {
                    input: formatTokenUnits(selected.input_tokens),
                    output: formatTokenUnits(selected.output_tokens),
                  })}
          </small>
        </div>
        <div>
          <span>{t('usage.model_calls')}</span>
          <strong>{formatCount(selected.llm_calls)}</strong>
          <small>
            {finite(selected.avg_reasoning_tokens_per_call) > 0
              ? t('usage.count_cached_tokens_thinking_thinking_per_call', {
                  count: formatTokenUnits(selected.cached_tokens),
                  thinking: formatOptionalTokenUnits(selected.avg_reasoning_tokens_per_call),
                })
              : t('usage.count_cached_tokens', { count: formatTokenUnits(selected.cached_tokens) })}
          </small>
        </div>
        <button
          type="button"
          className={ac('ghost mini')}
          onClick={() => onOpenLogs(selected.start_time, selected.end_time)}
        >
          <FileText size={13} />
          {t('usage.view_logs_for_this_interval')}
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
  const { language, t } = useAdminI18n()
  const { formatDateTime } = useDateTime()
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
    t,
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
    const latest = latestReportDate(stats, localDateKey)
    const earliest = stats.tracking_since || ''
    const suggestedStart = shiftIsoDate(latest, -6)
    setRangeStart(earliest && suggestedStart < earliest ? earliest : suggestedStart)
    setRangeEnd(latest)
  }

  const selectDateMode = (mode: DateSelectionMode) => {
    if (!stats) return
    const latest = latestReportDate(stats, localDateKey)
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
      if (!next.selected_range?.stats) throw new Error(t('usage.the_selected_range_is_unavailable'))
      setCustomStats(next)
      setWindowKey('custom')
      if (close) setRangePickerOpen(false)
    } catch (loadError) {
      setRangeError(
        loadError instanceof Error
          ? loadError.message
          : t('usage.failed_to_load_the_selected_range'),
      )
    } finally {
      setRangeLoading(false)
    }
  }

  const applySelectedRange = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const selectedStart = rangeStart
    const selectedEnd = dateSelectionMode === 'single' ? rangeStart : rangeEnd
    if (!selectedStart || !selectedEnd) {
      setRangeError(t('usage.select_a_date'))
      return
    }
    if (selectedStart > selectedEnd) {
      setRangeError(t('usage.the_start_date_must_not_be_later_than_the_end'))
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
      <div className={ac('usage-analytics-actions usage-topbar-actions')}>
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
          className={ac('icon-btn')}
          onClick={() => void refreshSnapshot.current()}
          disabled={loading || rangeLoading}
          title={t('usage.refresh_runtime_analytics')}
          aria-label={t('usage.refresh_runtime_analytics')}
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
      <div className={ac('state-box')}>
        <span className={ac('state-pulse')} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>{t('common.reading_runtime_analytics')}</span>
      </div>
    )
  if (error && !stats)
    return (
      <div className={ac('state-box error')} role="alert">
        <TriangleAlert size={17} />
        <span>{error}</span>
      </div>
    )
  if (!stats || !baseWindowStats || !windowStats)
    return (
      <div className={ac('state-box error')} role="alert">
        <TriangleAlert size={17} />
        <span>{t('common.runtime_analytics_are_unavailable')}</span>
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
  const reportDate = latestReportDate(stats, localDateKey)
  const compressionTriggers = windowStats.memory_compression_triggers || {
    automatic: 0,
    admin: 0,
    tool: 0,
    other: 0,
  }
  const lastCompressionAt = windowStats.last_memory_compression_at
    ? formatDateTime(windowStats.last_memory_compression_at, language === 'zh' ? 'zh-CN' : 'en-US')
    : t('usage.no_compression_events_yet')
  const compressionActionLabel = t('usage.view_compression_events_automatic_automatic', {
    automatic: formatCount(compressionTriggers.automatic),
    admin: formatCount(compressionTriggers.admin),
    tool: formatCount(compressionTriggers.tool),
    time: lastCompressionAt,
    duration: formatDurationSeconds(
      typeof windowStats.avg_memory_compression_duration_ms === 'number'
        ? windowStats.avg_memory_compression_duration_ms / 1000
        : null,
      t,
    ),
  })
  const allBubbleScopes = [
    ['bubble', baseWindowStats.by_scope?.bubble],
    ['subconscious', baseWindowStats.by_scope?.subconscious],
  ] as const
  const bubbleScopes =
    scopeKey === 'all' ? allBubbleScopes : allBubbleScopes.filter(([name]) => name === scopeKey)

  return (
    <div className={ac('page-stack usage-analytics-page')}>
      <section className={ac('usage-filter-bar')}>
        <div className={ac('usage-scope-filter')}>
          <span>{t('usage.responsibility_scope')}</span>
          <FilterBar
            label={t('usage.filter_analytics_by_responsibility_scope')}
            activeClassName={ac('active')}
            appearance="inherit"
            value={scopeKey}
            options={[
              { value: 'all', label: t('common.all') },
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
        <div className={ac('usage-filter-meta')}>
          {windowKey === 'custom' && rangeLabel && (
            <span className={ac('usage-filter-range')}>
              {t('usage.selected_range')} <b>{rangeLabel}</b>
            </span>
          )}
          <span className={ac('usage-filter-stat')} title={comparisonDetail}>
            {t('usage.vs_previous_period')} <b>{comparison.label}</b>
          </span>
          <span className={ac('usage-filter-sep')} aria-hidden="true">
            ·
          </span>
          <span className={ac('usage-filter-stat')}>
            {t('usage.cached_token_share')} <b>{formatCacheRate(windowStats.cache_rate)}</b>
          </span>
        </div>
        <div
          className={ac('usage-analytics-windows')}
          role="group"
          aria-label={t('common.time_range')}
        >
          {ADMIN_USAGE_WINDOWS.map((item) => (
            <button
              type="button"
              className={ac(windowKey === item.key ? 'active' : '')}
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
            className={ac(windowKey === 'custom' || rangePickerOpen ? 'active' : '')}
            aria-pressed={windowKey === 'custom'}
            aria-expanded={rangePickerOpen}
            onClick={toggleRangePicker}
          >
            <CalendarRange size={12} />
            {t('usage.custom')}
          </button>
        </div>
      </section>
      {rangePickerOpen && (
        <form className={ac('usage-date-range')} onSubmit={applySelectedRange}>
          <div
            className={ac('usage-date-range-mode')}
            role="group"
            aria-label={t('usage.date_selection_mode')}
          >
            <button
              type="button"
              className={ac(dateSelectionMode === 'single' ? 'active' : '')}
              aria-pressed={dateSelectionMode === 'single'}
              onClick={() => selectDateMode('single')}
            >
              {t('usage.single_day')}
            </button>
            <button
              type="button"
              className={ac(dateSelectionMode === 'range' ? 'active' : '')}
              aria-pressed={dateSelectionMode === 'range'}
              onClick={() => selectDateMode('range')}
            >
              {t('usage.date_range')}
            </button>
          </div>
          <div className={ac(`usage-date-range-fields ${dateSelectionMode}`)}>
            <label>
              <span>{t(dateSelectionMode === 'single' ? 'usage.date' : 'usage.start_date')}</span>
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
                <span>{t('usage.end_date')}</span>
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
          <div className={ac('usage-date-range-actions')}>
            <Button type="submit" variant="primary" size="sm" disabled={rangeLoading}>
              {rangeLoading ? t('usage.loading') : t('usage.apply')}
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
              {t('common.cancel')}
            </Button>
          </div>
          {rangeError && (
            <span className={ac('usage-date-range-error')} role="alert">
              <TriangleAlert size={13} />
              {rangeError}
            </span>
          )}
        </form>
      )}
      <div className={ac('usage-analytics-metrics')}>
        <MetricCard
          label={t('common.total_tokens')}
          value={formatTokenUnits(totalTokens)}
          detail={
            finite(windowStats.reasoning_tokens) > 0
              ? t('usage.input_input_output_output_thinking_reasoning', {
                  input: formatTokenUnits(windowStats.input_tokens),
                  output: formatTokenUnits(windowStats.output_tokens),
                  reasoning: formatTokenUnits(windowStats.reasoning_tokens),
                })
              : t('usage.input_input_output_output', {
                  input: formatTokenUnits(windowStats.input_tokens),
                  output: formatTokenUnits(windowStats.output_tokens),
                })
          }
        />
        <MetricCard
          label={t('common.estimated_spend')}
          value={
            <CurrencyCostSummary
              costs={windowStats.estimated_costs}
              language={language}
              limit={1}
            />
          }
          detail={
            <>
              {t('usage.rate_pricing_coverage_count_unpriced_tokens', {
                rate: formatCacheRate(windowStats.pricing_coverage),
                count: formatTokenUnits(windowStats.unpriced_tokens),
              })}
              <a className={ac('usage-metric-link')} href={pricingHref}>
                {t('common.manage_pricing')}
                <ArrowUpRight size={11} />
              </a>
            </>
          }
        />
        <MetricCard
          label={t('usage.model_calls')}
          value={formatCount(llmCalls)}
          detail={
            finite(windowStats.avg_reasoning_tokens_per_call) > 0
              ? t('usage.count_tokens_per_measurable_call_thinking', {
                  count: formatOptionalTokenUnits(windowStats.avg_tokens_per_call),
                  thinking: formatOptionalTokenUnits(windowStats.avg_reasoning_tokens_per_call),
                })
              : t('usage.count_tokens_per_measurable_call', {
                  count: formatOptionalTokenUnits(windowStats.avg_tokens_per_call),
                })
          }
        />
        <MetricCard
          label={t('usage.cached_tokens')}
          value={formatTokenUnits(windowStats.cached_tokens)}
          detail={t('usage.rate_hit_rate', { rate: formatCacheRate(windowStats.cache_rate) })}
        />
        <MetricCard
          label={t('usage.tool_execution')}
          value={formatCount(windowStats.tool_calls)}
          detail={t('usage.success_succeeded_errors_errors_pending', {
            success: formatCount(windowStats.tool_successes),
            errors: formatCount(windowStats.tool_errors),
            pending: formatCount(windowStats.tool_incomplete),
          })}
        />
        <MetricCard
          label={t('usage.skill_loading')}
          value={formatCount(
            finite(windowStats.skill_load_attempts) + finite(windowStats.automatic_skill_loads),
          )}
          detail={t('usage.explicit_explicit_automatic_automatic_errors', {
            explicit: formatCount(windowStats.skill_load_attempts),
            automatic: formatCount(windowStats.automatic_skill_loads),
            errors: formatCount(windowStats.skill_load_errors),
          })}
        />
        <MetricCard
          label={t('usage.autonomous_execution')}
          value={formatCount(windowStats.bubble_runs)}
          detail={t('usage.done_completed_errors_errors_timeouts_timeouts', {
            done: formatCount(windowStats.bubble_done),
            errors: formatCount(windowStats.bubble_errors),
            timeouts: formatCount(windowStats.bubble_timeouts),
          })}
        />
        <MetricCard
          label={t('common.memory_compression')}
          value={formatCount(windowStats.memory_compressions)}
          detail={
            finite(windowStats.memory_compression_reasoning_tokens) > 0
              ? t('usage.messages_messages_content_summary_reasoning', {
                  messages: formatCount(windowStats.messages_compressed),
                  content: formatTokenUnits(windowStats.memory_compression_content_output_tokens),
                  reasoning: formatTokenUnits(windowStats.memory_compression_reasoning_tokens),
                  avg: formatOptionalTokenUnits(
                    windowStats.avg_memory_compression_reasoning_tokens,
                  ),
                })
              : t('usage.messages_messages_tokens_tokens', {
                  messages: formatCount(windowStats.messages_compressed),
                  tokens: formatTokenUnits(windowStats.memory_compression_total_tokens),
                })
          }
          onActivate={() => onOpenLogs('', '', 'memory_compression')}
          actionLabel={compressionActionLabel}
        />
      </div>
      <section className={ac('usage-quality')}>
        <span className={ac('usage-quality-label')}>{t('common.data_confidence')}</span>
        <div className={ac('usage-quality-track')} aria-hidden="true">
          <i
            style={
              { '--w': clampPercent(llmCalls ? (exactCalls / llmCalls) * 100 : 0) } as CSSProperties
            }
          />
        </div>
        <span className={ac('usage-quality-legend')}>
          {llmCalls
            ? t('common.exact_exact_estimated_estimated_unknown', {
                exact: formatCount(exactCalls),
                estimated: formatCount(estimatedCalls),
                unknown: formatCount(untrackedCalls),
              })
            : t('usage.no_model_calls')}
        </span>
        <div className={ac('usage-confidence-alerts')}>
          {unpricedModelCount > 0 && (
            <a className={ac('usage-alert-link')} href={pricingHref}>
              <Tag shape="pill" tone="warning" dot>
                {t('usage.pricing_coverage_count_unpriced', {
                  count: formatCount(unpricedModelCount),
                })}
              </Tag>
            </a>
          )}
          {finite(windowStats.tool_errors) > 0 && (
            <button
              type="button"
              className={ac('usage-alert-link')}
              onClick={() => onOpenLogs('', '', 'tool_result')}
            >
              <Tag shape="pill" tone="danger" dot>
                {t('usage.count_tool_errors', { count: formatCount(windowStats.tool_errors) })}
              </Tag>
            </button>
          )}
          {finite(windowStats.bubble_timeouts) > 0 && (
            <button type="button" className={ac('usage-alert-link')} onClick={() => onOpenLogs()}>
              <Tag shape="pill" tone="warning" dot>
                {t('usage.count_autonomous_timeouts', {
                  count: formatCount(windowStats.bubble_timeouts),
                })}
              </Tag>
            </button>
          )}
          {unpricedModelCount === 0 &&
            finite(windowStats.tool_errors) === 0 &&
            finite(windowStats.bubble_timeouts) === 0 && (
              <Tag shape="pill" tone="success" dot>
                {t('common.no_current_anomalies')}
              </Tag>
            )}
        </div>
      </section>

      <div className={ac(`usage-dashboard${activeSubjects.length ? '' : ' single'}`)}>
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
          <section className={ac('admin-panel usage-trend-panel')}>
            <header>
              <div>
                <h2>{t('usage.days_day_trend', { days: visibleDaily.length })}</h2>
              </div>
              <div className={ac('usage-trend-head-meta')}>
                {peakDaily && (
                  <span>
                    {t('usage.peak')}{' '}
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
                <div className={ac('usage-trend-legend')}>
                  {metricCurrency(activeTrendMetric) ? (
                    <span>
                      <i className={ac('cost')} />
                      {t('usage.local_estimate')}
                    </span>
                  ) : (
                    <>
                      <span>
                        <i className={ac('input')} />
                        {t('common.input')}
                      </span>
                      <span>
                        <i className={ac('output')} />
                        {t('common.output')}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </header>
            <div
              className={ac('usage-trend-chart')}
              role="img"
              aria-label={t('usage.days_day_metric_trend', {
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
                        ? t('usage.date_cost_local_estimate', {
                            date: item.date,
                            cost: formatTrendValue(total, activeTrendMetric, language),
                          })
                        : t('usage.date_input_input_output_output', {
                            date: item.date,
                            input: formatCount(input),
                            output: formatCount(output),
                          })
                    }
                    key={item.date}
                  >
                    <div
                      className={ac('usage-trend-column')}
                      style={
                        { '--h': clampPercent((total / maxDailyValue) * 100) } as CSSProperties
                      }
                    >
                      <b>{formatTrendValue(total, activeTrendMetric, language)}</b>
                      <div className={ac('usage-trend-stack')}>
                        {currency ? (
                          total > 0 && <i className={ac('cost')} style={{ flexGrow: total }} />
                        ) : (
                          <>
                            {input > 0 && <i className={ac('input')} style={{ flexGrow: input }} />}
                            {output > 0 && (
                              <i className={ac('output')} style={{ flexGrow: output }} />
                            )}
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
          <section className={ac('admin-panel usage-subjects-panel')}>
            <header>
              <div>
                <h2>{t('usage.subject_breakdown')}</h2>
              </div>
            </header>
            <div className={ac('usage-subject-cards')}>
              {activeSubjects.map(({ item, metrics: win }) => {
                const share = totalTokens > 0 ? finite(win.total_tokens) / totalTokens : 0
                const active =
                  activeSubjectId === (item.kind === 'main' ? 'main' : item.sprite_id || item.id)
                return (
                  <button
                    type="button"
                    className={ac(active ? 'active' : '')}
                    aria-pressed={active}
                    data-kind={item.kind}
                    onClick={() =>
                      onSwitchSubject?.(item.kind === 'main' ? 'main' : item.sprite_id || item.id)
                    }
                    key={item.id}
                  >
                    <span className={ac('usage-subject-head')}>
                      <span className={ac('usage-subject-title')}>
                        <span>
                          {t(item.kind === 'main' ? 'common.primary' : 'common.sprite')} ·{' '}
                          {item.name}
                        </span>
                        {item.status !== 'active' && (
                          <em className={ac('usage-subject-status')}>
                            （
                            {t(item.status === 'archived' ? 'common.archived' : 'common.sleeping')}
                            ）
                          </em>
                        )}
                      </span>
                      <span className={ac('usage-subject-value')}>
                        {formatTokenUnits(win.total_tokens)}
                        <small>({formatCacheRate(share)})</small>
                      </span>
                    </span>
                    <ProgressBar
                      className={ac('usage-source-track')}
                      size="sm"
                      value={Math.min(100, Math.max(0, share * 100))}
                      max={100}
                      tone={item.kind === 'main' ? 'accent' : 'neutral'}
                      label={t('usage.subject_share')}
                      valueText={formatCacheRate(share)}
                    />
                    <small className={ac('usage-subject-meta')}>
                      {t('usage.cost_local_estimate_calls_calls_tools_tools', {
                        cost: formatCostSummary(win.estimated_costs, language),
                        calls: formatCount(win.llm_calls),
                        tools: formatCount(win.tool_calls),
                        bubbles: formatCount(win.bubble_runs),
                      })}
                    </small>
                  </button>
                )
              })}
            </div>
          </section>
        )}

        <section className={ac('admin-panel usage-model-table-panel')}>
          <header>
            <div>
              <h2 id={modelTableTitle}>{t('common.models_providers')}</h2>
            </div>
            <div className={ac('usage-panel-actions')}>
              <span className={ac('usage-panel-note')}>
                {t('usage.resource_drivers_sorted_by_tokens_in_the')}
              </span>
              <DetailToggle
                expanded={expandedModels}
                label={t('common.models_providers')}
                total={allModelEntries.length}
                onToggle={() => setExpandedModels((value) => !value)}
              />
            </div>
          </header>
          <DataTable
            labelledBy={modelTableTitle}
            className={ac('usage-model-table')}
            scrollClassName={ac('usage-model-table-wrap')}
            rows={modelEntries}
            rowKey={([key]) => key}
            empty={t('usage.no_model_calls')}
            columns={[
              {
                id: 'model',
                header: t('common.model'),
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
              {
                id: 'calls',
                header: t('usage.calls'),
                cell: ([, item]) => formatCount(item.llm_calls),
              },
              {
                id: 'tokens',
                header: 'Token',
                sort: 'descending',
                cell: ([, item]) => formatTokenUnits(item.total_tokens),
              },
              {
                id: 'cost',
                header: t('common.estimated_spend'),
                cell: ([, item]) =>
                  (item as UsageProviderModelStats).currency
                    ? formatCurrencyAmount(
                        (item as UsageProviderModelStats).currency || '',
                        (item as UsageProviderModelStats).estimated_cost,
                        language,
                      )
                    : t('usage.unpriced'),
              },
              {
                id: 'average',
                header: t('usage.average_per_call'),
                cell: ([, item]) => formatOptionalTokenUnits(item.avg_tokens_per_call),
              },
              {
                id: 'reasoning',
                header: t('usage.thinking_call'),
                cell: ([, item]) => formatOptionalTokenUnits(item.avg_reasoning_tokens_per_call),
                cellProps: ([, item]) => ({
                  title:
                    finite(item.reasoning_output_share) > 0
                      ? finite(item.reasoning_tracking_coverage) < 1
                        ? t('usage.share_of_output_thinking_coverage_coverage', {
                            share: formatCacheRate(item.reasoning_output_share),
                            coverage: formatCacheRate(item.reasoning_tracking_coverage),
                          })
                        : t('usage.share_of_output', {
                            share: formatCacheRate(item.reasoning_output_share),
                          })
                      : undefined,
                }),
              },
              {
                id: 'cacheRate',
                header: t('usage.cached_token_share'),
                cell: ([, item]) => formatCacheRate(item.cache_rate),
              },
              {
                id: 'exactCoverage',
                header: t('usage.exact'),
                cell: ([, item]) => formatCacheRate(item.exact_coverage),
              },
            ]}
          />
        </section>
      </div>

      <div className={ac('usage-execution-grid')}>
        <section className={ac('admin-panel usage-tools-panel')}>
          <header>
            <div>
              <h2>{t('usage.tool_execution')}</h2>
              <p>{t('usage.grouped_by_call_outcome_no_efficiency_inference')}</p>
            </div>
            <div className={ac('usage-panel-actions')}>
              <span className={ac('usage-panel-total')}>
                <Hammer size={15} />
                {formatCount(windowStats.tool_calls)}
              </span>
              <DetailToggle
                expanded={expandedTools}
                label={t('usage.tool_execution')}
                total={allToolEntries.length}
                onToggle={() => setExpandedTools((value) => !value)}
              />
            </div>
          </header>
          <div className={ac('usage-outcome-summary')}>
            <span className={ac('success')}>
              <CheckCircle2 size={13} />
              {t('usage.count_succeeded', { count: formatCount(windowStats.tool_successes) })}
            </span>
            <span className={ac('error')}>
              <TriangleAlert size={13} />
              {t('usage.count_errors', { count: formatCount(windowStats.tool_errors) })}
            </span>
            <span>
              <CircleAlert size={13} />
              {t('usage.count_unsettled', { count: formatCount(windowStats.tool_incomplete) })}
            </span>
          </div>
          <div className={ac('usage-execution-list')}>
            {toolEntries.length ? (
              toolEntries.map(([name, item]) => {
                const calls = Math.max(1, finite(item.calls))
                return (
                  <article
                    className={ac(
                      finite(item.errors) > 0
                        ? 'has-error'
                        : finite(item.incomplete) > 0
                          ? 'has-pending'
                          : '',
                    )}
                    key={name}
                  >
                    <div>
                      <strong title={name}>{name}</strong>
                      <b>{formatCount(item.calls)}</b>
                    </div>
                    <div className={ac('usage-outcome-track')} aria-hidden="true">
                      <i
                        className={ac('success')}
                        style={
                          {
                            '--w': clampPercent((finite(item.successes) / calls) * 100),
                          } as CSSProperties
                        }
                      />
                      <i
                        className={ac('error')}
                        style={
                          {
                            '--w': clampPercent((finite(item.errors) / calls) * 100),
                          } as CSSProperties
                        }
                      />
                      <i
                        className={ac('pending')}
                        style={
                          {
                            '--w': clampPercent((finite(item.incomplete) / calls) * 100),
                          } as CSSProperties
                        }
                      />
                    </div>
                    <small>
                      {t('usage.success_succeeded_errors_errors_pending', {
                        success: formatCount(item.successes),
                        errors: formatCount(item.errors),
                        pending: formatCount(item.incomplete),
                      })}
                    </small>
                  </article>
                )
              })
            ) : (
              <p>{t('usage.no_tool_calls')}</p>
            )}
          </div>
        </section>

        <section className={ac('admin-panel usage-skills-panel')}>
          <header>
            <div>
              <h2>{t('usage.skill_loading')}</h2>
              <p>{t('usage.explicit_requests_and_palace_auto_loads_are')}</p>
            </div>
            <div className={ac('usage-panel-actions')}>
              <span className={ac('usage-panel-total')}>
                <Sparkles size={15} />
                {formatCount(
                  finite(windowStats.skill_load_attempts) +
                    finite(windowStats.automatic_skill_loads),
                )}
              </span>
              <DetailToggle
                expanded={expandedSkills}
                label={t('usage.skill_loading')}
                total={allSkillEntries.length}
                onToggle={() => setExpandedSkills((value) => !value)}
              />
            </div>
          </header>
          <div className={ac('usage-outcome-summary')}>
            <span className={ac('success')}>
              <CheckCircle2 size={13} />
              {t('usage.count_explicit_successes', {
                count: formatCount(windowStats.skill_load_successes),
              })}
            </span>
            <span className={ac('error')}>
              <TriangleAlert size={13} />
              {t('usage.count_explicit_failures', {
                count: formatCount(windowStats.skill_load_errors),
              })}
            </span>
            <span>
              <Orbit size={13} />
              {t('usage.count_auto_loads', {
                count: formatCount(windowStats.automatic_skill_loads),
              })}
            </span>
          </div>
          <div className={ac('usage-skill-list')}>
            {skillEntries.length ? (
              skillEntries.map(([name, item]) => (
                <article
                  className={ac(
                    finite(item.explicit_errors) > 0
                      ? 'has-error'
                      : finite(item.explicit_incomplete) > 0
                        ? 'has-pending'
                        : '',
                  )}
                  key={name}
                >
                  <strong title={name}>{name}</strong>
                  <span>
                    {t('usage.success_attempts_explicit_successes', {
                      success: formatCount(item.explicit_successes),
                      attempts: formatCount(item.explicit_attempts),
                    })}
                  </span>
                  <b>{t('usage.count_automatic', { count: formatCount(item.automatic_loads) })}</b>
                  {(finite(item.explicit_errors) > 0 || finite(item.explicit_incomplete) > 0) && (
                    <small>
                      {t('usage.errors_failed_pending_unsettled', {
                        errors: formatCount(item.explicit_errors),
                        pending: formatCount(item.explicit_incomplete),
                      })}
                    </small>
                  )}
                </article>
              ))
            ) : (
              <p>{t('usage.no_skill_load_records')}</p>
            )}
          </div>
        </section>
      </div>

      <section className={ac('admin-panel usage-bubble-panel')}>
        <header>
          <div>
            <h2>{t('usage.autonomous_execution')}</h2>
            <p>{t('usage.technical_bubble_and_subconscious_outcomes')}</p>
          </div>
          <span className={ac('usage-panel-total')}>
            <Orbit size={15} />
            {formatCount(windowStats.bubble_runs)}
          </span>
        </header>
        <div className={ac('usage-bubble-statuses')}>
          <span className={ac('success')}>
            <b>{formatCount(windowStats.bubble_done)}</b>
            {t('common.done')}
          </span>
          <span className={ac('error')}>
            <b>{formatCount(windowStats.bubble_errors)}</b>
            {t('usage.errors')}
          </span>
          <span className={ac('amber')}>
            <b>{formatCount(windowStats.bubble_timeouts)}</b>
            {t('common.timed_out')}
          </span>
          <span>
            <b>{formatCount(windowStats.bubble_cancelled)}</b>
            {t('common.cancel')}
          </span>
        </div>
        <div className={ac('usage-bubble-modes')}>
          {bubbleScopes.length ? (
            bubbleScopes.map(([name, item]) => (
              <article key={name}>
                <div>
                  <i className={ac(usageScopeClassName(name))} />
                  <strong>{t(USAGE_SCOPE_LABELS[name])}</strong>
                  <b>{formatCount(item?.bubble_runs)}</b>
                </div>
                <p>
                  {t('usage.done_completed_errors_errors_timeouts_timeouts', {
                    done: formatCount(item?.bubble_done),
                    errors: formatCount(item?.bubble_errors),
                    timeouts: formatCount(item?.bubble_timeouts),
                  })}
                </p>
                <small>
                  {t('usage.average_duration_cycles_cycles_resumes_resumes', {
                    duration: formatDurationSeconds(item?.avg_bubble_seconds, t),
                    cycles: finite(item?.avg_bubble_cycles).toFixed(
                      item?.avg_bubble_cycles ? 1 : 0,
                    ),
                    resumes: formatCount(item?.bubble_resumes),
                  })}
                </small>
              </article>
            ))
          ) : (
            <p>{t('usage.no_autonomous_run_records_for_this_scope')}</p>
          )}
        </div>
      </section>

      <footer className={ac('usage-analytics-foot')}>
        <span>{t('usage.tracking_since_date', { date: reportStats.tracking_since || '—' })}</span>
        <span>{t('usage.generated_date', { date: generatedAt })}</span>
        <span>{t('usage.only_privacy_safe_aggregates_are_stored_raw_log')}</span>
      </footer>
    </div>
  )
}
