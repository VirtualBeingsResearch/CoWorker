import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildImA2aAgentCard,
  createImNodeIdentity,
  createPeerEventId,
  createPeerRelayFrame,
  decodePairingBundle,
  encodePairingBundle,
  signEnvelope,
  signHopRequest,
  type ImNodeIdentity,
  type PeerDmPayload,
  type PeerRelayFrame,
} from '@virtualbeings/im-proto/wire'
import { afterEach, expect, it, vi } from 'vitest'
import { createImRuntime } from '../../core/src/im/runtime.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'dsh-multihop-'))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}

async function host() {
  const databasePath = join(await directory(), 'im.sqlite')
  let record: Awaited<ReturnType<HumanCredentials['modifyRecord']>>
  const credentials: HumanCredentials = {
    async modifyRecord(_key, mutate) {
      record = (await mutate(record)) ?? record
      return record
    },
  }
  const start = async () => {
    const runtime = await HumanImRuntime.start({
      credentials,
      credentialKey: 'coworker-im/human',
      databasePath,
      retryIntervalMs: 20,
    })
    cleanup.push(() => runtime.close())
    return runtime
  }
  return { start, runtime: await start() }
}

async function pair(...nodes: HumanImRuntime[]) {
  for (const node of nodes) {
    for (const peer of nodes) if (node !== peer) await node.addPairing(peer.identity().pairingCode)
  }
}

function id(runtime: HumanImRuntime) {
  return runtime.identity().nodeId
}

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanup.push(() => {
    const stopping = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    return stopping
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test listener')
  return `http://127.0.0.1:${address.port}/a2a`
}

async function wireFrame(origin: ImNodeIdentity, target: HumanImRuntime, hopLimit = 4) {
  const { peerExtension } = await decodePairingBundle(target.identity().pairingCode)
  const payload: PeerDmPayload = {
    dm_id: randomUUID(),
    from_actor: 'main',
    from_name: 'Test peer',
    to_actor: 'default',
    content: 'sealed message',
  }
  const envelope = await signEnvelope(
    {
      protocol_version: 1,
      event_id: createPeerEventId(),
      from_node_id: origin.node_id,
      timestamp: new Date().toISOString(),
      type: 'peer.dm',
      payload,
    },
    origin,
  )
  return createPeerRelayFrame(envelope, [peerExtension!], {
    target_node_ids: [id(target)],
    priority: 'chat',
    hop_limit: hopLimit,
  })
}

async function sendFrame(frame: PeerRelayFrame, hop: ImNodeIdentity, recipient: HumanImRuntime) {
  const body = Buffer.from(JSON.stringify(frame))
  const timestamp = new Date().toISOString()
  return fetch(recipient.identity().endpoint, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-im-node-id': hop.node_id,
      'x-im-timestamp': timestamp,
      'x-im-signature': await signHopRequest(body, hop, timestamp),
    },
  })
}

it('routes sealed DMs through two explicit HTTP relays and resumes transit after restart', async () => {
  const { runtime: a } = await host()
  const first = await host()
  const second = await host()
  const { runtime: b } = await host()
  const r1 = first.runtime
  const r2 = second.runtime
  await pair(a, r1, r2, b)
  const aId = id(a),
    r1Id = id(r1),
    r2Id = id(r2),
    bId = id(b)
  await a.setRelayRoute({ originNodeId: aId, targetNodeId: bId, nextHopNodeId: r1Id })
  await r1.setRelayRoute({ originNodeId: aId, targetNodeId: bId, nextHopNodeId: r2Id })
  const transit = { originNodeId: aId, targetNodeId: bId, nextHopNodeId: bId }
  await r2.setRelayRoute(transit)
  await r2.close()
  const outbound = await a.sendDm(bId, 'default', 'through two relays')
  expect(outbound.status).toBe('sent')
  expect(b.listMessages(aId, 'default')).toEqual([])
  await r1.close()
  const reopened = await first.start()
  expect(await reopened.listRelayRoutes()).toEqual([
    { originNodeId: aId, targetNodeId: bId, nextHopNodeId: r2Id },
  ])
  const resumedSecond = await second.start()
  expect(await resumedSecond.listRelayRoutes()).toEqual([transit])
  await vi.waitFor(
    () =>
      expect(b.listMessages(aId, 'default')).toMatchObject([
        { text: 'through two relays', direction: 'inbound', peerNodeId: aId },
      ]),
    { timeout: 3000 },
  )
  expect(reopened.listMessages(aId, 'default')).toEqual([])
  expect(resumedSecond.listMessages(aId, 'default')).toEqual([])
})

it('rejects unauthorized transit, invalid hop boundaries, and unknown origins', async () => {
  const { runtime: relay } = await host()
  const { runtime: b } = await host()
  await pair(relay, b)
  const origin = await createImNodeIdentity({ actors: ['main'] })
  const unknown = await createImNodeIdentity({ actors: ['main'] })
  const card = await buildImA2aAgentCard({
    identity: origin,
    name: 'Origin',
    url: relay.identity().endpoint,
  })
  const originCode = await encodePairingBundle(card)
  await relay.addPairing(originCode)
  const frame = await wireFrame(origin, b)
  expect((await sendFrame(frame, unknown, relay)).status).toBe(401)
  expect((await sendFrame(frame, origin, relay)).status).toBe(403)
  const route = { originNodeId: origin.node_id, targetNodeId: id(b), nextHopNodeId: id(b) }
  await relay.setRelayRoute(route)
  expect(
    (await sendFrame({ ...frame, route_trace: [unknown.node_id, origin.node_id] }, origin, relay))
      .status,
  ).toBe(401)
  expect(
    (
      await sendFrame(
        { ...frame, route_trace: [origin.node_id, origin.node_id], hop_limit: 3 },
        origin,
        relay,
      )
    ).status,
  ).toBe(422)
  expect((await sendFrame({ ...frame, hop_limit: 0 }, origin, relay)).status).toBe(422)
  expect(
    (await sendFrame({ ...frame, route_trace: [origin.node_id, id(relay)] }, origin, relay)).status,
  ).toBe(401)
  const first = await sendFrame(frame, origin, relay)
  expect(await first.json()).toEqual({ accepted: true, status: 'forwarded' })
  const duplicate = await sendFrame(frame, origin, relay)
  expect(await duplicate.json()).toEqual({ accepted: true, status: 'forwarded' })
  await b.addPairing(originCode)
  await vi.waitFor(
    () =>
      expect(b.listMessages(origin.node_id, 'main')).toMatchObject([{ text: 'sealed message' }]),
    { timeout: 3000 },
  )
  await relay.setRelayRoute({ ...route, nextHopNodeId: null })
  expect((await sendFrame(await wireFrame(origin, b), origin, relay)).status).toBe(403)
})

it('returns a final room acknowledgement through the paired HTTP relay', async () => {
  const { runtime: owner } = await host()
  const { runtime: relay } = await host()
  const { runtime: member } = await host()
  await pair(owner, relay, member)
  for (const [origin, target] of [
    [owner, member],
    [member, owner],
  ] as const) {
    const route = { originNodeId: id(origin), targetNodeId: id(target) }
    await origin.setRelayRoute({ ...route, nextHopNodeId: id(relay) })
    await relay.setRelayRoute({ ...route, nextHopNodeId: id(target) })
  }
  const room_id = 'relayed-room'
  const host_node_id = id(owner)
  await owner.createRoom({ room_id, kind: 'group', name: 'Relayed room' })
  await expect(
    owner.issueRoomInvite({
      room_id,
      host_node_id,
      target_node_id: id(member),
      target_actor: 'default',
    }),
  ).resolves.toMatchObject({ status: 'accepted' })
  await vi.waitFor(() => expect(member.listRoomInvites()).toHaveLength(1))
  await expect(
    member.respondRoomInvite(member.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
  ).resolves.toMatchObject({ status: 'joined' })
  await expect(
    member.postRoom(room_id, host_node_id, 'Room post through relay'),
  ).resolves.toMatchObject({ status: 'accepted', seq: 1 })
  expect(owner.listRooms().find((room) => room.room_id === room_id)?.messages).toMatchObject([
    { content: 'Room post through relay', speaker_node_id: id(member) },
  ])
  expect(relay.listRooms()).toEqual([])
})

it('delivers through a DSH relay to the real CoWorker runtime over HTTP', async () => {
  const { runtime: origin } = await host()
  const { runtime: relay } = await host()
  await pair(origin, relay)
  const envelopes: string[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const headers = new Headers()
      for (const key of ['x-im-node-id', 'x-im-timestamp', 'x-im-signature'])
        headers.set(key, String(req.headers[key]))
      try {
        const result = await cw.receive(Buffer.concat(chunks), headers)
        res.writeHead(202).end(JSON.stringify({ accepted: true, status: result.status }))
      } catch (error) {
        res.writeHead((error as { status?: number }).status ?? 500).end()
      }
    })().catch(() => res.destroy())
  })
  const endpoint = await listen(server)
  const cw = await createImRuntime({ dataDir: await directory(), endpoints: [endpoint] })
  cleanup.push(() => cw.close())
  const cwId = cw.identity.node_id
  for (const node of [origin, relay]) await node.addPairing(await cw.pairingCode())
  await cw.peers.addCode(origin.identity().pairingCode)
  await cw.peers.addCode(relay.identity().pairingCode)
  const route = { originNodeId: id(origin), targetNodeId: cwId }
  await origin.setRelayRoute({ ...route, nextHopNodeId: id(relay) })
  await relay.setRelayRoute({ ...route, nextHopNodeId: cwId })
  cw.onEnvelope((envelope) => {
    envelopes.push(envelope.from_node_id)
  })
  expect((await origin.sendDm(cwId, 'main', 'real CoWorker receiver')).status).toBe('sent')
  await vi.waitFor(() => expect(envelopes).toEqual([id(origin)]))
})
