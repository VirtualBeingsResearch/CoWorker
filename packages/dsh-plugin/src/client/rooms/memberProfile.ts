import { canOpenRoomDm, type RoomDmRoom, type RoomDmScope } from '../roomDm.js'
import {
  targetOf,
  type ActorMember,
  type RoomMessage,
  type RoomPeer,
  type RoomView,
} from './types.js'

export type ProfileSource = { messageId: string } | { memberId: string }
export type DirectRecipient = { nodeId: string; actor: string }
export type MemberProfile = {
  name: string
  address: string
  role?: ActorMember['role']
  tags: { tag_id: string; name: string }[]
  directRecipient?: DirectRecipient
  roomRecipient?: RoomDmScope
}

export const rosterHidden = (room: RoomView) => !room.members_visible && room.role === 'member'

export function rosterMembers(room: RoomView, ownId: string): readonly ActorMember[] {
  return rosterHidden(room)
    ? room.members.filter((member) => member.member_id === ownId || member.role !== 'member')
    : room.members
}

export function messageAuthor(message: RoomMessage) {
  return message.speaker_name?.trim() || `${message.speaker_actor}@${message.speaker_node_id}`
}

export function rosterNames(room: RoomView): ReadonlyMap<string, string> {
  const latest = new Map<string, { seq: number; name: string }>()
  for (const message of room.messages) {
    const name = message.speaker_name?.trim()
    if (!name || message.seq < room.history_visible_from_seq) continue
    const address = `${message.speaker_actor}@${message.speaker_node_id}`
    if ((latest.get(address)?.seq ?? -1) < message.seq)
      latest.set(address, { seq: message.seq, name })
  }
  return new Map(Array.from(latest, ([address, { name }]) => [address, name]))
}

export function memberProfile(
  room: RoomDmRoom,
  source: ProfileSource,
  ownId: string,
  peers: readonly RoomPeer[],
): MemberProfile | undefined {
  let member: ActorMember | undefined
  let nodeId: string
  let actor: string
  let name: string
  if ('messageId' in source) {
    const message = room.messages.find(
      (message) =>
        message.message_id === source.messageId && message.seq >= room.history_visible_from_seq,
    )
    if (!message) return undefined
    nodeId = message.speaker_node_id
    actor = message.speaker_actor
    name = messageAuthor(message)
    if (!rosterHidden(room) || room.kind === 'group' || room.kind === 'channel') {
      member = room.members.find((entry) => entry.node_id === nodeId && entry.actor === actor)
    }
  } else {
    member = rosterMembers(room, ownId).find((entry) => entry.member_id === source.memberId)
    if (!member) return undefined
    nodeId = member.node_id
    actor = member.actor
    const address = `${actor}@${nodeId}`
    name = rosterNames(room).get(address) ?? address
  }
  const address = `${actor}@${nodeId}`
  const directRecipient =
    address !== ownId && peers.some((peer) => peer.nodeId === nodeId && peer.actors.includes(actor))
      ? { nodeId, actor }
      : undefined
  const scope = { ...targetOf(room), peerNodeId: nodeId, actorId: actor }
  return {
    name,
    address,
    role: member?.role,
    tags: member
      ? room.tags
          .filter((tag) => member.tag_ids.includes(tag.tag_id))
          .map(({ tag_id, name }) => ({ tag_id, name }))
      : [],
    directRecipient,
    ...(!directRecipient && member && canOpenRoomDm(room, scope, ownId)
      ? { roomRecipient: scope }
      : {}),
  }
}
