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
  type PeerRoomSyncResponsePayload,
} from '../src/wire/index.js'

const actor = 'default'
const oldRoom = 'before-move'
const newRoom = 'after-move'

it('recovers via the selected paired destination using the stored proof while the old host is offline', async () => {
  const createIdentity = () =>
    createImNodeIdentity({
      actors: [actor, 'other'],
      capabilities: { host: true, participant: true, relay: false },
    })
  const [old, next, member, stranger] = await Promise.all([
    createIdentity(),
    createIdentity(),
    createIdentity(),
    createIdentity(),
  ])
  const identities = new Map(
    [old, next, member, stranger].map((node) => [node.node_id, publicImIdentity(node)]),
  )
  const explicit = new Set([old.node_id, next.node_id])
  const services = new Map<string, RoomService>()
  const sent: Array<{ to: string; envelope: PeerEnvelope }> = []
  const openedMemberStorage = new MemoryStorage()
  const destinationStorage = new MemoryStorage()
  const now = Date.now()
  let oldOffline = false
  let oldRequests = 0
  let peerChanges = 0
  let dropCatchup = false
  let editProof: ((proof: PeerRoomSyncResponsePayload) => PeerRoomSyncResponsePayload) | undefined

  const send = async (
    identity: ImNodeIdentity,
    to: string,
    type: PeerEventType,
    payload: unknown,
  ) => {
    if (oldOffline && to === old.node_id) {
      oldRequests++
      throw new Error('old host is offline')
    }
    if (identity === old && to === member.node_id && type === 'peer.room.migrated') return
    if (identity === next && to === member.node_id && type === 'peer.room.sync_response') {
      const response = payload as PeerRoomSyncResponsePayload
      if (response.migration_notice && editProof) payload = editProof(response)
      else if (!response.migration_notice && dropCatchup) return
    }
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
    sent.push({ to, envelope })
    await services.get(to)!.receive(envelope)
  }
  const open = async (identity: ImNodeIdentity, storage = new MemoryStorage()) => {
    const rooms = new RoomService({
      identity,
      storage,
      now: () => now,
      resolvePeer: async (id) => identities.get(id),
      resolveMigrationRecoveryPeer: async (id) =>
        explicit.has(id) ? identities.get(id) : undefined,
      rememberPeer: async () => {
        if (identity === member) peerChanges++
      },
      sendEvent: async (targets, type, payload) => {
        for (const to of targets) await send(identity, to, type, payload)
        return { event_id: randomUUID(), status: 'sent' }
      },
    })
    services.set(identity.node_id, rooms)
    await rooms.hydrate()
    return rooms
  }
  const source = await open(old)
  await open(next, destinationStorage)
  await open(stranger)
  const participant = await open(member, openedMemberStorage)
  await source.create({ kind: 'group', room_id: oldRoom, name: 'Migration', actor })
  await source.issueInvite(
    {
      room_id: oldRoom,
      host_node_id: old.node_id,
      actor,
      target_node_id: member.node_id,
      target_actor: actor,
    },
    750,
  )
  await participant.respondInvite(
    participant.peekInvites(actor)[0]!.ticket.invite_id,
    actor,
    'accept',
    750,
  )
  const post = (service: RoomService, room_id: string, host_node_id: string, content: string) =>
    service.post(
      {
        room_id,
        host_node_id,
        content,
        speaker_actor: actor,
        speaker_name: 'Test',
        mentions: [],
        attachments: [],
      },
      750,
    )
  expect(await post(source, oldRoom, old.node_id, 'Before migration')).toMatchObject({
    status: 'accepted',
    seq: 1,
  })
  const initialPeerChanges = peerChanges
  const notice = await source.migrate(oldRoom, actor, newRoom, publicImIdentity(next), [], true)
  oldOffline = true
  const destination = await open(next, destinationStorage)
  expect(await post(destination, newRoom, next.node_id, 'After migration')).toMatchObject({
    status: 'accepted',
    seq: 2,
  })
  const input = {
    old_room_id: oldRoom,
    old_host_node_id: old.node_id,
    new_room_id: newRoom,
    new_host_node_id: next.node_id,
    actor,
  }
  const expectOldView = () => {
    expect(participant.peek(oldRoom, old.node_id, actor)?.messages.map((m) => m.content)).toEqual([
      'Before migration',
    ])
    expect(participant.peek(newRoom, next.node_id, actor)).toBeUndefined()
  }
  explicit.delete(next.node_id)
  await expect(participant.recoverMigration(input, 750)).rejects.toThrow('unknown_new_host')
  explicit.add(next.node_id)
  explicit.delete(old.node_id)
  await expect(participant.recoverMigration(input, 750)).rejects.toThrow('unknown_old_host')
  explicit.add(old.node_id)
  await expect(participant.recoverMigration({ ...input, actor: 'other' }, 750)).rejects.toThrow(
    'not_room_member',
  )
  await expect(
    participant.recoverMigration({ ...input, new_room_id: 'wrong-room' }, 750),
  ).resolves.toMatchObject({ status: 'rejected' })
  expectOldView()

  const wrongActorRequest = (identity: ImNodeIdentity, requester: string, oldRoomId: string) =>
    send(identity, next.node_id, 'peer.room.sync_request', {
      sync_id: randomUUID(),
      room_id: newRoom,
      host_node_id: next.node_id,
      actor: requester,
      cursor: { after_seq: 0, after_event_seq: 0, room_state_version: 0 },
      migration_from: { room_id: oldRoomId, host_node_id: old.node_id },
    })
  for (const [identity, requester, predecessor] of [
    [stranger, actor, oldRoom],
    [member, 'other', oldRoom],
    [member, actor, 'wrong-room'],
  ] as const) {
    const before = sent.length
    await wrongActorRequest(identity, requester, predecessor)
    expect(
      sent
        .slice(before)
        .filter((item) => item.to === identity.node_id)
        .map(({ envelope }) => envelope.type),
    ).toEqual(['peer.room.action_ack'])
  }
  for (const [identity, requester, predecessor] of [
    [stranger, actor, oldRoom],
    [member, 'other', oldRoom],
    [member, actor, 'wrong-room'],
  ] as const) {
    const before = sent.length
    await send(identity, next.node_id, 'peer.room.sync_request', {
      sync_id: randomUUID(),
      room_id: predecessor,
      host_node_id: next.node_id,
      actor: requester,
      cursor: { after_seq: 0, after_event_seq: 0, room_state_version: 0 },
      migration_from: { room_id: predecessor, host_node_id: old.node_id },
      discover_migration: true,
    })
    expect(sent.slice(before).some((item) => item.to === identity.node_id)).toBe(false)
  }
  editProof = ({ migration_notice: _notice, ...response }) => response
  await expect(participant.recoverMigration(input, 750)).resolves.toMatchObject({
    status: 'rejected',
    error_code: 'invalid_migration_signature',
  })
  expectOldView()
  editProof = (response) => ({
    ...response,
    migration_notice: {
      ...response.migration_notice!,
      migration_version: notice.migration_version + 1,
    },
  })
  await expect(participant.recoverMigration(input, 750)).resolves.toMatchObject({
    status: 'rejected',
    error_code: 'invalid_migration_signature',
  })
  expectOldView()
  editProof = undefined
  dropCatchup = true
  await expect(participant.recoverMigration(input, 750)).resolves.toMatchObject({
    status: 'rejected',
    error_code: 'upstream_unreachable',
  })
  expectOldView()
  dropCatchup = false
  await expect(participant.recoverMigration(input, 750)).resolves.toMatchObject({
    status: 'accepted',
    room_id: newRoom,
    host_node_id: next.node_id,
  })
  expect(participant.peek(oldRoom, old.node_id, actor)).toBeUndefined()
  expect(participant.peek(newRoom, next.node_id, actor)?.messages.map((m) => m.content)).toEqual([
    'Before migration',
    'After migration',
  ])
  expect(oldRequests).toBe(0)
  expect(peerChanges).toBe(initialPeerChanges)
  const proof = sent.findLast(
    ({ to, envelope }) =>
      to === member.node_id &&
      envelope.type === 'peer.room.sync_response' &&
      (envelope.payload as PeerRoomSyncResponsePayload).migration_notice,
  )!
  expect(proof.envelope.payload).toMatchObject({
    migration_notice: { old_host_signature: notice.old_host_signature },
    events: [],
    messages: [],
  })
  expect(await participant.receive(proof.envelope)).toBe(false)
  await expect(participant.recoverMigration(input, 750)).rejects.toThrow('not_room_member')
}, 10000)
