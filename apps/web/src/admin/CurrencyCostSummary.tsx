import { ac } from './adminStyles'
import { useState } from 'react'

import type { AdminLanguage } from '../i18n/admin'
import { useAdminI18n } from '../i18n/admin'
import { costEntries, formatCostSummary, formatCurrencyAmount } from '../lib/usageStats'

export function CurrencyCostSummary({
  costs,
  language,
  limit = 2,
}: {
  costs?: Record<string, number> | null
  language: AdminLanguage
  limit?: number
}) {
  const { t } = useAdminI18n()
  const [expanded, setExpanded] = useState(false)
  const entries = costEntries(costs)
  if (!entries.length) return <span className={ac('currency-cost-summary is-empty')}>—</span>

  const collapsedLimit = Math.max(1, limit)
  const visibleEntries = expanded ? entries : entries.slice(0, collapsedLimit)
  const hiddenCount = Math.max(0, entries.length - collapsedLimit)
  const fullSummary = formatCostSummary(costs, language)

  return (
    <span className={ac('currency-cost-summary')} title={fullSummary} aria-label={fullSummary}>
      {visibleEntries.map(([currency, amount]) => (
        <span key={currency}>{formatCurrencyAmount(currency, amount, language)}</span>
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t('common.collapse')
              : t('overview.show_all_count_currencies', { count: entries.length })
          }
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? t('common.collapse') : `+${hiddenCount}`}
        </button>
      )}
    </span>
  )
}
