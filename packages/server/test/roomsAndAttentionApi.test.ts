import { afterEach, describe, expect, it } from 'vitest'
import {
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  CommunicationTokenRegistry,
  HeuristicAttentionScorer,
  MailboxStore,
  RoomManager,
  relayRouteAllowed,
  type MailboxStore as MailboxStoreType,
  type RoomManager as RoomManagerType,
} from '@coworker/core'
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
  const mailbox = new MailboxStore({
    dataDir: harness.config.dataDir,
    onCursorChange: (cursor, reason) => {
      if (!cursor.channel_key.startsWith('room:')) return
      harness.streamHub.broadcast({
        type: 'room.read_cursor',
        data: { owner_id: cursor.owner_id, cursor, reason },
      })
    },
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
  const rooms = new RoomManager({
    dataDir: harness.config.dataDir,
    mailbox,
    router,
    onRoomMessage: (event) => {
      harness.streamHub.broadcast({
        type: 'room.message',
        data: { room: event.room, message: event.message, mentions: event.mentions },
      })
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
    adminToken: 'adm-tok',
  })
  cleanups.push(async () => {
    router.shutdown()
    scheduler.close()
    mailbox.close()
    await harness.close()
  })
  return { harness, mailbox, router, scheduler, control, rooms, app, events }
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
      body: JSON.stringify(roomBody()),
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
