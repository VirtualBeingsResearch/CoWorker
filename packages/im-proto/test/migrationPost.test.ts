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
  type ImNodeIdentity,
  type PeerEnvelope,
  type PeerEventType,
  type PeerRoomPostPayload,
} from '../src/wire/index.js'

const actor = 'default'
const room = 'room-redirect'

it('redirects a stale text post once and keeps its client ID through retries and restart', async () => {
  const identity = () =>
    createImNodeIdentity({
      actors: [actor],
      capabilities: { host: true, participant: true, relay: false },
    })
  const old = await identity()
  const target = await identity()
  const later = await identity()
  const sender = await identity()
  const stranger = await identity()
  const nodes = [old, target, later, sender, stranger]
  const { node_id: oldId } = old
  const { node_id: targetId } = target
  const { node_id: laterId } = later
  const { node_id: senderId } = sender
  let now = Date.now()
  const services = new Map<string, RoomService>()
  const sent: { to: string; envelope: PeerEnvelope }[] = []
  const senderStorage = new MemoryStorage()
  const suppressPush = true
  const droppedAcks = new Set<string>()
  const events: Record<string, unknown>[] = []
  async function send(source: ImNodeIdentity, to: string, type: PeerEventType, payload: unknown) {
    const envelope = validatePeerEnvelope(
      await signEnvelope(
        {
          protocol_version: 1,
          type,
          event_id: createPeerEventId(),
          from_node_id: source.node_id,
          timestamp: new Date(now).toISOString(),
          payload: JSON.parse(JSON.stringify(payload)),
        },
        source,
      ),
    )
    expect(await verifyEnvelope(envelope, publicImIdentity(source), { nowMs: now })).toBe(true)
    sent.push({ to, envelope })
    const p = envelope.payload as Record<string, unknown>
    if (to === senderId && suppressPush && type === 'peer.room.migrated' && !p.client_msg_id) return
    if (
      to === senderId &&
      type === 'peer.room.post_ack' &&
      droppedAcks.has(String(p.client_msg_id))
    )
      return
    await services.get(to)!.receive(envelope)
  }
  async function open(source: ImNodeIdentity, storage = new MemoryStorage()) {
    const service = new RoomService({
      identity: source,
      storage,
      now: () => now,
      sendEvent: async (targets, type, payload) => {
        for (const to of targets) await send(source, to, type, payload)
        return { event_id: randomUUID(), status: 'sent' }
      },
      resolvePeer: async (id) => {
        const node = nodes.find((peer) => peer.node_id === id)
        return node && publicImIdentity(node)
      },
      events: {
        publish(event) {
          if (source === sender && event.type === 'room.result' && event.details)
            events.push(event.details)
        },
      },
    })
    services.set(source.node_id, service)
    await service.hydrate()
    return service
  }
  const source = await open(old)
  const destination = await open(target)
  const nextDestination = await open(later)
  await open(stranger)
  let member = await open(sender, senderStorage)
  await source.create({ kind: 'group', room_id: room, name: 'Redirect', actor })
  await source.issueInvite(
    { room_id: room, host_node_id: oldId, actor, target_node_id: senderId, target_actor: actor },
    750,
  )
  expect(
    await member.respondInvite(
      member.peekInvites(actor)[0]!.ticket.invite_id,
      actor,
      'accept',
      750,
    ),
  ).toMatchObject({ status: 'joined' })
  const makePost = (id = randomUUID()): PeerRoomPostPayload => ({
    client_msg_id: id,
    room_id: room,
    host_node_id: oldId,
    speaker_actor: actor,
    speaker_name: 'Sender',
    content: 'From the old view',
    attachments: [],
    extra: { auto_generated: false },
  })
  const alreadyAccepted = makePost()
  droppedAcks.add(alreadyAccepted.client_msg_id)
  expect(await member.post(alreadyAccepted, 40)).toMatchObject({ status: 'pending' })
  expect(source.peek(room, oldId, actor)?.messages).toHaveLength(1)
  const cutover = await source.migrate(room, actor, room, publicImIdentity(target), [], false)
  droppedAcks.clear()
  now += 1100
  await member.retryPendingJoins()
  expect(events).toContainEqual(
    expect.objectContaining({
      status: 'duplicate',
      client_msg_id: alreadyAccepted.client_msg_id,
      host_node_id: oldId,
      seq: 1,
    }),
  )
  expect(member.peek(room, oldId, actor)).toBeDefined()
  expect(
    sent.some(
      ({ envelope }) =>
        envelope.type === 'peer.room.migrated' &&
        envelope.payload.client_msg_id === alreadyAccepted.client_msg_id,
    ),
  ).toBe(false)

  const unauthorized = makePost()
  await send(stranger, oldId, 'peer.room.post', unauthorized)
  expect(
    sent.find(
      ({ to, envelope }) => to === stranger.node_id && envelope.type === 'peer.room.post_ack',
    )?.envelope.payload,
  ).toMatchObject({
    client_msg_id: unauthorized.client_msg_id,
    status: 'rejected',
    error_code: 'not_room_member',
  })
  const attachment = makePost()
  expect(
    await member.post({ ...attachment, attachments: [{ file: 'old-host-only' }] }, 750),
  ).toMatchObject({ status: 'rejected', error_code: 'room_migrated' })

  const redirected = makePost()
  droppedAcks.add(redirected.client_msg_id)
  expect(await member.post(redirected, 200)).toMatchObject({ status: 'pending' })
  const stale = sent.find(
    ({ to, envelope }) =>
      to === oldId &&
      envelope.type === 'peer.room.post' &&
      envelope.payload.client_msg_id === redirected.client_msg_id,
  )
  await expect.poll(() => destination.peek(room, targetId, actor)?.messages.length).toBe(2)
  const resent = sent.find(
    ({ to, envelope }) =>
      to === targetId &&
      envelope.type === 'peer.room.post' &&
      envelope.payload.client_msg_id === redirected.client_msg_id,
  )
  expect(stale?.envelope.event_id).toBeDefined()
  expect(resent?.envelope.event_id).toBeDefined()
  expect(resent?.envelope.event_id).not.toBe(stale?.envelope.event_id)
  expect(resent?.envelope.payload).toMatchObject({
    client_msg_id: redirected.client_msg_id,
    host_node_id: targetId,
    room_id: room,
    migration_signature: cutover.old_host_signature,
  })
  expect(await senderStorage.get(`rooms:v1:pending:${redirected.client_msg_id}`)).toMatchObject({
    host: targetId,
    room,
  })
  expect(member.peek(room, oldId, actor)).toBeUndefined()
  expect(destination.peek(room, targetId, actor)?.messages).toHaveLength(2)
  member = await open(sender, senderStorage)
  droppedAcks.clear()
  now += 1100
  await member.retryPendingJoins()
  expect(events).toContainEqual(
    expect.objectContaining({
      status: 'duplicate',
      client_msg_id: redirected.client_msg_id,
      host_node_id: targetId,
      seq: 2,
    }),
  )
  expect(destination.peek(room, targetId, actor)?.messages.map((m) => m.client_msg_id)).toEqual([
    alreadyAccepted.client_msg_id,
    redirected.client_msg_id,
  ])

  // Resubmitting with the stale route follows the durable transition at most once.
  await destination.migrate(room, actor, room, publicImIdentity(later), [], false)
  const noChain = makePost()
  expect(await member.post(noChain, 750)).toMatchObject({
    status: 'rejected',
    error_code: 'room_migrated',
    host_node_id: targetId,
  })
  expect(nextDestination.peek(room, laterId, actor)?.messages).toHaveLength(2)
  expect(
    sent.some(({ to, envelope }) => to === laterId && envelope.type === 'peer.room.post'),
  ).toBe(false)
})
