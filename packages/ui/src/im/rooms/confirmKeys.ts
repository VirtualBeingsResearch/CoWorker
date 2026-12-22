import type { RoomKey, RoomView } from './types.js'

/** Distinguish a plain room from a Space and from the last member's Space exit. */
export function leaveConfirmKey(room: Pick<RoomView, 'kind' | 'member_count'>): RoomKey {
  if (room.kind === 'space')
    return room.member_count <= 1
      ? 'rooms.settings.leaveLastSpaceConfirm'
      : 'rooms.settings.leaveSpaceConfirm'
  return 'rooms.settings.leaveConfirm'
}

export function deleteLabelKey(room: Pick<RoomView, 'kind'>): RoomKey {
  return room.kind === 'space' ? 'rooms.settings.deleteSpace' : 'rooms.settings.delete'
}

export function deleteConfirmKey(room: Pick<RoomView, 'kind'>): RoomKey {
  return room.kind === 'space'
    ? 'rooms.settings.deleteSpaceConfirm'
    : 'rooms.settings.deleteConfirm'
}
