import * as React from 'react'
import {
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState } from '../types.js'
import { roomAddress } from '../imViews.js'
import { roomLabel } from '../navigation.js'
import { BellIcon, Button, GuideIcon, IconButton, SpaceIcon } from './ui.js'
import type { Translate } from './chat/shared.js'

/**
 * The former standalone rail, merged into the single sidebar column per the
 * room design's adaptive merge (§6.1): a compact toolbar (home, inbox,
 * global settings, guide, new) followed by the joined-spaces section. Every
 * control is a DSH primitive — tooltip'd ghost icon buttons for the toolbar
 * and ghost buttons for the space rows.
 */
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
  const spaces = state.imRooms.filter((r) => r.kind === 'space')
  const browsing =
    state.shellRail === 'home' || state.shellRail === 'rooms' || state.shellRail === 'dm'
  const tool = (
    label: string,
    active: boolean,
    click: () => void,
    icon: React.ReactNode,
    badge?: number,
  ): React.ReactElement => (
    <span className="cw-rail-tool">
      <IconButton title={label} active={active} onClick={click}>
        {icon}
      </IconButton>
      {badge ? <span className="cw-rail-tool-badge">{badge > 99 ? '99+' : badge}</span> : null}
    </span>
  )
  return (
    <div className="cw-rail">
      <div className="cw-rail-tools" role="toolbar" aria-label={t('panel.title')}>
        {tool(
          t('nav.home'),
          browsing,
          () => actions.setShellRail('home'),
          <IconUsersOutlineRegular size={16} />,
        )}
        {tool(
          t('inbox.title'),
          state.shellRail === 'inbox',
          () => actions.setShellRail('inbox'),
          <BellIcon size={16} />,
          state.inboxUnread,
        )}
        {tool(
          t('peer.globalSettings'),
          state.shellRail === 'settings',
          () => actions.setShellRail('settings'),
          <IconSettingsOutlineRegular size={16} />,
        )}
        {tool(
          t('settings.title'),
          state.view === 'settings',
          () => actions.setView('settings'),
          <IconSlidersTwoOutlineRegular size={16} />,
        )}
        {tool(
          t('guide.title'),
          state.view === 'guide',
          () => actions.setView('guide'),
          <GuideIcon size={16} />,
        )}
        <span className="cw-rail-spacer" />
        {tool(t('nav.newRoom'), false, onCreate, <IconPlusOutlineRegular size={16} />)}
      </div>
      {spaces.length > 0 ? (
        <section className="cw-rail-spaces" aria-label={t('nav.spaces')}>
          <div className="cw-sidebar-heading">{t('nav.spaces')}</div>
          {spaces.map((room) => (
            <div className="cw-sidebar-row" key={roomAddress(room)}>
              <Button
                small
                variant={state.activeSpace === roomAddress(room) ? 'outline' : 'ghost'}
                className="cw-nav-row"
                title={roomLabel(room)}
                onClick={() => actions.selectSpace(roomAddress(room))}
              >
                <SpaceIcon size={13} className="cw-sidebar-kind" />
                <span className="cw-sidebar-row-label">{roomLabel(room)}</span>
              </Button>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  )
}
