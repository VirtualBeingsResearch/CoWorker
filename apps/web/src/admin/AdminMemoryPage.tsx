import { MemoryMigrationPanel } from './MemoryMigrationPanel'
import { ac } from './adminStyles'
import { useFollowTail } from '../hooks/useFollowTail'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import {
  Tag,
  Button,
  CodeSurface,
  DisclosureRow,
  Input,
  Popover,
  ProgressBar,
  SearchField,
  Textarea,
} from '@coworker/ui/primitives'
import { NoticeBanner, Pagination, useConfirm } from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
import { useState, useEffect, useRef, type FormEvent, useMemo, useCallback } from 'react'
import { replaceAdminHistory } from './adminHistory'
import {
  MessagesSquare,
  Orbit,
  Brain,
  Wrench,
  ShieldCheck,
  RefreshCw,
  Plus,
  Fingerprint,
  Trash2,
  FileText,
  ArchiveRestore,
  Activity,
  RotateCcw,
  CircleGauge,
  Search,
  X,
  ChevronRight,
  SlidersHorizontal,
  Pencil,
  ChevronDown,
} from 'lucide-react'
import type { Json } from './settings/types'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import { useChannelDisplayNameMap } from '../runtime/channelMeta'
import { isTargetBubbleRecord } from './interactionNavigation'
import { mergeBubbleSnapshot, mergeBubbleEvent, bubbleTokenTotal } from './bubbleEvents'
import { type BubbleStreamStatus, useBubbleEventStream } from '../hooks/useBubbleEventStream'
import type { BubbleLifecycleEvent } from '../api/types'
import { spriteIsPromotable } from './sprites'
import { useAdminSubject, SubjectPill, SubjectContextBar, withSpriteQuery } from './SubjectBar'
import { useUrlTab, TabBar, useLoad, api, Loading, Panel, Empty } from './primitives'
import { HubTabs, usePageChrome } from './pageChrome'
import type { TimestampValue } from '../lib/dateTime'
import { useDateTime } from '../lib/DateTimeContext'
import { readAdminToken } from '../lib/adminToken'
import { DangerAction } from './AdminMaintenance'
import { safeLocationParam } from './adminPageParams'

function thoughtScopeFromLocation(): 'bubbles' | 'subconscious' {
  return new URLSearchParams(window.location.search).get('thought_scope') === 'subconscious'
    ? 'subconscious'
    : 'bubbles'
}

function bubbleIdFromLocation(): string {
  return safeLocationParam('bubble_id', /^bbl_[A-Za-z0-9_-]{1,160}$/)
}

const MEMORY_TABS = ['short', 'long', 'thoughts'] as const

export function MemoryCenter({
  coworkerName,
  confirmationName,
}: {
  coworkerName: string
  confirmationName: string
}) {
  const { t } = useAdminI18n()
  const subject = useAdminSubject(coworkerName)
  const [tab, selectTab] = useUrlTab<'short' | 'long' | 'thoughts'>(
    'memory_tab',
    MEMORY_TABS,
    'short',
    (url) => {
      if (url.searchParams.get('memory_tab') !== 'thoughts') {
        url.searchParams.delete('thought_scope')
        url.searchParams.delete('bubble_id')
      }
    },
  )
  const activeName = subject.subjectName || coworkerName
  const status = subject.selectedSprite?.manifest.status || ''
  // The shell renders these slots around the page: tabs under the topbar, the
  // sprite guardrail while a sprite (never the main line) is in view.
  const tabs = (
    <HubTabs
      label={t('memory.memory_center_views')}
      value={tab}
      onChange={selectTab}
      items={[
        { id: 'short', label: t('memory.short_term_memory') },
        { id: 'long', label: t('common.long_term_memory') },
        { id: 'thoughts', label: t('web.hub.bubbles') },
      ]}
    />
  )
  const guard = useMemo(
    () =>
      subject.subjectId && !subject.unavailable ? <SubjectPill subject={subject} /> : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SubjectPill renders from subjectId/subjectName/selectedSprite.status/setSubjectId; deps stay primitive so the chrome only republishes when those change
    [subject.subjectId, subject.subjectName, status, subject.unavailable],
  )
  const banner = useMemo(
    () =>
      subject.subjectId && !subject.unavailable ? (
        <SubjectContextBar subject={subject} />
      ) : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SubjectContextBar renders from subjectId/subjectName/setSubjectId; deps stay primitive so the chrome only republishes when those change
    [subject.subjectId, subject.subjectName, subject.unavailable],
  )
  // Deps stay primitive: the chrome nodes are rebuilt above on every render but
  // only republished when one of these values actually changes.
  usePageChrome(
    {
      tabs: subject.unavailable ? undefined : tabs,
      description: t('common.short_term_context_long_term_recall_and'),
      subject: guard,
      banner,
    },
    [tab, subject.unavailable, subject.subjectId, subject.subjectName, status],
  )
  return (
    <>
      {subject.unavailable && (
        <NoticeBanner tone="danger" role="alert">
          {t('web.hub.sprite_unavailable')}
        </NoticeBanner>
      )}
      {!subject.unavailable &&
        (tab === 'short' ? (
          <ShortTermMemoryView
            key={subject.subjectId || 'main'}
            coworkerName={activeName}
            confirmationName={confirmationName}
            spriteId={subject.subjectId}
            archived={subject.archived}
          />
        ) : tab === 'long' ? (
          <div className={ac('page-stack memory-standalone')}>
            <Memories
              key={subject.subjectId || 'main'}
              spriteId={subject.subjectId}
              subjectName={activeName}
            />
            <MemoryMigrationPanel
              confirmationName={confirmationName}
              spriteId={subject.subjectId}
            />
          </div>
        ) : (
          <div className={ac('page-stack memory-standalone')}>
            <Bubbles
              key={subject.subjectId || 'main'}
              coworkerName={activeName}
              spriteId={subject.subjectId}
              archived={subject.archived}
            />
          </div>
        ))}
    </>
  )
}

const MEMORY_ROLE: Record<string, string> = {
  user: 'memory.messages',
  assistant: 'common.coworker',
  system: 'memory.system',
  tool: 'common.tool_result',
}

const MESSAGE_FILTERS = [
  { id: 'all', label: 'common.all' },
  { id: 'user', label: 'memory.messages' },
  { id: 'assistant', label: 'common.coworker' },
  { id: 'tool', label: 'memory.tools' },
] as const

type MessageFilter = (typeof MESSAGE_FILTERS)[number]['id']

/**
 * Non-channel system sources only: live channels resolve through
 * `useChannelDisplayNameMap` (descriptor displayName / channelMeta label), so
 * no channel names are hard-coded here.
 */
const MEMORY_SOURCE: Record<string, string> = {
  file: 'memory.file_delivery',
  rest: 'REST API',
  websocket: 'WebSocket',
  codex: 'Codex',
  bubble: 'memory.bubble',
  alarm: 'memory.trigger_reminder',
  main: 'common.primary',
  sprite: 'common.sprite',
  code_job: 'memory.code_task',
  task_reminder: 'common.task_reminder',
  system: 'memory.system',
  并行思考: 'memory.parallel_thinking',
  system_recovery: 'memory.system_recovery',
  system_error: 'memory.system_error',
  skill_warning: 'memory.skill_reminder',
  tick: 'memory.autonomous_loop',
  model_switch: 'memory.model_switch',
  auto_recall: 'common.automatic_recall',
  compress_memory: 'common.memory_compression',
  sleep_interrupt: 'memory.wake_message',
}

function memorySourceName(
  source: unknown,
  displayNameMap: ReadonlyMap<string, string> | undefined,
  t: TranslateFn,
) {
  const names = String(source || '')
    .split(' + ')
    .map((item) => {
      const display = displayNameMap?.get(item)
      if (display) return display
      const fallback = MEMORY_SOURCE[item]
      return fallback ? t(fallback) : ''
    })
    .filter(Boolean)
  return names.length ? names.join(' + ') : t('memory.messages')
}

function memoryContentText(content: unknown, t: TranslateFn) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return String(block)
      const item = block as Json
      const kind = String(item.type || t('memory.structured_content'))
      if (['text', 'input_text', 'output_text'].includes(kind)) return String(item.text ?? '')
      const filename = item.filename || item._filename || item.name
      return '[' + kind + (filename ? ' · ' + filename : '') + ']'
    })
    .join('\n')
}

function memoryDetailText(value: unknown, t: TranslateFn) {
  if (Array.isArray(value)) return memoryContentText(value, t)
  if (value && typeof value === 'object') return JSON.stringify(value, null, 2)
  return String(value ?? '')
}

function memoryImageBlocks(content: unknown): Json[] {
  if (!Array.isArray(content)) return []
  return content.filter((block): block is Json =>
    Boolean(
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as Json).type === 'image' &&
      typeof (block as Json).preview_url === 'string',
    ),
  )
}

function MemoryImagePreview({ image }: { image: Json }) {
  const { t } = useAdminI18n()
  const [source, setSource] = useState('')
  const [failed, setFailed] = useState(false)
  const url = String(image.preview_url || '')
  const filename = String(image.filename || t('memory.image'))
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl = ''
    setSource('')
    setFailed(false)
    void fetch(url, {
      headers: { Authorization: `Bearer ${readAdminToken()}` },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status))
        objectUrl = URL.createObjectURL(await response.blob())
        if (!controller.signal.aborted) setSource(objectUrl)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url])
  return (
    <figure className={ac('memory-image-preview')}>
      {source ? (
        <a href={source} target="_blank" rel="noreferrer">
          <img src={source} alt={filename} loading="lazy" />
        </a>
      ) : (
        <div className={ac(failed ? 'failed' : '')}>
          {t(failed ? 'memory.failed_to_load' : 'memory.loading')}
        </div>
      )}
      <figcaption>{filename}</figcaption>
    </figure>
  )
}

function MemoryImageGallery({ content }: { content: unknown }) {
  const images = memoryImageBlocks(content)
  return images.length ? (
    <div className={ac('memory-image-gallery')}>
      {images.map((image, index) => (
        <MemoryImagePreview image={image} key={String(image.preview_url) + '-' + index} />
      ))}
    </div>
  ) : null
}

function memoryPreview(message: Json, t: TranslateFn) {
  const toolCalls = message.tool_calls || []
  const fallback = toolCalls.length
    ? t('memory.calls_names', {
        names: toolCalls.map((call: Json) => call.name).join(t('common.msg')),
      })
    : t('memory.no_preview_available')
  return (
    memoryContentText(message.content, t).trim() ||
    String(message.reasoning_content || '').trim() ||
    fallback
  ).replace(/\s+/g, ' ')
}

function formatRequestDuration(durationMs: unknown, t: TranslateFn) {
  const milliseconds = Number(durationMs)
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return ''
  if (milliseconds < 1_000)
    return t('common.milliseconds_ms', { milliseconds: Math.round(milliseconds) })
  const seconds = milliseconds / 1_000
  return t('common.seconds_sec', {
    seconds: seconds < 10 ? seconds.toFixed(1) : Math.round(seconds),
  })
}

function MemoryMessage({
  message,
  index,
  defaultOpen = false,
  coworkerName = '',
}: {
  message: Json
  index: number
  defaultOpen?: boolean
  coworkerName?: string
}) {
  const dateTime = useDateTime()
  const { formatDateTime, formatTime } = dateTime
  const { t } = useAdminI18n()
  const displayNameMap = useChannelDisplayNameMap()
  const [open, setOpen] = useState(defaultOpen)
  const role =
    message.role === 'assistant' && coworkerName && coworkerName.toLowerCase() !== 'coworker'
      ? coworkerName
      : message.role === 'user'
        ? memorySourceName(message.source, displayNameMap, t)
        : t(MEMORY_ROLE[message.role] || message.role)
  const requestMetrics =
    message.role === 'assistant' && message.usage
      ? [
          t('memory.input_input_output_output_cached_cached_tokens', {
            input: Number(message.usage.input_tokens || 0).toLocaleString(),
            output: Number(message.usage.output_tokens || 0).toLocaleString(),
            cached: Number(message.usage.cached_tokens || 0).toLocaleString(),
          }),
          message.duration_ms == null
            ? ''
            : t('memory.duration_elapsed', {
                duration: formatRequestDuration(message.duration_ms, t),
              }),
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  const summaryState = message.pin_id
    ? t('memory.pinned')
    : message.tool_calls?.length
      ? t('memory.count_tool_calls', { count: message.tool_calls.length })
      : message.stop_reason || ''
  const ordinal = message.index == null || message.index === '' ? index + 1 : Number(message.index)
  const body = memoryContentText(message.content, t)
  return (
    <DisclosureRow
      className={ac('hub-message role-' + message.role)}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      summary={
        <>
          <span className={ac('hub-message-seq')}>
            #{String(Number.isFinite(ordinal) ? ordinal : index + 1).padStart(3, '0')}
          </span>
          <span className={ac('hub-message-channel ' + message.role)}>{role}</span>
          <time className={ac('hub-message-time')} title={formatDateTime(message.timestamp)}>
            {formatTime(message.timestamp, [], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            })}
          </time>
          <span className={ac('hub-message-meta')}>
            {summaryState && <em>{summaryState}</em>}
            {requestMetrics && <span className={ac('hub-message-usage')}>{requestMetrics}</span>}
          </span>
          <ChevronRight className={ac('hub-message-chevron')} size={14} aria-hidden="true" />
          <span className={ac('hub-message-preview')}>{memoryPreview(message, t)}</span>
        </>
      }
    >
      <div className={ac('hub-message-body')}>
        {message.reasoning_content && (
          <section className={ac('hub-thinking')}>
            <b>
              <Brain size={12} />
              {t('memory.reasoning')}
            </b>
            <pre>{message.reasoning_content}</pre>
          </section>
        )}
        {message.tool_calls?.length > 0 && (
          <section className={ac('hub-tool-section')}>
            <b>
              <Wrench size={12} />
              {t('common.tool_calls')}
            </b>
            <div className={ac('hub-tools')}>
              {message.tool_calls.map((call: Json) => (
                <DisclosureRow
                  className={ac('tool-exchange')}
                  key={call.id || call.name}
                  open
                  summary={
                    <>
                      <span>
                        <Wrench size={11} />
                        {call.name}
                      </span>
                      <small>
                        {'result' in call ? t('memory.returned') : t('memory.awaiting_result')}
                      </small>
                    </>
                  }
                >
                  <div>
                    <label>{t('memory.arguments')}</label>
                    <CodeSurface
                      label={t('memory.arguments')}
                      text={memoryDetailText(call.arguments, t)}
                    />
                    <label>{t('common.result')}</label>
                    <CodeSurface
                      label={t('common.result')}
                      text={
                        'result' in call
                          ? memoryDetailText(call.result, t)
                          : t('memory.no_result_yet')
                      }
                    />
                    {open && <MemoryImageGallery content={call.result} />}
                  </div>
                </DisclosureRow>
              ))}
            </div>
          </section>
        )}
        {body.trim() && <pre className={ac('hub-message-content')}>{body}</pre>}
        {open && <MemoryImageGallery content={message.content} />}
        {message.recalled_memory_ids?.length > 0 && (
          <p>
            {t('memory.recalled_long_term_memories')} {message.recalled_memory_ids.join(' · ')}
          </p>
        )}
        {message.tool_call_id && (
          <p>
            {t('memory.tool_call_id')} {message.tool_call_id}
          </p>
        )}
      </div>
    </DisclosureRow>
  )
}

const TREE_SPAN_FORMAT: Intl.DateTimeFormatOptions = {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
}

function memorySpan(
  start: TimestampValue,
  end: TimestampValue,
  dt: ReturnType<typeof useDateTime>,
) {
  const { formatDate, formatDateTime, formatTime } = dt
  const startText = formatDateTime(start, [], TREE_SPAN_FORMAT)
  const endText =
    formatDate(start) === formatDate(end)
      ? formatTime(end, [], { hour: '2-digit', minute: '2-digit' })
      : formatDateTime(end, [], TREE_SPAN_FORMAT)
  return `${startText} → ${endText}`
}

function MemoryTreeNode({ node, depth = 0 }: { node: Json; depth?: number }) {
  const dateTime = useDateTime()
  const { t } = useAdminI18n()
  const children = node.children || []
  const level = Number(node.level)
  const messageCount = Number(node.msg_count)
  const tokenEstimate = Number(node.token_estimate)
  const meta = [
    Number.isFinite(messageCount) ? t('common.count_messages', { count: messageCount }) : '',
    Number.isFinite(tokenEstimate) ? `${tokenEstimate.toLocaleString()} token` : '',
    Number.isFinite(tokenEstimate)
      ? node.token_count_source === 'exact'
        ? t('memory.exact_summary_count')
        : t('memory.estimated_summary_count')
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <details
      className={ac('hub-tree-node')}
      style={{ '--indent': Math.min(depth, 3) * 14 + 'px' } as React.CSSProperties}
    >
      <summary>
        <span className={ac('hub-tree-level')}>
          L{Number.isFinite(level) && level > 0 ? level : 1}
        </span>
        <span className={ac('hub-tree-copy')}>
          <b>{memorySpan(node.t_start, node.t_end, dateTime)}</b>
          {meta && <small>{meta}</small>}
          {node.summary && <p className={ac('hub-tree-preview')}>{node.summary}</p>}
        </span>
        <Tag shape="pill" tone={node.raw_available ? 'success' : 'neutral'} dot>
          {node.raw_available ? t('memory.raw_text_available') : t('memory.summary_only')}
        </Tag>
      </summary>
      {children.length > 0 && (
        <div className={ac('hub-tree-detail')}>
          <div className={ac('hub-tree-children')}>
            {children.map((child: Json, childIndex: number) => (
              <MemoryTreeNode
                node={child}
                depth={depth + 1}
                key={child.t_start + '-' + child.level + '-' + childIndex}
              />
            ))}
          </div>
        </div>
      )}
    </details>
  )
}

/** Tokens held by the compressed spine: every node's own summary estimate. */
function treeTokenEstimate(nodes: Json[] | undefined): number {
  return (nodes || []).reduce(
    (total, node) =>
      total + Math.max(0, Number(node?.token_estimate) || 0) + treeTokenEstimate(node?.children),
    0,
  )
}

/** Pinned context has no token count in the API; estimate from its text. */
function pinnedTokenEstimate(items: Json[] | undefined): number {
  return (items || []).reduce(
    (total, item) => total + Math.ceil(String(item?.content || '').length / 4),
    0,
  )
}

function formatTokenEstimate(tokens: number): string {
  const value = Math.max(0, Number(tokens) || 0)
  return value >= 1000 ? `${(value / 1000).toFixed(1)}K` : value.toLocaleString()
}

function ShortTermMemoryView({
  coworkerName,
  confirmationName,
  spriteId = '',
  archived = false,
}: {
  coworkerName: string
  confirmationName: string
  spriteId?: string
  archived?: boolean
}) {
  const dateTime = useDateTime()
  const { formatDateTime, formatTime } = dateTime
  const { t } = useAdminI18n()
  const { data, error, loading, reload, setData } = useLoad(
    () => api<Json>(withSpriteQuery('/api/admin/memory/short-term', spriteId)),
    [spriteId],
  )
  const request = useConfirm()
  const [maxLeaves, setMaxLeaves] = useState(64)
  const [pinDraft, setPinDraft] = useState({ label: '', content: '' })
  const [pinSaving, setPinSaving] = useState(false)
  const [pinError, setPinError] = useState('')
  const [pinMessage, setPinMessage] = useState('')
  const [actionError, setActionError] = useState('')
  const [actionMessage, setActionMessage] = useState('')
  const [rail, setRail] = useState<'tree' | 'pinned'>('tree')
  const displayNameMap = useChannelDisplayNameMap()
  const [messageQuery, setMessageQuery] = useState('')
  const [messageFilter, setMessageFilter] = useState<MessageFilter>('all')
  const { tailRef, onTailScroll } = useFollowTail(data?.messages)
  const readOnly = Boolean(archived || data?.archived)
  useEffect(() => {
    if (readOnly) return
    // 实时观察：挂载期间用轻量端点高频刷新当前消息尾部；完整快照在进入页面/手动刷新时拉取。
    const timer = window.setInterval(
      () => {
        void api<Json>(withSpriteQuery('/api/admin/memory/short-term/messages', spriteId))
          .then((tail) =>
            setData((current) => (current ? { ...current, messages: tail.messages } : current)),
          )
          .catch(() => undefined)
      },
      data?.backfill?.running ? 1500 : 2000,
    )
    return () => window.clearInterval(timer)
  }, [data?.backfill?.running, readOnly, setData, spriteId])
  if (loading || !data) return <Loading error={error} />
  const water = data.token_watermark
  const ratio = Math.max(0, Number(water.ratio || 0))
  const percent = Math.round(ratio * 100)
  const measured = water.measured_at
    ? formatDateTime(water.measured_at)
    : t('memory.current_reading')
  const capacity = Math.max(1, Number(water.capacity) || 1)
  const measuredTokens = Math.max(0, Number(water.tokens) || 0)
  const spineTokens = treeTokenEstimate(data.tree.nodes)
  const pinnedTokens = pinnedTokenEstimate(data.pinned_items)
  const recentTokens = Math.max(0, Number(water.estimated_short_term_tokens) || 0)
  const treeCount = Number(data.stats.tree_node_count) || data.tree.nodes.length
  const pinnedCount = data.pinned_items.length
  const messageCount = Number(data.stats.message_count) || data.messages.length
  const segment = (tokens: number) => Math.max(0, Math.min(100, (tokens / capacity) * 100)) + '%'
  const messages: Json[] = data.messages || []
  const needle = messageQuery.trim().toLowerCase()
  const visibleMessages = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => messageFilter === 'all' || message.role === messageFilter)
    .filter(
      ({ message }) =>
        !needle ||
        [
          memoryContentText(message.content, t),
          String(message.reasoning_content || ''),
          String(message.role || ''),
          memorySourceName(message.source, displayNameMap, t),
          memoryPreview(message, t),
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle),
    )
  const startBackfill = async () => {
    setActionError('')
    setActionMessage('')
    try {
      await api(
        withSpriteQuery(
          '/api/admin/memory/backfill?max_leaves=' + Math.max(1, Math.min(512, maxLeaves)),
          spriteId,
        ),
        { method: 'POST' },
      )
      setActionMessage(t('memory.memory_tree_backfill_started'))
      await reload()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('memory.could_not_start_backfill'))
    }
  }
  const addPin = async (event: FormEvent) => {
    event.preventDefault()
    setPinError('')
    setPinMessage('')
    setPinSaving(true)
    try {
      await api(withSpriteQuery('/api/admin/memory/pinned', spriteId), {
        method: 'POST',
        body: JSON.stringify(pinDraft),
      })
      setPinDraft({ label: '', content: '' })
      setPinMessage(t('memory.pinned_context_added'))
      await reload()
    } catch (error) {
      setPinError(error instanceof Error ? error.message : t('memory.could_not_add_pinned_context'))
    } finally {
      setPinSaving(false)
    }
  }
  const removePin = (item: Json) => {
    void (async () => {
      const ok = await request({
        title: t('memory.delete_pinned_context_label_2', { label: item.label }),
        tone: 'danger',
        confirmLabel: t('common.delete'),
      })
      if (!ok) return
      setPinError('')
      setPinMessage('')
      try {
        await api(
          withSpriteQuery('/api/admin/memory/pinned/' + encodeURIComponent(item.pin_id), spriteId),
          { method: 'DELETE' },
        )
        setPinMessage(t('memory.pinned_context_deleted'))
        await reload()
      } catch (error) {
        setPinError(
          error instanceof Error ? error.message : t('memory.could_not_delete_pinned_context'),
        )
      }
    })()
  }
  return (
    <div className={ac('hub-memory')}>
      {readOnly && (
        <div className={ac('hub-memory-notice')}>
          <NoticeBanner tone="info" role="status">
            <span>{t('memory.this_sprite_is_archived_the_following_is_a_read')}</span>
          </NoticeBanner>
        </div>
      )}
      <section className={ac('hub-memory-band')} aria-label={t('memory.context_level')}>
        <div className={ac('hub-memory-band-head')}>
          <div className={ac('hub-memory-reading')}>
            <b className={ac('hub-memory-percent')}>{percent}%</b>
            <span className={ac('hub-memory-tokens')}>
              <b>{measuredTokens.toLocaleString()}</b>
              {' / '}
              {Number(water.capacity).toLocaleString()} Token
            </span>
            <Tag shape="pill" tone={water.source === 'provider' ? 'success' : 'neutral'} dot>
              {water.source === 'provider'
                ? t('memory.exact_provider_value')
                : t('memory.local_estimate')}
            </Tag>
          </div>
          <div className={ac('hub-memory-facts')}>
            <span className={ac('hub-memory-model')} title={measured}>
              {t('memory.sampled_model')}{' '}
              <b>
                {[water.provider, water.model].filter(Boolean).join('/') ||
                  t('common.follow_primary')}
              </b>
              {' · '}
              {formatTime(water.measured_at, [], { hour: '2-digit', minute: '2-digit' })}
            </span>
            <button
              type="button"
              className={ac('hub-icon-button')}
              onClick={() => void reload()}
              title={t('memory.refresh_short_term_memory')}
              aria-label={t('memory.refresh_short_term_memory')}
            >
              <RefreshCw size={15} />
            </button>
            {!readOnly && (
              <Popover
                label={t('memory.memory_maintenance')}
                minWidth={480}
                content={
                  <div className={ac('memory-maintenance-popover')}>
                    <p>{t('memory.compression_calls_a_model_backfill_rebuilds_the')}</p>
                    {(actionError || actionMessage) && (
                      <NoticeBanner
                        tone={noticeTone(actionError ? 'error' : 'success')}
                        role={actionError ? 'alert' : 'status'}
                      >
                        {actionError || actionMessage}
                      </NoticeBanner>
                    )}
                    <div className={ac('danger-list memory-maintenance')}>
                      <DangerAction
                        title="memory.compress_all_short_term_memory"
                        description="memory.compress_short_term_description"
                        button="memory.start_compression"
                        confirmationName={confirmationName}
                        onConfirm={async () => {
                          await api(withSpriteQuery('/api/admin/memory/compress', spriteId), {
                            method: 'POST',
                            body: JSON.stringify({ confirm_name: confirmationName }),
                          })
                          await reload()
                        }}
                      />
                      <article className={ac('danger-card mild')}>
                        <ArchiveRestore size={20} />
                        <div>
                          <b>{t('memory.backfill_memory_tree')}</b>
                          <p>
                            {data.backfill.running
                              ? t('memory.rebuilding_done_total', {
                                  done: data.backfill.done,
                                  total: data.backfill.total || '—',
                                })
                              : t('memory.rebuild_the_multi_scale_memory_tree_from')}
                          </p>
                        </div>
                        <input
                          className={ac('tiny-input')}
                          aria-label={t('memory.maximum_leaves_to_backfill')}
                          type="number"
                          min="1"
                          max="512"
                          value={maxLeaves}
                          onChange={(event) => setMaxLeaves(Number(event.target.value))}
                        />
                        <Button
                          variant="outline"
                          className={ac('ghost')}
                          disabled={data.backfill.running}
                          onClick={() => void startBackfill()}
                        >
                          {data.backfill.running
                            ? t('memory.backfilling')
                            : t('memory.start_backfill')}
                        </Button>
                      </article>
                    </div>
                  </div>
                }
              >
                {(trigger) => (
                  <button {...trigger} type="button" className={ac('hub-maintenance-trigger')}>
                    <ArchiveRestore size={14} />
                    <span>{t('memory.memory_maintenance')}</span>
                    <ChevronDown size={13} />
                  </button>
                )}
              </Popover>
            )}
          </div>
        </div>
        <div className={ac('hub-memory-bar')} aria-hidden="true">
          <i className={ac('pinned')} style={{ width: segment(pinnedTokens) }} />
          <i className={ac('spine')} style={{ width: segment(spineTokens) }} />
          <i className={ac('recent')} style={{ width: segment(recentTokens) }} />
        </div>
        <ul className={ac('hub-memory-legend')}>
          <li>
            <i className={ac('pinned')} aria-hidden="true" />
            {t('memory.pinned_context')} <b>{formatTokenEstimate(pinnedTokens)}</b>{' '}
            <small>({t('memory.count_items', { count: pinnedCount })})</small>
          </li>
          <li>
            <i className={ac('spine')} aria-hidden="true" />
            {t('memory.memory_spine')} <b>{formatTokenEstimate(spineTokens)}</b>{' '}
            <small>({t('memory.count_nodes', { count: treeCount })})</small>
          </li>
          <li>
            <i className={ac('recent')} aria-hidden="true" />
            {t('memory.recent_messages')} <b>{formatTokenEstimate(recentTokens)}</b>{' '}
            <small>({t('memory.count_messages', { count: messageCount })})</small>
          </li>
        </ul>
      </section>

      <div className={ac('hub-memory-split')}>
        <div className={ac('hub-memory-rail')}>
          <TabBar
            className={ac('hub-memory-switch')}
            label={t('memory.short_term_memory_sections')}
            value={rail}
            onChange={setRail}
            items={[
              { id: 'tree', label: t('memory.memory_spine') + ' (' + treeCount + ')' },
              { id: 'pinned', label: t('memory.pinned_context') + ' (' + pinnedCount + ')' },
            ]}
          />
          {rail === 'tree' ? (
            <div className={ac('hub-tree')}>
              {data.tree.nodes.length ? (
                data.tree.nodes.map((node: Json, treeIndex: number) => (
                  <MemoryTreeNode
                    node={node}
                    key={node.t_start + '-' + node.level + '-' + treeIndex}
                  />
                ))
              ) : (
                <Empty text="memory.the_memory_tree_is_empty_context_compression" />
              )}
            </div>
          ) : (
            <div className={ac('hub-pins')}>
              {(pinError || pinMessage) && (
                <NoticeBanner
                  tone={noticeTone(pinError ? 'error' : 'success')}
                  role={pinError ? 'alert' : 'status'}
                >
                  {pinError || pinMessage}
                </NoticeBanner>
              )}
              {!readOnly && (
                <form className={ac('hub-pin-form')} onSubmit={addPin}>
                  <Input
                    required
                    maxLength={80}
                    aria-label={t('memory.pinned_item_title')}
                    value={pinDraft.label}
                    onChange={(event) => setPinDraft({ ...pinDraft, label: event.target.value })}
                    placeholder={t('memory.title_for_example_project_conventions')}
                  />
                  <Textarea
                    required
                    aria-label={t('memory.pinned_item_content')}
                    value={pinDraft.content}
                    onChange={(event) => setPinDraft({ ...pinDraft, content: event.target.value })}
                    placeholder={t('memory.content_that_should_always_stay_in_context')}
                  />
                  <Button
                    variant="primary"
                    type="submit"
                    className={ac('primary')}
                    disabled={pinSaving}
                  >
                    <Plus size={14} />
                    {pinSaving ? t('memory.adding') : t('memory.add_pinned_item')}
                  </Button>
                </form>
              )}
              <div className={ac('hub-pin-list')}>
                {data.pinned_items.length ? (
                  data.pinned_items.map((item: Json, pinIndex: number) => {
                    const pinId = String(item.pin_id || item.id || pinIndex)
                    const pinLabel = String(item.label || item.title || '')
                    return (
                      <DisclosureRow
                        className={ac('hub-pin')}
                        key={pinId}
                        summary={
                          <>
                            <Fingerprint size={15} />
                            <span>
                              <b>{pinLabel}</b>
                              <small>
                                {pinId}
                                {' · '}
                                {formatDateTime(item.created_at)}
                              </small>
                            </span>
                            {!readOnly && (
                              <button
                                type="button"
                                className={ac('hub-icon-button pin-delete')}
                                title={t('memory.delete_pinned_context')}
                                aria-label={t('memory.delete_pinned_context_label', {
                                  label: pinLabel,
                                })}
                                onClick={(event) => {
                                  event.preventDefault()
                                  void removePin({ ...item, pin_id: pinId, label: pinLabel })
                                }}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </>
                        }
                      >
                        <pre>{item.content}</pre>
                        {item.file_path && (
                          <p>
                            <FileText size={12} />
                            {t('memory.linked_file')} {item.file_path}
                          </p>
                        )}
                      </DisclosureRow>
                    )
                  })
                ) : (
                  <Empty
                    text={
                      readOnly
                        ? 'memory.this_sprite_has_no_pinned_context'
                        : 'memory.there_is_no_pinned_context_yet_add_one_above'
                    }
                  />
                )}
              </div>
              <p className={ac('hub-rail-note')}>
                {t('memory.pinned_items_are_re_injected_into_the_context')}
              </p>
            </div>
          )}
        </div>

        <div className={ac('hub-memory-stream')}>
          <header
            className={ac('hub-stream-head')}
            title={
              spriteId
                ? t('memory.these_messages_enter_this_sprites_next_turn_in')
                : t('memory.these_messages_enter_the_next_primary_thought')
            }
          >
            <div className={ac('hub-stream-title')}>
              <h2>{t('memory.current_message_tail')}</h2>
              <Tag shape="pill" tone={'success'} dot>
                {t('memory.live_sync')}
              </Tag>
            </div>
            <div className={ac('hub-stream-tools')}>
              <SearchField
                className={ac('hub-stream-search')}
                aria-label={t('memory.filter_messages')}
                value={messageQuery}
                onChange={setMessageQuery}
                placeholder={t('memory.filter_messages_2')}
                decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
              />
              <div
                className={ac('hub-stream-chips')}
                role="group"
                aria-label={t('memory.message_type')}
              >
                {MESSAGE_FILTERS.map((filter) => (
                  <button
                    key={filter.id}
                    type="button"
                    className={ac(messageFilter === filter.id ? 'active' : '')}
                    aria-pressed={messageFilter === filter.id}
                    onClick={() => setMessageFilter(filter.id)}
                  >
                    {t(filter.label)}
                  </button>
                ))}
              </div>
            </div>
          </header>
          <div className={ac('hub-message-list')} ref={tailRef} onScroll={onTailScroll}>
            {visibleMessages.length ? (
              visibleMessages.map(({ message, index }) => (
                <MemoryMessage
                  message={message}
                  index={index}
                  defaultOpen={index >= messages.length - 3}
                  coworkerName={coworkerName}
                  key={String(message.timestamp) + '-' + String(message.index)}
                />
              ))
            ) : (
              <Empty
                text={
                  messages.length
                    ? 'memory.no_short_term_messages_match_the_current_filters'
                    : 'memory.there_are_no_short_term_messages_yet_new_input'
                }
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

const BUBBLE_WORKSPACE_LABELS: Record<string, string> = {
  shared: 'memory.shared_workspace',
  worktree: 'memory.isolated_worktree',
  tempdir: 'memory.temporary_workspace',
}

function bubbleActivityLabel(activity: unknown, t: TranslateFn): string {
  const value = String(activity || 'idle')
  if (value === 'idle') return t('memory.idle')
  if (value === 'thinking') return t('common.thinking')
  if (value === 'summarizing') return t('memory.compacting_context')
  if (value === 'waiting') return t('common.waiting_for_input')
  if (value.startsWith('tool:'))
    return t('memory.using_tool', { tool: value.slice('tool:'.length) })
  return value
}

function bubbleStreamLabel(status: BubbleStreamStatus, t: TranslateFn): string {
  if (status === 'live') return t('memory.live')
  if (status === 'reconnecting') return t('memory.reconnecting')
  return t('memory.connecting')
}

function Bubbles({
  coworkerName,
  spriteId = '',
  archived = false,
}: {
  coworkerName: string
  spriteId?: string
  archived?: boolean
}) {
  const { t } = useAdminI18n()
  const [scope, setScope] = useState<'bubbles' | 'subconscious'>(thoughtScopeFromLocation)
  const [targetBubbleId, setTargetBubbleId] = useState(bubbleIdFromLocation)
  const basePath = scope === 'bubbles' ? '/api/admin/bubbles' : '/api/admin/subconscious'
  const targetQuery = targetBubbleId ? '&bubble_id=' + encodeURIComponent(targetBubbleId) : ''
  const { data, error, loading, reload, setData } = useLoad(
    () => api<Json>(withSpriteQuery(basePath + '?limit=50' + targetQuery, spriteId)),
    [scope, targetBubbleId, spriteId],
  )
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState('')
  useEffect(() => setMoreError(''), [scope, spriteId])
  const streamStatus = useBubbleEventStream({
    scope,
    bubbleId: targetBubbleId,
    spriteId,
    onSnapshot: (bubbles) =>
      setData((current) =>
        current
          ? { ...current, bubbles: mergeBubbleSnapshot(current.bubbles || [], bubbles, scope) }
          : current,
      ),
    onEvent: (event: BubbleLifecycleEvent) =>
      setData((current) =>
        current
          ? { ...current, bubbles: mergeBubbleEvent(current.bubbles || [], event, scope) }
          : current,
      ),
    onReconnect: () => {
      void reload()
    },
  })
  const selectScope = (next: 'bubbles' | 'subconscious') => {
    const url = new URL(window.location.href)
    if (next === 'bubbles') url.searchParams.delete('thought_scope')
    else url.searchParams.set('thought_scope', next)
    url.searchParams.delete('bubble_id')
    replaceAdminHistory(`${url.pathname}${url.search}${url.hash}`)
    setTargetBubbleId('')
    setScope(next)
  }
  useEffect(() => {
    const sync = () => {
      setScope(thoughtScopeFromLocation())
      setTargetBubbleId(bubbleIdFromLocation())
    }
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])
  if (loading || !data) return <Loading error={error} />
  const loadMore = async () => {
    setLoadingMore(true)
    setMoreError('')
    try {
      const next = await api<Json>(
        withSpriteQuery(basePath + '?limit=50&offset=' + data.bubbles.length, spriteId),
      )
      setData({ ...next, bubbles: [...data.bubbles, ...(next.bubbles || [])] })
    } catch (error) {
      setMoreError(error instanceof Error ? error.message : t('memory.could_not_load_more_history'))
    } finally {
      setLoadingMore(false)
    }
  }
  return (
    <Panel
      title="memory.parallel_thinking_records"
      note="memory.inspect_complete_persisted_thought_traces_from"
      className={ac('hub-bubbles')}
    >
      <div className={ac('list-toolbar')}>
        <div className={ac('task-filters')}>
          <button
            className={ac(scope === 'bubbles' ? 'active' : '')}
            onClick={() => selectScope('bubbles')}
          >
            {t('memory.active_bubbles')}
          </button>
          <button
            className={ac(scope === 'subconscious' ? 'active' : '')}
            onClick={() => selectScope('subconscious')}
          >
            {t('common.subconscious')}
          </button>
        </div>
        <div className={ac('bubble-toolbar-actions')}>
          <span className={ac('bubble-live ' + streamStatus)} title={t('memory.live_event_stream')}>
            <i aria-hidden="true" />
            {bubbleStreamLabel(streamStatus, t)}
          </span>
          <button
            className={ac('icon-btn')}
            onClick={() => void reload()}
            title={t('memory.refresh_thinking_records')}
            aria-label={t('memory.refresh_thinking_records')}
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </div>
      {targetBubbleId && (
        <NoticeBanner tone="info" role="status" className={ac('bubble-target-notice')}>
          <Orbit size={15} />
          {t('memory.located_thinking_record_id', { id: targetBubbleId })}
        </NoticeBanner>
      )}
      <div className={ac('bubble-list')}>
        {data.bubbles.length ? (
          data.bubbles.map((bubble: Json) => {
            const targeted = isTargetBubbleRecord(bubble, targetBubbleId)
            return (
              <BubbleRecord
                bubble={bubble}
                reload={reload}
                scope={scope}
                coworkerName={coworkerName}
                spriteId={spriteId}
                archived={archived}
                defaultOpen={targeted}
                targeted={targeted}
                key={bubble.log_id || bubble.id}
              />
            )
          })
        ) : (
          <Empty
            text={
              targetBubbleId
                ? 'memory.the_linked_thinking_record_could_not_be_found'
                : scope === 'bubbles'
                  ? 'memory.there_are_no_bubble_records'
                  : 'memory.there_are_no_subconscious_records'
            }
          />
        )}
      </div>
      {moreError && (
        <NoticeBanner tone="danger" role="alert">
          {moreError}
        </NoticeBanner>
      )}
      {data.has_more && (
        <Pagination
          mode="loadMore"
          className={ac('bubble-load-more-bar')}
          hasMore={Boolean(data.has_more)}
          loading={loadingMore}
          onLoadMore={() => void loadMore()}
          loadMoreLabel={t('memory.load_more_showing_shown_total', {
            shown: data.bubbles.length,
            total: data.total,
          })}
          loadingLabel={t('memory.loading')}
        />
      )}
    </Panel>
  )
}

const BUBBLE_STATUS: Record<string, string> = {
  running: 'common.running',
  waiting: 'common.waiting_for_input',
  done: 'common.done',
  error: 'common.failed',
  cancelled: 'common.cancelled',
  timeout: 'common.timed_out',
  interrupted: 'common.interrupted',
}

function bubbleHistoryMessages(events: Json[], t: TranslateFn) {
  const results = new Map(
    events.filter((event) => event.type === 'tool_result').map((event) => [event.id, event]),
  )
  return events.flatMap((event, index) => {
    const common = { timestamp: event.ts, index, source: '并行思考' }
    if (event.type === 'tool_call' || event.type === 'tool_result') return []
    if (event.type === 'message_in')
      return [
        {
          ...common,
          role: event.participant_id === 'system' ? 'system' : 'user',
          source: event.source || '并行思考',
          content: event.content,
        },
      ]
    if (event.type === 'thinking_start')
      return [
        {
          ...common,
          role: 'system',
          content: t('memory.round_count_startedmode', {
            count: Number(event.cycle || 0) + 1,
            mode:
              event.thinking === false
                ? t('memory.fast_mode')
                : event.thinking_effort
                  ? `（${event.thinking_effort}）`
                  : '',
          }),
        },
      ]
    if (event.type === 'llm_response')
      return [
        {
          ...common,
          role: 'assistant',
          source: event.model || '并行思考',
          content: event.content || '',
          reasoning_content: event.reasoning_content,
          usage: event.usage,
          duration_ms: event.duration_ms,
          stop_reason: event.stop_reason,
          tool_calls: (event.tool_calls || []).map((call: Json) => {
            const result = results.get(call.id)
            return result ? { ...call, result: result.content } : call
          }),
        },
      ]
    if (event.__meta__)
      return [
        {
          ...common,
          role: 'system',
          content: t('memory.parallel_thinking_ended_status_status_goal_goal', {
            status: t(BUBBLE_STATUS[event.status] || event.status || 'common.unknown'),
            goal: event.goal || t('memory.not_recorded'),
          }),
        },
      ]
    if (event.type === 'bubble_snapshot')
      return [
        {
          ...common,
          role: 'system',
          content: [
            t('memory.status_status', {
              status: t(BUBBLE_STATUS[event.status] || event.status || 'common.unknown'),
            }),
            t('memory.goal_goal', { goal: event.goal || t('memory.not_recorded') }),
            event.result && t('memory.conclusion_result', { result: event.result }),
            event.error && t('memory.error_error', { error: event.error }),
            event.content,
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ]
    const { type, ts: _ts, seq: _seq, ...detail } = event
    return [
      {
        ...common,
        role: 'system',
        source: type || '并行思考',
        content: memoryDetailText(detail, t),
      },
    ]
  })
}

function BubbleRecord({
  bubble,
  reload,
  scope,
  coworkerName,
  spriteId = '',
  archived = false,
  defaultOpen = false,
  targeted = false,
}: {
  bubble: Json
  reload: () => Promise<void>
  scope: 'bubbles' | 'subconscious'
  coworkerName: string
  spriteId?: string
  archived?: boolean
  defaultOpen?: boolean
  targeted?: boolean
}) {
  const dateTime = useDateTime()
  const { formatDateTime } = dateTime
  const { t } = useAdminI18n()
  const request = useConfirm()
  const [open, setOpen] = useState(defaultOpen)
  const [events, setEvents] = useState<Json[] | null>(null)
  const [historyError, setHistoryError] = useState('')
  const [promotionOpen, setPromotionOpen] = useState(false)
  const [promotionDraft, setPromotionDraft] = useState({
    name: '',
    role: '',
    system_prompt_overlay: '',
  })
  const [promotionBusy, setPromotionBusy] = useState(false)
  const [promotionError, setPromotionError] = useState('')
  const [promotionNotice, setPromotionNotice] = useState('')
  const promotable = !archived && scope === 'bubbles' && spriteIsPromotable(bubble)
  const promote = async () => {
    setPromotionError('')
    if (!promotionDraft.name.trim() || !promotionDraft.role.trim()) {
      setPromotionError(t('memory.name_and_one_line_responsibility_are_required'))
      return
    }
    setPromotionBusy(true)
    try {
      const result = await api<Json>(
        withSpriteQuery(
          '/api/admin/bubbles/' + encodeURIComponent(String(bubble.id)) + '/promote',
          spriteId,
        ),
        {
          method: 'POST',
          body: JSON.stringify({
            name: promotionDraft.name.trim(),
            role: promotionDraft.role.trim(),
            ...(promotionDraft.system_prompt_overlay.trim()
              ? { system_prompt_overlay: promotionDraft.system_prompt_overlay.trim() }
              : {}),
          }),
        },
      )
      setPromotionNotice(
        t('memory.promoted_to_sprite_name', {
          name: result.sprite?.manifest?.name || promotionDraft.name.trim(),
        }),
      )
      setPromotionOpen(false)
      setPromotionDraft({ name: '', role: '', system_prompt_overlay: '' })
      await reload()
    } catch (error) {
      setPromotionError(error instanceof Error ? error.message : t('memory.promotion_failed'))
    } finally {
      setPromotionBusy(false)
    }
  }
  const recordRef = useRef<HTMLElement>(null)
  const messages = useMemo(() => (events ? bubbleHistoryMessages(events, t) : null), [events, t])
  const fetchHistory = useCallback(async () => {
    if (events) return
    setHistoryError('')
    try {
      const result = await api<Json>(
        withSpriteQuery(
          '/api/admin/' + scope + '/' + encodeURIComponent(bubble.log_id || bubble.id) + '/history',
          spriteId,
        ),
      )
      setEvents(result.events || [])
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : t('common.could_not_load_history'))
    }
  }, [bubble.id, bubble.log_id, events, scope, spriteId, t])
  const loadHistory = async () => {
    const next = !open
    setOpen(next)
    if (next) await fetchHistory()
  }
  useEffect(() => {
    if (defaultOpen) void fetchHistory()
  }, [defaultOpen, fetchHistory])
  useEffect(() => {
    if (!targeted) return
    recordRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [targeted])
  const model =
    [bubble.provider, bubble.model].filter(Boolean).join('/') || t('memory.model_not_recorded')
  const createdAt = bubble.created_at
    ? t('memory.time', { time: formatDateTime(bubble.created_at) })
    : ''
  const depth = Math.max(1, Number(bubble.depth) || 1)
  const workspaceMode = String(bubble.workspace_mode || '')
  const activity = String(bubble.activity || 'idle')
  const tokens = bubbleTokenTotal(bubble)
  const usage = bubble.token_usage || {}
  const hasRouting = Boolean(
    bubble.participant_id ||
    bubble.conversation_id ||
    bubble.resume_count ||
    bubble.parent_id ||
    tokens > 0,
  )
  return (
    <article
      ref={recordRef}
      style={depth > 1 ? { marginLeft: `${Math.min(depth - 1, 2) * 18}px` } : undefined}
      className={ac(
        'bubble-record ' +
          (depth > 1 ? 'child ' : '') +
          (open ? 'open ' : '') +
          (targeted ? 'targeted' : ''),
      )}
    >
      <div className={ac('bubble-record-head')}>
        <div className={ac('record-main')}>
          <div className={ac('bubble-record-tags')}>
            <span className={ac('status-pill ' + bubble.status)}>
              {t(BUBBLE_STATUS[bubble.status] || bubble.status)}
            </span>
            {bubble.mode && <span className={ac('bubble-mode')}>{bubble.mode}</span>}
            {bubble.handoff_transparency && (
              <span className={ac('bubble-handoff-tag')}>
                <ShieldCheck size={11} />
                {t('memory.transparent_handoff')}
              </span>
            )}
            {workspaceMode && (
              <span
                className={ac('bubble-workspace ' + workspaceMode)}
                title={t('memory.workspace_mode_mode', { mode: workspaceMode })}
              >
                {t(BUBBLE_WORKSPACE_LABELS[workspaceMode] || workspaceMode)}
              </span>
            )}
            {depth > 1 && (
              <span className={ac('bubble-depth')} title={t('memory.tree_depth_depth', { depth })}>
                {t('memory.depth_depth', { depth })}
              </span>
            )}
            {activity !== 'idle' && (
              <span className={ac('bubble-activity ' + (bubble.status || ''))}>
                <Activity size={11} />
                {bubbleActivityLabel(activity, t)}
              </span>
            )}
          </div>
          <b className={ac('bubble-record-title')} title={bubble.goal}>
            {bubble.goal}
          </b>
          {hasRouting && (
            <div className={ac('bubble-record-routing')}>
              {bubble.parent_id && (
                <span title={String(bubble.parent_id)}>
                  <Orbit size={11} />
                  {t('memory.parent_id', { id: bubble.parent_id })}
                </span>
              )}
              {bubble.participant_id && (
                <span title={bubble.participant_id}>
                  <MessagesSquare size={11} />
                  {t('memory.participant')}
                  <code>{bubble.participant_id}</code>
                </span>
              )}
              {bubble.conversation_id && (
                <span title={bubble.conversation_id}>
                  {t('common.conversation')}
                  <code>{bubble.conversation_id}</code>
                </span>
              )}
              {bubble.resume_count > 0 && (
                <span>
                  <RotateCcw size={11} />
                  {t('memory.resumed_count_times', { count: bubble.resume_count })}
                </span>
              )}
              {tokens > 0 && (
                <span
                  title={t('memory.input_input_output_output_cached_cached', {
                    input: Number(usage.input_tokens || 0),
                    output: Number(usage.output_tokens || 0),
                    cached: Number(usage.cached_tokens || 0),
                  })}
                >
                  <CircleGauge size={11} />
                  {t('memory.count_tokens_total', { count: tokens })}
                </span>
              )}
            </div>
          )}
          <small className={ac('bubble-record-meta')}>
            {t('memory.id_id_model_cycles_cycles_seconds_sec', {
              id: bubble.id,
              model,
              cycles: bubble.cycles_used,
              seconds: Math.round(bubble.elapsed_seconds || 0),
            })}
            {createdAt}
          </small>
        </div>
        <div className={ac('row-actions')}>
          <Button
            variant="outline"
            size="sm"
            className={ac('ghost mini')}
            aria-expanded={open}
            onClick={() => void loadHistory()}
          >
            {open ? t('memory.collapse_record') : t('memory.view_record')}
          </Button>
          {promotable && (
            <Button
              variant="outline"
              size="sm"
              className={ac('ghost mini')}
              aria-expanded={promotionOpen}
              onClick={() => setPromotionOpen((value) => !value)}
            >
              {t('memory.promote_to_sprite')}
            </Button>
          )}
          {!archived && scope === 'bubbles' && bubble.status === 'running' && (
            <Button
              variant="danger"
              className={ac('danger-outline')}
              onClick={() => {
                void request({
                  title: t('memory.cancel_bubble_id_completed_partial_results_will', {
                    id: bubble.id,
                  }),
                  tone: 'danger',
                  confirmLabel: t('common.cancel'),
                  onConfirm: async () => {
                    await api(
                      withSpriteQuery('/api/admin/bubbles/' + bubble.id + '/cancel', spriteId),
                      { method: 'POST' },
                    )
                    await reload()
                  },
                })
              }}
            >
              {t('common.cancel')}
            </Button>
          )}
        </div>
      </div>
      {promotionNotice && (
        <NoticeBanner tone="success" role="status" className={ac('bubble-promote-notice')}>
          {promotionNotice}
        </NoticeBanner>
      )}
      {promotionOpen && (
        <form
          className={ac('bubble-promote-form')}
          onSubmit={(event) => {
            event.preventDefault()
            void promote()
          }}
        >
          <div className={ac('bubble-promote-copy')}>
            <b>{t('memory.turn_this_bubbles_experience_into_a_persistent')}</b>
            <small>{t('memory.the_sprite_inherits_the_bubbles_context_palaces')}</small>
          </div>
          <label className={ac('field')}>
            <span>{t('memory.sprite_name')}</span>
            <Input
              required
              maxLength={80}
              value={promotionDraft.name}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, name: event.target.value })
              }
              placeholder={t('memory.e_g_reef_diver')}
            />
          </label>
          <label className={ac('field')}>
            <span>{t('common.one_line_responsibility')}</span>
            <Input
              required
              maxLength={200}
              value={promotionDraft.role}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, role: event.target.value })
              }
              placeholder={t('memory.e_g_tracks_reef_data_over_time')}
            />
          </label>
          <label className={ac('field')}>
            <span>{t('memory.role_and_boundaries')}</span>
            <Textarea
              value={promotionDraft.system_prompt_overlay}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, system_prompt_overlay: event.target.value })
              }
              placeholder={t('memory.optional_working_style_reporting_and_behavioral')}
            />
          </label>
          {promotionError && (
            <NoticeBanner tone="danger" role="alert">
              {promotionError}
            </NoticeBanner>
          )}
          <div className={ac('panel-actions')}>
            <Button
              variant="outline"
              type="button"
              className={ac('ghost')}
              onClick={() => setPromotionOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              type="submit"
              className={ac('primary')}
              disabled={promotionBusy}
            >
              {promotionBusy ? t('memory.promoting') : t('memory.confirm_promotion')}
            </Button>
          </div>
        </form>
      )}
      {open && (
        <div className={ac('bubble-history')}>
          {historyError ? (
            <NoticeBanner tone="danger" role="alert">
              {historyError}
            </NoticeBanner>
          ) : messages ? (
            <div className={ac('hub-message-list bubble-history-messages')}>
              {messages.map((message, index) => (
                <MemoryMessage
                  message={message}
                  index={index}
                  defaultOpen={index >= messages.length - 3}
                  coworkerName={coworkerName}
                  key={message.timestamp + '-' + message.index}
                />
              ))}
            </div>
          ) : (
            <div className={ac('bubble-history-loading')}>{t('memory.reading_history')}</div>
          )}
        </div>
      )}
    </article>
  )
}

function Memories({
  spriteId = '',
  subjectName = '',
}: {
  spriteId?: string
  subjectName?: string
}) {
  const { t } = useAdminI18n()
  const { guards: guardComposition } = useCompositionGuard()
  const request = useConfirm()
  const [q, setQ] = useState('')
  const [items, setItems] = useState<Json[]>([])
  const [error, setError] = useState('')
  const [editing, setEditing] = useState('')
  const [editText, setEditText] = useState('')
  const [editTags, setEditTags] = useState('')
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [lastQuery, setLastQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const search = async () => {
    const query = q.trim()
    if (!query || loading) return
    setLoading(true)
    setError('')
    setEditing('')
    try {
      const result = await api<Json>(
        withSpriteQuery('/api/admin/memories?q=' + encodeURIComponent(query), spriteId),
      )
      setItems(result.memories || [])
      setLastQuery(query)
      setSearched(true)
    } catch (error) {
      setError(error instanceof Error ? error.message : t('memory.search_failed'))
    } finally {
      setLoading(false)
    }
  }
  const saveMemory = async (item: Json) => {
    const content = editText.trim()
    if (!content || saving) return
    const tags = [
      ...new Set(
        editTags
          .split(/[,，\n]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ]
    setSaving(true)
    setError('')
    try {
      await api(withSpriteQuery('/api/admin/memories/' + item.id, spriteId), {
        method: 'PATCH',
        body: JSON.stringify({ content, tags }),
      })
      setItems((current) =>
        current.map((entry) => (entry.id === item.id ? { ...entry, content, tags } : entry)),
      )
      setEditing('')
      setEditText('')
      setEditTags('')
    } catch (error) {
      setError(error instanceof Error ? error.message : t('common.save_failed'))
    } finally {
      setSaving(false)
    }
  }
  const examples = [
    t('memory.recent_important_decisions'),
    t('memory.my_work_preferences'),
    t('memory.unfinished_commitments'),
  ]
  return (
    <Panel
      title="common.long_term_memory"
      note={
        spriteId
          ? 'memory.search_this_sprites_own_long_term_memory_in'
          : 'memory.use_natural_language_to_find_what_coworker_may'
      }
      className={ac('hub-recall-panel')}
    >
      <div className={ac('hub-recall-stage')}>
        <div className={ac('hub-recall-mark')} aria-hidden="true">
          <Brain size={20} />
        </div>
        <div className={ac('hub-recall-copy')}>
          <span>{t('memory.semantic_recall')}</span>
          <h3>
            {spriteId && subjectName
              ? t('memory.what_does_name_remember', { name: subjectName })
              : t('memory.what_does_she_remember')}
          </h3>
          <p>{t('memory.you_do_not_need_exact_keywords_describe_an')}</p>
        </div>
        <div className={ac('hub-recall-query')}>
          <Search size={16} aria-hidden="true" />
          <input
            aria-label={t('memory.search_long_term_memory')}
            value={q}
            onChange={(event) => setQ(event.target.value)}
            onKeyDown={(event) =>
              event.key === 'Enter' && !guardComposition(event.nativeEvent) && void search()
            }
            placeholder={t('memory.for_example_what_did_we_decide_about_the')}
          />
          {q && (
            <button
              className={ac('hub-recall-clear')}
              aria-label={t('common.clear_search')}
              title={t('common.clear')}
              onClick={() => setQ('')}
            >
              <X size={14} />
            </button>
          )}
          <button
            className={ac('hub-recall-submit')}
            disabled={!q.trim() || loading}
            onClick={() => void search()}
          >
            {loading ? t('memory.recalling') : t('memory.recall_memory')}
            <ChevronRight size={15} />
          </button>
        </div>
        <div className={ac('hub-recall-examples')}>
          <span>{t('memory.try_searching')}</span>
          {examples.map((example) => (
            <button key={example} onClick={() => setQ(example)}>
              {example}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <NoticeBanner tone="danger" role="alert" className={ac('hub-recall-notice')}>
          {error}
        </NoticeBanner>
      )}
      {searched && (
        <div className={ac('hub-recall-head')}>
          <div>
            <SlidersHorizontal size={14} />
            <span>{t('memory.memories_related_to_query', { query: lastQuery })}</span>
          </div>
          <b>{t('memory.count_results', { count: items.length })}</b>
        </div>
      )}
      {loading ? (
        <div className={ac('hub-recall-loading')} role="status">
          <span className={ac('state-pulse')} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{t('memory.following_semantic_clues_to_find_memories')}</span>
        </div>
      ) : (
        <div className={ac('hub-recall-results')}>
          {items.map((item, index) => {
            const score =
              item.score == null ? null : Math.max(0, Math.min(100, Math.round(item.score * 100)))
            const isEditing = editing === item.id
            return (
              <article key={item.id} className={ac(isEditing ? 'editing' : '')}>
                <div className={ac('hub-recall-rank')} aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </div>
                <div className={ac('hub-recall-body')}>
                  <header>
                    <span>{t(item.category || 'common.uncategorized')}</span>
                    {score != null ? (
                      <div
                        className={ac('hub-recall-score')}
                        title={t('memory.semantic_relevance_score', { score })}
                      >
                        <ProgressBar
                          className={ac('hub-recall-meter')}
                          size="sm"
                          value={score}
                          max={100}
                          label={t('memory.semantic_relevance_score', { score })}
                          valueText={`${score}%`}
                        />
                        <small>{t('memory.score_relevant', { score })}</small>
                      </div>
                    ) : (
                      <small className={ac('hub-recall-id')}>{item.id}</small>
                    )}
                  </header>
                  {isEditing ? (
                    <div className={ac('hub-recall-editor')}>
                      <label>
                        <span>{t('memory.memory_content')}</span>
                        <textarea
                          autoFocus
                          className={ac('hub-recall-edit')}
                          value={editText}
                          onChange={(event) => setEditText(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>{t('memory.tags')}</span>
                        <input
                          className={ac('hub-recall-tag-edit')}
                          value={editTags}
                          onChange={(event) => setEditTags(event.target.value)}
                          placeholder={t('memory.separate_tags_with_commas')}
                        />
                      </label>
                    </div>
                  ) : (
                    <p>{item.content}</p>
                  )}
                  <footer>
                    <div className={ac('hub-recall-tags')}>
                      {(item.tags || []).map((tag: string) => (
                        <i key={tag}>{tag}</i>
                      ))}
                      {!(item.tags || []).length && <span>{t('memory.no_tags')}</span>}
                    </div>
                    <div className={ac('hub-recall-actions')}>
                      {isEditing ? (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            className={ac('ghost mini')}
                            onClick={() => {
                              setEditing('')
                              setEditText('')
                              setEditTags('')
                            }}
                          >
                            {t('common.cancel')}
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            className={ac('primary mini')}
                            disabled={!editText.trim() || saving}
                            onClick={() => void saveMemory(item)}
                          >
                            {saving ? t('memory.saving') : t('memory.save_changes')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          className={ac('ghost mini')}
                          onClick={() => {
                            setEditing(item.id)
                            setEditText(item.content)
                            setEditTags((item.tags || []).join(', '))
                          }}
                        >
                          <Pencil size={13} />
                          {t('common.edit')}
                        </Button>
                      )}
                      <button
                        className={ac('danger-icon')}
                        title={t('memory.delete_this_memory')}
                        aria-label={t('memory.delete_memory_content', {
                          content: item.content.slice(0, 40),
                        })}
                        onClick={() => {
                          void request({
                            title: t('memory.delete_this_memory_content', {
                              content: item.content.slice(0, 100),
                            }),
                            tone: 'danger',
                            confirmLabel: t('common.delete'),
                            onConfirm: async () => {
                              try {
                                await api(
                                  withSpriteQuery('/api/admin/memories/' + item.id, spriteId),
                                  { method: 'DELETE' },
                                )
                                setItems((current) =>
                                  current.filter((entry) => entry.id !== item.id),
                                )
                              } catch (error) {
                                setError(
                                  error instanceof Error
                                    ? error.message
                                    : t('memory.delete_failed'),
                                )
                              }
                            },
                          })
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </footer>
                </div>
              </article>
            )
          })}
        </div>
      )}
      {!loading && !searched && (
        <div className={ac('hub-recall-empty')}>
          <Orbit size={24} />
          <b>{t('memory.start_with_a_vague_clue')}</b>
          <p>{t('memory.long_term_memory_is_retrieved_by_meaning_the')}</p>
        </div>
      )}
      {!loading && searched && !items.length && (
        <div className={ac('hub-recall-empty searched')}>
          <Search size={24} />
          <b>{t('memory.no_similar_memories_found')}</b>
          <p>{t('memory.try_different_wording_or_add_clues_such_as')}</p>
        </div>
      )}
      <p className={ac('hub-recall-footnote')}>
        <ShieldCheck size={13} />
        {t('memory.edits_correct_future_recalls_deleted_memories')}
      </p>
    </Panel>
  )
}
