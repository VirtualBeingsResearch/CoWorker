import * as React from 'react'
import {
  IconPaperclipOutlineRegular,
  IconTrashOutlineRegular,
  Menu,
  MenuItemButton,
  ReferenceIconRegular,
  Tooltip,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ChannelView,
  CoworkerDetail,
  RoomOperationsView,
  RoomReadReceiptsView,
  RoomView,
  UiMessage,
} from '../../types.js'
import { Markdown } from '../markdown.js'
import {
  Badge,
  DownloadIcon,
  EditIcon,
  EyeIcon,
  ForwardIcon,
  IconButton,
  PinIcon,
  ReplyIcon,
  ThreadIcon,
  colors,
  radii,
} from '../ui.js'
import {
  avatarColor,
  formatTime,
  messageDisplayName,
  roomMemberDisplayName,
  secondaryRoleLabel,
  type Translate,
} from './shared.js'
import { readersOfMessage } from './receipts.js'

const QUICK_EMOJI = ['👀', '👍', '✅'] as const

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ''
  if (size < 1024) return `${Math.trunc(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

function mediaUrlFor(message: UiMessage, item: Record<string, unknown>): string {
  const direct = typeof item['url'] === 'string' ? item['url'] : ''
  if (direct) return direct
  const data = typeof item['data'] === 'string' ? item['data'] : ''
  const mediaType =
    (typeof item['media_type'] === 'string' && item['media_type']) ||
    (typeof item['mediaType'] === 'string' && item['mediaType']) ||
    'application/octet-stream'
  if (data) return `data:${mediaType};base64,${data}`
  const attachmentId =
    (typeof item['attachment_id'] === 'string' && item['attachment_id']) ||
    (typeof item['attachmentId'] === 'string' && item['attachmentId']) ||
    (typeof item['id'] === 'string' && item['id']) ||
    ''
  if (!attachmentId || !message.channelId.startsWith('room:')) return ''
  const roomId = message.channelId.slice('room:'.length)
  return `/coworker/media/${encodeURIComponent(message.coworkerId)}/${encodeURIComponent(
    roomId,
  )}/${encodeURIComponent(attachmentId)}`
}

function attachmentName(item: Record<string, unknown>, index: number): string {
  return (
    (typeof item['filename'] === 'string' && item['filename']) ||
    (typeof item['name'] === 'string' && item['name']) ||
    `attachment ${index + 1}`
  )
}

/** One chat/room message with hover actions, replies, receipts, and media. */
export function MessageRow(props: {
  t: Translate
  message: UiMessage
  channel: ChannelView | null
  room: RoomView | null
  detail: CoworkerDetail | null
  profileName: string
  labels: MarkdownLabels
  messages: readonly UiMessage[]
  operations: RoomOperationsView | null
  readReceipts: RoomReadReceiptsView | null
  forwardTargets: ReadonlyArray<{ coworkerId: string; roomId: string; label: string }>
  isAdmin: boolean
  onQuote: (message: UiMessage) => void
  onReact: (message: UiMessage, emoji: string) => void
  onEdit: (message: UiMessage) => void
  onRecall: (message: UiMessage) => void
  onOpenThread: (message: UiMessage) => void
  onPin: (message: UiMessage) => void
  onForward: (
    target: { coworkerId: string; roomId: string },
    message: UiMessage,
  ) => void
  onPreview: (message: UiMessage, attachment: Record<string, unknown>, url: string) => void
  onDownload: (message: UiMessage, attachment: Record<string, unknown>) => void
  onScrollTo: (messageId: string) => void
}): React.ReactElement {
  const { t, message, channel, room, detail, profileName, labels } = props
  const color = avatarColor(message.actor)
  const display = messageDisplayName(t, message, channel, room, detail, profileName)
  const secondary = secondaryRoleLabel(t, message, display)
  const user = message.fromUser
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const [receiptsOpen, setReceiptsOpen] = React.useState(false)
  const [forwardOpen, setForwardOpen] = React.useState(false)
  const [mediaError, setMediaError] = React.useState(false)
  const recalled = Boolean(message.recalledAt)
  const supported = (props.operations?.protocol_version ?? 0) > 0

  const replyTo = message.replyToId
    ? (props.messages.find((item) => item.id === message.replyToId) ?? null)
    : null
  const replySpeaker = replyTo
    ? messageDisplayName(t, replyTo, channel, room, detail, profileName)
    : ''
  const currentRoomId = message.channelId.startsWith('room:')
    ? message.channelId.slice('room:'.length)
    : ''
  const forwardTargets = props.forwardTargets.filter(
    (target) =>
      target.coworkerId === message.coworkerId && target.roomId !== currentRoomId,
  )

  const readers = React.useMemo(
    () =>
      readersOfMessage({
        room,
        receipts: props.readReceipts,
        message,
        displayName: (member) =>
          roomMemberDisplayName(t, message.coworkerId, member, detail, profileName),
      }),
    [room, props.readReceipts, message, detail, profileName, t],
  )

  const sequence = message.seq ?? 0
  const edited = Boolean(message.editedAt) || (message.editVersion ?? 0) > 0

  const actions = recalled
    ? null
    : React.createElement(
        'div',
        { className: 'cw-message-actions', role: 'toolbar' },
        QUICK_EMOJI.map((emoji) =>
          React.createElement(
            'button',
            {
              key: emoji,
              type: 'button',
              className: 'cw-quick-emoji',
              title: t('chat.reactWith', { emoji }),
              onClick: () => props.onReact(message, emoji),
            },
            emoji,
          ),
        ),
        React.createElement(
          IconButton,
          { title: t('chat.reply'), onClick: () => props.onQuote(message) },
          React.createElement(ReplyIcon, { size: 14 }),
        ),
        React.createElement(
          IconButton,
          { title: t('chat.comment'), onClick: () => props.onOpenThread(message) },
          React.createElement(ThreadIcon, { size: 14 }),
        ),
        React.createElement(
          Menu,
          {
            open: forwardOpen,
            onClose: () => setForwardOpen(false),
            align: 'end',
            portal: true,
            anchor: React.createElement(
              IconButton,
              {
                title: t('chat.forward'),
                onClick: () => setForwardOpen((value) => !value),
              },
              React.createElement(ForwardIcon, { size: 14 }),
            ),
          },
          forwardTargets.length === 0
            ? React.createElement(MenuItemButton, {
                disabled: true,
                onSelect: () => undefined,
                children: t('chat.forwardNoTarget'),
              })
            : forwardTargets.map((target) =>
                React.createElement(MenuItemButton, {
                  key: `${target.coworkerId}-${target.roomId}`,
                  onSelect: () => {
                    setForwardOpen(false)
                    props.onForward(target, message)
                  },
                  children: target.label,
                }),
              ),
        ),
        supported
          ? React.createElement(
              IconButton,
              { title: t('chat.pinToBoard'), onClick: () => props.onPin(message) },
              React.createElement(PinIcon, { size: 14 }),
            )
          : null,
        // Editing is a room operation; a direct chat has no server-side
        // transcript to rewrite, so it only offers recall.
        message.fromUser && props.room
          ? React.createElement(
              IconButton,
              { title: t('chat.edit'), onClick: () => props.onEdit(message) },
              React.createElement(EditIcon, { size: 14 }),
            )
          : null,
        message.fromUser || props.isAdmin
          ? React.createElement(
              IconButton,
              { title: t('chat.recallAction'), onClick: () => props.onRecall(message) },
              React.createElement(IconTrashOutlineRegular, { size: 13 }),
            )
          : null,
      )

  const header = React.createElement(
    'div',
    {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginBottom: user ? 4 : 6,
        flexWrap: 'wrap',
      },
    },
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
    secondary
      ? React.createElement(
          'span',
          { style: { fontSize: 11, color: colors.labelTertiary } },
          secondary,
        )
      : null,
    React.createElement(
      'span',
      { style: { fontSize: 11, color: colors.labelTertiary } },
      formatTime(message.timestamp),
    ),
    edited
      ? React.createElement(
          'button',
          {
            type: 'button',
            className: 'cw-edited-pill',
            title: t('chat.editedHint'),
            onClick: () => setHistoryOpen((value) => !value),
            'aria-expanded': historyOpen,
          },
          t('chat.edited'),
        )
      : null,
    readers
      ? React.createElement(
          Tooltip,
          {
            label: t('chat.readReceiptsHint'),
            side: 'bottom',
            portal: true,
            children: React.createElement(
              'button',
              {
                type: 'button',
                className: 'cw-read-receipts',
                onClick: () => setReceiptsOpen((value) => !value),
                'aria-expanded': receiptsOpen,
              },
              React.createElement(EyeIcon, { size: 11 }),
              readers.all
                ? t('chat.allRead')
                : t('chat.readCount', { count: readers.read.length }),
            ),
          },
        )
      : null,
    message.failed
      ? React.createElement(Tooltip, {
          label: message.error || t('chat.sendFailed'),
          side: 'bottom',
          portal: true,
          children: React.createElement(Badge, { tone: 'danger' }, t('chat.sendFailed')),
        })
      : null,
    message.pending ? React.createElement(Badge, { tone: 'warning' }, '…') : null,
    React.createElement('span', { style: { flex: 1 } }),
    React.createElement(
      IconButton,
      { title: t('chat.quote'), onClick: () => props.onQuote(message) },
      React.createElement(ReferenceIconRegular, { kind: 'session', size: 14 }),
    ),
  )

  const body = React.createElement(
    'div',
    {
      style: {
        color: message.failed ? colors.danger : colors.label,
        overflowWrap: 'anywhere',
      },
    },
    recalled
      ? React.createElement(
          'span',
          { style: { fontStyle: 'italic', color: colors.labelTertiary, fontSize: 12 } },
          t('chat.recalled'),
        )
      : React.createElement(Markdown, { text: message.text, labels }),
  )

  const attachments =
    !recalled && message.attachments && message.attachments.length > 0
      ? React.createElement(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 } },
          message.attachments.map((raw, index) => {
            const item =
              raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
            const mediaType =
              (typeof item['media_type'] === 'string' && item['media_type']) ||
              (typeof item['mediaType'] === 'string' && item['mediaType']) ||
              'application/octet-stream'
            const size = Number(item['size'] ?? 0) || 0
            const kind = typeof item['kind'] === 'string' ? item['kind'] : ''
            const url = mediaUrlFor(message, item)
            const name = attachmentName(item, index)
            if (kind === 'sticker') {
              const stickerUrl =
                typeof item['sticker_id'] === 'string'
                  ? `/coworker/stickers/${encodeURIComponent(item['sticker_id'])}`
                  : url
              return stickerUrl
                ? React.createElement('img', {
                    key: `sticker-${index}`,
                    className: 'cw-sticker-img',
                    src: stickerUrl,
                    alt: name,
                    loading: 'lazy',
                  })
                : null
            }
            const isImage = mediaType.startsWith('image/')
            if (isImage && (size === 0 || size <= 2 * 1024 * 1024)) {
              return url
                ? React.createElement('img', {
                    key: `image-${index}`,
                    className: 'cw-inline-media',
                    src: url,
                    alt: name,
                    loading: 'lazy',
                    onError: () => setMediaError(true),
                    onClick: () => props.onPreview(message, item, url),
                  })
                : React.createElement(
                    'span',
                    { key: `image-missing-${index}`, className: 'cw-file-card-meta' },
                    t('chat.attachmentUnavailable'),
                  )
            }
            const unavailable = mediaError && !url
            return React.createElement(
              'div',
              { key: `file-${index}`, className: 'cw-file-card' },
              React.createElement(
                'span',
                { style: { color: colors.labelSecondary, display: 'inline-flex' } },
                React.createElement(IconPaperclipOutlineRegular, { size: 16 }),
              ),
              React.createElement(
                'div',
                { style: { flex: 1, minWidth: 0 } },
                React.createElement('div', { className: 'cw-file-card-name' }, name),
                React.createElement(
                  'div',
                  { className: 'cw-file-card-meta' },
                  [formatBytes(size), mediaType.split('/').at(-1) ?? '']
                    .filter(Boolean)
                    .join(' · ') || mediaType,
                ),
              ),
              url
                ? React.createElement(
                    IconButton,
                    {
                      title: t('chat.preview'),
                      onClick: () => props.onPreview(message, item, url),
                    },
                    React.createElement(EyeIcon, { size: 14 }),
                  )
                : null,
              React.createElement(
                IconButton,
                {
                  title: unavailable ? t('chat.attachmentUnavailable') : t('chat.download'),
                  onClick: () => props.onDownload(message, item),
                },
                React.createElement(DownloadIcon, { size: 14 }),
              ),
            )
          }),
          room?.archivedReason
            ? React.createElement(
                'div',
                {
                  style: {
                    marginTop: 4,
                    fontSize: 10,
                    color: colors.labelTertiary,
                    flexBasis: '100%',
                  },
                },
                t('chat.attachmentArchivedHint'),
              )
            : null,
        )
      : null

  const reactions =
    !recalled && message.reactions && Object.keys(message.reactions).length > 0
      ? React.createElement(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 } },
          Object.entries(message.reactions).map(([emoji, actors]) => {
            const active = actors.includes('user')
            return React.createElement(
              'button',
              {
                key: emoji,
                type: 'button',
                className: `cw-reaction-pill${active ? ' is-active' : ''}`,
                title: actors.join(', '),
                onClick: () => props.onReact(message, emoji),
              },
              React.createElement('span', null, emoji),
              React.createElement('span', null, String(actors.length)),
            )
          }),
        )
      : null

  const threadBar =
    !recalled && (message.threadReplyCount ?? 0) > 0
      ? React.createElement(
          'button',
          {
            type: 'button',
            className: 'cw-thread-bar',
            onClick: () => props.onOpenThread(message),
          },
          React.createElement(ThreadIcon, { size: 12 }),
          t('chat.threadSummary', {
            count: message.threadReplyCount ?? 0,
            speaker: message.threadLatestSpeaker || '',
          }),
        )
      : null

  const history = historyOpen && message.editHistory && message.editHistory.length > 0
    ? React.createElement(
        'div',
        { className: 'cw-edit-history' },
        message.editHistory.map((entry) =>
          React.createElement(
            'div',
            { key: `${entry.version}-${entry.edited_at}` },
            React.createElement(
              'span',
              { style: { color: colors.labelTertiary } },
              `v${entry.version} · ${formatTime(entry.edited_at)} · `,
            ),
            entry.content,
          ),
        ),
      )
    : null

  const receiptNames = receiptsOpen && readers
    ? React.createElement(
        'div',
        {
          style: { marginTop: 4, fontSize: 10, color: colors.labelSecondary, lineHeight: 1.5 },
        },
        React.createElement('div', null, `${t('chat.readBy')}: ${readers.read.join(', ') || '—'}`),
        React.createElement(
          'div',
          null,
          `${t('chat.unreadBy')}: ${readers.unread.join(', ') || '—'}`,
        ),
      )
    : null

  return React.createElement(
    'div',
    {
      className: 'cw-message-row',
      'data-message-id': message.id,
      'data-seq': sequence || undefined,
      tabIndex: 0,
      style: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: user ? 'flex-end' : 'stretch',
        padding: '8px 6px',
        opacity: message.pending ? 0.7 : 1,
      },
    },
    actions,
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
      replyTo
        ? React.createElement(
            'button',
            {
              type: 'button',
              className: 'cw-message-reply',
              onClick: () => props.onScrollTo(replyTo.id),
            },
            React.createElement(
              'span',
              { style: { color: colors.labelTertiary } },
              `${replySpeaker}${secondaryRoleLabel(t, replyTo, replySpeaker) ? ` · ${secondaryRoleLabel(t, replyTo, replySpeaker)}` : ''}`,
            ),
            React.createElement(
              'span',
              {
                style: {
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              replyTo.recalledAt ? t('chat.recalled') : replyTo.text.slice(0, 180),
            ),
          )
        : null,
      !recalled && message.forwardedItems && message.forwardedItems.length > 0
        ? React.createElement(
            'div',
            { className: 'cw-forward-card' },
            React.createElement(
              'div',
              { style: { fontWeight: 600, marginBottom: 2 } },
              t('chat.forwardedBundle', { count: message.forwardedItems.length }),
            ),
            message.forwardedItems.map((item, index) =>
              React.createElement(
                'div',
                { key: `${item.speaker_name}-${index}` },
                React.createElement(
                  'span',
                  { style: { color: colors.labelTertiary } },
                  `${item.speaker_name}: `,
                ),
                item.content.slice(0, 240),
              ),
            ),
          )
        : null,
      header,
      body,
      attachments,
      reactions,
      threadBar,
      history,
      receiptNames,
    ),
  )
}
