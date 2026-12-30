import { ac } from './adminStyles'
import { type MouseEvent as ReactMouseEvent, useState, useMemo, useCallback } from 'react'
import {
  ListTodo,
  Orbit,
  MessagesSquare,
  Database,
  AlarmClock,
  CircleGauge,
  Pause,
  Play,
  TriangleAlert,
} from 'lucide-react'
import type { Activity } from 'lucide-react'
import { type Section, sectionHref, modelPricingHref } from './adminNavigation'
import { NoticeBanner, MetricCard } from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
import { Tag, Button, type SelectEntry, Select } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { AdminUsageOverview } from './UsageOverview'
import { AdminUsageAnalytics } from './UsageAnalytics'
import type { UsageStats } from '../api/types'
import { type SpriteListItem, sortSprites } from './sprites'
import { useLoad, api, Loading, Panel, useUrlParam } from './primitives'
import { useDateTime } from '../lib/DateTimeContext'

function runtimeErrorCategoryLabel(category: string, t: TranslateFn) {
  switch (category) {
    case 'transient':
      return t('overview.transient_network_upstream_failure')
    case 'auth':
      return t('overview.model_authentication_failed')
    case 'quota':
      return t('overview.quota_or_billing_limit_reached')
    case 'config':
      return t('overview.model_configuration_unavailable')
    case 'context_overflow':
      return t('overview.context_length_overflow')
    case 'invalid_request':
      return t('overview.invalid_request_payload')
    default:
      return t('overview.execution_error')
  }
}

function runtimeErrorActionLabel(action: string, t: TranslateFn) {
  switch (action) {
    case 'long_backoff':
      return t('overview.context_preserved_probing_with_long_backoff')
    case 'compressing':
      return t('overview.attempting_emergency_context_compression')
    case 'context_reset':
      return t('overview.emergency_backup_saved_and_context_reset')
    default:
      return t('overview.context_preserved_retrying_with_backoff')
  }
}

function runtimeWakePolicy(status: Json, t: TranslateFn) {
  if (status.passive_mode) return t('overview.external_events_only')
  if (Number(status.idle_sleep_seconds) === 0) return t('overview.continuous_no_idle_interval')
  return t('overview.self_wakes_every_seconds_seconds', { seconds: status.idle_sleep_seconds })
}

export function Overview({
  name,
  onNavigate,
}: {
  name: string
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, section: Section) => void
}) {
  const { t, tr } = useAdminI18n()
  const { formatTime, formatDateTime } = useDateTime()
  const { data, error, loading, reload } = useLoad(() => api<Json>('/api/admin/overview'), [])
  const usage = useLoad(() => api<UsageStats>('/api/admin/usage'), [])
  const [resuming, setResuming] = useState(false)
  const [resumeError, setResumeError] = useState('')
  const [pausing, setPausing] = useState(false)
  const reloadAll = async () => {
    await Promise.all([reload(), usage.reload()])
  }
  const resume = async () => {
    setResuming(true)
    setResumeError('')
    try {
      await api('/api/admin/resume', { method: 'POST' })
      await reload()
    } catch (error) {
      setResumeError(error instanceof Error ? error.message : t('common.failed_to_continue'))
    } finally {
      setResuming(false)
    }
  }
  const pause = async () => {
    setPausing(true)
    setResumeError('')
    try {
      await api('/api/admin/pause', { method: 'POST' })
      await reload()
    } catch (error) {
      setResumeError(error instanceof Error ? error.message : t('overview.failed_to_pause'))
    } finally {
      setPausing(false)
    }
  }
  if (loading || !data) return <Loading error={error} />
  const status = data.status
  const counts = data.counts
  const running = status.is_running
  const paused = running && Boolean(status.paused)
  const errorState = status.error_state ?? null
  const resting = running && Boolean(status.is_sleeping)
  const firstPassiveStart =
    running &&
    status.startup_reason === 'bootstrap' &&
    Boolean(status.passive_mode) &&
    Number(status.cycle_count || 0) === 0
  const isConfigLikeError =
    errorState && ['auth', 'quota', 'config'].includes(String(errorState.category))
  const wakePolicy = runtimeWakePolicy(status, t)
  const sampledAt = formatTime(new Date(), undefined, { hour: '2-digit', minute: '2-digit' })
  const operations: Array<{
    label: string
    value: number
    note: string
    icon: typeof Activity
    section: Section
  }> = [
    {
      label: t('overview.active_tasks'),
      value: counts.active_tasks,
      note: t('overview.count_total', { count: counts.tasks }),
      icon: ListTodo,
      section: 'runtime',
    },
    {
      label: tr('web.hub.bubbles'),
      value: counts.active_bubbles,
      note: tr('web.hub.bubbles_desc'),
      icon: Orbit,
      section: 'memory',
    },
    {
      label: t('overview.short_term_context'),
      value: counts.short_term_messages,
      note: t('overview.count_tree_nodes', { count: data.memory.tree_nodes }),
      icon: MessagesSquare,
      section: 'memory',
    },
    {
      label: t('common.long_term_memory'),
      value: counts.long_term_memories,
      note: t('overview.semantically_searchable'),
      icon: Database,
      section: 'memory',
    },
    {
      label: t('overview.pending_triggers'),
      value: counts.alarms,
      note: t('overview.waiting_in_the_background'),
      icon: AlarmClock,
      section: 'runtime',
    },
    {
      label: t('overview.context_capacity'),
      value: data.memory.max_tokens,
      note: 'Token',
      icon: CircleGauge,
      section: 'memory',
    },
  ]
  const statePill = paused ? (
    <Tag shape="pill" tone={'accent'} dot>
      {t('common.paused')}
    </Tag>
  ) : errorState ? (
    <Tag shape="pill" tone={'danger'} dot>
      {t('overview.backing_off_after_error')}
    </Tag>
  ) : resting ? (
    <Tag shape="pill" tone={'warning'} dot>
      {tr('web.hub.idle')}
    </Tag>
  ) : running ? (
    <Tag shape="pill" tone={'success'} dot>
      {t('common.running')}
    </Tag>
  ) : (
    <Tag shape="pill" tone={'neutral'} dot>
      {t('overview.waiting_for_signal')}
    </Tag>
  )
  return (
    <div className={ac('page-stack hub-overview')}>
      <section className={ac('hub-hero')}>
        <div className={ac('hub-hero-identity')}>
          <img className={ac('hub-hero-logo')} src="/favicon.png" alt="" />
          <div className={ac('hub-hero-names')}>
            <div className={ac('hub-hero-name-row')}>
              <h2 title={name || t('common.coworker')}>{name || t('common.coworker')}</h2>
              {statePill}
            </div>
            <p className={ac('hub-hero-model')} title={status.model || undefined}>
              {[status.provider, status.model].filter(Boolean).join(' / ') || '—'}
            </p>
          </div>
        </div>
        <dl className={ac('hub-hero-telemetry')}>
          <div>
            <dt>{t('overview.life_cycle')}</dt>
            <dd>{t('overview.cycle_count', { count: status.cycle_count || 0 })}</dd>
          </div>
          <div>
            <dt>{t('overview.wake_policy')}</dt>
            <dd title={wakePolicy}>{wakePolicy}</dd>
          </div>
          <div>
            <dt>{t('overview.current_sample')}</dt>
            <dd>{sampledAt}</dd>
          </div>
        </dl>
        <div className={ac('hub-hero-actions')}>
          {running && !paused && (
            <Button
              size="sm"
              disabled={pausing}
              onClick={() => void pause()}
              title={t('overview.pause_the_main_loop_abort_the_model_call_in')}
            >
              {t(pausing ? 'overview.pausing' : 'common.pause')}
            </Button>
          )}
          {(paused || (resting && !firstPassiveStart)) && (
            <Button
              variant="primary"
              size="sm"
              disabled={resuming}
              onClick={() => void resume()}
              title={
                paused
                  ? t('overview.end_the_pause_and_process_the_kept_messages')
                  : t('overview.wake_the_main_loop_without_adding_a_message')
              }
            >
              <Play size={14} />
              {t(resuming ? 'common.continuing' : paused ? 'overview.resume' : 'common.continue')}
            </Button>
          )}
          <Button size="sm" onClick={() => void reloadAll()} title={t('overview.refresh_overview')}>
            {t('common.refresh')}
          </Button>
        </div>
      </section>
      {paused && (
        <NoticeBanner tone="warning" role="status">
          <Pause size={17} />
          <span>{t('overview.the_partner_is_paused_the_model_call_in')}</span>
        </NoticeBanner>
      )}
      {errorState && (
        <NoticeBanner
          tone={noticeTone(errorState.category === 'transient' ? 'amber' : 'error')}
          role="alert"
          className={ac('runtime-error-notice')}
        >
          <TriangleAlert size={17} aria-hidden="true" />
          <div className={ac('runtime-error-body')}>
            <div className={ac('runtime-error-head')}>
              <strong>{runtimeErrorCategoryLabel(String(errorState.category), t)}</strong>
              {errorState.status_code ? (
                <span className={ac('runtime-error-pill')}>HTTP {errorState.status_code}</span>
              ) : null}
              <span className={ac('runtime-error-pill')}>
                {t('common.count_in_a_row', { count: errorState.consecutive_count || 1 })}
              </span>
              <span className={ac('runtime-error-action-note')}>
                {runtimeErrorActionLabel(String(errorState.recovery_action), t)}
              </span>
            </div>
            {errorState.message && (
              <p className={ac('runtime-error-detail')}>{errorState.message}</p>
            )}
            <small className={ac('runtime-error-meta')}>
              {errorState.provider || status.provider}/{errorState.model || status.model}
              {errorState.next_retry_at
                ? ` · ${t('overview.next_retry_at_time', { time: formatDateTime(errorState.next_retry_at) })}`
                : ''}
            </small>
          </div>
          <div className={ac('runtime-error-actions')}>
            {isConfigLikeError && (
              <a
                className={ac('ghost mini')}
                href={sectionHref('models')}
                onClick={(event) => onNavigate(event, 'models')}
              >
                {t('overview.check_model_settings')}
              </a>
            )}
            {running && !paused && (
              <button
                type="button"
                className={ac('ghost mini')}
                disabled={resuming}
                onClick={() => void resume()}
              >
                {t(resuming ? 'overview.retrying' : 'overview.retry_now')}
              </button>
            )}
          </div>
        </NoticeBanner>
      )}
      {firstPassiveStart && (
        <section className={ac('overview-first-cycle')} role="note">
          <div className={ac('overview-first-cycle-mark')}>
            <Orbit size={22} />
            <i />
          </div>
          <div>
            <span>{t('overview.passive_mode_first_run')}</span>
            <h2>{t('overview.begin_her_first_observation_of_the_world')}</h2>
            <p>{t('overview.passive_mode_does_not_start_the_life_cycle_on')}</p>
          </div>
          {resting ? (
            <button
              type="button"
              className={ac('primary')}
              disabled={resuming}
              onClick={() => void resume()}
            >
              <Play size={15} />
              {t(resuming ? 'overview.starting' : 'overview.begin_first_run')}
            </button>
          ) : (
            <small>{t('overview.preparing_the_first_run_refresh_in_a_moment')}</small>
          )}
        </section>
      )}
      {resumeError && (
        <NoticeBanner tone="danger" role="alert">
          <TriangleAlert size={17} />
          <span>{resumeError}</span>
        </NoticeBanner>
      )}
      {data.pending_restart && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={17} />
          <span>{t('overview.configuration_changes_are_waiting_for_a_restart')}</span>
        </NoticeBanner>
      )}
      <div className={ac('hub-overview-grid')}>
        <AdminUsageOverview
          stats={usage.data}
          loading={usage.loading}
          error={usage.error}
          analyticsHref={sectionHref('usage')}
          pricingHref={modelPricingHref()}
          onOpenAnalytics={(event) => onNavigate(event, 'usage')}
        />
        <Panel
          title="overview.runtime_snapshot"
          note="overview.current_tasks_memory_and_background_watch"
          className={ac('hub-snapshot')}
        >
          <div className={ac('hub-snapshot-grid')}>
            {operations.map((item) => (
              <MetricCard
                key={item.label}
                className={ac('hub-snapshot-item')}
                href={sectionHref(item.section)}
                onClick={(event) => onNavigate(event, item.section)}
                icon={<item.icon size={16} />}
                label={item.label}
                value={Number(item.value).toLocaleString()}
                note={item.note}
              />
            ))}
          </div>
          <footer className={ac('hub-snapshot-foot')}>
            <span>
              {t('overview.backfill_status')}：
              {data.memory.backfill?.running
                ? `${data.memory.backfill.done}/${data.memory.backfill.total}`
                : t('overview.idle')}
            </span>
            <span>
              {t('overview.current_start')}：<time>{formatDateTime(status.started_at)}</time>
            </span>
          </footer>
        </Panel>
      </div>
    </div>
  )
}

/** Usage analytics subjects: `all` (default), `main`, or a sprite id. */
const USAGE_SUBJECT_PATTERN = /^(?:all|main|spr_[A-Za-z0-9_-]{1,80})$/

export function UsageAnalyticsPage({
  hostName,
  onOpenLogs,
  pricingHref,
}: {
  hostName: string
  onOpenLogs: (startTime?: string, endTime?: string, eventType?: string) => void
  pricingHref: string
}) {
  const { t } = useAdminI18n()
  const [urlSubject, setUrlSubject] = useUrlParam('subject', USAGE_SUBJECT_PATTERN)
  // Default (and absent param) is the combined view of every subject.
  const subject = urlSubject || 'all'
  const spritesLoad = useLoad(
    () => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites').catch(() => ({ sprites: [] })),
    [],
  )
  const sprites = useMemo(
    () => sortSprites(spritesLoad.data?.sprites || []),
    [spritesLoad.data?.sprites],
  )
  const usagePath = (subjectKey: string) => {
    if (subjectKey === 'main') return '/api/admin/usage?subject=main'
    if (subjectKey.startsWith('spr_'))
      return `/api/admin/usage?sprite=${encodeURIComponent(subjectKey)}`
    return '/api/admin/usage'
  }
  const usage = useLoad(() => api<UsageStats>(usagePath(subject)), [subject])
  const subjectOptions = useMemo<SelectEntry[]>(() => {
    const entries: SelectEntry[] = [
      { label: t('overview.all_main_line_sprites'), value: 'all' },
      {
        label: t('common.main_line_name', { name: hostName || t('common.primary') }),
        value: 'main',
      },
    ]
    if (sprites.length > 0) {
      entries.push({
        label: t('common.sprite'),
        options: sprites.map((item) => ({
          value: item.manifest.id,
          label:
            item.manifest.status === 'archived'
              ? t('common.name_archived', { name: item.manifest.name })
              : item.manifest.name,
        })),
      })
    }
    return entries
  }, [hostName, sprites, t])
  const subjectMeta = usage.data?.subject
  const switchSubject = useCallback(
    (next: string) => {
      if (next === subject || !USAGE_SUBJECT_PATTERN.test(next)) return
      setUrlSubject(next === 'all' ? '' : next)
      window.scrollTo({ top: 0, behavior: 'smooth' })
    },
    [subject, setUrlSubject],
  )
  const subjectPicker = useMemo(
    () => (
      <div className={ac('subject-picker')}>
        <span>{t('overview.subject')}</span>
        <Select
          aria-label={t('overview.subject')}
          value={subject}
          onChange={switchSubject}
          options={subjectOptions}
        />
      </div>
    ),
    [subject, subjectOptions, switchSubject, t],
  )
  return (
    <AdminUsageAnalytics
      stats={usage.data}
      loading={usage.loading}
      error={usage.error}
      onReload={usage.reload}
      onLoadRange={(startDate, endDate) => {
        const query = new URLSearchParams({ start_date: startDate, end_date: endDate })
        const path = usagePath(subject)
        return api<UsageStats>(`${path}${path.includes('?') ? '&' : '?'}${query.toString()}`)
      }}
      onOpenLogs={onOpenLogs}
      pricingHref={pricingHref}
      subjectPicker={subjectPicker}
      subjects={subjectMeta?.mode === 'all' ? usage.data?.subjects : undefined}
      activeSubjectId={subject}
      onSwitchSubject={switchSubject}
    />
  )
}
