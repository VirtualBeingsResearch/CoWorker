/** Pure conversation view models shared with the host's IM runtime. */
import type { ComposerDocument } from '../patterns/composerDocument.js'
import type { RoomKind, RoomView } from './rooms/types.js'
import type { RoomDmScope } from './rooms/roomDm.js'

export type Translate = (key: string, args?: Record<string, string | number>) => string

/** Failure categories persisted for a peer's passive connectivity health. */
export type PeerDeliveryErrorCode = 'unreachable' | 'unauthorized' | 'relay_error' | 'rejected'

export type PeerHealthStatus = 'disabled' | 'online' | 'degraded' | 'unknown'

export interface HumanImIdentity {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
  listenPort?: number
  publicEndpoint?: string | null
  inboundMode?: 'auto' | 'direct_https' | 'outbound_only'
  scope?: 'loopback_only' | 'direct_https' | 'outbound_only'
  managedByEnv?: { endpoint: boolean; port: boolean }
  /** Local capability labels; omitted by older hosts. */
  capabilities?: { host?: boolean; roomDm?: boolean; relay?: boolean }
}

export interface HumanImPeer {
  nodeId: string
  /** Effective display name: `stored.displayName || stored.name`. */
  name: string
  originalName?: string
  customName?: string
  endpoint: string
  actors: string[]
  canHost?: boolean
  /** Missing means enabled, for compatibility with older hosts and fixtures. */
  enabled?: boolean
  capabilities?: { participant: boolean; relay: boolean; host: boolean }
  roomDm?: boolean
  publicKey?: string
  encKeyEpoch?: number
  pairingState?: 'paired' | 'pending_outbound'
  pendingExpiresAt?: string
  pairStatus?: 'static' | 'paired' | 'pending' | 'unreachable'
  pairedAt?: string
  updatedAt?: string
  transport?: {
    mode: 'direct' | 'relay' | 'multi_hop'
    relayUrl?: string | null
    relayInvalid?: boolean
    reverseConnected?: boolean
    nextHopNodeId?: string
    relatedRouteCount?: number
  }
  health?: {
    status: PeerHealthStatus
    lastVerifiedAt?: string
    lastError?: PeerDeliveryErrorCode
    lastErrorAt?: string
  }
  outbox?: {
    dmQueued: number
    dmFailed: number
    roomPending: number
    relayQueued: number
  }
  /** What unbinding this peer would do to rooms on both sides. */
  rooms?: {
    hostedMemberRooms: number
    hostedOwnerRooms: number
    remoteHostedRooms: number
    remoteOwnedRooms: number
  }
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

export type RoomConversationRow = Extract<ConversationRow, { kind: RoomKind }>
export type SpaceConversationRow = RoomConversationRow & { kind: 'space' }

export function isRoomConversation(row: ConversationRow): row is RoomConversationRow {
  return row.kind !== 'direct' && row.kind !== 'room-dm'
}

export function isSpaceConversation(row: ConversationRow): row is SpaceConversationRow {
  return isRoomConversation(row) && row.kind === 'space'
}

export type RoomDrafts = {
  drafts: ReadonlyMap<string, ComposerDocument>
  setDraft: (key: string, value: ComposerDocument) => void
}

export const dmKey = (nodeId: string, actor: string) => JSON.stringify(['dm', nodeId, actor])
export const roomKey = (key: string) => JSON.stringify(['room', key])
export const threadKey = (key: string, threadId: string) =>
  JSON.stringify(['thread', key, threadId])

export const PERSONAL_SPACE_ID = 'personal' as const
export type SpaceContextId = typeof PERSONAL_SPACE_ID | (string & {})

export interface SpaceSwitcherSummary {
  id: SpaceContextId
  row?: SpaceConversationRow
  host?: string
  memberCount?: number
  unreadCount: number
  hasAlert: boolean
}

export interface SearchConversationHit {
  row: ConversationRow
  spaceId: SpaceContextId
  spaceTitle?: string
}

export interface SpaceContextView {
  activeSpace: SpaceContextId
  activeSpaceRow?: SpaceConversationRow
  personal: SpaceSwitcherSummary
  spaces: SpaceSwitcherSummary[]
  hasOtherUnread: boolean
  searching: boolean
  pinned: ConversationRow[]
  direct: ConversationRow[]
  groups: ConversationRow[]
  channels: ConversationRow[]
  search: {
    direct: SearchConversationHit[]
    spaces: SearchConversationHit[]
    rooms: SearchConversationHit[]
  }
  resolveOwnerSpace: (row: ConversationRow) => SpaceContextId
  isProjectedInSpace: (row: ConversationRow, spaceId: SpaceContextId) => boolean
}

const keyOf = (room: { room_id: string; host_node_id: string }): string =>
  `${room.host_node_id}/${room.room_id}`

export function rowHasAlert(row: ConversationRow): boolean {
  const eviction =
    isRoomConversation(row) &&
    row.room.role === 'owner' &&
    row.room.eviction_at !== undefined &&
    !row.room.archived
  return Boolean((row.unread && !row.muted) || row.roomNotice || eviction)
}

function indexSpaceHierarchy(rows: readonly ConversationRow[]) {
  const spaces = rows.filter(isSpaceConversation)
  const roomById = new Map(
    rows.flatMap((row) =>
      isRoomConversation(row) && row.kind !== 'space' ? [[keyOf(row.room), row] as const] : [],
    ),
  )
  const parentByChild = new Map<string, string>()
  const parentByRoomId = new Map<string, string>()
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
        parentByRoomId.set(keyOf(child.room), space.key)
      }
    }
  }
  const childrenBySpace = new Map<string, RoomConversationRow[]>()
  for (const space of spaces) {
    const children = (space.room.visible_rooms ?? [])
      .map((link) => roomById.get(keyOf(link)))
      .filter(
        (row): row is RoomConversationRow => !!row && parentByChild.get(row.key) === space.key,
      )
    childrenBySpace.set(space.key, children)
  }
  return { spaces, roomById, parentByChild, parentByRoomId, childrenBySpace }
}

export function spaceMemberAddresses(
  space: SpaceConversationRow,
  children: readonly RoomConversationRow[],
): Set<string> {
  const members = new Set<string>()
  for (const member of space.room.members ?? []) {
    members.add(`${member.actor}@${member.node_id}`)
  }
  for (const child of children) {
    for (const member of child.room.members ?? []) {
      members.add(`${member.actor}@${member.node_id}`)
    }
  }
  return members
}

/** Voice rooms stay protocol-managed but surface nowhere in the conversation view. */
const isHiddenConversation = (row: ConversationRow): boolean =>
  isRoomConversation(row) && row.kind === 'voice'

export function conversationSections(
  rows: readonly ConversationRow[],
  matches: (row: ConversationRow) => boolean,
) {
  const visibleRows = rows.filter((row) => !isHiddenConversation(row))
  const { spaces, parentByChild, childrenBySpace } = indexSpaceHierarchy(visibleRows)
  return {
    direct: visibleRows.filter((row) => !isRoomConversation(row) && matches(row)),
    rooms: visibleRows.filter(
      (row) =>
        isRoomConversation(row) &&
        row.kind !== 'space' &&
        !parentByChild.has(row.key) &&
        matches(row),
    ),
    spaces: spaces.flatMap((space) => {
      const children = [...(childrenBySpace.get(space.key) ?? [])].sort(
        (a, b) => Number(b.pinned) - Number(a.pinned),
      )
      const ownMatch = matches(space)
      const visibleChildren = ownMatch ? children : children.filter(matches)
      return ownMatch || visibleChildren.length > 0
        ? [{ row: space, children: visibleChildren }]
        : []
    }),
  }
}

export function spaceContextSections({
  rows,
  activeSpace,
  query,
  kindLabel,
}: {
  rows: readonly ConversationRow[]
  activeSpace: SpaceContextId
  query: string
  kindLabel: (kind: ConversationKind) => string
}): SpaceContextView {
  const visibleRows = rows.filter((row) => !isHiddenConversation(row))
  const { spaces, parentByChild, parentByRoomId, childrenBySpace } =
    indexSpaceHierarchy(visibleRows)
  const spaceByKey = new Map(spaces.map((space) => [space.key, space]))
  const effectiveSpace: SpaceContextId =
    activeSpace !== PERSONAL_SPACE_ID && spaceByKey.has(activeSpace)
      ? activeSpace
      : PERSONAL_SPACE_ID
  const activeSpaceRow =
    effectiveSpace === PERSONAL_SPACE_ID ? undefined : spaceByKey.get(effectiveSpace)

  const resolveOwnerSpace = (row: ConversationRow): SpaceContextId => {
    if (isRoomConversation(row)) {
      if (row.kind === 'space') return row.key
      return parentByChild.get(row.key) ?? PERSONAL_SPACE_ID
    }
    if (row.kind === 'room-dm') {
      return parentByRoomId.get(keyOf(row.room)) ?? PERSONAL_SPACE_ID
    }
    return PERSONAL_SPACE_ID
  }

  const membersBySpace = new Map<string, Set<string>>()
  for (const space of spaces) {
    membersBySpace.set(space.key, spaceMemberAddresses(space, childrenBySpace.get(space.key) ?? []))
  }

  const isProjectedInSpace = (row: ConversationRow, spaceId: SpaceContextId): boolean => {
    if (spaceId === PERSONAL_SPACE_ID) {
      return resolveOwnerSpace(row) === PERSONAL_SPACE_ID
    }
    if (resolveOwnerSpace(row) === spaceId) return true
    if (row.kind === 'direct') {
      return membersBySpace.get(spaceId)?.has(`${row.actor}@${row.peer.nodeId}`) ?? false
    }
    return false
  }

  const canonicalUnreadBySpace = new Map<SpaceContextId, ConversationRow[]>()
  for (const row of visibleRows) {
    if (!rowHasAlert(row)) continue
    const owner = resolveOwnerSpace(row)
    const list = canonicalUnreadBySpace.get(owner) ?? []
    list.push(row)
    canonicalUnreadBySpace.set(owner, list)
  }

  const personalAlerts = canonicalUnreadBySpace.get(PERSONAL_SPACE_ID) ?? []
  const personal: SpaceSwitcherSummary = {
    id: PERSONAL_SPACE_ID,
    unreadCount: personalAlerts.length,
    hasAlert: personalAlerts.length > 0,
  }

  const spaceSummaries: SpaceSwitcherSummary[] = spaces.map((space) => {
    const alerts = canonicalUnreadBySpace.get(space.key) ?? []
    return {
      id: space.key,
      row: space,
      host: space.room.host_node_id,
      memberCount: space.room.member_count ?? space.room.members.length,
      unreadCount: alerts.length,
      hasAlert: alerts.length > 0,
    }
  })

  const visibleInActive = new Set<string>()
  for (const row of visibleRows) {
    if (isProjectedInSpace(row, effectiveSpace)) visibleInActive.add(row.key)
  }
  const hasOtherUnread = visibleRows.some(
    (row) => rowHasAlert(row) && !visibleInActive.has(row.key),
  )

  const searching = Boolean(query.trim())
  const search: SpaceContextView['search'] = { direct: [], spaces: [], rooms: [] }
  if (searching) {
    for (const row of visibleRows) {
      const ownerId = resolveOwnerSpace(row)
      const ownerSpace = ownerId === PERSONAL_SPACE_ID ? undefined : spaceByKey.get(ownerId)
      const extraContext = ownerSpace && ownerSpace.key !== row.key ? ownerSpace.title : undefined
      if (!matchesConversation(row, query, kindLabel(row.kind), extraContext)) continue
      const hit: SearchConversationHit = {
        row,
        spaceId: ownerId,
        spaceTitle: extraContext,
      }
      if (!isRoomConversation(row)) search.direct.push(hit)
      else if (row.kind === 'space') search.spaces.push(hit)
      else search.rooms.push(hit)
    }
  }

  const pinned: ConversationRow[] = []
  const direct: ConversationRow[] = []
  const groups: ConversationRow[] = []
  const channels: ConversationRow[] = []

  if (!searching) {
    if (effectiveSpace === PERSONAL_SPACE_ID) {
      for (const row of visibleRows) {
        if (resolveOwnerSpace(row) !== PERSONAL_SPACE_ID) continue
        if (row.pinned) {
          pinned.push(row)
          continue
        }
        if (!isRoomConversation(row)) direct.push(row)
        else if (row.kind === 'group') groups.push(row)
        else if (row.kind === 'channel') channels.push(row)
      }
    } else if (activeSpaceRow) {
      const spaceChildren = childrenBySpace.get(activeSpaceRow.key) ?? []
      const projectedDms = visibleRows.filter(
        (row) => !isRoomConversation(row) && isProjectedInSpace(row, activeSpaceRow.key),
      )
      const pinnedKeys = new Set<string>()
      for (const row of visibleRows) {
        if (!row.pinned || row.key === activeSpaceRow.key) continue
        if (isProjectedInSpace(row, activeSpaceRow.key)) {
          pinned.push(row)
          pinnedKeys.add(row.key)
        }
      }
      for (const child of spaceChildren) {
        if (pinnedKeys.has(child.key)) continue
        if (child.kind === 'group') groups.push(child)
        else if (child.kind === 'channel') channels.push(child)
      }
      for (const dm of projectedDms) {
        if (pinnedKeys.has(dm.key)) continue
        direct.push(dm)
      }
    }
  }

  return {
    activeSpace: effectiveSpace,
    activeSpaceRow,
    personal,
    spaces: spaceSummaries,
    hasOtherUnread,
    searching,
    pinned,
    direct,
    groups,
    channels,
    search,
    resolveOwnerSpace,
    isProjectedInSpace,
  }
}

export function matchesConversation(
  row: ConversationRow,
  query: string,
  kindLabel: string,
  extraContext?: string,
) {
  const directNames =
    row.kind === 'direct'
      ? [row.peer.name, row.actor]
      : row.kind === 'room-dm'
        ? [row.scope.actorId, row.room.name]
        : []
  const haystack = [row.title, row.subtitle, kindLabel, row.preview, extraContext, ...directNames]
    .filter((text): text is string => Boolean(text))
    .map((text) => text.normalize('NFKC').toLowerCase())
    .join('\n')
  return query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => haystack.includes(word))
}
