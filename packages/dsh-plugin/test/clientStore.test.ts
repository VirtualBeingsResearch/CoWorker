import { afterEach, describe, expect, it, vi } from 'vitest'
import { CoworkerStore } from '../src/client/store.js'
import type { ClientContext, RpcResult } from '../src/client/types.js'

interface RpcCall {
  channel: string
  endpoint: string
  payload: Record<string, unknown>
}
type Handler = (payload: Record<string, unknown>) => unknown | Promise<unknown>
interface Harness {
  store: CoworkerStore
  calls: RpcCall[]
  handlers: Record<string, Handler>
}
const ok = (value: unknown): RpcResult => ({ ok: true, value })
function harness(handlers: Record<string, Handler> = {}): Harness {
  const calls: RpcCall[] = []
  const context = {
    effect: () => () => {},
    on: () => () => {},
    connection: {
      rpc: {
        call: async (channel: string, endpoint: string, payload: Record<string, unknown>) => {
          calls.push({ channel, endpoint, payload })
          const handler = handlers[endpoint]
          return ok(handler ? await handler(payload) : {})
        },
      },
    },
    locale: { register: () => () => {}, getLocale: () => ({ active: 'en' }) },
    slots: { inject: () => () => {}, register: () => () => {} },
  }
  return { store: new CoworkerStore(context as unknown as ClientContext), calls, handlers }
}
function room(room_id: string, host_node_id: string, name = room_id): Record<string, unknown> {
  return {
    room_id,
    host_node_id,
    name,
    kind: 'group',
    owner_member_id: 'member-human',
    announcement_version: 0,
    extensions: {},
    tags: [],
    members: [
      {
        member_id: 'member-human',
        actor: 'default',
        node_id: 'node-local',
        role: 'owner',
        tag_ids: [],
        history_visible_from_seq: 1,
        last_read_seq: 3,
      },
    ],
    latest_seq: 7,
    latest_event_seq: 0,
    room_state_version: 1,
    updated_at: 1,
    members_visible: true,
    allow_member_dm: true,
    read_receipts_enabled: true,
    post_policy: 'all',
    invite_policy: 'all_members',
    allow_comments: true,
    allow_multi_hop: false,
    slow_mode_seconds: 0,
    voice_speak_policy: 'all',
    max_attachment_bytes: 1048576,
    actor: 'default',
    role: 'owner',
    member_count: 1,
    history_visible_from_seq: 1,
    self_tag_ids: [],
    visible_rooms: [],
    messages: [],
    reachable: true,
    sync_after_seq: 0,
    sync_after_event_seq: 0,
  }
}
function imHandlers(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'workbench.baseline': () => ({
      config: { userProfile: { name: 'Alice', prompted: true } },
      coworkers: [
        {
          id: 'local',
          displayName: 'Desktop',
          mode: 'local',
          status: 'online',
          online: true,
          enabled: true,
        },
      ],
      capabilities: { presets: [], subagents: [] },
      models: { defaultModel: null, providers: [] },
    }),
    'im.getNode': () => ({ node_id: 'node-local', settings: { allow_auto_join_rooms: false } }),
    'im.listRooms': () => [room('shared', 'node-a'), room('shared', 'node-b')],
    'im.listInbox': () => [],
    'im.listPeers': () => [],
    'im.getRoom': ({ room_id, host_node_id }) => room(String(room_id), String(host_node_id)),
    'im.listDm': () => [],
    ...overrides,
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('CoworkerStore native Human IM integration', () => {
  it('loads the Workbench baseline separately and refreshes node, rooms, inbox and peers', async () => {
    const h = harness(imHandlers())
    expect(await h.store.loadBaseline()).toBe(true)
    const state = h.store.getSnapshot()
    expect(state.coworkers.map((c) => c.id)).toEqual(['local'])
    expect(state.imNode).toMatchObject({
      node_id: 'node-local',
      settings: { allow_auto_join_rooms: false },
    })
    expect(state.imRooms.map((r) => `${r.room_id}@${r.host_node_id}`)).toEqual([
      'shared@node-a',
      'shared@node-b',
    ])
    expect(h.calls[0]).toMatchObject({ channel: '/coworker', endpoint: 'workbench.baseline' })
    expect(h.calls.map((c) => c.endpoint)).toEqual(
      expect.arrayContaining(['im.getNode', 'im.listRooms', 'im.listInbox', 'im.listPeers']),
    )
    expect(h.calls.some((c) => c.endpoint === 'baseline')).toBe(false)
  })

  it('opens colliding room ids by host-qualified address and requests the exact host', async () => {
    const h = harness(imHandlers())
    await h.store.refreshHumanIm()
    await h.store.openRoom('shared', 'node-b')
    expect(h.store.getSnapshot().activeImRoom).toBe('room:shared@node-b')
    expect(
      h.store
        .getSnapshot()
        .imRooms.find((r) => r.room_id === 'shared' && r.host_node_id === 'node-b')?.messages,
    ).toEqual([])
    expect(h.calls.at(-1)).toMatchObject({
      endpoint: 'im.getRoom',
      payload: { room_id: 'shared', host_node_id: 'node-b' },
    })
  })

  it('replaces inbox rows on refresh and counts pending actionable or important entries once', async () => {
    const rows = [
      {
        id: 'invite:ticket-1',
        kind: 'invite',
        status: 'pending',
        room_id: 'one',
        host_node_id: 'node-a',
        ticket: {
          invite_id: 'ticket-1',
          room_id: 'one',
          room_name: 'One',
          host: { node_id: 'node-a' },
          expires_at: '2030-01-01T00:00:00.000Z',
        },
      },
      {
        id: 'failure:1',
        kind: 'async_failure',
        status: 'rejected',
        room_id: 'two',
        host_node_id: 'node-b',
      },
      {
        id: 'invite:old',
        kind: 'invite',
        status: 'expired',
        ticket: { invite_id: 'old', expires_at: '2020-01-01T00:00:00.000Z' },
      },
    ]
    const h = harness(imHandlers({ 'im.listInbox': () => rows }))
    await h.store.refreshInbox()
    await h.store.refreshInbox()
    const state = h.store.getSnapshot()
    expect(state.inbox).toHaveLength(3)
    expect(state.inboxUnread).toBe(2)
    expect(state.inbox.filter((i) => i.resolved)).toHaveLength(1)
  })

  it('accepts and dismisses composite inbox entries using protocol IDs', async () => {
    const invite = {
      id: 'invite:ticket-7',
      kind: 'invite',
      status: 'pending',
      ticket: { invite_id: 'ticket-7' },
    }
    const h = harness(imHandlers({ 'im.listInbox': () => [invite] }))
    await h.store.refreshInbox()
    await h.store.acceptInbox('invite:ticket-7', 'Planning')
    expect(h.calls.find((c) => c.endpoint === 'im.acceptInvite')?.payload).toEqual({
      invite_id: 'ticket-7',
      local_alias: 'Planning',
    })
    await h.store.refreshInbox()
    await h.store.markInboxRead('invite:ticket-7')
    expect(h.calls.find((c) => c.endpoint === 'im.declineInvite')?.payload).toEqual({
      invite_id: 'ticket-7',
    })
  })

  it('sends DMs through the peer plane and refreshes incoming peer.dm envelopes', async () => {
    const rows: Record<string, unknown>[] = []
    const h = harness(
      imHandlers({
        'im.sendDm': (payload) => {
          rows.push({ ...payload, id: 'out-1', created_at: '2026-01-01T00:00:00Z', outgoing: true })
          return { ok: true }
        },
        'im.listDm': () => rows,
      }),
    )
    await h.store.refreshImNode()
    await h.store.sendDm('node-peer', 'hello')
    expect(h.calls.find((c) => c.endpoint === 'im.sendDm')).toMatchObject({
      payload: { node_id: 'node-peer', content: 'hello', client_msg_id: expect.any(String) },
    })
    expect(h.store.getSnapshot().dms['node-peer']).toEqual([
      { id: 'out-1', text: 'hello', outgoing: true, time: '2026-01-01T00:00:00Z' },
    ])
    h.store.selectPeer('node-peer')
    rows.push({
      id: 'in-2',
      node_id: 'node-peer',
      from_node_id: 'node-peer',
      content: 'reply',
      created_at: '2026-01-01T00:00:01Z',
      outgoing: false,
    })
    const event = new EventTarget()
    vi.stubGlobal('window', event)
    let received: unknown
    event.addEventListener('coworker:im-event', (e) => {
      received = (e as CustomEvent).detail
    })
    h.store.applyEvent('im.event', {
      from_node_id: 'node-peer',
      type: 'peer.dm',
      event_id: 'ev-1',
      payload: { content: 'reply' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(received).toEqual({
      type: 'im.envelope',
      data: {
        from_node_id: 'node-peer',
        type: 'peer.dm',
        payload: { content: 'reply' },
        event_id: 'ev-1',
      },
    })
    expect(h.store.getSnapshot().dms['node-peer']).toHaveLength(2)
    expect(h.store.getSnapshot().dms['node-peer']?.[1]).toMatchObject({
      id: 'in-2',
      text: 'reply',
      outgoing: false,
    })
  })

  it('sends room-local preferences with protocol field names through imCall', async () => {
    const h = harness(imHandlers())
    await h.store.imCall('im.setLocalPrefs', {
      room_id: 'shared',
      host_node_id: 'node-a',
      local_alias: 'Planning',
      muted: true,
      pinned: true,
      notify_mode: 'off',
    })
    expect(h.calls.at(-1)).toEqual({
      channel: '/coworker',
      endpoint: 'im.setLocalPrefs',
      payload: {
        room_id: 'shared',
        host_node_id: 'node-a',
        local_alias: 'Planning',
        muted: true,
        pinned: true,
        notify_mode: 'off',
      },
    })
  })
})
