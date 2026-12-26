/**
 * Unified trigger panel shared by the main line's runtime center and the sprite
 * runtime tab. It reads `/api/admin/alarms?all` once and filters locally, keeps
 * per-record actions inline, and builds every creation payload through the pure
 * helpers in `triggers.ts`.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  AlarmClock,
  ChevronDown,
  ClipboardCopy,
  FlaskConical,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
  Trash2,
  X,
} from 'lucide-react'

import type {
  CreateAlarmResponse,
  FileTriggerEvent,
  TriggerKind,
  TriggerRecord,
  TriggerStatusFilter,
} from '../api/types'
import { t } from '../i18n/admin'
import { Button, Input, Textarea, Select } from '@coworker/ui/primitives'
import { useConfirm } from '@coworker/ui/patterns'
import { Empty, Field, Loading, Panel, api, useLoad } from './primitives'
import { withSpriteQuery } from './SubjectBar'
import {
  TRIGGER_COMMAND_MODE_LABEL,
  TRIGGER_FILE_EVENT_LABEL,
  TRIGGER_HTTP_MODE_LABEL,
  TRIGGER_KIND_LABEL,
  TRIGGER_KINDS,
  TRIGGER_LIFECYCLE_EVENT_LABEL,
  TRIGGER_MATCH_MODE_LABEL,
  TRIGGER_OUTSIDE_POLICY_LABEL,
  TRIGGER_PROBE_LANGUAGE_LABEL,
  TRIGGER_STATUS_FILTER_LABEL,
  TRIGGER_STATUS_FILTERS,
  TRIGGER_STATUS_LABEL,
  TRIGGER_WEEKDAY_LABEL,
  buildTriggerCreatePayload,
  createTriggerDraft,
  filterTriggers,
  sortTriggers,
  toLocalDateTimeInput,
  triggerActionState,
  triggerConditionParts,
  triggerKindOf,
  triggerPolicyParts,
  triggerRuntimeFacts,
  triggerRuntimeParts,
  triggerStatusOf,
  triggerStatusPatch,
  withTriggerKind,
  type TriggerDraft,
  type TriggerPhrase,
} from './triggers'

type Feedback = { kind: 'success' | 'error'; text: string }
type Reveal = { token: string; url: string; label: string }
type AlarmsResponse = { alarms?: TriggerRecord[]; archived?: boolean }

const KIND_OPTIONS = [
  { value: 'all', label: '全部类型' },
  ...TRIGGER_KINDS.map((kind) => ({ value: kind, label: TRIGGER_KIND_LABEL[kind] })),
]

const STATUS_OPTIONS = TRIGGER_STATUS_FILTERS.map((status) => ({
  value: status,
  label: TRIGGER_STATUS_FILTER_LABEL[status],
}))

const LIFECYCLE_EVENT_OPTIONS = (
  Object.entries(TRIGGER_LIFECYCLE_EVENT_LABEL) as Array<[TriggerDraft['lifecycle_event'], string]>
).map(([value, label]) => ({ value, label }))

const MATCH_MODE_OPTIONS = (
  Object.entries(TRIGGER_MATCH_MODE_LABEL) as Array<[TriggerDraft['match_mode'], string]>
).map(([value, label]) => ({ value, label }))

const HTTP_MODE_OPTIONS = (
  Object.entries(TRIGGER_HTTP_MODE_LABEL) as Array<[TriggerDraft['http_mode'], string]>
).map(([value, label]) => ({ value, label }))

const COMMAND_MODE_OPTIONS = (
  Object.entries(TRIGGER_COMMAND_MODE_LABEL) as Array<[TriggerDraft['probe_mode'], string]>
).map(([value, label]) => ({ value, label }))

const OUTSIDE_POLICY_OPTIONS = (
  Object.entries(TRIGGER_OUTSIDE_POLICY_LABEL) as Array<
    [TriggerDraft['window_outside_policy'], string]
  >
).map(([value, label]) => ({ value, label }))

function phrase(parts: readonly TriggerPhrase[]): string {
  return parts.map((part) => t(part.text, part.values)).join(' · ')
}

async function copyToClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = value
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      const copied = document.execCommand('copy')
      document.body.removeChild(textarea)
      return copied
    } catch {
      return false
    }
  }
}

export function TriggerPanel({
  spriteId = '',
  archived = false,
  onCount,
}: {
  spriteId?: string
  archived?: boolean
  onCount?: (count: number) => void
}) {
  const { data, error, loading, reload } = useLoad(
    () => api<AlarmsResponse>(withSpriteQuery('/api/admin/alarms?status=all', spriteId)),
    [spriteId],
  )
  const [statusFilter, setStatusFilter] = useState<TriggerStatusFilter>('active')
  const [kindFilter, setKindFilter] = useState<TriggerKind | 'all'>('all')
  const [createOpen, setCreateOpen] = useState(false)
  const [draft, setDraft] = useState<TriggerDraft>(() => createTriggerDraft('time'))
  const [creating, setCreating] = useState(false)
  const [formError, setFormError] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [reveal, setReveal] = useState<Reveal | null>(null)
  const [busyId, setBusyId] = useState('')
  const [copied, setCopied] = useState<'url' | 'token' | ''>('')
  const request = useConfirm()

  const records = useMemo(() => sortTriggers(data?.alarms ?? []), [data?.alarms])
  const visible = useMemo(
    () => filterTriggers(records, statusFilter, kindFilter),
    [records, statusFilter, kindFilter],
  )
  const readOnly = Boolean(archived || data?.archived)
  const total = data ? records.length : undefined

  useEffect(() => {
    if (typeof total === 'number') onCount?.(total)
  }, [total, onCount])

  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(null), 5000)
    return () => window.clearTimeout(timer)
  }, [feedback])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(''), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  if (loading || !data) return <Loading error={error} />

  const updateDraft = (patch: Partial<TriggerDraft>) => {
    setDraft((current) => ({ ...current, ...patch }))
  }

  const alarmPath = (id?: string) => {
    const base = id ? `/api/admin/alarms/${encodeURIComponent(id)}` : '/api/admin/alarms'
    return withSpriteQuery(base, spriteId)
  }

  const toggleCreate = () => {
    setCreateOpen((open) => {
      if (!open) {
        setDraft(createTriggerDraft('time'))
        setFormError('')
      }
      return !open
    })
  }

  const closeCreate = () => {
    setCreateOpen(false)
    setFormError('')
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const result = buildTriggerCreatePayload(draft)
    if (!result.ok) {
      setFormError(t(result.error.text, result.error.values))
      return
    }
    const message = draft.message.trim()
    setCreating(true)
    setFormError('')
    try {
      const response = await api<CreateAlarmResponse>(alarmPath(), {
        method: 'POST',
        body: JSON.stringify(result.payload),
      })
      await reload()
      setCreateOpen(false)
      setDraft(createTriggerDraft(draft.kind))
      if (response.webhook_token && response.webhook_url) {
        setReveal({
          token: response.webhook_token,
          url: response.webhook_url,
          label: message,
        })
      } else {
        setFeedback({ kind: 'success', text: t('触发器已创建') })
      }
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : t('创建触发器失败'))
    } finally {
      setCreating(false)
    }
  }

  const patchStatus = async (record: TriggerRecord, status: 'paused' | 'active') => {
    setBusyId(record.id)
    setFeedback(null)
    try {
      await api(alarmPath(record.id), {
        method: 'PATCH',
        body: JSON.stringify(triggerStatusPatch(status)),
      })
      await reload()
      setFeedback({
        kind: 'success',
        text: status === 'paused' ? t('已暂停触发器') : t('已恢复触发器'),
      })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('操作失败：{{error}}', {
          error: caught instanceof Error ? caught.message : t('未知错误'),
        }),
      })
    } finally {
      setBusyId('')
    }
  }

  const testTrigger = async (record: TriggerRecord) => {
    setBusyId(record.id)
    setFeedback(null)
    try {
      await api(alarmPath(record.id) + '/test', { method: 'POST' })
      await reload()
      setFeedback({ kind: 'success', text: t('测试触发已投递') })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('操作失败：{{error}}', {
          error: caught instanceof Error ? caught.message : t('未知错误'),
        }),
      })
    } finally {
      setBusyId('')
    }
  }

  const deleteTrigger = (record: TriggerRecord) => {
    void (async () => {
      const ok = await request({
        title: t('删除触发器“{{message}}”？此操作不可撤销。', { message: record.message }),
        tone: 'danger',
        confirmLabel: t('删除触发器'),
      })
      if (!ok) return
      setBusyId(record.id)
      setFeedback(null)
      try {
        await api(alarmPath(record.id), { method: 'DELETE' })
        await reload()
        setFeedback({ kind: 'success', text: t('已删除触发器') })
      } catch (caught) {
        setFeedback({
          kind: 'error',
          text: t('操作失败：{{error}}', {
            error: caught instanceof Error ? caught.message : t('未知错误'),
          }),
        })
      } finally {
        setBusyId('')
      }
    })()
  }

  const copyReveal = async (kind: 'url' | 'token', value: string) => {
    if (await copyToClipboard(value)) setCopied(kind)
  }

  const summary = visible.length
    ? t('正在守候 {{count}} 个触发器', { count: visible.length })
    : t('当前没有待触发触发器')

  return (
    <Panel
      className="runtime-trigger-panel"
      title="触发器与守候"
      note={
        spriteId
          ? '条件命中后会唤醒该精灵，并把提醒投递到它的 inbox；时间按本地时区输入。'
          : '条件命中后提醒会进入 Coworker 的 inbox；时间按本地时区输入。'
      }
    >
      {readOnly && (
        <div className="notice">
          <span>{t('该精灵已归档：触发器为只读视图，唤醒后可继续创建、暂停或删除。')}</span>
        </div>
      )}

      {feedback && (
        <div
          className={`notice ${feedback.kind === 'error' ? 'error' : 'success'}`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          <span>{feedback.text}</span>
        </div>
      )}

      {reveal && (
        <section className="trigger-reveal" role="alert" aria-label={t('Webhook 已创建')}>
          <header>
            <span className="trigger-reveal-mark">
              <ShieldCheck size={17} />
            </span>
            <div>
              <b>{t('Webhook 已创建')}</b>
              <p>{reveal.label}</p>
            </div>
          </header>
          <div className="trigger-reveal-warning">
            <TriangleAlert size={15} />
            <span>
              {t(
                '请立即复制并妥善保存以下地址和 Token。关闭后无法再次查看明文 Token，列表只显示前缀。',
              )}
            </span>
          </div>
          <div className="trigger-reveal-value">
            <span>{t('Webhook 地址')}</span>
            <code>{reveal.url}</code>
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="ghost mini"
              onClick={() => void copyReveal('url', reveal.url)}
            >
              <ClipboardCopy size={13} />
              {copied === 'url' ? t('已复制') : t('复制文本')}
            </Button>
          </div>
          <div className="trigger-reveal-value">
            <span>{t('Webhook Token')}</span>
            <code>{reveal.token}</code>
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="ghost mini"
              onClick={() => void copyReveal('token', reveal.token)}
            >
              <ClipboardCopy size={13} />
              {copied === 'token' ? t('已复制') : t('复制文本')}
            </Button>
          </div>
          <footer>
            <Button
              variant="primary"
              type="button"
              className="primary"
              onClick={() => setReveal(null)}
            >
              {t('我已保存，关闭')}
            </Button>
          </footer>
        </section>
      )}

      <div className="trigger-toolbar">
        <div className="trigger-filters">
          <Field label="触发器状态">
            <Select
              value={statusFilter}
              onChange={(next) => setStatusFilter(next as TriggerStatusFilter)}
              options={STATUS_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <Field label="触发器类型">
            <Select
              value={kindFilter}
              onChange={(next) => setKindFilter(next as TriggerKind | 'all')}
              options={KIND_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
        </div>
        <div className="trigger-toolbar-actions">
          <Button
            variant="outline"
            type="button"
            className="ghost"
            onClick={() => void reload()}
            title={t('刷新触发器')}
            aria-label={t('刷新触发器')}
          >
            <RefreshCw size={14} />
            {t('刷新')}
          </Button>
          {!readOnly && (
            <Button
              variant="primary"
              type="button"
              className="primary"
              aria-expanded={createOpen}
              onClick={toggleCreate}
            >
              {createOpen ? <X size={15} /> : <Plus size={15} />}
              {createOpen ? t('收起') : t('新建触发器')}
            </Button>
          )}
        </div>
      </div>

      {!readOnly && createOpen && (
        <form className="trigger-create" onSubmit={(event) => void submit(event)}>
          <header>
            <div>
              <h3>{t('新建触发器')}</h3>
              <p>{t('选择触发来源，填写条件与可选策略。')}</p>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={closeCreate}
              aria-label={t('关闭创建表单')}
            >
              <X size={15} />
            </button>
          </header>

          <div className="trigger-form-grid">
            <Field label="触发器类型">
              <Select
                value={draft.kind}
                onChange={(next) =>
                  setDraft((current) => withTriggerKind(current, next as TriggerKind))
                }
                options={TRIGGER_KINDS.map((kind) => ({
                  value: kind,
                  label: t(TRIGGER_KIND_LABEL[kind]),
                }))}
              />
            </Field>
            <Field label="标签（逗号分隔）" hint="可选；用于在列表中归类同一组触发器。">
              <Input
                value={draft.tags}
                onChange={(event) => updateDraft({ tags: event.target.value })}
                placeholder="demo, follow-up"
              />
            </Field>
          </div>

          <Field label="触发器消息" hint="条件命中时，这句话会进入唤醒消息。">
            <Input
              value={draft.message}
              onChange={(event) => updateDraft({ message: event.target.value })}
              placeholder={t('到点或条件命中时要提醒什么？')}
            />
          </Field>

          <div className="trigger-kind-fields">{renderKindFields(draft, updateDraft)}</div>

          <details className="trigger-policy">
            <summary>
              <SlidersHorizontal size={14} />
              <span>{t('策略')}</span>
              <small>{t('可选：最大触发次数、过期、冷却、防抖与生效时段。')}</small>
              <ChevronDown size={14} />
            </summary>
            <label className="switch trigger-policy-toggle">
              <input
                type="checkbox"
                checked={draft.policy_enabled}
                onChange={(event) => updateDraft({ policy_enabled: event.target.checked })}
              />
              <i />
              <span>{t('启用策略覆盖')}</span>
            </label>
            {draft.policy_enabled && (
              <div className="trigger-policy-grid">
                <Field label="最大触发次数" hint="留空按来源默认；输入 unlimited 表示不限制。">
                  <Input
                    inputMode="numeric"
                    value={draft.max_fires}
                    onChange={(event) => updateDraft({ max_fires: event.target.value })}
                    placeholder={t('例如 1 或 unlimited')}
                  />
                </Field>
                <Field label="过期时间（可选）">
                  <input
                    type="datetime-local"
                    value={draft.expires_at}
                    onChange={(event) => updateDraft({ expires_at: event.target.value })}
                  />
                </Field>
                <Field label="过期行为">
                  <Select
                    value={draft.on_expire}
                    onChange={(next) =>
                      updateDraft({ on_expire: next as TriggerDraft['on_expire'] })
                    }
                    options={[
                      { value: 'silent', label: t('静默失效') },
                      { value: 'fire', label: t('过期时触发一次') },
                    ]}
                  />
                </Field>
                <Field label="冷却秒数（可选）">
                  <Input
                    inputMode="numeric"
                    value={draft.cooldown_seconds}
                    onChange={(event) => updateDraft({ cooldown_seconds: event.target.value })}
                    placeholder="0"
                  />
                </Field>
                <Field label="防抖毫秒（可选）">
                  <Input
                    inputMode="numeric"
                    value={draft.debounce_ms}
                    onChange={(event) => updateDraft({ debounce_ms: event.target.value })}
                    placeholder="0"
                  />
                </Field>
                <div className="trigger-form-wide">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={draft.window_enabled}
                      onChange={(event) => updateDraft({ window_enabled: event.target.checked })}
                    />
                    <i />
                    <span>{t('限制生效时段')}</span>
                  </label>
                </div>
                {draft.window_enabled && (
                  <>
                    <Field label="开始时间">
                      <input
                        type="time"
                        value={draft.window_start}
                        onChange={(event) => updateDraft({ window_start: event.target.value })}
                      />
                    </Field>
                    <Field label="结束时间">
                      <input
                        type="time"
                        value={draft.window_end}
                        onChange={(event) => updateDraft({ window_end: event.target.value })}
                      />
                    </Field>
                    <Field label="时段时区（可选）" hint="留空使用宿主时区。">
                      <Input
                        value={draft.window_timezone}
                        onChange={(event) => updateDraft({ window_timezone: event.target.value })}
                        placeholder="Asia/Shanghai"
                      />
                    </Field>
                    <Field label="窗口外策略">
                      <Select
                        value={draft.window_outside_policy}
                        onChange={(next) =>
                          updateDraft({
                            window_outside_policy: next as TriggerDraft['window_outside_policy'],
                          })
                        }
                        options={OUTSIDE_POLICY_OPTIONS.map((option) => ({
                          value: option.value,
                          label: t(option.label),
                        }))}
                      />
                    </Field>
                    <div className="trigger-form-wide">
                      <span className="trigger-check-label">{t('生效星期')}</span>
                      <div className="trigger-check-row">
                        {TRIGGER_WEEKDAY_LABEL.map((label, day) => (
                          <label key={label}>
                            <input
                              type="checkbox"
                              checked={draft.window_days.includes(day)}
                              onChange={(event) =>
                                updateDraft({
                                  window_days: event.target.checked
                                    ? [...new Set([...draft.window_days, day])].sort(
                                        (a, b) => a - b,
                                      )
                                    : draft.window_days.filter((value) => value !== day),
                                })
                              }
                            />
                            <span>{t(label)}</span>
                          </label>
                        ))}
                      </div>
                      <small className="trigger-field-hint">{t('不勾选表示每天。')}</small>
                    </div>
                  </>
                )}
              </div>
            )}
          </details>

          {formError && (
            <div className="notice error" role="alert">
              <span>{formError}</span>
            </div>
          )}

          <footer>
            <Button variant="outline" type="button" className="ghost" onClick={closeCreate}>
              {t('取消')}
            </Button>
            <Button variant="primary" type="submit" className="primary" disabled={creating}>
              <AlarmClock size={15} />
              {creating ? t('创建中…') : t('创建触发器')}
            </Button>
          </footer>
        </form>
      )}

      <div className="alarm-summary trigger-summary">
        <AlarmClock size={16} />
        <span>{summary}</span>
        <button
          type="button"
          className="icon-btn"
          onClick={() => void reload()}
          title={t('刷新触发器')}
          aria-label={t('刷新触发器')}
        >
          <RefreshCw size={14} />
        </button>
      </div>

      <div className="record-list trigger-list">
        {visible.length ? (
          visible.map((record) => {
            const kind = triggerKindOf(record)
            const status = triggerStatusOf(record)
            const facts = triggerRuntimeFacts(record)
            const actions = triggerActionState(record, readOnly)
            const policyParts = triggerPolicyParts(record)
            const busy = busyId === record.id
            return (
              <article
                className={`record trigger-record${facts.failing ? ' failing' : ''}`}
                key={record.id}
              >
                <div className="trigger-record-main">
                  <div className="trigger-record-line">
                    <div className="trigger-badges">
                      <span className={`hub-tag trigger-kind-tag kind-${kind}`}>
                        {t(TRIGGER_KIND_LABEL[kind])}
                      </span>
                      <span
                        className="hub-pill trigger-status-pill"
                        data-tone={
                          status === 'active'
                            ? 'success'
                            : status === 'error'
                              ? 'danger'
                              : 'neutral'
                        }
                      >
                        <i />
                        {t(TRIGGER_STATUS_LABEL[status])}
                        {status === 'error' && <TriangleAlert size={11} />}
                      </span>
                      {(record.tags ?? []).map((tag) => (
                        <i className="trigger-tag" key={tag}>
                          {tag}
                        </i>
                      ))}
                    </div>
                    <b className="trigger-title">{record.message}</b>
                  </div>
                  <p className="trigger-condition">{phrase(triggerConditionParts(record))}</p>
                  <div className="trigger-facts">
                    {triggerRuntimeParts(record).map((part) => (
                      <span key={part.text + JSON.stringify(part.values ?? {})}>
                        {t(part.text, part.values)}
                      </span>
                    ))}
                  </div>
                  {policyParts.length > 0 && (
                    <div className="trigger-policy-line">
                      <ShieldCheck size={12} />
                      <span>{phrase(policyParts)}</span>
                    </div>
                  )}
                  {facts.lastError && (
                    <div
                      className={`trigger-probe-error${facts.failing ? ' failing' : ''}`}
                      role={facts.failing ? 'alert' : undefined}
                    >
                      <TriangleAlert size={13} />
                      <span>{t('最近错误：{{error}}', { error: facts.lastError })}</span>
                      {facts.consecutiveErrors > 0 && (
                        <em>{t('连续 {{count}} 次', { count: facts.consecutiveErrors })}</em>
                      )}
                    </div>
                  )}
                  <small className="trigger-id">{record.id}</small>
                </div>
                <div className="trigger-actions">
                  {actions.pause && (
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className="ghost mini"
                      disabled={actions.disabled || busy}
                      title={t('暂停触发器“{{message}}”', { message: record.message })}
                      onClick={() => void patchStatus(record, 'paused')}
                    >
                      <Pause size={13} />
                      {t('暂停')}
                    </Button>
                  )}
                  {actions.resume && (
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className="ghost mini"
                      disabled={actions.disabled || busy}
                      title={t('恢复触发器“{{message}}”', { message: record.message })}
                      onClick={() => void patchStatus(record, 'active')}
                    >
                      <Play size={13} />
                      {t('恢复')}
                    </Button>
                  )}
                  {actions.test && (
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className="ghost mini"
                      disabled={actions.disabled || busy}
                      title={t('测试触发器“{{message}}”', { message: record.message })}
                      onClick={() => void testTrigger(record)}
                    >
                      <FlaskConical size={13} />
                      {t('测试')}
                    </Button>
                  )}
                  {actions.delete && (
                    <button
                      type="button"
                      className="danger-icon"
                      disabled={actions.disabled || busy}
                      title={t('删除触发器“{{message}}”', { message: record.message })}
                      aria-label={t('删除触发器“{{message}}”', { message: record.message })}
                      onClick={() => void deleteTrigger(record)}
                    >
                      <Trash2 size={15} />
                    </button>
                  )}
                </div>
              </article>
            )
          })
        ) : (
          <Empty
            text={
              records.length
                ? '当前筛选条件下没有触发器。'
                : '尚未创建触发器。设定一个按时提醒，或监听消息、文件、Webhook 与条件探针。'
            }
          />
        )}
      </div>
    </Panel>
  )
}

function renderKindFields(
  draft: TriggerDraft,
  updateDraft: (patch: Partial<TriggerDraft>) => void,
) {
  switch (draft.kind) {
    case 'time':
      return (
        <>
          <Field label="触发时间">
            <input
              type="datetime-local"
              value={draft.at}
              min={toLocalDateTimeInput(new Date())}
              onChange={(event) => updateDraft({ at: event.target.value })}
            />
          </Field>
          <Field label="重复间隔（秒，可选）" hint="留空表示只触发一次；例如 86400 表示每天。">
            <Input
              inputMode="numeric"
              value={draft.repeat_seconds}
              onChange={(event) => updateDraft({ repeat_seconds: event.target.value })}
              placeholder="86400"
            />
          </Field>
        </>
      )
    case 'cron':
      return (
        <>
          <Field label="Cron 表达式" hint="标准 5 段表达式，例如 0 9 * * 1-5。">
            <Input
              value={draft.cron_expression}
              onChange={(event) => updateDraft({ cron_expression: event.target.value })}
              placeholder="0 9 * * *"
            />
          </Field>
          <Field label="IANA 时区（可选）" hint="留空使用宿主时区，例如 Asia/Shanghai。">
            <Input
              value={draft.cron_timezone}
              onChange={(event) => updateDraft({ cron_timezone: event.target.value })}
              placeholder="Asia/Shanghai"
            />
          </Field>
        </>
      )
    case 'message':
      return (
        <>
          <Field label="参与者 ID（可选）">
            <Input
              value={draft.participant_id}
              onChange={(event) => updateDraft({ participant_id: event.target.value })}
              placeholder="wecom:..."
            />
          </Field>
          <Field label="会话 ID（可选）">
            <Input
              value={draft.conversation_id}
              onChange={(event) => updateDraft({ conversation_id: event.target.value })}
            />
          </Field>
          <Field label="来源（可选）" hint="例如 wecom、telegram、sprite。">
            <Input
              value={draft.source}
              onChange={(event) => updateDraft({ source: event.target.value })}
              placeholder="telegram"
            />
          </Field>
          <Field label="匹配内容（可选）">
            <Input
              value={draft.pattern}
              onChange={(event) => updateDraft({ pattern: event.target.value })}
              placeholder={t('关键词或正则表达式')}
            />
          </Field>
          <Field label="匹配方式">
            <Select
              value={draft.match_mode}
              onChange={(next) => updateDraft({ match_mode: next as TriggerDraft['match_mode'] })}
              options={MATCH_MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <label className="switch">
            <input
              type="checkbox"
              checked={draft.case_insensitive}
              onChange={(event) => updateDraft({ case_insensitive: event.target.checked })}
            />
            <i />
            <span>{t('忽略大小写')}</span>
          </label>
        </>
      )
    case 'no_reply':
      return (
        <>
          <Field label="参与者 ID">
            <Input
              value={draft.participant_id}
              onChange={(event) => updateDraft({ participant_id: event.target.value })}
              placeholder="telegram:..."
            />
          </Field>
          <Field label="会话 ID（可选）">
            <Input
              value={draft.conversation_id}
              onChange={(event) => updateDraft({ conversation_id: event.target.value })}
            />
          </Field>
          <Field label="截止时间" hint="到点仍未收到对方回复时触发；期间收到回复会自动撤防。">
            <input
              type="datetime-local"
              value={draft.deadline_at}
              min={toLocalDateTimeInput(new Date())}
              onChange={(event) => updateDraft({ deadline_at: event.target.value })}
            />
          </Field>
        </>
      )
    case 'idle':
      return (
        <>
          <Field label="静默秒数" hint="连续无新消息超过该时长时触发。">
            <Input
              inputMode="numeric"
              value={draft.idle_seconds}
              onChange={(event) => updateDraft({ idle_seconds: event.target.value })}
            />
          </Field>
          <Field label="静默范围">
            <Select
              value={draft.idle_scope}
              onChange={(next) => updateDraft({ idle_scope: next as TriggerDraft['idle_scope'] })}
              options={[
                { value: 'global', label: t('全局') },
                { value: 'participant', label: t('指定参与者') },
              ]}
            />
          </Field>
          {draft.idle_scope === 'participant' && (
            <Field label="参与者 ID">
              <Input
                value={draft.participant_id}
                onChange={(event) => updateDraft({ participant_id: event.target.value })}
              />
            </Field>
          )}
        </>
      )
    case 'lifecycle':
      return (
        <>
          <Field label="生命周期事件">
            <Select
              value={draft.lifecycle_event}
              onChange={(next) =>
                updateDraft({ lifecycle_event: next as TriggerDraft['lifecycle_event'] })
              }
              options={LIFECYCLE_EVENT_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <Field label="目标 ID（可选）" hint="例如 task_id、bubble_id 或 code job id。">
            <Input
              value={draft.target_id}
              onChange={(event) => updateDraft({ target_id: event.target.value })}
            />
          </Field>
          <Field label="目标状态（逗号分隔，可选）" hint="例如 completed, cancelled。">
            <Input
              value={draft.target_statuses}
              onChange={(event) => updateDraft({ target_statuses: event.target.value })}
              placeholder="completed, cancelled"
            />
          </Field>
        </>
      )
    case 'file':
      return (
        <>
          <div className="trigger-form-wide">
            <Field
              label="监控路径（每行一个，或用逗号分隔）"
              hint="路径必须位于当前工作区内；运行时会拒绝监听自身状态与日志文件。"
            >
              <Textarea
                value={draft.file_paths}
                onChange={(event) => updateDraft({ file_paths: event.target.value })}
                placeholder={'reports/\ndata/import.json'}
              />
            </Field>
          </div>
          <div className="trigger-form-wide">
            <span className="trigger-check-label">{t('文件变更类型')}</span>
            <div className="trigger-check-row">
              {(Object.keys(TRIGGER_FILE_EVENT_LABEL) as FileTriggerEvent[]).map((event) => (
                <label key={event}>
                  <input
                    type="checkbox"
                    checked={draft.file_events.includes(event)}
                    onChange={(input) =>
                      updateDraft({
                        file_events: input.target.checked
                          ? [...new Set([...draft.file_events, event])]
                          : draft.file_events.filter((value) => value !== event),
                      })
                    }
                  />
                  <span>{t(TRIGGER_FILE_EVENT_LABEL[event])}</span>
                </label>
              ))}
            </div>
          </div>
          <Field label="内容匹配（可选）">
            <Input
              value={draft.content_pattern}
              onChange={(event) => updateDraft({ content_pattern: event.target.value })}
              placeholder={t('关键词或正则表达式')}
            />
          </Field>
          <Field label="匹配方式">
            <Select
              value={draft.match_mode}
              onChange={(next) => updateDraft({ match_mode: next as TriggerDraft['match_mode'] })}
              options={MATCH_MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
        </>
      )
    case 'webhook':
      return (
        <>
          <Field label="Webhook 标签（可选）" hint="例如 github-ci；用于在列表中识别调用方。">
            <Input
              value={draft.webhook_label}
              onChange={(event) => updateDraft({ webhook_label: event.target.value })}
              placeholder="github-ci"
            />
          </Field>
          <Field label="Payload 匹配（可选）" hint="仅当请求体包含该文本时触发。">
            <Input
              value={draft.payload_pattern}
              onChange={(event) => updateDraft({ payload_pattern: event.target.value })}
            />
          </Field>
          <div className="trigger-form-wide">
            <div className="notice amber">
              <ShieldCheck size={15} />
              <span>
                {t('创建后会一次性显示调用地址和 Token。明文 Token 不会保存，也无法再次查看。')}
              </span>
            </div>
          </div>
        </>
      )
    case 'http_poll':
      return (
        <>
          <Field label="请求 URL">
            <Input
              type="url"
              value={draft.http_url}
              onChange={(event) => updateDraft({ http_url: event.target.value })}
              placeholder="https://example.invalid/health"
            />
          </Field>
          <Field label="请求方法">
            <Select
              value={draft.http_method}
              onChange={(next) => updateDraft({ http_method: next as TriggerDraft['http_method'] })}
              options={[
                { value: 'GET', label: 'GET' },
                { value: 'HEAD', label: 'HEAD' },
                { value: 'POST', label: 'POST' },
              ]}
            />
          </Field>
          <div className="trigger-form-wide">
            <Field
              label="请求头（每行一个 Name: Value）"
              hint="支持 ${ENV_VAR} 环境变量占位符；敏感头在列表和日志中自动脱敏。"
            >
              <Textarea
                value={draft.http_headers}
                onChange={(event) => updateDraft({ http_headers: event.target.value })}
                placeholder={'Authorization: Bearer ${DEMO_TOKEN}\nAccept: application/json'}
              />
            </Field>
          </div>
          {draft.http_method === 'POST' && (
            <div className="trigger-form-wide">
              <Field label="请求体（仅 POST）">
                <Textarea
                  value={draft.http_body}
                  onChange={(event) => updateDraft({ http_body: event.target.value })}
                  placeholder={'{"query":"demo"}'}
                />
              </Field>
            </div>
          )}
          <Field label="轮询间隔（秒）" hint="最小 30 秒；默认 300 秒。">
            <Input
              inputMode="numeric"
              value={draft.http_interval_seconds}
              onChange={(event) => updateDraft({ http_interval_seconds: event.target.value })}
            />
          </Field>
          <Field label="判定模式">
            <Select
              value={draft.http_mode}
              onChange={(next) => updateDraft({ http_mode: next as TriggerDraft['http_mode'] })}
              options={HTTP_MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <Field label="期望值（match 模式必填）" hint="例如 200，或 JSON 字段中应出现的文本。">
            <Input
              value={draft.http_expect}
              onChange={(event) => updateDraft({ http_expect: event.target.value })}
            />
          </Field>
          <Field label="JSON 路径（可选）" hint="例如 data.status；留空则比较整个响应。">
            <Input
              value={draft.http_extract_json_path}
              onChange={(event) => updateDraft({ http_extract_json_path: event.target.value })}
              placeholder="data.status"
            />
          </Field>
          <label className="switch">
            <input
              type="checkbox"
              checked={draft.http_extract_status}
              onChange={(event) => updateDraft({ http_extract_status: event.target.checked })}
            />
            <i />
            <span>{t('提取 HTTP 状态码')}</span>
          </label>
          <label className="switch">
            <input
              type="checkbox"
              checked={draft.http_edge_triggered}
              onChange={(event) => updateDraft({ http_edge_triggered: event.target.checked })}
            />
            <i />
            <span>{t('仅边缘触发')}</span>
          </label>
        </>
      )
    case 'command_probe':
      return (
        <>
          <Field label="探针语言">
            <Select
              value={draft.probe_language}
              onChange={(next) =>
                updateDraft({ probe_language: next as TriggerDraft['probe_language'] })
              }
              options={(
                Object.keys(TRIGGER_PROBE_LANGUAGE_LABEL) as TriggerDraft['probe_language'][]
              ).map((language) => ({
                value: language,
                label: TRIGGER_PROBE_LANGUAGE_LABEL[language],
              }))}
            />
          </Field>
          <Field label="轮询间隔（秒）" hint="最小 30 秒。">
            <Input
              inputMode="numeric"
              value={draft.probe_interval_seconds}
              onChange={(event) => updateDraft({ probe_interval_seconds: event.target.value })}
            />
          </Field>
          <div className="trigger-form-wide">
            <Field label="命令" hint="在受控子进程中执行；标准输出与退出码会按判定模式比较。">
              <Textarea
                value={draft.probe_command}
                onChange={(event) => updateDraft({ probe_command: event.target.value })}
                placeholder={'node -e "console.log(process.version)"'}
              />
            </Field>
          </div>
          <Field label="判定模式">
            <Select
              value={draft.probe_mode}
              onChange={(next) => updateDraft({ probe_mode: next as TriggerDraft['probe_mode'] })}
              options={COMMAND_MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          {draft.probe_mode === 'exit_code' && (
            <Field label="期望退出码">
              <Input
                inputMode="numeric"
                value={draft.probe_expect_exit_code}
                onChange={(event) => updateDraft({ probe_expect_exit_code: event.target.value })}
              />
            </Field>
          )}
          {draft.probe_mode === 'stdout_match' && (
            <Field label="期望输出（stdout_match 必填）">
              <Input
                value={draft.probe_expect_pattern}
                onChange={(event) => updateDraft({ probe_expect_pattern: event.target.value })}
              />
            </Field>
          )}
          <label className="switch">
            <input
              type="checkbox"
              checked={draft.probe_edge_triggered}
              onChange={(event) => updateDraft({ probe_edge_triggered: event.target.checked })}
            />
            <i />
            <span>{t('仅边缘触发')}</span>
          </label>
        </>
      )
  }
}
