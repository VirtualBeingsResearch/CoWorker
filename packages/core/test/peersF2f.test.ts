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
