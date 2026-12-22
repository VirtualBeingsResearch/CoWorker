/** Pure conversation view models shared with the host's IM runtime. */
import type { ComposerDocument } from '../patterns/composerDocument.js'
import type { RoomKind, RoomView } from './rooms/types.js'
import type { RoomDmScope } from './rooms/roomDm.js'

export type Translate = (key: string, args?: Record<string, string | number>) => string

export interface HumanImIdentity {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
}

export interface HumanImPeer {
  nodeId: string
  name: string
  endpoint: string
  actors: string[]
  canHost?: boolean
}

export interface ConversationPeer {
  nodeId: string
  name: string
  endpoint?: string
  actors?: readonly string[]
  canHost?: boolean
}

export interface ConversationRoomRef {
  room_id: string
  host_node_id: string
  name: string
  kind: RoomKind
  archived?: boolean
  role?: string
  invite_policy?: string
  eviction_at?: number
  parent_space?: { room_id: string; host_node_id: string }
  visible_rooms?: readonly { room_id: string; host_node_id: string }[]
}

export type ConversationKind = 'direct' | 'room-dm' | RoomKind

export type ConversationRow = {
  key: string
  kind: ConversationKind
  title: string
  subtitle: string
  preview: string
  time?: number
  state?: string
  unread?: boolean
  roomNotice?: boolean
  pinned: boolean
  muted: boolean
} & (
  | { kind: 'direct'; peer: ConversationPeer; actor: string }
  | { kind: 'room-dm'; room: RoomView; scope: RoomDmScope }
  | { kind: RoomKind; room: RoomView }
)

export function isRoomConversation(
  row: ConversationRow,
): row is Extract<ConversationRow, { kind: RoomKind }> {
  return row.kind !== 'direct' && row.kind !== 'room-dm'
}

export type RoomDrafts = {
  drafts: ReadonlyMap<string, ComposerDocument>
  setDraft: (key: string, value: ComposerDocument) => void
}

export const dmKey = (nodeId: string, actor: string) => JSON.stringify(['dm', nodeId, actor])
export const roomKey = (key: string) => JSON.stringify(['room', key])
export const threadKey = (key: string, threadId: string) =>
  JSON.stringify(['thread', key, threadId])

const keyOf = (room: { room_id: string; host_node_id: string }): string =>
  `${room.host_node_id}/${room.room_id}`

export function conversationSections(
  rows: readonly ConversationRow[],
  matches: (row: ConversationRow) => boolean,
) {
  const spaces = rows.filter(isRoomConversation).filter((row) => row.kind === 'space')
  const roomById = new Map(
    rows.flatMap((row) =>
      isRoomConversation(row) && row.kind !== 'space' ? [[keyOf(row.room), row] as const] : [],
    ),
  )
  const parentByChild = new Map<string, string>()
  // Prefer the room's own Space over an external link. For shared links, use a
  // stable key so an incoming message never moves a room between Spaces.
  for (const space of [...spaces].sort((a, b) => (a.key < b.key ? -1 : 1))) {
    for (const link of space.room.visible_rooms ?? []) {
      const child = roomById.get(keyOf(link))
      if (!child) continue
      const parent = child.room.parent_space
      if (
        !parentByChild.has(child.key) ||
        (parent &&
          parent.host_node_id === space.room.host_node_id &&
          parent.room_id === space.room.room_id)
      ) {
        parentByChild.set(child.key, space.key)
      }
    }
  }
  return {
    direct: rows.filter((row) => !isRoomConversation(row) && matches(row)),
    rooms: rows.filter(
      (row) =>
        isRoomConversation(row) &&
        row.kind !== 'space' &&
        !parentByChild.has(row.key) &&
        matches(row),
    ),
    spaces: spaces.flatMap((space) => {
      const children = (space.room.visible_rooms ?? [])
        .map((link) => roomById.get(keyOf(link)))
        .filter(
          (row): row is NonNullable<typeof row> =>
            !!row && parentByChild.get(row.key) === space.key,
        )
        .sort((a, b) => Number(b.pinned) - Number(a.pinned))
      const ownMatch = matches(space)
      const visibleChildren = ownMatch ? children : children.filter(matches)
      return ownMatch || visibleChildren.length > 0
        ? [{ row: space, children: visibleChildren }]
        : []
    }),
  }
}

export function matchesConversation(row: ConversationRow, query: string, kindLabel: string) {
  const directNames =
    row.kind === 'direct'
      ? [row.peer.name, row.actor]
      : row.kind === 'room-dm'
        ? [row.scope.actorId, row.room.name]
        : []
  const haystack = [row.title, row.subtitle, kindLabel, row.preview, ...directNames]
    .map((text) => text.normalize('NFKC').toLowerCase())
    .join('\n')
  return query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => haystack.includes(word))
}
