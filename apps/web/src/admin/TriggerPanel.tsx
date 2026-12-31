import { ac } from './adminStyles'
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
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { useChannelMetaMap } from '../runtime/channelMeta'
import { Tag, DisclosureRow, Button, Input, Textarea, Select } from '@coworker/ui/primitives'
import { NoticeBanner, CopyButton, useConfirm } from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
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
  { value: 'all', label: 'triggers.all_kinds' },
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

function phrase(
  parts: readonly TriggerPhrase[],
  t: TranslateFn,
  resolveChannel?: (id: string) => string | undefined,
): string {
  return parts
    .map((part) => {
      if (part.text === 'triggers.source_source' && typeof part.values?.source === 'string') {
        const label = resolveChannel?.(part.values.source)
        return t(part.text, { source: label ?? part.values.source })
      }
      return t(part.text, part.values)
    })
    .join(' · ')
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
  const { t } = useAdminI18n()
  const channelMetaMap = useChannelMetaMap()
  const resolveChannel = (id: string) => channelMetaMap.get(id)?.label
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
        setFeedback({ kind: 'success', text: t('triggers.trigger_created') })
      }
    } catch (caught) {
      setFormError(
        caught instanceof Error ? caught.message : t('triggers.could_not_create_the_trigger'),
      )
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
        text: status === 'paused' ? t('triggers.trigger_paused') : t('triggers.trigger_resumed'),
      })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('triggers.operation_failed_error', {
          error: caught instanceof Error ? caught.message : t('triggers.unknown_error'),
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
      setFeedback({ kind: 'success', text: t('triggers.test_trigger_delivered') })
    } catch (caught) {
      setFeedback({
        kind: 'error',
        text: t('triggers.operation_failed_error', {
          error: caught instanceof Error ? caught.message : t('triggers.unknown_error'),
        }),
      })
    } finally {
      setBusyId('')
    }
  }

  const deleteTrigger = (record: TriggerRecord) => {
    void (async () => {
      const ok = await request({
        title: t('triggers.delete_trigger_message_this_cannot_be_undone', {
          message: record.message,
        }),
        tone: 'danger',
        confirmLabel: t('triggers.delete_trigger'),
      })
      if (!ok) return
      setBusyId(record.id)
      setFeedback(null)
      try {
        await api(alarmPath(record.id), { method: 'DELETE' })
        await reload()
        setFeedback({ kind: 'success', text: t('triggers.trigger_deleted') })
      } catch (caught) {
        setFeedback({
          kind: 'error',
          text: t('triggers.operation_failed_error', {
            error: caught instanceof Error ? caught.message : t('triggers.unknown_error'),
          }),
        })
      } finally {
        setBusyId('')
      }
    })()
  }

  const summary = visible.length
    ? t('triggers.watching_count_triggers', { count: visible.length })
    : t('triggers.no_triggers_are_waiting_right_now')

  return (
    <Panel
      className={ac('runtime-trigger-panel')}
      title="triggers.triggers_and_watch"
      note={
        spriteId
          ? 'triggers.a_match_wakes_this_sprite_and_delivers_the'
          : 'triggers.a_match_sends_the_reminder_to_coworkers_inbox'
      }
    >
      {readOnly && (
        <NoticeBanner tone="info" role="status">
          <span>{t('triggers.this_sprite_is_archived_triggers_are_read_only')}</span>
        </NoticeBanner>
      )}

      {feedback && (
        <NoticeBanner
          tone={noticeTone(feedback.kind === 'error' ? 'error' : 'success')}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          <span>{feedback.text}</span>
        </NoticeBanner>
      )}

      {reveal && (
        <section
          className={ac('trigger-reveal')}
          role="alert"
          aria-label={t('triggers.webhook_created')}
        >
          <header>
            <span className={ac('trigger-reveal-mark')}>
              <ShieldCheck size={17} />
            </span>
            <div>
              <b>{t('triggers.webhook_created')}</b>
              <p>{reveal.label}</p>
            </div>
          </header>
          <div className={ac('trigger-reveal-warning')}>
            <TriangleAlert size={15} />
            <span>{t('triggers.copy_and_store_this_url_and_token_now_the')}</span>
          </div>
          <div className={ac('trigger-reveal-value')}>
            <span>{t('triggers.webhook_url')}</span>
            <code>{reveal.url}</code>
            <CopyButton
              variant="outline"
              size="sm"
              className={ac('ghost mini')}
              value={reveal.url}
              label={t('triggers.copy')}
              copiedLabel={t('common.copied')}
            />
          </div>
          <div className={ac('trigger-reveal-value')}>
            <span>{t('triggers.webhook_token')}</span>
            <code>{reveal.token}</code>
            <CopyButton
              variant="outline"
              size="sm"
              className={ac('ghost mini')}
              value={reveal.token}
              label={t('triggers.copy')}
              copiedLabel={t('common.copied')}
            />
          </div>
          <footer>
            <Button
              variant="primary"
              type="button"
              className={ac('primary')}
              onClick={() => setReveal(null)}
            >
              {t('triggers.i_have_saved_it_close')}
            </Button>
          </footer>
        </section>
      )}

      <div className={ac('trigger-toolbar')}>
        <div className={ac('trigger-filters')}>
          <Field label="triggers.trigger_status">
            <Select
              value={statusFilter}
              onChange={(next) => setStatusFilter(next as TriggerStatusFilter)}
              options={STATUS_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <Field label="triggers.trigger_kind">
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
        <div className={ac('trigger-toolbar-actions')}>
          <Button
            variant="outline"
            type="button"
            className={ac('ghost')}
            onClick={() => void reload()}
            title={t('triggers.refresh_triggers')}
            aria-label={t('triggers.refresh_triggers')}
          >
            <RefreshCw size={14} />
            {t('common.refresh')}
          </Button>
          {!readOnly && (
            <Button
              variant="primary"
              type="button"
              className={ac('primary')}
              aria-expanded={createOpen}
              onClick={toggleCreate}
            >
              {createOpen ? <X size={15} /> : <Plus size={15} />}
              {createOpen ? t('common.collapse') : t('triggers.new_trigger')}
            </Button>
          )}
        </div>
      </div>

      {!readOnly && createOpen && (
        <form className={ac('trigger-create')} onSubmit={(event) => void submit(event)}>
          <header>
            <div>
              <h3>{t('triggers.new_trigger')}</h3>
              <p>{t('triggers.choose_a_source_then_fill_in_the_condition_and')}</p>
            </div>
            <button
              type="button"
              className={ac('icon-btn')}
              onClick={closeCreate}
              aria-label={t('triggers.close_the_creation_form')}
            >
              <X size={15} />
            </button>
          </header>

          <div className={ac('trigger-form-grid')}>
            <Field label="triggers.trigger_kind">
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
            <Field
              label="triggers.tags_comma_separated"
              hint="triggers.optional_groups_related_triggers_in_the_list"
            >
              <Input
                value={draft.tags}
                onChange={(event) => updateDraft({ tags: event.target.value })}
                placeholder="demo, follow-up"
              />
            </Field>
          </div>

          <Field
            label="triggers.trigger_message"
            hint="triggers.this_sentence_becomes_part_of_the_wake_up"
          >
            <Input
              value={draft.message}
              onChange={(event) => updateDraft({ message: event.target.value })}
              placeholder={t('triggers.what_should_be_remembered_when_this_fires')}
            />
          </Field>

          <div className={ac('trigger-kind-fields')}>{renderKindFields(draft, updateDraft, t)}</div>

          <DisclosureRow
            className={ac('trigger-policy')}
            summary={
              <>
                <SlidersHorizontal size={14} />
                <span>{t('triggers.policy')}</span>
                <small>{t('triggers.optional_fire_limit_expiry_cooldown_debounce')}</small>
                <ChevronDown size={14} />
              </>
            }
          >
            <label className={ac('switch trigger-policy-toggle')}>
              <input
                type="checkbox"
                checked={draft.policy_enabled}
                onChange={(event) => updateDraft({ policy_enabled: event.target.checked })}
              />
              <i />
              <span>{t('triggers.override_the_default_policy')}</span>
            </label>
            {draft.policy_enabled && (
              <div className={ac('trigger-policy-grid')}>
                <Field
                  label="triggers.maximum_fires"
                  hint="triggers.leave_empty_for_the_source_default_enter"
                >
                  <Input
                    inputMode="numeric"
                    value={draft.max_fires}
                    onChange={(event) => updateDraft({ max_fires: event.target.value })}
                    placeholder={t('triggers.for_example_1_or_unlimited')}
                  />
                </Field>
                <Field label="triggers.expiry_time_optional">
                  <input
                    type="datetime-local"
                    value={draft.expires_at}
                    onChange={(event) => updateDraft({ expires_at: event.target.value })}
                  />
                </Field>
                <Field label="triggers.on_expiry">
                  <Select
                    value={draft.on_expire}
                    onChange={(next) =>
                      updateDraft({ on_expire: next as TriggerDraft['on_expire'] })
                    }
                    options={[
                      { value: 'silent', label: t('triggers.expire_silently') },
                      { value: 'fire', label: t('triggers.fire_once_on_expiry') },
                    ]}
                  />
                </Field>
                <Field label="triggers.cooldown_seconds_optional">
                  <Input
                    inputMode="numeric"
                    value={draft.cooldown_seconds}
                    onChange={(event) => updateDraft({ cooldown_seconds: event.target.value })}
                    placeholder="0"
                  />
                </Field>
                <Field label="triggers.debounce_milliseconds_optional">
                  <Input
                    inputMode="numeric"
                    value={draft.debounce_ms}
                    onChange={(event) => updateDraft({ debounce_ms: event.target.value })}
                    placeholder="0"
                  />
                </Field>
                <div className={ac('trigger-form-wide')}>
                  <label className={ac('switch')}>
                    <input
                      type="checkbox"
                      checked={draft.window_enabled}
                      onChange={(event) => updateDraft({ window_enabled: event.target.checked })}
                    />
                    <i />
                    <span>{t('triggers.limit_to_an_active_window')}</span>
                  </label>
                </div>
                {draft.window_enabled && (
                  <>
                    <Field label="triggers.start_time">
                      <input
                        type="time"
                        value={draft.window_start}
                        onChange={(event) => updateDraft({ window_start: event.target.value })}
                      />
                    </Field>
                    <Field label="triggers.end_time">
                      <input
                        type="time"
                        value={draft.window_end}
                        onChange={(event) => updateDraft({ window_end: event.target.value })}
                      />
                    </Field>
                    <Field
                      label="triggers.window_timezone_optional"
                      hint="triggers.leave_empty_to_use_the_host_timezone"
                    >
                      <Input
                        value={draft.window_timezone}
                        onChange={(event) => updateDraft({ window_timezone: event.target.value })}
                        placeholder="Asia/Shanghai"
                      />
                    </Field>
                    <Field label="triggers.outside_the_window">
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
                    <div className={ac('trigger-form-wide')}>
                      <span className={ac('trigger-check-label')}>
                        {t('triggers.active_weekdays')}
                      </span>
                      <div className={ac('trigger-check-row')}>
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
                      <small className={ac('trigger-field-hint')}>
                        {t('triggers.leave_all_unchecked_for_every_day')}
                      </small>
                    </div>
                  </>
                )}
              </div>
            )}
          </DisclosureRow>

          {formError && (
            <NoticeBanner tone="danger" role="alert">
              <span>{formError}</span>
            </NoticeBanner>
          )}

          <footer>
            <Button variant="outline" type="button" className={ac('ghost')} onClick={closeCreate}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" type="submit" className={ac('primary')} disabled={creating}>
              <AlarmClock size={15} />
              {creating ? t('common.creating') : t('triggers.create_trigger')}
            </Button>
          </footer>
        </form>
      )}

      <div className={ac('alarm-summary trigger-summary')}>
        <AlarmClock size={16} />
        <span>{summary}</span>
        <button
          type="button"
          className={ac('icon-btn')}
          onClick={() => void reload()}
          title={t('triggers.refresh_triggers')}
          aria-label={t('triggers.refresh_triggers')}
        >
          <RefreshCw size={14} />
        </button>
      </div>

      <div className={ac('record-list trigger-list')}>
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
                className={ac(`record trigger-record${facts.failing ? ' failing' : ''}`)}
                key={record.id}
              >
                <div className={ac('trigger-record-main')}>
                  <div className={ac('trigger-record-line')}>
                    <div className={ac('trigger-badges')}>
                      <Tag className={ac(`trigger-kind-tag kind-${kind}`)}>
                        {t(TRIGGER_KIND_LABEL[kind])}
                      </Tag>
                      <Tag
                        shape="pill"
                        tone={
                          status === 'active'
                            ? 'success'
                            : status === 'error'
                              ? 'danger'
                              : 'neutral'
                        }
                        dot
                        className={ac('trigger-status-pill')}
                      >
                        {t(TRIGGER_STATUS_LABEL[status])}
                        {status === 'error' && <TriangleAlert size={11} />}
                      </Tag>
                      {(record.tags ?? []).map((tag) => (
                        <i className={ac('trigger-tag')} key={tag}>
                          {tag}
                        </i>
                      ))}
                    </div>
                    <b className={ac('trigger-title')}>{record.message}</b>
                  </div>
                  <p className={ac('trigger-condition')}>
                    {phrase(triggerConditionParts(record), t, resolveChannel)}
                  </p>
                  <div className={ac('trigger-facts')}>
                    {triggerRuntimeParts(record).map((part) => (
                      <span key={part.text + JSON.stringify(part.values ?? {})}>
                        {t(part.text, part.values)}
                      </span>
                    ))}
                  </div>
                  {policyParts.length > 0 && (
                    <div className={ac('trigger-policy-line')}>
                      <ShieldCheck size={12} />
                      <span>{phrase(policyParts, t)}</span>
                    </div>
                  )}
                  {facts.lastError && (
                    <div
                      className={ac(`trigger-probe-error${facts.failing ? ' failing' : ''}`)}
                      role={facts.failing ? 'alert' : undefined}
                    >
                      <TriangleAlert size={13} />
                      <span>{t('triggers.last_error_error', { error: facts.lastError })}</span>
                      {facts.consecutiveErrors > 0 && (
                        <em>{t('common.count_in_a_row', { count: facts.consecutiveErrors })}</em>
                      )}
                    </div>
                  )}
                  <small className={ac('trigger-id')}>{record.id}</small>
                </div>
                <div className={ac('trigger-actions')}>
                  {actions.pause && (
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className={ac('ghost mini')}
                      disabled={actions.disabled || busy}
                      title={t('triggers.pause_trigger_message', { message: record.message })}
                      onClick={() => void patchStatus(record, 'paused')}
                    >
                      <Pause size={13} />
                      {t('common.pause')}
                    </Button>
                  )}
                  {actions.resume && (
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className={ac('ghost mini')}
                      disabled={actions.disabled || busy}
                      title={t('triggers.resume_trigger_message', { message: record.message })}
                      onClick={() => void patchStatus(record, 'active')}
                    >
                      <Play size={13} />
                      {t('triggers.resume')}
                    </Button>
                  )}
                  {actions.test && (
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className={ac('ghost mini')}
                      disabled={actions.disabled || busy}
                      title={t('triggers.test_trigger_message', { message: record.message })}
                      onClick={() => void testTrigger(record)}
                    >
                      <FlaskConical size={13} />
                      {t('triggers.test')}
                    </Button>
                  )}
                  {actions.delete && (
                    <button
                      type="button"
                      className={ac('danger-icon')}
                      disabled={actions.disabled || busy}
                      title={t('triggers.delete_trigger_message', { message: record.message })}
                      aria-label={t('triggers.delete_trigger_message', { message: record.message })}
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
                ? 'triggers.no_triggers_match_the_current_filters'
                : 'triggers.no_triggers_yet_set_a_timed_reminder_or_watch'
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
  t: TranslateFn,
) {
  switch (draft.kind) {
    case 'time':
      return (
        <>
          <Field label="triggers.trigger_time">
            <input
              type="datetime-local"
              value={draft.at}
              min={toLocalDateTimeInput(new Date())}
              onChange={(event) => updateDraft({ at: event.target.value })}
            />
          </Field>
          <Field
            label="triggers.repeat_interval_in_seconds_optional"
            hint="triggers.leave_empty_to_fire_once_86400_repeats_daily"
          >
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
          <Field
            label="triggers.cron_expression"
            hint="triggers.a_standard_five_field_expression_for_example_0"
          >
            <Input
              value={draft.cron_expression}
              onChange={(event) => updateDraft({ cron_expression: event.target.value })}
              placeholder="0 9 * * *"
            />
          </Field>
          <Field
            label="triggers.iana_timezone_optional"
            hint="triggers.leave_empty_for_the_host_timezone_for_example"
          >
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
          <Field label="triggers.participant_id_optional">
            <Input
              value={draft.participant_id}
              onChange={(event) => updateDraft({ participant_id: event.target.value })}
              placeholder="wecom:..."
            />
          </Field>
          <Field label="common.conversation_id_optional">
            <Input
              value={draft.conversation_id}
              onChange={(event) => updateDraft({ conversation_id: event.target.value })}
            />
          </Field>
          <Field
            label="triggers.source_optional"
            hint="triggers.for_example_wecom_telegram_or_sprite"
          >
            <Input
              value={draft.source}
              onChange={(event) => updateDraft({ source: event.target.value })}
              placeholder="telegram"
            />
          </Field>
          <Field label="triggers.matching_text_optional">
            <Input
              value={draft.pattern}
              onChange={(event) => updateDraft({ pattern: event.target.value })}
              placeholder={t('triggers.keyword_or_regular_expression')}
            />
          </Field>
          <Field label="triggers.match_mode">
            <Select
              value={draft.match_mode}
              onChange={(next) => updateDraft({ match_mode: next as TriggerDraft['match_mode'] })}
              options={MATCH_MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <label className={ac('switch')}>
            <input
              type="checkbox"
              checked={draft.case_insensitive}
              onChange={(event) => updateDraft({ case_insensitive: event.target.checked })}
            />
            <i />
            <span>{t('triggers.ignore_case')}</span>
          </label>
        </>
      )
    case 'no_reply':
      return (
        <>
          <Field label="triggers.participant_id">
            <Input
              value={draft.participant_id}
              onChange={(event) => updateDraft({ participant_id: event.target.value })}
              placeholder="telegram:..."
            />
          </Field>
          <Field label="common.conversation_id_optional">
            <Input
              value={draft.conversation_id}
              onChange={(event) => updateDraft({ conversation_id: event.target.value })}
            />
          </Field>
          <Field
            label="triggers.deadline"
            hint="triggers.fires_at_the_deadline_unless_the_other_party"
          >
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
          <Field
            label="triggers.idle_seconds"
            hint="triggers.fires_after_this_long_without_a_new_message"
          >
            <Input
              inputMode="numeric"
              value={draft.idle_seconds}
              onChange={(event) => updateDraft({ idle_seconds: event.target.value })}
            />
          </Field>
          <Field label="triggers.idle_scope">
            <Select
              value={draft.idle_scope}
              onChange={(next) => updateDraft({ idle_scope: next as TriggerDraft['idle_scope'] })}
              options={[
                { value: 'global', label: t('triggers.global') },
                { value: 'participant', label: t('triggers.specific_participant') },
              ]}
            />
          </Field>
          {draft.idle_scope === 'participant' && (
            <Field label="triggers.participant_id">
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
          <Field label="triggers.lifecycle_event">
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
          <Field
            label="triggers.target_id_optional"
            hint="triggers.for_example_a_task_id_bubble_id_or_code_job_id"
          >
            <Input
              value={draft.target_id}
              onChange={(event) => updateDraft({ target_id: event.target.value })}
            />
          </Field>
          <Field
            label="triggers.target_statuses_comma_separated_optional"
            hint="triggers.for_example_completed_cancelled"
          >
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
          <div className={ac('trigger-form-wide')}>
            <Field
              label="triggers.watched_paths_one_per_line_or_comma_separated"
              hint="triggers.paths_must_stay_inside_the_current_workspace"
            >
              <Textarea
                value={draft.file_paths}
                onChange={(event) => updateDraft({ file_paths: event.target.value })}
                placeholder={'reports/\ndata/import.json'}
              />
            </Field>
          </div>
          <div className={ac('trigger-form-wide')}>
            <span className={ac('trigger-check-label')}>{t('triggers.file_change_types')}</span>
            <div className={ac('trigger-check-row')}>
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
          <Field label="triggers.content_match_optional">
            <Input
              value={draft.content_pattern}
              onChange={(event) => updateDraft({ content_pattern: event.target.value })}
              placeholder={t('triggers.keyword_or_regular_expression')}
            />
          </Field>
          <Field label="triggers.match_mode">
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
          <Field
            label="triggers.webhook_label_optional"
            hint="triggers.for_example_github_ci_identifies_the_caller_in"
          >
            <Input
              value={draft.webhook_label}
              onChange={(event) => updateDraft({ webhook_label: event.target.value })}
              placeholder="github-ci"
            />
          </Field>
          <Field
            label="triggers.payload_match_optional"
            hint="triggers.fires_only_when_the_request_body_contains_this"
          >
            <Input
              value={draft.payload_pattern}
              onChange={(event) => updateDraft({ payload_pattern: event.target.value })}
            />
          </Field>
          <div className={ac('trigger-form-wide')}>
            <NoticeBanner tone="warning" role="status">
              <ShieldCheck size={15} />
              <span>{t('triggers.the_call_url_and_token_are_shown_once_after')}</span>
            </NoticeBanner>
          </div>
        </>
      )
    case 'http_poll':
      return (
        <>
          <Field label="triggers.request_url">
            <Input
              type="url"
              value={draft.http_url}
              onChange={(event) => updateDraft({ http_url: event.target.value })}
              placeholder="https://example.invalid/health"
            />
          </Field>
          <Field label="triggers.http_method">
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
          <div className={ac('trigger-form-wide')}>
            <Field
              label="triggers.request_headers_one_name_value_per_line"
              hint="triggers.supports_env_var_placeholders_sensitive_headers"
            >
              <Textarea
                value={draft.http_headers}
                onChange={(event) => updateDraft({ http_headers: event.target.value })}
                placeholder={'Authorization: Bearer ${DEMO_TOKEN}\nAccept: application/json'}
              />
            </Field>
          </div>
          {draft.http_method === 'POST' && (
            <div className={ac('trigger-form-wide')}>
              <Field label="triggers.request_body_post_only">
                <Textarea
                  value={draft.http_body}
                  onChange={(event) => updateDraft({ http_body: event.target.value })}
                  placeholder={'{"query":"demo"}'}
                />
              </Field>
            </div>
          )}
          <Field
            label="triggers.poll_interval_seconds"
            hint="triggers.minimum_30_seconds_default_300_seconds"
          >
            <Input
              inputMode="numeric"
              value={draft.http_interval_seconds}
              onChange={(event) => updateDraft({ http_interval_seconds: event.target.value })}
            />
          </Field>
          <Field label="triggers.decision_mode">
            <Select
              value={draft.http_mode}
              onChange={(next) => updateDraft({ http_mode: next as TriggerDraft['http_mode'] })}
              options={HTTP_MODE_OPTIONS.map((option) => ({
                value: option.value,
                label: t(option.label),
              }))}
            />
          </Field>
          <Field
            label="triggers.expected_value_required_in_match_mode"
            hint="triggers.for_example_200_or_text_expected_inside_a_json"
          >
            <Input
              value={draft.http_expect}
              onChange={(event) => updateDraft({ http_expect: event.target.value })}
            />
          </Field>
          <Field
            label="triggers.json_path_optional"
            hint="triggers.for_example_data_status_leave_empty_to_compare"
          >
            <Input
              value={draft.http_extract_json_path}
              onChange={(event) => updateDraft({ http_extract_json_path: event.target.value })}
              placeholder="data.status"
            />
          </Field>
          <label className={ac('switch')}>
            <input
              type="checkbox"
              checked={draft.http_extract_status}
              onChange={(event) => updateDraft({ http_extract_status: event.target.checked })}
            />
            <i />
            <span>{t('triggers.extract_the_http_status_code')}</span>
          </label>
          <label className={ac('switch')}>
            <input
              type="checkbox"
              checked={draft.http_edge_triggered}
              onChange={(event) => updateDraft({ http_edge_triggered: event.target.checked })}
            />
            <i />
            <span>{t('triggers.edge_triggered_only')}</span>
          </label>
        </>
      )
    case 'command_probe':
      return (
        <>
          <Field label="triggers.probe_language">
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
          <Field label="triggers.poll_interval_seconds" hint="triggers.minimum_30_seconds">
            <Input
              inputMode="numeric"
              value={draft.probe_interval_seconds}
              onChange={(event) => updateDraft({ probe_interval_seconds: event.target.value })}
            />
          </Field>
          <div className={ac('trigger-form-wide')}>
            <Field
              label="triggers.command"
              hint="triggers.runs_in_a_controlled_subprocess_stdout_and_the"
            >
              <Textarea
                value={draft.probe_command}
                onChange={(event) => updateDraft({ probe_command: event.target.value })}
                placeholder={'node -e "console.log(process.version)"'}
              />
            </Field>
          </div>
          <Field label="triggers.decision_mode">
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
            <Field label="triggers.expected_exit_code">
              <Input
                inputMode="numeric"
                value={draft.probe_expect_exit_code}
                onChange={(event) => updateDraft({ probe_expect_exit_code: event.target.value })}
              />
            </Field>
          )}
          {draft.probe_mode === 'stdout_match' && (
            <Field label="triggers.expected_output_required_for_stdout_match">
              <Input
                value={draft.probe_expect_pattern}
                onChange={(event) => updateDraft({ probe_expect_pattern: event.target.value })}
              />
            </Field>
          )}
          <label className={ac('switch')}>
            <input
              type="checkbox"
              checked={draft.probe_edge_triggered}
              onChange={(event) => updateDraft({ probe_edge_triggered: event.target.checked })}
            />
            <i />
            <span>{t('triggers.edge_triggered_only')}</span>
          </label>
        </>
      )
  }
}
