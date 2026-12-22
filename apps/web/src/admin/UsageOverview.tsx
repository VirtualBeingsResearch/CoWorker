import { useState, type MouseEvent } from 'react'
import { Activity, TriangleAlert } from 'lucide-react'

import type { UsageStats } from '../api/types'
import { t, useAdminI18n } from '../i18n/admin'
import {
  USAGE_WINDOWS,
  formatCacheRate,
  formatCount,
  formatTokenUnits,
  type UsageWindowKey,
} from '../lib/usageStats'
import { CurrencyCostSummary } from './CurrencyCostSummary'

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
  const { language } = useAdminI18n()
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
    <section className="hub-usage-card" aria-label={t('运行数据概览')}>
      <header className="hub-usage-head">
        <div>
          <h2>{t('运行数据概览')}</h2>
          <p>
            {stats?.subject?.mode === 'all' && Number(stats.subject.sprite_count || 0) > 0
              ? t('主线与精灵汇总 · 资源消耗、执行结果与数据可信度')
              : t('资源消耗、执行结果与数据可信度')}
          </p>
        </div>
        <div className="hub-usage-windows" role="group" aria-label={t('统计窗口')}>
          {USAGE_WINDOWS.map((item) => (
            <button
              type="button"
              className={windowKey === item.key ? 'active' : ''}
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
        <div className="hub-usage-state" role="status">
          <Activity size={18} />
          {t('正在读取运行分析…')}
        </div>
      ) : error && !stats ? (
        <div className="hub-usage-state error" role="alert">
          <TriangleAlert size={18} />
          {error}
        </div>
      ) : !windowStats ? (
        <div className="hub-usage-state error" role="alert">
          <TriangleAlert size={18} />
          {t('运行分析暂不可用')}
        </div>
      ) : (
        <>
          <div className="hub-usage-metrics">
            <article>
              <span>{t('总 Token')}</span>
              <strong>{formatTokenUnits(windowStats.total_tokens)}</strong>
              <small>
                {t('{{count}} 次模型调用', { count: formatCount(windowStats.llm_calls) })}
              </small>
            </article>
            <article>
              <span>{t('预估消费')}</span>
              <CurrencyCostSummary
                costs={windowStats.estimated_costs}
                language={language}
                limit={1}
              />
              <small>
                {t('定价覆盖 {{rate}}', { rate: formatCacheRate(windowStats.pricing_coverage) })} ·{' '}
                <a className="usage-pricing-shortcut" href={pricingHref}>
                  {t('管理定价')} ↗
                </a>
              </small>
            </article>
            <article>
              <span>{t('输入 Token')}</span>
              <strong>{formatTokenUnits(windowStats.input_tokens)}</strong>
              <small>{t('已记录输入')}</small>
            </article>
            <article>
              <span>{t('输出 Token')}</span>
              <strong>{formatTokenUnits(windowStats.output_tokens)}</strong>
              <small>{t('已记录输出')}</small>
            </article>
            <article>
              <span>{t('缓存命中')}</span>
              <strong>{formatCacheRate(windowStats.cache_rate)}</strong>
              <small>
                {t('{{count}} 缓存 Token', { count: formatTokenUnits(windowStats.cached_tokens) })}
              </small>
            </article>
          </div>
          {!hasCalls && (
            <p className="hub-usage-notice">
              <Activity size={14} />
              {t('这个统计窗口尚未采集到模型调用。')}
            </p>
          )}
          <div className="hub-usage-quality">
            <span className="hub-usage-confidence">
              {t('数据可信度')} ·{' '}
              {t('{{exact}} 精确 · {{estimated}} 估算 · {{unknown}} 未追踪', {
                exact: formatCount(exact),
                estimated: formatCount(estimated),
                unknown: formatCount(untracked),
              })}
            </span>
            <i className="hub-usage-track" aria-hidden="true">
              <b style={{ width: `${Math.round(confidence * 100)}%` }} />
            </i>
            <span className="hub-usage-status">
              {executionIssues ? (
                <span className="hub-pill" data-tone="danger">
                  <i />
                  {t('{{count}} 项需检查', { count: formatCount(executionIssues) })}
                </span>
              ) : (
                <span className="hub-pill" data-tone="success">
                  <i />
                  {t('暂无异常')}
                </span>
              )}
            </span>
            <a className="hub-usage-open" href={analyticsHref} onClick={onOpenAnalytics}>
              {t('打开运行分析')} ↗
            </a>
          </div>
        </>
      )}
    </section>
  )
}
