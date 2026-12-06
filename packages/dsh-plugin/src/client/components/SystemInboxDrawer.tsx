import * as React from 'react'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState, SystemInboxItem } from '../types.js'
import { Badge, Button, EmptyState, TextInput, colors } from './ui.js'
import type { Translate } from './chat/shared.js'

function itemLabel(t: Translate, item: SystemInboxItem): string {
  if (item.title) return item.title
  if (item.kind === 'invite') return t('inbox.invite')
  if (item.kind === 'eviction') return t('inbox.eviction')
  if (item.kind === 'owner_lost') return t('inbox.ownerLost')
  if (item.kind === 'async_failure') return t('inbox.asyncFailure')
  return item.kind
}

export function SystemInboxDrawer(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onOpenRoom?: (roomId: string, hostNodeId?: string) => void
  onClose?: () => void
}): React.ReactElement {
  const { t, state, actions, onOpenRoom, onClose } = props
  const [aliases, setAliases] = React.useState<Record<string, string>>({})
  const pending = state.inbox.filter((item) => item.resolved !== true)
  return React.createElement(
    'section',
    { className: 'cw-system-inbox', 'aria-label': t('inbox.title') },
    React.createElement(
      'header',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
      React.createElement('strong', null, t('inbox.title')),
      onClose
        ? React.createElement(
            Button,
            { small: true, variant: 'ghost', onClick: onClose },
            t('common.close'),
          )
        : null,
    ),
    pending.length === 0
      ? React.createElement(EmptyState, null, t('inbox.empty'))
      : pending.map((item) => {
          const important = item.actionable === true || item.important === true
          const alias = aliases[item.id] ?? item.local_alias ?? ''
          return React.createElement(
            'article',
            {
              key: item.id,
              className: 'cw-inbox-item',
              style: { padding: '10px 0', borderBottom: `0.5px solid ${colors.border}` },
            },
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              React.createElement('strong', null, itemLabel(t, item)),
              important
                ? React.createElement(Badge, { tone: 'danger' }, t('inbox.actionRequired'))
                : null,
            ),
            item.body
              ? React.createElement(
                  'div',
                  { style: { color: colors.labelSecondary, fontSize: 12 } },
                  item.body,
                )
              : null,
            item.kind === 'invite'
              ? React.createElement(TextInput, {
                  value: alias,
                  placeholder: t('inbox.localAlias'),
                  onChange: (event) =>
                    setAliases((current) => ({ ...current, [item.id]: event.target.value })),
                })
              : null,
            React.createElement(
              'div',
              { style: { display: 'flex', gap: 6, marginTop: 6 } },
              item.actionable === true
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      primary: true,
                      onClick: () => void actions.acceptInbox(item.id, alias || undefined),
                    },
                    t('inbox.accept'),
                  )
                : null,
              item.room_id
                ? React.createElement(
                    Button,
                    {
                      small: true,
                      variant: 'ghost',
                      onClick: () => onOpenRoom?.(item.room_id!, item.host_node_id),
                    },
                    t('inbox.openRoom'),
                  )
                : null,
              React.createElement(
                Button,
                {
                  small: true,
                  variant: 'ghost',
                  onClick: () => void actions.markInboxRead(item.id),
                },
                t('inbox.dismiss'),
              ),
            ),
          )
        }),
  )
}
