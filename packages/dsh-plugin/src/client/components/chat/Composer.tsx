import * as React from 'react'
import {
  IconCloseOutlineRegular,
  IconPaperclipOutlineRegular,
  IconPlusOutlineRegular,
  IconSendOutlineRegular,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ChannelView,
  CoworkerDetail,
  CoworkerView,
  RoomView,
  StickerView,
  UiAttachment,
  UiMessage,
} from '../../types.js'
import { Badge, Button, IconButton, SmileIcon, colors, radii } from '../ui.js'
import { memberId, memberKind, roomMemberDisplayName, type Translate } from './shared.js'

const MENTION_TRIGGER = /(?:^|\s)@([^\s@]*)$/

const QUICK_EMOJI = [
  '😀',
  '😂',
  '🥰',
  '😎',
  '🤔',
  '👍',
  '👏',
  '🙏',
  '🎉',
  '❤️',
  '🔥',
  '👀',
  '✅',
  '❌',
  '💡',
  '🚀',
  '📌',
  '☕',
] as const

/** Composer with mentions, reply/edit banners, emoji, stickers, and uploads. */
export function Composer(props: {
  t: Translate
  channel: ChannelView | null
  room: RoomView | null
  detail: CoworkerDetail | null
  coworkerId: string | null
  coworkers?: readonly CoworkerView[]
  profileName: string
  draft: string
  setDraft: (value: string) => void
  attachments: readonly UiAttachment[]
  setAttachments: (value: readonly UiAttachment[]) => void
  replyTo: UiMessage | null
  setReplyTo: (value: UiMessage | null) => void
  editingMessage: UiMessage | null
  onCancelEdit: () => void
  stickers: StickerView[]
  uploading: boolean
  onSend: (mentions?: readonly string[]) => void
  onSendSticker: (sticker: StickerView) => void
  onAddSticker: (file: File) => void
  onRemoveSticker: (stickerId: string) => void
  onPickFiles: (files: File[]) => void
  onTyping?: () => void
}): React.ReactElement {
  const {
    t,
    channel,
    room,
    detail,
    coworkerId,
    coworkers,
    profileName,
    draft,
    setDraft,
    attachments,
    setAttachments,
    replyTo,
    setReplyTo,
    editingMessage,
    onCancelEdit,
    stickers,
    uploading,
    onSend,
    onSendSticker,
    onAddSticker,
    onRemoveSticker,
    onPickFiles,
  } = props
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const stickerInputRef = React.useRef<HTMLInputElement | null>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
  const lastTypingRef = React.useRef(0)
  const [mentionQuery, setMentionQuery] = React.useState<string | null>(null)
  const [mentionBindings, setMentionBindings] = React.useState<
    Array<{ id: string; token: string }>
  >([])
  const [pickerOpen, setPickerOpen] = React.useState(false)
  const [pickerTab, setPickerTab] = React.useState<'emoji' | 'stickers'>('emoji')

  React.useEffect(() => {
    setMentionBindings([])
    setMentionQuery(null)
  }, [coworkerId, channel?.id, editingMessage?.id])

  const rawMembers = (channel?.members ?? room?.members ?? []).filter(
    (member) => member && typeof member === 'object',
  )
  const roomMembers = rawMembers.filter((member) => memberKind(member) !== 'user')
  const resolveName = (member: Record<string, unknown>): string =>
    roomMemberDisplayName(t, coworkerId ?? '', member, detail, profileName)
  const resolveMemberScope = (member: Record<string, unknown>): string => {
    const id = memberId(member)
    const nodeId = typeof member['node_id'] === 'string' ? member['node_id'].trim() : ''
    if (nodeId) {
      const peerCoworker = (coworkers ?? []).find((item) => item.nodeId === nodeId)
      return peerCoworker ? `${peerCoworker.displayName} · ${id}` : id
    }
    const hostCoworker = (coworkers ?? []).find((item) => item.id === coworkerId)
    return hostCoworker && (coworkers?.length ?? 0) > 1
      ? `${hostCoworker.displayName} · ${id}`
      : id
  }

  const query = mentionQuery?.trim().toLowerCase() ?? null
  const allowMentionAll = channel?.kind === 'room' && query !== null
  const mentionAllLabel = t('room.mentionAll').toLowerCase()
  const mentionAllMatches =
    allowMentionAll &&
    (query === '' || ['all', 'everyone', '所有人', '全体', mentionAllLabel].includes(query ?? ''))

  const filtered =
    query === null
      ? []
      : roomMembers.filter((member) => {
          if (!query) return true
          const name = resolveName(member).toLowerCase()
          return name.includes(query) || memberId(member).toLowerCase().includes(query)
        })

  const updateDraft = (value: string): void => {
    setDraft(value)
    const match = MENTION_TRIGGER.exec(value)
    setMentionQuery(match ? (match[1] ?? '') : null)
    if (room && !room.archivedReason && props.onTyping) {
      const now = Date.now()
      if (now - lastTypingRef.current >= 3_000) {
        lastTypingRef.current = now
        props.onTyping()
      }
    }
  }

  const replaceTrigger = (insertion: string, targetId?: string): void => {
    const replaced = draft.replace(MENTION_TRIGGER, (whole) => {
      const prefix = whole.startsWith(' ') ? ' ' : ''
      return `${prefix}@${insertion} `
    })
    setDraft(replaced)
    if (targetId) {
      setMentionBindings((current) => [
        ...current.filter((item) => item.id !== targetId || item.token !== insertion),
        { id: targetId, token: insertion },
      ])
    }
    setMentionQuery(null)
    textareaRef.current?.focus()
  }

  const insertMention = (member: Record<string, unknown>): void => {
    const display = resolveName(member)
    const id = memberId(member)
    const token = /\s/.test(display) ? id : display
    replaceTrigger(token, id)
  }

  const triggerSend = (): void => {
    const activeIds = [
      ...new Set(
        mentionBindings
          .filter((binding) => draft.includes(`@${binding.token}`))
          .map((binding) => binding.id),
      ),
    ]
    setMentionBindings([])
    onSend(activeIds.length > 0 ? activeIds : undefined)
  }

  const insertEmoji = (emoji: string): void => {
    setDraft(`${draft}${emoji}`)
    textareaRef.current?.focus()
  }

  const showMenu = mentionAllMatches || filtered.length > 0

  const picker = React.createElement(
    Menu,
    {
      open: pickerOpen,
      onClose: () => setPickerOpen(false),
      align: 'start',
      side: 'top',
      portal: true,
      anchor: React.createElement(
        IconButton,
        {
          title: t('chat.emoji'),
          onClick: () => setPickerOpen((value) => !value),
        },
        React.createElement(SmileIcon, { size: 15 }),
      ),
    },
    React.createElement(
      'div',
      { style: { display: 'flex', gap: 4, padding: '4px 6px 0' } },
      React.createElement(
        Button,
        {
          small: true,
          variant: pickerTab === 'emoji' ? 'outline' : 'ghost',
          onClick: () => setPickerTab('emoji'),
        },
        t('chat.emojiTab'),
      ),
      React.createElement(
        Button,
        {
          small: true,
          variant: pickerTab === 'stickers' ? 'outline' : 'ghost',
          onClick: () => setPickerTab('stickers'),
        },
        t('chat.stickersTab'),
      ),
    ),
    pickerTab === 'emoji'
      ? React.createElement(
          'div',
          { className: 'cw-emoji-grid' },
          QUICK_EMOJI.map((emoji) =>
            React.createElement(
              'button',
              {
                key: emoji,
                type: 'button',
                className: 'cw-emoji-cell',
                onClick: () => insertEmoji(emoji),
              },
              emoji,
            ),
          ),
        )
      : React.createElement(
          'div',
          { style: { padding: 6, minWidth: 220 } },
          stickers.length === 0
            ? React.createElement(
                'div',
                { style: { fontSize: 11, color: colors.labelSecondary, padding: 6 } },
                t('chat.noStickers'),
              )
            : React.createElement(
                'div',
                { className: 'cw-sticker-grid' },
                stickers.map((sticker) =>
                  React.createElement(
                    'div',
                    { key: sticker.id, style: { position: 'relative' } },
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'cw-sticker-cell',
                        title: sticker.name,
                        onClick: () => {
                          setPickerOpen(false)
                          onSendSticker(sticker)
                        },
                      },
                      React.createElement('img', {
                        src: `/coworker/stickers/${encodeURIComponent(sticker.id)}`,
                        alt: sticker.name,
                        loading: 'lazy',
                      }),
                    ),
                    React.createElement(
                      IconButton,
                      {
                        title: t('chat.removeSticker'),
                        className: 'cw-sticker-remove',
                        onClick: () => onRemoveSticker(sticker.id),
                      },
                      React.createElement(IconCloseOutlineRegular, { size: 10 }),
                    ),
                  ),
                ),
              ),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: 6, padding: '6px 6px 2px' } },
            React.createElement(
              Button,
              {
                small: true,
                icon: React.createElement(IconPlusOutlineRegular, { size: 12 }),
                onClick: () => {
                  setPickerOpen(false)
                  stickerInputRef.current?.click()
                },
              },
              t('chat.addSticker'),
            ),
          ),
        ),
  )

  return React.createElement(
    'div',
    {
      style: {
        padding: '10px 24px 16px',
        background: colors.bg,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
      },
    },
    React.createElement(
      'div',
      { className: 'cw-composer' },
      editingMessage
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
              `${t('chat.editing')}: ${editingMessage.text.slice(0, 120)}`,
            ),
            React.createElement(
              IconButton,
              { title: t('common.cancel'), onClick: onCancelEdit },
              React.createElement(IconCloseOutlineRegular, { size: 14 }),
            ),
          )
        : replyTo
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
                `${t('chat.quoteReply')}: ${replyTo.text.slice(0, 120)}`,
              ),
              React.createElement(
                IconButton,
                { title: t('common.close'), onClick: () => setReplyTo(null) },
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
      uploading
        ? React.createElement(
            'div',
            {
              style: { padding: '6px 14px 0', fontSize: 11, color: colors.labelSecondary },
              role: 'status',
            },
            t('chat.uploading'),
          )
        : null,
      showMenu
        ? React.createElement(
            'div',
            {
              style: {
                margin: '8px 14px 0',
                border: `0.5px solid ${colors.borderStrong}`,
                borderRadius: radii.sm,
                background: colors.bgRaised,
                maxHeight: 180,
                overflow: 'auto',
                padding: 4,
              },
            },
            mentionAllMatches
              ? React.createElement(
                  Button,
                  {
                    key: '__mention_all__',
                    variant: 'ghost',
                    className: 'cw-mention-option',
                    onClick: () => replaceTrigger(t('room.mentionAllToken'), 'all'),
                  },
                  React.createElement(Badge, { tone: 'brand' }, '@'),
                  React.createElement('span', null, t('room.mentionAll')),
                  React.createElement(
                    'span',
                    { style: { color: colors.labelSecondary, fontSize: 11 } },
                    t('room.mentionAllHint'),
                  ),
                )
              : null,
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
                React.createElement('span', null, resolveName(member)),
                React.createElement(
                  'span',
                  { style: { color: colors.labelSecondary, fontSize: 11 } },
                  resolveMemberScope(member),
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
            if (editingMessage) {
              event.preventDefault()
              onCancelEdit()
              return
            }
            setMentionQuery(null)
            return
          }
          if (event.key === 'Enter' && !event.shiftKey && mentionQuery === null) {
            event.preventDefault()
            triggerSend()
          }
        },
      }),
      React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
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
        picker,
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
          channel?.kind === 'room' && roomMembers.length > 0
            ? `${rawMembers.length} ${t('room.members')} · ${t('chat.composerHint')}`
            : t('chat.composerHint'),
        ),
        React.createElement(
          Button,
          {
            primary: true,
            icon: React.createElement(IconSendOutlineRegular, { size: 14 }),
            onClick: triggerSend,
            disabled: (!draft.trim() && attachments.length === 0) || uploading,
            style: { borderRadius: 999, padding: '4px 16px' },
          },
          editingMessage ? t('chat.saveEdit') : t('chat.send'),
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
          if (files.length > 0) onPickFiles(files)
        },
      }),
      React.createElement('input', {
        ref: stickerInputRef,
        type: 'file',
        accept: 'image/png,image/jpeg,image/gif,image/webp',
        style: { display: 'none' },
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) onAddSticker(file)
        },
      }),
    ),
  )
}
