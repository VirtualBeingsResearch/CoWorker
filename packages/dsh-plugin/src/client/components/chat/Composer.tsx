import * as React from 'react'
import {
  IconCloseOutlineRegular,
  IconPaperclipOutlineRegular,
  IconSendOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChannelView, CoworkerDetail, RoomView, UiAttachment, UiMessage } from '../../types.js'
import { Badge, Button, IconButton, colors, radii } from '../ui.js'
import { memberId, memberKind, roomMemberDisplayName, type Translate } from './shared.js'

const MENTION_TRIGGER = /(?:^|\s)@([^\s@]*)$/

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

/** Composer with Unicode `@` completion and room-wide mention-all support. */
export function Composer(props: {
  t: Translate
  channel: ChannelView | null
  room: RoomView | null
  detail: CoworkerDetail | null
  coworkerId: string | null
  profileName: string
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
    detail,
    coworkerId,
    profileName,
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

  const rawMembers = (channel?.members ?? room?.members ?? []).filter(
    (member) => member && typeof member === 'object',
  )
  const roomMembers = rawMembers.filter((member) => memberKind(member) !== 'user')
  const resolveName = (member: Record<string, unknown>): string =>
    roomMemberDisplayName(t, coworkerId ?? '', member, detail, profileName)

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
  }

  const replaceTrigger = (insertion: string): void => {
    const replaced = draft.replace(MENTION_TRIGGER, (whole) => {
      const prefix = whole.startsWith(' ') ? ' ' : ''
      return `${prefix}@${insertion} `
    })
    setDraft(replaced)
    setMentionQuery(null)
    textareaRef.current?.focus()
  }

  const insertMention = (member: Record<string, unknown>): void => {
    const display = resolveName(member)
    // Prefer the readable name when it is a single token; otherwise use the id.
    replaceTrigger(/\s/.test(display) ? memberId(member) : display)
  }

  const showMenu = mentionAllMatches || filtered.length > 0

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
                    onClick: () => replaceTrigger(t('room.mentionAllToken')),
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
          channel?.kind === 'room' && roomMembers.length > 0
            ? `${rawMembers.length} ${t('room.members')} · ${t('chat.composerHint')}`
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
