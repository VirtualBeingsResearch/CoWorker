import type { RoomView } from '../../types.js'

export interface RoomSpaceLayout {
  /** True when at least one `kind === 'space'` room exists. */
  readonly hasSpaces: boolean
  readonly spaces: RoomView[]
  readonly childrenBySpace: Record<string, RoomView[]>
  readonly standalone: RoomView[]
}

/**
 * Matrix-style grouping for the room sidebar.
 *
 * With no spaces, every room is standalone so the flat Phase 1A list is kept.
 * With spaces, a room belongs to a space when either side declares the link
 * (`space_id` on the child, or `child_room_ids` on the space).
 */
export function layoutRooms(rooms: readonly RoomView[]): RoomSpaceLayout {
  const spaces = rooms.filter((room) => room.kind === 'space')
  const hasSpaces = spaces.length > 0
  if (!hasSpaces) {
    return {
      hasSpaces: false,
      spaces: [],
      childrenBySpace: {},
      standalone: rooms.filter((room) => room.kind !== 'space'),
    }
  }
  const childrenBySpace: Record<string, RoomView[]> = {}
  const nested = new Set<string>()
  for (const space of spaces) {
    const declared = new Set(space.child_room_ids ?? [])
    const children = rooms.filter((room) => {
      if (room.kind === 'space') return false
      if (room.space_id === space.id) return true
      return declared.has(room.id)
    })
    childrenBySpace[space.id] = children
    for (const child of children) nested.add(child.id)
  }
  return {
    hasSpaces: true,
    spaces,
    childrenBySpace,
    standalone: rooms.filter((room) => room.kind !== 'space' && !nested.has(room.id)),
  }
}
