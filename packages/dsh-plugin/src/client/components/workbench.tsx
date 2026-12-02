import * as React from 'react'
import type { CoworkerStore } from '../store.js'
import type {
  ChannelView,
  CoworkerDetail,
  CoworkerUiState,
  CoworkerView,
  RoomView,
  UiAttachment,
  UiMessage,
} from '../types.js'
import { roleLabel } from '../i18n.js'
import { AttentionPanel } from './attention.js'
import { Markdown } from './markdown.js'
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  Field,
  IconButton,
  StatusDot,
  colors,
  inputStyle,
} from './ui.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string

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
  if (actor.startsWith('sprite:')) return '#a78bfa'
  if (actor.startsWith('bubble:')) return '#f59e0b'
  if (actor.startsWith('local_agent:')) return colors.success
  return '#60a5fa'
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
            border: `1px solid ${colors.borderStrong}`,
            borderRadius: 10,
            boxShadow: '0 8px 24px rgba(0,0,0,.28)',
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
            '×',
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
  onQuote: (message: UiMessage) => void
}): React.ReactElement {
  const { t, message, onQuote } = props
  const color = actorColor(message.actor)
  const display = message.actorName || roleLabel(t, message.actor)
  return React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        gap: 8,
        padding: '7px 2px',
        alignItems: 'flex-start',
        opacity: message.pending ? 0.7 : 1,
      },
    },
    React.createElement(
      'div',
      {
        style: {
          width: 26,
          height: 26,
          borderRadius: 8,
          background: `${color}22`,
          border: `1px solid ${color}66`,
          color,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 11,
          fontWeight: 700,
          flex: '0 0 auto',
          marginTop: 1,
        },
      },
      display.slice(0, 2).toUpperCase(),
    ),
    React.createElement(
      'div',
      { style: { flex: 1, minWidth: 0 } },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 } },
        React.createElement('strong', { style: { fontSize: 12, color } }, display),
        React.createElement(
          Badge,
          { tone: message.fromUser ? 'brand' : 'neutral' },
          roleLabel(t, message.actor),
        ),
        React.createElement(
          'span',
          { style: { fontSize: 10, color: colors.labelSecondary } },
          formatTime(message.timestamp),
        ),
        message.failed ? React.createElement(Badge, { tone: 'danger' }, 'failed') : null,
        message.pending ? React.createElement(Badge, { tone: 'warning' }, '…') : null,
        React.createElement('span', { style: { flex: 1 } }),
        React.createElement(
          IconButton,
          { title: t('chat.quote'), onClick: () => onQuote(message) },
          '❝',
        ),
      ),
      React.createElement(
        'div',
        {
          style: {
            fontSize: 13,
            lineHeight: 1.55,
            color: message.failed ? colors.danger : colors.label,
            overflowWrap: 'anywhere',
          },
        },
        React.createElement(Markdown, { text: message.text }),
      ),
      message.attachments && message.attachments.length > 0
        ? React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
            message.attachments.map((attachment, index) => {
              const item =
                attachment && typeof attachment === 'object'
                  ? (attachment as Record<string, unknown>)
                  : {}
              const name =
                (typeof item['filename'] === 'string' && item['filename']) ||
                (typeof item['name'] === 'string' && item['name']) ||
                `attachment ${index + 1}`
              return React.createElement(Badge, { key: index }, `📎 ${name}`)
            }),
          )
        : null,
      message.mentions && message.mentions.length > 0
        ? React.createElement(
            'div',
            { style: { marginTop: 2 } },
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
        borderTop: `1px solid ${colors.border}`,
        padding: '8px 12px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        background: colors.bg,
      },
    },
    quote
      ? React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              borderLeft: `3px solid ${colors.brand}`,
              padding: '2px 8px',
              fontSize: 11,
              color: colors.labelSecondary,
              background: colors.bgSoft,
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
            '×',
          ),
        )
      : null,
    attachments.length > 0
      ? React.createElement(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
          attachments.map((attachment, index) =>
            React.createElement(
              'span',
              {
                key: `${attachment.filename}-${index}`,
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11,
                  color: colors.labelSecondary,
                  border: `1px solid ${colors.border}`,
                  borderRadius: 999,
                  padding: '1px 6px',
                },
              },
              `📎 ${attachment.filename}`,
              React.createElement(
                IconButton,
                {
                  title: t('chat.removeAttachment'),
                  onClick: () => setAttachments(attachments.filter((_, i) => i !== index)),
                },
                '×',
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
              border: `1px solid ${colors.borderStrong}`,
              borderRadius: 8,
              background: colors.bgRaised,
              maxHeight: 160,
              overflow: 'auto',
              padding: 4,
            },
          },
          filtered.slice(0, 8).map((member) =>
            React.createElement(
              'div',
              {
                key: memberId(member),
                onClick: () => insertMention(member),
                style: {
                  padding: '4px 6px',
                  borderRadius: 5,
                  cursor: 'pointer',
                  display: 'flex',
                  gap: 6,
                  alignItems: 'center',
                  fontSize: 12,
                },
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
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 6, alignItems: 'flex-end' } },
      React.createElement(
        'div',
        { style: { flex: 1, display: 'flex', flexDirection: 'column', gap: 4 } },
        React.createElement('textarea', {
          ref: textareaRef,
          value: draft,
          rows: 3,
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
          style: {
            ...inputStyle,
            resize: 'vertical',
            minHeight: 64,
            maxHeight: 220,
            fontFamily: 'inherit',
            lineHeight: 1.5,
          },
        }),
      ),
      React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        React.createElement(
          IconButton,
          { title: t('chat.attach'), onClick: () => inputRef.current?.click() },
          '📎',
        ),
        React.createElement(
          Button,
          { primary: true, onClick: onSend, disabled: !draft.trim() && attachments.length === 0 },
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
    React.createElement(
      'div',
      {
        style: {
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: 11,
          color: colors.labelSecondary,
        },
      },
      React.createElement('span', null, t('chat.sending')),
      channel?.kind === 'room' && members.length > 0
        ? React.createElement('span', null, `${members.length} ${t('room.members')}`)
        : null,
    ),
  )
}

function AttentionRail(props: {
  t: Translate
  detail: CoworkerDetail | null
  coworker: CoworkerView | null
  actions: CoworkerStore
}): React.ReactElement {
  const { t, detail, coworker, actions } = props
  const snapshot = detail?.attention
  const ownerList = Array.isArray(snapshot?.['owners'])
    ? (snapshot['owners'] as unknown[]).filter(
        (owner): owner is Record<string, unknown> =>
          Boolean(owner) && typeof owner === 'object' && !Array.isArray(owner),
      )
    : []
  return React.createElement(
    'aside',
    {
      className: 'cw-scroll',
      style: {
        width: 264,
        flex: '0 0 auto',
        borderLeft: `1px solid ${colors.border}`,
        padding: 12,
        overflow: 'auto',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        background: colors.bgSoft,
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
      React.createElement(
        'strong',
        { style: { fontSize: 13 } },
        coworker?.displayName ?? 'Coworker',
      ),
      coworker ? React.createElement(StatusDot, { status: coworker.status }) : null,
    ),
    coworker
      ? React.createElement(
          'div',
          {
            style: {
              fontSize: 11,
              color: colors.labelSecondary,
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
            },
          },
          React.createElement(
            'div',
            null,
            coworker.mode === 'relay'
              ? t('settings.mode.relay')
              : coworker.mode === 'local'
                ? t('settings.mode.local')
                : t('settings.mode.direct'),
          ),
          React.createElement('div', null, coworker.baseUrl || coworker.local?.url || '—'),
          React.createElement(
            'div',
            null,
            `latency ${coworker.latencyMs ?? '—'}${coworker.latencyMs === null ? '' : ' ms'}`,
          ),
          coworker.local
            ? React.createElement(
                'div',
                null,
                `${t('settings.llmBridge')}: ${coworker.local.llmBridge.state}`,
              )
            : null,
        )
      : null,
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
      React.createElement('strong', { style: { fontSize: 13 } }, t('attention.title')),
      React.createElement(
        Button,
        { small: true, onClick: () => actions.setView('attention') },
        t('common.refresh'),
      ),
    ),
    ownerList.length === 0
      ? React.createElement(
          'div',
          { style: { fontSize: 12, color: colors.labelSecondary } },
          t('attention.empty'),
        )
      : ownerList.map((owner) => {
          const focus = Array.isArray(owner['active_focus']) ? owner['active_focus'] : []
          const locks =
            owner['l0_locks'] && typeof owner['l0_locks'] === 'object'
              ? Object.keys(owner['l0_locks'] as Record<string, unknown>)
              : []
          return React.createElement(
            'div',
            {
              key: String(owner['owner_id']),
              style: {
                border: `1px solid ${colors.border}`,
                borderRadius: 8,
                padding: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              },
            },
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 4 } },
              React.createElement('strong', { style: { fontSize: 12 } }, String(owner['owner_id'])),
              React.createElement(Badge, null, `v${String(owner['version'] ?? 1)}`),
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 3 } },
              focus.length === 0
                ? React.createElement(
                    'span',
                    { style: { fontSize: 11, color: colors.labelSecondary } },
                    t('common.none'),
                  )
                : focus.map((item, index) =>
                    React.createElement(Badge, { key: index, tone: 'brand' }, String(item)),
                  ),
            ),
            locks.length > 0
              ? React.createElement(
                  'div',
                  { style: { fontSize: 11, color: colors.warning } },
                  `L0: ${locks.join(', ')}`,
                )
              : null,
          )
        }),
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
  const [newRoomPolicy, setNewRoomPolicy] = React.useState<'main_only' | 'member_modes'>(
    'main_only',
  )
  const [roomError, setRoomError] = React.useState<string | null>(null)
  const scrollRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages.length, state.activeChannelId])

  React.useEffect(() => {
    setDraft('')
    setAttachments([])
    setQuote(null)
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

  const directChannels = channels.filter((channel) => channel.kind !== 'room')
  const roomChannels = channels.filter((channel) => channel.kind === 'room')

  const coworkerSwitch = state.coworkers.map((coworker) =>
    React.createElement(
      'button',
      {
        key: coworker.id,
        type: 'button',
        title: `${coworker.displayName} · ${coworker.status}`,
        onClick: () => actions.selectCoworker(coworker.id),
        style: {
          appearance: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          width: '100%',
          textAlign: 'left',
          padding: '5px 7px',
          borderRadius: 7,
          cursor: 'pointer',
          border: `1px solid ${coworker.id === state.activeCoworkerId ? colors.borderStrong : 'transparent'}`,
          background: coworker.id === state.activeCoworkerId ? colors.bgRaised : 'transparent',
          color: colors.label,
          fontSize: 12,
        },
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

  const channelRow = (channel: ChannelView, icon: string): React.ReactElement => {
    const unread = state.activeCoworkerId
      ? (state.unread[state.activeCoworkerId]?.[channel.id] ?? 0)
      : 0
    return React.createElement(
      'button',
      {
        key: channel.id,
        type: 'button',
        onClick: () => actions.selectChannel(channel.id),
        style: {
          appearance: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          width: '100%',
          textAlign: 'left',
          padding: '4px 7px',
          borderRadius: 7,
          cursor: 'pointer',
          border: 'none',
          background: state.activeChannelId === channel.id ? colors.bgRaised : 'transparent',
          color: colors.label,
          fontSize: 12,
        },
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
                color: '#fff',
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
          width: 232,
          flex: '0 0 auto',
          borderRight: `1px solid ${colors.border}`,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: 10,
          overflow: 'auto',
          boxSizing: 'border-box',
          background: colors.bgSoft,
        },
      },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        React.createElement('strong', { style: { fontSize: 13, flex: 1 } }, t('nav.coworkers')),
        React.createElement(
          IconButton,
          { title: t('common.refresh'), onClick: () => void actions.loadBaseline() },
          '↻',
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
        channelRow(channel, channel.kind === 'main' ? '◆' : channel.kind === 'sprite' ? '✦' : '•'),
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
          '+',
        ),
      ),
      roomChannels.length === 0
        ? React.createElement(
            'div',
            { style: { fontSize: 11, color: colors.labelSecondary } },
            t('room.empty'),
          )
        : roomChannels.map((channel) => channelRow(channel, '#')),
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
              React.createElement('input', {
                value: newRoomName,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setNewRoomName(event.target.value),
                style: inputStyle,
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.description') },
              React.createElement('input', {
                value: newRoomDescription,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setNewRoomDescription(event.target.value),
                style: inputStyle,
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.policy') },
              React.createElement(
                'select',
                {
                  value: newRoomPolicy,
                  onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
                    setNewRoomPolicy(event.target.value as 'main_only' | 'member_modes'),
                  style: inputStyle,
                },
                React.createElement('option', { value: 'main_only' }, t('room.policy.main_only')),
                React.createElement(
                  'option',
                  { value: 'member_modes' },
                  t('room.policy.member_modes'),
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
                  disabled: !newRoomName.trim(),
                  onClick: () => {
                    setRoomError(null)
                    void actions
                      .createRoom({
                        name: newRoomName.trim(),
                        ...(newRoomDescription.trim()
                          ? { description: newRoomDescription.trim() }
                          : {}),
                        defaultUnmentionedPolicy: newRoomPolicy,
                      })
                      .then((created) => {
                        if (created) {
                          setNewRoomName('')
                          setNewRoomDescription('')
                          setNewRoomOpen(false)
                          actions.selectChannel(`room:${created.id}`)
                        }
                      })
                      .catch((error: unknown) => {
                        setRoomError(error instanceof Error ? error.message : String(error))
                      })
                  },
                },
                t('room.createAction'),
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
          small: true,
          primary: state.view === 'attention',
          onClick: () => actions.setView(state.view === 'attention' ? 'chat' : 'attention'),
        },
        `◉ ${t('nav.attention')}`,
      ),
      React.createElement(
        'div',
        { style: { fontSize: 10, color: colors.labelSecondary, lineHeight: 1.4 } },
        `${t('nav.settings')}: Settings → ${t('settings.title')}`,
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
        },
      },
      React.createElement(
        'header',
        {
          style: {
            borderBottom: `1px solid ${colors.border}`,
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            minHeight: 42,
            boxSizing: 'border-box',
          },
        },
        React.createElement(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          React.createElement(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            React.createElement(
              'strong',
              { style: { fontSize: 13 } },
              activeChannel?.label ?? t('panel.title'),
            ),
            activeCoworker
              ? React.createElement(StatusDot, { status: activeCoworker.status })
              : null,
            activeCoworker ? React.createElement(Badge, null, activeCoworker.displayName) : null,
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
        React.createElement(
          Button,
          { small: true, onClick: () => actions.markRead(state.activeChannelId, true) },
          t('room.read'),
        ),
      ),
      state.view === 'attention'
        ? React.createElement(AttentionPanel, {
            t,
            coworker: activeCoworker,
            detail: detail ?? null,
            actions,
          })
        : React.createElement(
            React.Fragment,
            null,
            room
              ? React.createElement(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 4,
                      padding: '6px 12px',
                      borderBottom: `1px solid ${colors.border}`,
                      background: colors.bgSoft,
                    },
                  },
                  room.members.map((member) =>
                    React.createElement(
                      'span',
                      {
                        key: memberId(member),
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          border: `1px solid ${colors.border}`,
                          borderRadius: 999,
                          padding: '1px 7px',
                          fontSize: 11,
                          color: colors.labelSecondary,
                        },
                      },
                      React.createElement(Badge, null, String(member['kind'] ?? 'member')),
                      memberName(member),
                      typeof member['attention_mode'] === 'string'
                        ? React.createElement(
                            'span',
                            { style: { opacity: 0.7 } },
                            member['attention_mode'],
                          )
                        : null,
                    ),
                  ),
                  React.createElement('span', { style: { flex: 1 } }),
                  React.createElement(
                    Badge,
                    { tone: 'brand' },
                    room.default_unmentioned_policy ?? 'main_only',
                  ),
                )
              : null,
            React.createElement(
              'div',
              {
                ref: scrollRef,
                className: 'cw-scroll',
                style: { flex: 1, overflow: 'auto', padding: '4px 12px', minHeight: 0 },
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
                    activeCoworker ? t('chat.empty') : t('nav.empty'),
                  )
                : messages.map((message) =>
                    React.createElement(MessageRow, {
                      key: message.id,
                      t,
                      message,
                      onQuote: setQuote,
                    }),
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
    state.view === 'attention'
      ? null
      : React.createElement(AttentionRail, {
          t,
          detail: detail ?? null,
          coworker: activeCoworker,
          actions,
        }),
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
