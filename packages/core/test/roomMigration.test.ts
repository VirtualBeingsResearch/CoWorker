import { describe, expect, it } from 'vitest'
import { RoomService } from '../../im-proto/src/node/rooms.js'
import { MemoryStorage } from '../../im-proto/src/storage/memory.js'
import {
  createImNodeIdentity,
  validateImNodeIdentityPublic,
  verifyMigrationNotice,
} from '../../im-proto/src/wire/index.js'

describe('RoomService migration notices', () => {
  it('signs and retains a migration notice while routing through the old host', async () => {
    const oldHost = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['alice'],
    })
    const newHost = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['alice'],
    })
    const storage = new MemoryStorage()
    const sent: Array<{ targets: string[]; type: string; payload: unknown }> = []
    const service = new RoomService({
      identity: oldHost,
      storage,
      actors: () => ['alice'],
      routeViaOldHost: async () => true,
      resolvePeer: async (id) =>
        id === newHost.node_id ? validateImNodeIdentityPublic(newHost) : undefined,
      sendEvent: async (targets, type, payload) => {
        sent.push({ targets, type, payload })
        return { event_id: 'event', status: 'accepted' }
      },
    })
    await service.hydrate()
    await service.create({
      room_id: 'migrating-room',
      kind: 'group',
      name: 'Migrating',
      actor: 'alice',
    })
    const notice = await service.migrate(
      'migrating-room',
      'alice',
      'moved-room',
      newHost,
      ['https://new-host.example'],
      true,
    )
    const { connected_mode: _connectedMode, ...signedNotice } = notice
    expect(
      await verifyMigrationNotice(signedNotice, await validateImNodeIdentityPublic(oldHost)),
    ).toBe(true)
    expect(notice.new_room_id).toBe('moved-room')
    expect(notice.relay_available_via_old_host).toBe(true)
    expect(notice.connected_mode).toBe('via_old_host')
    expect(sent[0]).toMatchObject({ targets: [newHost.node_id], type: 'peer.room.action' })
    expect(await storage.get('rooms:v1:host:migrating-room')).toMatchObject({
      migration_pending: { new_room_id: 'moved-room' },
    })
  })

  it('imports the full room on the destination and finalizes after its acknowledgement', async () => {
    const oldHost = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['alice'],
    })
    const newHost = await createImNodeIdentity({
      capabilities: { participant: true, relay: true, host: true },
      actors: ['alice'],
    })
    const identities = new Map([oldHost, newHost].map((identity) => [identity.node_id, identity]))
    const nodes = new Map<string, RoomService>()
    const storages = new Map<string, MemoryStorage>()
    const makeNode = async (identity: typeof oldHost) => {
      const storage = new MemoryStorage()
      storages.set(identity.node_id, storage)
      const service = new RoomService({
        identity,
        storage,
        actors: () => ['alice'],
        resolvePeer: async (id) => {
          const peer = identities.get(id)
          return peer ? validateImNodeIdentityPublic(peer) : undefined
        },
        routeViaOldHost: async () => true,
        sendEvent: async (targets, type, payload) => {
          for (const target of targets)
            await nodes
              .get(target)
              ?.receive({ type, from_node_id: identity.node_id, payload } as never)
          return { event_id: 'event', status: 'accepted' }
        },
      })
      await service.hydrate()
      nodes.set(identity.node_id, service)
      return service
    }
    const source = await makeNode(oldHost)
    const destination = await makeNode(newHost)
    await source.create({ room_id: 'source-room', kind: 'group', name: 'Migrated', actor: 'alice' })
    await source.post({
      room_id: 'source-room',
      host_node_id: oldHost.node_id,
      speaker_actor: 'alice',
      speaker_name: 'Alice',
      content: 'preserved',
      mentions: [],
      attachments: [],
    })
    const notice = await source.migrate(
      'source-room',
      'alice',
      'destination-room',
      newHost,
      [],
      true,
    )
    expect(notice.connected_mode).toBe('via_old_host')
    const imported = await destination.peek('destination-room', newHost.node_id, 'alice')
    expect(imported?.messages.map((message) => message.content)).toEqual(['preserved'])
    expect(imported?.host_node_id).toBe(newHost.node_id)
    expect(await storages.get(oldHost.node_id)!.get('rooms:v1:host:source-room')).toMatchObject({
      migration: { new_room_id: 'destination-room' },
    })
    expect(
      await storages.get(oldHost.node_id)!.get('rooms:v1:host:source-room'),
    ).not.toHaveProperty('migration_pending')
    expect(
      await storages.get(newHost.node_id)!.get('rooms:v1:host:destination-room'),
    ).toMatchObject({ migration_imported: { old_host_node_id: oldHost.node_id } })
  })
})
