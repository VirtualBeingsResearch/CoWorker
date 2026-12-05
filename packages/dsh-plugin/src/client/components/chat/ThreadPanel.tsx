import * as React from 'react'
import {
  IconCloseOutlineRegular,
  IconSendOutlineRegular,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerDetail, CoworkerUiState, RoomView, UiMessage } from '../../types.js'
import { Markdown } from '../markdown.js'
import { Badge, Button, EmptyState, colors } from '../ui.js'
import { formatTime, messageDisplayName, type Translate } from './shared.js'

/** Root message + chronological replies + compact thread composer. */
export function ThreadPanel(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  room: RoomView
  root: UiMessage
  detail: CoworkerDetail | null
  profileName: string
  labels: MarkdownLabels
  onClose: () => void
}): React.ReactElement {
  const { t, state, actions, room, root, detail, profileName, labels } = props
  const key = `${root.coworkerId}::room:${room.id}::${root.id}`
  const replies = state.threadMessages[key] ?? []
  const [draft, setDraft] = React.useState('')
  const [sending, setSending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    actions
      .loadThreadMessages(root.coworkerId, room.id, root.id)
      .catch((failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [actions, room.id, root.coworkerId, root.id])

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    setError(null)
    try {
      await actions.sendThreadReply(root, text)
      setDraft('')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSending(false)
    }
  }

  const authorOf = (message: UiMessage): string =>
    messageDisplayName(t, message, null, room, detail, profileName)

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
    React.createElement(
      'section',
      { className: 'cw-card', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      React.createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        React.createElement('strong', { style: { fontSize: 12 } }, authorOf(root)),
        React.createElement(
          'span',
          { style: { fontSize: 10, color: colors.labelTertiary } },
          formatTime(root.timestamp),
        ),
        React.createElement(Badge, { tone: 'neutral' }, t('chat.threadRoot')),
      ),
      React.createElement(Markdown, { text: root.text, labels }),
    ),
    loading
      ? React.createElement(EmptyState, null, t('common.loading'))
      : replies.length === 0
        ? React.createElement(EmptyState, null, t('chat.threadEmpty'))
        : React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            replies.map((reply) =>
              React.createElement(
                'div',
                {
                  key: reply.id,
                  style: {
                    padding: '6px 8px',
                    borderRadius: 8,
                    background:
                      reply.fromUser
                        ? 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08))'
                        : 'transparent',
                  },
                },
                React.createElement(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      marginBottom: 3,
                    },
                  },
                  React.createElement(
                    'strong',
                    { style: { fontSize: 11 } },
                    authorOf(reply),
                  ),
                  React.createElement(
                    'span',
                    { style: { fontSize: 10, color: colors.labelTertiary } },
                    formatTime(reply.timestamp),
                  ),
                  reply.failed
                    ? React.createElement(Badge, { tone: 'danger' }, t('chat.sendFailed'))
                    : null,
                ),
                React.createElement(Markdown, { text: reply.text, labels }),
              ),
            ),
          ),
    error
      ? React.createElement(
          'div',
          { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
          error,
        )
      : null,
    React.createElement(
      'div',
      {
        style: {
          display: 'flex',
          alignItems: 'flex-end',
          gap: 6,
          border: `0.5px solid ${colors.borderStrong}`,
          borderRadius: 10,
          padding: 6,
          background: colors.bg,
        },
      },
      React.createElement('textarea', {
        value: draft,
        rows: 2,
        placeholder: t('chat.threadPlaceholder'),
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
          setDraft(event.target.value),
        onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void send()
          }
        },
        style: {
          flex: 1,
          minWidth: 0,
          border: 'none',
          outline: 'none',
          resize: 'none',
          background: 'transparent',
          color: colors.label,
          font: 'inherit',
          fontSize: 12,
        },
      }),
      React.createElement(
        Button,
        {
          small: true,
          primary: true,
          icon: React.createElement(IconSendOutlineRegular, { size: 12 }),
          disabled: !draft.trim() || sending,
          onClick: () => void send(),
        },
        t('chat.send'),
      ),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', justifyContent: 'flex-end' } },
      React.createElement(
        Button,
        {
          small: true,
          variant: 'ghost',
          icon: React.createElement(IconCloseOutlineRegular, { size: 12 }),
          onClick: props.onClose,
        },
        t('common.close'),
      ),
    ),
  )
}
