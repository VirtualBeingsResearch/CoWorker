import * as React from 'react'
import {
  IconPaperclipOutlineRegular,
  ReferenceIconRegular,
  Tooltip,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChannelView, CoworkerDetail, RoomView, UiMessage } from '../../types.js'
import { Markdown } from '../markdown.js'
import { Badge, IconButton, colors, radii } from '../ui.js'
import {
  avatarColor,
  formatTime,
  messageDisplayName,
  secondaryRoleLabel,
  type Translate,
} from './shared.js'

/** One chat/room message with exactly one author label and a failed-send badge. */
export function MessageRow(props: {
  t: Translate
  message: UiMessage
  channel: ChannelView | null
  room: RoomView | null
  detail: CoworkerDetail | null
  profileName: string
  labels: MarkdownLabels
  onQuote: (message: UiMessage) => void
}): React.ReactElement {
  const { t, message, channel, room, detail, profileName, labels, onQuote } = props
  const color = avatarColor(message.actor)
  const display = messageDisplayName(t, message, channel, room, detail, profileName)
  const secondary = secondaryRoleLabel(t, message, display)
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
            flexWrap: 'wrap',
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
