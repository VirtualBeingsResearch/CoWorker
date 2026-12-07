import { randomUUID } from 'node:crypto'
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
  type PeerEnvelope,
  type PeerEventType,
} from '../src/wire/index.js'

const actor = 'default'
const room = 'migration-test'
const capabilities = { host: true, participant: true, relay: false }

it('recovers a signed cutover for a previously offline member and catches up before retiring the old view', async () => {
  const [old, next, participant, stranger] = await Promise.all(
    [0, 1, 2, 3].map(() => createImNodeIdentity({ actors: [actor], capabilities })),
  )
  const oldId = old!.node_id
  const nextId = next!.node_id
  const participantId = participant!.node_id
  const strangerId = stranger!.node_id
  const oldKey = `${oldId}/${room}/${actor}`
  const participantStorage = new MemoryStorage()
  const oldStorage = new MemoryStorage()
  const services = new Map<string, RoomService>()
  const sent: Array<{ to: string; envelope: PeerEnvelope }> = []
  const notifications: string[] = []
  let now = Date.now()
  let receivePush = true
  let pairedWithDestination = false
  let destinationOnline = false
  let destinationReplyLimit = Infinity
  let destinationResponseCount = 0
  let updatedPeers = 0
  const send = async (identity: typeof old, to: string, type: PeerEventType, payload: unknown) => {
    const envelope = validatePeerEnvelope(
      await signEnvelope(
        {
          protocol_version: 1,
          from_node_id: identity!.node_id,
          event_id: createPeerEventId(),
          timestamp: new Date(now).toISOString(),
          type,
          payload: JSON.parse(JSON.stringify(payload)),
        },
        identity!,
      ),
    )
    expect(await verifyEnvelope(envelope, publicImIdentity(identity!), { nowMs: now })).toBe(true)
    sent.push({ to, envelope })
    if (to === participantId && type === 'peer.room.migrated' && !receivePush) return
    if (envelope.from_node_id === participantId && to === nextId && !destinationOnline)
      throw new Error('offline fixture')
    if (
      to === participantId &&
      envelope.from_node_id === nextId &&
      type === 'peer.room.sync_response'
    ) {
      destinationResponseCount++
      if (destinationResponseCount > destinationReplyLimit) return
    }
    await services.get(to)!.receive(envelope)
  }
  async function open(identity: typeof old, storage = new MemoryStorage()) {
    const rooms = new RoomService({
      identity: identity!,
      storage,
      now: () => now,
      sendEvent: async (targets, type, payload) => {
        for (const target of targets) await send(identity, target, type, payload)
        return { event_id: randomUUID(), status: 'sent' }
      },
      resolvePeer: async (id) => {
        if (identity === participant && id === nextId && !pairedWithDestination) return undefined
        const peer = [old, next, participant, stranger].find((entry) => entry!.node_id === id)
        return peer && publicImIdentity(peer)
      },
      rememberPeer: async () => {
        if (identity === participant) updatedPeers++
      },
      events: {
        publish(event) {
          notifications.push(event.type)
        },
      },
    })
    services.set(identity!.node_id, rooms)
    await rooms.hydrate()
    return rooms
  }

  const source = await open(old, oldStorage)
  const destination = await open(next)
  let member = await open(participant, participantStorage)
  await open(stranger)
  const post = (service: RoomService, host: string, content: string) =>
    service.post(
      {
        room_id: room,
        host_node_id: host,
        speaker_actor: actor,
        speaker_name: 'Test',
        content,
        mentions: [],
        attachments: [],
      },
      750,
    )
  await source.create({ kind: 'group', room_id: room, actor, name: 'Migration' })
  await source.issueInvite(
    {
      room_id: room,
      host_node_id: oldId,
      actor,
      target_node_id: participantId,
      target_actor: actor,
    },
    750,
  )
  const ticket = member.peekInvites(actor)[0]!.ticket
  expect(await member.respondInvite(ticket.invite_id, actor, 'accept', 750)).toMatchObject({
    status: 'joined',
  })
  expect(await post(source, oldId, 'Before cutover')).toMatchObject({ seq: 1 })
  const oldSnapshot = member.peek(room, oldId, actor)!
  const peersBeforeCutover = updatedPeers

  // Keep the room ID unchanged, with only the signed host identity changing.
  receivePush = false
  const notice = await source.migrate(room, actor, room, publicImIdentity(next!), [], true)
  const route = { oldHostNodeId: oldId, newHostNodeId: nextId }
  expect(source.migrationRelayRoute(room, participantId, nextId)).toEqual(route)
  expect(destination.migrationRelayRoute(room, nextId, participantId)).toEqual(route)
  expect(source.migrationRelayRoute(room, strangerId, nextId)).toBeUndefined()
  expect(source.migrationRelayRoute('other-room', participantId, nextId)).toBeUndefined()
  expect(member.migrationRelayRoute(room, participantId, nextId)).toBeUndefined()
  expect(destination.peek(room, nextId, actor)?.messages).toHaveLength(1)
  expect(source.peek(room, oldId, actor)).toBeUndefined()
  const droppedPush = sent.find(
    ({ to, envelope }) => to === participantId && envelope.type === 'peer.room.migrated',
  )!
  expect(droppedPush.envelope.payload).toMatchObject({
    notice: { old_host_signature: notice.old_host_signature },
  })
  now += 3 * 24 * 60 * 60 * 1000
  receivePush = true
  sent.length = 0 // The fixture transport carries no queued events across the restart.
  await open(old, oldStorage)
  member = await open(participant, participantStorage)
  expect(await member.sync(room, oldId, actor, 750)).toMatchObject({
    status: 'rejected',
    error_code: 'unknown_new_host',
  })
  expect(member.peek(room, oldId, actor)).toMatchObject({
    messages: [{ content: 'Before cutover' }],
  })
  expect(
    sent.find(({ to, envelope }) => to === participantId && envelope.type === 'peer.room.migrated')
      ?.envelope.payload,
  ).toMatchObject({
    notice: { old_host_signature: notice.old_host_signature, migrated_at: notice.migrated_at },
    sync_id: expect.any(String),
  })
  expect(sent.some(({ to }) => to === nextId)).toBe(false)

  await send(stranger, oldId, 'peer.room.sync_request', {
    sync_id: randomUUID(),
    room_id: room,
    host_node_id: oldId,
    actor,
    cursor: { after_seq: 0, after_event_seq: 0, room_state_version: 0 },
  })
  expect(sent.filter(({ to }) => to === strangerId).map(({ envelope }) => envelope.type)).toEqual([
    'peer.room.action_ack',
  ])
  pairedWithDestination = true
  expect(await member.sync(room, oldId, actor, 750)).toMatchObject({
    status: 'rejected',
    error_code: 'upstream_unreachable',
  })
  expect(member.peek(room, oldId, actor)).toBeDefined()
  expect(member.peek(room, nextId, actor)).toBeUndefined()

  destinationOnline = true
  for (let seq = 2; seq <= 103; seq++) {
    expect(await post(destination, nextId, `After cutover ${seq}`)).toMatchObject({ seq })
  }
  destinationReplyLimit = 1
  expect(await member.sync(room, oldId, actor, 2500)).toMatchObject({
    status: 'rejected',
    error_code: 'upstream_unreachable',
  })
  expect(member.peek(room, oldId, actor)).toBeDefined()
  expect(member.peek(room, nextId, actor)).toBeUndefined()
  destinationReplyLimit = Infinity
  expect(await member.sync(room, oldId, actor, 750)).toMatchObject({
    status: 'accepted',
    room_id: room,
    host_node_id: nextId,
  })
  expect(member.peek(room, oldId, actor)).toBeUndefined()
  expect(member.migrationRelayRoute(room, participantId, nextId)).toEqual(route)
  const newView = member.peek(room, nextId, actor)!
  expect(newView.sync_after_seq).toBe(103)
  expect(newView.messages.map((message) => message.seq)).toEqual(
    Array.from({ length: 103 }, (_, i) => i + 1),
  )
  expect(updatedPeers).toBe(peersBeforeCutover)
  expect(notifications.filter((type) => type === 'room.migrated')).toHaveLength(1)

  // Simulate an old snapshot surviving a crash between the tombstone write and deletion.
  await participantStorage.set(`rooms:v1:view:${oldKey}`, oldSnapshot)
  member = await open(participant, participantStorage)
  await send(old, participantId, 'peer.room.migrated', droppedPush.envelope.payload)
  await send(old, participantId, 'peer.room.event', {
    room_id: room,
    event_type: 'member_changed',
    event_seq: 1,
    actor,
    view: oldSnapshot,
  })
  expect(member.peek(room, oldId, actor)).toBeUndefined()
  expect(member.peek(room, nextId, actor)?.messages).toHaveLength(103)
  expect(notifications.filter((type) => type === 'room.migrated')).toHaveLength(1)
}, 10000)
