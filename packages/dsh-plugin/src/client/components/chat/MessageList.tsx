import * as React from 'react'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ChannelView,
  CoworkerDetail,
  RoomOperationsView,
  RoomReadReceiptsView,
  RoomView,
  UiMessage,
} from '../../types.js'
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
  operations: RoomOperationsView | null
  readReceipts: RoomReadReceiptsView | null
  forwardTargets: ReadonlyArray<{ coworkerId: string; roomId: string; label: string }>
  isAdmin: boolean
  onRetry: () => void
  onOpenSettings: () => void
  onQuote: (message: UiMessage) => void
  onReact: (message: UiMessage, emoji: string) => void
  onEdit: (message: UiMessage) => void
  onRecall: (message: UiMessage) => void
  onOpenThread: (message: UiMessage) => void
  onPin: (message: UiMessage) => void
  onForward: (target: { coworkerId: string; roomId: string }, message: UiMessage) => void
  onPreview: (message: UiMessage, attachment: Record<string, unknown>, url: string) => void
  onDownload: (message: UiMessage, attachment: Record<string, unknown>) => void
  /** Search/thread jump target; changing it scrolls to that message. */
  focusMessageId?: string | null
  /** Optional contextual onboarding / quick-start card rendered in empty chats. */
  emptyQuickActions?: React.ReactNode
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
    operations,
    readReceipts,
    forwardTargets,
    isAdmin,
    onRetry,
    onOpenSettings,
    onQuote,
    onReact,
    onEdit,
    onRecall,
    onOpenThread,
    onPin,
    onForward,
    onPreview,
    onDownload,
    focusMessageId,
    emptyQuickActions,
  } = props
  const scrollRef = React.useRef<HTMLDivElement | null>(null)

  // Thread replies live in their panel, never inline in the main transcript.
  const visible = messages.filter((message) => !message.threadRootId)

  React.useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages.length, channel?.id])

  const scrollTo = React.useCallback((messageId: string): void => {
    const node = scrollRef.current
    if (!node) return
    const target = Array.from(node.querySelectorAll<HTMLElement>('[data-message-id]')).find(
      (element) => element.dataset['messageId'] === messageId,
    )
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      target.focus({ preventScroll: true })
    }
  }, [])

  React.useEffect(() => {
    if (focusMessageId) scrollTo(focusMessageId)
  }, [focusMessageId, scrollTo])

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
      visible.length === 0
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
            emptyQuickActions ?? null,
          )
        : visible.map((message) =>
            React.createElement(MessageRow, {
              key: message.id,
              t,
              message,
              channel,
              room,
              detail,
              profileName,
              labels,
              messages,
              operations,
              readReceipts,
              forwardTargets,
              isAdmin,
              onQuote,
              onReact,
              onEdit,
              onRecall,
              onOpenThread,
              onPin,
              onForward,
              onPreview,
              onDownload,
              onScrollTo: scrollTo,
            }),
          ),
    ),
  )
}
