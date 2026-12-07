import { expect, it } from 'vitest'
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

const actors = ['default', 'another']
const capabilities = { host: true, participant: true, relay: true }
const oldRoomId = 'remote-owned-room'
const newRoomId = 'moved-room'
const hostEndpoint = 'https://next.example.com/a2a'

async function fixture() {
  const [owner, source, destination, member] = await Promise.all(
    Array.from({ length: 4 }, () => createImNodeIdentity({ actors, capabilities })),
  )
  const services = new Map<string, RoomService>()
  const sourceStorage = new MemoryStorage()
  const route = {
    destinationPaired: true,
    holdAck: false,
    holdImport: false,
    failImport: false,
  }
  const sent: Array<{ target: string; envelope: PeerEnvelope }> = []
  const heldAcks: PeerEnvelope[] = []
  let now = Date.now()
  async function open(identity: ImNodeIdentity, storage = new MemoryStorage()) {
    const service = new RoomService({
      identity,
      storage,
      now: () => now,
      resolvePeer: async (node) => {
        const peer = [owner!, source!, destination!, member!].find((p) => p.node_id === node)
        return peer && publicImIdentity(peer)
      },
      resolveMigrationDestination: async (node) =>
        identity === source && node === destination!.node_id && route.destinationPaired
          ? {
              identity: publicImIdentity(destination!),
              endpoints: [hostEndpoint],
              relayAvailable: true,
            }
          : undefined,
      sendEvent: async (targets, type, payload) => {
        for (const target of targets) await send(identity, target, type, payload)
        return { event_id: createPeerEventId(), status: 'sent' }
      },
    })
    services.set(identity.node_id, service)
    await service.hydrate()
    return service
  }
  async function send(
    identity: ImNodeIdentity,
    target: string,
    type: PeerEventType,
    payload: unknown,
  ) {
    const envelope = validatePeerEnvelope(
      await signEnvelope(
        {
          protocol_version: 1,
          from_node_id: identity.node_id,
          event_id: createPeerEventId(),
          timestamp: new Date(now).toISOString(),
          type,
          payload: JSON.parse(JSON.stringify(payload)),
        },
        identity,
      ),
    )
    expect(await verifyEnvelope(envelope, publicImIdentity(identity), { nowMs: now })).toBe(true)
    sent.push({ target, envelope })
    if (route.holdAck && type === 'peer.room.migration_ack') {
      heldAcks.push(envelope)
      return
    }
    if (
      type === 'peer.room.action' &&
      (payload as { action: string }).action === 'room.migration.import'
    ) {
      if (route.failImport) throw new Error('transport unavailable')
      if (route.holdImport) return
    }
    await services.get(target)!.receive(envelope)
  }
  const ownerRooms = await open(owner!)
  const sourceRooms = await open(source!, sourceStorage)
  const destinationRooms = await open(destination!)
  const memberRooms = await open(member!)
  const create = (
    id: string,
    kind: 'group' | 'space' = 'group',
    host = source!.node_id,
    actor = 'default',
  ) =>
    ownerRooms.createOnRemote(
      {
        room_id: id,
        name: 'Remote migration',
        kind,
        actor,
        host_node_id: host,
      },
      500,
    )
  const request = (
    options: {
      requester?: RoomService
      actor?: string
      room?: string
      params?: Record<string, unknown>
    } = {},
  ) =>
    (options.requester ?? ownerRooms).action(
      {
        host_node_id: source!.node_id,
        room_id: options.room ?? oldRoomId,
        actor: options.actor ?? 'default',
        action: 'room.migrate',
        params: options.params ?? {
          new_room_id: newRoomId,
          new_host_node_id: destination!.node_id,
        },
      },
      500,
    )
  const post = (rooms: RoomService, host: string, room: string, content: string) =>
    rooms.post(
      {
        host_node_id: host,
        room_id: room,
        speaker_actor: 'default',
        speaker_name: 'Author',
        content,
      },
      500,
    )
  async function join(service: RoomService, node: string, actor = 'default') {
    await ownerRooms.issueInvite(
      {
        room_id: oldRoomId,
        host_node_id: source!.node_id,
        actor: 'default',
        target_node_id: node,
        target_actor: actor,
      },
      500,
    )
    const invite = service.peekInvites(actor)[0]!
    expect(
      await service.respondInvite(invite.ticket.invite_id, actor, 'accept', 500),
    ).toMatchObject({ status: 'joined' })
  }
  const imports = () =>
    sent.filter(
      ({ envelope }) =>
        envelope.type === 'peer.room.action' &&
        (envelope.payload as { action: string }).action === 'room.migration.import',
    )
  return {
    ids: {
      owner: owner!.node_id,
      source: source!.node_id,
      destination: destination!.node_id,
      member: member!.node_id,
    },
    ownerRooms,
    sourceRooms,
    destinationRooms,
    memberRooms,
    route,
    sent,
    heldAcks,
    setNow: (value: number) => {
      now = value
    },
    create,
    request,
    post,
    join,
    imports,
    reopenSource: () => open(source!, sourceStorage),
    sendMember: (target: string, type: PeerEventType, payload: unknown) =>
      send(member!, target, type, payload),
  }
}

it('cuts over after a destination ACK and preserves ownership and source-node membership', async () => {
  const f = await fixture()
  expect(await f.create(oldRoomId)).toMatchObject({ status: 'accepted' })
  await f.join(f.sourceRooms, f.ids.source)
  await f.join(f.memberRooms, f.ids.member)
  expect(
    await f.post(f.sourceRooms, f.ids.source, oldRoomId, 'From the source Host'),
  ).toMatchObject({ seq: 1 })
  expect(
    await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'From the remote Owner'),
  ).toMatchObject({ seq: 2 })
  f.route.holdAck = true
  const pending = {
    status: 'accepted',
    result: {
      migration_status: 'pending',
      new_room_id: newRoomId,
      new_host_node_id: f.ids.destination,
    },
  }
  expect(await f.request()).toMatchObject(pending)
  expect((await f.sourceRooms.listHosted())[0]?.migration).toBeUndefined()
  expect(f.sent.some(({ envelope }) => envelope.type === 'peer.room.migrated')).toBe(false)
  expect(f.ownerRooms.peek(oldRoomId, f.ids.source, 'default')?.role).toBe('owner')
  expect(await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'During migration')).toMatchObject({
    error_code: 'migration_pending',
  })
  const ack = f.heldAcks[0]!
  await f.sendMember(f.ids.source, 'peer.room.migration_ack', ack.payload)
  expect((await f.sourceRooms.listHosted())[0]?.migration).toBeUndefined()
  f.route.destinationPaired = false
  await f.sourceRooms.receive(ack)
  expect((await f.sourceRooms.listHosted())[0]?.migration).toBeUndefined()
  f.route.destinationPaired = true
  await Promise.all([f.sourceRooms.receive(ack), f.sourceRooms.receive(ack)])
  expect((await f.sourceRooms.listHosted())[0]?.migration).toEqual({
    new_host_node_id: f.ids.destination,
    new_room_id: newRoomId,
  })
  expect(f.sent.filter(({ envelope }) => envelope.type === 'peer.room.migrated')).toHaveLength(2)
  await expect
    .poll(() => f.ownerRooms.peek(newRoomId, f.ids.destination, 'default'))
    .toMatchObject({
      owner_member_id: `default@${f.ids.owner}`,
      role: 'owner',
      messages: [
        { content: 'From the source Host', speaker_node_id: f.ids.source },
        { content: 'From the remote Owner', speaker_node_id: f.ids.owner },
      ],
    })
  await expect
    .poll(() => f.sourceRooms.peek(newRoomId, f.ids.destination, 'default'))
    .toMatchObject({ role: 'member' })
  expect(f.ownerRooms.peek(oldRoomId, f.ids.source, 'default')).toBeUndefined()
  expect(await f.request()).toMatchObject({
    ...pending,
    result: { ...pending.result, migration_status: 'migrated' },
  })
  expect(f.imports()).toHaveLength(1)
  expect(await f.post(f.ownerRooms, f.ids.destination, newRoomId, 'After migration')).toMatchObject(
    { seq: 3 },
  )
})

it('resends the same signed intent after transport failure and Host restart', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  f.route.failImport = true
  expect(await f.request()).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'pending' },
  })
  const firstImport = f.imports()[0]!.envelope.payload
  const restarted = await f.reopenSource()
  expect((await restarted.listHosted())[0]?.migration).toBeUndefined()
  expect(
    await f.request({ params: { new_host_node_id: f.ids.destination, new_room_id: 'other-room' } }),
  ).toMatchObject({ status: 'rejected', error_code: 'migration_pending' })
  f.route.destinationPaired = false
  expect(await f.request()).toMatchObject({
    status: 'rejected',
    error_code: 'untrusted_migration_host',
  })
  expect(f.imports()).toHaveLength(1)
  f.route.destinationPaired = true
  f.route.failImport = false
  const results = await Promise.all([f.request(), f.request()])
  expect(results.every((result) => result.status === 'accepted')).toBe(true)
  expect(
    results.some(
      (result) => (result.result as { migration_status: string }).migration_status === 'migrated',
    ),
  ).toBe(true)
  expect(f.imports()).toHaveLength(2)
  const resend = f.imports()[1]!.envelope.payload as { params: unknown }
  expect(resend.params).toEqual((firstImport as { params: unknown }).params)
  expect(f.destinationRooms.peek(newRoomId, f.ids.destination, 'default')).toBeUndefined()
})

it('accepts the remote Owner node itself as the destination without adding another actor', async () => {
  const f = await fixture()
  const room = 'owner-is-destination'
  expect(
    await f.destinationRooms.createOnRemote(
      {
        host_node_id: f.ids.source,
        room_id: room,
        actor: 'another',
        kind: 'group',
        name: 'Move to self',
      },
      500,
    ),
  ).toMatchObject({ status: 'accepted' })
  expect(await f.request({ requester: f.destinationRooms, actor: 'another', room })).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'migrated' },
  })
  expect(f.destinationRooms.peek(newRoomId, f.ids.destination, 'another')).toMatchObject({
    role: 'owner',
    owner_member_id: `another@${f.ids.destination}`,
  })
  expect(f.destinationRooms.peek(newRoomId, f.ids.destination, 'default')).toBeUndefined()
  expect(f.destinationRooms.peek(room, f.ids.source, 'another')).toBeUndefined()
})

it('requires the current Owner node and actor, validates the target, and requires explicit Host pairing', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  await f.join(f.memberRooms, f.ids.member)
  expect(await f.request({ requester: f.memberRooms })).toMatchObject({
    status: 'rejected',
    error_code: 'forbidden',
  })
  expect(await f.request({ actor: 'another' })).toMatchObject({
    status: 'rejected',
    error_code: 'not_room_member',
  })
  expect(
    await f.request({
      params: { new_room_id: 'invalid/room', new_host_node_id: f.ids.destination },
    }),
  ).toMatchObject({ status: 'rejected', error_code: 'invalid_room_id' })
  expect(
    await f.request({ params: { new_room_id: newRoomId, new_host_node_id: 'x' } }),
  ).toMatchObject({ status: 'rejected', error_code: 'invalid_node_id' })
  expect(
    await f.request({ params: { new_room_id: newRoomId, new_host_node_id: f.ids.source } }),
  ).toMatchObject({ status: 'rejected', error_code: 'wrong_migration_target' })
  expect(
    await f.request({
      params: {
        new_room_id: newRoomId,
        new_host_node_id: f.ids.destination,
        new_host_endpoints: ['https://unexpected.example'],
      },
    }),
  ).toMatchObject({ status: 'rejected', error_code: 'invalid_params' })
  f.route.destinationPaired = false
  expect(await f.request()).toMatchObject({
    status: 'rejected',
    error_code: 'untrusted_migration_host',
  })
  expect(f.imports()).toHaveLength(0)
  const deadline = await f.sourceRooms.retire(oldRoomId)
  f.setNow(deadline)
  f.route.destinationPaired = true
  expect(await f.request()).toMatchObject({ status: 'rejected', error_code: 'room_archived' })
  expect(f.imports()).toHaveLength(0)
})

it('serializes pending migrations against same-Host Space attachment', async () => {
  const f = await fixture()
  const space = 'owned-space'
  await f.create(space, 'space')
  await f.create(oldRoomId)
  const attach = (roomId: string) =>
    f.ownerRooms.action(
      {
        host_node_id: f.ids.source,
        room_id: space,
        actor: 'default',
        action: 'space.room.attach',
        params: { room_id: roomId, kind: 'group', name: roomId },
      },
      500,
    )
  f.route.holdImport = true
  expect(await f.request()).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'pending' },
  })
  expect(await attach(oldRoomId)).toMatchObject({
    status: 'rejected',
    error_code: 'migration_pending',
  })
  expect(f.ownerRooms.peek(space, f.ids.source, 'default')?.visible_rooms).toHaveLength(0)
  const child = 'attached-child'
  await f.create(child)
  expect(await attach(child)).toMatchObject({ status: 'accepted' })
  for (const room of [child, space]) {
    expect(await f.request({ room })).toMatchObject({
      status: 'rejected',
      error_code: 'migration_requires_space_topology',
    })
  }
  expect(f.imports()).toHaveLength(1)
})
