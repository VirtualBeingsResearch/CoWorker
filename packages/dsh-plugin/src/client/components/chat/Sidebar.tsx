import * as React from 'react'
import {
  IconCloseOutlineRegular,
  IconUsersOutlineRegular,
  Menu,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { roomAddress, type HumanRoomKind, type HumanRoomView } from '../../imViews.js'
import { roomLabel, roomUnread } from '../../navigation.js'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState } from '../../types.js'
import {
  Badge,
  BellOffIcon,
  Button,
  ChannelIcon,
  Field,
  GuideIcon,
  IconButton,
  Modal,
  SpaceIcon,
  TextInput,
  VoiceIcon,
} from '../ui.js'
import { SpaceRail } from '../SpaceRail.js'
import type { Translate } from './shared.js'

function KindIcon({ kind }: { kind: HumanRoomKind }): React.ReactElement {
  if (kind === 'channel') return <ChannelIcon size={13} className="cw-sidebar-kind" />
  if (kind === 'voice') return <VoiceIcon size={13} className="cw-sidebar-kind" />
  if (kind === 'space') return <SpaceIcon size={13} className="cw-sidebar-kind" />
  return <IconUsersOutlineRegular size={13} className="cw-sidebar-kind" />
}

export function Sidebar({
  t,
  state,
  actions,
  onOpenRoom,
  onManage,
  onCreate,
}: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onOpenRoom: (id: string, host: string) => void
  onManage: (room: HumanRoomView) => void
  onCreate: () => void
}): React.ReactElement {
  const [menu, setMenu] = React.useState<string | null>(null),
    [edit, setEdit] = React.useState<HumanRoomView | null>(null),
    [alias, setAlias] = React.useState(''),
    [error, setError] = React.useState('')
  const run = async (
    endpoint: string,
    room: HumanRoomView,
    extra: Record<string, unknown> = {},
  ) => {
    setMenu(null)
    setError('')
    try {
      await actions.imCall(endpoint, {
        room_id: room.room_id,
        host_node_id: room.host_node_id,
        ...extra,
      })
      await actions.refreshImRooms()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const space = state.imRooms.find((r) => roomAddress(r) === state.activeSpace)
  const standalone = state.imRooms
    .filter((r) => !r.parent_space && r.kind !== 'space')
    .sort((a, b) => Number(!!b.local_prefs?.pinned) - Number(!!a.local_prefs?.pinned))
  function row(room: HumanRoomView) {
    const addr = roomAddress(room),
      count = roomUnread(room, state.imNode?.node_id),
      prefs = room.local_prefs
    const item = (key: string, action: () => void) => (
      <MenuItemButton key={key} onSelect={action}>
        {t(key)}
      </MenuItemButton>
    )
    return (
      <div
        key={addr}
        className="cw-sidebar-row"
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu(addr)
        }}
      >
        <Button
          small
          variant={state.activeImRoom === addr ? 'outline' : 'ghost'}
          className="cw-nav-row"
          title={roomLabel(room)}
          onClick={() => onOpenRoom(room.room_id, room.host_node_id)}
        >
          <KindIcon kind={room.kind} />
          <span className="cw-sidebar-row-label">{roomLabel(room)}</span>
          {!room.reachable && (
            <span
              className="cw-sidebar-unreachable"
              title={t('stage.unreachable')}
              aria-label={t('stage.unreachable')}
            />
          )}
          {prefs?.muted ? <BellOffIcon size={12} className="cw-sidebar-muted" /> : null}
          {count > 0 && !prefs?.muted && <Badge className="cw-sidebar-unread">{count}</Badge>}
        </Button>
        <Menu
          open={menu === addr}
          onClose={() => setMenu(null)}
          portal
          align="end"
          anchor={
            <IconButton
              title={t('room.settings')}
              className="cw-sidebar-row-menu"
              active={menu === addr}
              onClick={() => setMenu(menu === addr ? null : addr)}
            >
              ⋯
            </IconButton>
          }
        >
          {item('room.read', () => void run('im.markRead', room, { seq: room.latest_seq }))}
          {item(
            prefs?.muted ? 'chat.unmute' : 'chat.mute',
            () => void run('im.setLocalPrefs', room, { muted: !prefs?.muted }),
          )}
          {item('chat.editRemark', () => {
            setEdit(room)
            setAlias(prefs?.local_alias ?? '')
            setMenu(null)
          })}
          {item(
            prefs?.pinned ? 'im.unpin' : 'im.pin',
            () => void run('im.setLocalPrefs', room, { pinned: !prefs?.pinned }),
          )}
          {item('room.settings', () => {
            setMenu(null)
            onManage(room)
          })}
          {item('room.leave', () => {
            if (window.confirm(t('room.leaveConfirm', { name: room.name })))
              void run('im.leaveRoom', room)
          })}
        </Menu>
      </div>
    )
  }
  return (
    <nav
      className="cw-sidebar cw-scroll"
      style={{
        width: 236,
        overflow: 'auto',
        display: 'flex',
        flexDirection: 'column',
        padding: 8,
        gap: 4,
        flexShrink: 0,
        borderRight: '0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16))',
      }}
    >
      <SpaceRail {...{ t, state, actions }} onCreate={onCreate} />
      {/* Sections stay visible on every rail: the toolbar switches the main
          pane, it never hides the persistent navigation. */}
      {state.imPeers.some((p) => p.enabled !== false) && (
        <>
          <div className="cw-sidebar-heading">{t('nav.direct')}</div>
          {state.imPeers
            .filter((p) => p.enabled !== false)
            .map((p) => (
              <div key={p.node_id} className="cw-sidebar-row">
                <Button
                  small
                  variant={p.node_id === state.activePeer ? 'outline' : 'ghost'}
                  className="cw-nav-row"
                  title={p.name || p.node_id}
                  onClick={() => actions.selectPeer(p.node_id)}
                >
                  <span className="cw-sidebar-row-label">{p.name || p.node_id}</span>
                </Button>
              </div>
            ))}
        </>
      )}
      {space ? (
        <>
          <div className="cw-sidebar-heading">{roomLabel(space)}</div>
          {row(space)}
          {space.visible_rooms.map((child) => {
            const room = state.imRooms.find(
              (r) => r.room_id === child.room_id && r.host_node_id === child.host_node_id,
            )
            return room ? (
              row(room)
            ) : (
              <div key={roomAddress(child)} className="cw-sidebar-row">
                <Button
                  small
                  variant="ghost"
                  className="cw-nav-row"
                  title={child.name}
                  onClick={() => onOpenRoom(child.room_id, child.host_node_id)}
                >
                  <KindIcon kind={child.kind} />
                  <span className="cw-sidebar-row-label">{child.name}</span>
                </Button>
              </div>
            )
          })}
        </>
      ) : standalone.length > 0 ? (
        <>
          <div className="cw-sidebar-heading">{t('nav.rooms')}</div>
          {standalone.map(row)}
        </>
      ) : null}
      {error && (
        <div role="alert" className="cw-message-error">
          {error}
        </div>
      )}
      {!state.userProfile.checklistDismissed && (
        <>
          <span style={{ flex: 1 }} />
          <div className="cw-guide-slot">
            <Button
              small
              variant="ghost"
              className="cw-nav-row"
              onClick={() => actions.setView('guide')}
            >
              <GuideIcon size={13} className="cw-sidebar-kind" />
              <span className="cw-sidebar-row-label">{t('guide.title')}</span>
            </Button>
            <IconButton
              title={t('guide.checklist.skip')}
              onClick={() => void actions.setChecklistDismissed(true)}
            >
              <IconCloseOutlineRegular size={12} />
            </IconButton>
          </div>
        </>
      )}
      {edit && (
        <Modal
          title={t('chat.editRemark')}
          closeLabel={t('common.close')}
          onClose={() => setEdit(null)}
        >
          <form
            className="cw-modal-body"
            onSubmit={(e) => {
              e.preventDefault()
              void run('im.setLocalPrefs', edit, { local_alias: alias.trim() })
              setEdit(null)
            }}
          >
            <Field label={t('chat.editRemark')} hint={roomLabel(edit)}>
              <TextInput autoFocus value={alias} onChange={(e) => setAlias(e.target.value)} />
            </Field>
            <div className="cw-modal-footer">
              <Button type="button" onClick={() => setEdit(null)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" primary>
                {t('settings.save')}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </nav>
  )
}
