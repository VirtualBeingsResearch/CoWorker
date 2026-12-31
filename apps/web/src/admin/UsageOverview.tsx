import { ac } from './adminStyles'
import { useState, type MouseEvent } from 'react'
import { Activity, TriangleAlert } from 'lucide-react'

import type { UsageStats } from '../api/types'
import { useAdminI18n } from '../i18n/admin'
import {
  USAGE_WINDOWS,
  formatCacheRate,
  formatCount,
  formatTokenUnits,
  type UsageWindowKey,
} from '../lib/usageStats'
import { CurrencyCostSummary } from './CurrencyCostSummary'
import { Tag } from '@coworker/ui/primitives'

type AdminUsageOverviewProps = {
  stats: UsageStats | null
  loading: boolean
  error: string
  analyticsHref: string
  pricingHref: string
  onOpenAnalytics: (event: MouseEvent<HTMLAnchorElement>) => void
}

export function AdminUsageOverview({
  stats,
  loading,
  error,
  analyticsHref,
  pricingHref,
  onOpenAnalytics,
}: AdminUsageOverviewProps) {
  const { language, t } = useAdminI18n()
  const [windowKey, setWindowKey] = useState<UsageWindowKey>('today')
  const windowStats = stats?.[windowKey]
  const hasCalls = Number(windowStats?.llm_calls || 0) > 0
  const untracked = Number(windowStats?.untracked_calls || 0)
  const estimated = Number(windowStats?.estimated_calls || 0)
  const exact = Number(windowStats?.exact_calls || 0)
  const executionIssues =
    Number(windowStats?.tool_errors || 0) +
    Number(windowStats?.skill_load_errors || 0) +
    Number(windowStats?.bubble_errors || 0) +
    Number(windowStats?.bubble_timeouts || 0)
  const confidence = exact + estimated + untracked > 0 ? exact / (exact + estimated + untracked) : 0

  return (
    <section className={ac('hub-usage-card')} aria-label={t('overview.runtime_data_overview')}>
      <header className={ac('hub-usage-head')}>
        <div>
          <h2>{t('overview.runtime_data_overview')}</h2>
          <p>
            {stats?.subject?.mode === 'all' && Number(stats.subject.sprite_count || 0) > 0
              ? t('overview.main_line_sprites_combined_resource_usage')
              : t('overview.resource_usage_execution_outcomes_and_data')}
          </p>
        </div>
        <div className={ac('hub-usage-windows')} role="group" aria-label={t('common.time_range')}>
          {USAGE_WINDOWS.map((item) => (
            <button
              type="button"
              className={ac(windowKey === item.key ? 'active' : '')}
              aria-pressed={windowKey === item.key}
              onClick={() => setWindowKey(item.key)}
              key={item.key}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
      </header>
      {loading && !stats ? (
        <div className={ac('hub-usage-state')} role="status">
          <Activity size={18} />
          {t('common.reading_runtime_analytics')}
        </div>
      ) : error && !stats ? (
        <div className={ac('hub-usage-state error')} role="alert">
          <TriangleAlert size={18} />
          {error}
        </div>
      ) : !windowStats ? (
        <div className={ac('hub-usage-state error')} role="alert">
          <TriangleAlert size={18} />
          {t('common.runtime_analytics_are_unavailable')}
        </div>
      ) : (
        <>
          <div className={ac('hub-usage-metrics')}>
            <article>
              <span>{t('common.total_tokens')}</span>
              <strong>{formatTokenUnits(windowStats.total_tokens)}</strong>
              <small>
                {t('overview.count_model_calls', { count: formatCount(windowStats.llm_calls) })}
              </small>
            </article>
            <article>
              <span>{t('common.estimated_spend')}</span>
              <CurrencyCostSummary
                costs={windowStats.estimated_costs}
                language={language}
                limit={1}
              />
              <small>
                {t('overview.pricing_coverage_rate', {
                  rate: formatCacheRate(windowStats.pricing_coverage),
                })}{' '}
                ·{' '}
                <a className={ac('usage-pricing-shortcut')} href={pricingHref}>
                  {t('common.manage_pricing')} ↗
                </a>
              </small>
            </article>
            <article>
              <span>{t('overview.input_tokens')}</span>
              <strong>{formatTokenUnits(windowStats.input_tokens)}</strong>
              <small>{t('overview.recorded_input')}</small>
            </article>
            <article>
              <span>{t('overview.output_tokens')}</span>
              <strong>{formatTokenUnits(windowStats.output_tokens)}</strong>
              <small>{t('overview.recorded_output')}</small>
            </article>
            <article>
              <span>{t('overview.cache_hit')}</span>
              <strong>{formatCacheRate(windowStats.cache_rate)}</strong>
              <small>
                {t('overview.count_cached_tokens', {
                  count: formatTokenUnits(windowStats.cached_tokens),
                })}
              </small>
            </article>
          </div>
          {!hasCalls && (
            <p className={ac('hub-usage-notice')}>
              <Activity size={14} />
              {t('overview.no_model_calls_have_been_collected_in_this_time')}
            </p>
          )}
          <div className={ac('hub-usage-quality')}>
            <span className={ac('hub-usage-confidence')}>
              {t('common.data_confidence')} ·{' '}
              {t('common.exact_exact_estimated_estimated_unknown', {
                exact: formatCount(exact),
                estimated: formatCount(estimated),
                unknown: formatCount(untracked),
              })}
            </span>
            <i className={ac('hub-usage-track')} aria-hidden="true">
              <b style={{ width: `${Math.round(confidence * 100)}%` }} />
            </i>
            <span className={ac('hub-usage-status')}>
              {executionIssues ? (
                <Tag shape="pill" tone={'danger'} dot>
                  {t('overview.count_items_to_inspect', { count: formatCount(executionIssues) })}
                </Tag>
              ) : (
                <Tag shape="pill" tone={'success'} dot>
                  {t('common.no_current_anomalies')}
                </Tag>
              )}
            </span>
            <a className={ac('hub-usage-open')} href={analyticsHref} onClick={onOpenAnalytics}>
              {t('overview.open_runtime_analytics')} ↗
            </a>
          </div>
        </>
      )}
    </section>
  )
}
