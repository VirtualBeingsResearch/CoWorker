import { afterEach, describe, expect, it } from 'vitest'
import {
  AnalyticsStore,
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  CommunicationTokenRegistry,
  HeuristicAttentionScorer,
  MailboxStore,
  RoomAttachmentStore,
  RoomManager,
  relayRouteAllowed,
  type MailboxStore as MailboxStoreType,
  type RoomManager as RoomManagerType,
} from '@coworker/core'
import { roomCursorPublisher } from '../src/streamHub.js'
import { createHarness, mountApp, waitFor, type Harness } from './helpers/runtimeHarness.js'

const COMM = {
  authorization: 'Bearer comm-tok',
  'content-type': 'application/json',
}
const ADMIN = {
  authorization: 'Bearer adm-tok',
  'content-type': 'application/json',
}

interface Fixture {
  harness: Harness
  mailbox: MailboxStoreType
  router: AttentionRouter
  scheduler: AttentionFeedbackScheduler
  control: AttentionControl
  rooms: RoomManagerType
  roomAttachments: RoomAttachmentStore
  analytics: AnalyticsStore
  app: ReturnType<typeof mountApp>
  events: Array<Record<string, unknown>>
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

async function boot(): Promise<Fixture> {
  const tokens = new CommunicationTokenRegistry({
    primaryToken: 'comm-tok',
    explicit: true,
  })
  const harness = await createHarness({ adminToken: 'adm-tok', tokens })
  const events: Array<Record<string, unknown>> = []
  const mailbox: MailboxStore = new MailboxStore({
    dataDir: harness.config.dataDir,
    onCursorChange: roomCursorPublisher(harness.streamHub, () => rooms),
  })
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 600_000, minObservationMs: 0 })
  const router = new AttentionRouter({
    mailbox,
    feedbackScheduler: scheduler,
    digestWindowMs: 600_000,
  })
  const control = new AttentionControl({ mailbox, router, scheduler })
  const publishAttention = (inspection: ReturnType<HeuristicAttentionScorer['inspect']>) => {
    harness.streamHub.broadcast({
      type: 'attention.updated',
      data: { owner_id: inspection.owner_id, policy: inspection },
    })
  }
  const mainScorer = new HeuristicAttentionScorer({
    ownerId: 'main',
    dataDir: harness.config.dataDir,
    onPolicyChange: publishAttention,
  })
  router.registerOwner({
    ownerId: 'main',
    shortTerm: harness.runtime.shortTerm,
    inbox: harness.runtime.inboxWatcher,
    scorer: mainScorer,
    getIsSleeping: () => harness.runtime.state.is_sleeping,
  })
  const roomAttachments = new RoomAttachmentStore({ dataDir: harness.config.dataDir })
  const analytics = new AnalyticsStore({ dataDir: harness.config.dataDir })
  const rooms: RoomManager = new RoomManager({
    dataDir: harness.config.dataDir,
    mailbox,
    router,
    attachments: roomAttachments,
    analytics,
    onRoomMessage: (event) => {
      harness.streamHub.broadcast({
        type: 'room.message',
        data: { room: event.room, message: event.message, mentions: event.mentions },
      })
    },
    onRoomEvent: (event) => {
      harness.streamHub.broadcast({ type: event.type, data: event })
    },
  })
  harness.streamHub.registerSse('dsh-client', (payload) => {
    events.push(payload as unknown as Record<string, unknown>)
  })
  const app = mountApp(harness, {
    mailbox,
    attentionRouter: router,
    attentionControl: control,
    rooms,
    roomAttachments,
    analytics,
    adminToken: 'adm-tok',
  })
  cleanups.push(async () => {
    router.shutdown()
    scheduler.close()
    roomAttachments.close()
    analytics.close()
    mailbox.close()
    await harness.close()
  })
  return {
    harness,
    mailbox,
    router,
    scheduler,
    control,
    rooms,
    roomAttachments,
    analytics,
    app,
    events,
  }
}

function roomBody() {
  return {
    id: 'frontend',
    name: 'Frontend room',
    description: 'API room',
    members: [
      { id: 'alice', kind: 'user', display_name: 'Alice' },
      { id: 'main', kind: 'main', display_name: 'Main' },
    ],
    max_auto_hops: 2,
  }
}

describe('rooms, mailbox, and attention HTTP API', () => {
  it('requires the communication token on every relay-visible route', async () => {
    const { app } = await boot()
    expect((await app.request('/api/rooms')).status).toBe(401)
    expect((await app.request('/api/rooms', { headers: COMM })).status).toBe(200)
    expect(
      (
        await app.request('/api/rooms', {
          headers: { authorization: 'Bearer wrong' },
        })
      ).status,
    ).toBe(401)
    expect((await app.request('/api/mailbox/unread')).status).toBe(401)
    expect((await app.request('/api/attention/snapshot')).status).toBe(401)
    expect((await app.request('/api/attention/snapshot', { headers: COMM })).status).toBe(200)
  })

  it('creates, reads, patches, lists, and deletes rooms over HTTP', async () => {
    const { app } = await boot()
    const created = await app.request('/api/rooms', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify(roomBody()),
    })
    expect(created.status).toBe(201)
    const room = (await created.json()) as Record<string, unknown>
    expect(room['id']).toBe('frontend')
    expect((await app.request('/api/rooms/frontend', { headers: COMM })).status).toBe(200)

    const patched = await app.request('/api/rooms/frontend', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ name: 'Frontend renamed', max_auto_hops: 3 }),
    })
    expect(patched.status).toBe(200)
    expect(((await patched.json()) as Record<string, unknown>)['name']).toBe('Frontend renamed')

    const messages = await app.request('/api/rooms/frontend/messages', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ content: 'hello API', sender_id: 'alice' }),
    })
    expect(messages.status).toBe(201)
    expect(((await messages.json()) as Record<string, unknown>)['auto_hops_count']).toBe(0)
    const listed = await app.request('/api/rooms/frontend/messages?after_seq=0&limit=10', {
      headers: COMM,
    })
    expect(listed.status).toBe(200)
    const page = (await listed.json()) as { messages: Array<Record<string, unknown>> }
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]?.['content']).toBe('hello API')

    const deleted = await app.request('/api/rooms/frontend', {
      method: 'DELETE',
      headers: COMM,
    })
    expect(deleted.status).toBe(200)
    expect((await app.request('/api/rooms/frontend', { headers: COMM })).status).toBe(404)
  })

  it('pages a room transcript from the newest end with tail', async () => {
    const { app } = await boot()
    await app.request('/api/rooms', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify(roomBody()),
    })
    for (const content of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      const posted = await app.request('/api/rooms/frontend/messages', {
        method: 'POST',
        headers: COMM,
        body: JSON.stringify({ content, sender_id: 'alice' }),
      })
      expect(posted.status).toBe(201)
    }

    const tail = await app.request('/api/rooms/frontend/messages?tail=2', { headers: COMM })
    expect(tail.status).toBe(200)
    const tailPage = (await tail.json()) as { messages: Array<Record<string, unknown>> }
    expect(tailPage.messages.map((message) => message['content'])).toEqual(['m4', 'm5'])

    // Without `tail` the route still pages forward from `after_seq`.
    const forward = await app.request('/api/rooms/frontend/messages?after_seq=0&limit=2', {
      headers: COMM,
    })
    const forwardPage = (await forward.json()) as { messages: Array<Record<string, unknown>> }
    expect(forwardPage.messages.map((message) => message['content'])).toEqual(['m1', 'm2'])

    expect(
      (await app.request('/api/rooms/frontend/messages?tail=501', { headers: COMM })).status,
    ).toBe(422)
    expect(
      (await app.request('/api/rooms/frontend/messages?tail=nope', { headers: COMM })).status,
    ).toBe(422)
  })

  it('keeps disabled read progress private and rejects ordinary members on management routes', async () => {
    const { app, mailbox, events } = await boot()
    await app.request('/api/rooms', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify(roomBody()),
    })
    const mutate = (method: string, suffix: string, body: unknown) =>
      app.request(`/api/rooms/frontend${suffix}`, {
        method,
        headers: COMM,
        body: JSON.stringify(body),
      })
    expect((await mutate('PATCH', '', { caller_id: 'main', name: 'not allowed' })).status).toBe(403)
    expect(
      (await mutate('PATCH', '', { caller_id: 'absent', read_receipts_enabled: true })).status,
    ).toBe(403)
    expect((await mutate('DELETE', '?caller_id=main', {})).status).toBe(403)
    expect((await mutate('POST', '/messages', { sender_id: 'alice', content: 'one' })).status).toBe(
      201,
    )
    const read = await mutate('POST', '/read', { caller_id: 'main', up_to_seq: 1 })
    expect(await read.json()).toEqual({ enabled: false, cursor: null })
    expect(mailbox.getCursor('main', 'room:frontend').last_read_seq).toBe(1)
    expect(
      events.some(
        (event) => event['type'] === 'room.read_cursor' || event['type'] === 'room.read_receipts',
      ),
    ).toBe(false)
    expect(
      await (await app.request('/api/mailbox/unread?owner=main', { headers: COMM })).text(),
    ).not.toContain('room:frontend')
    expect((await mutate('POST', '/typing', { caller_id: 'main', actor_id: 'alice' })).status).toBe(
      403,
    )
  })

  it('reports mailbox unread summaries and an attention snapshot', async () => {
    const { app, mailbox } = await boot()
    const message = mailbox.appendMessage({
      channel_key: 'wecom:group:api',
      channel_label: 'API group',
      speaker_kind: 'user',
      speaker_id: 'wecom:alice',
      speaker_name: 'Alice',
      content: 'unread for main',
      mentions: ['main'],
    })
    expect(message.seq).toBe(1)
    const unread = await app.request('/api/mailbox/unread?owner=main', { headers: COMM })
    expect(unread.status).toBe(200)
    const summary = (await unread.json()) as {
      owner_id: string
      channels: Array<Record<string, unknown>>
    }
    expect(summary.owner_id).toBe('main')
    expect(summary.channels[0]).toMatchObject({
      channel_key: 'wecom:group:api',
      unread_count: 1,
      mention_count: 1,
    })
    expect(
      (await app.request('/api/mailbox/unread?owner=bad%20owner', { headers: COMM })).status,
    ).toBe(400)
    const snapshot = await app.request('/api/attention/snapshot', { headers: COMM })
    expect(snapshot.status).toBe(200)
    const body = (await snapshot.json()) as {
      owners: Array<Record<string, unknown>>
      generated_at: string
    }
    expect(body.owners.map((owner) => owner['owner_id'])).toContain('main')
    expect(typeof body.generated_at).toBe('string')
  })

  it('protects the administrator attention endpoints and applies lock/policy/rollback', async () => {
    const { app, events } = await boot()
    expect(
      (
        await app.request('/api/admin/attention/main/lock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ channel_key: 'room:frontend', mode: 'badge' }),
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await app.request('/api/admin/attention/main/lock', {
          method: 'POST',
          headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
          body: JSON.stringify({ channel_key: 'room:frontend', mode: 'badge' }),
        })
      ).status,
    ).toBe(403)
    const lock = await app.request('/api/admin/attention/main/lock', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({
        channel_key: 'room:frontend',
        mode: 'badge',
        reason: 'quiet room',
      }),
    })
    expect(lock.status).toBe(200)
    const locked = (await lock.json()) as {
      l0_locks: Record<string, { mode: string }>
      version: number
    }
    expect(locked.l0_locks['room:frontend']?.mode).toBe('badge')
    expect(events.some((event) => event['type'] === 'attention.updated')).toBe(true)

    const lockedPolicy = await app.request('/api/admin/attention/main/policy', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ channel_key: 'room:frontend', mode: 'immediate' }),
    })
    expect(lockedPolicy.status).toBe(400)
    expect(String(((await lockedPolicy.json()) as { detail: string }).detail)).toContain('L0')

    const policy = await app.request('/api/admin/attention/main/policy', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({
        active_focus: ['payments'],
        rule: { kind: 'keyword', pattern: 'outage', route: 'immediate', delta: 0.1 },
      }),
    })
    expect(policy.status).toBe(200)
    const updated = (await policy.json()) as {
      active_focus: string[]
      rules: unknown[]
      version: number
    }
    expect(updated.active_focus).toEqual(['payments'])
    expect(updated.rules).toHaveLength(1)

    const clear = await app.request('/api/admin/attention/main/lock', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ channel_key: 'room:frontend', mode: null }),
    })
    expect(clear.status).toBe(200)
    const mode = await app.request('/api/admin/attention/main/policy', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ channel_key: 'room:frontend', mode: 'digest' }),
    })
    expect(mode.status).toBe(200)
    expect(
      ((await mode.json()) as { channel_defaults: Record<string, string> }).channel_defaults[
        'room:frontend'
      ],
    ).toBe('digest')

    const rollback = await app.request('/api/admin/attention/main/rollback', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ version: locked.version }),
    })
    expect(rollback.status).toBe(200)
    expect(typeof ((await rollback.json()) as { version: number }).version).toBe('number')
    expect(
      (
        await app.request('/api/admin/attention/unknown/rollback', {
          method: 'POST',
          headers: ADMIN,
          body: JSON.stringify({ version: 1 }),
        })
      ).status,
    ).toBe(404)
  })

  it('broadcasts room.message, room.read_cursor, and attention.updated over StreamHub', async () => {
    const { app, events } = await boot()
    await app.request('/api/rooms', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ ...roomBody(), read_receipts_enabled: true }),
    })
    const posted = await app.request('/api/rooms/frontend/messages', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ content: 'broadcast me', sender_id: 'alice' }),
    })
    expect(posted.status).toBe(201)
    expect(await waitFor(() => events.some((event) => event['type'] === 'room.message'))).toBe(true)
    expect(await waitFor(() => events.some((event) => event['type'] === 'room.read_cursor'))).toBe(
      true,
    )
    await app.request('/api/admin/attention/main/lock', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ channel_key: 'room:frontend', mode: 'badge' }),
    })
    expect(await waitFor(() => events.some((event) => event['type'] === 'attention.updated'))).toBe(
      true,
    )
  })
})

describe('room governance, threads, actions, attachments, and analytics API', () => {
  const createRoom = async (
    app: Fixture['app'],
    body: Record<string, unknown>,
  ): Promise<Response> =>
    await app.request('/api/rooms', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify(body),
    })

  const postMessage = async (
    app: Fixture['app'],
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Response> =>
    await app.request(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify(body),
    })

  it('creates spaces, channels, governance changes, and role-scoped operations', async () => {
    const { app } = await boot()
    const space = await createRoom(app, {
      id: 'space1',
      name: 'Space one',
      kind: 'space',
      members: [{ id: 'alice', kind: 'user', display_name: 'Alice' }],
    })
    expect(space.status).toBe(201)
    expect(((await space.json()) as Record<string, unknown>)['kind']).toBe('space')

    const channel = await createRoom(app, {
      id: 'chan',
      name: 'Channel one',
      kind: 'channel',
      space_id: 'space1',
      members: [
        { id: 'alice', kind: 'user', display_name: 'Alice' },
        { id: 'main', kind: 'main', display_name: 'Main' },
      ],
      channel_post_policy: 'admins_only',
      allow_comments: false,
      allow_member_dm: true,
      read_receipts_enabled: true,
      analytics_visibility: 'admins',
      max_attachment_bytes: 1000,
      max_room_storage_bytes: 2000,
    })
    expect(channel.status).toBe(201)
    const channelBody = (await channel.json()) as Record<string, unknown>
    expect(channelBody).toMatchObject({
      kind: 'channel',
      space_id: 'space1',
      channel_post_policy: 'admins_only',
      allow_comments: false,
      allow_member_dm: true,
      read_receipts_enabled: true,
      analytics_visibility: 'admins',
      max_attachment_bytes: 1000,
      max_room_storage_bytes: 2000,
    })
    const spaceBody = (await (
      await app.request('/api/rooms/space1', { headers: COMM })
    ).json()) as {
      child_room_ids: string[]
    }
    expect(spaceBody.child_room_ids).toContain('chan')

    expect(
      (
        await postMessage(app, 'chan', {
          content: 'member cannot broadcast',
          sender_id: 'main',
        })
      ).status,
    ).toBe(400)
    expect(
      (await postMessage(app, 'chan', { content: 'owner broadcast', sender_id: 'alice' })).status,
    ).toBe(201)
    expect(
      (
        await postMessage(app, 'chan', {
          content: 'comment is disabled',
          sender_id: 'main',
          thread_root_id: 'x',
        })
      ).status,
    ).toBe(400)

    const invited = await app.request('/api/rooms/chan/members/invite', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        caller_id: 'alice',
        member: { id: 'bob', kind: 'user', display_name: 'Bob' },
        history_mode: 'recent_20',
      }),
    })
    expect(invited.status).toBe(201)
    const invitedRoom = (await invited.json()) as {
      members: Array<Record<string, unknown>>
    }
    expect(invitedRoom.members.find((member) => member['id'] === 'bob')).toMatchObject({
      role: 'member',
      joined_at_seq: 1,
      history_visible_from_seq: 1,
    })

    expect(
      (
        await app.request('/api/rooms/chan/members/bob/kick', {
          method: 'POST',
          headers: COMM,
          body: JSON.stringify({ caller_id: 'alice' }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request('/api/rooms/chan/members/invite', {
          method: 'POST',
          headers: COMM,
          body: JSON.stringify({
            caller_id: 'alice',
            member: { id: 'bob', kind: 'user', display_name: 'Bob' },
            history_mode: 'all',
          }),
        })
      ).status,
    ).toBe(201)
    const promoted = await app.request('/api/rooms/chan/members/bob/role', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'alice', role: 'admin' }),
    })
    expect(promoted.status).toBe(200)
    const transferred = await app.request('/api/rooms/chan/transfer-owner', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'alice', target_member_id: 'bob' }),
    })
    expect(transferred.status).toBe(200)
    const transferredRoom = (await transferred.json()) as {
      members: Array<Record<string, unknown>>
    }
    expect(transferredRoom.members.find((member) => member['id'] === 'bob')?.['role']).toBe('owner')
    expect(transferredRoom.members.find((member) => member['id'] === 'alice')?.['role']).toBe(
      'admin',
    )

    const ownerOps = (await (
      await app.request('/api/rooms/chan/operations?caller_id=alice', { headers: COMM })
    ).json()) as { operations: Array<{ id: string }>; caller_role: string }
    expect(ownerOps.caller_role).toBe('admin')
    expect(ownerOps.operations.map((operation) => operation.id)).toContain('room.update_meta')
    expect(ownerOps.operations.map((operation) => operation.id)).not.toContain('room.delete')
    const memberOps = (await (
      await app.request('/api/rooms/chan/operations?caller_id=main', { headers: COMM })
    ).json()) as { operations: Array<{ id: string }> }
    expect(memberOps.operations.map((operation) => operation.id)).toContain('members.invite')
    expect(memberOps.operations.map((operation) => operation.id)).not.toContain('members.kick')
    expect(memberOps.operations.map((operation) => operation.id)).toContain('messages.search')
  })

  it('updates and clears announcements and manages the shared board over HTTP', async () => {
    const { app } = await boot()
    await createRoom(app, roomBody())
    const set = await app.request('/api/rooms/frontend/announcement', {
      method: 'PUT',
      headers: COMM,
      body: JSON.stringify({
        caller_id: 'alice',
        content: 'No deploys before the review',
        mention_all: true,
      }),
    })
    expect(set.status).toBe(200)
    const withAnnouncement = (await set.json()) as {
      announcement: Record<string, unknown> | null
    }
    expect(withAnnouncement.announcement).toMatchObject({
      content: 'No deploys before the review',
      version: 1,
      updated_by: 'alice',
    })
    const messages = (await (
      await app.request('/api/rooms/frontend/messages', { headers: COMM })
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(messages.messages.at(-1)?.['content']).toContain('No deploys before the review')
    expect(messages.messages.at(-1)?.['mentions']).toContain('all')

    expect(
      (
        await app.request('/api/rooms/frontend/announcement', {
          method: 'DELETE',
          headers: COMM,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        (await (await app.request('/api/rooms/frontend', { headers: COMM })).json()) as {
          announcement: unknown
        }
      ).announcement,
    ).toBeNull()

    const boardItem = await app.request('/api/rooms/frontend/board', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'main', title: 'Publish notes', status: 'in_progress' }),
    })
    expect(boardItem.status).toBe(201)
    const boardRoom = (await boardItem.json()) as { board: Array<Record<string, unknown>> }
    const item = boardRoom.board[0]!
    expect(item).toMatchObject({
      title: 'Publish notes',
      status: 'in_progress',
      created_by: 'main',
    })
    const listed = (await (
      await app.request('/api/rooms/frontend/board', { headers: COMM })
    ).json()) as { board: Array<Record<string, unknown>> }
    expect(listed.board).toHaveLength(1)
    expect(
      (
        await app.request(`/api/rooms/frontend/board/${String(item['id'])}`, {
          method: 'DELETE',
          headers: COMM,
          body: JSON.stringify({ caller_id: 'main' }),
        })
      ).status,
    ).toBe(200)
  })

  it('supports threads, edits, reactions, CJK search, history boundaries, and recall', async () => {
    const { app, events } = await boot()
    await createRoom(app, roomBody())
    const rootResponse = await postMessage(app, 'frontend', {
      content: '项目周报总结 alpha',
      sender_id: 'alice',
    })
    expect(rootResponse.status).toBe(201)
    const root = (await rootResponse.json()) as { message: Record<string, unknown> }
    const rootId = String(root.message['message_id'])
    const replyResponse = await postMessage(app, 'frontend', {
      content: 'thread reply',
      sender_id: 'alice',
      thread_root_id: rootId,
    })
    expect(replyResponse.status).toBe(201)

    const topLevel = (await (
      await app.request('/api/rooms/frontend/messages?include_threads=false', { headers: COMM })
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(topLevel.messages).toHaveLength(1)
    expect(topLevel.messages[0]?.['thread_reply_count']).toBe(1)
    const threaded = (await (
      await app.request(`/api/rooms/frontend/messages?thread_root_id=${rootId}`, {
        headers: COMM,
      })
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(threaded.messages.map((message) => message['content'])).toEqual(['thread reply'])

    const edited = await app.request(`/api/rooms/frontend/messages/${rootId}`, {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'alice', content: '项目周报总结 alpha v2' }),
    })
    expect(edited.status).toBe(200)
    const editedBody = (await edited.json()) as { message: Record<string, unknown> }
    expect(editedBody.message['edit_version']).toBe(1)
    expect(
      await waitFor(() => events.some((event) => event['type'] === 'room.message.edited')),
    ).toBe(true)
    expect(
      (
        await app.request(`/api/rooms/frontend/messages/${rootId}`, {
          method: 'PATCH',
          headers: COMM,
          body: JSON.stringify({ caller_id: 'main', content: 'nope' }),
        })
      ).status,
    ).toBe(400)

    const reaction = await app.request(`/api/rooms/frontend/messages/${rootId}/reactions`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'main', emoji: '👍' }),
    })
    expect(reaction.status).toBe(200)
    expect(((await reaction.json()) as { added: boolean }).added).toBe(true)

    const chinese = (await (
      await app.request(
        `/api/rooms/frontend/search?q=${encodeURIComponent('周报')}&viewer_id=alice`,
        { headers: COMM },
      )
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(chinese.messages).toHaveLength(1)
    const english = (await (
      await app.request(`/api/rooms/frontend/search?q=alpha&viewer_id=alice`, { headers: COMM })
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(english.messages).toHaveLength(1)

    await app.request('/api/rooms/frontend/members/invite', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        caller_id: 'alice',
        member: { id: 'bob', kind: 'user', display_name: 'Bob' },
        history_mode: 'since_joined',
      }),
    })
    const hiddenForBob = (await (
      await app.request(
        `/api/rooms/frontend/search?q=${encodeURIComponent('周报')}&viewer_id=bob`,
        { headers: COMM },
      )
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(hiddenForBob.messages).toHaveLength(0)
    const hiddenMessages = (await (
      await app.request('/api/rooms/frontend/messages?viewer_id=bob', { headers: COMM })
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(hiddenMessages.messages).toHaveLength(0)

    const recalled = await app.request(`/api/rooms/frontend/messages/${rootId}/recall`, {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'alice' }),
    })
    expect(recalled.status).toBe(200)
    expect(((await recalled.json()) as { message: { content: string } }).message.content).toBe('')
    const afterRecall = (await (
      await app.request(`/api/rooms/frontend/search?q=${encodeURIComponent('周报')}`, {
        headers: COMM,
      })
    ).json()) as { messages: Array<Record<string, unknown>> }
    expect(afterRecall.messages).toHaveLength(0)
  })

  it('records and exposes read receipts only when the room enables them', async () => {
    const { app } = await boot()
    await createRoom(app, roomBody())
    expect(
      (
        await app.request('/api/rooms/frontend', {
          method: 'PATCH',
          headers: COMM,
          body: JSON.stringify({ read_receipts_enabled: true }),
        })
      ).status,
    ).toBe(200)
    const posted = await postMessage(app, 'frontend', {
      content: 'read receipt target',
      sender_id: 'alice',
    })
    const message = (await posted.json()) as { message: { seq: number } }
    const marked = await app.request('/api/rooms/frontend/read', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'main', up_to_seq: message.message.seq }),
    })
    expect(marked.status).toBe(200)
    expect(((await marked.json()) as { enabled: boolean }).enabled).toBe(true)
    const receipts = (await (
      await app.request('/api/rooms/frontend/read-receipts?caller_id=alice', { headers: COMM })
    ).json()) as {
      enabled: boolean
      cursors: Array<{ member_id: string; owner_id: string; last_read_seq: number }>
    }
    expect(receipts.enabled).toBe(true)
    expect(receipts.cursors.find((cursor) => cursor.member_id === 'main')).toMatchObject({
      owner_id: 'main',
      last_read_seq: message.message.seq,
    })
    await app.request('/api/rooms/frontend', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ read_receipts_enabled: false }),
    })
    const disabled = (await (
      await app.request('/api/rooms/frontend/read-receipts', { headers: COMM })
    ).json()) as { enabled: boolean; cursors: unknown[] }
    expect(disabled).toEqual({ enabled: false, cursors: [] })
  })

  it('uploads chunked binary attachments and downloads them with HTTP Range', async () => {
    const { app } = await boot()
    await createRoom(app, roomBody())
    const init = await app.request('/api/rooms/frontend/attachments/init', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        filename: 'hello.txt',
        media_type: 'text/plain',
        expected_size: 11,
        caller_id: 'alice',
      }),
    })
    expect(init.status).toBe(201)
    const upload = (await init.json()) as { upload_id: string; chunk_size: number }
    expect(upload.chunk_size).toBe(4 * 1024 * 1024)
    const uploadId = upload.upload_id

    expect(
      (
        await app.request(`/api/rooms/frontend/attachments/${uploadId}/chunk?offset=0`, {
          method: 'PUT',
          headers: { ...COMM, 'x-upload-offset': '0' },
          body: new TextEncoder().encode('hello '),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request(`/api/rooms/frontend/attachments/${uploadId}/chunk`, {
          method: 'PUT',
          headers: { ...COMM, 'x-upload-offset': '0' },
          body: new TextEncoder().encode('xx'),
        })
      ).status,
    ).toBe(400)
    const second = await app.request(`/api/rooms/frontend/attachments/${uploadId}/chunk?offset=6`, {
      method: 'PUT',
      headers: COMM,
      body: new TextEncoder().encode('world'),
    })
    expect(second.status).toBe(200)
    expect(((await second.json()) as { uploaded_bytes: number }).uploaded_bytes).toBe(11)

    const complete = await app.request(`/api/rooms/frontend/attachments/${uploadId}/complete`, {
      method: 'POST',
      headers: COMM,
    })
    expect(complete.status).toBe(201)
    const attachment = (await complete.json()) as {
      attachment_id: string
      sha256: string
      size: number
    }
    expect(attachment.size).toBe(11)
    expect(attachment.sha256).toMatch(/^[a-f0-9]{64}$/)

    const download = await app.request(
      `/api/rooms/frontend/attachments/${attachment.attachment_id}?viewer_id=alice`,
      { headers: COMM },
    )
    expect(download.status).toBe(200)
    expect(download.headers.get('accept-ranges')).toBe('bytes')
    expect(download.headers.get('content-type')).toBe('text/plain')
    expect(await download.text()).toBe('hello world')

    const ranged = await app.request(
      `/api/rooms/frontend/attachments/${attachment.attachment_id}`,
      { headers: { ...COMM, range: 'bytes=0-4' } },
    )
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('content-range')).toBe('bytes 0-4/11')
    expect(ranged.headers.get('content-length')).toBe('5')
    expect(await ranged.text()).toBe('hello')
    const path = `/api/rooms/frontend/attachments/${attachment.attachment_id}`
    for (const range of ['bytes=-5', 'bytes=6-', 'bytes=6-99']) {
      const response = await app.request(path, { headers: { ...COMM, range } })
      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 6-10/11')
      expect(await response.text()).toBe('world')
      const head = await app.request(path, { method: 'HEAD', headers: { ...COMM, range } })
      expect(head.status).toBe(206)
      expect(head.headers.get('content-range')).toBe('bytes 6-10/11')
      expect(head.headers.get('content-length')).toBe('5')
      expect(head.body).toBeNull()
    }
    for (const range of ['bytes=-0', 'bytes=-', 'bytes=4-1', 'bytes=1-2,4-5']) {
      const response = await app.request(path, { headers: { ...COMM, range } })
      expect(response.status).toBe(416)
      expect(response.headers.get('content-range')).toBe('bytes */11')
    }
    expect((await app.request(`${path}?viewer_id=main`, { headers: COMM })).status).toBe(403)
    expect(
      (
        await app.request(`/api/rooms/frontend/attachments/${attachment.attachment_id}`, {
          headers: { ...COMM, range: 'bytes=20-30' },
        })
      ).status,
    ).toBe(416)
    expect(
      (
        await app.request(
          `/api/rooms/frontend/attachments/${attachment.attachment_id}?viewer_id=ghost`,
          { headers: COMM },
        )
      ).status,
    ).toBe(403)

    await app.request('/api/rooms/frontend', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ max_attachment_bytes: 5 }),
    })
    expect(
      (
        await app.request('/api/rooms/frontend/attachments/init', {
          method: 'POST',
          headers: COMM,
          body: JSON.stringify({
            filename: 'too-big.bin',
            expected_size: 6,
            caller_id: 'alice',
          }),
        })
      ).status,
    ).toBe(400)

    expect(
      (
        await app.request('/api/rooms/frontend/attachments/prune', {
          method: 'POST',
          headers: COMM,
          body: JSON.stringify({ caller_id: 'main', max_bytes: 0 }),
        })
      ).status,
    ).toBe(403)
    const pruned = await app.request('/api/rooms/frontend/attachments/prune', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({ caller_id: 'alice', max_bytes: 0 }),
    })
    expect(pruned.status).toBe(200)
    expect(((await pruned.json()) as { evicted: number }).evicted).toBe(1)
    expect(
      (
        await app.request(`/api/rooms/frontend/attachments/${attachment.attachment_id}`, {
          headers: COMM,
        })
      ).status,
    ).toBe(404)
  })

  it('checks attachment callers, remaining bytes, and membership before committing', async () => {
    const { app, rooms, roomAttachments } = await boot()
    await createRoom(app, roomBody())
    const base = '/api/rooms/frontend/attachments'
    const init = (overrides: Record<string, unknown>) =>
      app.request(`${base}/init`, {
        method: 'POST',
        headers: COMM,
        body: JSON.stringify({
          filename: 'sample',
          expected_size: 1,
          caller_id: 'main',
          ...overrides,
        }),
      })
    expect((await init({ caller_id: 'ghost' })).status).toBe(403)
    expect((await init({ attachment_id: 'reserved' })).status).toBe(403)
    for (const bad of [
      { expected_size: true },
      { expected_size: 1.5 },
      { media_type: 'text/plain\r\n' },
      { message_seq: false },
    ]) {
      expect((await init(bad)).status).toBe(422)
    }
    const upload = (await (await init({})).json()) as { upload_id: string }
    const url = `${base}/${upload.upload_id}`
    const put = (suffix: string, body: string, headers = {}) =>
      app.request(`${url}/chunk?offset=0${suffix}`, {
        method: 'PUT',
        body,
        headers: { ...COMM, ...headers },
      })
    expect((await put('&caller_id=alice', 'x')).status).toBe(403)
    expect((await put('', 'xy')).status).toBe(413)
    expect((await put('', 'x', { 'content-length': '999999999' })).status).toBe(413)
    expect((await put('', 'x')).status).toBe(200)
    const complete = (body?: string) =>
      app.request(`${url}/complete`, { method: 'POST', headers: COMM, body })
    expect((await complete(JSON.stringify({ caller_id: 'alice' }))).status).toBe(403)
    expect((await complete('[')).status).toBe(422)
    const finish = roomAttachments.completeUpload.bind(roomAttachments)
    roomAttachments.completeUpload = (id, beforeCommit) =>
      finish(id, () => {
        rooms.kickMember('frontend', 'alice', 'main')
        beforeCommit?.()
      })
    expect((await complete()).status).toBe(403)
    expect(roomAttachments.listRoomAttachments('frontend')).toEqual([])
    expect((await put('', 'x')).status).toBe(403)
  })

  it('honors attachment history floors and rechecks migration after a chunk body arrives', async () => {
    const { app, rooms, roomAttachments } = await boot()
    await createRoom(app, roomBody())
    const staged = () =>
      roomAttachments.initUpload({
        roomId: 'frontend',
        filename: 'sample',
        expectedSize: 1,
        uploaderId: 'alice',
      })
    const posted = staged()
    roomAttachments.appendChunk(posted.upload_id, 0, Buffer.from('x'))
    const record = await roomAttachments.completeUpload(posted.upload_id)
    await postMessage(app, 'frontend', {
      sender_id: 'alice',
      content: 'attachment',
      attachments: [{ attachment_id: record.attachment_id }],
    })
    rooms.inviteMember('frontend', 'alice', {
      member: { id: 'bob', kind: 'user', display_name: 'Bob' },
      history_mode: 'since_joined',
    })
    const path = `/api/rooms/frontend/attachments/${record.attachment_id}`
    expect(
      (await app.request(`${path}?viewer_id=bob`, { method: 'HEAD', headers: COMM })).status,
    ).toBe(403)
    expect(
      (await app.request(`${path}?viewer_id=main`, { method: 'HEAD', headers: COMM })).status,
    ).toBe(200)
    const late = staged()
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await rooms.markRoomMigrated('frontend', {
            new_host_node_id: 'other',
            new_host_endpoints: ['https://example.test'],
          })
          controller.enqueue(new Uint8Array([1]))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const result = await app.request(
      new Request(
        `http://localhost/api/rooms/frontend/attachments/${late.upload_id}/chunk?offset=0`,
        { method: 'PUT', headers: COMM, body, duplex: 'half' } as RequestInit,
      ),
    )
    expect(result.status).toBe(410)
    expect(await result.json()).toMatchObject({ code: 'room_migrated' })
    expect(roomAttachments.getUpload(late.upload_id)?.uploaded_bytes).toBe(0)
  })

  it('enforces room analytics visibility and keeps node analytics content-free', async () => {
    const { app } = await boot()
    await createRoom(app, roomBody())
    const secret = 'secret analytics text'
    await postMessage(app, 'frontend', { content: `${secret} one`, sender_id: 'alice' })
    await postMessage(app, 'frontend', { content: `${secret} two`, sender_id: 'alice' })
    await app.request('/api/rooms/frontend', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ analytics_visibility: 'owner_only' }),
    })
    expect(
      (await app.request('/api/rooms/frontend/analytics?caller_id=main', { headers: COMM })).status,
    ).toBe(403)
    const owner = await app.request('/api/rooms/frontend/analytics?caller_id=alice&days=7', {
      headers: COMM,
    })
    expect(owner.status).toBe(200)
    const report = (await owner.json()) as {
      totals: { message_count: number }
      daily: unknown[]
    }
    expect(report.totals.message_count).toBe(2)
    expect(report.daily).toHaveLength(7)

    expect((await app.request('/api/admin/analytics/summary')).status).toBe(401)
    expect(
      (
        await app.request('/api/admin/analytics/summary', {
          headers: { authorization: 'Bearer wrong' },
        })
      ).status,
    ).toBe(403)
    const summary = await app.request('/api/admin/analytics/summary?days=7', { headers: ADMIN })
    expect(summary.status).toBe(200)
    const summaryBody = (await summary.json()) as {
      token_usage: { total_tokens: number }
      room_activity: { message_count: number }
      storage: { total_bytes: number; file_count: number }
    }
    expect(summaryBody.token_usage.total_tokens).toBe(0)
    expect(summaryBody.room_activity.message_count).toBe(2)
    expect(summaryBody.storage).toMatchObject({ total_bytes: 0, file_count: 0 })
    expect(JSON.stringify(summaryBody)).not.toContain(secret)

    // Administrator visibility lets an admin read the room report.
    await app.request('/api/rooms/frontend', {
      method: 'PATCH',
      headers: COMM,
      body: JSON.stringify({ analytics_visibility: 'admins' }),
    })
    await app.request('/api/rooms/frontend/members/invite', {
      method: 'POST',
      headers: COMM,
      body: JSON.stringify({
        caller_id: 'alice',
        member: { id: 'bob', kind: 'user', display_name: 'Bob', role: 'admin' },
      }),
    })
    expect(
      (await app.request('/api/rooms/frontend/analytics?caller_id=bob', { headers: COMM })).status,
    ).toBe(200)
  })
})

describe('relay route policy', () => {
  it('allows communication routes and rejects administrator attention routes', () => {
    expect(relayRouteAllowed('GET', '/api/rooms')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms/frontend')).toBe(true)
    expect(relayRouteAllowed('PATCH', '/api/rooms/frontend')).toBe(true)
    expect(relayRouteAllowed('DELETE', '/api/rooms/frontend')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms/frontend/messages')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms/frontend/messages')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/mailbox/unread')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/attention/snapshot')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/admin/attention/main/lock')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/admin/attention/main/policy')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/admin/attention/main/rollback')).toBe(false)
  })
})
