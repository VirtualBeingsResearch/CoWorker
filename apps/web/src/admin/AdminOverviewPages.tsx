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
import { t, tr } from '../i18n/admin'
import { AdminUsageOverview } from './UsageOverview'
import { AdminUsageAnalytics } from './UsageAnalytics'
import type { UsageStats } from '../api/types'
import { type SpriteListItem, sortSprites } from './sprites'
import { useLoad, api, Loading, Panel, useUrlParam } from './primitives'
import { formatTime, formatDateTime } from '../lib/dateTime'

function runtimeErrorCategoryLabel(category: string) {
  switch (category) {
    case 'transient':
      return t('瞬时网络/上游故障')
    case 'auth':
      return t('模型鉴权失败')
    case 'quota':
      return t('额度/计费受限')
    case 'config':
      return t('模型配置不可用')
    case 'context_overflow':
      return t('上下文长度溢出')
    case 'invalid_request':
      return t('请求格式异常')
    default:
      return t('执行异常')
  }
}

function runtimeErrorActionLabel(action: string) {
  switch (action) {
    case 'long_backoff':
      return t('上下文已保留，长退避探活中')
    case 'compressing':
      return t('正在尝试紧急压缩上下文')
    case 'context_reset':
      return t('已应急备份并重置上下文，冷却中')
    default:
      return t('上下文已保留，自动退避重试中')
  }
}

function runtimeWakePolicy(status: Json) {
  if (status.passive_mode) return t('仅由外部事件唤醒')
  if (Number(status.idle_sleep_seconds) === 0) return t('无间隔持续运行')
  return t('每 {{seconds}} 秒自唤醒', { seconds: status.idle_sleep_seconds })
}

export function Overview({
  name,
  onNavigate,
}: {
  name: string
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, section: Section) => void
}) {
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
      setResumeError(error instanceof Error ? error.message : t('继续运行失败'))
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
      setResumeError(error instanceof Error ? error.message : t('暂停失败'))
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
  const wakePolicy = runtimeWakePolicy(status)
  const sampledAt = formatTime(new Date(), undefined, { hour: '2-digit', minute: '2-digit' })
  const operations: Array<{
    label: string
    value: number
    note: string
    icon: typeof Activity
    section: Section
  }> = [
    {
      label: t('活跃任务'),
      value: counts.active_tasks,
      note: t('{{count}} 项总计', { count: counts.tasks }),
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
      label: t('短期上下文'),
      value: counts.short_term_messages,
      note: t('{{count}} 个树节点', { count: data.memory.tree_nodes }),
      icon: MessagesSquare,
      section: 'memory',
    },
    {
      label: t('长期记忆'),
      value: counts.long_term_memories,
      note: t('可语义检索'),
      icon: Database,
      section: 'memory',
    },
    {
      label: t('待触发触发器'),
      value: counts.alarms,
      note: t('后台守候中'),
      icon: AlarmClock,
      section: 'runtime',
    },
    {
      label: t('上下文容量'),
      value: data.memory.max_tokens,
      note: 'Token',
      icon: CircleGauge,
      section: 'memory',
    },
  ]
  const statePill = paused ? (
    <Tag shape="pill" tone={'accent'} dot>
      {t('已暂停')}
    </Tag>
  ) : errorState ? (
    <Tag shape="pill" tone={'danger'} dot>
      {t('异常退避')}
    </Tag>
  ) : resting ? (
    <Tag shape="pill" tone={'warning'} dot>
      {tr('web.hub.idle')}
    </Tag>
  ) : running ? (
    <Tag shape="pill" tone={'success'} dot>
      {t('运行中')}
    </Tag>
  ) : (
    <Tag shape="pill" tone={'neutral'} dot>
      {t('等待信号')}
    </Tag>
  )
  return (
    <div className="page-stack hub-overview">
      <section className="hub-hero">
        <div className="hub-hero-identity">
          <img className="hub-hero-logo" src="/favicon.png" alt="" />
          <div className="hub-hero-names">
            <div className="hub-hero-name-row">
              <h2 title={name || t('搭档')}>{name || t('搭档')}</h2>
              {statePill}
            </div>
            <p className="hub-hero-model" title={status.model || undefined}>
              {[status.provider, status.model].filter(Boolean).join(' / ') || '—'}
            </p>
          </div>
        </div>
        <dl className="hub-hero-telemetry">
          <div>
            <dt>{t('生命循环')}</dt>
            <dd>{t('第 {{count}} 次', { count: status.cycle_count || 0 })}</dd>
          </div>
          <div>
            <dt>{t('唤醒方式')}</dt>
            <dd title={wakePolicy}>{wakePolicy}</dd>
          </div>
          <div>
            <dt>{t('本次采样')}</dt>
            <dd>{sampledAt}</dd>
          </div>
        </dl>
        <div className="hub-hero-actions">
          {running && !paused && (
            <Button
              size="sm"
              disabled={pausing}
              onClick={() => void pause()}
              title={t('暂停主线：立即中断当前模型调用；新消息保留，恢复后一起处理')}
            >
              {t(pausing ? '正在暂停…' : '暂停')}
            </Button>
          )}
          {(paused || (resting && !firstPassiveStart)) && (
            <Button
              variant="primary"
              size="sm"
              disabled={resuming}
              onClick={() => void resume()}
              title={paused ? t('结束暂停，继续处理保留的消息') : t('不添加消息，直接唤醒主循环')}
            >
              <Play size={14} />
              {t(resuming ? '正在继续…' : paused ? '恢复运行' : '继续运行')}
            </Button>
          )}
          <Button size="sm" onClick={() => void reloadAll()} title={t('刷新总览')}>
            {t('刷新')}
          </Button>
        </div>
      </section>
      {paused && (
        <NoticeBanner tone="warning" role="status">
          <Pause size={17} />
          <span>
            {t(
              '搭档已暂停：当前模型调用已中断，新消息会保留在收件队列，恢复运行后一起处理。暂停状态在重启后保持。',
            )}
          </span>
        </NoticeBanner>
      )}
      {errorState && (
        <NoticeBanner
          tone={noticeTone(errorState.category === 'transient' ? 'amber' : 'error')}
          role="alert"
          className="runtime-error-notice"
        >
          <TriangleAlert size={17} aria-hidden="true" />
          <div className="runtime-error-body">
            <div className="runtime-error-head">
              <strong>{runtimeErrorCategoryLabel(String(errorState.category))}</strong>
              {errorState.status_code ? (
                <span className="runtime-error-pill">HTTP {errorState.status_code}</span>
              ) : null}
              <span className="runtime-error-pill">
                {t('连续 {{count}} 次', { count: errorState.consecutive_count || 1 })}
              </span>
              <span className="runtime-error-action-note">
                {runtimeErrorActionLabel(String(errorState.recovery_action))}
              </span>
            </div>
            {errorState.message && <p className="runtime-error-detail">{errorState.message}</p>}
            <small className="runtime-error-meta">
              {errorState.provider || status.provider}/{errorState.model || status.model}
              {errorState.next_retry_at
                ? ` · ${t('下次预计重试 {{time}}', { time: formatDateTime(errorState.next_retry_at) })}`
                : ''}
            </small>
          </div>
          <div className="runtime-error-actions">
            {isConfigLikeError && (
              <a
                className="ghost mini"
                href={sectionHref('models')}
                onClick={(event) => onNavigate(event, 'models')}
              >
                {t('检查模型设置')}
              </a>
            )}
            {running && !paused && (
              <button
                type="button"
                className="ghost mini"
                disabled={resuming}
                onClick={() => void resume()}
              >
                {t(resuming ? '正在重试…' : '立即重试')}
              </button>
            )}
          </div>
        </NoticeBanner>
      )}
      {firstPassiveStart && (
        <section className="overview-first-cycle" role="note">
          <div className="overview-first-cycle-mark">
            <Orbit size={22} />
            <i />
          </div>
          <div>
            <span>{t('Passive 模式 · 第一次运行')}</span>
            <h2>{t('请由你开启她对世界的第一次观察')}</h2>
            <p>
              {t(
                '被动模式不会自行开始生命循环。点击“开始第一次运行”会在不添加对话消息的情况下主动继续；这次醒来所感知的环境，将参与形成她最初的世界记忆。',
              )}
            </p>
          </div>
          {resting ? (
            <button
              type="button"
              className="primary"
              disabled={resuming}
              onClick={() => void resume()}
            >
              <Play size={15} />
              {t(resuming ? '正在开始…' : '开始第一次运行')}
            </button>
          ) : (
            <small>{t('正在准备第一次运行，请稍候刷新。')}</small>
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
          <span>{t('有配置等待重启后生效。')}</span>
        </NoticeBanner>
      )}
      <div className="hub-overview-grid">
        <AdminUsageOverview
          stats={usage.data}
          loading={usage.loading}
          error={usage.error}
          analyticsHref={sectionHref('usage')}
          pricingHref={modelPricingHref()}
          onOpenAnalytics={(event) => onNavigate(event, 'usage')}
        />
        <Panel title="运行快照" note="当前任务、记忆与后台守候" className="hub-snapshot">
          <div className="hub-snapshot-grid">
            {operations.map((item) => (
              <MetricCard
                key={item.label}
                className="hub-snapshot-item"
                href={sectionHref(item.section)}
                onClick={(event) => onNavigate(event, item.section)}
                icon={<item.icon size={16} />}
                label={item.label}
                value={Number(item.value).toLocaleString()}
                note={item.note}
              />
            ))}
          </div>
          <footer className="hub-snapshot-foot">
            <span>
              {t('回溯状态')}：
              {data.memory.backfill?.running
                ? `${data.memory.backfill.done}/${data.memory.backfill.total}`
                : t('空闲')}
            </span>
            <span>
              {t('本轮启动')}：<time>{formatDateTime(status.started_at)}</time>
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
      { label: t('全部（主线 + 精灵）'), value: 'all' },
      { label: t('主线 · {{name}}', { name: hostName || t('主线') }), value: 'main' },
    ]
    if (sprites.length > 0) {
      entries.push({
        label: t('精灵'),
        options: sprites.map((item) => ({
          value: item.manifest.id,
          label:
            item.manifest.status === 'archived'
              ? t('{{name}}（已归档）', { name: item.manifest.name })
              : item.manifest.name,
        })),
      })
    }
    return entries
  }, [hostName, sprites])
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
      <div className="subject-picker">
        <span>{t('统计对象')}</span>
        <Select
          aria-label={t('统计对象')}
          value={subject}
          onChange={switchSubject}
          options={subjectOptions}
        />
      </div>
    ),
    [subject, subjectOptions, switchSubject],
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
