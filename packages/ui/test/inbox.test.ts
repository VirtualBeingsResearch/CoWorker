import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Inbox, type ActiveInvite, type InboxEntry, type RoomInvite } from '../src/im/index.js'
import type { RoomView, SignedInviteTicket } from '../src/im/rooms/types.js'

const now = Date.parse('2026-05-10T12:00:00.000Z')

const t = (key: string) => key
const format = (value: number | string | Date) => new Date(value).toISOString()
const identity = {
  acknowledge: async () => ({ status: 'accepted' }),
  call: async <T>() => ({ status: 'accepted' }) as T,
  reload: () => {},
  open: () => {},
  migrate: () => {},
  setAlias: () => {},
  onSelect: () => {},
}

function ticket(): SignedInviteTicket {
  return {
    invite_id: 'invite-1',
    room_id: 'room-1',
    room_name: '测试群聊',
    room_kind: 'group',
    host: { node_id: 'host-1', public_key: '9F2A7C4ED18B36C5AA19BB02CC13DD24EE35FF46' },
    inviter_node_id: 'inviter-1',
    inviter_actor: 'Nick',
    mode: 'opt_in',
    history_mode: 'all',
    issued_at: new Date(now - 3_600_000).toISOString(),
    expires_at: new Date(now + 3_600_000).toISOString(),
    host_signature: 'signature',
  }
}

function room(): RoomView {
  return {
    host_node_id: 'host-1',
    room_id: 'room-1',
    kind: 'group',
    name: '测试群聊',
    member_count: 2,
    allow_member_dm: true,
    members_visible: true,
    role: 'owner',
  } as RoomView
}

function failedPost(): InboxEntry {
  return {
    event: {
      id: 'post-failed',
      type: 'room.result',
      room_id: 'room-1',
      host_node_id: 'host-1',
      timestamp: now,
      details: { status: 'rejected', error_code: 'unknown_peer', client_msg_id: 'c-1' },
    },
    room: room(),
    unreadIds: ['post-failed'],
    eventIds: ['post-failed'],
  }
}

function inviteHistory(status: RoomInvite['status']): InboxEntry {
  return {
    event: {
      id: 'invite-done',
      type: 'room.invite.result',
      room_id: 'room-1',
      host_node_id: 'host-1',
      timestamp: now,
      details: { status, ticket: ticket() },
    },
    room: room(),
    inviteStatus: status,
    unreadIds: [],
    eventIds: ['invite-done'],
  }
}

function renderInbox(entries: InboxEntry[], invites: ActiveInvite[] = []) {
  return renderToStaticMarkup(
    createElement(Inbox, {
      entries,
      activeInvites: invites,
      t,
      format,
      locale: 'zh-CN',
      localNodeId: 'local-1',
      ...identity,
    }),
  )
}

it('shows a failed room operation as a notice without the invitation verb', () => {
  const html = renderInbox([failedPost()])
  expect(html).toContain('rooms.err.failed')
  expect(html).not.toContain('rooms.inbox.invitedYou')
})

it('keeps the invitation verb on handled invitation records', () => {
  const html = renderInbox([inviteHistory('joined')])
  expect(html).toContain('rooms.inbox.invitedYou')
})
