import { describe, expect, it } from 'vitest'
import { RoomService } from '../src/node/rooms.js'
import { MemoryStorage } from '../src/storage/memory.js'
import {
  createImNodeIdentity,
  createPeerEventId,
  publicImIdentity,
  signEnvelope,
  type ImNodeIdentity,
  type PeerEnvelope,
  type PeerEventType,
} from '../src/wire/index.js'

const ACTOR = 'default'

async function makeSignedEnvelope(
  identity: ImNodeIdentity,
  type: PeerEventType,
  payload: unknown,
  now: number,
): Promise<PeerEnvelope> {
  return (await signEnvelope(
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
}

describe('RoomService sync_response transport', () => {
  it('delivers peer.room.sync_response and sync error acks via sendTransient without durable outbox writes', async () => {
    const now = Date.now()
    const hostIdentity = await createImNodeIdentity({
      actors: [ACTOR],
      capabilities: { host: true, relay: false, participant: true },
    })
    const memberIdentity = await createImNodeIdentity({ actors: [ACTOR] })
    const durableSent: PeerEventType[] = []
    const transientSent: PeerEventType[] = []
    let failTransient = false

    const peers = new Map<string, ImNodeIdentity>([
      [hostIdentity.node_id, hostIdentity],
      [memberIdentity.node_id, memberIdentity],
    ])
    const roomsByNode = new Map<string, RoomService>()

    const makeService = (identity: ImNodeIdentity, trackHost = false) =>
      new RoomService({
        identity,
        now: () => now,
        storage: new MemoryStorage({ now: () => now }),
        sendEvent: async (targets, type, payload) => {
          if (trackHost) durableSent.push(type)
          const envelope = await makeSignedEnvelope(identity, type, payload, now)
          for (const to of targets) await roomsByNode.get(to)!.receive(envelope)
          return { event_id: envelope.event_id, status: 'sent' }
        },
        sendTransient: async (targets, type, payload) => {
          if (trackHost) transientSent.push(type)
          if (trackHost && failTransient) throw new Error('peer_offline')
          const envelope = await makeSignedEnvelope(identity, type, payload, now)
          for (const to of targets) await roomsByNode.get(to)!.receive(envelope)
          return { event_id: envelope.event_id, status: 'sent' }
        },
        resolvePeer: async (nodeId) => {
          const peer = peers.get(nodeId)
          return peer ? publicImIdentity(peer) : undefined
        },
      })

    const host = makeService(hostIdentity, true)
    const member = makeService(memberIdentity)
    roomsByNode.set(hostIdentity.node_id, host)
    roomsByNode.set(memberIdentity.node_id, member)

    const created = await host.create({
      kind: 'group',
      room_id: 'sync-room',
      name: 'Sync Room',
      actor: ACTOR,
    })
    await host.issueInvite({
      room_id: created.room_id,
      host_node_id: hostIdentity.node_id,
      actor: ACTOR,
      target_node_id: memberIdentity.node_id,
      target_actor: ACTOR,
    })
    const invite = member.peekInvites(ACTOR)[0]!
    await member.respondInvite(invite.ticket.invite_id, ACTOR, 'accept')
    // Let the host's post-join snapshot fan-out settle before isolating sync traffic.
    await new Promise((resolve) => setImmediate(resolve))

    durableSent.length = 0
    transientSent.length = 0

    // Normal sync_request replies via sendTransient, never durable sendEvent.
    const synced = await member.sync(created.room_id, hostIdentity.node_id, ACTOR, 5000)
    expect(synced.status).toBe('accepted')
    expect(transientSent).toEqual(['peer.room.sync_response'])
    expect(durableSent).toEqual([])

    // A transient delivery failure on sync_response does not fall back to a durable error ack.
    transientSent.length = 0
    failTransient = true
    const req = await makeSignedEnvelope(
      memberIdentity,
      'peer.room.sync_request',
      {
        sync_id: 'sync-fail-transient',
        room_id: created.room_id,
        host_node_id: hostIdentity.node_id,
        actor: ACTOR,
        cursor: { after_seq: 0, after_event_seq: 0, room_state_version: 0 },
      },
      now,
    )
    await expect(host.receive(req)).resolves.toBe(true)
    expect(transientSent).toEqual(['peer.room.sync_response'])
    expect(durableSent).toEqual([])

    // Rejected sync_request (missing room) sends its action_ack transiently too.
    transientSent.length = 0
    failTransient = false
    const missingReq = await makeSignedEnvelope(
      memberIdentity,
      'peer.room.sync_request',
      {
        sync_id: 'sync-missing-room',
        room_id: 'missing-room',
        host_node_id: hostIdentity.node_id,
        actor: ACTOR,
        cursor: { after_seq: 0, after_event_seq: 0, room_state_version: 0 },
      },
      now,
    )
    await expect(host.receive(missingReq)).resolves.toBe(true)
    expect(transientSent).toEqual(['peer.room.action_ack'])
    expect(durableSent).toEqual([])
  })
})
