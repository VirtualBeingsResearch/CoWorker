export interface RoomSpaceLayout<T = unknown> {
  hasSpaces: boolean
  spaces: T[]
  childrenBySpace: Record<string, T[]>
  standalone: T[]
}
export function layoutRooms<
  T extends { kind: string; room_id?: string; host_node_id?: string; parent_space?: unknown },
>(rooms: readonly T[]): RoomSpaceLayout<T> {
  const spaces = rooms.filter((r) => r.kind === 'space')
  const nested = new Set<T>()
  const childrenBySpace: Record<string, T[]> = {}
  for (const space of spaces) {
    const children = rooms.filter(
      (r) =>
        r !== space &&
        r.parent_space &&
        JSON.stringify(r.parent_space) ===
          JSON.stringify({ room_id: space.room_id, host_node_id: space.host_node_id }),
    )
    childrenBySpace[space.room_id ?? ''] = children
    children.forEach((c) => nested.add(c))
  }
  return {
    hasSpaces: spaces.length > 0,
    spaces,
    childrenBySpace,
    standalone: rooms.filter((r) => r.kind !== 'space' && !nested.has(r)),
  }
}
