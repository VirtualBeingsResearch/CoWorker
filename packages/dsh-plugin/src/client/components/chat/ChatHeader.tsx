import * as React from 'react'
import { Button, Badge } from '../ui.js'
import type { DrawerMode } from './RightDrawer.js'
import type { RoomPanelProps } from './roomPanels.js'

export function ChatHeader({
  room,
  t,
  onOpen,
}: RoomPanelProps & { onOpen: (mode: DrawerMode | 'search') => void }): React.ReactElement {
  const modes: Array<[DrawerMode | 'search', string]> = [
    ['members', 'room.members'],
    ['settings', 'room.settings'],
  ]
  if (room.kind !== 'space')
    modes.push(
      ['search', 'room.search'],
      ['board', 'room.board'],
      ['extension', 'room.extension.title'],
    )
  if (room.invite_policy !== 'admins_only' || room.role !== 'member')
    modes.push(['invite', 'room.invite.title'])
  if (room.role === 'owner') modes.push(['migration', 'room.migration.sectionTitle'])
  return (
    <header style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: 8 }}>
      <strong>{room.local_prefs?.local_alias || room.name}</strong>
      <Badge>{t(`room.kind.${room.kind}`)}</Badge>
      <span>
        {room.member_count} {t('room.members')}
      </span>
      {modes.map(([mode, key]) => (
        <Button small variant="ghost" key={mode} onClick={() => onOpen(mode)}>
          {t(key)}
        </Button>
      ))}
    </header>
  )
}
