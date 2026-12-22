import { createHash } from 'node:crypto'
import type { RoomView } from './roomState.js'
import type { NodeEvent } from './types.js'

function ownTags(view: RoomView) {
  const assigned = new Set(Array.isArray(view.self_tag_ids) ? view.self_tag_ids : [])
  return new Map(
    (Array.isArray(view.tags) ? view.tags : [])
      .filter((tag) => tag && assigned.has(tag.tag_id) && typeof tag.name === 'string')
      .map(({ tag_id, name }) => [tag_id, { tag_id, name }]),
  )
}

function visibleRooms(view: RoomView) {
  return new Map(
    view.visible_rooms
      .filter(
        (room) =>
          room &&
          typeof room.host_node_id === 'string' &&
          typeof room.room_id === 'string' &&
          typeof room.name === 'string',
      )
      .map(({ host_node_id, room_id, name }) => [
        JSON.stringify([host_node_id, room_id]),
        { host_node_id, room_id, name },
      ]),
  )
}

function difference<T>(left: Map<string, T>, right: Map<string, T>): T[] {
  return [...left.keys()].sort().flatMap((id) => (right.has(id) ? [] : [left.get(id)!]))
}

export function spaceAccessChange(
  previous: RoomView | undefined,
  current: RoomView,
  node: string,
  at: number,
): NodeEvent | undefined {
  const { actor, host_node_id, room_id, room_state_version } = current
  if (
    previous?.kind !== 'space' ||
    current.kind !== 'space' ||
    previous.actor !== actor ||
    previous.host_node_id !== host_node_id ||
    previous.room_id !== room_id ||
    previous.room_state_version >= room_state_version
  )
    return
  const oldTags = ownTags(previous)
  const newTags = ownTags(current)
  const oldRooms = visibleRooms(previous)
  const newRooms = visibleRooms(current)
  const added_tags = difference(newTags, oldTags)
  const removed_tags = difference(oldTags, newTags)
  const added_rooms = difference(newRooms, oldRooms)
  const removed_rooms = difference(oldRooms, newRooms)
  if (!added_tags.length && !removed_tags.length && !added_rooms.length && !removed_rooms.length)
    return
  return {
    type: 'space.access_changed',
    room_id,
    node_id: node,
    at,
    event_id: createHash('sha256')
      .update(
        JSON.stringify(['space.access_changed', host_node_id, room_id, actor, room_state_version]),
      )
      .digest('hex'),
    details: {
      actor,
      host_node_id,
      room_state_version,
      room_name: current.name,
      added_tags,
      removed_tags,
      added_rooms,
      removed_rooms,
    },
  }
}
