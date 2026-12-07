import { describe, expect, it } from 'vitest'
import { projectInbox, rejectedMigration } from '../src/client/inboxProjection.js'
import type { InboxRow, RoomInvite, RoomView } from '../src/client/rooms/types.js'

const room = (host: string, name = host): RoomView =>
  ({ host_node_id: host, room_id: 'shared', name }) as RoomView

const notice = (id: string, host: string | undefined, status = 'accepted'): InboxRow => ({
  id,
  type: 'room.result',
  room_id: 'shared',
  host_node_id: host,
  timestamp: 1,
  details: { status },
})

function invite(host: string, status: RoomInvite['status']): RoomInvite {
  return {
    actor: 'default',
    status,
    ticket: { host: { node_id: host }, room_id: 'shared', invite_id: 'same-ticket' },
  } as RoomInvite
}

function transition(id: string, host: string, status: RoomInvite['status'], timestamp: number) {
  return {
    ...notice(id, host, status),
    type: 'room.invite.result',
    timestamp,
    details: { status, ticket: invite(host, status).ticket },
  }
}

function migrate(from: string, to: string, id = `${from}-${to}`): InboxRow {
  return {
    ...notice(id, from),
    type: 'room.migrated',
    details: {
      notice: {
        old_room_id: 'shared',
        old_host_node_id: from,
        new_host: { node_id: to },
        new_room_id: 'shared',
      },
    },
  }
}

describe('unified inbox notification projection', () => {
  it('marks Space access changes in one conversation or the inbox and keeps acknowledged history', () => {
    const space = { ...room('space-host'), kind: 'space' as const }
    const event: InboxRow = {
      ...notice('access', 'space-host'),
      type: 'space.access_changed',
      details: { added_tags: ['staff'], removed_tags: [], added_rooms: 1, removed_rooms: 0 },
    }
    const project = (events: InboxRow[], rooms: RoomView[]) =>
      projectInbox({ events, rooms, invites: [] })
    const present = project([event], [space])
    expect(present.roomNoticeIds.get('space-host/shared')).toEqual(['access'])
    expect(present.exposureNoticeIds.has('space-host/shared')).toBe(false)
    expect(present.spaceNotices.get('space-host/shared')?.event).toEqual(event)
    expect(present.inboxCount).toBe(0)
    expect(project([event], [room('other')]).inboxCount).toBe(1)
    const read = project([{ ...event, read: true }], [space])
    expect(read.entries).toHaveLength(1)
    expect(read.roomNoticeIds.size).toBe(0)
    expect(read.spaceNotices.size).toBe(0)
  })
  it('groups a correlated child removal with the exact Space revision and keeps unmatched removals', () => {
    const space = { ...room('space-host'), kind: 'space' as const }
    const parent = { host_node_id: 'space-host', room_id: 'shared', room_state_version: 12 }
    const access: InboxRow = {
      ...notice('access', 'space-host'),
      type: 'space.access_changed',
      details: { removed_rooms: 1, room_state_version: 12 },
    }
    const removed: InboxRow = {
      ...notice('child', 'child-host'),
      type: 'room.removed',
      details: { space_policy_removal: parent },
    }
    const unmatched = {
      ...removed,
      id: 'other-child',
      details: { space_policy_removal: { ...parent, room_state_version: 11 } },
    }
    const view = projectInbox({ events: [access, removed, unmatched], rooms: [space], invites: [] })
    expect(view.roomNoticeIds.get('space-host/shared')).toEqual(['access', 'child'])
    expect(view.spaceNotices.get('space-host/shared')?.unreadIds).toEqual(['access', 'child'])
    expect(view.entries.map((entry) => entry.event.id)).toEqual(['access', 'other-child'])
    expect(view.inboxCount).toBe(1)
    expect(projectInbox({ events: [removed], rooms: [space], invites: [] }).inboxCount).toBe(1)
    const acknowledged = projectInbox({
      events: [{ ...access, read: true }, removed],
      rooms: [space],
      invites: [],
    })
    expect(acknowledged.roomNoticeIds.size).toBe(0)
    expect(acknowledged.inboxCount).toBe(0)
  })
  it('matches a migration conflict only to the exact source room, destination and Owner', () => {
    const source = { ...room('source'), role: 'owner' as const }
    const event: InboxRow = {
      ...notice('collision', 'source'),
      type: 'room.migration_rejected',
      details: {
        error_code: 'migration_destination_conflict',
        new_host_node_id: 'next',
        new_room_id: 'new-id',
      },
    }
    const attempt = { hostNodeId: 'next', roomId: 'new-id' }
    expect(rejectedMigration([event], source, attempt)).toBe(true)
    expect(rejectedMigration([event], source, { ...attempt, roomId: 'second-id' })).toBe(false)
    expect(rejectedMigration([event], source, { ...attempt, hostNodeId: 'other' })).toBe(false)
    expect(rejectedMigration([event], { ...source, host_node_id: 'other' }, attempt)).toBe(false)
    const member = { ...source, role: 'member' as const }
    expect(rejectedMigration([event], member, attempt)).toBe(false)
    expect(projectInbox({ events: [event], rooms: [source], invites: [] }).inboxCount).toBe(1)
    expect(projectInbox({ events: [event], rooms: [member], invites: [] }).entries).toEqual([])
  })
  it('prioritizes an active Owner retirement without a second alert in the inbox', () => {
    const deadline = 100_000
    const owner = { ...room('owner-host'), role: 'owner' as const, eviction_at: deadline }
    const member = { ...room('member-host'), role: 'member' as const }
    const retire = (id: string, host: string): InboxRow => ({
      ...notice(id, host),
      type: 'room.eviction',
      details: { eviction_at: deadline },
    })
    const events = [
      { ...notice('later', 'owner-host'), timestamp: 20, read: true },
      retire('owner-notice', 'owner-host'),
      retire('hidden', 'member-host'),
    ]
    const view = projectInbox({ invites: [], events, rooms: [owner, member] })
    expect(view.entries.map((entry) => entry.event.id)).toEqual(['owner-notice', 'later'])
    expect(view.entries[0]?.activeRetirement).toBe(true)
    expect([...view.roomNoticeIds]).toEqual([['owner-host/shared', ['owner-notice']]])
    expect(view.inboxCount).toBe(0)
  })
  it('places multiple informational notices on one exact room row and keeps actions in the inbox', () => {
    const only = room('first')
    const events = [
      notice('ack-one', 'first'),
      notice('ack-two', 'first'),
      notice('review-failure', 'first', 'rejected'),
      notice('missing-host', undefined),
      notice('missing-room', 'third'),
      {
        ...notice('conflicting-host', 'first'),
        details: { host_node_id: 'second', status: 'accepted' },
      },
    ]
    const view = projectInbox({ invites: [], events, rooms: [only, room('second')] })
    expect([...view.roomNoticeIds]).toEqual([['first/shared', ['ack-one', 'ack-two']]])
    expect(view.inboxCount).toBe(4)
    expect(view.entries.find(({ event }) => event.id === 'review-failure')?.room).toBe(only)
    expect(view.entries.find(({ event }) => event.id === 'missing-host')?.room).toBeUndefined()
    const partial = projectInbox({
      invites: [],
      events,
      rooms: [only],
      acknowledged: new Set(['ack-one']),
    })
    expect(partial.roomNoticeIds.get('first/shared')).toEqual(['ack-two'])
    const read = projectInbox({
      invites: [],
      events: events.map((event) => ({ ...event, read: event.id.startsWith('ack-') })),
      rooms: [only],
    })
    expect(read.entries).toHaveLength(6)
    expect(read.roomNoticeIds.size).toBe(0)
    expect(read.inboxCount).toBe(4)
  })

  it('combines invitation transitions by ticket, including a waiting invite that fails or expires', () => {
    const invites = [invite('first', 'pending_join'), invite('second', 'pending')]
    const duplicate = transition('early-update', 'first', 'pending_join', 2)
    const rooms = [room('first'), room('second')]
    const awaiting = projectInbox({ invites, events: [duplicate], rooms })
    expect(awaiting.inboxCount).toBe(1)
    expect(awaiting.entries).toHaveLength(0)
    expect(awaiting.activeInvites.map(({ invite }) => invite.status)).toEqual([
      'pending_join',
      'pending',
    ])
    expect(awaiting.activeInvites[1]?.room).toBeUndefined()
    const expired = transition('expired', 'first', 'expired', 3)
    const failure = {
      ...notice('extra-ack', 'first', 'expired'),
      details: { status: 'expired', invite_id: 'same-ticket' },
    }
    const changed = projectInbox({ invites, events: [duplicate, expired, failure], rooms })
    expect(changed.activeInvites).toHaveLength(1)
    expect(changed.entries).toHaveLength(1)
    expect(changed.entries[0]).toMatchObject({
      event: expired,
      unreadIds: ['expired', 'early-update', 'extra-ack'],
      inviteStatus: 'expired',
    })
    expect(changed.inboxCount).toBe(2)
    expect(changed.roomNoticeIds.size).toBe(0)
  })

  it('uses the joined room for a successful invitation and retains one read entry', () => {
    const joined = transition('confirmation', 'first', 'joined', 10)
    const duplicate = {
      ...notice('result', 'first', 'joined'),
      timestamp: 10,
      details: { status: 'joined', invite_id: 'same-ticket' },
    }
    const rooms = [room('first')]
    const invites = [invite('first', 'pending_join')]
    const view = projectInbox({ invites, events: [joined, duplicate], rooms })
    expect(view.inboxCount).toBe(0)
    expect(view.activeInvites).toHaveLength(0)
    expect(view.roomNoticeIds.get('first/shared')).toEqual(['confirmation', 'result'])
    const updated = projectInbox({
      invites,
      events: [joined, duplicate],
      rooms,
      acknowledged: new Set(['confirmation', 'result']),
    })
    expect(updated.entries).toMatchObject([{ event: joined, unreadIds: [] }])
    expect(updated.roomNoticeIds.size).toBe(0)
  })

  it('uses read migration receipts to link notices to an exact successor without guessing by room ID', () => {
    const old = migrate('old', 'middle')
    const current = { ...migrate('middle', 'current'), read: true }
    const invalid = { ...migrate('wrong', 'current'), host_node_id: 'different' }
    const latest = room('current')
    const view = projectInbox({
      invites: [],
      events: [old, current, invalid],
      rooms: [latest, room('coincidental')],
    })
    expect(view.entries.find(({ event }) => event === old)?.room).toBe(latest)
    expect(view.entries.find(({ event }) => event === invalid)?.room).toBeUndefined()
    expect(view.inboxCount).toBe(1)
    expect([...view.roomNoticeIds]).toEqual([['current/shared', ['old-middle']]])
  })
})
