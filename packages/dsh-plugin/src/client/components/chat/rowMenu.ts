export type ChannelNotificationLevel = 'all' | 'mentions' | 'off'
export type RoomMemberRole = 'owner' | 'admin' | 'member'
export interface RowMenuAction {
  id: string
  label: string
  disabled?: boolean
  danger?: boolean
}
export interface RowMenuSeparator {
  type: 'separator'
  id: string
}
export type RowMenuEntry = RowMenuAction | RowMenuSeparator
export type RowMenuActionId =
  | 'open'
  | 'settings'
  | 'invite'
  | 'remark'
  | 'notify'
  | 'read'
  | 'leave'
  | 'delete'
  | 'space.toggle'
  | 'space.newRoom'
export interface RowMenuModel {
  kind: 'direct' | 'room' | 'space'
  active: boolean
  level: ChannelNotificationLevel
  unread: number
  role: RoomMemberRole
  archived: boolean
  migrated?: boolean
  spaceOpen?: boolean
}
export function rowMenuEntries(t: (key: string) => string, m: RowMenuModel): RowMenuEntry[] {
  if (m.kind === 'direct')
    return [
      { id: 'open', label: t('nav.menu.open'), disabled: m.active },
      { id: 'remark', label: t('chat.editRemark') },
      { id: 'notify', label: t(m.level === 'off' ? 'chat.unmute' : 'chat.mute') },
      { id: 'read', label: t('nav.menu.markRead'), disabled: m.unread === 0 },
    ]
  const x: RowMenuEntry[] = []
  if (m.kind === 'space')
    x.push(
      {
        id: 'space.toggle',
        label: t(m.spaceOpen ? 'nav.menu.collapseSpace' : 'nav.menu.expandSpace'),
      },
      { id: 'space.newRoom', label: t('nav.menu.newRoomInSpace') },
    )
  x.push({ id: 'settings', label: t('room.settings') })
  if (m.kind === 'room' && !m.archived && !m.migrated)
    x.push({ id: 'invite', label: t('room.invite.title') })
  x.push(
    { id: 'remark', label: t('chat.editRemark') },
    { id: 'notify', label: t(m.level === 'off' ? 'chat.unmute' : 'chat.mute') },
    { id: 'read', label: t('nav.menu.markRead'), disabled: m.unread === 0 },
  )
  if (m.kind === 'room' && !m.archived && !m.migrated) {
    x.push({ id: 'leave', label: t('room.leave'), danger: true })
    if (m.role === 'owner') x.push({ id: 'delete', label: t('room.delete'), danger: true })
  }
  return x
}
