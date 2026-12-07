import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { RoomService } from '../src/node/rooms.js'
import { MemoryStorage } from '../src/storage/memory.js'
import {
  createImNodeIdentity,
  createPeerEventId,
  publicImIdentity,
  signEnvelope,
  verifyEnvelope,
  type ImNodeIdentity,
  type PeerEnvelope,
  type PeerEventType,
} from '../src/wire/index.js'

const ACTOR = 'default'
const SPACE = 'team'
const CHILD = 'planning'

async function fixture() {
  const nodes = new Map<string, { identity: ImNodeIdentity; rooms: RoomService }>()
  const outbound: Array<{ to: string; envelope: PeerEnvelope }> = []
  const storage = new Map<string, MemoryStorage>()
  let now = Date.now()
  function connect(identity: ImNodeIdentity) {
    const state = storage.get(identity.node_id) ?? new MemoryStorage({ now: () => now })
    storage.set(identity.node_id, state)
    const send = async (targets: string[], type: PeerEventType, payload: unknown) => {
      const envelope = (await signEnvelope(
        {
          protocol_version: 1,
          from_node_id: identity.node_id,
          event_id: createPeerEventId(),
          timestamp: new Date(now).toISOString(),
          type,
          payload: JSON.parse(JSON.stringify(payload)),
        },
        identity,
      )) as PeerEnvelope
      for (const to of targets) {
        outbound.push({ to, envelope })
        expect(await verifyEnvelope(envelope, publicImIdentity(identity), { nowMs: now })).toBe(
          true,
        )
        await nodes.get(to)!.rooms.receive(envelope)
      }
      return { event_id: envelope.event_id, status: 'sent' }
    }
    const rooms = new RoomService({
      identity,
      now: () => now,
      storage: state,
      sendEvent: send,
      sendTransient: send,
      resolvePeer: async (nodeId) => {
        const peer = nodes.get(nodeId)
        return peer && publicImIdentity(peer.identity)
      },
    })
    const node = { identity, rooms }
    nodes.set(identity.node_id, node)
    return node
  }
  const host = connect(
    await createImNodeIdentity({
      actors: [ACTOR],
      capabilities: { host: true, relay: false, participant: true },
    }),
  )
  const alice = connect(await createImNodeIdentity({ actors: [ACTOR] }))
  const bob = connect(await createImNodeIdentity({ actors: [ACTOR] }))
  const hostId = host.identity.node_id
  const id = (peer: typeof host) => peer.identity.node_id
  const memberId = (peer: typeof host) => `${ACTOR}@${id(peer)}`
  const action = (name: string, params: Record<string, unknown>, room = SPACE, peer = host) =>
    peer.rooms.action(
      { room_id: room, host_node_id: hostId, actor: ACTOR, action: name, params },
      750,
    )
  const post = (content: string, peer = host, room = CHILD) =>
    peer.rooms.post(
      {
        room_id: room,
        host_node_id: hostId,
        speaker_actor: ACTOR,
        speaker_name: 'Test',
        content,
        client_msg_id: randomUUID(),
      },
      750,
    )
  const peek = (peer: typeof host, room = CHILD) => peer.rooms.peek(room, hostId, ACTOR)
  const invite = (peer: typeof host, room = SPACE, history_mode: 'all' | 'since_joined' = 'all') =>
    host.rooms.issueInvite(
      {
        room_id: room,
        host_node_id: hostId,
        actor: ACTOR,
        target_node_id: id(peer),
        target_actor: ACTOR,
        history_mode,
      },
      750,
    )
  const accept = async (peer: typeof host, room = SPACE) => {
    const ticket = peer.rooms
      .peekInvites(ACTOR)
      .find((entry) => entry.ticket.room_id === room)!.ticket
    expect(await peer.rooms.respondInvite(ticket.invite_id, ACTOR, 'accept', 750)).toMatchObject({
      status: 'joined',
    })
  }
  return {
    host,
    alice,
    bob,
    hostId,
    id,
    memberId,
    action,
    post,
    peek,
    invite,
    accept,
    outbound,
    connect,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('same-host Space grants', () => {
  it('derives roster and wrapped-key recipient selection from tags and skips history between grants', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      expect(await f.invite(peer)).toMatchObject({ status: 'accepted' })
      await f.accept(peer)
    }
    expect(f.peek(f.alice, SPACE)?.members.map((member) => member.node_id)).toEqual([
      f.hostId,
      f.id(f.alice),
    ])
    for (const tag of ['engineer', 'reviewer']) {
      expect(await f.action('space.tag.create', { tag_id: tag, name: tag })).toMatchObject({
        status: 'accepted',
      })
    }
    expect(
      await f.action('space.room.create', {
        room_id: CHILD,
        kind: 'group',
        name: 'Planning',
        access_tags: ['engineer', 'reviewer'],
        tag_match_mode: 'all',
      }),
    ).toMatchObject({ status: 'accepted' })
    await f.host.rooms.create({
      kind: 'group',
      room_id: CHILD,
      name: 'Planning',
      actor: ACTOR,
      members_visible: false,
      parent_space: { room_id: SPACE, host_node_id: f.hostId },
    })
    expect(await f.invite(f.alice, CHILD)).toMatchObject({
      status: 'rejected',
      error_code: 'space_access_denied',
    })
    expect(await f.post('before grant')).toMatchObject({ status: 'accepted', seq: 1 })
    const setTags = (peer: typeof f.host, tag_ids: string[]) =>
      f.action('space.member.set_tags', { member_id: f.memberId(peer), tag_ids })
    expect(await setTags(f.alice, ['engineer'])).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.alice)).toBeUndefined()
    expect(f.peek(f.alice, SPACE)?.visible_rooms).toEqual([])
    expect(await setTags(f.alice, ['engineer', 'reviewer'])).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.alice)).toMatchObject({
      history_visible_from_seq: 2,
      messages: [],
      self_tag_ids: ['engineer', 'reviewer'],
    })
    expect(
      await f.action('space.room.set_tags', { room_id: CHILD, tag_match_mode: 'any' }),
    ).toMatchObject({ status: 'accepted' })
    expect(await setTags(f.bob, ['reviewer'])).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.alice)?.member_count).toBe(3)
    expect(f.peek(f.alice)?.members.map((member) => member.node_id)).toEqual([
      f.hostId,
      f.id(f.alice),
    ])
    expect(await f.post('granted', f.alice)).toMatchObject({ status: 'accepted', seq: 2 })
    const before = f.outbound.findLast(
      ({ to, envelope }) =>
        to === f.id(f.alice) &&
        envelope.type === 'peer.room.event' &&
        (envelope.payload as { room_id?: string; view?: unknown }).room_id === CHILD &&
        (envelope.payload as { view?: unknown }).view,
    )!.envelope
    expect(await setTags(f.alice, [])).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.alice)).toBeUndefined()
    expect(await f.host.rooms.authorizeActor(CHILD, f.id(f.alice), ACTOR)).toBe(false)
    expect(await f.post('denied', f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'not_room_member',
    })
    expect(await f.action('room.info', {}, CHILD, f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'not_room_member',
    })
    const start = f.outbound.length
    expect(await f.post('while revoked')).toMatchObject({ status: 'accepted', seq: 3 })
    expect(
      f.outbound
        .slice(start)
        .filter(({ envelope }) => envelope.type === 'peer.room.message')
        .map(({ to }) => to),
    ).toEqual([f.id(f.bob)])
    const rebuilt = f.connect(f.alice.identity)
    await rebuilt.rooms.hydrate()
    await rebuilt.rooms.receive(before)
    expect(f.peek(rebuilt)).toBeUndefined()
    expect(await setTags(f.alice, ['reviewer'])).toMatchObject({ status: 'accepted' })
    expect(f.peek(rebuilt)).toMatchObject({ history_visible_from_seq: 4, messages: [] })
    expect(await f.post('after regrant')).toMatchObject({ status: 'accepted', seq: 4 })
    expect(await rebuilt.rooms.sync(CHILD, f.hostId, ACTOR, 750)).toMatchObject({
      status: 'accepted',
      messages: [{ seq: 4 }],
    })
    expect(await f.action('space.members.kick', { member_id: f.memberId(f.alice) })).toMatchObject({
      status: 'accepted',
    })
    expect(f.peek(rebuilt)).toBeUndefined()
    expect(f.peek(rebuilt, SPACE)).toBeUndefined()
  })

  it('attaches an owned room without lowering existing history floors and keeps unmanaged invites independent', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.invite(f.alice)
    await f.accept(f.alice)
    for (const room_id of [CHILD, 'unmanaged']) {
      await f.host.rooms.create({ kind: 'group', room_id, name: room_id, actor: ACTOR })
      await f.post('history before invite', f.host, room_id)
      await f.invite(f.alice, room_id, 'since_joined')
      await f.accept(f.alice, room_id)
      expect(f.peek(f.alice, room_id)?.history_visible_from_seq).toBe(2)
    }
    expect(
      await f.action('space.room.attach', { room_id: CHILD, kind: 'group', name: 'Planning' }),
    ).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.alice)).toMatchObject({
      history_visible_from_seq: 2,
      parent_space: { room_id: SPACE, host_node_id: f.hostId },
    })
    expect(await f.action('space.members.kick', { member_id: f.memberId(f.alice) })).toMatchObject({
      status: 'accepted',
    })
    expect(f.peek(f.alice)).toBeUndefined()
    expect(f.peek(f.alice, 'unmanaged')?.history_visible_from_seq).toBe(2)
    expect(await f.post('independent', f.alice, 'unmanaged')).toMatchObject({ status: 'accepted' })
  })

  it('sends the authoritative Host retirement deadline only to the remote room owner', async () => {
    const f = await fixture()
    expect(
      await f.alice.rooms.createOnRemote(
        {
          room_id: CHILD,
          host_node_id: f.hostId,
          kind: 'group',
          name: 'Remote owner',
          actor: ACTOR,
        },
        750,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.alice.rooms.issueInvite(
        {
          room_id: CHILD,
          host_node_id: f.hostId,
          actor: ACTOR,
          target_node_id: f.id(f.bob),
          target_actor: ACTOR,
        },
        750,
      ),
    ).toMatchObject({ status: 'accepted' })
    await f.accept(f.bob, CHILD)
    const deadline = await f.host.rooms.retire(CHILD)
    expect(f.peek(f.alice)?.eviction_at).toBe(deadline)
    expect(f.peek(f.bob)?.eviction_at).toBeUndefined()
    f.advance(7 * 24 * 60 * 60 * 1000)
    expect(await f.post('past deadline', f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'room_archived',
    })
  })
})
