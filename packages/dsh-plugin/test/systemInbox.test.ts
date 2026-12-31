import { describe, expect, it } from 'vitest'
import {
  buildSystemInbox,
  historyIds,
  hostKeyFingerprint,
  inviteCountdown,
  relativeTime,
  type ActiveInvite,
  type InboxEntry,
  type RoomInvite,
  type RoomView,
  type SignedInviteTicket,
} from '@coworker/ui/im'

const HOUR = 3_600_000
const now = Date.parse('2026-05-10T12:00:00.000Z')

function ticket(overrides: Partial<SignedInviteTicket> = {}): SignedInviteTicket {
  return {
    invite_id: 'invite-1',
    room_id: 'room-1',
    room_name: 'Core Engineering',
    room_kind: 'group',
    host: { node_id: 'host-1', public_key: '9F2A7C4ED18B36C5AA19BB02CC13DD24EE35FF46' },
    inviter_node_id: 'inviter-1',
    inviter_actor: 'Nick',
    mode: 'opt_in',
    history_mode: 'all',
    issued_at: new Date(now - HOUR).toISOString(),
    expires_at: new Date(now + 9 * HOUR).toISOString(),
    host_signature: 'signature',
    ...overrides,
  }
}

function room(overrides: Partial<RoomView> = {}): RoomView {
  return {
    host_node_id: 'host-1',
    room_id: 'room-1',
    kind: 'group',
    name: 'Core Engineering',
    member_count: 8,
    allow_member_dm: true,
    members_visible: true,
    ...overrides,
  } as RoomView
}

function watch(overrides: Partial<ActiveInvite> = {}): ActiveInvite {
  const value = ticket()
  return {
    invite: {
      ticket: value,
      actor: 'human',
      status: 'pending',
      autoJoined: false,
      inviter_note: 'Come review the protocol',
    } as RoomInvite,
    unreadIds: ['notice-1'],
    eventIds: ['notice-1'],
    ...overrides,
  }
}

function handled(
  id: string,
  status: RoomInvite['status'],
  overrides: Partial<InboxEntry> = {},
): InboxEntry {
  return {
    event: {
      id,
      type: 'room.invite.result',
      room_id: 'room-1',
      host_node_id: 'host-1',
      timestamp: now - 3 * 24 * HOUR,
      details: { status, ticket: ticket() },
    },
    inviteStatus: status,
    unreadIds: [],
    eventIds: [id, `${id}-related`],
    ...overrides,
  }
}

describe('the system inbox model', () => {
  it('sorts by urgency and counts each item in exactly one filter', () => {
    const invites: ActiveInvite[] = [
      watch({ invite: { ...watch().invite, ticket: ticket({ invite_id: 'soon' }) } }),
      watch({
        invite: {
          ...watch().invite,
          ticket: ticket({
            invite_id: 'later',
            expires_at: new Date(now + 3 * 24 * HOUR).toISOString(),
          }),
        },
      }),
      watch({
        invite: {
          ...watch().invite,
          status: 'pending_join',
          ticket: ticket({ invite_id: 'joining' }),
        },
        room: room(),
      }),
    ]
    const entries: InboxEntry[] = [
      handled('joined', 'joined'),
      handled('expired', 'expired', {
        event: {
          id: 'expired',
          type: 'room.invite.result',
          room_id: 'room-1',
          host_node_id: 'host-1',
          timestamp: now - 2 * HOUR,
          details: { status: 'expired', ticket: ticket() },
        },
      }),
      {
        event: {
          id: 'retire',
          type: 'room.eviction',
          room_id: 'room-1',
          host_node_id: 'host-1',
          timestamp: now - HOUR,
          details: { eviction_at: now + 4 * 24 * HOUR },
        },
        room: room({ role: 'owner' } as Partial<RoomView>),
        activeRetirement: true,
        unreadIds: ['retire'],
        eventIds: ['retire'],
      },
    ]
    const view = buildSystemInbox({ invites, entries, now })
    expect(view.items.map((item) => item.key)).toEqual([
      'watch:host-1/soon',
      'watch:host-1/later',
      'watch:host-1/joining',
      'row:retire',
      'row:expired',
      'row:joined',
    ])
    expect(view.items.map((item) => item.kind)).toEqual([
      'invite',
      'invite',
      'pending',
      'notice',
      'history',
      'history',
    ])
    expect(view.counts).toEqual({ all: 6, pending: 2, processing: 1, notice: 1, history: 2 })
    // Every item is counted once: the filters partition the list.
    expect(
      view.counts.pending + view.counts.processing + view.counts.notice + view.counts.history,
    ).toBe(view.counts.all)
  })

  it('keeps the ids that acknowledge and remove a record', () => {
    const view = buildSystemInbox({
      invites: [watch()],
      entries: [handled('joined', 'joined')],
      now,
    })
    expect(view.unreadIds).toEqual(['notice-1'])
    expect(historyIds(view.items)).toEqual(['joined', 'joined-related'])
    expect(view.items[1]?.eventIds).toEqual(['joined', 'joined-related'])
  })

  it('routes failed room operations to notices, never to invite history', () => {
    const failedPost: InboxEntry = {
      event: {
        id: 'post-failed',
        type: 'room.result',
        room_id: 'room-1',
        host_node_id: 'host-1',
        timestamp: now - HOUR,
        details: { status: 'rejected', error_code: 'unknown_peer', client_msg_id: 'c-1' },
      },
      room: room(),
      unreadIds: ['post-failed'],
      eventIds: ['post-failed'],
    }
    const view = buildSystemInbox({
      invites: [],
      entries: [failedPost, handled('joined', 'joined')],
      now,
    })
    expect(view.items.map((item) => item.kind)).toEqual(['notice', 'history'])
    expect(historyIds(view.items)).toEqual(['joined', 'joined-related'])
  })

  it('reads a ticket deadline, its urgency window, and a grouped host key', () => {
    expect(inviteCountdown(ticket().expires_at, now)).toMatchObject({
      days: 0,
      hours: 9,
      urgent: true,
    })
    expect(
      inviteCountdown(new Date(now + 3 * 24 * HOUR + 12 * HOUR).toISOString(), now),
    ).toMatchObject({ days: 3, hours: 12, urgent: false })
    expect(inviteCountdown(new Date(now - HOUR).toISOString(), now)).toBeUndefined()
    expect(hostKeyFingerprint('9F2A7C4ED18B36C5AA19BB02CC13DD24EE35FF46')).toBe(
      '9F2A 7C4E D18B 36C5 AA19',
    )
  })

  it('renders handled records as relative time in the reader locale', () => {
    expect(relativeTime(now - 3 * 24 * HOUR, 'en-US', now)).toBe('3 days ago')
    expect(relativeTime(now - 3 * 24 * HOUR, 'zh-CN', now)).toBe('3天前')
    expect(relativeTime(now - 31 * 24 * HOUR, 'en-US', now)).toBeUndefined()
    expect(relativeTime(now + HOUR, 'en-US', now)).toBeUndefined()
  })
})
