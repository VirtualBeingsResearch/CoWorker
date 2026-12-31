import { Tag } from '../primitives/Status.js'
import styles from './ChannelStatusCard.module.css'

/** Runtime health of one channel as the server reports it. */
export type ChannelHealthTone = 'healthy' | 'degraded' | 'error' | 'stopped'

export interface ChannelStatusCardProps {
  /** Localized channel display name (the card never resolves names itself). */
  readonly title: string
  /** Real runtime health from `GET /api/admin/channels` / the SSE stream. */
  readonly health: ChannelHealthTone
  /** Localized health label shown inside the pill. */
  readonly healthLabel: string
  /** One-line summary/error text from the channel's health report. */
  readonly summary?: string
  /** Extra detail line (metrics, rule counts, instance counts…). */
  readonly detail?: string
  /** Test hook (`data-cw-channel-card`). */
  readonly testId?: string
}

const TONE_BY_HEALTH: Record<ChannelHealthTone, 'success' | 'warning' | 'danger' | 'neutral'> = {
  healthy: 'success',
  degraded: 'warning',
  error: 'danger',
  stopped: 'neutral',
}

/**
 * The shared channel workbench summary card: a display name plus the real
 * runtime state pill and the channel's own summary/detail lines. The web app
 * and every channel plugin bundle render this one component so builtin and
 * external channels look identical and always show live status.
 */
export function ChannelStatusCard({
  title,
  health,
  healthLabel,
  summary,
  detail,
  testId,
}: ChannelStatusCardProps) {
  return (
    <article className={styles.card} data-cw-channel-card={testId}>
      <header className={styles.header}>
        <b className={styles.title}>{title}</b>
        <Tag shape="pill" tone={TONE_BY_HEALTH[health]} dot>
          {healthLabel}
        </Tag>
      </header>
      {summary ? <small className={styles.summary}>{summary}</small> : null}
      {detail ? <small className={styles.detail}>{detail}</small> : null}
    </article>
  )
}
