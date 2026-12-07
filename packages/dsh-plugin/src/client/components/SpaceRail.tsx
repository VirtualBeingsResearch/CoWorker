import * as React from 'react'
import {
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState } from '../types.js'
import { roomAddress } from '../imViews.js'
import { roomLabel } from '../navigation.js'
import { Button, BellIcon, SpaceIcon, ChannelIcon, colors } from './ui.js'
import type { Translate } from './chat/shared.js'

export function SpaceRail({
  t,
  state,
  actions,
  onCreate,
}: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onCreate: () => void
}): React.ReactElement {
  const button = (
    label: string,
    active: boolean,
    click: () => void,
    icon: React.ReactNode,
    key = label,
  ) => (
    <Button
      key={key}
      aria-label={label}
      title={label}
      small
      variant={active ? 'outline' : 'ghost'}
      onClick={click}
    >
      {icon}
    </Button>
  )
  return (
    <nav
      aria-label={t('nav.spaces')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 6,
        width: 44,
        padding: '6px 2px',
        borderRight: `1px solid ${colors.border}`,
        overflowY: 'auto',
        flexShrink: 0,
      }}
    >
      {button(
        t('nav.home'),
        state.shellRail === 'home',
        () => actions.setShellRail('home'),
        <IconUsersOutlineRegular size={16} />,
      )}
      {button(
        t('nav.rooms'),
        state.shellRail === 'rooms' && !state.activeSpace,
        () => actions.setShellRail('rooms'),
        <ChannelIcon size={16} />,
      )}
      {state.imRooms
        .filter((r) => r.kind === 'space')
        .map((room) =>
          button(
            roomLabel(room),
            state.activeSpace === roomAddress(room),
            () => actions.selectSpace(roomAddress(room)),
            <SpaceIcon size={16} />,
            roomAddress(room),
          ),
        )}
      {button(t('nav.newRoom'), false, onCreate, <IconPlusOutlineRegular size={16} />)}
      <span style={{ flex: 1 }} />
      {button(
        t('inbox.title'),
        state.shellRail === 'inbox',
        () => actions.setShellRail('inbox'),
        <span style={{ position: 'relative' }}>
          <BellIcon size={16} />
          {state.inboxUnread > 0 && (
            <span
              aria-label={t('panel.unread', { count: state.inboxUnread })}
              style={{
                position: 'absolute',
                right: -3,
                top: -2,
                width: 7,
                height: 7,
                borderRadius: '50%',
                background: colors.danger,
                border:
                  '1.5px solid var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-layer-1, #f7f8fa))',
                boxSizing: 'border-box',
              }}
            />
          )}
        </span>,
      )}
      {button(
        t('peer.globalSettings'),
        state.shellRail === 'settings',
        () => actions.setShellRail('settings'),
        <IconSettingsOutlineRegular size={16} />,
      )}
    </nav>
  )
}
