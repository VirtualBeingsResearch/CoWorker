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
import { t } from '../i18n/admin'
import { useChannelMetaMap, type ResolvedChannelMeta } from '../runtime/channelMeta'
import { isTargetBubbleRecord } from './interactionNavigation'
import { mergeBubbleSnapshot, mergeBubbleEvent, bubbleTokenTotal } from './bubbleEvents'
import { type BubbleStreamStatus, useBubbleEventStream } from '../hooks/useBubbleEventStream'
import type { BubbleLifecycleEvent } from '../api/types'
import { spriteIsPromotable } from './sprites'
import { useAdminSubject, SubjectPill, SubjectContextBar, withSpriteQuery } from './SubjectBar'
import { useUrlTab, TabBar, useLoad, api, Loading, Panel, Empty } from './primitives'
import { HubTabs, usePageChrome } from './pageChrome'
import { formatDate, formatDateTime, formatTime, type TimestampValue } from '../lib/dateTime'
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
      label={t('记忆中心视图')}
      value={tab}
      onChange={selectTab}
      items={[
        { id: 'short', label: t('短期记忆') },
        { id: 'long', label: t('长期记忆') },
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
      description: t('短期上下文、长期召回与并行思考记录'),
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
          <div className="page-stack memory-standalone">
            <Memories
              key={subject.subjectId || 'main'}
              spriteId={subject.subjectId}
              subjectName={activeName}
            />
          </div>
        ) : (
          <div className="page-stack memory-standalone">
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
  user: '消息',
  assistant: '搭档',
  system: '系统',
  tool: '工具结果',
}

const MESSAGE_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'user', label: '消息' },
  { id: 'assistant', label: '搭档' },
  { id: 'tool', label: '工具' },
] as const

type MessageFilter = (typeof MESSAGE_FILTERS)[number]['id']

const MEMORY_SOURCE: Record<string, string> = {
  file: '文件投递',
  rest: 'REST API',
  websocket: 'WebSocket',
  wecom: '企业微信',
  weixin: '微信 Claw',
  telegram: 'Telegram',
  coworker_desktop: '桌面端',
  codex: 'Codex',
  bubble: '气泡',
  alarm: '触发器提醒',
  main: '主线',
  sprite: '精灵',
  code_job: '代码任务',
  task_reminder: '任务提醒',
  system: '系统',
  并行思考: '并行思考',
  system_recovery: '系统恢复',
  system_error: '系统错误',
  skill_warning: '技能提醒',
  tick: '自主循环',
  model_switch: '模型切换',
  auto_recall: '自动回忆',
  compress_memory: '记忆压缩',
  sleep_interrupt: '唤醒消息',
}

function memorySourceName(
  source: unknown,
  channelMetaMap?: ReadonlyMap<string, ResolvedChannelMeta>,
) {
  const names = String(source || '')
    .split(' + ')
    .map((item) => {
      const meta = channelMetaMap?.get(item)
      if (meta) return meta.label
      const fallback = MEMORY_SOURCE[item]
      return fallback ? t(fallback) : ''
    })
    .filter(Boolean)
  return names.length ? names.join(' + ') : t('消息')
}

function memoryContentText(content: unknown) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return String(block)
      const item = block as Json
      const kind = String(item.type || t('结构化内容'))
      if (['text', 'input_text', 'output_text'].includes(kind)) return String(item.text ?? '')
      const filename = item.filename || item._filename || item.name
      return '[' + kind + (filename ? ' · ' + filename : '') + ']'
    })
    .join('\n')
}

function memoryDetailText(value: unknown) {
  if (Array.isArray(value)) return memoryContentText(value)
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
  const [source, setSource] = useState('')
  const [failed, setFailed] = useState(false)
  const url = String(image.preview_url || '')
  const filename = String(image.filename || t('图片'))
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
    <figure className="memory-image-preview">
      {source ? (
        <a href={source} target="_blank" rel="noreferrer">
          <img src={source} alt={filename} loading="lazy" />
        </a>
      ) : (
        <div className={failed ? 'failed' : ''}>{t(failed ? '加载失败' : '正在加载…')}</div>
      )}
      <figcaption>{filename}</figcaption>
    </figure>
  )
}

function MemoryImageGallery({ content }: { content: unknown }) {
  const images = memoryImageBlocks(content)
  return images.length ? (
    <div className="memory-image-gallery">
      {images.map((image, index) => (
        <MemoryImagePreview image={image} key={String(image.preview_url) + '-' + index} />
      ))}
    </div>
  ) : null
}

function memoryPreview(message: Json) {
  const toolCalls = message.tool_calls || []
  const fallback = toolCalls.length
    ? t('调用 {{names}}', { names: toolCalls.map((call: Json) => call.name).join(t('、')) })
    : t('无可预览内容')
  return (
    memoryContentText(message.content).trim() ||
    String(message.reasoning_content || '').trim() ||
    fallback
  ).replace(/\s+/g, ' ')
}

function formatRequestDuration(durationMs: unknown) {
  const milliseconds = Number(durationMs)
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return ''
  if (milliseconds < 1_000)
    return t('{{milliseconds}}毫秒', { milliseconds: Math.round(milliseconds) })
  const seconds = milliseconds / 1_000
  return t('{{seconds}}秒', { seconds: seconds < 10 ? seconds.toFixed(1) : Math.round(seconds) })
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
  const channelMetaMap = useChannelMetaMap()
  const [open, setOpen] = useState(defaultOpen)
  const role =
    message.role === 'assistant' && coworkerName && coworkerName.toLowerCase() !== 'coworker'
      ? coworkerName
      : message.role === 'user'
        ? memorySourceName(message.source, channelMetaMap)
        : t(MEMORY_ROLE[message.role] || message.role)
  const requestMetrics =
    message.role === 'assistant' && message.usage
      ? [
          t('输入 {{input}} / 输出 {{output}} / 缓存 {{cached}} token', {
            input: Number(message.usage.input_tokens || 0).toLocaleString(),
            output: Number(message.usage.output_tokens || 0).toLocaleString(),
            cached: Number(message.usage.cached_tokens || 0).toLocaleString(),
          }),
          message.duration_ms == null
            ? ''
            : t('耗时 {{duration}}', { duration: formatRequestDuration(message.duration_ms) }),
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  const summaryState = message.pin_id
    ? t('固定')
    : message.tool_calls?.length
      ? t('{{count}} 个工具调用', { count: message.tool_calls.length })
      : message.stop_reason || ''
  const ordinal = message.index == null || message.index === '' ? index + 1 : Number(message.index)
  const body = memoryContentText(message.content)
  return (
    <DisclosureRow
      className={'hub-message role-' + message.role}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      summary={
        <>
          <span className="hub-message-seq">
            #{String(Number.isFinite(ordinal) ? ordinal : index + 1).padStart(3, '0')}
          </span>
          <span className={'hub-message-channel ' + message.role}>{role}</span>
          <time className="hub-message-time" title={formatDateTime(message.timestamp)}>
            {formatTime(message.timestamp, [], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            })}
          </time>
          <span className="hub-message-meta">
            {summaryState && <em>{summaryState}</em>}
            {requestMetrics && <span className="hub-message-usage">{requestMetrics}</span>}
          </span>
          <ChevronRight className="hub-message-chevron" size={14} aria-hidden="true" />
          <span className="hub-message-preview">{memoryPreview(message)}</span>
        </>
      }
    >
      <div className="hub-message-body">
        {message.reasoning_content && (
          <section className="hub-thinking">
            <b>
              <Brain size={12} />
              {t('思考')}
            </b>
            <pre>{message.reasoning_content}</pre>
          </section>
        )}
        {message.tool_calls?.length > 0 && (
          <section className="hub-tool-section">
            <b>
              <Wrench size={12} />
              {t('工具调用')}
            </b>
            <div className="hub-tools">
              {message.tool_calls.map((call: Json) => (
                <DisclosureRow
                  className="tool-exchange"
                  key={call.id || call.name}
                  open
                  summary={
                    <>
                      <span>
                        <Wrench size={11} />
                        {call.name}
                      </span>
                      <small>{'result' in call ? t('已返回') : t('等待结果')}</small>
                    </>
                  }
                >
                  <div>
                    <label>{t('参数')}</label>
                    <CodeSurface label={t('参数')} text={memoryDetailText(call.arguments)} />
                    <label>{t('结果')}</label>
                    <CodeSurface
                      label={t('结果')}
                      text={'result' in call ? memoryDetailText(call.result) : t('尚未返回结果')}
                    />
                    {open && <MemoryImageGallery content={call.result} />}
                  </div>
                </DisclosureRow>
              ))}
            </div>
          </section>
        )}
        {body.trim() && <pre className="hub-message-content">{body}</pre>}
        {open && <MemoryImageGallery content={message.content} />}
        {message.recalled_memory_ids?.length > 0 && (
          <p>
            {t('召回长期记忆：')} {message.recalled_memory_ids.join(' · ')}
          </p>
        )}
        {message.tool_call_id && (
          <p>
            {t('工具调用 ID：')} {message.tool_call_id}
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

function memorySpan(start: TimestampValue, end: TimestampValue) {
  const startText = formatDateTime(start, [], TREE_SPAN_FORMAT)
  const endText =
    formatDate(start) === formatDate(end)
      ? formatTime(end, [], { hour: '2-digit', minute: '2-digit' })
      : formatDateTime(end, [], TREE_SPAN_FORMAT)
  return `${startText} → ${endText}`
}

function MemoryTreeNode({ node, depth = 0 }: { node: Json; depth?: number }) {
  const children = node.children || []
  const level = Number(node.level)
  const messageCount = Number(node.msg_count)
  const tokenEstimate = Number(node.token_estimate)
  const meta = [
    Number.isFinite(messageCount) ? t('{{count}} 条消息', { count: messageCount }) : '',
    Number.isFinite(tokenEstimate) ? `${tokenEstimate.toLocaleString()} token` : '',
    Number.isFinite(tokenEstimate)
      ? node.token_count_source === 'exact'
        ? t('精确摘要计数')
        : t('估算摘要计数')
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <details
      className="hub-tree-node"
      style={{ '--indent': Math.min(depth, 3) * 14 + 'px' } as React.CSSProperties}
    >
      <summary>
        <span className="hub-tree-level">L{Number.isFinite(level) && level > 0 ? level : 1}</span>
        <span className="hub-tree-copy">
          <b>{memorySpan(node.t_start, node.t_end)}</b>
          {meta && <small>{meta}</small>}
          {node.summary && <p className="hub-tree-preview">{node.summary}</p>}
        </span>
        <Tag shape="pill" tone={node.raw_available ? 'success' : 'neutral'} dot>
          {node.raw_available ? t('原文可达') : t('仅摘要')}
        </Tag>
      </summary>
      {children.length > 0 && (
        <div className="hub-tree-detail">
          <div className="hub-tree-children">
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
  const channelMetaMap = useChannelMetaMap()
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
  const measured = water.measured_at ? formatDateTime(water.measured_at) : t('当前读取')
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
          memoryContentText(message.content),
          String(message.reasoning_content || ''),
          String(message.role || ''),
          memorySourceName(message.source, channelMetaMap),
          memoryPreview(message),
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
      setActionMessage(t('记忆树回溯已开始'))
      await reload()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('回溯启动失败'))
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
      setPinMessage(t('固定上下文已添加'))
      await reload()
    } catch (error) {
      setPinError(error instanceof Error ? error.message : t('固定上下文添加失败'))
    } finally {
      setPinSaving(false)
    }
  }
  const removePin = (item: Json) => {
    void (async () => {
      const ok = await request({
        title: t('删除固定上下文“{{label}}”？', { label: item.label }),
        tone: 'danger',
        confirmLabel: t('删除'),
      })
      if (!ok) return
      setPinError('')
      setPinMessage('')
      try {
        await api(
          withSpriteQuery('/api/admin/memory/pinned/' + encodeURIComponent(item.pin_id), spriteId),
          { method: 'DELETE' },
        )
        setPinMessage(t('固定上下文已删除'))
        await reload()
      } catch (error) {
        setPinError(error instanceof Error ? error.message : t('固定上下文删除失败'))
      }
    })()
  }
  return (
    <div className="hub-memory">
      {readOnly && (
        <div className="hub-memory-notice">
          <NoticeBanner tone="info" role="status">
            <span>{t('该精灵已归档：以下为磁盘快照只读视图，唤醒后可继续编辑与维护。')}</span>
          </NoticeBanner>
        </div>
      )}
      <section className="hub-memory-band" aria-label={t('上下文水位')}>
        <div className="hub-memory-band-head">
          <div className="hub-memory-reading">
            <b className="hub-memory-percent">{percent}%</b>
            <span className="hub-memory-tokens">
              <b>{measuredTokens.toLocaleString()}</b>
              {' / '}
              {Number(water.capacity).toLocaleString()} Token
            </span>
            <Tag shape="pill" tone={water.source === 'provider' ? 'success' : 'neutral'} dot>
              {water.source === 'provider' ? t('Provider 精确值') : t('本地估算值')}
            </Tag>
          </div>
          <div className="hub-memory-facts">
            <span className="hub-memory-model" title={measured}>
              {t('采样模型')}{' '}
              <b>{[water.provider, water.model].filter(Boolean).join('/') || t('跟随主线')}</b>
              {' · '}
              {formatTime(water.measured_at, [], { hour: '2-digit', minute: '2-digit' })}
            </span>
            <button
              type="button"
              className="hub-icon-button"
              onClick={() => void reload()}
              title={t('刷新短期记忆')}
              aria-label={t('刷新短期记忆')}
            >
              <RefreshCw size={15} />
            </button>
            {!readOnly && (
              <Popover
                label={t('记忆维护')}
                minWidth={480}
                content={
                  <div className="memory-maintenance-popover">
                    <p>{t('压缩会调用模型；回溯在后台从持久日志重建时间脊柱。')}</p>
                    {(actionError || actionMessage) && (
                      <NoticeBanner
                        tone={noticeTone(actionError ? 'error' : 'success')}
                        role={actionError ? 'alert' : 'status'}
                      >
                        {actionError || actionMessage}
                      </NoticeBanner>
                    )}
                    <div className="danger-list memory-maintenance">
                      <DangerAction
                        title="全量压缩短期记忆"
                        description="把当前短期消息压缩进记忆树，释放上下文空间。执行期间会产生模型调用。"
                        button="开始压缩"
                        confirmationName={confirmationName}
                        onConfirm={async () => {
                          await api(withSpriteQuery('/api/admin/memory/compress', spriteId), {
                            method: 'POST',
                            body: JSON.stringify({ confirm_name: confirmationName }),
                          })
                          await reload()
                        }}
                      />
                      <article className="danger-card mild">
                        <ArchiveRestore size={20} />
                        <div>
                          <b>{t('回溯记忆树')}</b>
                          <p>
                            {data.backfill.running
                              ? t('正在重建：{{done}}/{{total}}', {
                                  done: data.backfill.done,
                                  total: data.backfill.total || '—',
                                })
                              : t('从持久日志后台重建多尺度记忆树，不阻塞主循环。')}
                          </p>
                        </div>
                        <input
                          className="tiny-input"
                          aria-label={t('最多回溯叶子数')}
                          type="number"
                          min="1"
                          max="512"
                          value={maxLeaves}
                          onChange={(event) => setMaxLeaves(Number(event.target.value))}
                        />
                        <Button
                          variant="outline"
                          className="ghost"
                          disabled={data.backfill.running}
                          onClick={() => void startBackfill()}
                        >
                          {data.backfill.running ? t('回溯中…') : t('开始回溯')}
                        </Button>
                      </article>
                    </div>
                  </div>
                }
              >
                {(trigger) => (
                  <button {...trigger} type="button" className="hub-icon-button">
                    <ArchiveRestore size={14} />
                    <span>{t('记忆维护')}</span>
                    <ChevronDown size={13} />
                  </button>
                )}
              </Popover>
            )}
          </div>
        </div>
        <div className="hub-memory-bar" aria-hidden="true">
          <i className="pinned" style={{ width: segment(pinnedTokens) }} />
          <i className="spine" style={{ width: segment(spineTokens) }} />
          <i className="recent" style={{ width: segment(recentTokens) }} />
        </div>
        <ul className="hub-memory-legend">
          <li>
            <i className="pinned" aria-hidden="true" />
            {t('固定上下文')} <b>{formatTokenEstimate(pinnedTokens)}</b>{' '}
            <small>({t('{{count}} 项', { count: pinnedCount })})</small>
          </li>
          <li>
            <i className="spine" aria-hidden="true" />
            {t('记忆脊柱')} <b>{formatTokenEstimate(spineTokens)}</b>{' '}
            <small>({t('{{count}} 节点', { count: treeCount })})</small>
          </li>
          <li>
            <i className="recent" aria-hidden="true" />
            {t('近期消息')} <b>{formatTokenEstimate(recentTokens)}</b>{' '}
            <small>({t('{{count}} 条', { count: messageCount })})</small>
          </li>
        </ul>
      </section>

      <div className="hub-memory-split">
        <div className="hub-memory-rail">
          <TabBar
            className="hub-memory-switch"
            label={t('短期记忆分区')}
            value={rail}
            onChange={setRail}
            items={[
              { id: 'tree', label: t('记忆脊柱') + ' (' + treeCount + ')' },
              { id: 'pinned', label: t('固定上下文') + ' (' + pinnedCount + ')' },
            ]}
          />
          {rail === 'tree' ? (
            <div className="hub-tree">
              {data.tree.nodes.length ? (
                data.tree.nodes.map((node: Json, treeIndex: number) => (
                  <MemoryTreeNode
                    node={node}
                    key={node.t_start + '-' + node.level + '-' + treeIndex}
                  />
                ))
              ) : (
                <Empty text="记忆树还是空的；上下文压缩后会在这里形成时间脊柱。" />
              )}
            </div>
          ) : (
            <div className="hub-pins">
              {(pinError || pinMessage) && (
                <NoticeBanner
                  tone={noticeTone(pinError ? 'error' : 'success')}
                  role={pinError ? 'alert' : 'status'}
                >
                  {pinError || pinMessage}
                </NoticeBanner>
              )}
              {!readOnly && (
                <form className="hub-pin-form" onSubmit={addPin}>
                  <Input
                    required
                    maxLength={80}
                    aria-label={t('固定项标题')}
                    value={pinDraft.label}
                    onChange={(event) => setPinDraft({ ...pinDraft, label: event.target.value })}
                    placeholder={t('标题，例如：项目约定')}
                  />
                  <Textarea
                    required
                    aria-label={t('固定项内容')}
                    value={pinDraft.content}
                    onChange={(event) => setPinDraft({ ...pinDraft, content: event.target.value })}
                    placeholder={t('需要始终保留在上下文里的内容')}
                  />
                  <Button variant="primary" type="submit" className="primary" disabled={pinSaving}>
                    <Plus size={14} />
                    {pinSaving ? t('添加中…') : t('添加固定项')}
                  </Button>
                </form>
              )}
              <div className="hub-pin-list">
                {data.pinned_items.length ? (
                  data.pinned_items.map((item: Json, pinIndex: number) => {
                    const pinId = String(item.pin_id || item.id || pinIndex)
                    const pinLabel = String(item.label || item.title || '')
                    return (
                      <DisclosureRow
                        className="hub-pin"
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
                                className="hub-icon-button pin-delete"
                                title={t('删除固定上下文')}
                                aria-label={t('删除固定上下文 {{label}}', { label: pinLabel })}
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
                            {t('跟随文件：')} {item.file_path}
                          </p>
                        )}
                      </DisclosureRow>
                    )
                  })
                ) : (
                  <Empty
                    text={
                      readOnly
                        ? '该精灵没有保存固定上下文。'
                        : '当前没有固定上下文；可以从上方添加。'
                    }
                  />
                )}
              </div>
              <p className="hub-rail-note">
                {t('固定项会在缺失时重新注入上下文，避免关键资料被压缩带走。')}
              </p>
            </div>
          )}
        </div>

        <div className="hub-memory-stream">
          <header
            className="hub-stream-head"
            title={
              spriteId
                ? t('这些消息会按顺序进入该精灵的下一次思考。')
                : t('这些消息会按顺序直接进入下一次主线思考。')
            }
          >
            <div className="hub-stream-title">
              <h2>{t('当前消息尾部')}</h2>
              <Tag shape="pill" tone={'success'} dot>
                {t('实时同步')}
              </Tag>
            </div>
            <div className="hub-stream-tools">
              <SearchField
                className="hub-stream-search"
                aria-label={t('筛选消息')}
                value={messageQuery}
                onChange={setMessageQuery}
                placeholder={t('筛选消息…')}
                decoration={{ icon: <Search size={14} aria-hidden="true" /> }}
              />
              <div className="hub-stream-chips" role="group" aria-label={t('消息类型')}>
                {MESSAGE_FILTERS.map((filter) => (
                  <button
                    key={filter.id}
                    type="button"
                    className={messageFilter === filter.id ? 'active' : ''}
                    aria-pressed={messageFilter === filter.id}
                    onClick={() => setMessageFilter(filter.id)}
                  >
                    {t(filter.label)}
                  </button>
                ))}
              </div>
            </div>
          </header>
          <div className="hub-message-list" ref={tailRef} onScroll={onTailScroll}>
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
                    ? '没有符合当前筛选条件的短期消息。'
                    : '当前没有短期消息；新的输入会从这里开始累积。'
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
  shared: '共享工作区',
  worktree: '独立工作树',
  tempdir: '临时工作区',
}

function bubbleActivityLabel(activity: unknown): string {
  const value = String(activity || 'idle')
  if (value === 'idle') return t('待命')
  if (value === 'thinking') return t('思考中')
  if (value === 'summarizing') return t('压缩上下文')
  if (value === 'waiting') return t('等待输入')
  if (value.startsWith('tool:'))
    return t('正在使用 {{tool}}', { tool: value.slice('tool:'.length) })
  return value
}

function bubbleStreamLabel(status: BubbleStreamStatus): string {
  if (status === 'live') return t('实时')
  if (status === 'reconnecting') return t('重连中…')
  return t('连接中…')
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
      setMoreError(error instanceof Error ? error.message : t('更多历史记录加载失败'))
    } finally {
      setLoadingMore(false)
    }
  }
  return (
    <Panel
      title="并行思考记录"
      note="查看主动 Bubble 和潜意识已落盘的完整思考轨迹，并实时接收状态、活动与 token 更新。"
      className="hub-bubbles"
    >
      <div className="list-toolbar">
        <div className="task-filters">
          <button
            className={scope === 'bubbles' ? 'active' : ''}
            onClick={() => selectScope('bubbles')}
          >
            {t('主动 Bubble')}
          </button>
          <button
            className={scope === 'subconscious' ? 'active' : ''}
            onClick={() => selectScope('subconscious')}
          >
            {t('潜意识')}
          </button>
        </div>
        <div className="bubble-toolbar-actions">
          <span className={'bubble-live ' + streamStatus} title={t('实时事件流')}>
            <i aria-hidden="true" />
            {bubbleStreamLabel(streamStatus)}
          </span>
          <button
            className="icon-btn"
            onClick={() => void reload()}
            title={t('刷新思考记录')}
            aria-label={t('刷新思考记录')}
          >
            <RefreshCw size={15} />
          </button>
        </div>
      </div>
      {targetBubbleId && (
        <NoticeBanner tone="info" role="status" className="bubble-target-notice">
          <Orbit size={15} />
          {t('已定位思考记录 {{id}}', { id: targetBubbleId })}
        </NoticeBanner>
      )}
      <div className="bubble-list">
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
                ? '没有找到对应的思考记录。'
                : scope === 'bubbles'
                  ? '当前没有 Bubble 记录。'
                  : '当前没有潜意识记录。'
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
          className="bubble-load-more-bar"
          hasMore={Boolean(data.has_more)}
          loading={loadingMore}
          onLoadMore={() => void loadMore()}
          loadMoreLabel={t('加载更多（已显示 {{shown}}/{{total}}）', {
            shown: data.bubbles.length,
            total: data.total,
          })}
          loadingLabel={t('加载中…')}
        />
      )}
    </Panel>
  )
}

const BUBBLE_STATUS: Record<string, string> = {
  running: '运行中',
  waiting: '等待输入',
  done: '完成',
  error: '失败',
  cancelled: '已取消',
  timeout: '超时',
  interrupted: '已中断',
}

function bubbleHistoryMessages(events: Json[]) {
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
          content: t('第 {{count}} 轮开始{{mode}}', {
            count: Number(event.cycle || 0) + 1,
            mode:
              event.thinking === false
                ? t('（快速模式）')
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
          content: t('并行思考结束\n状态：{{status}}\n目标：{{goal}}', {
            status: t(BUBBLE_STATUS[event.status] || event.status || '未知'),
            goal: event.goal || t('未记录'),
          }),
        },
      ]
    if (event.type === 'bubble_snapshot')
      return [
        {
          ...common,
          role: 'system',
          content: [
            t('状态：{{status}}', {
              status: t(BUBBLE_STATUS[event.status] || event.status || '未知'),
            }),
            t('目标：{{goal}}', { goal: event.goal || t('未记录') }),
            event.result && t('结论：{{result}}', { result: event.result }),
            event.error && t('错误：{{error}}', { error: event.error }),
            event.content,
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ]
    const { type, ts: _ts, seq: _seq, ...detail } = event
    return [
      { ...common, role: 'system', source: type || '并行思考', content: memoryDetailText(detail) },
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
      setPromotionError(t('名字和一句话职责不能为空。'))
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
        t('已升格为精灵 {{name}}', {
          name: result.sprite?.manifest?.name || promotionDraft.name.trim(),
        }),
      )
      setPromotionOpen(false)
      setPromotionDraft({ name: '', role: '', system_prompt_overlay: '' })
      await reload()
    } catch (error) {
      setPromotionError(error instanceof Error ? error.message : t('升格失败'))
    } finally {
      setPromotionBusy(false)
    }
  }
  const recordRef = useRef<HTMLElement>(null)
  const messages = useMemo(() => (events ? bubbleHistoryMessages(events) : null), [events])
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
      setHistoryError(error instanceof Error ? error.message : t('历史记录加载失败'))
    }
  }, [bubble.id, bubble.log_id, events, scope, spriteId])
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
  const model = [bubble.provider, bubble.model].filter(Boolean).join('/') || t('模型未记录')
  const createdAt = bubble.created_at
    ? t(' · {{time}}', { time: formatDateTime(bubble.created_at) })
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
      className={
        'bubble-record ' +
        (depth > 1 ? 'child ' : '') +
        (open ? 'open ' : '') +
        (targeted ? 'targeted' : '')
      }
    >
      <div className="bubble-record-head">
        <div className="record-main">
          <div className="bubble-record-tags">
            <span className={'status-pill ' + bubble.status}>
              {t(BUBBLE_STATUS[bubble.status] || bubble.status)}
            </span>
            {bubble.mode && <span className="bubble-mode">{bubble.mode}</span>}
            {bubble.handoff_transparency && (
              <span className="bubble-handoff-tag">
                <ShieldCheck size={11} />
                {t('透明转交')}
              </span>
            )}
            {workspaceMode && (
              <span
                className={'bubble-workspace ' + workspaceMode}
                title={t('工作区模式 {{mode}}', { mode: workspaceMode })}
              >
                {t(BUBBLE_WORKSPACE_LABELS[workspaceMode] || workspaceMode)}
              </span>
            )}
            {depth > 1 && (
              <span className="bubble-depth" title={t('树层级 {{depth}}', { depth })}>
                {t('层级 {{depth}}', { depth })}
              </span>
            )}
            {activity !== 'idle' && (
              <span className={'bubble-activity ' + (bubble.status || '')}>
                <Activity size={11} />
                {bubbleActivityLabel(activity)}
              </span>
            )}
          </div>
          <b className="bubble-record-title" title={bubble.goal}>
            {bubble.goal}
          </b>
          {hasRouting && (
            <div className="bubble-record-routing">
              {bubble.parent_id && (
                <span title={String(bubble.parent_id)}>
                  <Orbit size={11} />
                  {t('父级 {{id}}', { id: bubble.parent_id })}
                </span>
              )}
              {bubble.participant_id && (
                <span title={bubble.participant_id}>
                  <MessagesSquare size={11} />
                  {t('对象')}
                  <code>{bubble.participant_id}</code>
                </span>
              )}
              {bubble.conversation_id && (
                <span title={bubble.conversation_id}>
                  {t('会话')}
                  <code>{bubble.conversation_id}</code>
                </span>
              )}
              {bubble.resume_count > 0 && (
                <span>
                  <RotateCcw size={11} />
                  {t('续跑 {{count}} 次', { count: bubble.resume_count })}
                </span>
              )}
              {tokens > 0 && (
                <span
                  title={t('输入 {{input}} · 输出 {{output}} · 缓存 {{cached}}', {
                    input: Number(usage.input_tokens || 0),
                    output: Number(usage.output_tokens || 0),
                    cached: Number(usage.cached_tokens || 0),
                  })}
                >
                  <CircleGauge size={11} />
                  {t('累计 {{count}} tokens', { count: tokens })}
                </span>
              )}
            </div>
          )}
          <small className="bubble-record-meta">
            {t('ID {{id}} · {{model}} · 执行 {{cycles}} 轮 · {{seconds}} 秒', {
              id: bubble.id,
              model,
              cycles: bubble.cycles_used,
              seconds: Math.round(bubble.elapsed_seconds || 0),
            })}
            {createdAt}
          </small>
        </div>
        <div className="row-actions">
          <Button
            variant="outline"
            size="sm"
            className="ghost mini"
            aria-expanded={open}
            onClick={() => void loadHistory()}
          >
            {open ? t('收起记录') : t('查看记录')}
          </Button>
          {promotable && (
            <Button
              variant="outline"
              size="sm"
              className="ghost mini"
              aria-expanded={promotionOpen}
              onClick={() => setPromotionOpen((value) => !value)}
            >
              {t('升格为精灵')}
            </Button>
          )}
          {!archived && scope === 'bubbles' && bubble.status === 'running' && (
            <Button
              variant="danger"
              className="danger-outline"
              onClick={() => {
                void request({
                  title: t('取消 Bubble {{id}}？已完成的局部结果会保留。', { id: bubble.id }),
                  tone: 'danger',
                  confirmLabel: t('取消'),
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
              {t('取消')}
            </Button>
          )}
        </div>
      </div>
      {promotionNotice && (
        <NoticeBanner tone="success" role="status" className="bubble-promote-notice">
          {promotionNotice}
        </NoticeBanner>
      )}
      {promotionOpen && (
        <form
          className="bubble-promote-form"
          onSubmit={(event) => {
            event.preventDefault()
            void promote()
          }}
        >
          <div className="bubble-promote-copy">
            <b>{t('把这次泡泡的经验沉淀为持久搭档')}</b>
            <small>
              {t('精灵会继承泡泡的上下文、宫殿与独立工作区，并拥有自己的记忆和任务板。')}
            </small>
          </div>
          <label className="field">
            <span>{t('精灵名字')}</span>
            <Input
              required
              maxLength={80}
              value={promotionDraft.name}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, name: event.target.value })
              }
              placeholder={t('例如：Reef Diver')}
            />
          </label>
          <label className="field">
            <span>{t('一句话职责')}</span>
            <Input
              required
              maxLength={200}
              value={promotionDraft.role}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, role: event.target.value })
              }
              placeholder={t('例如：长期跟踪珊瑚礁数据')}
            />
          </label>
          <label className="field">
            <span>{t('专属定位与边界')}</span>
            <Textarea
              value={promotionDraft.system_prompt_overlay}
              onChange={(event) =>
                setPromotionDraft({ ...promotionDraft, system_prompt_overlay: event.target.value })
              }
              placeholder={t('可选：工作风格、汇报方式与行为边界')}
            />
          </label>
          {promotionError && (
            <NoticeBanner tone="danger" role="alert">
              {promotionError}
            </NoticeBanner>
          )}
          <div className="panel-actions">
            <Button
              variant="outline"
              type="button"
              className="ghost"
              onClick={() => setPromotionOpen(false)}
            >
              {t('取消')}
            </Button>
            <Button variant="primary" type="submit" className="primary" disabled={promotionBusy}>
              {promotionBusy ? t('升格中…') : t('确认升格')}
            </Button>
          </div>
        </form>
      )}
      {open && (
        <div className="bubble-history">
          {historyError ? (
            <NoticeBanner tone="danger" role="alert">
              {historyError}
            </NoticeBanner>
          ) : messages ? (
            <div className="hub-message-list bubble-history-messages">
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
            <div className="bubble-history-loading">{t('正在读取历史记录…')}</div>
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
      setError(error instanceof Error ? error.message : t('检索失败'))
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
      setError(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSaving(false)
    }
  }
  const examples = [t('最近的重要决定'), t('对我的工作偏好'), t('尚未完成的约定')]
  return (
    <Panel
      title="长期记忆"
      note={
        spriteId
          ? '按自然语言检索该精灵自己专属的长期记忆。'
          : '用一段自然语言，找出 Coworker 可能在未来主动想起的内容。'
      }
      className="hub-recall-panel"
    >
      <div className="hub-recall-stage">
        <div className="hub-recall-mark" aria-hidden="true">
          <Brain size={20} />
        </div>
        <div className="hub-recall-copy">
          <span>{t('语义召回')}</span>
          <h3>
            {spriteId && subjectName
              ? t('{{name}} 记得什么？', { name: subjectName })
              : t('她记得什么？')}
          </h3>
          <p>{t('不必输入精确关键词，可以描述一件事、一个人或某次决定。')}</p>
        </div>
        <div className="hub-recall-query">
          <Search size={16} aria-hidden="true" />
          <input
            aria-label={t('搜索长期记忆')}
            value={q}
            onChange={(event) => setQ(event.target.value)}
            onKeyDown={(event) =>
              event.key === 'Enter' && !guardComposition(event.nativeEvent) && void search()
            }
            placeholder={t('例如：我们对发布节奏做过什么决定？')}
          />
          {q && (
            <button
              className="hub-recall-clear"
              aria-label={t('清空搜索')}
              title={t('清空')}
              onClick={() => setQ('')}
            >
              <X size={14} />
            </button>
          )}
          <button
            className="hub-recall-submit"
            disabled={!q.trim() || loading}
            onClick={() => void search()}
          >
            {loading ? t('正在召回…') : t('召回记忆')}
            <ChevronRight size={15} />
          </button>
        </div>
        <div className="hub-recall-examples">
          <span>{t('试着搜索')}</span>
          {examples.map((example) => (
            <button key={example} onClick={() => setQ(example)}>
              {example}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <NoticeBanner tone="danger" role="alert" className="hub-recall-notice">
          {error}
        </NoticeBanner>
      )}
      {searched && (
        <div className="hub-recall-head">
          <div>
            <SlidersHorizontal size={14} />
            <span>{t('与“{{query}}”相关的记忆', { query: lastQuery })}</span>
          </div>
          <b>{t('{{count}} 条结果', { count: items.length })}</b>
        </div>
      )}
      {loading ? (
        <div className="hub-recall-loading" role="status">
          <span className="state-pulse" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{t('正在沿着语义线索寻找记忆…')}</span>
        </div>
      ) : (
        <div className="hub-recall-results">
          {items.map((item, index) => {
            const score =
              item.score == null ? null : Math.max(0, Math.min(100, Math.round(item.score * 100)))
            const isEditing = editing === item.id
            return (
              <article key={item.id} className={isEditing ? 'editing' : ''}>
                <div className="hub-recall-rank" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </div>
                <div className="hub-recall-body">
                  <header>
                    <span>{t(item.category || '未分类')}</span>
                    {score != null ? (
                      <div
                        className="hub-recall-score"
                        title={t('语义相关度 {{score}}%', { score })}
                      >
                        <ProgressBar
                          className="hub-recall-meter"
                          size="sm"
                          value={score}
                          max={100}
                          label={t('语义相关度 {{score}}%', { score })}
                          valueText={`${score}%`}
                        />
                        <small>{t('{{score}}% 相关', { score })}</small>
                      </div>
                    ) : (
                      <small className="hub-recall-id">{item.id}</small>
                    )}
                  </header>
                  {isEditing ? (
                    <div className="hub-recall-editor">
                      <label>
                        <span>{t('记忆内容')}</span>
                        <textarea
                          autoFocus
                          className="hub-recall-edit"
                          value={editText}
                          onChange={(event) => setEditText(event.target.value)}
                        />
                      </label>
                      <label>
                        <span>{t('标签')}</span>
                        <input
                          className="hub-recall-tag-edit"
                          value={editTags}
                          onChange={(event) => setEditTags(event.target.value)}
                          placeholder={t('多个标签用逗号分隔')}
                        />
                      </label>
                    </div>
                  ) : (
                    <p>{item.content}</p>
                  )}
                  <footer>
                    <div className="hub-recall-tags">
                      {(item.tags || []).map((tag: string) => (
                        <i key={tag}>{tag}</i>
                      ))}
                      {!(item.tags || []).length && <span>{t('无标签')}</span>}
                    </div>
                    <div className="hub-recall-actions">
                      {isEditing ? (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            className="ghost mini"
                            onClick={() => {
                              setEditing('')
                              setEditText('')
                              setEditTags('')
                            }}
                          >
                            {t('取消')}
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            className="primary mini"
                            disabled={!editText.trim() || saving}
                            onClick={() => void saveMemory(item)}
                          >
                            {saving ? t('保存中…') : t('保存修改')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          className="ghost mini"
                          onClick={() => {
                            setEditing(item.id)
                            setEditText(item.content)
                            setEditTags((item.tags || []).join(', '))
                          }}
                        >
                          <Pencil size={13} />
                          {t('编辑')}
                        </Button>
                      )}
                      <button
                        className="danger-icon"
                        title={t('删除这条记忆')}
                        aria-label={t('删除记忆：{{content}}', {
                          content: item.content.slice(0, 40),
                        })}
                        onClick={() => {
                          void request({
                            title: t('删除这条记忆？\n\n{{content}}', {
                              content: item.content.slice(0, 100),
                            }),
                            tone: 'danger',
                            confirmLabel: t('删除'),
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
                                setError(error instanceof Error ? error.message : t('删除失败'))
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
        <div className="hub-recall-empty">
          <Orbit size={24} />
          <b>{t('从一个模糊线索开始')}</b>
          <p>{t('长期记忆按含义检索。描述得越具体，排在前面的内容通常越接近你想找的那件事。')}</p>
        </div>
      )}
      {!loading && searched && !items.length && (
        <div className="hub-recall-empty searched">
          <Search size={24} />
          <b>{t('没有找到相近的记忆')}</b>
          <p>{t('换一种说法，或加入人物、项目和时间等线索后再试一次。')}</p>
        </div>
      )}
      <p className="hub-recall-footnote">
        <ShieldCheck size={13} />
        {t('编辑会修正未来的回忆内容；删除后无法从这里恢复。')}
      </p>
    </Panel>
  )
}
