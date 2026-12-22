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
