import chatStyles from './ChatDock.module.css'
import { createClassMapper } from '../lib/cssModules'
const cc = createClassMapper(chatStyles)
import sharedStyles from '../shared.module.css'
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Bell,
  BellOff,
  ChevronDown,
  ChevronUp,
  Maximize2,
  Minimize2,
  Plus,
  Send,
  Sparkles,
  Trash2,
  TriangleAlert,
  UserRound,
  X,
} from 'lucide-react'
import { useStickyMessageScroll } from '@coworker/ui'
import { useCompositionGuard } from '@coworker/ui/keyboard-composition'
import { Button, Input, Tag } from '@coworker/ui/primitives'
import {
  AttachmentChip,
  AttachmentItem,
  AttachmentPicker,
  AttachmentStrip,
  ChatComposer,
  FloatingCapsule,
  JumpToBottomButton,
  MessageBubble,
  useConfirm,
  PendingAttachments,
  composerDocumentToText,
  createPendingAttachments,
  emptyComposerDocument,
  hasOversizeAttachments,
  type ComposerDocument,
  type ComposerTrigger,
  type InlineRichEditorHandle,
  type MessageMention,
  type PendingAttachment,
} from '@coworker/ui/patterns'
import { fetchEventSource } from '@microsoft/fetch-event-source'
import { PUBLIC_CHAT_TOOLBAR_EP, type WebPrincipalKind } from '@coworker/web-contracts'
import { useHostSlotEntries } from '../runtime/WebPluginHostContext'
import { useChannelMetaMap } from '../runtime/channelMeta'
import { PluginErrorBoundary } from '../shell/PluginErrorBoundary'
import { getChatEventStreamUrl, getChatSprites, postMessage } from '../api/client'
import type { ChatSpriteSummary } from '../api/types'
import { useCommunicationToken } from '../hooks/useCommunicationToken'
import { useDateTime } from '../lib/DateTimeContext'
import {
  COMMUNICATION_CREDENTIAL_USERNAME,
  COMMUNICATION_PASSWORD_AUTOCOMPLETE,
  COMMUNICATION_USERNAME_AUTOCOMPLETE,
} from '../lib/browserCredentials'
import { loadChatDrafts, saveChatDrafts, setTargetDraft } from '../lib/chatDrafts'
import {
  MAIN_CHAT_TARGET,
  chatHistoryKey,
  clearUnreadCount,
  dropChatReplyPending,
  markChatReplyPending,
  nextUnreadCount,
  parseInitialChatTarget,
  parseSpriteChatTarget,
  routeInboundChatTarget,
  settleChatReplyPending,
  spriteChatTarget,
  totalUnreadCount,
  unreadBadgeText,
  type InboundChatRoute,
} from '../lib/chatTargets'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'

type ChatRole = 'user' | 'assistant'
type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'
type BubbleChatMeta = {
  id: string
  kind: 'handoff' | 'reply'
  phase: 'start' | 'end' | null
  resumed: boolean
  /** Set when a sprite, not a bubble, took the conversation over. */
  spriteName?: string
}

type ChatAttachment = {
  filename: string
  mediaType: string
  data: string
  /** Decoded size when the page can know it (outgoing files and wire payloads). */
  size?: number
}

type ConnectionStatusMeta = {
  channel: string
  status: string
  sessionId: string
}

type ChatMessage = {
  id: string
  role: ChatRole
  content: string
  createdAt: number
  bubble?: BubbleChatMeta | null
  attachments?: ChatAttachment[]
  connectionStatus?: ConnectionStatusMeta | null
  /** Top-level speaker provenance (`main`, `sprite:<id>`, `bubble:<id>`). */
  actor?: string | null
  actorName?: string | null
  failed?: boolean
}

type ChatProfile = {
  clientId: string
  name: string
}

/** Stable fallback so memoized consumers of an empty target stay stable. */
const EMPTY_MESSAGES: ChatMessage[] = []
const CHAT_PROFILE_STORAGE_KEY = 'coworker-web-chat-profile'
const LEGACY_USER_NAME_STORAGE_KEY = 'coworker-web-chat-user-name'
const CHAT_NOTIFICATIONS_STORAGE_KEY = 'coworker-web-chat-notifications'
const MAX_STORED_MESSAGES = 160
const MAX_STORED_ATTACHMENT_CHARS = 600_000
const MAX_STORED_ATTACHMENT_TOTAL_CHARS = 1_200_000
const MAX_LIVE_ATTACHMENT_CHARS = 28_000_000
/** Mirrors the host's Web Chat attachment contract (5 files, 20 MB each). */
const MAX_CHAT_ATTACHMENT_COUNT = 5
const MAX_CHAT_ATTACHMENT_BYTES = 20 * 1024 * 1024
const BUBBLE_REPLY_PREFIX = '🫧 泡泡：'
const COMPACT_ID_RE = /^[A-Za-z0-9_-]{12}$/
const SPRITE_POLL_MS = 15_000

function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(9))
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.slice(-12)
}

function compactStoredClientId(clientId: string): string {
  if (COMPACT_ID_RE.test(clientId)) return clientId
  const compactId = newId()
  try {
    const previousHistory = window.localStorage.getItem(chatHistoryKey(clientId, MAIN_CHAT_TARGET))
    if (
      previousHistory &&
      !window.localStorage.getItem(chatHistoryKey(compactId, MAIN_CHAT_TARGET))
    ) {
      window.localStorage.setItem(chatHistoryKey(compactId, MAIN_CHAT_TARGET), previousHistory)
    }
  } catch {
    // 身份仍可缩短；旧历史保留在原 key 下，存储恢复后也不会被删除。
  }
  return compactId
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function readChatProfile(): ChatProfile {
  try {
    const raw = window.localStorage.getItem(CHAT_PROFILE_STORAGE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const profile = parsed as Record<string, unknown>
        if (typeof profile.clientId === 'string' && profile.clientId.trim()) {
          return {
            clientId: compactStoredClientId(profile.clientId.trim()),
            name: normalizeName(typeof profile.name === 'string' ? profile.name : ''),
          }
        }
      }
    }
  } catch {
    // 浏览器存储不可用或旧数据损坏时，仍可用一次性身份继续对话。
  }

  try {
    return {
      clientId: newId(),
      name: normalizeName(window.localStorage.getItem(LEGACY_USER_NAME_STORAGE_KEY) || ''),
    }
  } catch {
    return { clientId: newId(), name: '' }
  }
}

function persistChatProfile(profile: ChatProfile) {
  try {
    window.localStorage.setItem(CHAT_PROFILE_STORAGE_KEY, JSON.stringify(profile))
    // 兼容此前仅保存姓名的版本，避免升级后丢失已有资料。
    window.localStorage.setItem(LEGACY_USER_NAME_STORAGE_KEY, profile.name)
  } catch {
    // 无存储权限时，当前页面会话仍可继续。
  }
}

function readNotificationPreference(): boolean {
  try {
    return window.localStorage.getItem(CHAT_NOTIFICATIONS_STORAGE_KEY) === 'enabled'
  } catch {
    return false
  }
}

function persistNotificationPreference(enabled: boolean) {
  try {
    if (enabled) window.localStorage.setItem(CHAT_NOTIFICATIONS_STORAGE_KEY, 'enabled')
    else window.localStorage.removeItem(CHAT_NOTIFICATIONS_STORAGE_KEY)
  } catch {
    // 存储不可用时，通知偏好仍在当前页面有效。
  }
}

function currentNotificationPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
}

function notificationBody(content: string, attachments: ChatAttachment[], t: TranslateFn): string {
  const compactContent = content.replace(/\s+/g, ' ').trim()
  if (compactContent) return compactContent.slice(0, 160)
  if (attachments.length === 1) return t('chat.received_an_image')
  return t('chat.received_count_images', { count: attachments.length })
}

function readBubbleMetadata(value: unknown): BubbleChatMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const bubble = value as Record<string, unknown>
  const id = typeof bubble.id === 'string' ? bubble.id.trim() : ''
  const kind = bubble.kind === 'handoff' || bubble.kind === 'reply' ? bubble.kind : null
  if (!id || !kind) return null
  const phase = bubble.phase === 'start' || bubble.phase === 'end' ? bubble.phase : null
  return { id, kind, phase, resumed: bubble.resumed === true }
}

/** A sprite taking a conversation over arrives as `extra.sprite`, a channel handoff event. */
function readSpriteHandoffMetadata(value: unknown): BubbleChatMeta | null {
  const meta = readBubbleMetadata(value)
  if (!meta || meta.kind !== 'handoff') return null
  const sprite = value as Record<string, unknown>
  const name = typeof sprite.name === 'string' ? sprite.name.trim() : ''
  return name ? { ...meta, kind: 'handoff', spriteName: name } : meta
}

function readConnectionStatus(value: unknown): ConnectionStatusMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const action = value as Record<string, unknown>
  const channel = typeof action.channel === 'string' ? action.channel : ''
  const status = typeof action.status === 'string' ? action.status : ''
  const sessionId = typeof action.session_id === 'string' ? action.session_id : ''
  return channel && status ? { channel, status, sessionId } : null
}

function createMessage(
  role: ChatRole,
  content: string,
  bubble: BubbleChatMeta | null = null,
  attachments: ChatAttachment[] = [],
  connectionStatus: ConnectionStatusMeta | null = null,
  route: InboundChatRoute | null = null,
): ChatMessage {
  return {
    id: newId(),
    role,
    content,
    createdAt: Date.now(),
    bubble,
    attachments,
    connectionStatus,
    actor: route?.actor || null,
    actorName: route?.actorName || null,
  }
}

// 收发都走同一份附件契约：{filename, media_type, data(base64)}。
// 图片按缩略图渲染，其它类型按带扩展名/大小的文件卡渲染。
function wireAttachment(
  filename: unknown,
  mediaType: unknown,
  data: unknown,
  t: TranslateFn,
): ChatAttachment[] {
  if (
    typeof mediaType !== 'string' ||
    typeof data !== 'string' ||
    !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType) ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(data) ||
    !data ||
    data.length > MAX_LIVE_ATTACHMENT_CHARS
  )
    return []
  return [
    {
      filename:
        typeof filename === 'string' && filename.trim() ? filename.trim() : t('chat.attachment'),
      mediaType,
      data,
      size: Math.floor((data.length * 3) / 4),
    },
  ]
}

function readWireAttachments(value: unknown, t: TranslateFn): ChatAttachment[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const attachment = item as Record<string, unknown>
    return wireAttachment(attachment.filename, attachment.media_type, attachment.data, t)
  })
}

function readStoredAttachments(value: unknown, t: TranslateFn): ChatAttachment[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return []
    const attachment = item as Record<string, unknown>
    return wireAttachment(attachment.filename, attachment.mediaType, attachment.data, t)
  })
}

function loadChatHistory(clientId: string, target: string, t: TranslateFn): ChatMessage[] {
  try {
    const raw = window.localStorage.getItem(chatHistoryKey(clientId, target))
    if (!raw) return []

    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []

    return parsed
      .flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return []
        const message = item as Record<string, unknown>
        if (
          typeof message.id !== 'string' ||
          (message.role !== 'user' && message.role !== 'assistant') ||
          typeof message.content !== 'string'
        ) {
          return []
        }
        const attachments = readStoredAttachments(message.attachments, t)
        if (!message.content.trim() && !attachments.length) return []

        return [
          {
            id: message.id,
            role: message.role as ChatRole,
            content: message.content,
            createdAt:
              typeof message.createdAt === 'number' && Number.isFinite(message.createdAt)
                ? message.createdAt
                : Date.now(),
            bubble: readBubbleMetadata(message.bubble),
            attachments,
            connectionStatus: readConnectionStatus(message.connectionStatus),
            actor: typeof message.actor === 'string' ? message.actor : null,
            actorName: typeof message.actorName === 'string' ? message.actorName : null,
          },
        ]
      })
      .slice(-MAX_STORED_MESSAGES)
  } catch {
    return []
  }
}

function participantIdFor(profile: ChatProfile): string {
  // 姓名通过首条消息共享；路由 ID 只需本机随机值，避免把展示信息反复放入模型上下文。
  return `w:${profile.clientId}`
}

function readOutboundMessage(
  raw: unknown,
  t: TranslateFn,
): {
  route: InboundChatRoute
  content: string
  bubble: BubbleChatMeta | null
  attachments: ChatAttachment[]
  connectionStatus: ConnectionStatusMeta | null
} {
  const mainRoute = routeInboundChatTarget(null)
  const text = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim()
  if (!text) {
    return {
      route: mainRoute,
      content: '',
      bubble: null,
      attachments: [],
      connectionStatus: null,
    }
  }

  try {
    const decoded: unknown = JSON.parse(text)
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return {
        route: mainRoute,
        content: text,
        bubble: null,
        attachments: [],
        connectionStatus: null,
      }
    }

    const payload = decoded as Record<string, unknown>
    const route = routeInboundChatTarget(payload)
    const extra =
      payload.extra && typeof payload.extra === 'object' && !Array.isArray(payload.extra)
        ? (payload.extra as Record<string, unknown>)
        : null
    const bubble = readBubbleMetadata(extra?.bubble) ?? readSpriteHandoffMetadata(extra?.sprite)
    const connectionStatus = readConnectionStatus(extra?.connection_status)
    const attachments = readWireAttachments(payload.attachments, t)
    const message = payload.message ?? payload.content
    const content = typeof message === 'string' ? message.trim() : ''
    if (content || attachments.length) {
      return { route, content, bubble, attachments, connectionStatus }
    }
    if (Array.isArray(payload.attachments) && payload.attachments.length) {
      return {
        route,
        content: t('chat.received_an_attachment_that_cannot_be_previewed'),
        bubble,
        attachments: [],
        connectionStatus,
      }
    }
    return { route, content: '', bubble, attachments: [], connectionStatus }
  } catch {
    return {
      route: mainRoute,
      content: text,
      bubble: null,
      attachments: [],
      connectionStatus: null,
    }
  }
}

function storedChatMessages(messages: ChatMessage[]): ChatMessage[] {
  let remaining = MAX_STORED_ATTACHMENT_TOTAL_CHARS
  return messages
    .slice(-MAX_STORED_MESSAGES)
    .reverse()
    .map((message) => {
      const attachments = (message.attachments || []).filter((attachment) => {
        if (
          attachment.data.length > MAX_STORED_ATTACHMENT_CHARS ||
          attachment.data.length > remaining
        )
          return false
        remaining -= attachment.data.length
        return true
      })
      return { ...message, attachments }
    })
    .reverse()
}

function activeBubbleFromMessages(messages: ChatMessage[]): BubbleChatMeta | null {
  let active: BubbleChatMeta | null = null
  for (const message of messages) {
    const bubble = message.bubble
    if (!bubble || bubble.kind !== 'handoff') continue
    if (bubble.phase === 'start') active = bubble
    else if (bubble.phase === 'end' && active?.id === bubble.id) active = null
  }
  return active
}

function bubbleHandoffCopy(bubble: BubbleChatMeta, t: TranslateFn): string {
  const name = bubble.spriteName
  if (name) {
    return bubble.phase === 'end'
      ? t('chat.name_is_done_with_this_conversation_the_main', { name })
      : t('chat.name_has_taken_over_this_conversation', { name })
  }
  if (bubble.phase === 'end') return t('chat.bubble_has_finished_the_main_thread_is_taking')
  return bubble.resumed
    ? t('chat.bubble_has_resumed_handling_the_conversation')
    : t('chat.bubble_is_now_handling_the_conversation')
}

function connectionCopy(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'common.connected_2'
    case 'connecting':
      return 'chat.connecting_to_sse'
    case 'reconnecting':
      return 'chat.reconnecting'
    case 'error':
      return 'chat.temporarily_unavailable'
    default:
      return 'chat.waiting_to_connect'
  }
}

function localizedConnectionDetail(detail: string, t: TranslateFn): string {
  const rejectionPrefix = '连接被拒绝：'
  return detail.startsWith(rejectionPrefix)
    ? t('chat.connection_refused') + detail.slice(rejectionPrefix.length)
    : t(detail)
}

const AVATAR_TONES = ['sky', 'lime', 'amber', 'lavender'] as const

/** Stable avatar tint per conversation, so a name keeps its colour across reloads. */
function avatarTone(seed: string): string {
  let hash = 0
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) % 9973
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

function SignalMark() {
  return (
    <svg className={cc('sprite-svg')} viewBox="0 0 44 44" aria-hidden="true">
      <ellipse
        className={cc('sprite-orbit')}
        cx="22"
        cy="22"
        rx="17"
        ry="8.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        opacity=".52"
      />
      <ellipse
        className={cc('sprite-orbit slow')}
        cx="22"
        cy="22"
        rx="8.5"
        ry="17"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        opacity=".34"
      />
      <circle className={cc('sprite-node')} cx="22" cy="22" r="6" fill="currentColor" />
      <circle cx="22" cy="22" r="2.5" fill="var(--surface)" opacity=".92" />
      <circle
        className={cc('sprite-node')}
        cx="7.5"
        cy="22"
        r="2.15"
        fill="currentColor"
        opacity=".78"
      />
      <circle
        className={cc('sprite-node')}
        cx="35.5"
        cy="22"
        r="2.15"
        fill="currentColor"
        opacity=".78"
      />
    </svg>
  )
}

export function ChatDock({
  counterpartName,
  principal = 'anonymous',
}: {
  counterpartName: string
  principal?: WebPrincipalKind
}) {
  const { t } = useAdminI18n()
  const { formatTime } = useDateTime()
  const { guards: guardComposition } = useCompositionGuard()
  const channelMetaMap = useChannelMetaMap()
  const chatToolEntries = useHostSlotEntries(PUBLIC_CHAT_TOOLBAR_EP)
  const visibleChatTools = useMemo(
    () =>
      chatToolEntries
        .filter(
          (entry) =>
            !entry.contribution.principals || entry.contribution.principals.includes(principal),
        )
        .sort((a, b) => a.contribution.order - b.contribution.order),
    [chatToolEntries, principal],
  )
  const [initialTarget] = useState(() => parseInitialChatTarget(window.location.search))
  const [profile, setProfile] = useState<ChatProfile>(() => readChatProfile())
  const [participantId, setParticipantId] = useState(() => participantIdFor(profile))
  const [activeTarget, setActiveTarget] = useState(initialTarget)
  const [messagesByTarget, setMessagesByTarget] = useState<Record<string, ChatMessage[]>>(() => ({
    [initialTarget]: loadChatHistory(profile.clientId, initialTarget, t),
  }))
  const [pendingByTarget, setPendingByTarget] = useState<Record<string, number>>({})
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({})
  const [sharedNameTargets, setSharedNameTargets] = useState<Record<string, boolean>>({})
  const [chatSprites, setChatSprites] = useState<ChatSpriteSummary[]>([])
  const [spriteListLoaded, setSpriteListLoaded] = useState(false)
  const [open, setOpen] = useState(initialTarget !== MAIN_CHAT_TARGET)
  const [isFullPage, setIsFullPage] = useState(initialTarget !== MAIN_CHAT_TARGET)
  const [spritePickerOpen, setSpritePickerOpen] = useState(false)
  const [headerPickerOpen, setHeaderPickerOpen] = useState(false)
  const [shouldConnect, setShouldConnect] = useState(false)
  const [connectionGeneration, setConnectionGeneration] = useState(0)
  const [connection, setConnection] = useState<ConnectionState>('idle')
  const [connectionDetail, setConnectionDetail] = useState('')
  const [nameDraft, setNameDraft] = useState(profile.name)
  const [nameError, setNameError] = useState('')
  const { token: chatToken, setToken: setChatToken } = useCommunicationToken()
  const [tokenDraft, setTokenDraft] = useState(chatToken)
  const [isProfileEditorOpen, setIsProfileEditorOpen] = useState(false)
  const [draftsByTarget, setDraftsByTarget] = useState<Record<string, ComposerDocument>>(() =>
    loadChatDrafts(profile.clientId),
  )
  const [attachmentsByTarget, setAttachmentsByTarget] = useState<
    Record<string, PendingAttachment[]>
  >({})
  const [isSending, setIsSending] = useState(false)
  const [notificationsEnabled, setNotificationsEnabled] = useState(readNotificationPreference)
  const [notificationPermission, setNotificationPermission] = useState(
    currentNotificationPermission,
  )
  const eventSourceRef = useRef<AbortController | null>(null)
  const openRef = useRef(open)
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])
  const activeTargetRef = useRef(activeTarget)
  const notificationsEnabledRef = useRef(notificationsEnabled)
  const counterpartNameRef = useRef(counterpartName)
  const targetNameRef = useRef(counterpartName)
  const profileRef = useRef(profile)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<InlineRichEditorHandle | null>(null)
  const userName = profile.name
  const activeSpriteId = parseSpriteChatTarget(activeTarget)
  const activeSprite = activeSpriteId
    ? (chatSprites.find((item) => item.id === activeSpriteId) ?? null)
    : null
  const targetUnavailable = Boolean(activeSpriteId) && spriteListLoaded && !activeSprite
  const targetName = activeSprite
    ? activeSprite.name
    : activeSpriteId
      ? activeSpriteId
      : counterpartName
  const messages = messagesByTarget[activeTarget] ?? EMPTY_MESSAGES
  const draft = draftsByTarget[activeTarget] ?? emptyComposerDocument()
  const pendingAttachments = attachmentsByTarget[activeTarget] ?? []
  const spriteTriggers = useMemo<ComposerTrigger[]>(() => {
    return [
      {
        char: '@',
        label: t('chat.mention_a_sprite'),
        emptyMessage: t('common.no_matching_sprites'),
        options: chatSprites.map((sprite) => ({
          id: sprite.id,
          kind: 'mention',
          label: `@${sprite.name}`,
          text: `@${sprite.name}`,
          description: sprite.role || sprite.id,
          keywords: [sprite.name, sprite.id, sprite.role || ''],
        })),
      },
    ]
  }, [chatSprites, t])
  const spriteMentions = useMemo<MessageMention[]>(
    () =>
      chatSprites.map((sprite) => ({
        id: sprite.id,
        label: sprite.name,
        aliases: [sprite.id],
      })),
    [chatSprites],
  )
  const pendingReplies = pendingByTarget[activeTarget] ?? 0
  const activeBubble = useMemo(() => activeBubbleFromMessages(messages), [messages])
  const desktopNotificationsActive = notificationsEnabled && notificationPermission === 'granted'
  const totalUnread = totalUnreadCount(unreadCounts)
  const showTargetSwitcher = chatSprites.length > 0 || Boolean(activeSpriteId)
  notificationsEnabledRef.current = desktopNotificationsActive
  counterpartNameRef.current = counterpartName
  targetNameRef.current = targetName
  openRef.current = open
  activeTargetRef.current = activeTarget
  profileRef.current = profile

  useEffect(() => {
    persistChatProfile(profile)
  }, [profile])

  useEffect(() => {
    for (const [target, targetMessages] of Object.entries(messagesByTarget)) {
      try {
        window.localStorage.setItem(
          chatHistoryKey(profile.clientId, target),
          JSON.stringify(storedChatMessages(targetMessages)),
        )
      } catch {
        // 存储写入失败不影响在线收发。
      }
    }
  }, [messagesByTarget, profile.clientId])

  // A deep link opens the dock; it connects as soon as the browser knows who is talking.
  useEffect(() => {
    if (open && userName) setShouldConnect(true)
  }, [open, userName])

  useEffect(() => {
    let disposed = false
    const loadSprites = async () => {
      try {
        const response = await getChatSprites(chatToken)
        if (disposed) return
        setChatSprites(Array.isArray(response.sprites) ? response.sprites : [])
      } catch {
        // A failed refresh keeps the last known directory; the notice path handles disappearance.
      } finally {
        if (!disposed) setSpriteListLoaded(true)
      }
    }
    void loadSprites()
    const timer = open ? window.setInterval(() => void loadSprites(), SPRITE_POLL_MS) : undefined
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [chatToken, open])

  useEffect(() => {
    if (!shouldConnect || !userName) return

    let disposed = false
    let rejected = false
    let rejectedByHeader = false
    const controller = new AbortController()

    setConnection('connecting')
    setConnectionDetail('chat.establishing_the_sse_signal')

    eventSourceRef.current = controller

    const headers: Record<string, string> = {}
    if (chatToken) headers['Authorization'] = `Bearer ${chatToken}`

    const appendReply = (target: string, message: ChatMessage, bubble: BubbleChatMeta | null) => {
      setMessagesByTarget((current) => {
        const existing =
          current[target] ?? loadChatHistory(profileRef.current.clientId, target, tRef.current)
        return {
          ...current,
          [target]: [...existing, message].slice(-MAX_STORED_MESSAGES),
        }
      })
      if (bubble?.kind === 'handoff') return
      // 连发多条只等一个回应：对方回复任意一条即视为回应了整批，指示不再逐条抵扣。
      setPendingByTarget((current) => settleChatReplyPending(current, target))
      const isVisible = openRef.current && activeTargetRef.current === target
      if (isVisible) return
      setUnreadCounts((current) => nextUnreadCount(current, target, false))
      if (
        notificationsEnabledRef.current &&
        document.hidden &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        try {
          const notification = new Notification(
            tRef.current('chat.new_message_from_name', {
              name: message.actorName || targetNameRef.current,
            }),
            {
              body: notificationBody(message.content, message.attachments || [], tRef.current),
              icon: '/favicon.png',
            },
          )
          notification.onclick = () => {
            window.focus()
            openRef.current = true
            setOpen(true)
            setActiveTarget(target)
            activeTargetRef.current = target
            setUnreadCounts((current) => clearUnreadCount(current, target))
            notification.close()
          }
        } catch {
          setConnectionDetail('chat.the_desktop_notification_could_not_be_sent_the')
        }
      }
    }

    void fetchEventSource(getChatEventStreamUrl(participantId), {
      headers,
      signal: controller.signal,
      // 库默认在页面隐藏时主动断流；断开窗口内后端只把回复落盘 outbox，重连后
      // 不回放，网页端会缺消息，因此保持隐藏时也维持连接。
      openWhenHidden: true,
      onopen: async (response) => {
        if (disposed || eventSourceRef.current !== controller) {
          controller.abort()
          return
        }
        if (response.headers.get('x-connection-rejected')) {
          // 同名连接先到先得：服务端用响应头标记拒绝，首条事件是本地化说明，
          // 不能依赖说明文字的前缀来判断。
          rejectedByHeader = true
        }
        if (!response.ok) {
          rejected = true
          let detail = ''
          try {
            detail = await response.text()
          } catch {
            // 忽略响应体读取失败，保留状态码提示。
          }
          setConnection('error')
          setConnectionDetail(
            detail ||
              tRef.current('chat.sse_connection_failed_status', {
                status: String(response.status),
              }),
          )
          controller.abort()
          return
        }
        setConnection('connected')
        setConnectionDetail('')
      },
      onmessage: (event) => {
        if (disposed || eventSourceRef.current !== controller) return
        const { route, content, bubble, attachments, connectionStatus } = readOutboundMessage(
          event.data,
          tRef.current,
        )
        if (!content && !attachments.length) return

        if (rejectedByHeader || content.startsWith('连接被拒绝：')) {
          rejected = true
          setConnection('error')
          setConnectionDetail(content)
          controller.abort()
          return
        }

        appendReply(
          route.target,
          createMessage('assistant', content, bubble, attachments, connectionStatus, route),
          bubble,
        )
      },
      onerror: (error) => {
        if (disposed || rejected || eventSourceRef.current !== controller) {
          controller.abort()
          throw error
        }
        setConnection('reconnecting')
        setConnectionDetail('chat.signal_briefly_interrupted_reconnecting')
      },
      onclose: () => {
        if (disposed || rejected || eventSourceRef.current !== controller) return
        setConnection('error')
        setConnectionDetail('chat.the_sse_channel_has_closed_close_and_reopen_the')
      },
    }).catch(() => {
      // fetchEventSource 在 abort/onerror 抛错时结束 promise，状态已在上方回调里维护。
    })

    return () => {
      disposed = true
      if (eventSourceRef.current === controller) eventSourceRef.current = null
      controller.abort()
    }
  }, [chatToken, connectionGeneration, participantId, shouldConnect, userName])

  useEffect(() => {
    const refreshNotificationPermission = () => {
      const permission = currentNotificationPermission()
      setNotificationPermission(permission)
      if (permission !== 'granted') notificationsEnabledRef.current = false
    }
    window.addEventListener('focus', refreshNotificationPermission)
    return () => window.removeEventListener('focus', refreshNotificationPermission)
  }, [])

  useEffect(() => {
    if (!open) return
    const frame = window.requestAnimationFrame(() => {
      if (!userName || isProfileEditorOpen) nameInputRef.current?.focus()
      else composerRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [isProfileEditorOpen, open, userName, activeTarget])

  const messageScroll = useStickyMessageScroll(
    `${activeTarget}:${messages.length}:${pendingReplies}`,
    {
      enabled: open && !isProfileEditorOpen,
      threshold: 36,
      viewKey: activeTarget,
    },
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || guardComposition(event)) return
      if (headerPickerOpen) {
        setHeaderPickerOpen(false)
        return
      }
      if (isFullPage) {
        setIsFullPage(false)
        return
      }
      openRef.current = false
      setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [guardComposition, headerPickerOpen, isFullPage, open])

  // 底部胶囊的精灵选人浮层：点空白处或按 Esc 关闭，避免它挡在对话按钮后面。
  useEffect(() => {
    if (!spritePickerOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (target?.closest?.('.chat-launcher')) return
      setSpritePickerOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setSpritePickerOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [spritePickerOpen])

  // 浮层对话顶栏的对象切换菜单同理：只在本组件内部关闭。
  useEffect(() => {
    if (!headerPickerOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (target?.closest?.('.chat-object-switch') || target?.closest?.('.chat-picker')) return
      setHeaderPickerOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [headerPickerOpen])

  useEffect(() => {
    if (!open || !isFullPage) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [isFullPage, open])

  const ensureTargetHistory = (target: string) => {
    setMessagesByTarget((current) => {
      if (current[target]) return current
      return { ...current, [target]: loadChatHistory(profile.clientId, target, t) }
    })
  }

  const selectTarget = (target: string) => {
    setActiveTarget(target)
    activeTargetRef.current = target
    ensureTargetHistory(target)
    messageScroll.setFollowing(true)
    if (openRef.current) {
      setUnreadCounts((current) => clearUnreadCount(current, target))
      if (userName) setShouldConnect(true)
    }
  }

  const updateTargetDraft = (target: string, doc: ComposerDocument) => {
    setDraftsByTarget((current) => {
      const next = setTargetDraft(current, target, doc)
      saveChatDrafts(profileRef.current.clientId, next)
      return next
    })
  }

  const setTargetAttachments = (
    target: string,
    updater: (current: PendingAttachment[]) => PendingAttachment[],
  ) => {
    setAttachmentsByTarget((current) => {
      const nextList = updater(current[target] ?? [])
      if (nextList.length === 0) {
        if (!(target in current)) return current
        const copy = { ...current }
        delete copy[target]
        return copy
      }
      return { ...current, [target]: nextList }
    })
  }

  const streamIsReady = connection === 'connected' && eventSourceRef.current !== null
  const attachmentsOversize = hasOversizeAttachments(pendingAttachments, MAX_CHAT_ATTACHMENT_BYTES)
  const attachmentsBlocked =
    attachmentsOversize || pendingAttachments.length > MAX_CHAT_ATTACHMENT_COUNT

  const addPendingAttachments = (added: readonly PendingAttachment[]) => {
    const target = activeTargetRef.current
    setTargetAttachments(target, (current) => {
      const room = Math.max(0, MAX_CHAT_ATTACHMENT_COUNT - current.length)
      return [...current, ...added.slice(0, room)]
    })
  }

  const addPendingFiles = (files: readonly File[]) => {
    if (!files.length) return
    const target = activeTargetRef.current
    setTargetAttachments(target, (current) => {
      const room = Math.max(0, MAX_CHAT_ATTACHMENT_COUNT - current.length)
      return [...current, ...createPendingAttachments(files, room)]
    })
  }

  const removePendingAttachment = (entry: PendingAttachment) => {
    setTargetAttachments(activeTargetRef.current, (current) =>
      current.filter((candidate) => candidate.key !== entry.key),
    )
  }

  const readAttachmentFile = (file: File): Promise<ChatAttachment> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(reader.error ?? new Error('attachment read failed'))
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : ''
        const comma = result.indexOf(',')
        if (comma < 0) {
          reject(new Error('attachment read failed'))
          return
        }
        resolve({
          filename: file.name || t('chat.attachment'),
          mediaType: file.type || 'application/octet-stream',
          data: result.slice(comma + 1),
          size: file.size,
        })
      }
      reader.readAsDataURL(file)
    })

  const dispatchMessage = async (
    target: string,
    localMessage: ChatMessage,
    attachments: ChatAttachment[],
  ) => {
    const outgoing = sharedNameTargets[target]
      ? localMessage.content
      : t('chat.my_name_is_name_content', { name: userName, content: localMessage.content })
    setPendingByTarget((current) => markChatReplyPending(current, target))
    setIsSending(true)
    try {
      await postMessage(
        {
          sender_id: participantId,
          content: outgoing,
          ...(attachments.length
            ? {
                attachments: attachments.map((attachment) => ({
                  filename: attachment.filename,
                  media_type: attachment.mediaType,
                  data: attachment.data,
                })),
              }
            : {}),
          ...(target !== MAIN_CHAT_TARGET ? { target, conversation_id: target } : {}),
        },
        chatToken,
      )
      setSharedNameTargets((current) => ({ ...current, [target]: true }))
      setConnectionDetail('')
      setMessagesByTarget((current) => ({
        ...current,
        [target]: (current[target] || []).map((message) =>
          message.id === localMessage.id ? { ...message, failed: false } : message,
        ),
      }))
    } catch {
      setPendingByTarget((current) => dropChatReplyPending(current, target))
      setMessagesByTarget((current) => ({
        ...current,
        [target]: (current[target] || []).map((message) =>
          message.id === localMessage.id ? { ...message, failed: true } : message,
        ),
      }))
      setConnectionDetail('chat.the_message_could_not_be_delivered_check_the')
    } finally {
      setIsSending(false)
    }
  }

  const sendMessage = async () => {
    const target = activeTarget
    const content = composerDocumentToText(draft).trim()
    const pending = pendingAttachments
    if (
      (!content && !pending.length) ||
      !streamIsReady ||
      isSending ||
      targetUnavailable ||
      attachmentsBlocked
    ) {
      if (content && !streamIsReady)
        setConnectionDetail('chat.sse_is_not_connected_yet_please_wait_before')
      return
    }

    let attachments: ChatAttachment[]
    try {
      attachments = await Promise.all(pending.map(({ file }) => readAttachmentFile(file)))
    } catch {
      setConnectionDetail('chat.the_attachment_could_not_be_read_try_again')
      return
    }
    const localMessage = createMessage('user', content, null, attachments)
    setMessagesByTarget((current) => {
      const existing = current[target] ?? loadChatHistory(profile.clientId, target, t)
      return { ...current, [target]: [...existing, localMessage].slice(-MAX_STORED_MESSAGES) }
    })
    messageScroll.setFollowing(true)
    updateTargetDraft(target, emptyComposerDocument())
    setTargetAttachments(target, () => [])
    await dispatchMessage(target, localMessage, attachments)
  }

  const retryMessage = async (message: ChatMessage) => {
    if (!streamIsReady || isSending || targetUnavailable) return
    const target = activeTarget
    setMessagesByTarget((current) => ({
      ...current,
      [target]: (current[target] || []).map((item) =>
        item.id === message.id ? { ...item, failed: false } : item,
      ),
    }))
    await dispatchMessage(target, message, message.attachments ?? [])
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void sendMessage()
  }

  const handleNameSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const nextName = normalizeName(nameDraft)
    if (!nextName) {
      setNameError('chat.please_enter_your_name_first')
      return
    }

    const nextToken = tokenDraft.trim()
    setChatToken(nextToken)

    const isNewIdentity = nextName !== userName
    const nextProfile = { ...profile, name: nextName }
    persistChatProfile(nextProfile)
    setProfile(nextProfile)
    profileRef.current = nextProfile
    setNameDraft(nextName)
    setNameError('')
    setIsProfileEditorOpen(false)

    if (isNewIdentity) {
      setParticipantId(participantIdFor(nextProfile))
      setPendingByTarget({})
      setSharedNameTargets({})
      setMessagesByTarget({
        [activeTarget]: loadChatHistory(nextProfile.clientId, activeTarget, t),
      })
    }
    setConnectionGeneration((current) => current + 1)
    setShouldConnect(true)
  }

  const openProfileEditor = () => {
    setNameDraft(userName)
    setNameError('')
    setTokenDraft(chatToken)
    setIsProfileEditorOpen(true)
  }

  const toggleDesktopNotifications = async () => {
    if (typeof Notification === 'undefined') {
      setNotificationPermission('unsupported')
      setConnectionDetail('chat.this_browser_does_not_support_desktop')
      return
    }

    if (desktopNotificationsActive) {
      persistNotificationPreference(false)
      notificationsEnabledRef.current = false
      setNotificationsEnabled(false)
      setConnectionDetail('chat.desktop_notifications_are_off')
      return
    }

    let permission = Notification.permission
    if (permission === 'default') {
      try {
        permission = await Notification.requestPermission()
      } catch {
        permission = 'denied'
      }
    }
    setNotificationPermission(permission)
    if (permission === 'granted') {
      persistNotificationPreference(true)
      notificationsEnabledRef.current = true
      setNotificationsEnabled(true)
      setConnectionDetail('chat.desktop_notifications_are_on')
      return
    }

    persistNotificationPreference(false)
    notificationsEnabledRef.current = false
    setNotificationsEnabled(false)
    setConnectionDetail(
      permission === 'denied'
        ? 'chat.desktop_notifications_are_blocked_enable_them'
        : 'chat.desktop_notifications_were_not_enabled_you_can',
    )
  }

  const requestConfirm = useConfirm()
  const clearStoredMessages = () => {
    void (async () => {
      const ok = await requestConfirm({
        title: t('chat.clear_this_browsers_saved_history_for_this'),
        tone: 'danger',
        confirmLabel: t('common.clear_2'),
      })
      if (!ok) return
      setMessagesByTarget((current) => ({ ...current, [activeTarget]: [] }))
      try {
        window.localStorage.removeItem(chatHistoryKey(profile.clientId, activeTarget))
      } catch {
        // 接下来的本次会话仍会保留为空白状态。
      }
    })()
  }

  const openChatWith = (target: string) => {
    openRef.current = true
    setOpen(true)
    setSpritePickerOpen(false)
    setHeaderPickerOpen(false)
    selectTarget(target)
  }

  const closeChat = () => {
    openRef.current = false
    setOpen(false)
  }

  // 左下角「精灵」按钮：只有一个精灵时点击＝直接开聊，多个精灵时展开向上选人浮层。
  const handleSpriteTrigger = () => {
    if (chatSprites.length === 1) {
      openChatWith(spriteChatTarget(chatSprites[0].id))
      return
    }
    setSpritePickerOpen((current) => !current)
  }

  const selectTargetAndClose = (target: string) => {
    selectTarget(target)
    setHeaderPickerOpen(false)
    setSpritePickerOpen(false)
  }

  const status = t(connectionCopy(connection))
  const connected = connection === 'connected'
  const visibleConnectionDetail = localizedConnectionDetail(connectionDetail, t)
  const mainUnread = unreadCounts[MAIN_CHAT_TARGET] || 0
  const spriteUnread = chatSprites.reduce(
    (total, sprite) => total + (unreadCounts[spriteChatTarget(sprite.id)] || 0),
    0,
  )
  const spriteTriggerLabel =
    chatSprites.length === 1 ? chatSprites[0]!.name : String(chatSprites.length)
  const activeRole = activeSprite ? activeSprite.role || t('common.sprite') : t('common.primary')

  // 顶栏对象标识：主线用品牌徽标，精灵用它自己的首字与配色。
  const objectMark = activeSprite ? (
    <span
      className={cc('chat-object-mark')}
      data-tone={avatarTone(activeSprite.name)}
      aria-hidden="true"
    >
      <Sparkles size={14} />
    </span>
  ) : (
    <img className={cc('chat-object-mark')} src="/favicon.png" alt="" />
  )

  // 底部胶囊里的浮层＝「选一个精灵就开聊」；顶栏里的浮层＝在当前窗口内切换对象。
  const renderSpritePicker = (mode: 'dock' | 'header') => {
    const pick = (target: string) =>
      mode === 'dock' ? openChatWith(target) : selectTargetAndClose(target)
    const includeMain = mode === 'header'
    return (
      <div
        className={cc('chat-picker')}
        role="group"
        aria-label={t('chat.choose_a_sprite_to_chat_with')}
      >
        {includeMain && (
          <button
            type="button"
            className={cc(`chat-picker-row${activeTarget === MAIN_CHAT_TARGET ? ' active' : ''}`)}
            onClick={() => pick(MAIN_CHAT_TARGET)}
          >
            <img className={cc('chat-avatar')} src="/favicon.png" alt="" />
            <span className={cc('chat-picker-copy')}>
              <b>{counterpartName}</b>
            </span>
            {mainUnread > 0 && (
              <span className={cc('chat-unread-pill')}>{unreadBadgeText(mainUnread)}</span>
            )}
          </button>
        )}
        {chatSprites.map((sprite) => {
          const target = spriteChatTarget(sprite.id)
          const unread = unreadCounts[target] || 0
          const isActive = sprite.status === 'active'
          return (
            <button
              type="button"
              key={sprite.id}
              className={cc(`chat-picker-row${activeTarget === target ? ' active' : ''}`)}
              onClick={() => pick(target)}
            >
              <span
                className={cc('chat-avatar')}
                data-tone={avatarTone(sprite.name)}
                aria-hidden="true"
              >
                <Sparkles size={14} />
              </span>
              <span className={cc('chat-picker-copy')}>
                <b>{sprite.name}</b>
                <small>{sprite.role || sprite.id}</small>
              </span>
              <span className={cc('chat-picker-state')} data-active={isActive || undefined}>
                <i className={cc('chat-state-dot')} aria-hidden="true" />
                {t(isActive ? 'common.active' : 'common.sleeping')}
              </span>
              {unread > 0 && (
                <span className={cc('chat-unread-pill')}>{unreadBadgeText(unread)}</span>
              )}
            </button>
          )
        })}
      </div>
    )
  }

  const renderMessage = (message: ChatMessage) => {
    const bubble = message.bubble
    const clock = formatTime(message.createdAt, undefined, { hour: '2-digit', minute: '2-digit' })
    if (bubble?.kind === 'handoff') {
      return (
        <div className={cc(`chat-handoff phase-${bubble.phase || 'unknown'}`)} key={message.id}>
          <span className={cc('chat-handoff-mark')} aria-hidden="true">
            {bubble.spriteName ? '✦' : '🫧'}
          </span>
          <span>{bubbleHandoffCopy(bubble, t)}</span>
          <code title={bubble.id}>{bubble.spriteName || bubble.id}</code>
        </div>
      )
    }
    const bubbleReply = bubble?.kind === 'reply'
    const content =
      bubbleReply && message.content.startsWith(BUBBLE_REPLY_PREFIX)
        ? message.content.slice(BUBBLE_REPLY_PREFIX.length).trimStart()
        : message.content
    const speaker =
      message.role === 'assistant' &&
      message.actor &&
      message.actor !== 'main' &&
      message.actor !== activeTarget
        ? message.actorName || message.actor
        : ''
    // 图片按缩略图、其它文件按共享的附件卡渲染；两者共用同一条附件列表。
    const media = message.attachments?.length ? (
      <AttachmentStrip className={cc('chat-message-media')} layout="grid">
        {message.attachments.map((attachment, attachmentIndex) => {
          const key = `${attachment.filename}-${attachmentIndex}`
          if (!attachment.mediaType.startsWith('image/')) {
            return (
              <AttachmentChip
                key={key}
                className={cc('chat-file-chip')}
                name={attachment.filename}
                size={attachment.size}
              />
            )
          }
          const source = `data:${attachment.mediaType};base64,${attachment.data}`
          return (
            <AttachmentItem key={key}>
              <a href={source} target="_blank" rel="noreferrer" download={attachment.filename}>
                <img src={source} alt={attachment.filename} loading="lazy" />
                <small>{attachment.filename}</small>
              </a>
            </AttachmentItem>
          )
        })}
      </AttachmentStrip>
    ) : null

    if (message.role === 'user') {
      return (
        <div className={cc('chat-row chat-row-user')} key={message.id}>
          {(content || media || message.failed) && (
            <MessageBubble
              align="end"
              className={cc('chat-user-message')}
              surfaceClassName={cc('chat-bubble')}
              header={
                <div className={cc('chat-message-head chat-message-head-user')}>
                  <b>{userName || t('chat.me')}</b>
                  <time className={cc('chat-message-time')}>{clock}</time>
                </div>
              }
              text={content}
              mentions={spriteMentions}
              attachments={media}
              copyLabel={t('chat.copy_message')}
              copiedLabel={t('common.copied')}
              copyCodeLabel={t('common.copy_code')}
              copiedCodeLabel={t('common.copied')}
              footer={
                message.failed ? (
                  <span className={cc('chat-failed-state')}>
                    <span>{t('chat.failed_to_send')}</span>
                    <Button
                      type="button"
                      size="sm"
                      disabled={!streamIsReady || isSending || targetUnavailable}
                      onClick={() => void retryMessage(message)}
                    >
                      {t('chat.retry')}
                    </Button>
                  </span>
                ) : undefined
              }
            />
          )}
        </div>
      )
    }
    return (
      <div className={cc('chat-row chat-row-assistant')} key={message.id}>
        <img className={cc('chat-avatar-mark')} src="/favicon.png" alt="" />
        <MessageBubble
          className={cc('chat-message')}
          text={content}
          mentions={spriteMentions}
          copyLabel={t('chat.copy_message')}
          copiedLabel={t('common.copied')}
          copyCodeLabel={t('common.copy_code')}
          copiedCodeLabel={t('common.copied')}
          header={
            <>
              <div className={cc('chat-message-head')}>
                <b>{speaker || targetName}</b>
                <span className={cc('chat-message-role')}>{activeRole}</span>
                <time className={cc('chat-message-time')}>{clock}</time>
              </div>
              {message.connectionStatus && (
                <span className={cc('chat-message-note')}>
                  <strong>
                    {(() => {
                      const meta = channelMetaMap.get(message.connectionStatus.channel)
                      if (meta) return t('chat.channel_connection', { channel: meta.label })
                      return t(
                        message.connectionStatus.channel === 'weixin'
                          ? 'chat.weixin_claw_connection'
                          : 'chat.channel_connection_2',
                      )
                    })()}
                  </strong>
                  <em>{t(message.connectionStatus.status)}</em>
                </span>
              )}
              {bubbleReply && (
                <span className={cc('chat-message-note chat-message-bubble')}>
                  <span aria-hidden="true">🫧</span>
                  {t('chat.direct_bubble_reply')}
                  <code title={bubble.id}>{bubble.id}</code>
                </span>
              )}
            </>
          }
          attachments={media}
        />
      </div>
    )
  }

  const sidebar = isFullPage ? (
    <aside className={cc('chat-sidebar')} aria-label={t('chat.chat')}>
      <div className={cc('chat-sidebar-head')}>
        <b>{t('chat.chat')}</b>
      </div>
      <div
        className={cc('chat-sidebar-list')}
        role="tablist"
        aria-label={t('chat.conversation_target')}
      >
        <span className={cc('chat-sidebar-group')}>{t('chat.primary_partner')}</span>
        <button
          type="button"
          role="tab"
          aria-selected={activeTarget === MAIN_CHAT_TARGET}
          className={cc(`chat-conv${activeTarget === MAIN_CHAT_TARGET ? ' active' : ''}`)}
          onClick={() => selectTarget(MAIN_CHAT_TARGET)}
        >
          <img className={cc('chat-conv-mark')} src="/favicon.png" alt="" />
          <span className={cc('chat-conv-copy')}>
            <b>{counterpartName}</b>
          </span>
          <i className={cc('chat-state-dot')} data-active aria-hidden="true" />
          {mainUnread > 0 && (
            <span className={cc('chat-unread-pill')}>{unreadBadgeText(mainUnread)}</span>
          )}
        </button>
        {chatSprites.length > 0 && (
          <span className={cc('chat-sidebar-group')}>
            {t('chat.sprites_count', { count: chatSprites.length })}
          </span>
        )}
        {chatSprites.map((sprite) => {
          const target = spriteChatTarget(sprite.id)
          const unread = unreadCounts[target] || 0
          return (
            <button
              type="button"
              role="tab"
              key={sprite.id}
              aria-selected={activeTarget === target}
              className={cc(`chat-conv${activeTarget === target ? ' active' : ''}`)}
              onClick={() => selectTarget(target)}
            >
              <span
                className={cc('chat-avatar chat-conv-avatar')}
                data-tone={avatarTone(sprite.name)}
                aria-hidden="true"
              >
                <Sparkles size={14} />
              </span>
              <span className={cc('chat-conv-copy')}>
                <b>{sprite.name}</b>
                <small>{sprite.role || sprite.id}</small>
              </span>
              <i
                className={cc('chat-state-dot')}
                data-active={sprite.status === 'active' || undefined}
                title={t(sprite.status === 'active' ? 'common.active' : 'common.sleeping')}
                aria-hidden="true"
              />
              {unread > 0 && (
                <span className={cc('chat-unread-pill')}>{unreadBadgeText(unread)}</span>
              )}
            </button>
          )
        })}
      </div>
      <p className={cc('chat-sidebar-note')}>
        {t('chat.talk_to_sprites_one_to_one_right_in_the_browser')}
      </p>
    </aside>
  ) : null

  return (
    <>
      <FloatingCapsule className={cc('chat-launcher')} hidden={open}>
        {chatSprites.length > 0 && (
          <button
            type="button"
            className={cc('chat-dock-sprites')}
            onClick={handleSpriteTrigger}
            aria-expanded={chatSprites.length > 1 ? spritePickerOpen : undefined}
            aria-label={
              chatSprites.length > 1
                ? t('chat.choose_a_sprite_to_chat_with')
                : t('chat.chat_with_name', { name: spriteTriggerLabel })
            }
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>{t('common.sprite')}</span>
            <span className={cc('chat-dock-sep')} aria-hidden="true">
              ·
            </span>
            <span className={cc('chat-dock-count')}>{spriteTriggerLabel}</span>
            {spriteUnread > 0 && (
              <span className={cc('chat-dock-unread')}>{unreadBadgeText(spriteUnread)}</span>
            )}
            {chatSprites.length > 1 && (
              <ChevronUp
                size={16}
                aria-hidden="true"
                className={cc('chat-dock-chevron')}
                data-open={spritePickerOpen || undefined}
              />
            )}
          </button>
        )}
        {chatSprites.length > 0 && <span className={cc('chat-dock-divider')} aria-hidden="true" />}
        <button
          type="button"
          className={cc('chat-launcher-open')}
          onClick={() => openChatWith(MAIN_CHAT_TARGET)}
          aria-label={
            mainUnread
              ? t('chat.chat_with_name_count_unread_messages', {
                  name: counterpartName,
                  count: mainUnread,
                })
              : t('chat.chat_with_name', { name: counterpartName })
          }
          aria-expanded={open}
          aria-controls="coworker-chat"
        >
          <span className={cc('chat-launcher-dot')} aria-hidden="true" />
          <span>{t('chat.chat_with_name', { name: counterpartName })}</span>
          {mainUnread > 0 && (
            <span className={cc('chat-launcher-unread')} aria-hidden="true">
              {unreadBadgeText(mainUnread)}
            </span>
          )}
        </button>
        {spritePickerOpen && renderSpritePicker('dock')}
      </FloatingCapsule>

      <div
        className={cc(
          `chat-overlay ${open ? 'open' : ''} ${isFullPage ? 'chat-overlay-page' : ''}`,
        )}
        onMouseDown={(event) => {
          if (!isFullPage && event.target === event.currentTarget) closeChat()
        }}
        aria-hidden={!open}
      >
        <section
          id="coworker-chat"
          className={cc(
            `chat-modal ${userName ? '' : 'chat-modal-name'} ${isFullPage ? 'chat-modal-page' : ''}`,
          )}
          role="dialog"
          aria-modal="true"
          aria-label={t('chat.talk_to_name', { name: targetName })}
        >
          {sidebar}
          <div className={cc('chat-panel')}>
            <header className={cc('chat-header')}>
              <div className={cc('chat-object')} data-switcher={showTargetSwitcher || undefined}>
                {showTargetSwitcher && (
                  <button
                    type="button"
                    className={cc('chat-object-switch')}
                    onClick={() => setHeaderPickerOpen((current) => !current)}
                    aria-expanded={headerPickerOpen}
                    aria-label={t('chat.conversation_target')}
                  >
                    {activeSprite ? (
                      <span
                        className={cc('chat-object-mark chat-object-mark-spark')}
                        aria-hidden="true"
                      >
                        <Sparkles size={14} />
                      </span>
                    ) : (
                      objectMark
                    )}
                    <span className={cc('chat-object-name')}>{targetName}</span>
                    {totalUnread > 0 && (
                      <span className={cc('chat-unread-pill')}>{unreadBadgeText(totalUnread)}</span>
                    )}
                    <ChevronDown size={14} aria-hidden="true" />
                  </button>
                )}
                <span className={cc('chat-object-info')}>
                  {objectMark}
                  <span className={cc('chat-object-name')}>{targetName}</span>
                </span>
                <span className={cc('chat-connection')} data-state={connection}>
                  <i className={cc('chat-connection-dot')} aria-hidden="true" />
                  {status}
                </span>
                {activeBubble && (
                  <Tag className={cc('chat-bubble-live')} tone="attention" title={activeBubble.id}>
                    <span aria-hidden="true">{activeBubble.spriteName ? '✦ ' : '🫧 '}</span>
                    {activeBubble.spriteName
                      ? t('chat.name_has_taken_over', { name: activeBubble.spriteName })
                      : t('chat.id_active', { id: activeBubble.id })}
                  </Tag>
                )}
                {headerPickerOpen && (
                  <div className={cc('chat-object-menu')}>{renderSpritePicker('header')}</div>
                )}
              </div>
              <div className={cc('chat-header-actions')}>
                <button
                  type="button"
                  className={cc('chat-tool-button')}
                  onClick={() => setIsFullPage((current) => !current)}
                  aria-label={isFullPage ? t('common.collapse') : t('chat.full_page')}
                  title={isFullPage ? t('common.collapse') : t('chat.full_page')}
                  aria-pressed={isFullPage}
                >
                  {isFullPage ? (
                    <Minimize2 size={13} aria-hidden="true" />
                  ) : (
                    <Maximize2 size={13} aria-hidden="true" />
                  )}
                  <span>{isFullPage ? t('common.collapse') : t('chat.full_page')}</span>
                </button>
                {userName && (
                  <button
                    type="button"
                    className={cc(
                      `chat-icon-button chat-notification-toggle ${desktopNotificationsActive ? 'active' : ''}`,
                    )}
                    onClick={() => void toggleDesktopNotifications()}
                    aria-label={t(
                      desktopNotificationsActive
                        ? 'chat.disable_desktop_notifications'
                        : 'chat.enable_desktop_notifications',
                    )}
                    aria-pressed={desktopNotificationsActive}
                    title={t(
                      desktopNotificationsActive
                        ? 'chat.disable_desktop_notifications'
                        : 'chat.enable_desktop_notifications',
                    )}
                  >
                    {desktopNotificationsActive ? (
                      <Bell size={13} aria-hidden="true" />
                    ) : (
                      <BellOff size={13} aria-hidden="true" />
                    )}
                  </button>
                )}
                {userName && (
                  <button
                    type="button"
                    className={cc('chat-user-chip')}
                    onClick={openProfileEditor}
                    aria-label={t('chat.edit_name_name', { name: userName })}
                  >
                    <UserRound size={13} aria-hidden="true" />
                    <span title={userName}>{userName}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={cc('chat-icon-button chat-close')}
                  onClick={closeChat}
                  aria-label={t('chat.close_chat')}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </header>

            {!userName ? (
              <div className={cc('chat-name-step')}>
                <div className={cc('chat-name-mark')} aria-hidden="true">
                  <SignalMark />
                  <span>{t('chat.your_name_is_the_first_signal_in_this')}</span>
                </div>
                <div className={cc('chat-name-copy')}>
                  <p>
                    {t('chat.leave_a_name_first_and_name_can_speak_with_you', {
                      name: counterpartName,
                    })}
                  </p>
                </div>
                <form className={cc('chat-name-form')} onSubmit={handleNameSubmit}>
                  <label htmlFor="chat-user-name">{t('chat.your_name')}</label>
                  <Input
                    ref={nameInputRef}
                    id="chat-user-name"
                    type="text"
                    value={nameDraft}
                    onChange={(event) => {
                      setNameDraft(event.target.value)
                      if (nameError) setNameError('')
                    }}
                    placeholder={t('chat.for_example_lin')}
                    autoComplete="name"
                    maxLength={40}
                  />
                  {nameError && (
                    <p className={cc('chat-name-error')} role="alert">
                      {t(nameError)}
                    </p>
                  )}
                  <label htmlFor="chat-user-token">{t('chat.communication_token_optional')}</label>
                  <Input
                    className={sharedStyles['credential-username']}
                    type="text"
                    name="username"
                    value={COMMUNICATION_CREDENTIAL_USERNAME}
                    autoComplete={COMMUNICATION_USERNAME_AUTOCOMPLETE}
                    readOnly
                    tabIndex={-1}
                    aria-hidden="true"
                  />
                  <Input
                    id="chat-user-token"
                    type="password"
                    name="password"
                    value={tokenDraft}
                    onChange={(event) => setTokenDraft(event.target.value)}
                    placeholder={t('common.api_communication_token_or_administrator_token')}
                    autoComplete={COMMUNICATION_PASSWORD_AUTOCOMPLETE}
                    maxLength={4096}
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    className={cc('chat-name-start')}
                    disabled={!nameDraft.trim()}
                  >
                    <span>{t('chat.start_chatting')}</span>
                    <Send size={15} aria-hidden="true" />
                  </Button>
                </form>
                <p className={cc('chat-name-note')}>
                  {t('chat.your_name_is_used_to_establish_this_connection')}
                </p>
                <p className={cc('chat-name-note')}>
                  {t('common.the_communication_token_stays_in_this_browser')}
                </p>
              </div>
            ) : isProfileEditorOpen ? (
              <div className={cc('chat-profile-editor')}>
                <div className={cc('chat-profile-ident')} aria-hidden="true">
                  <span>
                    <UserRound size={17} />
                  </span>
                  <p>{t('chat.this_name_appears_here_and_is_part_of_the')}</p>
                </div>
                <form className={cc('chat-profile-form')} onSubmit={handleNameSubmit}>
                  <label htmlFor="chat-profile-name">{t('chat.your_name')}</label>
                  <Input
                    ref={nameInputRef}
                    id="chat-profile-name"
                    type="text"
                    value={nameDraft}
                    onChange={(event) => {
                      setNameDraft(event.target.value)
                      if (nameError) setNameError('')
                    }}
                    autoComplete="name"
                    maxLength={40}
                  />
                  {nameError && (
                    <p className={cc('chat-name-error')} role="alert">
                      {t(nameError)}
                    </p>
                  )}
                  <label htmlFor="chat-profile-token">
                    {t('chat.communication_token_optional')}
                  </label>
                  <Input
                    className={sharedStyles['credential-username']}
                    type="text"
                    name="username"
                    value={COMMUNICATION_CREDENTIAL_USERNAME}
                    autoComplete={COMMUNICATION_USERNAME_AUTOCOMPLETE}
                    readOnly
                    tabIndex={-1}
                    aria-hidden="true"
                  />
                  <Input
                    id="chat-profile-token"
                    type="password"
                    name="password"
                    value={tokenDraft}
                    onChange={(event) => setTokenDraft(event.target.value)}
                    placeholder={t('common.api_communication_token_or_administrator_token')}
                    autoComplete={COMMUNICATION_PASSWORD_AUTOCOMPLETE}
                    maxLength={4096}
                  />
                  <div className={cc('chat-profile-actions')}>
                    <Button
                      type="submit"
                      variant="primary"
                      className={cc('chat-name-start')}
                      disabled={!nameDraft.trim()}
                    >
                      <span>{t('chat.save_reconnect')}</span>
                      <Send size={15} aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      className={cc('chat-profile-cancel')}
                      variant="ghost"
                      onClick={() => {
                        setNameDraft(userName)
                        setNameError('')
                        setTokenDraft(chatToken)
                        setIsProfileEditorOpen(false)
                      }}
                    >
                      {t('common.cancel')}
                    </Button>
                  </div>
                </form>
                <div className={cc('chat-history-control')}>
                  <div>
                    <strong>{t('chat.local_chat_history')}</strong>
                    <p>
                      {t('chat.count_messages_saved_for_this_conversation', {
                        count: messages.length,
                      })}
                    </p>
                  </div>
                  <Button
                    type="button"
                    className={cc('chat-history-danger')}
                    variant="danger"
                    onClick={clearStoredMessages}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    {t('chat.clear_history')}
                  </Button>
                </div>
                <p className={cc('chat-profile-note')}>
                  {t('chat.this_chat_copy_stays_only_in_this_browser_and')}
                </p>
                <p className={cc('chat-profile-note')}>
                  {t('common.the_communication_token_stays_in_this_browser')}
                </p>
              </div>
            ) : (
              <>
                <div className={cc('chat-messages-shell')}>
                  <div
                    ref={messageScroll.viewport}
                    className={cc('chat-messages')}
                    aria-live="polite"
                    aria-label={t('chat.names_chat_history', { name: targetName })}
                    onScroll={messageScroll.onScroll}
                  >
                    <div className={cc('chat-messages-column')}>
                      {targetUnavailable && (
                        <div className={cc('chat-target-unavailable')} role="alert">
                          <TriangleAlert size={16} aria-hidden="true" />
                          <span>{t('chat.this_sprite_is_archived_or_unavailable_you')}</span>
                          <button
                            type="button"
                            className={cc('chat-link-button')}
                            onClick={() => selectTarget(MAIN_CHAT_TARGET)}
                          >
                            {t('common.back_to_main_line')}
                          </button>
                        </div>
                      )}
                      {!messages.length && !targetUnavailable && (
                        <div className={cc('chat-empty')}>
                          <SignalMark />
                          <p>
                            {t('chat.tell_name_what_you_want_to_think_through_or', {
                              name: targetName,
                            })}
                          </p>
                        </div>
                      )}
                      {messages.map(renderMessage)}
                      {pendingReplies > 0 && (
                        <div className={cc('chat-typing')} role="status">
                          <span className={cc('chat-typing-dots')} aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                          <span>
                            {activeBubble?.spriteName
                              ? t('chat.name_is_working_on_it', { name: activeBubble.spriteName })
                              : activeBubble
                                ? t('chat.bubble_is_working')
                                : activeSpriteId
                                  ? t('chat.name_is_working_on_it', { name: targetName })
                                  : t('chat.name_is_composing_a_reply', { name: counterpartName })}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                  {!messageScroll.atBottom && (
                    <JumpToBottomButton
                      className={cc('chat-jump-bottom')}
                      label={t('chat.back_to_bottom')}
                      onClick={messageScroll.scrollToBottom}
                    />
                  )}
                </div>

                {!connected && (
                  <p className={cc('chat-connection-note')} role="status">
                    {status}
                    {visibleConnectionDetail ? ` · ${visibleConnectionDetail}` : ''}
                  </p>
                )}

                <ChatComposer
                  className={cc('chat-composer')}
                  surfaceClassName={cc('chat-composer-card')}
                  actionsClassName={cc('chat-composer-actions')}
                  onSubmit={handleSubmit}
                  label={
                    <label className={sharedStyles['sr-only']} htmlFor="chat-composer-input">
                      {t('chat.message_to_name', { name: targetName })}
                    </label>
                  }
                  header={
                    pendingAttachments.length > 0 ? (
                      <div className={cc('chat-composer-top')}>
                        <PendingAttachments
                          className={cc('chat-pending')}
                          entries={pendingAttachments}
                          onRemove={removePendingAttachment}
                          removeLabel={(file) =>
                            t('chat.remove_attachment_name', { name: file.name })
                          }
                          disabled={!streamIsReady || isSending || targetUnavailable}
                          maxBytes={MAX_CHAT_ATTACHMENT_BYTES}
                          sizeError={t('chat.each_attachment_must_stay_under_limit', {
                            limit: '20 MB',
                          })}
                        />
                      </div>
                    ) : undefined
                  }
                  drop={{
                    disabled: !streamIsReady || isSending || targetUnavailable,
                    label: t('chat.drop_files_to_attach'),
                    onDropFiles: addPendingFiles,
                  }}
                  tools={
                    <>
                      <AttachmentPicker
                        label={
                          <>
                            <Plus size={18} aria-hidden="true" />
                            <span className={sharedStyles['sr-only']}>
                              {t('chat.add_attachment')}
                            </span>
                          </>
                        }
                        count={pendingAttachments.length}
                        maxCount={MAX_CHAT_ATTACHMENT_COUNT}
                        disabled={!streamIsReady || isSending || targetUnavailable}
                        onAdd={addPendingAttachments}
                      />
                      {visibleChatTools.map((entry) => {
                        const Tool = entry.contribution.Component
                        return (
                          <PluginErrorBoundary
                            key={`${entry.pluginId}:${entry.contribution.id}`}
                            pluginId={entry.pluginId}
                            compact
                          >
                            <Tool pluginId={entry.pluginId} />
                          </PluginErrorBoundary>
                        )
                      })}
                    </>
                  }
                  editor={{
                    editorRef: composerRef,
                    className: cc('chat-composer-input'),
                    id: 'chat-composer-input',
                    value: draft,
                    onChange: (next) => updateTargetDraft(activeTarget, next),
                    onPasteFiles: addPendingFiles,
                    triggers: spriteTriggers,
                    placeholder: targetUnavailable
                      ? t('chat.this_sprite_is_no_longer_available_return_to')
                      : streamIsReady
                        ? t('chat.message_name_markdown_sprite_drop_or_paste_files', {
                            name: targetName,
                          })
                        : t('chat.connecting_to_sse_2'),
                    disabled: !streamIsReady || isSending || targetUnavailable,
                    'aria-label': t('chat.message_to_name', { name: targetName }),
                  }}
                  send={{
                    className: cc('chat-send'),
                    disabled:
                      !streamIsReady || isSending || targetUnavailable || attachmentsBlocked,
                    'aria-label': t('chat.send'),
                    children: <ArrowUp size={16} aria-hidden="true" />,
                  }}
                />
              </>
            )}
          </div>
        </section>
      </div>
    </>
  )
}
