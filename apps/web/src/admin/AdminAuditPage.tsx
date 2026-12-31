import { ac } from './adminStyles'
import { useState, useMemo, useEffect } from 'react'
import { Search, Activity, RefreshCw } from 'lucide-react'
import { Tag, type SelectEntry, Select, Button, SearchField } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { useChannelDisplayNameMap } from '../runtime/channelMeta'
import { Panel, Loading, Empty, useLoad, api } from './primitives'
import { HubTabs, usePageChrome } from './pageChrome'
import { useDateTime } from '../lib/DateTimeContext'

const TRAFFIC_DIRECTIONS: Record<string, string> = {
  inbound: 'common.inbound',
  outbound: 'common.outbound',
}

const TRAFFIC_STATUSES: Record<string, string> = {
  received: 'audit.received',
  sent: 'audit.sent_2',
  denied: 'audit.denied',
  failed: 'common.failed',
  duplicate: 'audit.duplicate_ignored',
}

/**
 * Non-channel system sources only: live channels resolve through
 * `useChannelDisplayName` (descriptor displayName / channelMeta label), so no
 * channel names are hard-coded here.
 */
const TRAFFIC_SOURCES: Record<string, string> = {
  access_policy: 'audit.access_policy',
  agent: 'Agent',
  rest: 'REST',
  websocket: 'WebSocket',
  im: 'IM',
  main: 'common.primary',
  sprite: 'common.sprite',
  bubble: 'audit.bubbles',
  internal: 'audit.internal_collaboration',
}

const TRAFFIC_REASONS: Record<string, string> = {
  policy: 'audit.policy_denied',
  rejection_notice: 'audit.rejection_notice',
  message_id: 'audit.duplicate_message_id',
  no_channel: 'audit.no_matching_channel',
  participant_validation: 'audit.participant_validation',
  delivery: 'audit.delivery_failed',
  empty: 'audit.empty_message',
}

type AuditTab = 'audit' | 'runtime' | 'traffic'

/** Status tone for the traffic result pills, following the Hub design. */
function trafficTone(status: unknown): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'received' || status === 'sent') return 'success'
  if (status === 'duplicate') return 'warning'
  if (status === 'denied' || status === 'failed') return 'danger'
  return 'neutral'
}

function trafficActorLabel(
  entry: Json,
  t: TranslateFn,
): {
  role: string
  kind: 'main' | 'sprite' | 'bubble' | 'none'
  name: string
  detail: string
} {
  const actor = String(entry.actor || '').trim()
  const actorName = String(entry.actor_name || '').trim()
  const role = entry.direction === 'outbound' ? t('audit.sent') : t('audit.received_2')
  if (!actor) return { role, kind: 'none', name: '—', detail: '' }
  if (actor === 'main') {
    return {
      role,
      kind: 'main',
      name: actorName ? t('common.main_line_name', { name: actorName }) : t('common.primary'),
      detail: 'main',
    }
  }
  if (actor.startsWith('sprite:')) {
    const id = actor.slice('sprite:'.length)
    return {
      role,
      kind: 'sprite',
      name: actorName
        ? t('common.sprite_name', { name: actorName })
        : t('common.sprite_name', { name: id }),
      detail: actor,
    }
  }
  if (actor.startsWith('bubble:')) {
    const id = actor.slice('bubble:'.length)
    return { role, kind: 'bubble', name: t('audit.bubble_id', { id }), detail: actor }
  }
  return { role, kind: 'none', name: actorName || actor, detail: actor }
}

const TRAFFIC_COLUMNS = [
  'common.time',
  'audit.direction',
  'audit.partner_sent_received',
  'common.channel',
  'audit.counterpart_address',
  'common.result',
  'audit.source_reason',
] as const

function ChannelTrafficPanel({ data, error }: { data: Json | null; error: string }) {
  const { formatDateTime, formatTime, formatDate } = useDateTime()
  const { t } = useAdminI18n()
  const displayNameMap = useChannelDisplayNameMap()
  const [query, setQuery] = useState('')
  const resolveChannelLabel = (id: unknown) => {
    const raw = String(id || '').trim()
    if (!raw) return '—'
    return displayNameMap.get(raw) ?? raw
  }
  const resolveSourceLabel = (id: unknown) => {
    const raw = String(id || '').trim()
    if (!raw) return t('common.unknown')
    return displayNameMap.get(raw) ?? t(TRAFFIC_SOURCES[raw] || raw)
  }
  const [direction, setDirection] = useState('')
  const [status, setStatus] = useState('')
  const [actorFilter, setActorFilter] = useState('')
  const entries: Json[] = useMemo(() => data?.entries || [], [data])
  const actorOptions = useMemo<SelectEntry[]>(() => {
    const spriteActors = new Map<string, string>()
    let hasBubble = false
    for (const entry of entries) {
      const actor = String(entry.actor || '').trim()
      if (actor.startsWith('sprite:')) {
        if (!spriteActors.has(actor)) {
          spriteActors.set(actor, String(entry.actor_name || actor.slice('sprite:'.length)))
        }
      } else if (actor.startsWith('bubble:')) {
        hasBubble = true
      }
    }
    const base: SelectEntry[] = [
      { value: '', label: t('audit.all_partners') },
      { value: 'main', label: t('common.primary') },
    ]
    if (spriteActors.size > 0) {
      base.push({
        label: t('common.sprite'),
        options: [
          { value: 'sprite', label: t('audit.all_sprites') },
          ...[...spriteActors.entries()].map(([value, label]) => ({ value, label })),
        ],
      })
    }
    if (hasBubble) base.push({ value: 'bubble', label: t('audit.bubbles') })
    return base
  }, [entries, t])
  const filtered = entries.filter((entry: Json) => {
    if (direction && entry.direction !== direction) return false
    if (status && entry.status !== status) return false
    if (actorFilter) {
      const actor = String(entry.actor || '')
      if (actorFilter === 'sprite') {
        if (!actor.startsWith('sprite:')) return false
      } else if (actorFilter === 'bubble') {
        if (!actor.startsWith('bubble:')) return false
      } else if (actor !== actorFilter) return false
    }
    return (
      !query ||
      `${entry.channel} ${resolveChannelLabel(entry.channel)} ${entry.participant_id} ${entry.actor || ''} ${entry.actor_name || ''} ${entry.source} ${resolveSourceLabel(entry.source)} ${entry.reason}`
        .toLowerCase()
        .includes(query.toLowerCase())
    )
  })
  const resetFilters = () => {
    setQuery('')
    setDirection('')
    setStatus('')
    setActorFilter('')
  }
  return (
    <section className={ac('hub-audit-card')}>
      <header className={ac('hub-audit-card-head')}>
        <div className={ac('hub-section-title')}>
          <div>
            <h2>{t('audit.message_traffic_audit')}</h2>
            <p>{t('audit.records_every_channels_send_and_receive_results')}</p>
          </div>
        </div>
        <span className={ac('hub-audit-count')}>
          {t('audit.showing_shown_total', {
            shown: filtered.length,
            total: entries.length,
          })}
        </span>
      </header>
      <div className={ac('hub-audit-filters')}>
        <SearchField
          className={ac('hub-audit-search')}
          aria-label={t('audit.search_channel_peer_address_counterpart_or')}
          value={query}
          onChange={setQuery}
          placeholder={t('audit.search_channel_peer_address_counterpart_or')}
          decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
        />
        <Select
          aria-label={t('audit.direction')}
          value={direction}
          onChange={setDirection}
          options={[
            { value: '', label: t('audit.all_directions') },
            { value: 'inbound', label: t('common.inbound') },
            { value: 'outbound', label: t('common.outbound') },
          ]}
        />
        <Select
          aria-label={t('audit.partner')}
          value={actorFilter}
          onChange={setActorFilter}
          options={actorOptions}
        />
        <Select
          aria-label={t('common.status')}
          value={status}
          onChange={setStatus}
          options={[
            { value: '', label: t('common.all_statuses') },
            ...Object.entries(TRAFFIC_STATUSES).map(([value, label]) => ({
              value,
              label: t(label),
            })),
          ]}
        />
        <Button
          variant="outline"
          size="sm"
          className={ac('hub-audit-reset')}
          onClick={resetFilters}
        >
          {t('audit.reset_filters')}
        </Button>
      </div>
      {!data ? (
        <Loading error={error} />
      ) : filtered.length ? (
        <div className={ac('hub-traffic')}>
          <div className={ac('hub-traffic-row hub-traffic-head')}>
            {TRAFFIC_COLUMNS.map((column) => (
              <span key={column}>{t(column)}</span>
            ))}
          </div>
          {filtered.map((entry: Json, index: number) => {
            const actorInfo = trafficActorLabel(entry, t)
            return (
              <article
                className={ac(`hub-traffic-row ${entry.status || 'unknown'}`)}
                key={`${entry.ts}-${index}`}
              >
                <time title={formatDateTime(entry.ts)}>
                  <b>
                    {formatTime(entry.ts, [], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </b>
                  <small>{formatDate(entry.ts, [], { month: '2-digit', day: '2-digit' })}</small>
                </time>
                <span
                  className={ac('hub-traffic-direction')}
                  data-direction={entry.direction || 'unknown'}
                >
                  {t(TRAFFIC_DIRECTIONS[entry.direction] || entry.direction || 'common.unknown')}
                </span>
                <span
                  className={ac(`hub-traffic-actor ${actorInfo.kind}`)}
                  title={actorInfo.detail}
                >
                  {actorInfo.kind !== 'none' && (
                    <em className={ac('hub-traffic-role')}>{actorInfo.role}</em>
                  )}
                  <span>{actorInfo.name}</span>
                </span>
                <code title={entry.channel || undefined}>{resolveChannelLabel(entry.channel)}</code>
                <code className={ac('hub-traffic-peer')} title={entry.participant_id}>
                  {entry.participant_id || '—'}
                </code>
                <Tag shape="pill" tone={trafficTone(entry.status)} dot>
                  {t(TRAFFIC_STATUSES[entry.status] || entry.status || 'common.unknown')}
                </Tag>
                <small className={ac('hub-traffic-source')}>
                  {resolveSourceLabel(entry.source)}
                  {entry.reason ? ` · ${t(TRAFFIC_REASONS[entry.reason] || entry.reason)}` : ''}
                </small>
              </article>
            )
          })}
        </div>
      ) : (
        <Empty text="audit.no_message_traffic_records_match_the_current" />
      )}
    </section>
  )
}

export function Audit() {
  const { formatTime, formatDate, localDateKey } = useDateTime()
  const { t } = useAdminI18n()
  const audit = useLoad(() => api<Json>('/api/admin/audit?limit=300'), [])
  const diagnostics = useLoad(() => api<Json>('/api/admin/diagnostics/tasks'), [])
  const traffic = useLoad(() => api<Json>('/api/admin/channel-traffic?limit=500'), [])
  const reloadTraffic = traffic.reload
  const [tab, setTab] = useState<AuditTab>('traffic')
  const [query, setQuery] = useState('')
  const [result, setResult] = useState('')
  useEffect(() => {
    if (tab !== 'traffic') return
    const timer = window.setInterval(() => void reloadTraffic(), 5_000)
    return () => window.clearInterval(timer)
  }, [tab, reloadTraffic])
  const entries = audit.data?.entries || []
  const trafficEntries: Json[] = traffic.data?.entries || []
  const today = localDateKey()
  const todayTraffic = trafficEntries.filter((entry: Json) => localDateKey(entry.ts) === today)
  const inbound = todayTraffic.filter((entry: Json) => entry.direction === 'inbound').length
  const outbound = todayTraffic.filter((entry: Json) => entry.direction === 'outbound').length
  const delivered = todayTraffic.filter(
    (entry: Json) => entry.status === 'received' || entry.status === 'sent',
  ).length
  const denied = todayTraffic.filter((entry: Json) => entry.status === 'denied').length
  const duplicates = todayTraffic.filter((entry: Json) => entry.status === 'duplicate').length
  const deliveryFailures = todayTraffic.filter((entry: Json) => entry.status === 'failed').length
  const blocked = denied + duplicates + deliveryFailures
  const deliveryRate = todayTraffic.length
    ? Math.round((delivered / todayTraffic.length) * 1000) / 10
    : 100
  const todayCount = entries.filter((entry: Json) => localDateKey(entry.ts) === today).length
  const failed = entries.filter((entry: Json) => entry.result !== 'ok').length
  const checks = [
    Boolean(audit.data),
    Boolean(traffic.data),
    Boolean(diagnostics.data),
    failed === 0,
    deliveryFailures === 0,
    denied === 0,
  ]
  const passedChecks = checks.filter(Boolean).length
  const filtered = entries.filter((entry: Json) => {
    const matchesResult =
      !result || (result === 'ok' ? entry.result === 'ok' : entry.result !== 'ok')
    return (
      matchesResult && (!query || JSON.stringify(entry).toLowerCase().includes(query.toLowerCase()))
    )
  })
  const refresh = () =>
    tab === 'audit' ? audit.reload() : tab === 'runtime' ? diagnostics.reload() : traffic.reload()
  // Shell chrome: the view tabs and the single page action (refresh). Deps stay
  // primitive so the shell is not republished on every render.
  const tabs = (
    <HubTabs
      label={t('audit.diagnostics_audit_views')}
      value={tab}
      onChange={setTab}
      items={[
        { id: 'audit', label: t('audit.activity_timeline') },
        { id: 'traffic', label: t('audit.message_traffic') },
        { id: 'runtime', label: t('audit.runtime_diagnostics') },
      ]}
    />
  )
  const actions = (
    <Button variant="outline" size="sm" onClick={() => void refresh()}>
      <RefreshCw size={14} aria-hidden="true" />
      {t('common.refresh')}
    </Button>
  )
  usePageChrome({ tabs, actions }, [tab])
  return (
    <div className={ac('hub-audit')}>
      <section className={ac('hub-audit-metrics')}>
        <article className={ac('hub-metric')}>
          <header>
            <span>{t('audit.message_traffic_today')}</span>
            <Tag shape="pill" data-tone={deliveryRate >= 99 ? 'success' : 'warning'}>
              <i aria-hidden="true" />
              {t('audit.healthy_rate', { rate: deliveryRate })}
            </Tag>
          </header>
          <strong>
            {todayTraffic.length.toLocaleString()} <em>{t('audit.items')}</em>
          </strong>
          <small>
            {t('audit.inbound_inbound_outbound_outbound_metadata_only', { inbound, outbound })}
          </small>
        </article>
        <article className={ac('hub-metric')}>
          <header>
            <span>{t('audit.policy_blocks_anomalies')}</span>
            <Tag shape="pill" tone={'warning'} dot>
              {t('audit.filterable_by_result')}
            </Tag>
          </header>
          <strong>
            {blocked.toLocaleString()} <em>{t('audit.times')}</em>
          </strong>
          <small>
            {t('audit.policy_rejections_denied_duplicates_ignored', {
              denied,
              duplicate: duplicates,
              failed: deliveryFailures,
            })}
          </small>
        </article>
        <article className={ac('hub-metric')}>
          <header>
            <span>{t('audit.environment_storage_health')}</span>
            <Tag shape="pill" tone={passedChecks === checks.length ? 'success' : 'warning'} dot>
              {passedChecks === checks.length ? t('audit.all_healthy') : t('audit.needs_attention')}
            </Tag>
          </header>
          <strong>
            {passedChecks} / {checks.length} <em>{t('audit.checks_passed')}</em>
          </strong>
          <small>{t('audit.audit_log_traffic_log_event_loop_operation')}</small>
        </article>
      </section>
      {tab === 'audit' ? (
        <Panel
          title="audit.administrator_activity_timeline"
          note="audit.records_action_metadata_only_never_tokens_keys"
          className={ac('hub-audit-view')}
        >
          <div className={ac('hub-audit-filters')}>
            <SearchField
              className={ac('hub-audit-search')}
              aria-label={t('audit.search_audit_log')}
              value={query}
              onChange={setQuery}
              placeholder={t('audit.search_actions_targets_or_sources')}
              decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
            />
            <Select
              aria-label={t('audit.filter_audit_results')}
              value={result}
              onChange={setResult}
              options={[
                { value: '', label: t('audit.all_results') },
                { value: 'ok', label: t('audit.succeeded_only') },
                { value: 'failed', label: t('audit.failed_only') },
              ]}
            />
            <span className={ac('hub-audit-filter-count')}>
              {t('audit.count_records', { count: filtered.length })}
              <small>{t('audit.count_today', { count: todayCount })}</small>
            </span>
          </div>
          {!audit.data ? (
            <Loading error={audit.error} />
          ) : filtered.length ? (
            <div className={ac('hub-timeline')}>
              {filtered.map((entry: Json, index: number) => {
                const actionParts = String(entry.action || 'unknown').split('.')
                const area = actionParts.shift() || 'system'
                const action = actionParts.join(' · ') || entry.action
                return (
                  <article
                    key={entry.ts + '-' + index}
                    className={ac(entry.result === 'ok' ? 'ok' : 'failed')}
                  >
                    <div className={ac('hub-timeline-rail')}>
                      <i />
                    </div>
                    <time>
                      <b>{formatTime(entry.ts, [], { hour: '2-digit', minute: '2-digit' })}</b>
                      <span>{formatDate(entry.ts, [], { month: '2-digit', day: '2-digit' })}</span>
                    </time>
                    <div className={ac('hub-timeline-event')}>
                      <header>
                        <Tag>{area}</Tag>
                        <b>{action}</b>
                        <Tag shape="pill" tone={entry.result === 'ok' ? 'success' : 'danger'} dot>
                          {entry.result === 'ok' ? t('audit.succeeded') : entry.result}
                        </Tag>
                      </header>
                      <code>{entry.target || '—'}</code>
                      {entry.detail && <p>{entry.detail}</p>}
                      <footer>
                        {t('audit.source')} {entry.source || 'unknown'}
                      </footer>
                    </div>
                  </article>
                )
              })}
            </div>
          ) : (
            <Empty text="audit.no_audit_records_match_the_current_filter" />
          )}
        </Panel>
      ) : tab === 'runtime' ? (
        <Panel
          title="audit.event_loop_diagnostics"
          note="audit.pending_usually_means_a_task_is_waiting_for_a"
          className={ac('hub-audit-view')}
        >
          {!diagnostics.data ? (
            <Loading error={diagnostics.error} />
          ) : (
            <>
              <div className={ac('hub-runtime-callout')}>
                <Activity size={20} />
                <div>
                  <b>
                    {t('audit.count_tasks_are_waiting', {
                      count: Number(diagnostics.data.pending) || 0,
                    })}
                  </b>
                  <span>
                    {t('audit.sampled_count_background_tasks_expand_an_item', {
                      count: Number(diagnostics.data.total) || 0,
                    })}
                  </span>
                </div>
              </div>
              <div className={ac('hub-runtime-grid')}>
                {(diagnostics.data.tasks || []).map((task: Json, index: number) => (
                  <details
                    key={(task.name || 'task') + '-' + index}
                    className={ac(task.current ? 'current' : task.done ? 'done' : '')}
                  >
                    <summary>
                      <span className={ac('hub-task-signal')}>
                        <i />
                      </span>
                      <div>
                        <b>{task.name || 'task-' + index}</b>
                        <code>{task.coro || 'unknown coroutine'}</code>
                      </div>
                      <span className={ac('hub-task-state')}>
                        {task.current
                          ? t('audit.current_request')
                          : task.done
                            ? t('common.completed')
                            : t('audit.waiting')}
                      </span>
                    </summary>
                    <div className={ac('hub-task-waiting')}>
                      <span>{t('audit.waiting_at')}</span>
                      <code>
                        {task.waiting_at || t('audit.no_waiting_position_the_task_may_not_have')}
                      </code>
                      <pre>{JSON.stringify(task, null, 2)}</pre>
                    </div>
                  </details>
                ))}
              </div>
            </>
          )}
        </Panel>
      ) : (
        <ChannelTrafficPanel data={traffic.data} error={traffic.error} />
      )}
    </div>
  )
}
