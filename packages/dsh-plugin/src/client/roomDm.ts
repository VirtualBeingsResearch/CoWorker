import type { HumanImMessage } from './api.js'
import type { RoomTarget, RoomView } from './rooms/types.js'

export type RoomDmScope = RoomTarget & { peerNodeId: string; actorId: string }
export type RoomDmMessage = RoomDmScope & HumanImMessage
export type RoomDmRoom = Omit<RoomView, 'members'> & {
  member_dm_via_host?: boolean
  members: (RoomView['members'][number] & { room_dm_key_available?: boolean })[]
}
export type RoomDmPreviews = { latest: RoomDmMessage[]; inbound: RoomDmMessage[] }

export const roomDmKey = ({ hostNodeId, roomId, peerNodeId, actorId }: RoomDmScope) =>
  JSON.stringify(['room-dm', hostNodeId, roomId, peerNodeId, actorId])

export function sameRoomDmScope(left: RoomDmScope, right: RoomDmScope) {
  return (
    left.hostNodeId === right.hostNodeId &&
    left.roomId === right.roomId &&
    left.peerNodeId === right.peerNodeId &&
    left.actorId === right.actorId
  )
}

export const ROOM_DM_MAX_BYTES = 8_000

export const allowsRoomDm = (room: RoomDmRoom) =>
  !room.archived &&
  (room.kind === 'group' || room.kind === 'channel' || room.kind === 'voice') &&
  room.allow_member_dm &&
  room.member_dm_via_host === true

export function canOpenRoomDm(room: RoomDmRoom, scope: RoomDmScope, ownId: string) {
  const own = room.members.find((member) => member.member_id === ownId)
  return (
    allowsRoomDm(room) &&
    own !== undefined &&
    own.node_id !== scope.peerNodeId &&
    scope.roomId === room.room_id &&
    scope.hostNodeId === room.host_node_id &&
    room.members.some(
      (member) =>
        member.member_id !== ownId &&
        member.node_id === scope.peerNodeId &&
        member.actor === scope.actorId &&
        member.room_dm_key_available === true,
    )
  )
}

export function projectRoomDmThreads(
  previews: RoomDmPreviews | undefined,
  rooms: readonly RoomDmRoom[],
  ownId: string,
) {
  const byHost = new Map(rooms.map((room) => [`${room.host_node_id}/${room.room_id}`, room]))
  const latest = new Map<string, RoomDmMessage>()
  const inbound = new Map<string, RoomDmMessage>()
  for (const message of [...(previews?.latest ?? []), ...(previews?.inbound ?? [])]) {
    const room = byHost.get(`${message.hostNodeId}/${message.roomId}`)
    if (!room || !canOpenRoomDm(room, message, ownId)) continue
    const key = roomDmKey(message)
    if (message.direction === 'inbound') inbound.set(JSON.stringify([key, message.id]), message)
    const previous = latest.get(key)
    if (!previous || Date.parse(previous.timestamp) < Date.parse(message.timestamp)) {
      latest.set(key, message)
    }
  }
  const threads = new Map<string, RoomDmMessage[]>()
  const ordered = [...latest.values()].sort(
    (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp),
  )
  for (const message of ordered) {
    const key = `${message.hostNodeId}/${message.roomId}`
    const entries = threads.get(key) ?? []
    entries.push(message)
    threads.set(key, entries)
  }
  return { threads, inbound: [...inbound.values()] }
}
