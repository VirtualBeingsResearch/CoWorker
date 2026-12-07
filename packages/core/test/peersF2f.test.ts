import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { signHopRequest } from '../../im-proto/src/wire/index.js'
import { createImRuntime, type ImRuntime } from '../src/im/runtime.js'

const dirs: string[] = []
const runtimes: ImRuntime[] = []
function dataDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'im-runtime-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('secure IM runtime', () => {
  it('authenticates, decrypts and deduplicates peer events', async () => {
    const receiver = await createImRuntime({ dataDir: dataDir(), name: 'receiver' })
    let forwarded: { raw: Uint8Array; headers: Headers } | undefined
    const sender = await createImRuntime({
      dataDir: dataDir(),
      name: 'sender',
      transport: async (_peer, frame) => {
        const raw = new TextEncoder().encode(JSON.stringify(frame)),
          timestamp = new Date().toISOString(),
          signature = await signHopRequest(raw, sender.identity, timestamp)
        forwarded = {
          raw,
          headers: new Headers({
            'x-im-node-id': sender.identity.node_id,
            'x-im-timestamp': timestamp,
            'x-im-signature': signature,
          }),
        }
        await receiver!.receive(raw, forwarded.headers)
      },
    })
    runtimes.push(receiver, sender)
    await sender.peers.add(receiver.publicIdentity, receiver.name)
    await receiver.peers.add(sender.publicIdentity, sender.name)
    const received: string[] = []
    receiver.onEnvelope((e) => {
      received.push(e.event_id)
    })
    const sent = await sender.sendEvent(
      [receiver.identity.node_id],
      'peer.room.typing',
      { room_id: 'room_x', actor: 'main' },
      'chat',
    )
    expect(sent.status).toBe('sent')
    expect(received).toEqual([sent.event_id])
    expect(forwarded).toBeDefined()
    const duplicate = await receiver.receive(forwarded!.raw, forwarded!.headers)
    expect(duplicate.status).toBe('duplicate')
    expect(received).toHaveLength(1)
  })
  it('resolves signed room DMs against the named Host and accepts unambiguous legacy messages', async () => {
    const byNodeId = new Map<string, ImRuntime>()
    async function start(name: string) {
      const runtime = await createImRuntime({
        dataDir: dataDir(),
        name,
        endpoints: ['https://mesh.example/a2a'],
        transport: async (peer, frame) => {
          const raw = new TextEncoder().encode(JSON.stringify(frame))
          const timestamp = new Date().toISOString()
          const signature = await signHopRequest(raw, runtime.identity, timestamp)
          await byNodeId.get(peer.node_id)!.receive(
            raw,
            new Headers({
              'x-im-node-id': runtime.identity.node_id,
              'x-im-timestamp': timestamp,
              'x-im-signature': signature,
            }),
          )
        },
      })
      for (const existing of byNodeId.values()) {
        await runtime.peers.add(existing.publicIdentity, existing.name)
        await existing.peers.add(runtime.publicIdentity, runtime.name)
      }
      byNodeId.set(runtime.identity.node_id, runtime)
      runtimes.push(runtime)
      return runtime
    }
    const receiver = await start('Receiver')
    const sender = await start('Sender')
    const other = await start('Other Host')
    const roomId = 'planning'
    await receiver.rooms.create({ kind: 'group', room_id: roomId, name: 'Planning', actor: 'main' })
    const receiverId = receiver.identity.node_id
    const senderId = sender.identity.node_id
    const otherId = other.identity.node_id
    await receiver.rooms.action({
      room_id: roomId,
      host_node_id: receiverId,
      actor: 'main',
      action: 'room.settings',
      params: { allow_member_dm: true },
    })
    async function join(host: ImRuntime, member: ImRuntime) {
      expect(
        await host.rooms.issueInvite({
          room_id: roomId,
          host_node_id: host.identity.node_id,
          actor: 'main',
          target_node_id: member.identity.node_id,
          target_actor: 'main',
        }),
      ).toMatchObject({ status: 'accepted' })
      const getInvite = () =>
        member.rooms
          .peekInvites('main')
          .find((entry) => entry.ticket.host.node_id === host.identity.node_id)
      await expect.poll(getInvite).toBeDefined()
      const invite = getInvite()!
      expect(
        await member.rooms.respondInvite(invite.ticket.invite_id, 'main', 'accept'),
      ).toMatchObject({ status: 'joined' })
    }
    await join(receiver, sender)
    const received: string[] = []
    receiver.onEnvelope((event) => {
      if (event.type === 'peer.dm') received.push(event.payload.content)
    })
    const send = (content: string, host?: string) =>
      sender.sendEvent(
        [receiverId],
        'peer.dm',
        {
          dm_id: content,
          from_actor: 'main',
          from_name: 'Sender',
          to_actor: 'main',
          room_id: roomId,
          ...(host ? { host_node_id: host } : {}),
          content,
        },
        'chat',
      )
    expect((await send('legacy')).status).toBe('sent')
    await other.rooms.create({
      kind: 'group',
      room_id: roomId,
      name: 'Other Planning',
      actor: 'main',
    })
    await join(other, receiver)
    await join(other, sender)
    await expect
      .poll(() =>
        receiver.rooms
          .peek(roomId, otherId, 'main')
          ?.members.some((member) => member.node_id === senderId),
      )
      .toBe(true)
    expect(
      receiver.rooms.memberDmRoomView(roomId, senderId, receiverId, 'main', 'main'),
    ).toBeUndefined()
    expect(
      receiver.rooms.memberDmRoomView(roomId, senderId, receiverId, 'main', 'main', otherId),
    ).toBeUndefined()
    expect((await send('named', receiverId)).status).toBe('sent')
    await send('other room disabled', otherId)
    await send('ambiguous legacy')
    expect(received).toEqual(['legacy', 'named'])
  })
  it('honors a signed Owner migration request using the Host’s current explicit pairing', async () => {
    const byNodeId = new Map<string, ImRuntime>()
    async function start(name: string, endpoints: string[]) {
      const runtime = await createImRuntime({
        dataDir: dataDir(),
        name,
        endpoints: () => endpoints,
        transport: async (peer, frame) => {
          const raw = new TextEncoder().encode(JSON.stringify(frame))
          const timestamp = new Date().toISOString()
          await byNodeId.get(peer.node_id)!.receive(
            raw,
            new Headers({
              'x-im-node-id': runtime.identity.node_id,
              'x-im-timestamp': timestamp,
              'x-im-signature': await signHopRequest(raw, runtime.identity, timestamp),
            }),
          )
        },
      })
      runtimes.push(runtime)
      byNodeId.set(runtime.identity.node_id, runtime)
      return runtime
    }
    const host = await start('Current Host', ['https://old.test/a2a'])
    const owner = await start('Remote Owner', ['https://owner.test/a2a'])
    const targetEndpoints = ['https://previous.test/a2a']
    const target = await start('Destination', targetEndpoints)
    const latestEndpoint = 'https://new.test/a2a'
    const notices: unknown[] = []
    owner.onEnvelope((envelope) => {
      if (envelope.type === 'peer.room.migrated') notices.push(envelope.payload.notice)
    })
    const hostId = host.identity.node_id
    const targetId = target.identity.node_id
    const roomId = 'remote-owner-source'
    const newRoomId = 'remote-owner-destination'
    await host.peers.add(owner.publicIdentity)
    await owner.peers.add(host.publicIdentity)
    await owner.peers.add(target.publicIdentity)
    await target.peers.add(host.publicIdentity)
    await target.peers.add(owner.publicIdentity)
    expect(
      await owner.rooms.createOnRemote({
        room_id: roomId,
        host_node_id: hostId,
        actor: 'main',
        kind: 'group',
        name: 'Remote Owner room',
      }),
    ).toMatchObject({ status: 'accepted', room_id: roomId })

    const request = () =>
      owner.rooms.action({
        room_id: roomId,
        host_node_id: hostId,
        actor: 'main',
        action: 'room.migrate',
        params: { new_room_id: newRoomId, new_host_node_id: targetId },
      })
    await host.peers.add(target.publicIdentity, target.name, undefined, hostId)
    expect(await request()).toMatchObject({
      status: 'rejected',
      error_code: 'untrusted_migration_host',
    })
    await host.peers.remove(targetId)
    await host.peers.addCode(await target.pairingCode())
    await host.peers.update(targetId, { enabled: false })
    expect(await request()).toMatchObject({
      status: 'rejected',
      error_code: 'untrusted_migration_host',
    })
    await host.peers.update(targetId, { enabled: true })
    const capabilities = target.settings().capabilities
    await target.configure({ capabilities: { ...capabilities, host: false } })
    await host.peers.addCode(await target.pairingCode())
    expect(await request()).toMatchObject({
      status: 'rejected',
      error_code: 'untrusted_migration_host',
    })
    await target.configure({ capabilities })
    targetEndpoints.splice(0, 1, latestEndpoint, 'https://invalid.test/a2a?token=test')
    await host.peers.addCode(await target.pairingCode())
    await host.peers.update(targetId, {
      relay_url: 'https://local-relay.test/private',
      relay_token: 'local-secret',
    })
    expect(await request()).toMatchObject({ status: 'accepted' })
    expect(notices).toMatchObject([
      {
        new_host: { node_id: targetId, endpoints: [latestEndpoint] },
        new_host_endpoints: [latestEndpoint],
        relay_available_via_old_host: false,
      },
    ])
    await expect
      .poll(() => owner.rooms.peek(newRoomId, targetId, 'main'))
      .toMatchObject({
        room_id: newRoomId,
        role: 'owner',
      })
    expect(await host.rooms.listHosted()).toMatchObject([
      { room_id: roomId, migration: { new_room_id: newRoomId, new_host_node_id: targetId } },
    ])
  })

  it('rejects an invalid outer signature before frame processing', async () => {
    const receiver = await createImRuntime({ dataDir: dataDir() })
    runtimes.push(receiver)
    const raw = new TextEncoder().encode('{}')
    await expect(
      receiver.receive(
        raw,
        new Headers({
          'x-im-node-id': 'im_abcdefghijkl',
          'x-im-timestamp': new Date().toISOString(),
          'x-im-signature': 'invalid',
        }),
      ),
    ).rejects.toMatchObject({ status: 401 })
  })
  it('persists settings and identity under the IM data directory', async () => {
    const dir = dataDir(),
      runtime = await createImRuntime({ dataDir: dir })
    runtimes.push(runtime)
    expect(runtime.settings().wait_timeout_ms).toBe(2000)
    await runtime.configure({ wait_timeout_ms: 750, max_auto_hops: 0 })
    const nodeId = runtime.identity.node_id
    await runtime.close()
    runtimes.pop()
    const restarted = await createImRuntime({ dataDir: dir })
    runtimes.push(restarted)
    expect(restarted.identity.node_id).toBe(nodeId)
    expect(restarted.settings().wait_timeout_ms).toBe(750)
    expect(restarted.settings().max_auto_hops).toBe(0)
  })
})
