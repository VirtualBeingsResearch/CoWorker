import { describe, expect, it } from 'vitest'
import {
  ImNode,
  type ImNodeOptions,
  type NodeResponse,
  type RoomSnapshot,
} from '../src/node/index.js'
import { MemoryStorage } from '../src/storage/memory.js'

const hostCapabilities = { participant: true, relay: true, host: true }

function host(nodeId: string, options: Partial<ImNodeOptions> = {}): ImNode {
  return new ImNode({
    identity: {
      node_id: nodeId,
      public_key: `signing-key-${nodeId}`,
      enc_public_key: `encryption-key-${nodeId}`,
      enc_key_epoch: 1,
      enc_key_binding: `binding-${nodeId}`,
      capabilities: hostCapabilities,
    },
    storage: new MemoryStorage(),
    transport: { sendFrame: async () => undefined },
    policy: { authorize: () => true },
    migrationNotices: { publish: async () => undefined },
    ...options,
  })
}

describe('room migration', () => {
  it('imports a snapshot at the target, tombstones the source, and publishes a route notice', async () => {
    const notices: Array<{ notice: unknown; recipients: readonly string[] }> = []
    const sourceId = 'im_source000001'
    const targetId = 'im_target000001'
    const memberId = 'im_member000001'
    const source = host(sourceId, {
      migrationNotices: {
        publish: async (notice, recipients) => void notices.push({ notice, recipients }),
      },
      transport: {
        sendFrame: async () => undefined,
        request: async (requestedTarget, request): Promise<NodeResponse> =>
          requestedTarget === targetId && target
            ? target.handleRequest(sourceId, request)
            : { accepted: false },
      },
    })
    const target = host(targetId)
    const room = await source.createRoom({
      room_id: 'old-room',
      name: 'Research space',
      type: 'space',
      members: [memberId],
      governance: 'unanimous',
      tags: ['research'],
    })
    await expect(
      source.handleRequest(memberId, {
        type: 'room.join',
        room_id: room.room_id,
        participant_node_id: memberId,
        attempt: 1,
      }),
    ).resolves.toMatchObject({ accepted: true })

    const migrated = await source.migrateRoom(room.room_id, targetId, 'new-room')
    expect(migrated).toBe(true)
    expect(await target.getRoom('new-room')).toMatchObject({
      room_id: 'new-room',
      name: 'Research space',
      type: 'space',
      host_node_id: targetId,
      governance: 'unanimous',
      tags: ['research'],
    })
    expect(await source.getRoom('old-room')).toMatchObject({
      migrated_to: { node_id: targetId, room_id: 'new-room' },
      version: 3,
    })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      notice: {
        type: 'peer.room.migrated',
        room_id: 'old-room',
        old_host_node_id: sourceId,
        new_host_node_id: targetId,
        new_room_id: 'new-room',
      },
      recipients: [memberId],
    })
  })

  it('does not tombstone source if the target rejects migration', async () => {
    const source = host('im_source000001', {
      transport: {
        sendFrame: async () => undefined,
        request: async () => ({ accepted: false, reason: 'blocked' }),
      },
    })
    const room = await source.createRoom({ name: 'No move', type: 'group' })
    await expect(source.migrateRoom(room.room_id, 'im_target000001')).resolves.toBe(false)
    expect((await source.getRoom(room.room_id))?.migrated_to).toBeUndefined()
  })

  it('exports stable snapshots and refuses import into a non-host node', async () => {
    const source = host('im_source000001')
    const room = await source.createRoom({ name: 'Snapshot', type: 'channel', tags: ['news'] })
    const snapshot: RoomSnapshot = await source.exportRoomSnapshot(room.room_id)
    expect(snapshot).toMatchObject({
      source_node_id: 'im_source000001',
      room: { room_id: room.room_id, type: 'channel' },
    })
    const participant = new ImNode({
      identity: {
        node_id: 'im_participant1',
        public_key: 'signing-key-im_participant1',
        enc_public_key: 'encryption-key-im_participant1',
        enc_key_epoch: 1,
        enc_key_binding: 'binding-im_participant1',
        capabilities: { participant: true, relay: false, host: false },
      },
      storage: new MemoryStorage(),
      transport: { sendFrame: async () => undefined },
      policy: { authorize: () => true },
    })
    await expect(participant.importRoomSnapshot(snapshot)).rejects.toThrow(
      'requires host capability',
    )
  })
})
