import * as React from 'react'
import type { CoworkerStore } from '../../store.js'
import type { ChannelView, CoworkerDetail, CoworkerUiState, RoomView, UiMessage } from '../../types.js'
import {
  Badge,
  Button,
  CheckboxControl,
  EmptyState,
  Field,
  SearchIcon,
  TextInput,
  colors,
} from '../ui.js'
import { formatTime, messageDisplayName, type Translate } from './shared.js'

/** Conversation search; rooms merge the remote index, direct chats stay local. */
export function SearchPanel(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  channel: ChannelView | null
  room: RoomView | null
  detail: CoworkerDetail | null
  profileName: string
  onJump: (messageId: string) => void
  onClose: () => void
}): React.ReactElement {
  const { t, state, actions, channel, room, detail, profileName } = props
  const [query, setQuery] = React.useState('')
  const [onlyAttachments, setOnlyAttachments] = React.useState(false)
  const [results, setResults] = React.useState<UiMessage[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [searched, setSearched] = React.useState(false)

  const run = async (): Promise<void> => {
    if (!state.activeCoworkerId || !channel || loading) return
    setLoading(true)
    setError(null)
    try {
      const found = await actions.searchMessages(state.activeCoworkerId, channel.id, {
        ...(query.trim() ? { q: query.trim() } : {}),
        ...(onlyAttachments ? { hasAttachments: true } : {}),
        limit: 100,
      })
      setResults(found)
      setSearched(true)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setLoading(false)
    }
  }

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
    React.createElement(
      Field,
      { label: t('room.search') },
      React.createElement(TextInput, {
        value: query,
        autoFocus: true,
        icon: React.createElement(SearchIcon, { size: 13 }),
        placeholder: t('room.searchPlaceholder'),
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => setQuery(event.target.value),
        onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void run()
          }
        },
      }),
    ),
    React.createElement(CheckboxControl, {
      label: t('room.searchAttachments'),
      checked: onlyAttachments,
      onChange: (next) => setOnlyAttachments(next),
    }),
    React.createElement(
      Button,
      { small: true, primary: true, disabled: loading, onClick: () => void run() },
      loading ? t('common.loading') : t('room.searchAction'),
    ),
    error
      ? React.createElement(
          'div',
          { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
          error,
        )
      : null,
    !searched && !loading
      ? React.createElement(EmptyState, null, t(room ? 'room.searchHint' : 'chat.searchHint'))
      : results.length === 0 && searched
        ? React.createElement(EmptyState, null, t('room.searchEmpty'))
        : React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            results.map((message) =>
              React.createElement(
                'button',
                {
                  key: message.id,
                  type: 'button',
                  onClick: () => props.onJump(message.id),
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    width: '100%',
                    padding: '6px 8px',
                    border: `0.5px solid ${colors.border}`,
                    borderRadius: 8,
                    background: colors.bg,
                    textAlign: 'left',
                    cursor: 'pointer',
                    font: 'inherit',
                  },
                },
                React.createElement(
                  'span',
                  { style: { display: 'flex', alignItems: 'center', gap: 5 } },
                  React.createElement(
                    'strong',
                    { style: { fontSize: 11 } },
                    messageDisplayName(t, message, channel, room, detail, profileName),
                  ),
                  React.createElement(
                    'span',
                    { style: { fontSize: 10, color: colors.labelTertiary } },
                    formatTime(message.timestamp),
                  ),
                  message.attachments && message.attachments.length > 0
                    ? React.createElement(Badge, { tone: 'neutral' }, t('room.searchHasFiles'))
                    : null,
                ),
                React.createElement(
                  'span',
                  {
                    style: {
                      fontSize: 12,
                      color: colors.label,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                    },
                  },
                  message.recalledAt ? t('chat.recalled') : message.text,
                ),
              ),
            ),
          ),
  )
}
