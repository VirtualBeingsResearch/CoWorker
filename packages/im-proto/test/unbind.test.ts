import { describe, expect, it } from 'vitest'
import { RoomService } from '../src/node/rooms.js'
import { RoomError } from '../src/node/roomState.js'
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
const TEST_WAIT_MS = 15_000

type SendRule = 'unknown_peer' | 'im_peer_unknown' | 'partition' | 'hang'

type AttemptedDelivery = { from: string; targets: string[]; type: PeerEventType }

async function fixture() {
  const nodes = new Map<string, { identity: ImNodeIdentity; rooms: RoomService }>()
  const outbound: Array<{ to: string; envelope: PeerEnvelope }> = []
  const transientOut: Array<{ to: string; envelope: PeerEnvelope }> = []
  const storage = new Map<string, MemoryStorage>()
  let inFlightDeliveries = 0
  const completedDeliveries: AttemptedDelivery[] = []
  let now = Date.now()
  // Per-pair send behaviour: `unknown_peer`/`im_peer_unknown` simulate a
  // transport-proven unknown peer, `partition` drops silently, `hang` black
  // holes the frame so only a caller-side budget can recover.
  const sendRules = new Map<string, SendRule>()
  const check = (from: string, to: string): SendRule | undefined => {
    const rule = sendRules.get(`${from}->${to}`)
    if (rule === 'unknown_peer') throw new RoomError('unknown_peer')
    if (rule === 'im_peer_unknown')
      throw Object.assign(new Error('unknown or disabled peer'), {
        code: 'IM_PEER_UNKNOWN',
      })
    return rule
  }
  const deliver = async (
    wire: Array<{ to: string; envelope: PeerEnvelope }>,
    identity: ImNodeIdentity,
    targets: string[],
    type: PeerEventType,
    payload: unknown,
  ) => {
    inFlightDeliveries++
    try {
      const rule = [...targets].map((to) => check(identity.node_id, to)).find(Boolean)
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
        if (rule === 'hang') await new Promise<void>(() => undefined)
        if (rule === 'partition') continue
        wire.push({ to, envelope })
        expect(await verifyEnvelope(envelope, publicImIdentity(identity), { nowMs: now })).toBe(
          true,
        )
        await nodes.get(to)!.rooms.receive(envelope)
      }
      return { event_id: envelope.event_id, status: 'sent' }
    } finally {
      inFlightDeliveries--
      completedDeliveries.push({ from: identity.node_id, targets: [...targets], type })
    }
  }
  function connect(identity: ImNodeIdentity) {
    const state = storage.get(identity.node_id) ?? new MemoryStorage({ now: () => now })
    storage.set(identity.node_id, state)
    // Durable and transient sends take separate wires so tests can pin which
    // channel a notice used: a transient frame must never touch the outbox.
    const sendEvent = async (targets: string[], type: PeerEventType, payload: unknown) =>
      deliver(outbound, identity, targets, type, payload)
    const sendTransient = async (targets: string[], type: PeerEventType, payload: unknown) =>
      deliver(transientOut, identity, targets, type, payload)
    const rooms = new RoomService({
      identity,
      now: () => now,
      storage: state,
      sendEvent,
      sendTransient,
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
  const hostB = connect(
    await createImNodeIdentity({
      actors: [ACTOR],
      capabilities: { host: true, relay: false, participant: true },
    }),
  )
  const bob = connect(
    await createImNodeIdentity({
      actors: [ACTOR, `sprite:x`],
      capabilities: { host: true, relay: false, participant: true },
    }),
  )
  const carol = connect(await createImNodeIdentity({ actors: [ACTOR] }))
  const hostId = host.identity.node_id
  const hostBId = hostB.identity.node_id
  const id = (peer: typeof host) => peer.identity.node_id
  const memberId = (peer: typeof host) => `${ACTOR}@${id(peer)}`
  const action = (name: string, params: Record<string, unknown>, room: string, peer = host) =>
    peer.rooms.action(
      { room_id: room, host_node_id: hostId, actor: ACTOR, action: name, params },
      TEST_WAIT_MS,
    )
  const actionOn = (
    name: string,
    params: Record<string, unknown>,
    room: string,
    hostNodeId: string,
    peer = host,
  ) =>
    peer.rooms.action(
      { room_id: room, host_node_id: hostNodeId, actor: ACTOR, action: name, params },
      TEST_WAIT_MS,
    )
  const post = (content: string, peer = host, room = 'team', hostNodeId = hostId) =>
    peer.rooms.post(
      {
        room_id: room,
        host_node_id: hostNodeId,
        speaker_actor: ACTOR,
        speaker_name: 'Test',
        content,
        client_msg_id: `${content}-${room}`,
      },
      TEST_WAIT_MS,
    )
  const peek = (peer: typeof host, room = 'team', hostNodeId = hostId, actor = ACTOR) =>
    peer.rooms.peek(room, hostNodeId, actor)
  const invite = (
    peer: typeof host,
    room: string,
    hostNodeId = hostId,
    inviter = host,
    targetActor = ACTOR,
    inviterActor = ACTOR,
  ) =>
    inviter.rooms.issueInvite(
      {
        room_id: room,
        host_node_id: hostNodeId,
        actor: inviterActor,
        target_node_id: id(peer),
        target_actor: targetActor,
      },
      TEST_WAIT_MS,
    )
  const accept = async (peer: typeof host, room: string, _hostNodeId = hostId, actor = ACTOR) => {
    const ticket = peer.rooms
      .peekInvites(actor)
      .find((entry) => entry.ticket.room_id === room)!.ticket
    expect(
      await peer.rooms.respondInvite(ticket.invite_id, actor, 'accept', TEST_WAIT_MS),
    ).toMatchObject({
      status: 'joined',
    })
  }
  return {
    host,
    hostB,
    hostBId,
    bob,
    carol,
    hostId,
    id,
    memberId,
    action,
    actionOn,
    post,
    peek,
    invite,
    accept,
    outbound,
    transientOut,
    sendRules,
    connect,
    // Waits deterministically until matching deliveries finish and their
    // `dispatch()` finally blocks have released `busy`.
    waitForDeliveries: async (
      predicate: (entry: AttemptedDelivery) => boolean,
      expectedCount: number,
    ) => {
      await expect
        .poll(
          () =>
            inFlightDeliveries === 0 &&
            completedDeliveries.filter(predicate).length >= expectedCount,
          { interval: 5, timeout: TEST_WAIT_MS },
        )
        .toBe(true)
      // Yield one macrotask so `RoomService.dispatch`'s `finally { this.busy.delete(op.id) }`
      // microtask finishes before callers trigger `retryPendingJoins()`.
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    advance: (ms: number) => {
      now += ms
    },
  }
}

async function joinedRoom(f: Awaited<ReturnType<typeof fixture>>, room = 'team') {
  await f.host.rooms.create({ kind: 'group', room_id: room, name: 'Team', actor: ACTOR })
  await f.invite(f.bob, room)
  await f.accept(f.bob, room)
  await f.invite(f.carol, room)
  await f.accept(f.carol, room)
}

describe('member fan-out isolation', () => {
  it('delivers snapshots and broadcasts to healthy members when one peer is unknown', async () => {
    const f = await fixture()
    await joinedRoom(f)
    f.sendRules.set(`${f.hostId}->${f.id(f.bob)}`, 'unknown_peer')
    // Both the broadcast and the state snapshots skip the broken member
    // without starving carol or forging a failure for the accepted post.
    expect(await f.post('Hello all', f.host)).toMatchObject({ status: 'accepted', seq: 1 })
    expect(f.peek(f.carol)?.messages.map((m) => m.content)).toEqual(['Hello all'])
    expect(f.peek(f.carol)?.member_count).toBe(3)
    f.sendRules.set(`${f.hostId}->${f.id(f.bob)}`, 'im_peer_unknown')
    expect(await f.post('Still flows', f.host)).toMatchObject({ status: 'accepted', seq: 2 })
    expect(f.peek(f.carol)?.messages.map((m) => m.content)).toEqual(['Hello all', 'Still flows'])
  })
})

describe('deterministic send errors', () => {
  it('rejects a post to an unknown peer immediately instead of parking it', async () => {
    const f = await fixture()
    await joinedRoom(f)
    f.sendRules.set(`${f.id(f.bob)}->${f.hostId}`, 'unknown_peer')
    await expect(f.post('Never delivered', f.bob)).resolves.toMatchObject({
      status: 'rejected',
      error_code: 'unknown_peer',
    })
    f.sendRules.set(`${f.id(f.bob)}->${f.hostId}`, 'im_peer_unknown')
    await expect(f.post('Runtime unknown peer', f.bob)).resolves.toMatchObject({
      status: 'rejected',
      error_code: 'unknown_peer',
    })
    // The parked operations are gone, so no retry loop revives them.
    await f.advance(30_000)
    await f.bob.rooms.retryPendingJoins()
    expect(f.outbound.some(({ envelope }) => envelope.type === 'peer.room.post')).toBe(false)
  })

  it('rejects deterministic failures during retry without breaking the loop', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'group', room_id: 'room-a', name: 'A', actor: ACTOR })
    await f.hostB.rooms.create({ kind: 'group', room_id: 'room-b', name: 'B', actor: ACTOR })
    await f.invite(f.bob, 'room-a')
    await f.accept(f.bob, 'room-a')
    await f.hostB.rooms.issueInvite(
      {
        room_id: 'room-b',
        host_node_id: f.hostBId,
        actor: ACTOR,
        target_node_id: f.id(f.bob),
        target_actor: ACTOR,
      },
      TEST_WAIT_MS,
    )
    await f.accept(f.bob, 'room-b', f.hostBId)
    f.sendRules.set(`${f.id(f.bob)}->${f.hostId}`, 'partition')
    f.sendRules.set(`${f.id(f.bob)}->${f.hostBId}`, 'partition')
    const first = f.post('to A', f.bob, 'room-a')
    const second = f.post('to B', f.bob, 'room-b', f.hostBId)
    // Wait until both partitioned initial dispatches finish signing/dropping
    // and release `busy` so the retry owns both ops.
    await f.waitForDeliveries(
      (entry) => entry.from === f.id(f.bob) && entry.type === 'peer.room.post',
      2,
    )
    await f.advance(2000)
    f.sendRules.set(`${f.id(f.bob)}->${f.hostId}`, 'unknown_peer')
    f.sendRules.delete(`${f.id(f.bob)}->${f.hostBId}`)
    await f.bob.rooms.retryPendingJoins()
    await expect(first).resolves.toMatchObject({ status: 'rejected', error_code: 'unknown_peer' })
    await expect(second).resolves.toMatchObject({ status: 'accepted' })
    expect(f.peek(f.bob, 'room-b', f.hostBId)?.messages.map((m) => m.content)).toEqual(['to B'])
  })
})

describe('terminal ack convergence', () => {
  it('converges a leave the host refuses because the membership is already gone', async () => {
    const f = await fixture()
    await joinedRoom(f)
    // The kick notification is withheld so bob keeps a stale view.
    f.sendRules.set(`${f.hostId}->${f.id(f.bob)}`, 'partition')
    expect(await f.action('members.kick', { member_id: f.memberId(f.bob) }, 'team')).toMatchObject({
      status: 'accepted',
    })
    f.sendRules.delete(`${f.hostId}->${f.id(f.bob)}`)
    await expect(f.action('room.leave', {}, 'team', f.bob)).resolves.toMatchObject({
      status: 'accepted',
      local_only: true,
      result: { room_id: 'team', converged_from: 'not_room_member' },
    })
    expect(f.peek(f.bob, 'team')).toBeUndefined()
    // A stale snapshot cannot resurrect the converged view.
    const stale = f.outbound.findLast(
      ({ envelope }) =>
        envelope.from_node_id === f.hostId &&
        envelope.type === 'peer.room.event' &&
        (envelope.payload as { room_id?: string; view?: unknown }).room_id === 'team' &&
        (envelope.payload as { view?: unknown }).view,
    )!.envelope
    await f.bob.rooms.receive(stale)
    expect(f.peek(f.bob, 'team')).toBeUndefined()
  })

  it('never converges a management action whose target parameter is not a member', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'group', room_id: 'crew', name: 'Crew', actor: ACTOR })
    await f.invite(f.bob, 'crew')
    await f.accept(f.bob, 'crew')
    await f.action('members.set_role', { member_id: f.memberId(f.bob), role: 'admin' }, 'crew')
    await expect(
      f.actionOn('members.kick', { member_id: 'ghost@nowhere' }, 'crew', f.hostId, f.bob),
    ).resolves.toMatchObject({ status: 'rejected', error_code: 'not_room_member' })
    // The admin's own view of the room must survive a target-parameter answer.
    expect(f.peek(f.bob, 'crew')).toBeDefined()
  })

  it('matches failed sync request acks and drops the dead view', async () => {
    const f = await fixture()
    await joinedRoom(f)
    f.sendRules.set(`${f.hostId}->${f.id(f.bob)}`, 'partition')
    expect(await f.action('room.delete', {}, 'team')).toMatchObject({ status: 'accepted' })
    f.sendRules.delete(`${f.hostId}->${f.id(f.bob)}`)
    await expect(f.bob.rooms.sync('team', f.hostId, ACTOR, TEST_WAIT_MS)).resolves.toMatchObject({
      status: 'rejected',
      error_code: 'room_not_found',
    })
    expect(f.peek(f.bob, 'team')).toBeUndefined()
  })

  it('drops the view when a post is rejected as terminal but keeps the rejection', async () => {
    const f = await fixture()
    await joinedRoom(f)
    f.sendRules.set(`${f.hostId}->${f.id(f.bob)}`, 'partition')
    expect(await f.action('members.kick', { member_id: f.memberId(f.bob) }, 'team')).toMatchObject({
      status: 'accepted',
    })
    f.sendRules.delete(`${f.hostId}->${f.id(f.bob)}`)
    await expect(f.post('denied', f.bob)).resolves.toMatchObject({
      status: 'rejected',
      error_code: 'not_room_member',
    })
    expect(f.peek(f.bob, 'team')).toBeUndefined()
  })
})

describe('forgetRemoteRoom', () => {
  it('refuses locally hosted rooms and unknown local actors', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'group', room_id: 'team', name: 'Team', actor: ACTOR })
    await expect(f.host.rooms.forgetRemoteRoom('team', f.hostId, ACTOR)).rejects.toThrow(
      'wrong_host',
    )
    await expect(f.host.rooms.forgetRemoteRoom('team', f.id(f.bob), 'nobody')).rejects.toThrow(
      'unknown_local_actor',
    )
  })

  it('drops the view, abandons pending work, and keeps stale snapshots out', async () => {
    const f = await fixture()
    await joinedRoom(f)
    f.sendRules.set(`${f.id(f.bob)}->${f.hostId}`, 'partition')
    const held = f.post('held', f.bob)
    const removed = await f.bob.rooms.forgetRemoteRoom('team', f.hostId, ACTOR)
    expect(removed).toEqual({ removed: true, removed_children: [] })
    expect(f.peek(f.bob, 'team')).toBeUndefined()
    await expect(held).resolves.toMatchObject({ status: 'rejected', error_code: 'room_not_found' })
    const stale = f.outbound.findLast(
      ({ envelope }) =>
        envelope.from_node_id === f.hostId &&
        envelope.type === 'peer.room.event' &&
        (envelope.payload as { room_id?: string; view?: unknown }).room_id === 'team' &&
        (envelope.payload as { view?: unknown }).view,
    )!.envelope
    await f.bob.rooms.receive(stale)
    expect(f.peek(f.bob, 'team')).toBeUndefined()
  })

  it('cascades to same-host Space children', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: 'org', name: 'Org', actor: ACTOR })
    await f.action('space.room.create', { room_id: 'child', kind: 'group', name: 'Child' }, 'org')
    await f.host.rooms.create({
      kind: 'group',
      room_id: 'child',
      name: 'Child',
      actor: ACTOR,
      parent_space: { room_id: 'org', host_node_id: f.hostId },
    })
    await f.invite(f.bob, 'org')
    await f.accept(f.bob, 'org')
    // The Space projects the child's membership in a background fan-out.
    await expect.poll(() => f.peek(f.bob, 'child')).toBeDefined()
    const removed = await f.bob.rooms.forgetRemoteRoom('org', f.hostId, ACTOR)
    expect(removed).toEqual({ removed: true, removed_children: ['child'] })
    expect(f.peek(f.bob, 'org')).toBeUndefined()
    expect(f.peek(f.bob, 'child')).toBeUndefined()
  })
})

describe('force_local leave', () => {
  it('refuses locally hosted rooms and non-leave actions', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'group', room_id: 'team', name: 'Team', actor: ACTOR })
    await expect(
      f.host.rooms.action(
        {
          room_id: 'team',
          host_node_id: f.hostId,
          actor: ACTOR,
          action: 'room.leave',
          params: { force_local: true },
        },
        TEST_WAIT_MS,
      ),
    ).rejects.toThrow('wrong_host')
    await expect(
      f.bob.rooms.action(
        {
          room_id: 'team',
          host_node_id: f.hostId,
          actor: ACTOR,
          action: 'room.update_meta',
          params: { force_local: true },
        },
        TEST_WAIT_MS,
      ),
    ).rejects.toThrow('invalid_params')
  })

  it('rejects when no local view exists', async () => {
    const f = await fixture()
    await expect(
      f.bob.rooms.action(
        {
          room_id: 'ghost',
          host_node_id: f.hostId,
          actor: ACTOR,
          action: 'room.leave',
          params: { force_local: true },
        },
        TEST_WAIT_MS,
      ),
    ).resolves.toMatchObject({ status: 'rejected', error_code: 'not_room_member' })
  })

  it('leaves locally at once and tells the host without leaking the flag', async () => {
    const f = await fixture()
    await joinedRoom(f)
    const start = f.outbound.length
    const transientStart = f.transientOut.length
    const result = await f.bob.rooms.action(
      {
        room_id: 'team',
        host_node_id: f.hostId,
        actor: ACTOR,
        action: 'room.leave',
        params: { force_local: true },
      },
      TEST_WAIT_MS,
    )
    expect(result).toMatchObject({ status: 'accepted', local_only: true })
    expect(f.peek(f.bob, 'team')).toBeUndefined()
    const hosted = await f.host.rooms.listHosted()
    // host + carol remain after bob's unilateral leave.
    expect(hosted.find((room) => room.room_id === 'team')?.member_count).toBe(2)
    // The transient leave frame reaches the host without the internal flag.
    const leave = f.transientOut
      .slice(transientStart)
      .find(
        ({ to, envelope }) =>
          to === f.hostId &&
          envelope.from_node_id === f.id(f.bob) &&
          envelope.type === 'peer.room.action',
      )!
    expect((leave.envelope.payload as { params: Record<string, unknown> }).params).toEqual({})
    expect(JSON.stringify(leave.envelope.payload)).not.toContain('force_local')
    // The leave op answers with a regular durable ack that nobody waits for.
    const ack = f.outbound
      .slice(start)
      .find(({ to, envelope }) => to === f.id(f.bob) && envelope.type === 'peer.room.action_ack')
    expect(ack).toBeDefined()
  })
})

describe('cleanupPeerBeforeUnbind', () => {
  it('settles hosted memberships, owned rooms, remote views, and reports the impact', async () => {
    const f = await fixture()
    // Scenario ①: bob is an ordinary member of a room A hosts.
    await f.host.rooms.create({ kind: 'group', room_id: 'a-room', name: 'A room', actor: ACTOR })
    await f.invite(f.bob, 'a-room')
    await f.accept(f.bob, 'a-room')
    // Scenario ②: bob owns a room A only hosts.
    await f.bob.rooms.createOnRemote(
      {
        kind: 'group',
        name: 'Bob owned',
        room_id: 'b-owned',
        actor: ACTOR,
        host_node_id: f.hostId,
      },
      TEST_WAIT_MS,
    )
    // Scenario ③/④: bob hosts a room where A and carol are members.
    await f.bob.rooms.create({ kind: 'group', room_id: 'b-room', name: 'B room', actor: ACTOR })
    await f.invite(f.host, 'b-room', f.id(f.bob), f.bob)
    await f.accept(f.host, 'b-room', f.id(f.bob))
    await f.invite(f.carol, 'b-room', f.id(f.bob), f.bob)
    await f.accept(f.carol, 'b-room', f.id(f.bob))

    expect(f.host.rooms.describePeerRoomImpact(f.id(f.bob))).toEqual({
      hostedMemberRooms: 1,
      hostedOwnerRooms: 1,
      remoteHostedRooms: 1,
      remoteOwnedRooms: 0,
    })

    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), {
      notifyTimeoutMs: 5000,
    })
    expect(summary).toEqual({
      removedFromHostedRooms: 1,
      deletedHostedOwnerRooms: 1,
      leftRemoteRooms: 1,
    })
    // ① the membership ended on the hosted room
    const hosted = await f.host.rooms.listHosted()
    expect(hosted.find((room) => room.room_id === 'a-room')?.member_count).toBe(1)
    // ② the room bob owned on A is terminated
    expect(hosted.find((room) => room.room_id === 'b-owned')).toBeUndefined()
    // ③/④ A's view of bob's room is gone and the transient leave landed.
    expect(f.peek(f.host, 'b-room', f.id(f.bob))).toBeUndefined()
    const bobHosted = await f.bob.rooms.listHosted()
    expect(bobHosted.find((room) => room.room_id === 'b-room')?.member_count).toBe(2)
    // bob heard about every removal while still resolvable — and exclusively
    // through transient frames, never a durable outbox entry.
    const transientRemovals = f.transientOut.filter(
      ({ to, envelope }) =>
        to === f.id(f.bob) &&
        envelope.type === 'peer.room.event' &&
        (envelope.payload as { removed?: boolean }).removed,
    )
    expect(transientRemovals.length).toBeGreaterThanOrEqual(2)
    expect(
      f.outbound.filter(
        ({ to, envelope }) =>
          to === f.id(f.bob) &&
          envelope.type === 'peer.room.event' &&
          (envelope.payload as { removed?: boolean }).removed,
      ),
    ).toEqual([])
  })

  it('notifies the peer about every same-host Space child it held a view of', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: 'org', name: 'Org', actor: ACTOR })
    await f.action('space.room.create', { room_id: 'child-a', kind: 'group', name: 'A' }, 'org')
    await f.action('space.room.create', { room_id: 'child-b', kind: 'group', name: 'B' }, 'org')
    await f.host.rooms.create({
      kind: 'group',
      room_id: 'child-a',
      name: 'A',
      actor: ACTOR,
      parent_space: { room_id: 'org', host_node_id: f.hostId },
    })
    await f.host.rooms.create({
      kind: 'group',
      room_id: 'child-b',
      name: 'B',
      actor: ACTOR,
      parent_space: { room_id: 'org', host_node_id: f.hostId },
    })
    await f.invite(f.bob, 'org')
    await f.accept(f.bob, 'org')
    await expect.poll(() => f.peek(f.bob, 'child-a')).toBeDefined()
    await expect.poll(() => f.peek(f.bob, 'child-b')).toBeDefined()
    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), {
      notifyTimeoutMs: 5000,
    })
    expect(summary).toEqual({
      removedFromHostedRooms: 1,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 0,
    })
    // The Space and both children each reach the peer as a transient removal;
    // the peer's own view processing drops each room_id individually.
    const removedRooms = f.transientOut
      .filter(
        ({ to, envelope }) =>
          to === f.id(f.bob) &&
          envelope.type === 'peer.room.event' &&
          (envelope.payload as { removed?: boolean }).removed,
      )
      .map(({ envelope }) => (envelope.payload as { room_id: string }).room_id)
      .sort()
    expect(removedRooms).toEqual(['child-a', 'child-b', 'org'])
    // The durable wire carries none of them for the unbound peer.
    expect(
      f.outbound.filter(
        ({ to, envelope }) =>
          to === f.id(f.bob) &&
          envelope.type === 'peer.room.event' &&
          (envelope.payload as { removed?: boolean }).removed,
      ),
    ).toEqual([])
  })

  it('drops live Space links aimed at the peer without ever dialing it', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: 'org', name: 'Org', actor: ACTOR })
    // bob hosts a child bound to A's Space; A attaches it as a managed link.
    await f.bob.rooms.create({
      kind: 'group',
      name: 'Bob child',
      room_id: 'bob-child',
      actor: ACTOR,
    })
    const bound = await f.bob.rooms.action(
      {
        room_id: 'bob-child',
        host_node_id: f.id(f.bob),
        actor: ACTOR,
        action: 'room.space.bind',
        params: { space_room_id: 'org', space_host_node_id: f.hostId },
      },
      TEST_WAIT_MS,
    )
    const bindingId = (bound.result as Record<string, unknown>)['binding_id'] as string
    await expect(
      f.action(
        'space.room.attach',
        {
          room_id: 'bob-child',
          host_node_id: f.id(f.bob),
          name: 'Bob child',
          kind: 'group',
        },
        'org',
      ),
    ).resolves.toMatchObject({ status: 'accepted' })
    await expect(
      f.action(
        'space.room.manage',
        {
          room_id: 'bob-child',
          host_node_id: f.id(f.bob),
          binding_id: bindingId,
        },
        'org',
      ),
    ).resolves.toMatchObject({ status: 'accepted' })
    const durableStart = f.outbound.length
    const transientStart = f.transientOut.length
    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), {
      notifyPeer: false,
      notifyTimeoutMs: 120,
    })
    expect(summary).toEqual({
      removedFromHostedRooms: 0,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 1,
    })
    // Not a single frame may go to the unresolvable peer — not even the Space
    // policy renewal the surviving link would have triggered outside the budget.
    expect(f.outbound.slice(durableStart).some(({ to }) => to === f.id(f.bob))).toBe(false)
    expect(f.transientOut.slice(transientStart).some(({ to }) => to === f.id(f.bob))).toBe(false)
    // The link itself is gone from the surviving Space.
    await expect(
      f.action(
        'space.room.management',
        {
          room_id: 'bob-child',
          host_node_id: f.id(f.bob),
        },
        'org',
      ),
    ).resolves.toMatchObject({ result: { managed: false } })
  })

  it('runs without sending any frame to the peer when notifications are off', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'group', room_id: 'a-room', name: 'A room', actor: ACTOR })
    await f.invite(f.bob, 'a-room')
    await f.accept(f.bob, 'a-room')
    await f.bob.rooms.createOnRemote(
      {
        kind: 'group',
        name: 'Bob owned',
        room_id: 'b-owned',
        actor: ACTOR,
        host_node_id: f.hostId,
      },
      TEST_WAIT_MS,
    )
    const start = f.outbound.length
    const transientStart = f.transientOut.length
    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), {
      notifyPeer: false,
    })
    expect(summary).toEqual({
      removedFromHostedRooms: 1,
      deletedHostedOwnerRooms: 1,
      leftRemoteRooms: 0,
    })
    expect(f.outbound.slice(start).some(({ to }) => to === f.id(f.bob))).toBe(false)
    expect(f.transientOut.slice(transientStart).some(({ to }) => to === f.id(f.bob))).toBe(false)
    expect(
      (await f.host.rooms.listHosted()).find((room) => room.room_id === 'b-owned'),
    ).toBeUndefined()
  })

  it('counts a room as remotely owned when any local Actor owns it', async () => {
    const f = await fixture()
    // Insert bob's plain-member Actor view BEFORE the owner Actor view so the
    // Map iterates the member entry first; the owner role must still win.
    await f.host.rooms.create({
      kind: 'group',
      room_id: 'b-owned',
      name: 'Bob owned',
      actor: ACTOR,
    })
    await f.invite(f.bob, 'b-owned', f.hostId, f.host, ACTOR, ACTOR)
    await f.accept(f.bob, 'b-owned', f.hostId, ACTOR)
    await f.invite(f.bob, 'b-owned', f.hostId, f.host, 'sprite:x', ACTOR)
    await f.accept(f.bob, 'b-owned', f.hostId, 'sprite:x')
    await expect(
      f.action('room.transfer_owner', { member_id: `sprite:x@${f.id(f.bob)}` }, 'b-owned'),
    ).resolves.toMatchObject({ status: 'accepted' })
    await expect.poll(() => f.peek(f.bob, 'b-owned', f.hostId, 'sprite:x')?.role).toBe('owner')
    expect(f.peek(f.bob, 'b-owned', f.hostId, ACTOR)?.role).toBe('member')
    expect(f.bob.rooms.describePeerRoomImpact(f.id(f.host))).toEqual({
      hostedMemberRooms: 0,
      hostedOwnerRooms: 0,
      remoteHostedRooms: 1,
      remoteOwnedRooms: 1,
    })
  })

  it('finishes within the notification budget when the peer black holes frames', async () => {
    const f = await fixture()
    await f.bob.rooms.create({ kind: 'group', room_id: 'b-room', name: 'B room', actor: ACTOR })
    await f.invite(f.host, 'b-room', f.id(f.bob), f.bob)
    await f.accept(f.host, 'b-room', f.id(f.bob))
    f.sendRules.set(`${f.hostId}->${f.id(f.bob)}`, 'hang')
    const started = Date.now()
    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), {
      notifyTimeoutMs: 120,
    })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(summary).toEqual({
      removedFromHostedRooms: 0,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 1,
    })
    expect(f.peek(f.host, 'b-room', f.id(f.bob))).toBeUndefined()
  })

  it('leaves rooms hosted by third parties untouched', async () => {
    const f = await fixture()
    // carol does not host; the third-party host here is hostB.
    await f.hostB.rooms.create({ kind: 'group', room_id: 'c-room', name: 'C room', actor: ACTOR })
    await f.hostB.rooms.issueInvite(
      {
        room_id: 'c-room',
        host_node_id: f.hostBId,
        actor: ACTOR,
        target_node_id: f.id(f.host),
        target_actor: ACTOR,
      },
      TEST_WAIT_MS,
    )
    await f.accept(f.host, 'c-room', f.hostBId)
    await f.hostB.rooms.issueInvite(
      {
        room_id: 'c-room',
        host_node_id: f.hostBId,
        actor: ACTOR,
        target_node_id: f.id(f.bob),
        target_actor: ACTOR,
      },
      TEST_WAIT_MS,
    )
    await f.accept(f.bob, 'c-room', f.hostBId)
    // bob's membership snapshot lands through a background fan-out.
    await expect.poll(() => f.peek(f.host, 'c-room', f.hostBId)?.member_count).toBe(3)
    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob))
    expect(summary).toEqual({
      removedFromHostedRooms: 0,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 0,
    })
    expect(f.peek(f.host, 'c-room', f.hostBId)).toBeDefined()
    expect(f.peek(f.host, 'c-room', f.hostBId)?.member_count).toBe(3)
  })

  it('collapses a cross-node Space binding to the owner', async () => {
    const f = await fixture()
    await f.bob.rooms.create({ kind: 'space', room_id: 'b-space', name: 'B space', actor: ACTOR })
    await f.host.rooms.create({ kind: 'group', room_id: 'tied', name: 'Tied', actor: ACTOR })
    await f.invite(f.carol, 'tied')
    await f.accept(f.carol, 'tied')
    const bind = () =>
      f.actionOn(
        'room.space.bind',
        { space_room_id: 'b-space', space_host_node_id: f.id(f.bob) },
        'tied',
        f.hostId,
        f.host,
      )
    // Binding resets membership to the owner while the binding exists.
    await expect(bind()).resolves.toMatchObject({ status: 'accepted' })
    expect(
      (await f.host.rooms.listHosted()).find((room) => room.room_id === 'tied')?.member_count,
    ).toBe(1)
    const summary = await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), { notifyPeer: false })
    expect(summary).toEqual({
      removedFromHostedRooms: 0,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 0,
    })
    // The collapsed room admits members again.
    await f.invite(f.carol, 'tied')
    await f.accept(f.carol, 'tied')
    expect(
      (await f.host.rooms.listHosted()).find((room) => room.room_id === 'tied')?.member_count,
    ).toBe(2)
  })

  it('aligns describePeerRoomImpact with space_access cleanup for peer-owned vs third-party Spaces', async () => {
    const f = await fixture()
    // Room bound to bob's own Space: bob is granted membership by bob's Space
    // policy, and unbinding bob collapses the binding and removes bob.
    await f.bob.rooms.create({ kind: 'space', room_id: 'b-space', name: 'B space', actor: ACTOR })
    await f.host.rooms.create({ kind: 'group', room_id: 'tied-b', name: 'Tied B', actor: ACTOR })
    const boundB = await f.actionOn(
      'room.space.bind',
      { space_room_id: 'b-space', space_host_node_id: f.id(f.bob) },
      'tied-b',
      f.hostId,
      f.host,
    )
    const bindingB = (boundB.result as Record<string, unknown>)['binding_id'] as string
    await f.actionOn(
      'space.room.attach',
      { room_id: 'tied-b', host_node_id: f.hostId, name: 'Tied B', kind: 'group' },
      'b-space',
      f.id(f.bob),
      f.bob,
    )
    await f.actionOn(
      'space.room.manage',
      { room_id: 'tied-b', host_node_id: f.hostId, binding_id: bindingB },
      'b-space',
      f.id(f.bob),
      f.bob,
    )
    await expect
      .poll(
        async () =>
          (await f.host.rooms.listHosted()).find((r) => r.room_id === 'tied-b')?.member_count,
      )
      .toBe(2)

    // Room bound to a third-party Space (hostB) where bob is also a granted
    // member: unbinding bob on `host` does not revoke hostB's grant.
    await f.hostB.rooms.create({ kind: 'space', room_id: 'c-space', name: 'C space', actor: ACTOR })
    await f.invite(f.bob, 'c-space', f.hostBId, f.hostB)
    await f.accept(f.bob, 'c-space', f.hostBId)
    await f.host.rooms.create({ kind: 'group', room_id: 'tied-c', name: 'Tied C', actor: ACTOR })
    const boundC = await f.actionOn(
      'room.space.bind',
      { space_room_id: 'c-space', space_host_node_id: f.hostBId },
      'tied-c',
      f.hostId,
      f.host,
    )
    const bindingC = (boundC.result as Record<string, unknown>)['binding_id'] as string
    await f.actionOn(
      'space.room.attach',
      { room_id: 'tied-c', host_node_id: f.hostId, name: 'Tied C', kind: 'group' },
      'c-space',
      f.hostBId,
      f.hostB,
    )
    await f.actionOn(
      'space.room.manage',
      { room_id: 'tied-c', host_node_id: f.hostId, binding_id: bindingC },
      'c-space',
      f.hostBId,
      f.hostB,
    )
    await expect
      .poll(
        async () =>
          (await f.host.rooms.listHosted()).find((r) => r.room_id === 'tied-c')?.member_count,
      )
      .toBe(3)

    // Only `tied-b` counts in the unbind impact, matching cleanupPeerBeforeUnbind.
    expect(f.host.rooms.describePeerRoomImpact(f.id(f.bob))).toEqual({
      hostedMemberRooms: 1,
      hostedOwnerRooms: 0,
      remoteHostedRooms: 0,
      remoteOwnedRooms: 0,
    })
    expect(await f.host.rooms.cleanupPeerBeforeUnbind(f.id(f.bob), { notifyPeer: false })).toEqual({
      removedFromHostedRooms: 1,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 0,
    })
  })
})
