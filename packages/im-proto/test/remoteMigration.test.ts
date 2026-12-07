import { expect, it, vi } from 'vitest'
import { roomRelayScope, roomAllowsMultiHop } from '../src/node/roomRelay.js'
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
  const destinationStorage = new MemoryStorage()
  const ownerStorage = new MemoryStorage()
  const notifications: Array<{ node: string; type: string; details?: Record<string, unknown> }> = []
  const route = {
    destinationPaired: true,
    holdAck: false,
    failDestinationSnapshot: false,
    failOwnerMigrationNotice: false,
    holdImport: false,
    failImport: false,
    holdRejection: false,
    ownerOffline: false,
  }
  const sent: Array<{ target: string; envelope: PeerEnvelope }> = []
  const heldAcks: PeerEnvelope[] = []
  let now = Date.now()
  async function open(identity: ImNodeIdentity, storage = new MemoryStorage()) {
    const service = new RoomService({
      identity,
      storage,
      now: () => now,
      events: {
        publish: async (event) => {
          notifications.push({ ...event, node: identity.node_id })
        },
      },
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
    if (route.ownerOffline && target === owner!.node_id) return
    if (
      route.failOwnerMigrationNotice &&
      identity === source &&
      target === owner!.node_id &&
      type === 'peer.room.migrated' &&
      (payload as { sync_id?: unknown }).sync_id === undefined
    )
      throw new Error('owner migration notice delivery unavailable')
    if (
      route.failDestinationSnapshot &&
      identity === destination &&
      type === 'peer.room.event' &&
      (payload as { view?: unknown }).view
    )
      throw new Error('member snapshot delivery unavailable')
    if (
      route.holdRejection &&
      type === 'peer.room.action_ack' &&
      (payload as { result?: { migration_rejection?: unknown } }).result?.migration_rejection
    )
      return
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
  const ownerRooms = await open(owner!, ownerStorage)
  const sourceRooms = await open(source!, sourceStorage)
  const destinationRooms = await open(destination!, destinationStorage)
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
    notifications,
    destinationStorage,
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
    sourceStorage,
    reopenSource: () => open(source!, sourceStorage),
    reopenDestination: () => open(destination!, destinationStorage),
    reopenOwner: () => open(owner!, ownerStorage),
    destinationIdentity: publicImIdentity(destination!),
    sendDestination: (target: string, type: PeerEventType, payload: unknown) =>
      send(destination!, target, type, payload),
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

it('notifies other members when the Owner push fails and lets the Owner recover by sync', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  await f.join(f.memberRooms, f.ids.member)
  await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'Before cutover')
  f.route.failOwnerMigrationNotice = true

  expect(await f.request()).toMatchObject({ result: { migration_status: 'migrated' } })
  await expect
    .poll(() => f.memberRooms.peek(newRoomId, f.ids.destination, 'default'))
    .toMatchObject({ messages: [{ seq: 1, content: 'Before cutover' }] })
  expect(f.ownerRooms.peek(oldRoomId, f.ids.source, 'default')?.role).toBe('owner')
  expect(await f.ownerRooms.sync(oldRoomId, f.ids.source, 'default')).toMatchObject({
    status: 'accepted',
    room_id: newRoomId,
    host_node_id: f.ids.destination,
  })
  expect(f.ownerRooms.peek(oldRoomId, f.ids.source, 'default')).toBeUndefined()
})

it('keeps the source writable when saving the migration intent fails', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  vi.spyOn(f.sourceStorage, 'set').mockRejectedValueOnce(new Error('storage unavailable'))

  expect(await f.request()).toMatchObject({
    status: 'rejected',
    error_code: 'upstream_unreachable',
  })
  expect(f.imports()).toHaveLength(0)
  expect(
    await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'After the failed write'),
  ).toMatchObject({
    status: 'accepted',
    seq: 1,
  })
  expect(await f.request()).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'migrated' },
  })
  await expect
    .poll(() => f.ownerRooms.peek(newRoomId, f.ids.destination, 'default'))
    .toMatchObject({
      messages: [{ content: 'After the failed write', seq: 1 }],
    })
})

it('keeps a pending cutover retryable when saving a destination ACK fails', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  f.route.holdAck = true
  expect(await f.request()).toMatchObject({ result: { migration_status: 'pending' } })
  vi.spyOn(f.sourceStorage, 'set').mockRejectedValueOnce(new Error('storage unavailable'))
  await f.sourceRooms.receive(f.heldAcks[0]!)

  expect((await f.sourceRooms.listHosted())[0]?.migration).toBeUndefined()
  expect(f.sent.some(({ envelope }) => envelope.type === 'peer.room.migrated')).toBe(false)
  expect(
    await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'During the pending cutover'),
  ).toMatchObject({
    status: 'rejected',
    error_code: 'migration_pending',
  })
  f.route.holdAck = false
  expect(await f.request()).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'migrated' },
  })
  expect(f.imports()).toHaveLength(2)
  expect(f.imports()[1]?.envelope.payload).toMatchObject({
    params: (f.imports()[0]!.envelope.payload as { params: unknown }).params,
  })
  const restarted = await f.reopenSource()
  expect((await restarted.listHosted())[0]?.migration).toEqual({
    new_host_node_id: f.ids.destination,
    new_room_id: newRoomId,
  })
})

it('acknowledges an import retry after restart even when member snapshots cannot be sent', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  await f.join(f.destinationRooms, f.ids.destination)
  expect(await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'Before cutover')).toMatchObject({
    status: 'accepted',
    seq: 1,
  })
  f.route.holdAck = true
  expect(await f.request()).toMatchObject({ result: { migration_status: 'pending' } })
  expect(f.heldAcks).toHaveLength(1)
  expect(
    await f.post(f.destinationRooms, f.ids.destination, newRoomId, 'After import'),
  ).toMatchObject({ status: 'accepted', seq: 2 })

  const destination = await f.reopenDestination()
  f.route.holdAck = false
  f.route.failDestinationSnapshot = true
  expect(await f.request()).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'migrated' },
  })
  expect(f.imports()).toHaveLength(2)
  const history = {
    messages: [
      { seq: 1, content: 'Before cutover' },
      { seq: 2, content: 'After import' },
    ],
  }
  expect(destination.peek(newRoomId, f.ids.destination, 'default')).toMatchObject(history)
  await expect
    .poll(() => f.ownerRooms.peek(newRoomId, f.ids.destination, 'default'))
    .toMatchObject(history)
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

it.each([true, false])(
  'preserves external Space links during a single-room migration (child at destination: %s)',
  async (childAtDestination) => {
    const f = await fixture()
    const space = 'linked-space'
    const child = 'external-child'
    const childHost = childAtDestination ? f.ids.destination : f.ids.member
    await f.create(space, 'space')
    await f.create(child, 'group', childHost)
    const link = { room_id: child, host_node_id: childHost, kind: 'group', name: child }
    expect(
      await f.ownerRooms.action(
        {
          room_id: space,
          host_node_id: f.ids.source,
          actor: 'default',
          action: 'space.room.attach',
          params: link,
        },
        500,
      ),
    ).toMatchObject({ status: 'accepted' })
    const childRooms = childAtDestination ? f.destinationRooms : f.memberRooms
    const hostedChild = await childRooms.listHosted()
    expect(f.ownerRooms.peek(space, f.ids.source, 'default')?.visible_rooms).toMatchObject([link])

    f.route.holdAck = !childAtDestination
    const result = await f.request({ room: space })
    if (childAtDestination) {
      expect(result).toMatchObject({
        status: 'rejected',
        error_code: 'migration_requires_space_topology',
      })
      expect(f.imports()).toHaveLength(0)
      expect(
        await f.ownerRooms.action(
          {
            room_id: space,
            host_node_id: f.ids.source,
            actor: 'default',
            action: 'space.tag.create',
            params: { tag_id: 'after-migration-refusal', name: 'Still writable' },
          },
          500,
        ),
      ).toMatchObject({ status: 'accepted' })
      expect(f.ownerRooms.peek(space, f.ids.source, 'default')?.visible_rooms).toMatchObject([link])
    } else {
      expect(result).toMatchObject({ status: 'accepted', result: { migration_status: 'pending' } })
      expect(f.imports()).toHaveLength(1)
      expect(f.heldAcks).toHaveLength(1)
      const [source, destination] = await Promise.all([f.reopenSource(), f.reopenDestination()])
      expect(
        await f.post(f.ownerRooms, f.ids.source, space, 'While awaiting confirmation'),
      ).toMatchObject({ status: 'rejected', error_code: 'migration_pending' })
      expect(await destination.listHosted()).toMatchObject([{ room_id: newRoomId }])
      f.route.holdAck = false
      expect(await f.request({ room: space })).toMatchObject({
        status: 'accepted',
        result: { migration_status: 'migrated' },
      })
      expect(f.imports()).toHaveLength(2)
      expect(f.imports()[1]?.envelope.payload).toMatchObject({
        params: (f.imports()[0]?.envelope.payload as { params: unknown }).params,
      })
      expect(await source.listHosted()).toMatchObject([
        {
          room_id: space,
          migration: { new_room_id: newRoomId, new_host_node_id: f.ids.destination },
        },
      ])
      expect(await destination.listHosted()).toMatchObject([{ room_id: newRoomId }])
      await expect
        .poll(() => f.ownerRooms.peek(newRoomId, f.ids.destination, 'default'))
        .toMatchObject({ visible_rooms: [link] })
    }
    expect(await childRooms.listHosted()).toEqual(hostedChild)
  },
)

it('reports a definitive collision and permits a fresh, authenticated migration', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  await f.destinationRooms.create({
    room_id: newRoomId,
    name: 'Existing room',
    actor: 'default',
    kind: 'group',
  })
  expect(await f.request()).toMatchObject({
    status: 'rejected',
    error_code: 'migration_destination_conflict',
  })
  expect(f.notifications.filter(({ type }) => type === 'room.migration_rejected')).toMatchObject([
    {
      node: f.ids.owner,
      details: { error_code: 'migration_destination_conflict', new_room_id: newRoomId },
    },
  ])
  expect(await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'Writes resumed')).toMatchObject({
    seq: 1,
  })
  const params = { new_room_id: 'fresh-room', new_host_node_id: f.ids.destination }
  expect(await f.request({ params })).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'migrated' },
  })
  expect((await f.sourceRooms.listHosted())[0]?.migration?.new_room_id).toBe(params.new_room_id)
})

it('persists a no-import decision, restores an offline Owner notice, and ignores invalid and stale receipts', async () => {
  const f = await fixture()
  await f.create(oldRoomId)
  await f.join(f.memberRooms, f.ids.member)
  await f.destinationRooms.create({
    room_id: newRoomId,
    name: 'Existing room',
    actor: 'default',
    kind: 'group',
  })
  f.route.holdRejection = true
  expect(await f.request()).toMatchObject({
    status: 'accepted',
    result: { migration_status: 'pending' },
  })
  expect(await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'Ambiguous collision')).toMatchObject({
    error_code: 'migration_pending',
  })
  const findReceipt = () =>
    f.sent.findLast(
      ({ envelope }) =>
        envelope.type === 'peer.room.action_ack' &&
        (envelope.payload as { result?: { migration_rejection?: unknown } }).result
          ?.migration_rejection,
    )!.envelope
  const receipt = findReceipt().payload as {
    result: {
      old_room_id: string
      migration_rejection: {
        migration_signature: string
        migration_version: number
        new_room_id: string
      }
    }
  }
  expect(
    roomAllowsMultiHop(
      roomRelayScope('peer.room.action_ack', receipt, f.ids.destination, [f.ids.source]),
      (room, host) => (room === oldRoomId && host === f.ids.source ? false : undefined),
    ),
  ).toBe(false)
  f.route.holdRejection = false
  await f.sendMember(f.ids.source, 'peer.room.action_ack', receipt)
  await f.sendDestination(f.ids.source, 'peer.room.action_ack', {
    ...receipt,
    result: {
      ...receipt.result,
      migration_rejection: { ...receipt.result.migration_rejection, migration_version: 2 },
    },
  })
  expect(await f.post(f.ownerRooms, f.ids.source, oldRoomId, 'Still frozen')).toMatchObject({
    error_code: 'migration_pending',
  })
  await f.destinationStorage.delete(`rooms:v1:host:${newRoomId}`)
  const destination = await f.reopenDestination()
  const source = await f.reopenSource()
  f.route.ownerOffline = true
  await destination.receive(f.imports()[0]!.envelope)
  expect(await destination.listHosted()).toEqual([])
  f.route.ownerOffline = false
  const owner = await f.reopenOwner()
  expect(await owner.sync(oldRoomId, f.ids.source, 'default')).toMatchObject({ status: 'accepted' })
  expect(await f.post(owner, f.ids.source, oldRoomId, 'Restart recovered')).toMatchObject({
    seq: 1,
  })
  const rejected = () => f.notifications.filter(({ type }) => type === 'room.migration_rejected')
  expect(rejected()).toMatchObject([
    {
      node: f.ids.owner,
      details: { migration_signature: receipt.result.migration_rejection.migration_signature },
    },
  ])
  expect(
    f.memberRooms.peek(oldRoomId, f.ids.source, 'default')?.migration_rejection,
  ).toBeUndefined()
  expect(await f.request({ requester: owner })).toMatchObject({
    error_code: 'migration_destination_conflict',
  })
  f.route.holdAck = true
  const params = { new_room_id: 'fresh-room', new_host_node_id: f.ids.destination }
  expect(await f.request({ requester: owner, params })).toMatchObject({
    result: { migration_status: 'pending' },
  })
  expect(await source.receive(findReceipt())).toBe(false)
  await f.sendDestination(f.ids.source, 'peer.room.migration_ack', {
    old_room_id: oldRoomId,
    new_room_id: params.new_room_id,
    migration_version: 1,
    connected_mode: 'direct',
  })
  expect((await source.listHosted())[0]?.migration).toBeUndefined()
  expect(await source.receive(f.heldAcks[0]!)).toBe(true)
  expect(await source.receive(findReceipt())).toBe(false)
  expect((await source.listHosted())[0]?.migration?.new_room_id).toBe(params.new_room_id)
  await f.reopenOwner()
  expect(rejected()).toHaveLength(1)
})

it('returns the exact collision code to a local Owner and resumes writes', async () => {
  const f = await fixture()
  await f.sourceRooms.create({
    room_id: oldRoomId,
    name: 'Local room',
    actor: 'default',
    kind: 'group',
  })
  await f.destinationRooms.create({
    room_id: newRoomId,
    name: 'Existing room',
    actor: 'default',
    kind: 'group',
  })
  await expect(
    f.sourceRooms.migrate(
      oldRoomId,
      'default',
      newRoomId,
      f.destinationIdentity,
      [hostEndpoint],
      true,
    ),
  ).rejects.toMatchObject({ code: 'migration_destination_conflict' })
  expect(await f.post(f.sourceRooms, f.ids.source, oldRoomId, 'Writes resumed')).toMatchObject({
    seq: 1,
  })
  expect(f.notifications.filter(({ type }) => type === 'room.migration_rejected')).toMatchObject([
    { node: f.ids.source, details: { error_code: 'migration_destination_conflict' } },
  ])
})
