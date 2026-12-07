import type { RoomKind } from './rooms/types.js'

export type HostedRoom = {
  room_id: string
  host_node_id: string
  kind: RoomKind
  name: string
  owner_member_id: string
  member_count: number
  eviction_at?: number
  archived: boolean
  migration?: { new_host_node_id: string; new_room_id: string }
}

export function hostedRoomState(room: HostedRoom) {
  if (room.migration) return 'migrated'
  if (room.archived) return 'archived'
  return room.eviction_at === undefined ? 'active' : 'retiring'
}
