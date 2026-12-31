import { ChannelStatusCard } from '@coworker/ui/patterns'
import { useAdminI18n } from '../i18n/admin'
import { channelStatusDisplayName, useChannelStatus } from '../runtime/channelStatus'

export interface DefaultChannelSummaryCardProps {
  /** The channel id the card describes (also the test hook). */
  readonly channelId?: string
  /** Optional extra detail line the host computed (e.g. access rule counts). */
  readonly detail?: string
}

/**
 * The workbench's fallback summary card: real runtime state from
 * `GET /api/admin/channels` + the SSE stream, rendered through the shared
 * `ChannelStatusCard` pattern. Every channel without a plugin-contributed
 * `SummaryCard` (builtin stream/desktop, Tier 1 declarative channels, external
 * plugins) shows this card, so a channel that only registers a descriptor
 * still surfaces live health, summary, and metrics.
 */
export function DefaultChannelSummaryCard({ channelId, detail }: DefaultChannelSummaryCardProps) {
  const { language, t } = useAdminI18n()
  const status = useChannelStatus(channelId)
  const title = channelStatusDisplayName(status, language === 'zh' ? 'zh' : 'en') ?? channelId ?? ''
  const health = status?.health ?? 'stopped'
  const summary =
    health === 'error' ? (status?.error ?? status?.summary) : (status?.summary ?? status?.error)
  const metricEntries = Object.entries(status?.metrics ?? {}).slice(0, 3)
  const metricsDetail = metricEntries.length
    ? metricEntries.map(([key, value]) => `${key}=${String(value)}`).join(' · ')
    : undefined
  const lines = [metricsDetail, detail].filter((line): line is string => Boolean(line))
  return (
    <ChannelStatusCard
      title={title}
      health={health}
      healthLabel={t(`common.channel_health_${health}`)}
      summary={summary || undefined}
      detail={lines.length > 0 ? lines.join(' · ') : undefined}
      testId={channelId}
    />
  )
}
