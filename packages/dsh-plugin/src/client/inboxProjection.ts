import { keyOf, type InboxRow, type RoomInvite, type RoomView } from './rooms/types.js'

const statuses = [
  'pending',
  'pending_join',
  'joined',
  'declined',
  'expired',
  'revoked',
  'rejected',
] as const

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const identifier = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && !value.includes('/') ? value : undefined

function roomIdentity(host: unknown, room: unknown): string | undefined {
  const hostId = identifier(host)
  const roomId = identifier(room)
  return hostId && roomId ? `${hostId}/${roomId}` : undefined
}

export function eventTicket(event: InboxRow) {
  return record(event.details?.ticket ?? record(event.details?.result)?.ticket)
}

function eventStatus(event: InboxRow): RoomInvite['status'] | undefined {
  const status = event.details?.status
  return statuses.find((candidate) => candidate === status)
}

function considerTerminal(status: RoomInvite['status'] | undefined) {
  return status !== undefined && status !== 'pending' && status !== 'pending_join'
}

function directRoom(event: InboxRow): string | undefined {
  const ticket = eventTicket(event)
  const host = record(ticket?.host)?.node_id
  const detailHost = event.details?.host_node_id
  const declaredHosts = [event.host_node_id, detailHost, host].filter((id) => id !== undefined)
  const declaredRooms = [event.room_id, ticket?.room_id].filter((id) => id !== undefined)
  if (new Set(declaredHosts).size > 1 || new Set(declaredRooms).size > 1) return undefined
  return roomIdentity(declaredHosts[0], declaredRooms[0])
}

function migration(event: InboxRow) {
  if (event.type !== 'room.migrated') return undefined
  const notice = record(event.details?.notice)
  if (!notice || notice.old_room_id !== event.room_id) return undefined
  if (event.host_node_id !== undefined && event.host_node_id !== notice.old_host_node_id)
    return undefined
  const source = roomIdentity(notice.old_host_node_id, notice.old_room_id)
  const target = roomIdentity(record(notice.new_host)?.node_id, notice.new_room_id)
  return source && target && source !== target ? { source, target } : undefined
}

function newestFirst(events: readonly InboxRow[]) {
  const time = (value: number | string) => (typeof value === 'number' ? value : Date.parse(value))
  return [...events].sort((a, b) => (time(b.timestamp) || 0) - (time(a.timestamp) || 0))
}

/** Migration receipts stay usable as routing history after the user acknowledges them. */
export function migrationRoutes(events: readonly InboxRow[]): ReadonlyMap<string, string> {
  const routes = new Map<string, string>()
  for (const event of newestFirst(events)) {
    const route = migration(event)
    if (route && !routes.has(route.source)) routes.set(route.source, route.target)
  }
  return routes
}

export function followRoom<T>(
  rooms: ReadonlyMap<string, T>,
  routes: ReadonlyMap<string, string>,
  initial: string | undefined,
): T | undefined {
  const seen = new Set<string>()
  let key = initial
  while (key && !seen.has(key)) {
    const room = rooms.get(key)
    if (room !== undefined) return room
    seen.add(key)
    key = routes.get(key)
  }
}

function ticketKey(room: string | undefined, ticketId: unknown): string | undefined {
  return room && identifier(ticketId) ? JSON.stringify([room, ticketId]) : undefined
}

export function retirementDeadline(event: InboxRow): number | undefined {
  const value = event.details?.eviction_at
  return event.type === 'room.eviction' &&
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 8.64e15
    ? value
    : undefined
}

export function isMigrationConflict(event: InboxRow): boolean {
  return (
    event.type === 'room.migration_rejected' &&
    event.details?.error_code === 'migration_destination_conflict' &&
    identifier(event.details.new_host_node_id) !== undefined &&
    identifier(event.details.new_room_id) !== undefined
  )
}

export function rejectedMigration(
  events: readonly InboxRow[],
  room: RoomView,
  destination: { hostNodeId: string; roomId: string },
) {
  if (room.role !== 'owner') return false
  const latest = room.migration_rejection
  if (
    latest?.new_host_node_id === destination.hostNodeId &&
    latest.new_room_id === destination.roomId
  )
    return true
  return events.some(
    (event) =>
      directRoom(event) === keyOf(room) &&
      isMigrationConflict(event) &&
      event.details?.new_host_node_id === destination.hostNodeId &&
      event.details?.new_room_id === destination.roomId,
  )
}

export function spaceAccessChange(event: InboxRow) {
  if (event.type !== 'space.access_changed' || !directRoom(event)) return
  const details = event.details
  const tagNames = (list: unknown): string[] =>
    Array.isArray(list)
      ? list.filter((name): name is string => typeof name === 'string' && name.length > 0)
      : []
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
  const addedTags = tagNames(details?.added_tags)
  const removedTags = tagNames(details?.removed_tags)
  const addedRooms = count(details?.added_rooms)
  const removedRooms = count(details?.removed_rooms)
  const addedTagsMore = Math.max(0, count(details?.added_tags_total) - addedTags.length)
  const removedTagsMore = Math.max(0, count(details?.removed_tags_total) - removedTags.length)
  if (
    !addedTags.length &&
    !removedTags.length &&
    !addedTagsMore &&
    !removedTagsMore &&
    !addedRooms &&
    !removedRooms
  )
    return
  return { addedTags, removedTags, addedTagsMore, removedTagsMore, addedRooms, removedRooms }
}

function spaceRevision(key: string | undefined, version: unknown) {
  return key && typeof version === 'number' && Number.isSafeInteger(version) && version > 0
    ? JSON.stringify([key, version])
    : undefined
}

export interface InboxEntry {
  event: InboxRow
  room?: RoomView
  activeRetirement?: boolean
  inviteStatus?: RoomInvite['status']
  unreadIds: string[]
}

export interface ActiveInvite {
  invite: RoomInvite
  room?: RoomView
  unreadIds: string[]
}

/** Derive the single badge destination and associated acknowledgement IDs from one view. */
export function projectInbox({
  invites,
  events,
  rooms,
  acknowledged = new Set<string>(),
}: {
  invites: readonly RoomInvite[]
  events: readonly InboxRow[]
  rooms: readonly RoomView[]
  acknowledged?: ReadonlySet<string>
}) {
  const roomByKey = new Map(rooms.map((room) => [keyOf(room), room]))
  const routes = migrationRoutes(events)
  const unread = (event: InboxRow) => !event.read && !acknowledged.has(event.id)
  const groups = new Map<string, InboxRow[]>()
  const spaceRemovalGroups = new Map<string, InboxRow[]>()
  const sortedEvents = newestFirst(events)
  const spaceRemovals = new Map<string, InboxRow>()
  for (const event of sortedEvents) {
    if (!spaceAccessChange(event)?.removedRooms) continue
    const key = directRoom(event)
    const room = key ? roomByKey.get(key) : undefined
    if (room && room.kind !== 'space') continue
    const revision = spaceRevision(key, event.details?.room_state_version)
    if (revision && !spaceRemovals.has(revision)) spaceRemovals.set(revision, event)
  }
  for (const event of sortedEvents) {
    if (event.type === 'room.removed') {
      const source = record(event.details?.space_policy_removal)
      const revision = spaceRevision(
        roomIdentity(source?.host_node_id, source?.room_id),
        source?.room_state_version,
      )
      const spaceNotice = revision && spaceRemovals.get(revision)
      if (spaceNotice) {
        const related = spaceRemovalGroups.get(spaceNotice.id) ?? []
        related.push(event)
        spaceRemovalGroups.set(spaceNotice.id, related)
        continue
      }
    }
    const ticket = eventTicket(event)
    const key = ticketKey(directRoom(event), ticket?.invite_id ?? event.details?.invite_id)
    const groupKey = key ? `ticket:${key}` : `event:${event.id}`
    const group = groups.get(groupKey)
    if (group) group.push(event)
    else groups.set(groupKey, [event])
  }

  const activeInvites: ActiveInvite[] = []
  let inboxCount = 0
  for (const invite of invites) {
    const { ticket, status } = invite
    if (status !== 'pending' && status !== 'pending_join') continue
    const key = roomIdentity(ticket.host.node_id, ticket.room_id)
    const groupKey = `ticket:${ticketKey(key, ticket.invite_id)}`
    const group = groups.get(groupKey) ?? []
    // The room, invites, and inbox RPCs can observe different points in a transition.
    if (group.some((event) => considerTerminal(eventStatus(event)))) continue
    groups.delete(groupKey)
    activeInvites.push({
      invite,
      room: key && status === 'pending_join' ? roomByKey.get(key) : undefined,
      unreadIds: group.filter(unread).map((event) => event.id),
    })
    if (status === 'pending') inboxCount++
  }

  const entries: InboxEntry[] = []
  const roomNoticeIds = new Map<string, string[]>()
  const exposureNoticeIds = new Map<string, string[]>()
  const spaceNotices = new Map<string, InboxEntry>()
  for (const [key, group] of groups) {
    const invite = key.startsWith('ticket:') || group[0]!.type === 'room.invite.result'
    const latest = invite
      ? (group.find((row) => considerTerminal(eventStatus(row))) ?? group[0]!)
      : group[0]!
    const inviteStatus = invite ? eventStatus(latest) : undefined
    const event = invite
      ? (group.find(
          (row) => row.type === 'room.invite.result' && eventStatus(row) === inviteStatus,
        ) ?? latest)
      : latest
    const room =
      event.type === 'room.migrated'
        ? followRoom(roomByKey, routes, migration(event)?.target)
        : roomByKey.get(directRoom(event) ?? '')
    const deadline = retirementDeadline(event)
    if (event.type === 'room.eviction' && (!deadline || (room && room.role !== 'owner'))) continue
    if (
      event.type === 'room.migration_rejected' &&
      (!isMigrationConflict(event) || (room && room.role !== 'owner'))
    )
      continue
    const isSpaceChange = event.type === 'space.access_changed'
    if (isSpaceChange && (!spaceAccessChange(event) || (room && room.kind !== 'space'))) continue
    const activeRetirement = Boolean(deadline && room?.eviction_at === deadline && !room?.archived)
    const related = isSpaceChange && !unread(event) ? [] : (spaceRemovalGroups.get(event.id) ?? [])
    const unreadIds = [...group, ...related].filter(unread).map((row) => row.id)
    const entry: InboxEntry = {
      event,
      room,
      inviteStatus,
      unreadIds,
      ...(activeRetirement ? { activeRetirement } : {}),
    }
    entries.push(entry)
    if (!unreadIds.length || inviteStatus === 'pending_join') continue
    if (room && isSpaceChange && !spaceNotices.has(keyOf(room)))
      spaceNotices.set(keyOf(room), entry)
    const status = event.details?.status
    const informational = invite
      ? inviteStatus === 'joined' || inviteStatus === 'declined'
      : activeRetirement ||
        isSpaceChange ||
        event.type === 'room.migrated' ||
        (event.type === 'room.result' &&
          !event.details?.error_code &&
          ['accepted', 'joined'].includes(String(status)))
    if (room && informational) {
      const key = keyOf(room)
      const ids = roomNoticeIds.get(key)
      if (ids) ids.push(...unreadIds)
      else roomNoticeIds.set(key, [...unreadIds])
      if (!isSpaceChange)
        exposureNoticeIds.set(key, [...(exposureNoticeIds.get(key) ?? []), ...unreadIds])
    } else inboxCount++
  }
  entries.sort((a, b) => Number(Boolean(b.activeRetirement)) - Number(Boolean(a.activeRetirement)))
  return { activeInvites, entries, roomNoticeIds, exposureNoticeIds, spaceNotices, inboxCount }
}
