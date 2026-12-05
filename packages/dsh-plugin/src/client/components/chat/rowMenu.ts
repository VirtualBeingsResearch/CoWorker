import type { ChannelNotificationLevel } from '../../types.js'
import type { RoomMemberRole, Translate } from './shared.js'

/**
 * Structural mirror of the DSH menu primitive's data entries. Keeping the
 * shape local lets `tsc -p tsconfig.tests.json` compile this module without the
 * Client baseline declarations, which only the plugin's own project includes.
 */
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

/** Everything the sidebar right-click menu needs to decide one row's options. */
export interface RowMenuModel {
  kind: 'direct' | 'room' | 'space'
  /** The row already owns the open conversation. */
  active: boolean
  level: ChannelNotificationLevel
  unread: number
  /** The human seat's role; ownerless rooms resolve to `owner` like the panel. */
  role: RoomMemberRole
  archived: boolean
  /** The source room has migrated and is now a read-only tombstone. */
  migrated?: boolean
  /** Current expansion state, only meaningful for a space. */
  spaceOpen?: boolean
}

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

function separator(id: string): RowMenuEntry {
  return { type: 'separator', id }
}

/**
 * Right-click entries for a DM, room, or space. Capability gating mirrors the
 * server: only owners and admins may invite, and only owners may delete.
 */
export function rowMenuEntries(t: Translate, model: RowMenuModel): RowMenuEntry[] {
  const muted = model.level === 'off'
  if (model.kind === 'space') {
    return [
      {
        id: 'space.toggle',
        label: model.spaceOpen ? t('nav.menu.collapseSpace') : t('nav.menu.expandSpace'),
      },
      { id: 'space.newRoom', label: t('nav.menu.newRoomInSpace') },
      separator('space-sep'),
      { id: 'settings', label: t('room.settings') },
      { id: 'remark', label: t('chat.editRemark') },
      { id: 'notify', label: muted ? t('chat.unmute') : t('chat.mute') },
      { id: 'read', label: t('nav.menu.markRead') },
    ]
  }
  const canManage = model.role === 'owner' || model.role === 'admin'
  const canMutateRoom = !model.archived && !model.migrated
  const items: RowMenuEntry[] = [{ id: 'open', label: t('nav.menu.open'), disabled: model.active }]
  if (model.kind === 'room') {
    items.push({ id: 'settings', label: t('room.settings') })
    if (canManage && canMutateRoom) {
      items.push({ id: 'invite', label: t('room.invite.title') })
    }
  }
  items.push(
    { id: 'remark', label: t('chat.editRemark') },
    { id: 'notify', label: muted ? t('chat.unmute') : t('chat.mute') },
    { id: 'read', label: t('nav.menu.markRead'), disabled: model.unread === 0 },
  )
  if (model.kind === 'room' && canMutateRoom) {
    items.push(separator('room-danger-sep'), { id: 'leave', label: t('room.leave'), danger: true })
    if (model.role === 'owner') {
      items.push({ id: 'delete', label: t('room.delete'), danger: true })
    }
  }
  return items
}
