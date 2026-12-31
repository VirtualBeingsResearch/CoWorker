import { ac } from './adminStyles'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import {
  useCallback,
  useState,
  useRef,
  useEffect,
  useId,
  useMemo,
  type ClipboardEvent as ReactClipboardEvent,
} from 'react'
import {
  Plus,
  RefreshCw,
  Pencil,
  Trash2,
  Check,
  CalendarDays,
  X,
  Clock3,
  ChevronRight,
  ChevronLeft,
  Orbit,
  ExternalLink,
  Search,
} from 'lucide-react'
import {
  Tag,
  Button,
  CodeSurface,
  Input,
  SearchField,
  Textarea,
  type SelectOption,
  Select,
} from '@coworker/ui/primitives'
import { NoticeBanner, Dialog, useConfirm } from '@coworker/ui/patterns'
import type { Json } from './settings/types'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { loadInteractionHistoryPage } from './interactionHistory'
import { shouldShowInteractionContextAction } from './interactionNavigation'
import { TriggerPanel } from './TriggerPanel'
import { useAdminSubject, SubjectPill, SubjectContextBar, withSpriteQuery } from './SubjectBar'
import { HubTabs, usePageChrome } from './pageChrome'
import { useUrlTab, useLoad, api, Loading, Panel, Empty, Field } from './primitives'
import { useDateTime } from '../lib/DateTimeContext'
import { terminalText } from '../lib/terminalText'
import { boundedLocationParam, safeLocationParam } from './adminPageParams'
import { pushAdminHistory, replaceAdminHistory } from './adminHistory'

type RuntimeTab = 'tasks' | 'alarms' | 'logs'

function logTimeFromLocation(
  key: 'log_start' | 'log_end',
  toAbsoluteIso: (v: string) => string,
): string {
  const value = new URLSearchParams(window.location.search).get(key) || ''
  return toAbsoluteIso(value)
}

function logTypeFromLocation(): string {
  const value = new URLSearchParams(window.location.search).get('log_type') || ''
  return /^[A-Za-z0-9_.:-]{1,120}$/.test(value) ? value : ''
}

function logSeqFromLocation(): number | null {
  const value = safeLocationParam('log_seq', /^\d+$/)
  const seq = value ? Number(value) : NaN
  return Number.isSafeInteger(seq) ? seq : null
}

function editableLogTimeValue(value: string): string {
  return value.replace('T', ' ').replace(/\.000$/, '')
}

function logTimeInputValue(value: string, toLocalDateTimeInput: (v: string) => string): string {
  return editableLogTimeValue(toLocalDateTimeInput(value))
}

const TASK_STATUS: Record<string, string> = {
  pending: 'common.pending',
  in_progress: 'common.in_progress',
  completed: 'common.completed',
}

const TASK_STATUS_TONE: Record<string, 'accent' | 'warning' | 'success' | 'neutral'> = {
  in_progress: 'accent',
  pending: 'warning',
  completed: 'success',
}

const taskStatusOptions = (t: TranslateFn): SelectOption[] =>
  Object.entries(TASK_STATUS).map(([value, label]) => ({ value, label: t(label) }))

const HISTORY_LOG_EVENT_TYPES = [
  'message_in',
  'thinking_start',
  'llm_response',
  'tool_call',
  'tool_result',
  'system_prompt',
  'summary_llm_response',
  'vision_llm_response',
  'mem0_llm_response',
  'memory_compression',
  'subconscious_spawned',
  'subconscious_done',
]

const RUNTIME_TABS = ['tasks', 'alarms', 'logs'] as const

export function Runtime({ hostName }: { hostName: string }) {
  const subject = useAdminSubject(hostName)
  const [tab, selectTab] = useUrlTab<RuntimeTab>('runtime_tab', RUNTIME_TABS, 'tasks', (url) => {
    // Leaving the log view drops its filters with it.
    if (url.searchParams.get('runtime_tab') !== 'logs') {
      ;[
        'log_start',
        'log_end',
        'log_type',
        'log_seq',
        'log_q',
        'log_seq_start',
        'log_seq_end',
        'log_cursor',
      ].forEach((key) => url.searchParams.delete(key))
    }
  })
  // `useUrlTab` returns a fresh setter every render; keep the published tab row stable
  // so the shell chrome does not republish on every page render.
  const selectTabRef = useRef(selectTab)
  selectTabRef.current = selectTab
  const changeTab = useCallback((next: RuntimeTab) => selectTabRef.current(next), [])
  const spriteStatus = subject.selectedSprite?.manifest.status || ''
  const guard = useMemo(
    () => (subject.subjectId ? <SubjectPill subject={subject} /> : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subject.subjectId, subject.subjectName, spriteStatus],
  )
  const banner = useMemo(
    () => (subject.subjectId ? <SubjectContextBar subject={subject} /> : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subject.subjectId, subject.subjectName],
  )
  // The task board and trigger panels stay mounted so the shell tabs can show both
  // counts; a report is keyed by subject so switching sprites never shows stale numbers.
  const [counts, setCounts] = useState<{ subject: string; tasks?: number; alarms?: number }>(
    () => ({ subject: subject.subjectId }),
  )
  const reportCount = useCallback(
    (kind: 'tasks' | 'alarms', value: number) => {
      setCounts((current) => ({
        subject: subject.subjectId,
        tasks:
          kind === 'tasks'
            ? value
            : current.subject === subject.subjectId
              ? current.tasks
              : undefined,
        alarms:
          kind === 'alarms'
            ? value
            : current.subject === subject.subjectId
              ? current.alarms
              : undefined,
      }))
    },
    [subject.subjectId],
  )
  const reportTasks = useCallback((value: number) => reportCount('tasks', value), [reportCount])
  const reportAlarms = useCallback((value: number) => reportCount('alarms', value), [reportCount])
  const { language, t, tr } = useAdminI18n()
  const currentCounts = counts.subject === subject.subjectId ? counts : null
  const tabs = useMemo(
    () => (
      <HubTabs<RuntimeTab>
        label={t('runtime.runtime_center_views')}
        value={tab}
        onChange={changeTab}
        items={[
          {
            id: 'tasks',
            label: tr('web.hub.task_board'),
            count: currentCounts?.tasks === undefined ? undefined : `(${currentCounts.tasks})`,
          },
          {
            id: 'alarms',
            label: t('runtime.triggers'),
            count: currentCounts?.alarms === undefined ? undefined : `(${currentCounts.alarms})`,
          },
          { id: 'logs', label: tr('web.hub.life_log') },
        ]}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t()/tr() read module-level active language; language refreshes localized tab labels
    [tab, changeTab, currentCounts, language],
  )
  usePageChrome({ tabs: subject.unavailable ? undefined : tabs, subject: guard, banner }, [
    tabs,
    guard,
    banner,
    subject.unavailable,
  ])
  return (
    <div className={ac('runtime-page')}>
      {subject.unavailable ? (
        <NoticeBanner tone="danger" role="alert">
          {t('web.hub.sprite_unavailable')}
        </NoticeBanner>
      ) : (
        <>
          <div className={ac('runtime-tab-panel')} hidden={tab !== 'tasks'}>
            <Tasks
              key={subject.subjectId || 'main'}
              spriteId={subject.subjectId}
              archived={subject.archived}
              onCount={reportTasks}
            />
          </div>
          <div className={ac('runtime-tab-panel')} hidden={tab !== 'alarms'}>
            <TriggerPanel
              key={subject.subjectId || 'main'}
              spriteId={subject.subjectId}
              archived={subject.archived}
              onCount={reportAlarms}
            />
          </div>
          {tab === 'logs' && (
            <div className={ac('runtime-tab-panel')}>
              <Logs key={subject.subjectId || 'main'} spriteId={subject.subjectId} />
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Tasks({
  spriteId = '',
  archived = false,
  onCount,
}: {
  spriteId?: string
  archived?: boolean
  onCount?: (count: number) => void
}) {
  const { guards: guardComposition } = useCompositionGuard()
  const { language, t } = useAdminI18n()
  const { formatDateTime } = useDateTime()
  const dateLocale = language === 'zh' ? 'zh-CN' : 'en-US'
  const request = useConfirm()
  const { data, error, loading, reload } = useLoad(
    () => api<Json>(withSpriteQuery('/api/admin/tasks', spriteId)),
    [spriteId],
  )
  const [draft, setDraft] = useState({ description: '', details: '' })
  const [filter, setFilter] = useState('active')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<Json | null>(null)
  const taskTotal = data?.tasks.length
  useEffect(() => {
    if (typeof taskTotal === 'number') onCount?.(taskTotal)
  }, [taskTotal, onCount])
  const readOnly = Boolean(archived || data?.archived)
  const create = async () => {
    await api(withSpriteQuery('/api/admin/tasks', spriteId), {
      method: 'POST',
      body: JSON.stringify(draft),
    })
    setDraft({ description: '', details: '' })
    await reload()
  }
  if (loading || !data) return <Loading error={error} />
  const counts = data.tasks.reduce(
    (acc: Json, task: Json) => ({ ...acc, [task.status]: (acc[task.status] || 0) + 1 }),
    {},
  )
  const needle = query.trim().toLocaleLowerCase()
  const visible = data.tasks.filter((task: Json) => {
    const byStatus =
      filter === 'all' ||
      (filter === 'active' ? task.status !== 'completed' : task.status === filter)
    if (!byStatus) return false
    if (!needle) return true
    return [task.description, task.details, task.id].some((value) =>
      String(value ?? '')
        .toLocaleLowerCase()
        .includes(needle),
    )
  })
  const saveEdit = async () => {
    if (!editing) return
    await api(withSpriteQuery('/api/admin/tasks/' + editing.id, spriteId), {
      method: 'PATCH',
      body: JSON.stringify(editing),
    })
    setEditing(null)
    await reload()
  }
  const filters = [
    [
      'active',
      t('runtime.active_count', {
        count: Number(counts.pending || 0) + Number(counts.in_progress || 0),
      }),
    ],
    ['completed', t('runtime.completed_count', { count: counts.completed || 0 })],
    ['all', t('runtime.all_count', { count: data.tasks.length })],
  ]
  const note = spriteId
    ? 'runtime.this_sprites_own_task_board_shared_live_with'
    : 'runtime.task_descriptions_and_execution_details_are'
  return (
    <>
      {readOnly && (
        <NoticeBanner tone="info" role="status" className={ac('runtime-notice')}>
          <span>{t('runtime.this_sprite_is_archived_its_task_board_is_read')}</span>
        </NoticeBanner>
      )}
      {!readOnly && (
        <div className={ac('task-compose runtime-compose')}>
          <Input
            aria-label={t('runtime.task_description')}
            value={draft.description}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !guardComposition(event.nativeEvent) &&
                draft.description.trim()
              )
                void create()
            }}
            placeholder={t('runtime.what_needs_to_be_done')}
          />
          <Textarea
            aria-label={t('runtime.execution_details')}
            value={draft.details}
            onChange={(event) => setDraft({ ...draft, details: event.target.value })}
            placeholder={t('runtime.add_execution_details_optional')}
          />
          <Button
            variant="primary"
            className={ac('primary')}
            disabled={!draft.description.trim()}
            onClick={() => void create()}
          >
            <Plus size={15} />
            {t('runtime.add_task')}
          </Button>
        </div>
      )}
      <section className={ac('runtime-card')} aria-label={t('runtime.task_board')}>
        <header className={ac('runtime-card-head')}>
          <div className={ac('runtime-chips')} role="group" aria-label={t('runtime.tasks')}>
            {filters.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={ac(filter === id ? 'active' : '')}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <p className={ac('runtime-card-note')} title={t(note)}>
            {t(note)}
          </p>
          <div className={ac('runtime-card-tools')}>
            <SearchField
              className={ac('runtime-search')}
              aria-label={t('runtime.search')}
              placeholder={`${t('runtime.search')}…`}
              value={query}
              onChange={setQuery}
              decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
            />
            <button
              className={ac('icon-btn')}
              type="button"
              onClick={() => void reload()}
              title={t('runtime.refresh_tasks')}
              aria-label={t('runtime.refresh_tasks')}
            >
              <RefreshCw size={15} />
            </button>
          </div>
        </header>
        <div className={ac('runtime-task-list')}>
          {visible.length ? (
            visible.map((task: Json) => (
              <article className={ac('runtime-task ' + task.status)} key={task.id}>
                <div className={ac('runtime-task-main')}>
                  <div className={ac('runtime-task-line')}>
                    <Tag shape="pill" tone={TASK_STATUS_TONE[task.status] || 'neutral'} dot>
                      {t(TASK_STATUS[task.status] || task.status)}
                    </Tag>
                    <b className={ac('runtime-task-title')}>{task.description}</b>
                  </div>
                  {task.details && <p className={ac('runtime-task-details')}>{task.details}</p>}
                  <small
                    className={ac('runtime-task-meta')}
                    title={formatDateTime(task.updated_at, dateLocale)}
                  >
                    {t('common.updated_time', {
                      time: formatDateTime(task.updated_at, dateLocale, {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      }),
                    })}
                    {' · '}
                    {task.id}
                  </small>
                </div>
                {!readOnly && (
                  <div className={ac('runtime-task-actions')}>
                    <Select
                      aria-label={t('runtime.update_status_for_task_description', {
                        description: task.description,
                      })}
                      value={task.status}
                      onChange={async (status) => {
                        await api(withSpriteQuery('/api/admin/tasks/' + task.id, spriteId), {
                          method: 'PATCH',
                          body: JSON.stringify({
                            description: task.description,
                            details: task.details || '',
                            status,
                          }),
                        })
                        await reload()
                      }}
                      options={taskStatusOptions(t)}
                    />
                    <button
                      className={ac('icon-btn')}
                      type="button"
                      title={t('runtime.edit_task')}
                      aria-label={t('runtime.edit_task')}
                      onClick={() => setEditing({ ...task })}
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      className={ac('danger-icon')}
                      type="button"
                      title={t('runtime.delete_task')}
                      aria-label={t('runtime.delete_task_description', {
                        description: task.description,
                      })}
                      onClick={() => {
                        void request({
                          title: t('runtime.delete_task_description_2', {
                            description: task.description,
                          }),
                          tone: 'danger',
                          confirmLabel: t('runtime.delete_task'),
                          onConfirm: async () => {
                            await api(withSpriteQuery('/api/admin/tasks/' + task.id, spriteId), {
                              method: 'DELETE',
                            })
                            await reload()
                          },
                        })
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
              </article>
            ))
          ) : (
            <Empty
              text={
                data.tasks.length
                  ? 'runtime.there_are_no_tasks_in_this_category'
                  : 'runtime.there_are_no_tasks_yet_write_down_the_first'
              }
            />
          )}
        </div>
      </section>
      {editing && (
        <Dialog
          size="md"
          title={t('runtime.edit_task')}
          closeLabel={t('common.off')}
          footer={
            <>
              <Button variant="ghost" onClick={() => setEditing(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={!editing.description.trim()}
                onClick={() => void saveEdit()}
              >
                <Check size={15} />
                {t('runtime.save_task')}
              </Button>
            </>
          }
          onDismiss={() => setEditing(null)}
        >
          <form
            className={ac('panel-actions')}
            onKeyDown={(event) => {
              // IME commit Enter must not submit the form.
              if (event.key === 'Enter' && guardComposition(event.nativeEvent)) {
                event.preventDefault()
              }
            }}
            onSubmit={(event) => {
              event.preventDefault()
              if (!editing.description.trim()) return
              void saveEdit()
            }}
          >
            <Field label="runtime.task_description">
              <Input
                autoFocus
                value={editing.description}
                onChange={(event) => setEditing({ ...editing, description: event.target.value })}
              />
            </Field>
            <Field label="runtime.execution_details">
              <Textarea
                value={editing.details || ''}
                onChange={(event) => setEditing({ ...editing, details: event.target.value })}
                placeholder={t('runtime.record_the_plan_progress_or_next_step')}
              />
            </Field>
            <Field label="common.status">
              <Select
                value={editing.status}
                onChange={(status) => setEditing({ ...editing, status })}
                options={taskStatusOptions(t)}
              />
            </Field>
            {/* Native submit keeps Enter-to-save working inside the dialog. */}
            <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
          </form>
        </Dialog>
      )}
    </>
  )
}

function Logs({ spriteId = '' }: { spriteId?: string }) {
  const { language, t, tr } = useAdminI18n()
  const {
    toAbsoluteIso,
    toLocalDateTimeInput,
    formatDateTime,
    pastedLogTimeToInput,
    localDateTimeInputToIso,
    timestampMillis,
  } = useDateTime()
  const dateLocale = language === 'zh' ? 'zh-CN' : 'en-US'
  const initialQuery = boundedLocationParam('log_q', 500)
  const initialSeqStart = safeLocationParam('log_seq_start', /^\d+$/)
  const initialSeqEnd = safeLocationParam('log_seq_end', /^\d+$/)
  const rangeId = useId()
  const [rangeOpen, setRangeOpen] = useState(() =>
    Boolean(
      initialSeqStart ||
      initialSeqEnd ||
      logTimeFromLocation('log_start', toAbsoluteIso) ||
      logTimeFromLocation('log_end', toAbsoluteIso),
    ),
  )
  const initialCursor = boundedLocationParam('log_cursor', 512) || null
  const [query, setQuery] = useState(initialQuery)
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery)
  const [type, setType] = useState(logTypeFromLocation)
  const [seqStartDraft, setSeqStartDraft] = useState(initialSeqStart)
  const [seqEndDraft, setSeqEndDraft] = useState(initialSeqEnd)
  const [seqStart, setSeqStart] = useState(initialSeqStart)
  const [seqEnd, setSeqEnd] = useState(initialSeqEnd)
  const [sequenceError, setSequenceError] = useState('')
  const [timeStartDraft, setTimeStartDraft] = useState(() =>
    logTimeInputValue(logTimeFromLocation('log_start', toAbsoluteIso), toLocalDateTimeInput),
  )
  const [timeEndDraft, setTimeEndDraft] = useState(() =>
    logTimeInputValue(logTimeFromLocation('log_end', toAbsoluteIso), toLocalDateTimeInput),
  )
  const [timeStart, setTimeStart] = useState(() => logTimeFromLocation('log_start', toAbsoluteIso))
  const [timeEnd, setTimeEnd] = useState(() => logTimeFromLocation('log_end', toAbsoluteIso))
  const [timeError, setTimeError] = useState('')
  const [cursor, setCursor] = useState<string | null>(initialCursor)
  const [newerCursors, setNewerCursors] = useState<Array<string | null>>([])
  const [page, setPage] = useState<Json | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshKey, setRefreshKey] = useState(0)
  const [contextSeq, setContextSeq] = useState<number | null>(logSeqFromLocation)
  const [contextCursor, setContextCursor] = useState<string | null>(null)
  const [contextNewerCursors, setContextNewerCursors] = useState<Array<string | null>>([])
  const [contextDetail, setContextDetail] = useState<Json | null>(null)
  const [detailError, setDetailError] = useState('')
  const [openSeq, setOpenSeq] = useState<number | null>(null)
  const [details, setDetails] = useState<Record<number, Json>>({})
  const [rowDetailErrors, setRowDetailErrors] = useState<Record<number, string>>({})
  const requestVersion = useRef(0)
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])
  const contextVersion = useRef(0)
  const detailVersion = useRef(0)
  const anchorRef = useRef<HTMLElement>(null)
  const firstFilterReset = useRef(true)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query)
      const url = new URL(window.location.href)
      if (query) url.searchParams.set('log_q', query)
      else url.searchParams.delete('log_q')
      replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
    }, 320)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    const sync = () => setContextSeq(logSeqFromLocation())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])

  useEffect(() => {
    setContextCursor(null)
    setContextNewerCursors([])
    setPage(null)
    if (contextSeq == null) {
      contextVersion.current += 1
      setContextDetail(null)
      setDetailError('')
      return
    }
    const version = ++contextVersion.current
    setDetailError('')
    setContextDetail(null)
    void api<Json>(withSpriteQuery('/api/admin/interactions/' + contextSeq, spriteId))
      .then((detail) => {
        if (version !== contextVersion.current) return
        setContextDetail(detail)
      })
      .catch((reason) => {
        if (version !== contextVersion.current) return
        setDetailError(
          reason instanceof Error
            ? reason.message
            : tRef.current('runtime.could_not_load_log_details'),
        )
      })
  }, [contextSeq, spriteId])

  useEffect(() => {
    if (contextSeq == null || !page || !anchorRef.current) return
    anchorRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [contextSeq, page])

  const applyHistoryFilters = () => {
    const normalize = (value: string) => value.trim().replace(/^0+(?=\d)/, '')
    const start = normalize(seqStartDraft)
    const end = normalize(seqEndDraft)
    if ((start && !/^\d+$/.test(start)) || (end && !/^\d+$/.test(end))) {
      setSequenceError(t('runtime.sequence_numbers_must_be_non_negative_integers'))
      return
    }
    if (
      start &&
      end &&
      (start.length > end.length || (start.length === end.length && start > end))
    ) {
      setSequenceError(t('runtime.the_minimum_sequence_cannot_exceed_the_maximum'))
      return
    }
    const draftedTimeStart = timeStartDraft.trim()
    const draftedTimeEnd = timeEndDraft.trim()
    if (Boolean(draftedTimeStart) !== Boolean(draftedTimeEnd)) {
      setTimeError(t('runtime.both_log_start_and_end_times_are_required'))
      return
    }
    const normalizedTimeStart = draftedTimeStart
      ? pastedLogTimeToInput(draftedTimeStart, 'start')
      : ''
    const normalizedTimeEnd = draftedTimeEnd ? pastedLogTimeToInput(draftedTimeEnd, 'end') : ''
    if ((draftedTimeStart && !normalizedTimeStart) || (draftedTimeEnd && !normalizedTimeEnd)) {
      setTimeError(t('runtime.the_pasted_log_timestamp_could_not_be_recognized'))
      return
    }
    const selectedTimeStart = normalizedTimeStart
      ? localDateTimeInputToIso(normalizedTimeStart)
      : ''
    const selectedTimeEnd = normalizedTimeEnd ? localDateTimeInputToIso(normalizedTimeEnd) : ''
    if (selectedTimeStart && selectedTimeEnd) {
      const startTimestamp = timestampMillis(selectedTimeStart)
      const endTimestamp = timestampMillis(selectedTimeEnd)
      if (startTimestamp == null || endTimestamp == null || startTimestamp > endTimestamp) {
        setTimeError(t('runtime.the_log_start_time_must_not_be_later_than_the'))
        return
      }
      if (endTimestamp - startTimestamp > 86_400_000) {
        setTimeError(t('runtime.the_log_time_range_cannot_exceed_24_hours'))
        return
      }
    }
    setSeqStartDraft(start)
    setSeqEndDraft(end)
    setSeqStart(start)
    setSeqEnd(end)
    setSequenceError('')
    setTimeStartDraft(logTimeInputValue(selectedTimeStart, toLocalDateTimeInput))
    setTimeEndDraft(logTimeInputValue(selectedTimeEnd, toLocalDateTimeInput))
    setTimeStart(selectedTimeStart)
    setTimeEnd(selectedTimeEnd)
    setTimeError('')
    const url = new URL(window.location.href)
    if (selectedTimeStart && selectedTimeEnd) {
      url.searchParams.set('log_start', selectedTimeStart)
      url.searchParams.set('log_end', selectedTimeEnd)
    } else {
      url.searchParams.delete('log_start')
      url.searchParams.delete('log_end')
    }
    if (start) url.searchParams.set('log_seq_start', start)
    else url.searchParams.delete('log_seq_start')
    if (end) url.searchParams.set('log_seq_end', end)
    else url.searchParams.delete('log_seq_end')
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
  }

  const pasteTime =
    (boundary: 'start' | 'end') => (event: ReactClipboardEvent<HTMLInputElement>) => {
      const value = pastedLogTimeToInput(event.clipboardData.getData('text'), boundary)
      event.preventDefault()
      if (!value) {
        setTimeError(t('runtime.the_pasted_log_timestamp_could_not_be_recognized'))
        return
      }
      if (boundary === 'start') setTimeStartDraft(editableLogTimeValue(value))
      else setTimeEndDraft(editableLogTimeValue(value))
      setTimeError('')
    }

  useEffect(() => {
    if (firstFilterReset.current) {
      firstFilterReset.current = false
      return
    }
    setCursor(null)
    setNewerCursors([])
    setPage(null)
    const url = new URL(window.location.href)
    url.searchParams.delete('log_cursor')
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
  }, [type, debouncedQuery, seqStart, seqEnd, timeStart, timeEnd])

  useEffect(() => {
    const version = ++requestVersion.current
    const controller = new AbortController()
    const activeCursor = contextSeq == null ? cursor : contextCursor
    const filtersActive =
      contextSeq == null &&
      Boolean(type || debouncedQuery || seqStart || seqEnd || timeStart || timeEnd)
    setLoading(true)
    setError('')
    void loadInteractionHistoryPage({
      cursor: activeCursor,
      filtersActive,
      fetchPage: (pageCursor) => {
        const params = new URLSearchParams({ limit: '100' })
        if (contextSeq != null) {
          params.set('seq_end', String(Math.min(Number.MAX_SAFE_INTEGER, contextSeq + 50)))
        } else {
          if (type) params.set('event_type', type)
          if (debouncedQuery) params.set('q', debouncedQuery)
          if (seqStart) params.set('seq_start', seqStart)
          if (seqEnd) params.set('seq_end', seqEnd)
          if (timeStart) params.set('start_time', timeStart)
          if (timeEnd) params.set('end_time', timeEnd)
        }
        if (pageCursor) params.set('cursor', pageCursor)
        if (spriteId) params.set('sprite', spriteId)
        return api<Json>('/api/admin/interactions?' + params.toString(), {
          signal: controller.signal,
        })
      },
    })
      .then((result) => {
        if (version !== requestVersion.current) return
        setPage(result)
        setOpenSeq(null)
      })
      .catch((reason) => {
        if (version !== requestVersion.current) return
        if (reason instanceof DOMException && reason.name === 'AbortError') return
        setError(
          reason instanceof Error ? reason.message : tRef.current('common.could_not_load_history'),
        )
      })
      .finally(() => {
        if (version === requestVersion.current) setLoading(false)
      })
    return () => controller.abort()
  }, [
    contextCursor,
    contextSeq,
    cursor,
    debouncedQuery,
    refreshKey,
    seqEnd,
    seqStart,
    spriteId,
    timeEnd,
    timeStart,
    type,
  ])

  const showOlder = () => {
    const next = typeof page?.next_cursor === 'string' ? page.next_cursor : null
    if (!next || loading) return
    if (contextSeq != null) {
      setContextNewerCursors((items) => [...items, contextCursor])
      setContextCursor(next)
      return
    }
    setNewerCursors((items) => [...items, cursor])
    setCursor(next)
    const url = new URL(window.location.href)
    url.searchParams.set('log_cursor', next)
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
  }
  const showNewer = () => {
    const cursorStack = contextSeq == null ? newerCursors : contextNewerCursors
    const previous = cursorStack[cursorStack.length - 1]
    if (previous === undefined || loading) return
    if (contextSeq != null) {
      setContextNewerCursors((items) => items.slice(0, -1))
      setContextCursor(previous)
      return
    }
    setNewerCursors((items) => items.slice(0, -1))
    setCursor(previous)
    const url = new URL(window.location.href)
    if (previous) url.searchParams.set('log_cursor', previous)
    else url.searchParams.delete('log_cursor')
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
  }
  const openContext = (seq: number) => {
    if (!Number.isInteger(seq) || seq < 0) return
    const url = new URL(window.location.href)
    url.searchParams.set('log_seq', String(seq))
    pushAdminHistory(`${url.pathname}${url.search}${url.hash}`)
    setContextSeq(seq)
  }
  const toggleDetail = async (seq: number) => {
    if (!Number.isInteger(seq) || seq < 0) return
    if (openSeq === seq) {
      setOpenSeq(null)
      return
    }
    setOpenSeq(seq)
    if (details[seq]) return
    const version = ++detailVersion.current
    try {
      const detail = await api<Json>(withSpriteQuery('/api/admin/interactions/' + seq, spriteId))
      if (version !== detailVersion.current) return
      setDetails((current) => ({ ...current, [seq]: detail }))
      setRowDetailErrors((current) => ({ ...current, [seq]: '' }))
    } catch (reason) {
      if (version !== detailVersion.current) return
      setRowDetailErrors((current) => ({
        ...current,
        [seq]: reason instanceof Error ? reason.message : t('runtime.could_not_load_log_details'),
      }))
    }
  }
  const closeContext = () => {
    const url = new URL(window.location.href)
    url.searchParams.delete('log_seq')
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
    setContextSeq(null)
  }
  const clearHistorySearch = () => {
    setQuery('')
    setDebouncedQuery('')
    setType('')
    setSeqStartDraft('')
    setSeqEndDraft('')
    setSeqStart('')
    setSeqEnd('')
    setTimeStartDraft('')
    setTimeEndDraft('')
    setTimeStart('')
    setTimeEnd('')
    setSequenceError('')
    setTimeError('')
    setCursor(null)
    setNewerCursors([])
    setContextSeq(null)
    setContextCursor(null)
    setContextNewerCursors([])
    setOpenSeq(null)
    setPage(null)
    const url = new URL(window.location.href)
    ;[
      'log_start',
      'log_end',
      'log_type',
      'log_seq',
      'log_q',
      'log_seq_start',
      'log_seq_end',
      'log_cursor',
    ].forEach((key) => url.searchParams.delete(key))
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
  }
  const bubbleHref = (bubble: Json) => {
    const url = new URL(window.location.href)
    url.pathname = '/admin/memory'
    url.searchParams.delete('section')
    url.searchParams.set('memory_tab', 'thoughts')
    if (spriteId) url.searchParams.set('subject', spriteId)
    else url.searchParams.delete('subject')
    if (bubble.scope === 'subconscious') url.searchParams.set('thought_scope', 'subconscious')
    else url.searchParams.delete('thought_scope')
    url.searchParams.set('bubble_id', String(bubble.id))
    ;[
      'runtime_tab',
      'log_start',
      'log_end',
      'log_type',
      'log_q',
      'log_seq_start',
      'log_seq_end',
      'log_cursor',
      'log_seq',
    ].forEach((key) => url.searchParams.delete(key))
    return `${url.pathname}${url.search}${url.hash}`
  }
  const events = [...(page?.events || [])].reverse()
  const hasOlder = Boolean(page?.next_cursor)
  const effectiveCursor = contextSeq == null ? cursor : contextCursor
  const canShowNewer = contextSeq == null ? newerCursors.length > 0 : contextNewerCursors.length > 0
  const loadedLabel = page?.has_more
    ? t('runtime.count_records_on_this_page_earlier_history_is', { count: events.length })
    : t('runtime.count_records_on_this_page_this_is_the_earliest', { count: events.length })
  const sequenceScope =
    seqStart && seqEnd
      ? t('runtime.sequence_start_to_end', { start: seqStart, end: seqEnd })
      : seqStart
        ? t('runtime.minimum_sequence_start', { start: seqStart })
        : seqEnd
          ? t('runtime.maximum_sequence_end', { end: seqEnd })
          : ''
  const timeScope =
    timeStart && timeEnd
      ? t('runtime.start_to_end', {
          start: formatDateTime(timeStart, dateLocale),
          end: formatDateTime(timeEnd, dateLocale),
        })
      : ''
  const activeScope = [timeScope, sequenceScope].filter(Boolean).join(' · ')
  const sequenceSummary = page?.sequence
  const sequenceTotal = Number(sequenceSummary?.total)
  const sequenceFirst = Number(sequenceSummary?.first)
  const sequenceLatest = Number(sequenceSummary?.latest)
  const lifetimeSequenceLabel =
    page &&
    Number.isInteger(sequenceTotal) &&
    sequenceTotal > 0 &&
    Number.isInteger(sequenceFirst) &&
    Number.isInteger(sequenceLatest)
      ? t('runtime.total_sequences_count_first_latest', {
          count: sequenceTotal.toLocaleString(),
          first: sequenceFirst.toLocaleString(),
          latest: sequenceLatest.toLocaleString(),
        })
      : page
        ? t('runtime.total_sequences_0')
        : ''
  const searchContinuation =
    contextSeq == null &&
    events.length === 0 &&
    hasOlder &&
    (Boolean(type) || Boolean(debouncedQuery) || Boolean(activeScope))
  const filteredResults = shouldShowInteractionContextAction({
    contextSeq,
    type,
    query: debouncedQuery,
    seqStart,
    seqEnd,
    timeStart,
    timeEnd,
  })
  const startPickerValue = pastedLogTimeToInput(timeStartDraft, 'start')
  const endPickerValue = pastedLogTimeToInput(timeEndDraft, 'end')
  const hasHistorySearchState = Boolean(
    contextSeq != null ||
    query ||
    type ||
    seqStartDraft ||
    seqEndDraft ||
    timeStartDraft ||
    timeEndDraft ||
    cursor,
  )
  const continuationLabel = activeScope
    ? t('runtime.view_earlier_records_in_range')
    : searchContinuation
      ? t('runtime.continue_searching_earlier_logs')
      : t('runtime.view_earlier_records')
  const emptyHistoryText = searchContinuation
    ? 'runtime.no_matching_record_appeared_in_this_scan_window'
    : filteredResults
      ? 'runtime.no_logs_match_the_current_filters'
      : 'runtime.there_are_no_interaction_logs_yet'
  return (
    <Panel
      className={ac('runtime-log-panel')}
      title={tr('web.hub.life_log')}
      action={
        <form
          className={ac('log-filters history-log-filters')}
          onSubmit={(event) => {
            event.preventDefault()
            applyHistoryFilters()
          }}
        >
          <Select
            aria-label={t('runtime.filter_event_type')}
            value={type}
            onChange={(selectedType) => {
              setType(selectedType)
              const url = new URL(window.location.href)
              if (selectedType) url.searchParams.set('log_type', selectedType)
              else url.searchParams.delete('log_type')
              replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
            }}
            options={[
              { value: '', label: t('runtime.all_events') },
              ...HISTORY_LOG_EVENT_TYPES.map((eventType) => ({
                value: eventType,
                label: eventType,
              })),
            ]}
          />
          <input
            aria-label={t('runtime.filter_log_content')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('runtime.filter_content')}
          />
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={rangeOpen}
            aria-controls={rangeId}
            onClick={() => setRangeOpen((open) => !open)}
          >
            <CalendarDays size={14} />
            {tr('web.hub.log_range')}
          </Button>
          {hasHistorySearchState && (
            <button
              className={ac('ghost mini history-clear-filters')}
              type="button"
              onClick={clearHistorySearch}
            >
              <X size={13} />
              {t('runtime.clear_filters')}
            </button>
          )}
          <button
            className={ac('icon-btn')}
            type="button"
            aria-label={tr('web.hub.refresh_life_log')}
            title={tr('web.hub.refresh_life_log')}
            onClick={() => setRefreshKey((value) => value + 1)}
          >
            <RefreshCw size={15} />
          </button>
          <div className={ac('history-range-controls')} id={rangeId} hidden={!rangeOpen}>
            <div className={ac('history-time-range')} aria-label={t('runtime.log_time_range')}>
              <label>
                <span>{t('runtime.start')}</span>
                <div className={ac('history-editable-time')}>
                  <input
                    aria-label={t('runtime.log_start_time')}
                    title={t('runtime.you_can_paste_a_copied_log_timestamp')}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="YYYY-MM-DD HH:mm:ss"
                    value={timeStartDraft}
                    onPaste={pasteTime('start')}
                    onChange={(event) => {
                      setTimeStartDraft(event.target.value)
                      setTimeError('')
                    }}
                  />
                  <CalendarDays size={13} aria-hidden="true" />
                  <input
                    className={ac('history-native-time-picker')}
                    aria-label={t('runtime.choose_log_start_time')}
                    lang={dateLocale}
                    type="datetime-local"
                    step="any"
                    value={startPickerValue}
                    onChange={(event) => {
                      setTimeStartDraft(editableLogTimeValue(event.target.value))
                      setTimeError('')
                    }}
                  />
                </div>
              </label>
              <span className={ac('sequence-separator')} aria-hidden="true">
                –
              </span>
              <label>
                <span>{t('runtime.end')}</span>
                <div className={ac('history-editable-time')}>
                  <input
                    aria-label={t('runtime.log_end_time')}
                    title={t('runtime.you_can_paste_a_copied_log_timestamp')}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="YYYY-MM-DD HH:mm:ss"
                    value={timeEndDraft}
                    onPaste={pasteTime('end')}
                    onChange={(event) => {
                      setTimeEndDraft(event.target.value)
                      setTimeError('')
                    }}
                  />
                  <CalendarDays size={13} aria-hidden="true" />
                  <input
                    className={ac('history-native-time-picker')}
                    aria-label={t('runtime.choose_log_end_time')}
                    lang={dateLocale}
                    type="datetime-local"
                    step="any"
                    min={startPickerValue || undefined}
                    value={endPickerValue}
                    onChange={(event) => {
                      setTimeEndDraft(editableLogTimeValue(event.target.value))
                      setTimeError('')
                    }}
                  />
                </div>
              </label>
            </div>
            <div className={ac('sequence-range')} aria-label={t('runtime.sequence_range')}>
              <label>
                <span>{t('runtime.minimum_sequence')}</span>
                <input
                  aria-label={t('runtime.minimum_sequence')}
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  value={seqStartDraft}
                  onChange={(event) => {
                    setSeqStartDraft(event.target.value)
                    setSequenceError('')
                  }}
                  placeholder="0"
                />
              </label>
              <span className={ac('sequence-separator')} aria-hidden="true">
                –
              </span>
              <label>
                <span>{t('runtime.maximum_sequence')}</span>
                <input
                  aria-label={t('runtime.maximum_sequence')}
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  value={seqEndDraft}
                  onChange={(event) => {
                    setSeqEndDraft(event.target.value)
                    setSequenceError('')
                  }}
                  placeholder={t('runtime.current')}
                />
              </label>
            </div>
            <button className={ac('ghost mini sequence-locate')} type="submit">
              {t('runtime.apply_range')}
            </button>
          </div>
        </form>
      }
    >
      {sequenceError && (
        <NoticeBanner tone="danger" role="alert" className={ac('history-sequence-error')}>
          {sequenceError}
        </NoticeBanner>
      )}
      {timeError && (
        <NoticeBanner tone="danger" role="alert" className={ac('history-sequence-error')}>
          {timeError}
        </NoticeBanner>
      )}
      <div className={ac('history-navigator')}>
        <div className={ac('history-position')}>
          <span className={ac(effectiveCursor ? 'history-marker earlier' : 'history-marker')}>
            <Clock3 size={15} />
          </span>
          <div>
            <b>
              {contextSeq != null
                ? effectiveCursor
                  ? t('runtime.browsing_earlier_from_log_seq', { seq: contextSeq })
                  : t('runtime.located_log_seq', { seq: contextSeq })
                : cursor
                  ? t('runtime.browsing_earlier_records')
                  : activeScope
                    ? t('runtime.log_range_applied')
                    : t('runtime.latest_records')}
            </b>
            <div className={ac('history-detail-line')}>
              <small>
                {contextSeq != null
                  ? t('runtime.the_target_log_is_on_this_page_with_context') + ' · ' + loadedLabel
                  : activeScope
                    ? activeScope + ' · ' + loadedLabel
                    : loadedLabel}
              </small>
              {lifetimeSequenceLabel && (
                <span className={ac('history-sequence-total')}>{lifetimeSequenceLabel}</span>
              )}
            </div>
          </div>
        </div>
        <div className={ac('history-actions')}>
          {contextSeq != null && (
            <Button variant="outline" size="sm" className={ac('ghost mini')} onClick={closeContext}>
              <X size={13} />
              {t('runtime.back_to_filtered_results')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className={ac('ghost mini')}
            disabled={!canShowNewer || loading}
            onClick={showNewer}
          >
            <ChevronRight size={14} />
            {t('runtime.newer')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className={ac('ghost mini')}
            disabled={!hasOlder || loading}
            onClick={showOlder}
          >
            <ChevronLeft size={14} />
            {contextSeq != null ? t('runtime.view_earlier_records') : continuationLabel}
          </Button>
        </div>
      </div>
      {loading && !page ? (
        <Loading error={error} />
      ) : error ? (
        <Loading error={error} />
      ) : (
        <div className={ac('log-table lifecycle-log-table')}>
          <div className={ac('log-head')} aria-hidden="true">
            <b>{t('common.time')}</b>
            <b>{t('runtime.event')}</b>
            <b>{t('runtime.content')}</b>
            <b>{t('runtime.actions')}</b>
          </div>
          {events.length ? (
            events.map((event: Json) => {
              const seq = Number(event.seq)
              const anchored = contextSeq === seq
              const rowOpen = openSeq === seq
              const rowDetail = details[seq]
              const rowDetailError = rowDetailErrors[seq]
              const meta = Object.entries(event.meta || {})
                .map(([key, value]) => key + ': ' + value)
                .join(' · ')
              const preview = terminalText(String(event.preview ?? ''))
              return (
                <article
                  ref={anchored ? anchorRef : undefined}
                  key={String(event.seq) + '-' + event.type}
                  className={ac(
                    [anchored ? 'context-anchor' : '', anchored || rowOpen ? 'open' : '']
                      .filter(Boolean)
                      .join(' '),
                  )}
                >
                  <time title={String(event.ts || '')}>{formatDateTime(event.ts, dateLocale)}</time>
                  <span className={ac('event-type ' + event.type)}>{event.type}</span>
                  <div className={ac('interaction-row-copy')}>
                    <code title={preview}>{preview}</code>
                    {meta && <small>{meta}</small>}
                    {event.bubble && (
                      <a className={ac('bubble-log-link')} href={bubbleHref(event.bubble)}>
                        <Orbit size={12} />
                        {tr('web.hub.view_bubble', {
                          id: event.bubble.bubble_id || event.bubble.id,
                        })}
                        <ExternalLink size={11} />
                      </a>
                    )}
                  </div>
                  {anchored ? (
                    <span className={ac('context-anchor-label')}>{t('runtime.current_log')}</span>
                  ) : (
                    Number.isInteger(seq) && (
                      <div className={ac('interaction-row-actions')}>
                        <button
                          className={ac('ghost mini interaction-detail-toggle')}
                          onClick={() => void toggleDetail(seq)}
                        >
                          {t(rowOpen ? 'common.collapse' : 'common.details')}
                        </button>
                        {filteredResults && (
                          <button
                            className={ac('ghost mini interaction-context-toggle')}
                            onClick={() => openContext(seq)}
                          >
                            {t('runtime.view_context')}
                          </button>
                        )}
                      </div>
                    )
                  )}
                  {anchored && (
                    <div className={ac('interaction-detail')}>
                      {detailError ? (
                        <NoticeBanner tone="danger" role="alert">
                          {detailError}
                        </NoticeBanner>
                      ) : contextDetail ? (
                        <>
                          <CodeSurface
                            text={JSON.stringify(contextDetail.entry, null, 2) ?? ''}
                            label={t('runtime.current_log')}
                          />
                          {contextDetail.truncated && (
                            <small>
                              {t('runtime.this_unusually_large_record_is_truncated_in_the')}
                            </small>
                          )}
                        </>
                      ) : (
                        <div className={ac('bubble-history-loading')}>
                          {t('runtime.loading_log_details')}
                        </div>
                      )}
                    </div>
                  )}
                  {!anchored && rowOpen && (
                    <div className={ac('interaction-detail')}>
                      {rowDetailError ? (
                        <NoticeBanner tone="danger" role="alert">
                          {rowDetailError}
                        </NoticeBanner>
                      ) : rowDetail ? (
                        <>
                          <CodeSurface
                            text={JSON.stringify(rowDetail.entry, null, 2) ?? ''}
                            label={t('common.details')}
                          />
                          {rowDetail.truncated && (
                            <small>
                              {t('runtime.this_unusually_large_record_is_truncated_in_the')}
                            </small>
                          )}
                        </>
                      ) : (
                        <div className={ac('bubble-history-loading')}>
                          {t('runtime.loading_log_details')}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              )
            })
          ) : (
            <div className={ac('history-empty')}>
              <Empty text={emptyHistoryText} />
            </div>
          )}
        </div>
      )}
    </Panel>
  )
}
