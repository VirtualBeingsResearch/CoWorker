import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createImNodeIdentity, signHopRequest } from '../../im-proto/src/wire/index.js'
import { createImRuntime, type ImRuntime } from '../../core/src/im/runtime.js'
import { createHumanImRuntime, type HumanImRuntime } from '../src/host/im/runtime.js'

const dirs: string[] = []
const dshRuntimes: HumanImRuntime[] = []
const coworkerRuntimes: ImRuntime[] = []
function dataDir(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsh-human-im-'))
  dirs.push(directory)
  return directory
}
afterEach(async () => {
  while (dshRuntimes.length) await dshRuntimes.pop()!.close()
  while (coworkerRuntimes.length) await coworkerRuntimes.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function signedRequest(identity: ImRuntime['identity'], frame: unknown) {
  const body = new TextEncoder().encode(JSON.stringify(frame))
  const timestamp = new Date().toISOString()
  return {
    body,
    headers: new Headers({
      'x-im-node-id': identity.node_id,
      'x-im-timestamp': timestamp,
      'x-im-signature': await signHopRequest(body, identity, timestamp),
    }),
  }
}

async function connectedPair() {
  const wireBodies: string[] = []
  const coworker = await createImRuntime({
    dataDir: dataDir(),
    name: 'CoWorker reference',
    capabilities: { participant: true, relay: true, host: true },
    actors: () => ['default'],
    transport: async (_peer, frame) => {
      const request = await signedRequest(coworker.identity, frame)
      wireBodies.push(new TextDecoder().decode(request.body))
      let received: Awaited<ReturnType<typeof dsh.receive>>
      try {
        received = await dsh.receive(request.body, request.headers)
      } catch (error) {
        wireBodies.push(`DSH_RECEIVE_ERROR:${String(error)}`)
        throw error
      }
      wireBodies.push(`DSH_RECEIVE_RESULT:${JSON.stringify(received)}`)
      if (received.status === 'rejected')
        throw new Error(`DSH rejected frame: ${JSON.stringify(received)}`)
    },
  })
  coworkerRuntimes.push(coworker)
  const humanIdentity = await createImNodeIdentity({
    capabilities: { participant: true, relay: true, host: true },
    actors: ['default'],
  })
  const dsh = await createHumanImRuntime({
    dataDir: dataDir(),
    identity: humanIdentity,
    name: 'DSH human',
    transport: async (_peer, request) => {
      wireBodies.push(new TextDecoder().decode(request.body))
      const received = await coworker.receive(request.body, request.headers)
      wireBodies.push(`RECEIVE_RESULT:${JSON.stringify(received)}`)
      if (received.status === 'rejected')
        throw new Error(`CoWorker rejected frame: ${JSON.stringify(received)}`)
    },
  })
  dshRuntimes.push(dsh)
  await dsh.addPeer(await coworker.pairingCode())
  await coworker.peers.add(dsh.publicIdentity, 'DSH human')
  return { dsh, coworker, wireBodies }
}

describe('HumanImRuntime integration with CoWorker IM', () => {
  it('sends encrypted, authenticated DM and refuses unpaired human-origin delivery', async () => {
    const { dsh, coworker, wireBodies } = await connectedPair()
    const delivered: string[] = []
    coworker.onEnvelope((envelope) => {
      if (envelope.type === 'peer.dm') delivered.push(String(envelope.payload.content))
    })
    const dmSent = await dsh.sendEvent([coworker.identity.node_id], 'peer.dm', {
      dm_id: 'dsh-dm-1',
      from_actor: 'default',
      from_name: 'Human',
      to_actor: 'default',
      content: 'private dm marker',
    })
    expect(dmSent.status, JSON.stringify({ dmSent, wireBodies })).toBe('sent')
    expect(delivered).toEqual(['private dm marker'])
    expect(wireBodies.join('')).not.toContain('private dm marker')

    const stranger = await createImNodeIdentity()
    const strangerPeer = await createHumanImRuntime({
      dataDir: dataDir(),
      identity: stranger,
      transport: async (_peer, request) => {
        await dsh.receive(request.body, request.headers)
      },
    })
    dshRuntimes.push(strangerPeer)
    await strangerPeer.addPeer(await dsh.pairingCode())
    const rejected = await strangerPeer.sendEvent([dsh.publicIdentity.node_id], 'peer.dm', {
      dm_id: 'stranger-dm',
      from_actor: 'default',
      from_name: 'Stranger',
      to_actor: 'default',
      content: 'must not deliver',
    })
    expect(rejected.status).toBe('queued')
    expect(
      (await dsh.listPeers()).find((peer) => peer.node_id === stranger.node_id)?.paired,
    ).toBeUndefined()
  })

  it('sends room-context and space payloads only inside encrypted envelopes', async () => {
    const { dsh, coworker, wireBodies } = await connectedPair()
    const seen: string[] = []
    coworker.onEnvelope((envelope) => {
      seen.push(envelope.type)
    })
    await dsh.sendEvent([coworker.identity.node_id], 'peer.room.typing', {
      room_id: 'opaque-room-id',
      actor: 'default',
      typing: true,
      private_room_marker: 'do-not-expose',
    })
    expect(seen).toContain('peer.room.typing')
    expect(wireBodies.join('')).not.toContain('do-not-expose')
  })

  it('keeps space views encrypted and scopes voice signals to room membership', async () => {
    const { dsh, coworker, wireBodies } = await connectedPair()
    await dsh.configure({ capabilities: { host: true } })
    const space = await dsh.rooms.create({
      room_id: 'human-im-space',
      kind: 'space',
      name: 'Private space',
      actor: 'default',
    })
    expect(dsh.rooms.peek(space.room_id, dsh.publicIdentity.node_id, 'default')?.kind).toBe('space')
    const seen: string[] = []
    coworker.onEnvelope((envelope) => {
      seen.push(envelope.type)
    })
    await dsh.sendEvent([coworker.identity.node_id], 'peer.space.view', {
      space_id: space.room_id,
      host_node_id: dsh.publicIdentity.node_id,
      space_state_version: 1,
      members_visible: false,
      tags: [{ tag_id: 'secret', name: 'secret-space-marker' }],
      self_tag_ids: [],
      visible_rooms: [],
    })
    expect(seen).toContain('peer.space.view')
    expect(wireBodies.join('')).not.toContain('secret-space-marker')
    const before = seen.length
    const rejected = await coworker.sendEvent([dsh.publicIdentity.node_id], 'peer.voice.signal', {
      room_id: space.room_id,
      host_node_id: dsh.publicIdentity.node_id,
      session_id: 'session',
      from_actor: 'default',
      to_actor: 'default',
      signal_type: 'offer',
      data: { sdp: 'private signal marker' },
    })
    expect(rejected.status).toBe('queued')
    expect(seen).toHaveLength(before)
  })
})
