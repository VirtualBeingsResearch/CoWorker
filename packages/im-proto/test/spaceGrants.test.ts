import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { NodeEvent } from '../src/node/types.js'
import { RoomService } from '../src/node/rooms.js'
import { MemoryStorage } from '../src/storage/memory.js'
import {
  createImNodeIdentity,
  createPeerEventId,
  publicImIdentity,
  signEnvelope,
  validatePeerEnvelope,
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
  const notices: NodeEvent[] = []
  const accessNotices: NodeEvent[] = []
  let publishAccess: ((event: NodeEvent) => void) | undefined
  let now = Date.now()
  let partition: ((from: string, to: string, type: PeerEventType) => boolean) | undefined
  function connect(identity: ImNodeIdentity, rehomeMigrationAttachments?: boolean) {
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
        if (!partition?.(identity.node_id, to, type)) await nodes.get(to)!.rooms.receive(envelope)
      }
      return { event_id: envelope.event_id, status: 'sent' }
    }
    const rooms = new RoomService({
      identity,
      rehomeMigrationAttachments,
      now: () => now,
      storage: state,
      events: {
        publish: (event) => {
          if (event.type === 'room.eviction') notices.push(event)
          if (event.type === 'space.access_changed') {
            accessNotices.push(event)
            publishAccess?.(event)
          }
        },
      },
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
    storage,
    notices,
    accessNotices,
    publishAccess: (handler?: typeof publishAccess) => {
      publishAccess = handler
    },
    connect,
    partition: (rule?: typeof partition) => {
      partition = rule
    },
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('Space access notices', () => {
  it('reports only the affected Actor’s authorized Tag and child room changes', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.action('space.tag.create', { tag_id: 'reviewer', name: 'Reviewer' })
    await f.action('space.tag.create', { tag_id: 'secret', name: 'Secret' })
    await f.action('space.room.create', {
      room_id: CHILD,
      kind: 'group',
      name: 'Planning',
      access_tags: ['reviewer'],
    })
    await f.host.rooms.create({
      kind: 'group',
      room_id: CHILD,
      name: 'Planning',
      actor: ACTOR,
      parent_space: { room_id: SPACE, host_node_id: f.hostId },
    })
    await f.action('space.room.create', {
      room_id: 'hidden',
      kind: 'group',
      name: 'Hidden',
      access_tags: ['secret'],
    })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    expect(f.accessNotices).toHaveLength(2)
    expect(f.accessNotices.every((event) => event.node_id === f.hostId)).toBe(true)
    f.accessNotices.length = 0
    const access = (operation: 'add' | 'remove', peer = f.alice) =>
      f.action('space.member.patch_tags', {
        member_ids: [f.memberId(peer)],
        tag_id: 'reviewer',
        operation,
      })
    const change = await access('add')
    const aliceId = f.id(f.alice)
    const planning = { room_id: CHILD, host_node_id: f.hostId, name: 'Planning' }
    const reviewer = { tag_id: 'reviewer', name: 'Reviewer' }
    const details = {
      host_node_id: f.hostId,
      room_name: 'Team',
      actor: ACTOR,
      room_state_version: (change.result as Record<string, unknown>).room_state_version,
      added_tags: [reviewer],
      removed_tags: [],
      added_rooms: [planning],
      removed_rooms: [],
    }
    expect(f.accessNotices).toEqual([
      {
        node_id: aliceId,
        room_id: SPACE,
        at: expect.any(Number),
        event_id: expect.any(String),
        type: 'space.access_changed',
        details,
      },
    ])
    const grantSnapshot = f.outbound.findLast(
      ({ to, envelope }) =>
        to === aliceId && envelope.type === 'peer.room.event' && envelope.payload.room_id === SPACE,
    )!.envelope
    await f.alice.rooms.receive(structuredClone(grantSnapshot))
    await access('add')
    expect(f.accessNotices).toHaveLength(1)
    const revoked = await access('remove')
    const removed = f.outbound.findLast(
      ({ envelope, to }) =>
        to === aliceId &&
        envelope.type === 'peer.room.event' &&
        envelope.payload.room_id === CHILD &&
        envelope.payload.removed === true,
    )!.envelope
    expect(validatePeerEnvelope(removed).payload).toMatchObject({
      space_policy_removal: {
        host_node_id: f.hostId,
        room_id: SPACE,
        room_state_version: (revoked.result as Record<string, unknown>).room_state_version,
      },
    })
    await f.alice.rooms.receive(structuredClone(grantSnapshot))
    expect(f.accessNotices).toHaveLength(2)
    expect(f.accessNotices[1]).toMatchObject({
      node_id: aliceId,
      details: {
        added_tags: [],
        removed_tags: [reviewer],
        added_rooms: [],
        removed_rooms: [planning],
      },
    })
    expect(f.accessNotices[1]!.event_id).not.toBe(f.accessNotices[0]!.event_id)
    await access('add', f.host)
    expect(f.accessNotices).toHaveLength(3)
    expect(f.accessNotices[2]).toMatchObject({
      node_id: f.hostId,
      details: { added_tags: [reviewer], added_rooms: [] },
    })
    await access('add')
    const beforeKick = f.outbound.length
    expect(await f.action('space.members.kick', { member_id: f.memberId(f.alice) })).toMatchObject({
      status: 'accepted',
    })
    const kick = f.outbound
      .slice(beforeKick)
      .find(
        ({ envelope, to }) =>
          to === aliceId &&
          envelope.type === 'peer.room.event' &&
          envelope.payload.room_id === CHILD &&
          envelope.payload.removed === true,
      )!.envelope
    expect(validatePeerEnvelope(kick).payload).not.toHaveProperty('space_policy_removal')
  })

  it('detects access changes on authenticated sync and replays an interrupted publication after restart', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.action('space.tag.create', { tag_id: 'reviewer', name: 'Reviewer' })
    await f.invite(f.alice)
    await f.accept(f.alice)
    const aliceId = f.id(f.alice)
    f.partition(
      (from, to, type) => from === f.hostId && to === aliceId && type === 'peer.room.event',
    )
    await f.action('space.member.patch_tags', {
      member_ids: [f.memberId(f.alice)],
      tag_id: 'reviewer',
      operation: 'add',
    })
    expect(f.accessNotices).toEqual([])
    f.publishAccess(() => {
      throw new Error('notification sink interrupted')
    })
    expect(await f.alice.rooms.sync(SPACE, f.hostId, ACTOR, 750)).toMatchObject({
      status: 'accepted',
    })
    expect(f.accessNotices).toHaveLength(1)
    expect(f.accessNotices[0]).toMatchObject({
      node_id: aliceId,
      details: { added_tags: [{ tag_id: 'reviewer', name: 'Reviewer' }] },
    })
    f.publishAccess()
    const restored = f.connect(f.alice.identity)
    await restored.rooms.hydrate()
    expect(f.accessNotices).toEqual([f.accessNotices[0], f.accessNotices[0]])
    await f.connect(f.alice.identity).rooms.hydrate()
    expect(f.accessNotices).toHaveLength(2)
  })
})

describe('Space member Tag patches', () => {
  it('authorizes local Owners and signed remote Admins and validates the full batch before writing', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.host.rooms.create({ kind: 'group', room_id: CHILD, name: 'Planning', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    await f.action('space.tag.create', { tag_id: 'reviewer', name: 'Reviewer' })
    const alice = f.memberId(f.alice)
    const bob = f.memberId(f.bob)
    const patch = { member_ids: [alice, bob], tag_id: 'reviewer', operation: 'add' }
    const apply = (params: Record<string, unknown>, peer = f.host, room = SPACE) =>
      f.action('space.member.patch_tags', params, room, peer)
    const state = () => {
      const view = f.peek(f.host, SPACE)!
      return {
        version: view.room_state_version,
        eventSeq: view.latest_event_seq,
        tags: view.members.map((member) => [...member.tag_ids]),
      }
    }
    const before = state()
    expect(await apply(patch, f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'forbidden',
    })
    expect(await apply(patch, f.host, CHILD)).toMatchObject({
      status: 'rejected',
      error_code: 'wrong_room_kind',
    })
    expect(state()).toEqual(before)
    expect(
      await f.action('space.members.set_role', { member_id: alice, role: 'admin' }),
    ).toMatchObject({ status: 'accepted' })
    const asAdmin = state()
    const outsiders = Array.from({ length: 64 }, (_, index) => `outsider-${index}@${f.hostId}`)
    const invalid = [
      { ...patch, operation: 'replace' },
      { ...patch, member_ids: [] },
      { ...patch, member_ids: alice },
      { ...patch, member_ids: [alice, alice] },
      { ...patch, member_ids: [alice, 'missing-node'] },
      { ...patch, member_ids: [alice, 2] },
      { ...patch, member_ids: [alice, ...outsiders] },
      { member_ids: patch.member_ids, operation: 'add' },
      { ...patch, tag_ids: ['reviewer'] },
    ]
    for (const params of invalid) {
      expect(await apply(params, f.alice)).toMatchObject({
        status: 'rejected',
        error_code: 'invalid_params',
      })
    }
    expect(await apply({ ...patch, tag_id: 'unknown' }, f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'invalid_tag',
    })
    expect(await apply({ ...patch, member_ids: [bob, outsiders[0]] }, f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'not_room_member',
    })
    expect(await apply({ ...patch, member_ids: outsiders }, f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'not_room_member',
    })
    expect(state()).toEqual(asAdmin)

    expect(await apply(patch, f.alice)).toMatchObject({
      status: 'accepted',
      result: { changed_count: 2, room_state_version: asAdmin.version + 1 },
    })
    expect(state().eventSeq).toBe(asAdmin.eventSeq + 1)
    for (const peer of [f.alice, f.bob]) {
      expect(f.peek(peer, SPACE)?.self_tag_ids).toEqual(['reviewer'])
    }
    expect(await apply({ ...patch, operation: 'remove' })).toMatchObject({ status: 'accepted' })
    for (const peer of [f.alice, f.bob]) {
      expect(f.peek(peer, SPACE)?.self_tag_ids).toEqual([])
    }
  })

  it('preserves unrelated Tags and reconciles same-host grants for every selected member', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    for (const tag of ['engineer', 'reviewer']) {
      await f.action('space.tag.create', { tag_id: tag, name: tag })
    }
    const member_ids = [f.memberId(f.alice), f.memberId(f.bob)]
    const patch = (tag_id: string, operation: 'add' | 'remove') =>
      f.action('space.member.patch_tags', { member_ids, tag_id, operation })
    await f.action('space.member.set_tags', { member_id: member_ids[0], tag_ids: ['engineer'] })
    await f.action('space.room.create', {
      room_id: CHILD,
      kind: 'group',
      name: 'Planning',
      access_tags: ['reviewer'],
    })
    await f.host.rooms.create({
      kind: 'group',
      room_id: CHILD,
      name: 'Planning',
      actor: ACTOR,
      parent_space: { room_id: SPACE, host_node_id: f.hostId },
    })
    expect(await f.post('Before grant')).toMatchObject({ seq: 1 })
    expect(await patch('reviewer', 'add')).toMatchObject({ status: 'accepted' })
    for (const peer of [f.alice, f.bob]) {
      expect(f.peek(peer)?.history_visible_from_seq).toBe(2)
      expect(f.peek(peer)?.messages).toEqual([])
      expect(f.peek(peer, SPACE)?.visible_rooms).toMatchObject([{ room_id: CHILD }])
    }
    expect(await patch('reviewer', 'add')).toMatchObject({
      status: 'accepted',
      result: { changed_count: 0 },
    })
    expect(f.peek(f.alice)?.self_tag_ids).toEqual(['engineer', 'reviewer'])
    expect(f.peek(f.bob)?.self_tag_ids).toEqual(['reviewer'])

    expect(await patch('reviewer', 'remove')).toMatchObject({ status: 'accepted' })
    expect(await patch('reviewer', 'remove')).toMatchObject({ status: 'accepted' })
    for (const peer of [f.alice, f.bob]) {
      expect(f.peek(peer)).toBeUndefined()
      expect(f.peek(peer, SPACE)?.visible_rooms).toEqual([])
    }
    expect(f.peek(f.alice, SPACE)?.self_tag_ids).toEqual(['engineer'])
    expect(f.peek(f.bob, SPACE)?.self_tag_ids).toEqual([])
    expect(await f.post('While revoked')).toMatchObject({ seq: 2 })
    expect(await patch('reviewer', 'add')).toMatchObject({ status: 'accepted' })
    for (const peer of [f.alice, f.bob]) {
      expect(f.peek(peer)?.history_visible_from_seq).toBe(3)
      expect(f.peek(peer)?.messages).toEqual([])
    }
  })
})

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

  it('blocks a child migration after only the parent link was persisted', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.host.rooms.create({ kind: 'group', room_id: CHILD, name: 'Planning', actor: ACTOR })
    const storage = f.storage.get(f.hostId)!
    const set = storage.set.bind(storage)
    const fault = vi.spyOn(storage, 'set').mockImplementation(async (key, value, options) => {
      if (key === `rooms:v1:host:${CHILD}`) throw new Error('child write unavailable')
      return set(key, value, options)
    })
    const attachment = { room_id: CHILD, kind: 'group', name: 'Planning' }
    try {
      expect(await f.action('space.room.attach', attachment)).toMatchObject({
        status: 'rejected',
        error_code: 'upstream_unreachable',
      })
    } finally {
      fault.mockRestore()
    }

    const source = f.connect(f.host.identity)
    await source.rooms.hydrate()
    expect(f.peek(source, SPACE)?.visible_rooms).toMatchObject([{ room_id: CHILD }])
    expect(f.peek(source)?.parent_space).toBeUndefined()
    const destination = f.connect(
      await createImNodeIdentity({
        actors: [ACTOR],
        capabilities: { host: true, relay: false, participant: true },
      }),
    )
    const target = { new_room_id: 'successor', new_host_node_id: f.id(destination) }
    await expect(f.action('room.migrate', target, CHILD, source)).resolves.toMatchObject({
      status: 'rejected',
      error_code: 'migration_requires_space_topology',
    })
    await expect(
      source.rooms.migrate(
        CHILD,
        ACTOR,
        target.new_room_id,
        publicImIdentity(destination.identity),
        [],
        false,
      ),
    ).rejects.toMatchObject({ code: 'migration_requires_space_topology' })
    expect(f.outbound.some(({ to }) => to === f.id(destination))).toBe(false)
    expect(await destination.rooms.listHosted()).toEqual([])
  })

  it('requires a child owner binding and expires delegated membership during a failed renewal and partition', async () => {
    const f = await fixture()
    let child = f.connect(
      await createImNodeIdentity({
        actors: [ACTOR],
        capabilities: { host: true, relay: false, participant: true },
      }),
    )
    const childHost = f.id(child)
    const childAction = (action: string, params: Record<string, unknown>, peer = child) =>
      peer.rooms.action(
        { room_id: CHILD, host_node_id: childHost, actor: ACTOR, action, params },
        750,
      )
    const childPost = (content: string) =>
      child.rooms.post(
        {
          room_id: CHILD,
          host_node_id: childHost,
          speaker_actor: ACTOR,
          speaker_name: 'Owner',
          content,
          client_msg_id: randomUUID(),
        },
        750,
      )
    const childView = (peer = f.alice) => peer.rooms.peek(CHILD, childHost, ACTOR)
    const link = { room_id: CHILD, host_node_id: childHost, name: 'Planning', kind: 'group' }
    const binding = { space_room_id: SPACE, space_host_node_id: f.hostId }
    const patchTags = (operation: 'add' | 'remove') =>
      f.action('space.member.patch_tags', {
        member_ids: [f.memberId(f.alice), f.memberId(f.bob)],
        tag_id: 'reviewer',
        operation,
      })
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await child.rooms.create({ kind: 'group', room_id: CHILD, name: 'Planning', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    await f.action('space.tag.create', { tag_id: 'reviewer', name: 'Reviewer' })
    expect(
      await f.action('space.room.attach', { ...link, access_tags: ['reviewer'] }),
    ).toMatchObject({ status: 'accepted' })
    await patchTags('add')
    expect(f.peek(f.alice, SPACE)?.visible_rooms).toMatchObject([{ room_id: CHILD }])
    expect(childView()).toBeUndefined()
    const invite = await child.rooms.issueInvite(
      {
        room_id: CHILD,
        host_node_id: childHost,
        actor: ACTOR,
        target_node_id: f.id(f.alice),
        target_actor: ACTOR,
      },
      750,
    )
    const ticket = f.alice.rooms
      .peekInvites(ACTOR)
      .find((entry) => entry.ticket.invite_id === invite.invite_id)!.ticket
    expect(await f.alice.rooms.respondInvite(ticket.invite_id, ACTOR, 'accept', 750)).toMatchObject(
      { status: 'joined' },
    )
    expect(await childAction('room.space.bind', binding, f.alice)).toMatchObject({
      status: 'rejected',
      error_code: 'forbidden',
    })
    expect(await childPost('Before delegation')).toMatchObject({ seq: 1 })
    const bound = await childAction('room.space.bind', binding)
    expect(bound).toMatchObject({ status: 'accepted', result: { binding_id: expect.any(String) } })
    const { binding_id } = bound.result as { binding_id: string }
    expect(childView()).toBeUndefined()
    expect(
      await f.action('space.room.manage', { ...link, binding_id: randomUUID() }),
    ).toMatchObject({ status: 'accepted' })
    expect(await f.action('space.room.management', link)).toMatchObject({
      result: { managed: true, applied: false },
    })
    expect(await f.action('space.room.manage', { ...link, binding_id })).toMatchObject({
      status: 'accepted',
    })
    expect(await f.action('space.room.management', link)).toMatchObject({
      result: { managed: true, applied: true },
    })
    for (const peer of [f.alice, f.bob]) {
      expect(childView(peer)).toMatchObject({
        history_visible_from_seq: 2,
        messages: [],
        space_access_expires_at: expect.any(Number),
      })
    }
    const destination = f.connect(
      await createImNodeIdentity({
        actors: [ACTOR],
        capabilities: { host: true, relay: false, participant: true },
      }),
    )
    const destinationIdentity = publicImIdentity(destination.identity)
    const hostedBefore = await Promise.all([f.host.rooms.listHosted(), child.rooms.listHosted()])
    const viewsBefore = [childView(), childView(f.bob)]
    const outboundBefore = f.outbound.length
    const migration = { new_host_node_id: f.id(destination), new_room_id: 'successor' }
    for (const [rooms, roomId, request] of [
      [f.host.rooms, SPACE, () => f.action('room.migrate', migration)],
      [child.rooms, CHILD, () => childAction('room.migrate', migration)],
    ] as const) {
      await expect(request()).resolves.toMatchObject({
        status: 'rejected',
        error_code: 'migration_requires_space_topology',
      })
      await expect(
        rooms.migrate(roomId, ACTOR, migration.new_room_id, destinationIdentity, [], false),
      ).rejects.toMatchObject({ code: 'migration_requires_space_topology' })
    }
    expect(f.outbound.slice(outboundBefore).some(({ to }) => to === f.id(destination))).toBe(false)
    expect(await destination.rooms.listHosted()).toEqual([])
    expect(await Promise.all([f.host.rooms.listHosted(), child.rooms.listHosted()])).toEqual(
      hostedBefore,
    )
    expect([childView(), childView(f.bob)]).toEqual(viewsBefore)
    expect(await f.action('space.room.management', link)).toMatchObject({
      result: { managed: true, applied: true },
    })
    const old = f.outbound.findLast(
      ({ envelope }) =>
        envelope.type === 'peer.room.action' &&
        (envelope.payload as { action: string }).action === 'room.space.policy',
    )!.envelope
    const rogue = await signEnvelope(
      {
        protocol_version: 1,
        from_node_id: f.id(f.bob),
        event_id: createPeerEventId(),
        timestamp: old.timestamp,
        type: old.type,
        payload: old.payload,
      },
      f.bob.identity,
    )
    await child.rooms.receive(validatePeerEnvelope(rogue))
    expect(f.outbound.at(-1)?.envelope.payload).toMatchObject({
      ok: false,
      error_code: 'invalid_space_binding',
    })
    const versionBeforeRevocation = f.peek(f.alice, SPACE)!.room_state_version
    await patchTags('remove')
    for (const peer of [f.alice, f.bob]) {
      const removal = f.outbound.findLast(
        ({ envelope, to }) =>
          to === f.id(peer) &&
          envelope.from_node_id === childHost &&
          envelope.type === 'peer.room.event' &&
          envelope.payload.removed === true,
      )!.envelope
      expect(validatePeerEnvelope(removal).payload).toMatchObject({
        space_policy_removal: {
          host_node_id: f.hostId,
          room_id: SPACE,
          room_state_version: versionBeforeRevocation + 1,
        },
      })
    }
    expect(childView()).toBeUndefined()
    expect(childView(f.bob)).toBeUndefined()
    await child.rooms.receive(old)
    expect(f.outbound.at(-1)?.envelope.payload).toMatchObject({
      ok: false,
      error_code: 'stale_space_policy',
    })
    expect(await childPost('While revoked')).toMatchObject({ seq: 2 })
    await patchTags('add')
    expect(childView()).toMatchObject({ history_visible_from_seq: 3 })
    f.advance(30_000)
    const childStorage = f.storage.get(childHost)!
    const persist = childStorage.set.bind(childStorage)
    const leaseWrite = vi
      .spyOn(childStorage, 'set')
      .mockImplementation(async (key, value, options) => {
        if (key === `rooms:v1:host:${CHILD}`) throw new Error('lease write unavailable')
        return persist(key, value, options)
      })
    try {
      await f.host.rooms.retryPendingJoins()
      expect(leaseWrite).toHaveBeenCalledWith(`rooms:v1:host:${CHILD}`, expect.any(Object))
      expect(await child.rooms.authorizeActor(CHILD, f.id(f.alice), ACTOR)).toBe(true)
    } finally {
      leaseWrite.mockRestore()
    }
    f.partition((from, to) => from === f.hostId && to === childHost)
    await patchTags('remove')
    expect(await f.action('space.room.management', link)).toMatchObject({
      result: { applied: false },
    })
    f.advance(30_001)
    for (const peer of [f.alice, f.bob]) {
      expect(childView(peer)).toBeUndefined()
      expect(await child.rooms.authorizeActor(CHILD, f.id(peer), ACTOR)).toBe(false)
    }
    child = f.connect(child.identity)
    await child.rooms.hydrate()
    expect(await child.rooms.authorizeActor(CHILD, f.id(f.alice), ACTOR)).toBe(false)
    await expect(childAction('room.migrate', migration)).resolves.toMatchObject({
      status: 'rejected',
      error_code: 'migration_requires_space_topology',
    })
    expect(await destination.rooms.listHosted()).toEqual([])
    const before = f.outbound.length
    expect(await childPost('After lease expiry')).toMatchObject({ seq: 3 })
    expect(
      f.outbound
        .slice(before)
        .some(({ to, envelope }) => to === f.id(f.alice) && envelope.type === 'peer.room.message'),
    ).toBe(false)
    f.partition()
    await f.host.rooms.retryPendingJoins()
    expect(await f.action('space.room.management', link)).toMatchObject({
      result: { applied: true },
    })
    await patchTags('add')
    expect(childView()).toMatchObject({ history_visible_from_seq: 4, messages: [] })
    expect(await childPost('Visible after archive')).toMatchObject({ seq: 4 })
    // Schedule the deadline inside the current grant lease to test archival without a grant lapse.
    const week = 7 * 24 * 60 * 60 * 1000
    f.advance(1 - week)
    await f.host.rooms.retire(SPACE)
    await child.rooms.retire(CHILD)
    f.advance(week + 25_000)
    await f.host.rooms.retryPendingJoins()
    await child.rooms.retryPendingJoins()
    expect(await f.alice.rooms.sync(SPACE, f.hostId, ACTOR, 750)).toMatchObject({
      status: 'accepted',
    })
    expect(f.peek(f.alice, SPACE)).toMatchObject({
      archived: true,
      visible_rooms: [{ room_id: CHILD }],
    })
    expect(await f.alice.rooms.sync(CHILD, childHost, ACTOR, 750)).toMatchObject({
      status: 'accepted',
      messages: [{ content: 'Visible after archive' }],
    })
    expect(childView()).toMatchObject({ archived: true })
    expect(childView()?.eviction_at).toBeUndefined()
    expect(await childAction('room.space.unbind', {})).toMatchObject({
      status: 'rejected',
      error_code: 'room_archived',
    })
  })

  it.each([undefined, true])(
    'preserves migrated attachments with rehome option %s',
    async (rehome) => {
      const f = await fixture()
      const target = f.connect(
        await createImNodeIdentity({
          actors: [ACTOR],
          capabilities: { host: true, relay: false, participant: true },
        }),
        rehome,
      )
      await f.host.rooms.create({ kind: 'group', room_id: CHILD, name: 'Original', actor: ACTOR })
      const manifest = {
        attachment_id: `att_${randomUUID()}`,
        source_node_id: f.hostId,
        target_node_id: f.hostId,
        room_id: CHILD,
        blob_token: 'a'.repeat(43),
        file_key: 'b'.repeat(43),
        chunks: [{ chunk_sha256: 'c'.repeat(64), size: 16 }],
        sha256: 'd'.repeat(64),
        size: 0,
        filename: 'file.txt',
        media_type: 'text/plain',
        created_at: new Date().toISOString(),
      }
      expect(
        await f.host.rooms.post(
          {
            room_id: CHILD,
            host_node_id: f.hostId,
            speaker_actor: ACTOR,
            speaker_name: 'Owner',
            content: 'Attachment',
            client_msg_id: randomUUID(),
            attachments: [manifest],
          },
          750,
        ),
      ).toMatchObject({ status: 'accepted', seq: 1 })
      const newId = 'moved'
      await f.host.rooms.retire(CHILD)
      await f.host.rooms.migrate(CHILD, ACTOR, newId, publicImIdentity(target.identity), [], false)
      await expect(f.host.rooms.retire(CHILD)).rejects.toThrow('room_migrated')
      f.advance(7 * 24 * 60 * 60 * 1000)
      await f.host.rooms.retryPendingJoins()
      await target.rooms.retryPendingJoins()
      expect((await f.host.rooms.listHosted())[0]).toMatchObject({
        archived: false,
        migration: { new_room_id: newId },
      })
      expect(target.rooms.peek(newId, f.id(target), ACTOR)?.eviction_at).toBeUndefined()
      expect(target.rooms.peek(newId, f.id(target), ACTOR)?.archived).toBeUndefined()
      expect(target.rooms.migrationSource(newId)).toMatchObject({
        old_room_id: CHILD,
        new_room_id: newId,
        old_host_node_id: f.hostId,
      })
      expect(target.rooms.migrationSource(newId, manifest.attachment_id)?.old_host_node_id).toBe(
        rehome ? f.hostId : undefined,
      )
      expect(target.rooms.migrationSource(newId, 'att_unrelated_attachment')).toBeUndefined()
      expect(f.host.rooms.migrationAttachment(manifest.attachment_id, f.id(target))).toEqual(
        manifest,
      )
      expect(f.host.rooms.migrationAttachment(manifest.attachment_id, f.id(f.bob))).toBeUndefined()
      const expected = rehome
        ? {
            ...manifest,
            room_id: newId,
            source_node_id: f.id(target),
            target_node_id: f.id(target),
          }
        : manifest
      expect(target.rooms.peek(newId, f.id(target), ACTOR)?.messages[0]?.attachments).toEqual([
        expected,
      ])
      expect(target.rooms.hostedAttachment(newId, manifest.attachment_id, f.id(target))).toEqual(
        rehome ? expected : undefined,
      )
    },
  )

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
    expect(
      await f.action('room.settings', { read_receipts_enabled: true }, CHILD, f.alice),
    ).toMatchObject({ status: 'accepted' })
    // Alice receives neither pushes while offline, so the accepted sync must recover both.
    f.partition(
      (from, to, type) =>
        from === f.hostId &&
        to === f.id(f.alice) &&
        (type === 'peer.room.event' || type === 'peer.room.message'),
    )
    expect(await f.post('preserve this history', f.bob)).toMatchObject({ status: 'accepted' })
    const deadline = await f.host.rooms.retire(CHILD)
    expect(f.peek(f.alice)?.eviction_at).toBeUndefined()
    expect(f.peek(f.bob)?.eviction_at).toBeUndefined()
    expect(f.notices).toEqual([])
    f.advance(7 * 24 * 60 * 60 * 1000)
    await f.host.rooms.retryPendingJoins()
    f.partition()
    const owner = f.connect(f.alice.identity)
    await owner.rooms.hydrate()
    expect(await owner.rooms.sync(CHILD, f.hostId, ACTOR, 750)).toMatchObject({
      status: 'accepted',
      messages: [{ content: 'preserve this history' }],
    })
    expect(f.peek(owner)).toMatchObject({ archived: true, eviction_at: deadline })
    expect(f.notices).toMatchObject([
      {
        type: 'room.eviction',
        room_id: CHILD,
        node_id: f.id(owner),
        details: { actor: ACTOR, host_node_id: f.hostId, eviction_at: deadline },
      },
    ])
    const restoredOwner = f.connect(owner.identity)
    await restoredOwner.rooms.hydrate()
    await restoredOwner.rooms.sync(CHILD, f.hostId, ACTOR, 750)
    await f.bob.rooms.sync(CHILD, f.hostId, ACTOR, 750)
    expect(f.peek(f.bob)).toMatchObject({ archived: true })
    expect(f.peek(f.bob)?.eviction_at).toBeUndefined()
    expect(f.notices).toHaveLength(1)
    expect(await f.host.rooms.listHosted()).toMatchObject([
      { room_id: CHILD, archived: true, latest_seq: 1 },
    ])
    expect(await f.post('past deadline', restoredOwner)).toMatchObject({
      status: 'rejected',
      error_code: 'room_archived',
    })
    for (const [action, params] of [
      ['room.update_meta', { name: 'Could not edit' }],
      ['react', { seq: 1, emoji: '👍' }],
      ['read_cursor', { seq: 1 }],
      ['room.delete', {}],
    ] as const) {
      expect(await f.action(action, params, CHILD, restoredOwner)).toMatchObject({
        status: 'rejected',
        error_code: 'room_archived',
      })
    }
    const restoredHost = f.connect(f.host.identity)
    await restoredHost.rooms.hydrate()
    expect(await restoredOwner.rooms.sync(CHILD, f.hostId, ACTOR, 750)).toMatchObject({
      status: 'accepted',
      messages: [{ content: 'preserve this history' }],
    })
  })
})

describe('Space deletion lifecycle', () => {
  /** Bind a cross-host child room that the Space owner owns on another host. */
  async function jointChild(f: Awaited<ReturnType<typeof fixture>>) {
    const child = f.connect(
      await createImNodeIdentity({
        actors: [ACTOR],
        capabilities: { host: true, relay: false, participant: true },
      }),
    )
    const childHost = f.id(child)
    const joint = 'joint'
    expect(
      await f.host.rooms.createOnRemote(
        { room_id: joint, host_node_id: childHost, kind: 'group', name: 'Joint', actor: ACTOR },
        750,
      ),
    ).toMatchObject({ status: 'accepted' })
    const bound = await f.host.rooms.action(
      {
        room_id: joint,
        host_node_id: childHost,
        actor: ACTOR,
        action: 'room.space.bind',
        params: { space_room_id: SPACE, space_host_node_id: f.hostId },
      },
      750,
    )
    expect(bound).toMatchObject({ status: 'accepted', result: { binding_id: expect.any(String) } })
    const binding_id = (bound.result as Record<string, unknown>)['binding_id'] as string
    const link = { room_id: joint, host_node_id: childHost, name: 'Joint', kind: 'group' }
    expect(await f.action('space.room.attach', link)).toMatchObject({ status: 'accepted' })
    expect(await f.action('space.room.manage', { ...link, binding_id })).toMatchObject({
      status: 'accepted',
    })
    const jointView = (peer: typeof f.host) => peer.rooms.peek(joint, childHost, ACTOR)
    // The policy grant reached the child host, so Space members are enrolled.
    expect(jointView(f.alice)).toMatchObject({ space_access_expires_at: expect.any(Number) })
    return { child, childHost, binding_id, link, jointView }
  }

  it('cascades same-host child deletion to members owned by another admin and revokes pending invites', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.invite(f.alice)
    await f.accept(f.alice)
    expect(
      await f.action('space.members.set_role', { member_id: f.memberId(f.alice), role: 'admin' }),
    ).toMatchObject({ status: 'accepted' })
    // The child room is owned by Alice, not by the Space owner.
    expect(
      await f.alice.rooms.createOnRemote(
        { room_id: CHILD, host_node_id: f.hostId, kind: 'group', name: 'Planning', actor: ACTOR },
        750,
      ),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await f.action(
        'space.room.attach',
        { room_id: CHILD, kind: 'group', name: 'Planning' },
        SPACE,
        f.alice,
      ),
    ).toMatchObject({ status: 'accepted' })
    await f.invite(f.bob)
    await f.accept(f.bob)
    // A child invitation that is never accepted must not survive the Space.
    expect(await f.invite(f.bob, CHILD)).toMatchObject({ status: 'accepted' })
    // The invite reply precedes the child snapshot, so settle one action delivery first.
    expect(f.peek(f.bob, CHILD)).toBeDefined()
    const ticket = f.bob.rooms
      .peekInvites(ACTOR)
      .find((entry) => entry.ticket.room_id === CHILD)!.ticket

    expect(await f.action('space.delete', {})).toMatchObject({ status: 'accepted' })
    for (const peer of [f.alice, f.bob]) {
      expect(f.peek(peer, CHILD)).toBeUndefined()
      expect(f.peek(peer, SPACE)).toBeUndefined()
    }
    expect(await f.host.rooms.listHosted()).toEqual([])
    expect(await f.post('gone', f.host, CHILD)).toMatchObject({ status: 'rejected' })
    expect(await f.bob.rooms.respondInvite(ticket.invite_id, ACTOR, 'accept', 750)).toMatchObject({
      status: 'pending_join',
    })
    expect(f.peek(f.bob, CHILD)).toBeUndefined()
  })

  it('deletes same-host children and unbinds the cross-host child only when the last member leaves', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    expect(
      await f.action('space.room.create', { room_id: CHILD, kind: 'group', name: 'Planning' }),
    ).toMatchObject({ status: 'accepted' })
    await f.host.rooms.create({
      kind: 'group',
      room_id: CHILD,
      name: 'Planning',
      actor: ACTOR,
      parent_space: { room_id: SPACE, host_node_id: f.hostId },
    })
    const { child, childHost, jointView } = await jointChild(f)

    // A non-last member leaving keeps the Space, its children and its links.
    expect(await f.action('space.leave', {}, SPACE, f.alice)).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.alice, SPACE)).toBeUndefined()
    expect(f.peek(f.bob, SPACE)).toBeDefined()
    expect(f.peek(f.bob, CHILD)).toBeDefined()
    expect(jointView(f.alice)).toBeUndefined()
    expect(jointView(f.bob)).toBeDefined()
    expect((await f.host.rooms.listHosted()).map((room) => room.room_id).sort()).toEqual([
      CHILD,
      SPACE,
    ])

    expect(await f.action('space.leave', {}, SPACE, f.bob)).toMatchObject({ status: 'accepted' })
    // The owner is now the last member; leaving destroys the Space.
    expect(await f.action('space.leave', {})).toMatchObject({ status: 'accepted' })
    expect(f.peek(f.bob, CHILD)).toBeUndefined()
    expect(await f.host.rooms.listHosted()).toEqual([])

    // The cross-host child was unbound at once, never deleted, without the lease wait.
    expect(jointView(f.alice)).toBeUndefined()
    expect(jointView(f.bob)).toBeUndefined()
    expect((await child.rooms.listHosted()).map((room) => room.room_id)).toEqual(['joint'])
    expect(await child.rooms.authorizeActor('joint', f.id(f.alice), ACTOR)).toBe(false)
    const ownerView = f.host.rooms.peek('joint', childHost, ACTOR)
    expect(ownerView).toMatchObject({ role: 'owner', member_count: 1 })
    expect(ownerView?.parent_space).toBeUndefined()
    expect(ownerView?.space_access_expires_at).toBeUndefined()
    // The owner regains full management without waiting for the lease to lapse.
    expect(
      await f.host.rooms.issueInvite(
        {
          room_id: 'joint',
          host_node_id: childHost,
          actor: ACTOR,
          target_node_id: f.id(f.alice),
          target_actor: ACTOR,
        },
        750,
      ),
    ).toMatchObject({ status: 'accepted' })
    const revokes = () =>
      f.outbound.filter(
        ({ to, envelope }) =>
          to === childHost &&
          envelope.type === 'peer.room.action' &&
          (envelope.payload as { action?: string }).action === 'room.space.revoke',
      ).length
    const sent = revokes()
    await f.host.rooms.retryPendingJoins()
    expect(revokes()).toBe(sent)
  })

  it('rejects forged or mismatched room.space.revoke requests without touching the binding', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    const { child, childHost, jointView } = await jointChild(f)
    const template = f.outbound.find(
      ({ envelope }) =>
        envelope.type === 'peer.room.action' &&
        (envelope.payload as { action?: string }).action === 'room.space.policy',
    )!.envelope
    const binding = (
      (template.payload as Record<string, unknown>).params as Record<string, unknown>
    ).binding_id as string
    const forge = async (forger: typeof f.host, params: Record<string, unknown>) => {
      const envelope = await signEnvelope(
        {
          protocol_version: 1,
          from_node_id: f.id(forger),
          event_id: createPeerEventId(),
          timestamp: template.timestamp,
          type: 'peer.room.action' as PeerEventType,
          payload: {
            action_id: randomUUID(),
            room_id: 'joint',
            host_node_id: childHost,
            actor: ACTOR,
            action: 'room.space.revoke',
            params,
          },
        },
        forger.identity,
      )
      const before = f.outbound.length
      await child.rooms.receive(validatePeerEnvelope(envelope))
      expect(f.outbound.at(-1)?.envelope.payload).toMatchObject({
        ok: false,
        error_code: 'invalid_space_binding',
      })
      expect(f.outbound.length).toBe(before + 1)
    }
    // A node that is not the bound Space host may never revoke.
    await forge(f.bob, { binding_id: binding, space_room_id: SPACE })
    // The real Space host cannot revoke with a stale or foreign binding id.
    await forge(f.host, { binding_id: randomUUID(), space_room_id: SPACE })
    // Nor with a different Space room id.
    await forge(f.host, { binding_id: binding, space_room_id: 'other' })
    expect(jointView(f.alice)).toMatchObject({ space_access_expires_at: expect.any(Number) })
    expect((await child.rooms.listHosted()).map((room) => room.room_id)).toEqual(['joint'])
  })

  it('keeps unbound external links running and completes their peers without modification', async () => {
    const f = await fixture()
    const external = f.connect(
      await createImNodeIdentity({
        actors: [ACTOR],
        capabilities: { host: true, relay: false, participant: true },
      }),
    )
    await external.rooms.create({ kind: 'group', room_id: 'ext', name: 'External', actor: ACTOR })
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    await f.invite(f.alice)
    await f.accept(f.alice)
    expect(
      await f.action('space.room.attach', {
        room_id: 'ext',
        host_node_id: f.id(external),
        name: 'External',
        kind: 'group',
      }),
    ).toMatchObject({ status: 'accepted' })
    expect(await f.action('space.delete', {})).toMatchObject({ status: 'accepted' })
    // The externally hosted room keeps its members and keeps working.
    expect((await external.rooms.listHosted()).map((room) => room.room_id)).toEqual(['ext'])
    expect(
      await external.rooms.post(
        {
          room_id: 'ext',
          host_node_id: f.id(external),
          speaker_actor: ACTOR,
          speaker_name: 'Owner',
          content: 'still independent',
          client_msg_id: randomUUID(),
        },
        750,
      ),
    ).toMatchObject({ status: 'accepted', seq: 1 })
    expect(
      f.outbound.some(
        ({ envelope }) => (envelope.payload as { action?: string }).action === 'room.space.revoke',
      ),
    ).toBe(false)
  })

  it('keeps deleting the Space while a managed child host is unreachable and falls back to the lease', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    const { childHost, jointView } = await jointChild(f)
    f.partition((from, to) => from === f.hostId && to === childHost)
    expect(await f.action('space.delete', {})).toMatchObject({ status: 'accepted' })
    // Deletion is not blocked by the unreachable child host.
    expect(jointView(f.alice)).toBeDefined()
    f.advance(5_000) // past the retry cooldown, still partitioned
    await f.host.rooms.retryPendingJoins()
    expect(jointView(f.alice)).toBeDefined()
    f.advance(60_000) // beyond the Space's own lease window: stop retrying
    await f.host.rooms.retryPendingJoins()
    f.partition()
    // The 60-second grant lease lapsed on the child host as the fallback.
    expect(jointView(f.alice)).toBeUndefined()
    const revokes = () =>
      f.outbound.filter(
        ({ to, envelope }) =>
          to === childHost &&
          envelope.type === 'peer.room.action' &&
          (envelope.payload as { action?: string }).action === 'room.space.revoke',
      ).length
    const sent = revokes()
    await f.host.rooms.retryPendingJoins()
    expect(revokes()).toBe(sent)
  })

  it('completes an interrupted deletion on restart for same-host children and cross-host links', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
    for (const peer of [f.alice, f.bob]) {
      await f.invite(peer)
      await f.accept(peer)
    }
    expect(
      await f.action('space.room.create', { room_id: CHILD, kind: 'group', name: 'Planning' }),
    ).toMatchObject({ status: 'accepted' })
    await f.host.rooms.create({
      kind: 'group',
      room_id: CHILD,
      name: 'Planning',
      actor: ACTOR,
      parent_space: { room_id: SPACE, host_node_id: f.hostId },
    })
    const { child, childHost, jointView } = await jointChild(f)
    expect(f.peek(f.bob, CHILD)).toBeDefined()

    // Fail the child's persistence so the Space is stored deleted while the child is not.
    const hostStorage = f.storage.get(f.hostId)!
    const persist = hostStorage.set.bind(hostStorage)
    const fault = vi.spyOn(hostStorage, 'set').mockImplementation(async (key, value, options) => {
      if (key === `rooms:v1:host:${CHILD}`) throw new Error('child write unavailable')
      return persist(key, value, options)
    })
    try {
      expect(await f.action('space.delete', {})).toMatchObject({
        status: 'rejected',
        error_code: 'upstream_unreachable',
      })
    } finally {
      fault.mockRestore()
    }
    expect(f.peek(f.bob, CHILD)).toBeDefined()

    const restored = f.connect(f.host.identity)
    await restored.rooms.hydrate()
    // The restart completed the same-host cascade…
    expect(f.peek(f.bob, CHILD)).toBeUndefined()
    expect((await restored.rooms.listHosted()).map((room) => room.room_id)).toEqual([])
    // …and re-sent the pending cross-host unbind.
    expect(jointView(f.alice)).toBeUndefined()
    expect((await child.rooms.listHosted()).map((room) => room.room_id)).toEqual(['joint'])
    expect(await child.rooms.authorizeActor('joint', f.id(f.alice), ACTOR)).toBe(false)
    expect(f.id(child)).toBe(childHost)
  })

  it('revokes pending invitations when a plain room loses its last member', async () => {
    const f = await fixture()
    await f.host.rooms.create({ kind: 'group', room_id: 'plain', name: 'Plain', actor: ACTOR })
    expect(await f.invite(f.alice, 'plain')).toMatchObject({ status: 'accepted' })
    const ticket = f.alice.rooms
      .peekInvites(ACTOR)
      .find((entry) => entry.ticket.room_id === 'plain')!.ticket
    expect(await f.action('room.delete', {}, 'plain')).toMatchObject({ status: 'accepted' })
    // The response can no longer be confirmed by the deleted room, so nobody joins.
    expect(await f.alice.rooms.respondInvite(ticket.invite_id, ACTOR, 'accept', 750)).toMatchObject(
      { status: 'pending_join' },
    )
    expect(f.alice.rooms.peek('plain', f.hostId, ACTOR)).toBeUndefined()
  })
})
