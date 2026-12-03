import * as React from 'react'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChannelView, CoworkerDetail, RoomView, UiMessage } from '../../types.js'
import { Button, EmptyState, ErrorBanner } from '../ui.js'
import { MessageRow } from './MessageRow.js'
import type { Translate } from './shared.js'

/** Scrollable transcript shared by direct chats and rooms. */
export function MessageList(props: {
  t: Translate
  messages: readonly UiMessage[]
  channel: ChannelView | null
  room: RoomView | null
  detail: CoworkerDetail | null
  profileName: string
  labels: MarkdownLabels
  error: string | null
  emptyText: string
  showSettingsCta: boolean
  onRetry: () => void
  onOpenSettings: () => void
  onQuote: (message: UiMessage) => void
}): React.ReactElement {
  const {
    t,
    messages,
    channel,
    room,
    detail,
    profileName,
    labels,
    error,
    emptyText,
    showSettingsCta,
    onRetry,
    onOpenSettings,
    onQuote,
  } = props
  const scrollRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages.length, channel?.id])

  return React.createElement(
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
        message: error,
        onRetry,
        retryLabel: t('common.retry'),
      }),
      messages.length === 0
        ? React.createElement(
            EmptyState,
            null,
            React.createElement('div', null, emptyText),
            showSettingsCta
              ? React.createElement(
                  'div',
                  { style: { marginTop: 14 } },
                  React.createElement(
                    Button,
                    { primary: true, onClick: onOpenSettings },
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
              channel,
              room,
              detail,
              profileName,
              labels,
              onQuote,
            }),
          ),
    ),
  )
}
