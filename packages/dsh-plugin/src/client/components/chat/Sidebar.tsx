import * as React from 'react'
import { Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { roomAddress, type HumanRoomView } from '../../imViews.js'
import { roomLabel, roomUnread } from '../../navigation.js'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState } from '../../types.js'
import { Badge, Button, Field, TextInput } from '../ui.js'
import type { Translate } from './shared.js'

export function Sidebar({
  t,
  state,
  actions,
  onOpenRoom,
  onManage,
}: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  onOpenRoom: (id: string, host: string) => void
  onManage: (room: HumanRoomView) => void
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
        style={{ display: 'flex' }}
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu(addr)
        }}
      >
        <Button
          variant={state.activeImRoom === addr ? 'outline' : 'ghost'}
          style={{ flex: 1 }}
          onClick={() => onOpenRoom(room.room_id, room.host_node_id)}
        >
          {roomLabel(room)}
          {count > 0 && !prefs?.muted && <Badge>{count}</Badge>}
        </Button>
        <Menu
          open={menu === addr}
          onClose={() => setMenu(null)}
          portal
          anchor={
            <Button
              small
              title={t('room.settings')}
              onClick={() => setMenu(menu === addr ? null : addr)}
            >
              ⋯
            </Button>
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
      className="cw-sidebar"
      style={{
        width: 200,
        overflow: 'auto',
        display: 'flex',
        flexDirection: 'column',
        padding: 8,
        gap: 5,
      }}
    >
      {(state.shellRail === 'dm' || state.shellRail === 'home') && (
        <>
          <strong>{t('nav.direct')}</strong>
          {state.imPeers
            .filter((p) => p.enabled !== false)
            .map((p) => (
              <Button
                key={p.node_id}
                variant={p.node_id === state.activePeer ? 'outline' : 'ghost'}
                onClick={() => actions.selectPeer(p.node_id)}
              >
                {p.name || p.node_id}
              </Button>
            ))}
        </>
      )}
      {space ? (
        <>
          <strong>{roomLabel(space)}</strong>
          {row(space)}
          {space.visible_rooms.map((child) => {
            const room = state.imRooms.find(
              (r) => r.room_id === child.room_id && r.host_node_id === child.host_node_id,
            )
            return room ? (
              row(room)
            ) : (
              <Button
                key={roomAddress(child)}
                onClick={() => onOpenRoom(child.room_id, child.host_node_id)}
              >
                {child.name}
              </Button>
            )
          })}
        </>
      ) : (
        <>
          <strong>{t('nav.rooms')}</strong>
          {standalone.map(row)}
        </>
      )}
      {edit && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void run('im.setLocalPrefs', edit, { local_alias: alias.trim() })
            setEdit(null)
          }}
        >
          <Field label={t('chat.editRemark')}>
            <TextInput value={alias} onChange={(e) => setAlias(e.target.value)} />
          </Field>
          <Button type="submit">{t('settings.save')}</Button>
          <Button type="button" onClick={() => setEdit(null)}>
            {t('common.cancel')}
          </Button>
        </form>
      )}
      {error && <div role="alert">{error}</div>}
      <span style={{ flex: 1 }} />
      <Button onClick={() => actions.setView('guide')}>{t('guide.title')}</Button>
      <Button onClick={() => actions.setView('settings')}>{t('settings.title')}</Button>
    </nav>
  )
}
