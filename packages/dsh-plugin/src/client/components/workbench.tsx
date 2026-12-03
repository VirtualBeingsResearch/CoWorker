import * as React from 'react'
import {
  IconCheckOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  IconNewChatOutlineRegular,
  IconPaperclipOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
  IconUserOutlineRegular,
  IconUsersOutlineRegular,
  ReferenceIconRegular,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type {
  ChannelView,
  CoworkerUiState,
  RoomMemberInput,
  RoomView,
  UiAttachment,
  UiMessage,
} from '../types.js'
import { roleLabel } from '../i18n.js'
import { Markdown, markdownLabels } from './markdown.js'
import { CoworkerSettings } from './settings.js'
import {
  Badge,
  Button,
  CheckboxControl,
  EmptyState,
  ErrorBanner,
  Field,
  IconButton,
  Select,
  StatusDot,
  TextInput,
  colors,
  radii,
} from './ui.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string
type RoomAttentionMode = NonNullable<RoomMemberInput['attention_mode']>
type RoomPolicy = 'main_only' | 'member_modes'

const ATTENTION_MODES: readonly RoomAttentionMode[] = [
  'immediate',
  'mention_only',
  'mention_or_badge',
  'digest',
  'badge',
]

interface AvailableRoomMember {
  /** Stable selection key; also used to match an existing room member. */
  key: string
  id: string
  kind: RoomMemberInput['kind']
  display_name: string
  attention_mode: RoomAttentionMode
  participant_id?: string
}

export interface WorkbenchProps {
  t: Translate
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}

function channelKey(coworkerId: string, channelId: string): string {
  return `${coworkerId}::${channelId}`
}

function actorColor(actor: string): string {
  if (actor === 'user') return colors.brand
  if (actor.startsWith('sprite:')) return 'var(--dsw-static-violet-400, #a78bfa)'
  if (actor.startsWith('bubble:')) return 'var(--dsw-alias-state-warn-secondary, #f59e0b)'
  if (actor.startsWith('local_agent:')) return colors.success
  return 'var(--dsw-static-blue-450, #60a5fa)'
}

function formatTime(value: string): string {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return ''
  return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function memberName(member: Record<string, unknown>): string {
  return (
    (typeof member['display_name'] === 'string' && member['display_name']) ||
    (typeof member['id'] === 'string' && member['id']) ||
    'member'
  )
}

function memberId(member: Record<string, unknown>): string {
  return (typeof member['id'] === 'string' && member['id']) || memberName(member)
}

function memberKindLabel(t: Translate, kind: RoomMemberInput['kind']): string {
  if (kind === 'main') return t('roles.main')
  if (kind === 'sprite') return t('roles.sprite')
  if (kind === 'user') return t('roles.user')
  return t('roles.localAgent')
}

/** Match an available member against a server-shaped room member. */
function roomMemberMatches(
  available: AvailableRoomMember,
  member: Record<string, unknown>,
): boolean {
  const kind = typeof member['kind'] === 'string' ? member['kind'] : ''
  const id = typeof member['id'] === 'string' ? member['id'] : ''
  const participant = typeof member['participant_id'] === 'string' ? member['participant_id'] : ''
  if (available.kind === 'main') return kind === 'main' || id === 'main'
  if (available.kind === 'sprite') {
    return (
      kind === 'sprite' &&
      (id === available.id || participant === available.id || `sprite:${id}` === available.id)
    )
  }
  return kind === available.kind && id === available.id
}

function attentionModeOf(
  member: Record<string, unknown> | undefined,
  fallback: RoomAttentionMode,
): RoomAttentionMode {
  const mode =
    member && typeof member['attention_mode'] === 'string' ? member['attention_mode'] : ''
  return (ATTENTION_MODES as readonly string[]).includes(mode)
    ? (mode as RoomAttentionMode)
    : fallback
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readFileAsAttachment(file: File): Promise<UiAttachment> {
  return new Promise<UiAttachment>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('failed to read file'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve({
        filename: file.name || 'attachment',
        media_type: file.type || 'application/octet-stream',
        data: comma >= 0 ? result.slice(comma + 1) : result,
      })
    }
    reader.readAsDataURL(file)
  })
}

function ToastStack(props: {
  t: Translate
  toasts: CoworkerUiState['toasts']
  actions: CoworkerStore
  openPanel?: () => void
}): React.ReactElement {
  const { t, toasts, actions, openPanel } = props
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        maxWidth: 360,
      },
    },
    toasts.map((toast) =>
      React.createElement(
        'div',
        {
          key: toast.id,
          style: {
            background: colors.bgRaised,
            color: colors.label,
            border: `0.5px solid ${colors.borderStrong}`,
            borderRadius: radii.md,
            boxShadow: 'var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.12))',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            animation: 'cw-toast-in .18s ease-out',
          },
        },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 } },
          React.createElement(StatusDot, { status: 'online' }),
          React.createElement('strong', null, toast.actorName || toast.coworkerName),
          React.createElement(
            'span',
            { style: { color: colors.labelSecondary, fontSize: 11 } },
            formatTime(toast.timestamp),
          ),
          React.createElement(
            IconButton,
            {
              title: t('toast.dismiss'),
              onClick: () => actions.dismissToast(toast.id),
            },
            React.createElement(IconCloseOutlineRegular, { size: 14 }),
          ),
        ),
        React.createElement(
          'div',
          {
            onClick: () => {
              openPanel?.()
              actions.navigateToast(toast)
            },
            style: { cursor: 'pointer', fontSize: 12, lineHeight: 1.45, opacity: 0.92 },
          },
          toast.text,
        ),
        React.createElement(
          Button,
          {
            small: true,
            onClick: () => {
              openPanel?.()
              actions.navigateToast(toast)
            },
          },
          t('toast.open'),
        ),
      ),
    ),
  )
}

function MessageRow(props: {
  t: Translate
  message: UiMessage
  labels: MarkdownLabels
  onQuote: (message: UiMessage) => void
}): React.ReactElement {
  const { t, message, labels, onQuote } = props
  const color = actorColor(message.actor)
  const display = message.actorName || roleLabel(t, message.actor)
  const user = message.fromUser
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: user ? 'flex-end' : 'stretch',
        padding: '8px 0',
        opacity: message.pending ? 0.7 : 1,
      },
    },
    React.createElement(
      'div',
      {
        style: user
          ? {
              maxWidth: 680,
              width: 'fit-content',
              background: 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08))',
              borderRadius: radii.lg,
              padding: '10px 14px',
            }
          : { width: '100%', padding: '2px 0' },
      },
      React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            marginBottom: user ? 4 : 6,
          },
        },
        user
          ? null
          : React.createElement(
              'span',
              {
                style: {
                  width: 22,
                  height: 22,
                  borderRadius: 7,
                  background: colors.bgSoft,
                  border: `0.5px solid ${color}`,
                  color,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 10,
                  fontWeight: 700,
                  flex: '0 0 auto',
                },
              },
              display.slice(0, 2).toUpperCase(),
            ),
        React.createElement(
          'strong',
          {
            style: {
              fontSize: user ? 12 : 13,
              fontWeight: 600,
              color: user ? colors.label : color,
            },
          },
          display,
        ),
        React.createElement(
          'span',
          { style: { fontSize: 11, color: colors.labelTertiary } },
          roleLabel(t, message.actor),
        ),
        React.createElement(
          'span',
          { style: { fontSize: 11, color: colors.labelTertiary } },
          formatTime(message.timestamp),
        ),
        message.failed ? React.createElement(Badge, { tone: 'danger' }, 'failed') : null,
        message.pending ? React.createElement(Badge, { tone: 'warning' }, '…') : null,
        React.createElement('span', { style: { flex: 1 } }),
        React.createElement(
          IconButton,
          { title: t('chat.quote'), onClick: () => onQuote(message) },
          React.createElement(ReferenceIconRegular, { kind: 'session', size: 14 }),
        ),
      ),
      React.createElement(
        'div',
        {
          style: {
            color: message.failed ? colors.danger : colors.label,
            overflowWrap: 'anywhere',
          },
        },
        React.createElement(Markdown, { text: message.text, labels }),
      ),
      message.attachments && message.attachments.length > 0
        ? React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 } },
            message.attachments.map((attachment, index) => {
              const item =
                attachment && typeof attachment === 'object'
                  ? (attachment as Record<string, unknown>)
                  : {}
              const name =
                (typeof item['filename'] === 'string' && item['filename']) ||
                (typeof item['name'] === 'string' && item['name']) ||
                `attachment ${index + 1}`
              return React.createElement(
                Badge,
                { key: index, className: 'cw-tag-gap' },
                React.createElement(IconPaperclipOutlineRegular, { size: 12 }),
                React.createElement('span', null, name),
              )
            }),
          )
        : null,
      message.mentions && message.mentions.length > 0
        ? React.createElement(
            'div',
            { style: { marginTop: 4 } },
            React.createElement(Badge, { tone: 'brand' }, `@${message.mentions.join(' @')}`),
          )
        : null,
    ),
  )
}

function RoomComposer(props: {
  t: Translate
  channel: ChannelView | null
  room: RoomView | null
  actions: CoworkerStore
  draft: string
  setDraft: (value: string) => void
  attachments: readonly UiAttachment[]
  setAttachments: (value: readonly UiAttachment[]) => void
  quote: UiMessage | null
  setQuote: (value: UiMessage | null) => void
  onSend: () => void
}): React.ReactElement {
  const {
    t,
    channel,
    room,
    draft,
    setDraft,
    attachments,
    setAttachments,
    quote,
    setQuote,
    onSend,
  } = props
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
  const [mentionQuery, setMentionQuery] = React.useState<string | null>(null)
  const members = (channel?.members ?? room?.members ?? []).filter(
    (member) => typeof member === 'object',
  )
  const filtered = members.filter((member) =>
    mentionQuery === null
      ? false
      : `${memberId(member)} ${memberName(member)}`
          .toLowerCase()
          .includes(mentionQuery.toLowerCase()),
  )

  const updateDraft = (value: string): void => {
    setDraft(value)
    const match = /(?:^|\s)@([A-Za-z0-9._:-]*)$/.exec(value)
    setMentionQuery(match ? (match[1] ?? '') : null)
  }

  const insertMention = (member: Record<string, unknown>): void => {
    const id = memberId(member)
    const replaced = draft.replace(/(?:^|\s)@([A-Za-z0-9._:-]*)$/, (whole) => {
      const prefix = whole.startsWith(' ') ? ' ' : ''
      return `${prefix}@${id} `
    })
    setDraft(replaced)
    setMentionQuery(null)
    textareaRef.current?.focus()
  }

  return React.createElement(
    'div',
    {
      style: {
        padding: '10px 24px 16px',
        background: colors.bg,
        display: 'flex',
        justifyContent: 'center',
      },
    },
    React.createElement(
      'div',
      { className: 'cw-composer' },
      quote
        ? React.createElement(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                margin: '10px 14px 0',
                borderLeft: `3px solid ${colors.brand}`,
                padding: '2px 8px',
                fontSize: 12,
                color: colors.labelSecondary,
                background: colors.bgHover,
                borderRadius: 4,
              },
            },
            React.createElement(
              'span',
              { style: { flex: 1 } },
              `${t('chat.quoteReply')}: ${quote.text.slice(0, 120)}`,
            ),
            React.createElement(
              IconButton,
              { title: t('common.close'), onClick: () => setQuote(null) },
              React.createElement(IconCloseOutlineRegular, { size: 14 }),
            ),
          )
        : null,
      attachments.length > 0
        ? React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 4, padding: '8px 14px 0' } },
            attachments.map((attachment, index) =>
              React.createElement(
                Badge,
                {
                  key: `${attachment.filename}-${index}`,
                  className: 'cw-tag-gap',
                },
                React.createElement(IconPaperclipOutlineRegular, { size: 12 }),
                React.createElement('span', null, attachment.filename),
                React.createElement(
                  IconButton,
                  {
                    title: t('chat.removeAttachment'),
                    className: 'cw-attachment-remove',
                    onClick: () => setAttachments(attachments.filter((_, i) => i !== index)),
                  },
                  React.createElement(IconCloseOutlineRegular, { size: 12 }),
                ),
              ),
            ),
          )
        : null,
      filtered.length > 0
        ? React.createElement(
            'div',
            {
              style: {
                margin: '8px 14px 0',
                border: `0.5px solid ${colors.borderStrong}`,
                borderRadius: radii.sm,
                background: colors.bgRaised,
                maxHeight: 160,
                overflow: 'auto',
                padding: 4,
              },
            },
            filtered.slice(0, 8).map((member) =>
              React.createElement(
                Button,
                {
                  key: memberId(member),
                  variant: 'ghost',
                  className: 'cw-mention-option',
                  onClick: () => insertMention(member),
                },
                React.createElement(Badge, null, String(member['kind'] ?? 'member')),
                React.createElement('span', null, memberName(member)),
                React.createElement(
                  'span',
                  { style: { color: colors.labelSecondary, fontSize: 11 } },
                  memberId(member),
                ),
              ),
            ),
          )
        : null,
      React.createElement('textarea', {
        ref: textareaRef,
        value: draft,
        rows: 2,
        placeholder:
          channel?.kind === 'room'
            ? t('room.placeholder')
            : t('chat.placeholder', { name: channel?.label ?? '' }),
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
          updateDraft(event.target.value),
        onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key === 'Escape') {
            setMentionQuery(null)
            return
          }
          if (event.key === 'Enter' && !event.shiftKey && mentionQuery === null) {
            event.preventDefault()
            onSend()
          }
        },
      }),
      React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '4px 10px 8px 14px',
            minHeight: 40,
            boxSizing: 'border-box',
          },
        },
        React.createElement(
          IconButton,
          {
            title: t('chat.attach'),
            onClick: () => inputRef.current?.click(),
          },
          React.createElement(IconPaperclipOutlineRegular, { size: 14 }),
        ),
        React.createElement(
          'span',
          {
            style: {
              flex: 1,
              minWidth: 0,
              fontSize: 11,
              color: colors.labelTertiary,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          },
          channel?.kind === 'room' && members.length > 0
            ? `${members.length} ${t('room.members')} · ${t('chat.composerHint')}`
            : t('chat.composerHint'),
        ),
        React.createElement(
          Button,
          {
            primary: true,
            icon: React.createElement(IconSendOutlineRegular, { size: 14 }),
            onClick: onSend,
            disabled: !draft.trim() && attachments.length === 0,
            style: { borderRadius: 999, padding: '4px 16px' },
          },
          t('chat.send'),
        ),
      ),
      React.createElement('input', {
        ref: inputRef,
        type: 'file',
        multiple: true,
        style: { display: 'none' },
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
          const files = Array.from(event.target.files ?? []).slice(0, 5)
          event.target.value = ''
          if (files.length === 0) return
          void Promise.all(files.map(readFileAsAttachment)).then((items) => {
            setAttachments([...attachments, ...items].slice(0, 5))
          })
        },
      }),
    ),
  )
}

export function CoworkerWorkbench(props: WorkbenchProps): React.ReactElement {
  const { t, useCoworker, actions } = props
  const state = useCoworker((snapshot) => snapshot)
  const activeCoworker =
    state.coworkers.find((coworker) => coworker.id === state.activeCoworkerId) ?? null
  const detail = state.activeCoworkerId ? state.details[state.activeCoworkerId] : null
  const channels = detail?.channels ?? []
  const activeChannel = channels.find((channel) => channel.id === state.activeChannelId) ?? null
  const room =
    activeChannel?.kind === 'room'
      ? (detail?.rooms.find((item) => `room:${item.id}` === activeChannel.id) ?? null)
      : null
  const messages = state.activeCoworkerId
    ? (state.messages[channelKey(state.activeCoworkerId, state.activeChannelId)] ?? [])
    : []
  const [draft, setDraft] = React.useState('')
  const [attachments, setAttachments] = React.useState<readonly UiAttachment[]>([])
  const [quote, setQuote] = React.useState<UiMessage | null>(null)
  const [newRoomOpen, setNewRoomOpen] = React.useState(false)
  const [newRoomName, setNewRoomName] = React.useState('')
  const [newRoomDescription, setNewRoomDescription] = React.useState('')
  const [newRoomPolicy, setNewRoomPolicy] = React.useState<RoomPolicy>('main_only')
  const [newRoomMembers, setNewRoomMembers] = React.useState<string[]>(['main'])
  const [creatingRoom, setCreatingRoom] = React.useState(false)
  const [roomError, setRoomError] = React.useState<string | null>(null)
  const [membersOpen, setMembersOpen] = React.useState(false)
  const [memberSelections, setMemberSelections] = React.useState<
    Record<string, { selected: boolean; mode: RoomAttentionMode }>
  >({})
  const [memberPolicy, setMemberPolicy] = React.useState<RoomPolicy>('main_only')
  const [membersSaving, setMembersSaving] = React.useState(false)
  const [deletingRoom, setDeletingRoom] = React.useState(false)
  const [roomActionError, setRoomActionError] = React.useState<string | null>(null)
  const [roomActionNotice, setRoomActionNotice] = React.useState<string | null>(null)
  const scrollRef = React.useRef<HTMLDivElement | null>(null)
  const markdownChrome = React.useMemo(() => markdownLabels(t), [t])

  const availableMembers = React.useMemo<AvailableRoomMember[]>(() => {
    const list: AvailableRoomMember[] = [
      {
        key: 'main',
        id: 'main',
        kind: 'main',
        display_name: t('roles.main'),
        attention_mode: 'immediate',
      },
    ]
    const seen = new Set(['main'])
    for (const channel of channels) {
      if (channel.kind !== 'sprite' || seen.has(channel.id)) continue
      seen.add(channel.id)
      list.push({
        key: channel.id,
        id: channel.id,
        kind: 'sprite',
        display_name: channel.label,
        attention_mode: 'mention_only',
        participant_id: channel.id,
      })
    }
    // Keep every existing member visible when editing, even when its channel is
    // no longer listed (for example an offline sprite or a local agent).
    for (const member of room?.members ?? []) {
      if (typeof member !== 'object' || member === null) continue
      const kind =
        member['kind'] === 'user' ||
        member['kind'] === 'main' ||
        member['kind'] === 'sprite' ||
        member['kind'] === 'local_agent'
          ? (member['kind'] as RoomMemberInput['kind'])
          : null
      if (!kind) continue
      if (list.some((available) => roomMemberMatches(available, member))) continue
      const rawId = memberId(member)
      if (!rawId) continue
      const participant =
        typeof member['participant_id'] === 'string' ? member['participant_id'] : ''
      const id =
        kind === 'sprite'
          ? participant.startsWith('sprite:')
            ? participant
            : `sprite:${rawId}`
          : rawId
      if (seen.has(id)) continue
      seen.add(id)
      list.push({
        key: id,
        id,
        kind,
        display_name: memberName(member),
        attention_mode: attentionModeOf(member, kind === 'main' ? 'immediate' : 'mention_only'),
        ...(participant
          ? { participant_id: participant }
          : kind === 'sprite'
            ? { participant_id: `sprite:${rawId}` }
            : {}),
      })
    }
    return list
  }, [channels, room, t])

  React.useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages.length, state.activeChannelId])

  React.useEffect(() => {
    setDraft('')
    setAttachments([])
    setQuote(null)
    setMembersOpen(false)
    setRoomActionError(null)
    setRoomActionNotice(null)
  }, [state.activeCoworkerId, state.activeChannelId])

  const send = (): void => {
    const text = draft.trim()
    if (!text && attachments.length === 0) return
    const payload = {
      text: draft,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(quote ? { quote: quote.text } : {}),
    }
    setDraft('')
    setAttachments([])
    setQuote(null)
    void actions.sendMessage(payload)
  }

  const createRoomNow = (): void => {
    if (!newRoomName.trim() || creatingRoom) return
    const members: RoomMemberInput[] = availableMembers
      .filter((member) => newRoomMembers.includes(member.key))
      .map((member) => ({
        id: member.id,
        kind: member.kind,
        display_name: member.display_name,
        attention_mode: member.kind === 'main' ? 'immediate' : 'mention_only',
        ...(member.participant_id ? { participant_id: member.participant_id } : {}),
      }))
    setRoomError(null)
    setCreatingRoom(true)
    void actions
      .createRoom({
        name: newRoomName.trim(),
        ...(newRoomDescription.trim() ? { description: newRoomDescription.trim() } : {}),
        defaultUnmentionedPolicy: newRoomPolicy,
        members,
      })
      .then((created) => {
        if (!created) return
        setNewRoomName('')
        setNewRoomDescription('')
        setNewRoomMembers(['main'])
        setNewRoomPolicy('main_only')
        setNewRoomOpen(false)
        actions.selectChannel(`room:${created.id}`)
      })
      .catch((error: unknown) => {
        setRoomError(errorText(error))
      })
      .finally(() => setCreatingRoom(false))
  }

  const openMembers = (): void => {
    if (!room) return
    const next: Record<string, { selected: boolean; mode: RoomAttentionMode }> = {}
    for (const available of availableMembers) {
      const existing = room.members.find((member) => roomMemberMatches(available, member))
      next[available.key] = {
        selected: Boolean(existing),
        mode: attentionModeOf(existing, available.attention_mode),
      }
    }
    setMemberSelections(next)
    setMemberPolicy(
      (room.default_unmentioned_policy ?? room.defaultUnmentionedPolicy) === 'member_modes'
        ? 'member_modes'
        : 'main_only',
    )
    setRoomActionError(null)
    setRoomActionNotice(null)
    setMembersOpen(true)
  }

  const saveMembers = async (): Promise<void> => {
    if (!room || membersSaving) return
    setMembersSaving(true)
    setRoomActionError(null)
    setRoomActionNotice(null)
    try {
      const members: RoomMemberInput[] = []
      for (const available of availableMembers) {
        const selection = memberSelections[available.key]
        if (!selection?.selected) continue
        members.push({
          id: available.id,
          kind: available.kind,
          display_name: available.display_name,
          attention_mode: selection.mode,
          ...(available.participant_id ? { participant_id: available.participant_id } : {}),
        })
      }
      const updated = await actions.updateRoom(room.id, {
        members,
        defaultUnmentionedPolicy: memberPolicy,
      })
      if (!updated) throw new Error(t('common.error'))
      setRoomActionNotice(t('room.membersSaved'))
      setMembersOpen(false)
    } catch (error) {
      setRoomActionError(t('room.updateFailed', { message: errorText(error) }))
    } finally {
      setMembersSaving(false)
    }
  }

  const deleteCurrentRoom = async (): Promise<void> => {
    if (!room || deletingRoom) return
    if (
      typeof window !== 'undefined' &&
      typeof window.confirm === 'function' &&
      !window.confirm(t('room.deleteConfirm', { name: room.name }))
    ) {
      return
    }
    setDeletingRoom(true)
    setRoomActionError(null)
    setRoomActionNotice(null)
    try {
      const deleted = await actions.deleteRoom(room.id)
      if (!deleted) {
        throw new Error(actions.getSnapshot().error ?? t('common.error'))
      }
      setMembersOpen(false)
    } catch (error) {
      setRoomActionError(t('room.deleteFailed', { message: errorText(error) }))
    } finally {
      setDeletingRoom(false)
    }
  }

  const directChannels = channels.filter((channel) => channel.kind !== 'room')
  const roomChannels = channels.filter((channel) => channel.kind === 'room')

  const coworkerSwitch = state.coworkers.map((coworker) =>
    React.createElement(
      Button,
      {
        key: coworker.id,
        variant: 'ghost',
        title: `${coworker.displayName} · ${coworker.status}`,
        onClick: () => actions.selectCoworker(coworker.id),
        className: `cw-nav-row${coworker.id === state.activeCoworkerId ? ' is-active' : ''}`,
      },
      React.createElement(StatusDot, { status: coworker.status }),
      React.createElement(
        'span',
        { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        coworker.displayName,
      ),
      coworker.mode === 'relay' ? React.createElement(Badge, { tone: 'brand' }, 'E2EE') : null,
      coworker.local ? React.createElement(Badge, { tone: 'neutral' }, coworker.local.state) : null,
    ),
  )

  const channelRow = (channel: ChannelView, icon: React.ReactNode): React.ReactElement => {
    const unread = state.activeCoworkerId
      ? (state.unread[state.activeCoworkerId]?.[channel.id] ?? 0)
      : 0
    return React.createElement(
      Button,
      {
        key: channel.id,
        variant: 'ghost',
        onClick: () => actions.selectChannel(channel.id),
        className: `cw-nav-row${state.activeChannelId === channel.id ? ' is-active' : ''}`,
        style: { minHeight: 32, fontSize: 13 },
      },
      React.createElement('span', { style: { opacity: 0.8 } }, icon),
      React.createElement(
        'span',
        { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        channel.label,
      ),
      channel.thinking ? React.createElement(Badge, { tone: 'warning' }, '…') : null,
      unread > 0
        ? React.createElement(
            'span',
            {
              style: {
                background: colors.danger,
                color: colors.brandFg,
                borderRadius: 999,
                minWidth: 16,
                height: 16,
                padding: '0 4px',
                fontSize: 10,
                lineHeight: '16px',
                textAlign: 'center',
              },
            },
            unread > 99 ? '99+' : unread,
          )
        : null,
    )
  }

  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        height: '100%',
        minHeight: 0,
        color: colors.label,
        background: colors.bg,
        fontSize: 13,
      },
    },
    React.createElement(
      'nav',
      {
        className: 'cw-scroll',
        style: {
          width: 240,
          flex: '0 0 auto',
          borderRight: `0.5px solid ${colors.borderStrong}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          padding: 8,
          overflow: 'auto',
          boxSizing: 'border-box',
          background: colors.sidebarBg,
          fontFamily: 'var(--dsw-font-family)',
        },
      },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        React.createElement('strong', { style: { fontSize: 13, flex: 1 } }, t('nav.coworkers')),
        React.createElement(
          IconButton,
          { title: t('common.refresh'), onClick: () => void actions.loadBaseline() },
          React.createElement(IconRefreshOutlineRegular, { size: 14 }),
        ),
      ),
      coworkerSwitch.length === 0
        ? React.createElement(
            'div',
            { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.5 } },
            t('nav.empty'),
          )
        : coworkerSwitch,
      React.createElement(
        'div',
        {
          style: {
            fontSize: 10,
            textTransform: 'uppercase',
            color: colors.labelSecondary,
            marginTop: 4,
          },
        },
        t('nav.direct'),
      ),
      directChannels.map((channel) =>
        channelRow(
          channel,
          channel.kind === 'main'
            ? React.createElement(IconNewChatOutlineRegular, { size: 14 })
            : channel.kind === 'sprite'
              ? React.createElement(IconSparkleRegular, { size: 14 })
              : React.createElement(IconUserOutlineRegular, { size: 14 }),
        ),
      ),
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 4, marginTop: 4 } },
        React.createElement(
          'div',
          {
            style: {
              fontSize: 10,
              textTransform: 'uppercase',
              color: colors.labelSecondary,
              flex: 1,
            },
          },
          t('nav.rooms'),
        ),
        React.createElement(
          IconButton,
          { title: t('nav.newRoom'), onClick: () => setNewRoomOpen((open) => !open) },
          React.createElement(IconPlusOutlineRegular, { size: 14 }),
        ),
      ),
      roomChannels.length === 0
        ? React.createElement(
            'div',
            { style: { fontSize: 11, color: colors.labelSecondary } },
            t('room.empty'),
          )
        : roomChannels.map((channel) =>
            channelRow(channel, React.createElement(IconUsersOutlineRegular, { size: 14 })),
          ),
      newRoomOpen
        ? React.createElement(
            'div',
            {
              style: {
                border: `1px solid ${colors.border}`,
                borderRadius: 8,
                padding: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                background: colors.bg,
              },
            },
            React.createElement(
              Field,
              { label: t('room.name') },
              React.createElement(TextInput, {
                value: newRoomName,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setNewRoomName(event.target.value),
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.description') },
              React.createElement(TextInput, {
                value: newRoomDescription,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setNewRoomDescription(event.target.value),
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.policy') },
              React.createElement(Select, {
                value: newRoomPolicy,
                ariaLabel: t('room.policy'),
                onChange: (value) => setNewRoomPolicy(value as RoomPolicy),
                options: [
                  { value: 'main_only', label: t('room.policy.main_only') },
                  { value: 'member_modes', label: t('room.policy.member_modes') },
                ],
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.selectMembers'), hint: t('room.selectMembersHint') },
              React.createElement(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                availableMembers.length === 0
                  ? React.createElement(
                      'span',
                      { style: { fontSize: 11, color: colors.labelSecondary } },
                      t('room.noMembers'),
                    )
                  : availableMembers.map((member) =>
                      React.createElement(CheckboxControl, {
                        key: member.key,
                        checked: newRoomMembers.includes(member.key),
                        label: `${member.display_name} · ${memberKindLabel(t, member.kind)}`,
                        onChange: (next: boolean) =>
                          setNewRoomMembers((current) =>
                            next
                              ? [...new Set([...current, member.key])]
                              : current.filter((key) => key !== member.key),
                          ),
                      }),
                    ),
              ),
            ),
            roomError
              ? React.createElement(
                  'div',
                  { style: { color: colors.danger, fontSize: 11 } },
                  roomError,
                )
              : null,
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6 } },
              React.createElement(
                Button,
                {
                  small: true,
                  primary: true,
                  disabled: !newRoomName.trim() || creatingRoom,
                  onClick: createRoomNow,
                },
                creatingRoom ? t('room.membersSaving') : t('room.createAction'),
              ),
              React.createElement(
                Button,
                { small: true, onClick: () => setNewRoomOpen(false) },
                t('room.cancel'),
              ),
            ),
          )
        : null,
      React.createElement('div', { style: { flex: 1 } }),
      React.createElement(
        Button,
        {
          variant: 'ghost',
          className: `cw-nav-row${state.view === 'settings' ? ' is-active' : ''}`,
          onClick: () => actions.setView('settings'),
          style: { marginTop: 4 },
        },
        React.createElement(
          'span',
          { style: { opacity: 0.8 } },
          React.createElement(IconSettingsOutlineRegular, { size: 14 }),
        ),
        t('settings.open'),
      ),
    ),
    React.createElement(
      'main',
      {
        style: {
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          background: colors.bg,
          fontFamily: 'var(--dsw-font-family)',
        },
      },
      React.createElement(
        'header',
        {
          style: {
            borderBottom: `0.5px solid ${colors.border}`,
            padding: '10px 16px',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            minHeight: 52,
            boxSizing: 'border-box',
            background: colors.bg,
          },
        },
        state.view === 'settings'
          ? React.createElement(
              React.Fragment,
              null,
              React.createElement(
                Button,
                {
                  small: true,
                  icon: React.createElement(IconChevronLeftOutlineRegular, { size: 14 }),
                  onClick: () => actions.setView('chat'),
                },
                t('settings.backToChat'),
              ),
              React.createElement(
                'div',
                { style: { flex: 1, minWidth: 0 } },
                React.createElement(
                  'strong',
                  { style: { fontSize: 16, fontWeight: 500 } },
                  t('settings.title'),
                ),
              ),
            )
          : React.createElement(
              React.Fragment,
              null,
              React.createElement(
                'div',
                { style: { flex: 1, minWidth: 0 } },
                React.createElement(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  React.createElement(
                    'strong',
                    { style: { fontSize: 14, fontWeight: 600 } },
                    activeChannel?.label ?? t('panel.title'),
                  ),
                  activeCoworker
                    ? React.createElement(StatusDot, { status: activeCoworker.status })
                    : null,
                  activeCoworker
                    ? React.createElement(Badge, null, activeCoworker.displayName)
                    : null,
                  room
                    ? React.createElement(
                        Badge,
                        { tone: 'neutral' },
                        `${room.members.length} ${t('room.members')}`,
                      )
                    : null,
                  room
                    ? React.createElement(
                        Badge,
                        { tone: 'brand' },
                        `${t('room.read')} #${String(
                          state.roomCursors[`room:${room.id}`]?.['last_read_seq'] ?? 0,
                        )}`,
                      )
                    : null,
                ),
                activeCoworker?.detail
                  ? React.createElement(
                      'div',
                      { style: { fontSize: 11, color: colors.labelSecondary, marginTop: 2 } },
                      activeCoworker.detail,
                    )
                  : null,
              ),
              room
                ? React.createElement(
                    React.Fragment,
                    null,
                    React.createElement(
                      Button,
                      {
                        small: true,
                        icon: React.createElement(IconUsersOutlineRegular, { size: 14 }),
                        onClick: openMembers,
                      },
                      t('room.manageMembers'),
                    ),
                    React.createElement(
                      Button,
                      {
                        small: true,
                        danger: true,
                        disabled: deletingRoom,
                        icon: React.createElement(IconTrashOutlineRegular, { size: 14 }),
                        onClick: () => void deleteCurrentRoom(),
                      },
                      deletingRoom ? t('room.deleting') : t('room.delete'),
                    ),
                  )
                : null,
              React.createElement(
                Button,
                {
                  small: true,
                  icon: React.createElement(IconSettingsOutlineRegular, { size: 14 }),
                  onClick: () => actions.setView('settings'),
                },
                t('settings.open'),
              ),
              React.createElement(
                Button,
                {
                  small: true,
                  icon: React.createElement(IconCheckOutlineRegular, { size: 14 }),
                  onClick: () => actions.markRead(state.activeChannelId, true),
                },
                t('room.read'),
              ),
            ),
      ),
      state.view === 'settings'
        ? React.createElement(
            'div',
            { style: { flex: 1, minHeight: 0, overflow: 'hidden' } },
            React.createElement(CoworkerSettings, { t, useCoworker, actions }),
          )
        : React.createElement(
            React.Fragment,
            null,
            room && (roomActionError || roomActionNotice)
              ? React.createElement(
                  'div',
                  {
                    role: roomActionError ? 'alert' : 'status',
                    style: {
                      padding: '6px 16px',
                      fontSize: 12,
                      color: roomActionError ? colors.danger : colors.success,
                      background: colors.bgSoft,
                      borderBottom: `0.5px solid ${colors.border}`,
                    },
                  },
                  roomActionError ?? roomActionNotice,
                )
              : null,
            room && membersOpen
              ? React.createElement(
                  'section',
                  {
                    style: {
                      padding: '10px 16px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      background: colors.bgSoft,
                      borderBottom: `0.5px solid ${colors.border}`,
                    },
                  },
                  React.createElement(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    React.createElement(
                      'strong',
                      { style: { fontSize: 13, flex: 1 } },
                      t('room.memberList'),
                    ),
                    React.createElement(
                      Button,
                      { small: true, onClick: () => setMembersOpen(false) },
                      t('common.close'),
                    ),
                  ),
                  availableMembers.length === 0
                    ? React.createElement(EmptyState, null, t('room.noMembers'))
                    : availableMembers.map((member) => {
                        const selection = memberSelections[member.key] ?? {
                          selected: false,
                          mode: member.attention_mode,
                        }
                        return React.createElement(
                          'div',
                          {
                            key: member.key,
                            style: {
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              flexWrap: 'wrap',
                            },
                          },
                          React.createElement(
                            'div',
                            { style: { flex: 1, minWidth: 180 } },
                            React.createElement(CheckboxControl, {
                              checked: selection.selected,
                              label: `${member.display_name} · ${memberKindLabel(t, member.kind)}`,
                              onChange: (next: boolean) =>
                                setMemberSelections((current) => ({
                                  ...current,
                                  [member.key]: { ...selection, selected: next },
                                })),
                            }),
                          ),
                          selection.selected
                            ? React.createElement(
                                'div',
                                { style: { width: 210 } },
                                React.createElement(Select, {
                                  value: selection.mode,
                                  size: 'sm',
                                  ariaLabel: t('room.attentionMode'),
                                  onChange: (value) =>
                                    setMemberSelections((current) => ({
                                      ...current,
                                      [member.key]: {
                                        ...selection,
                                        mode: value as RoomAttentionMode,
                                      },
                                    })),
                                  options: ATTENTION_MODES.map((mode) => ({
                                    value: mode,
                                    label: t(`room.attention.${mode}`),
                                  })),
                                }),
                              )
                            : null,
                        )
                      }),
                  React.createElement(
                    Field,
                    { label: t('room.policy') },
                    React.createElement(Select, {
                      value: memberPolicy,
                      ariaLabel: t('room.policy'),
                      onChange: (value) => setMemberPolicy(value as RoomPolicy),
                      options: [
                        { value: 'main_only', label: t('room.policy.main_only') },
                        { value: 'member_modes', label: t('room.policy.member_modes') },
                      ],
                    }),
                  ),
                  React.createElement(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    React.createElement(
                      Button,
                      {
                        small: true,
                        primary: true,
                        disabled: membersSaving || deletingRoom,
                        onClick: () => void saveMembers(),
                      },
                      membersSaving ? t('room.membersSaving') : t('room.saveMembers'),
                    ),
                    React.createElement(
                      Button,
                      { small: true, onClick: () => setMembersOpen(false) },
                      t('room.cancel'),
                    ),
                  ),
                )
              : null,
            room
              ? React.createElement(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 4,
                      padding: '6px 16px',
                      borderBottom: `0.5px solid ${colors.border}`,
                      background: colors.bgSoft,
                    },
                  },
                  room.members.map((member) =>
                    React.createElement(
                      Badge,
                      {
                        key: memberId(member),
                        tone: 'neutral',
                        className: 'cw-tag-gap',
                      },
                      React.createElement(
                        Badge,
                        null,
                        memberKindLabel(
                          t,
                          member['kind'] === 'user' ||
                            member['kind'] === 'main' ||
                            member['kind'] === 'sprite' ||
                            member['kind'] === 'local_agent'
                            ? (member['kind'] as RoomMemberInput['kind'])
                            : 'local_agent',
                        ),
                      ),
                      memberName(member),
                      typeof member['attention_mode'] === 'string'
                        ? React.createElement(
                            'span',
                            { style: { opacity: 0.7 } },
                            (ATTENTION_MODES as readonly string[]).includes(
                              member['attention_mode'],
                            )
                              ? t(`room.attention.${member['attention_mode']}`)
                              : member['attention_mode'],
                          )
                        : null,
                    ),
                  ),
                  React.createElement('span', { style: { flex: 1 } }),
                  React.createElement(
                    Badge,
                    { tone: 'brand' },
                    (room.default_unmentioned_policy ?? room.defaultUnmentionedPolicy) ===
                      'member_modes'
                      ? t('room.policy.member_modes')
                      : t('room.policy.main_only'),
                  ),
                )
              : null,
            React.createElement(
              'div',
              {
                ref: scrollRef,
                className: 'cw-scroll',
                style: { flex: 1, overflow: 'auto', minHeight: 0 },
              },
              React.createElement(
                'div',
                {
                  style: {
                    maxWidth: 820,
                    width: '100%',
                    margin: '0 auto',
                    padding: '16px 24px',
                    boxSizing: 'border-box',
                  },
                },
                React.createElement(ErrorBanner, {
                  message: state.error,
                  onRetry: () => void actions.loadBaseline(),
                  retryLabel: t('common.retry'),
                }),
                messages.length === 0
                  ? React.createElement(
                      EmptyState,
                      null,
                      React.createElement(
                        'div',
                        null,
                        activeCoworker ? t('chat.empty') : t('nav.empty'),
                      ),
                      state.coworkers.length === 0
                        ? React.createElement(
                            'div',
                            { style: { marginTop: 14 } },
                            React.createElement(
                              Button,
                              {
                                primary: true,
                                onClick: () => actions.setView('settings'),
                              },
                              t('settings.openAdd'),
                            ),
                          )
                        : null,
                    )
                  : messages.map((message) =>
                      React.createElement(MessageRow, {
                        key: message.id,
                        t,
                        message,
                        labels: markdownChrome,
                        onQuote: setQuote,
                      }),
                    ),
              ),
            ),
            React.createElement(RoomComposer, {
              t,
              channel: activeChannel,
              room,
              actions,
              draft,
              setDraft,
              attachments,
              setAttachments,
              quote,
              setQuote,
              onSend: send,
            }),
          ),
    ),
  )
}

export function CoworkerToastOverlay(props: {
  t: Translate
  useToasts: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
  openPanel?: () => void
}): React.ReactElement {
  const toasts = props.useToasts((state) => state.toasts)
  if (toasts.length === 0) return React.createElement(React.Fragment, null)
  return React.createElement(
    'div',
    {
      style: {
        position: 'fixed',
        right: 18,
        bottom: 18,
        zIndex: 60,
        pointerEvents: 'auto',
      },
    },
    React.createElement(ToastStack, {
      t: props.t,
      toasts,
      actions: props.actions,
      ...(props.openPanel ? { openPanel: props.openPanel } : {}),
    }),
  )
}

export { ToastStack }
