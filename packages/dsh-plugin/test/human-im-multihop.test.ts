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
  decryptEnvelopeForRecipient,
  encodePairingBundle,
  signEnvelope,
  signHopRequest,
  type ImNodeIdentity,
  type PeerDmPayload,
  type PeerRoomPostPayload,
  type PeerRelayFrame,
} from '@virtualbeings/im-proto/wire'
import { afterEach, expect, it, vi } from 'vitest'
import { createImRuntime } from '../../core/src/im/runtime.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'
import { readBody, MAX_FRAME_BYTES, REQUEST_TIMEOUT_MS } from '../src/host/im/transport.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'dsh-multihop-'))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}

async function host(now?: () => number) {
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
      now,
    })
    cleanup.push(() => runtime.close())
    return runtime
  }
  const privateIdentity = (): ImNodeIdentity => {
    if (record?.kind !== 'grant') throw new Error('missing fixture identity')
    return record.payload as ImNodeIdentity
  }
  return { start, runtime: await start(), privateIdentity }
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

async function sendFrame(frame: unknown, hop: ImNodeIdentity, recipient: HumanImRuntime) {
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

  await relay.close()
  await expect(
    owner.roomAction(room_id, host_node_id, 'room.settings', { allow_multi_hop: false }),
  ).resolves.toMatchObject({ status: 'accepted' })
  await vi.waitFor(() =>
    expect(member.listRooms().find((room) => room.room_id === room_id)?.allow_multi_hop).toBe(
      false,
    ),
  )
  await expect(member.postRoom(room_id, host_node_id, 'Direct-only post')).resolves.toMatchObject({
    status: 'accepted',
    seq: 2,
  })
  expect(
    owner
      .listRooms()
      .find((room) => room.room_id === room_id)
      ?.messages.at(-1),
  ).toMatchObject({ content: 'Direct-only post' })
})

it('delivers through a DSH relay to the real CoWorker runtime over HTTP', async () => {
  const { runtime: origin } = await host()
  const { runtime: relay } = await host()
  await pair(origin, relay)
  const envelopes: string[] = []
  const coreErrors: Array<{ status?: number; code?: string }> = []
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
        const rejected = error as { status?: number; code?: string }
        coreErrors.push(rejected)
        res.writeHead(rejected.status ?? 500).end()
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

  const room_id = 'core-direct-only'
  await cw.rooms.create({ room_id, actor: 'main', kind: 'group', name: 'Direct-only room' })
  await cw.rooms.action({
    room_id,
    host_node_id: cwId,
    actor: 'main',
    action: 'room.settings',
    params: { allow_multi_hop: false },
  })
  const post: PeerRoomPostPayload = {
    room_id,
    host_node_id: cwId,
    client_msg_id: randomUUID(),
    speaker_actor: 'default',
    speaker_name: 'Sender',
    content: 'Room post',
  }
  // Give the perfectly valid paired sender a signing identity we can use at either hop.
  const sender = await createImNodeIdentity({ actors: ['default'] })
  const senderCard = await buildImA2aAgentCard({
    identity: sender,
    name: 'Sender',
    url: origin.identity().endpoint,
  })
  await cw.peers.addCode(await encodePairingBundle(senderCard))
  await relay.addPairing(await encodePairingBundle(senderCard))
  await relay.setRelayRoute({
    originNodeId: sender.node_id,
    targetNodeId: cwId,
    nextHopNodeId: cwId,
  })
  const envelope = await signEnvelope(
    {
      protocol_version: 1,
      event_id: createPeerEventId(),
      from_node_id: sender.node_id,
      timestamp: new Date().toISOString(),
      type: 'peer.room.post',
      payload: post,
    },
    sender,
  )
  const { peerExtension } = await decodePairingBundle(await cw.pairingCode())
  const frame = await createPeerRelayFrame(envelope, [peerExtension!], {
    target_node_ids: [cwId],
    priority: 'chat',
    hop_limit: 4,
  })
  expect((await sendFrame(frame, sender, relay)).status).toBe(202)
  await vi.waitFor(() =>
    expect(coreErrors[0]).toMatchObject({ status: 403, code: 'IM_ROOM_RELAY_DISABLED' }),
  )
  expect(envelopes).toEqual([id(origin)])
})

const migrationCarrierType = 'peer.relay.migration'

it('relays migrated room traffic without granting a direct peer pairing', async () => {
  const { runtime: old } = await host()
  const { runtime: next } = await host()
  const { runtime: member, privateIdentity: memberKeys } = await host()
  const oldId = id(old)
  const nextId = id(next)
  const memberId = id(member)
  const seen: CarrierObservation[] = []
  let memberOffline = false
  const [oldCode, nextCode, memberCode] = await Promise.all([
    advertiseThroughProxy(
      old,
      (from) => {
        if (from === memberId) memberOffline = false
        return undefined
      },
      seen,
    ),
    advertiseThroughProxy(next, () => undefined, seen),
    advertiseThroughProxy(member, () => (memberOffline ? 503 : undefined), seen),
  ])
  await old.addPairing(nextCode)
  await old.addPairing(memberCode)
  await next.addPairing(oldCode)
  await member.addPairing(oldCode)

  await old.createRoom({ room_id: 'old-unpaired', kind: 'group', name: 'Unpaired migration' })
  await old.issueRoomInvite({
    room_id: 'old-unpaired',
    host_node_id: oldId,
    target_node_id: memberId,
    target_actor: 'default',
  })
  await expect.poll(() => member.listRoomInvites().length).toBe(1)
  expect(
    await member.respondRoomInvite(member.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
  ).toMatchObject({ status: 'joined' })
  memberOffline = true
  expect(
    await old.roomAction('old-unpaired', oldId, 'room.migrate', {
      new_room_id: 'new-unpaired',
      new_host_node_id: nextId,
    }),
  ).toMatchObject({ notice: { relay_available_via_old_host: true } })
  expect(member.listRooms().map((room) => room.room_id)).toEqual(['old-unpaired'])
  const stalePost = await member.postRoom('old-unpaired', oldId, 'queued from the old room')
  expect(['accepted', 'pending']).toContain(stalePost.status)
  await expect
    .poll(() => next.listRooms()[0]?.messages.map((message) => message.content))
    .toEqual(['queued from the old room'])
  await expect
    .poll(() => member.listRooms().some((room) => room.room_id === 'new-unpaired'))
    .toBe(true)

  seen.length = 0
  expect(
    await member.postRoom('new-unpaired', nextId, 'member uses scoped host key'),
  ).toMatchObject({ status: 'accepted' })
  expect(await next.postRoom('new-unpaired', nextId, 'host uses scoped member key')).toMatchObject({
    status: 'accepted',
  })
  await expect
    .poll(() =>
      member
        .listRooms()
        .find((room) => room.room_id === 'new-unpaired')
        ?.messages.map((msg) => msg.content),
    )
    .toEqual([
      'queued from the old room',
      'member uses scoped host key',
      'host uses scoped member key',
    ])
  expect(
    await member.roomAction('new-unpaired', nextId, 'messages.search', { query: 'member uses' }),
  ).toMatchObject({ status: 'accepted', messages: [{ content: 'member uses scoped host key' }] })
  for (const [from, to] of [
    [memberId, oldId],
    [nextId, oldId],
    [oldId, memberId],
    [oldId, nextId],
  ]) {
    expect(seen.some((entry) => entry.from === from && entry.to === to && entry.migration)).toBe(
      true,
    )
  }
  expect(
    seen.some(
      ({ from, to }) =>
        (from === memberId && to === nextId) || (from === nextId && to === memberId),
    ),
  ).toBe(false)
  expect(member.listPeers().map(({ nodeId }) => nodeId)).toEqual([oldId])
  expect(next.listPeers().map(({ nodeId }) => nodeId)).toEqual([oldId])
  expect(() => member.sendDm(nextId, 'default', 'cannot use room identity for a DM')).toThrow(
    'unknown_peer',
  )
  expect(() => next.sendDm(memberId, 'default', 'cannot use room identity for a DM')).toThrow(
    'unknown_peer',
  )
  expect((await sendFrame(await wireFrame(memberKeys(), next), memberKeys(), next)).status).toBe(
    401,
  )

  await next.addPairing(memberCode)
  await member.addPairing(nextCode)
  seen.length = 0
  expect(await member.postRoom('new-unpaired', nextId, 'direct after pairing')).toMatchObject({
    status: 'accepted',
  })
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === nextId && !migration),
  ).toBe(true)
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === oldId && migration),
  ).toBe(false)
}, 15000)
type CarrierObservation = { from: string; to: string; body: string; migration: boolean }

type ProxyResponse = number | 'stall' | undefined

async function advertiseThroughProxy(
  runtime: HumanImRuntime,
  policy: (from: string, to: string, body: string) => ProxyResponse | Promise<ProxyResponse>,
  observed: CarrierObservation[],
) {
  const address = await listen(
    createServer((req, res) => {
      void (async () => {
        const from = String(req.headers['x-im-node-id'])
        const to = id(runtime)
        const raw = await readBody(req, MAX_FRAME_BYTES)
        if (!raw) return void res.writeHead(413).end()
        const body = raw.toString('utf8')
        const migration = JSON.parse(body).type === migrationCarrierType
        observed.push({ from, to, body, migration })
        const response = await policy(from, to, body)
        if (response === 'stall') return
        if (response) return void res.writeHead(response).end()
        const upstream = await fetch(runtime.identity().endpoint, {
          method: 'POST',
          body: raw as unknown as BodyInit,
          headers: {
            'x-im-node-id': from,
            'x-im-timestamp': String(req.headers['x-im-timestamp']),
            'x-im-signature': String(req.headers['x-im-signature']),
          },
        })
        res.writeHead(upstream.status, { 'content-type': 'application/json' })
        res.end(Buffer.from(await upstream.arrayBuffer()))
      })().catch(() => res.writeHead(502).end())
    }),
  )
  const { card } = await decodePairingBundle(runtime.identity().pairingCode)
  return encodePairingBundle({ ...card, url: address })
}

it('attempts the migrated room direct first, uses only the old host, and recovers direct delivery', async () => {
  const { runtime: old, privateIdentity: oldKeys } = await host()
  const { runtime: next } = await host()
  const { runtime: member, privateIdentity: memberKeys } = await host()
  const oldId = id(old)
  const nextId = id(next)
  const memberId = id(member)
  const seen: CarrierObservation[] = []
  let directStatus: number | undefined
  const policy = (from: string, to: string) =>
    (from === nextId && to === memberId) || (from === memberId && to === nextId)
      ? directStatus
      : undefined
  const runtimes = [old, next, member]
  const proxies = await Promise.all(
    runtimes.map((runtime) => advertiseThroughProxy(runtime, policy, seen)),
  )
  for (const [i, runtime] of runtimes.entries()) {
    for (const [j, code] of proxies.entries()) if (i !== j) await runtime.addPairing(code)
  }
  await old.createRoom({ room_id: 'old-fallback', kind: 'group', name: 'Migration' })
  await old.issueRoomInvite({
    room_id: 'old-fallback',
    host_node_id: oldId,
    target_node_id: memberId,
    target_actor: 'default',
  })
  await expect.poll(() => member.listRoomInvites().length).toBe(1)
  expect(
    await member.respondRoomInvite(member.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
  ).toMatchObject({ status: 'joined' })
  directStatus = 503
  expect(
    await old.roomAction('old-fallback', oldId, 'room.migrate', {
      new_room_id: 'new-fallback',
      new_host_node_id: nextId,
    }),
  ).toMatchObject({ notice: { relay_available_via_old_host: true } })
  await expect
    .poll(() => member.listRooms().some((room) => room.room_id === 'new-fallback'))
    .toBe(true)
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === nextId && !migration),
  ).toBe(true)
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === oldId && migration),
  ).toBe(true)
  expect(seen.some(({ from, to, migration }) => from === oldId && to === nextId && migration)).toBe(
    true,
  )
  expect(await old.listRelayRoutes()).toEqual([])

  seen.length = 0
  expect(await member.postRoom('new-fallback', nextId, 'through old host')).toMatchObject({
    status: 'accepted',
  })
  await expect
    .poll(
      () => next.listRooms().find((room) => room.room_id === 'new-fallback')?.messages[0]?.content,
    )
    .toBe('through old host')
  const relayed = seen.filter(({ migration }) => migration)
  expect(relayed.length).toBeGreaterThan(0)
  for (const { body, to } of relayed) {
    expect(body).not.toContain('through old host')
    const { frame } = JSON.parse(body) as { frame: PeerRelayFrame }
    expect(frame.encrypted.recipients.map(({ node_id }) => node_id)).toEqual(frame.target_node_ids)
    expect(frame.target_node_ids).not.toContain(oldId)
    expect(frame.route_trace).toEqual(
      to === oldId ? [frame.origin_node_id] : [frame.origin_node_id, oldId],
    )
  }

  const { peerExtension } = await decodePairingBundle(next.identity().pairingCode)
  const migration = async (type: 'peer.room.post' | 'peer.dm', payload: unknown) => {
    const signed = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: memberId,
        timestamp: new Date().toISOString(),
        type,
        payload,
      },
      memberKeys(),
    )
    const frame = await createPeerRelayFrame(signed, [peerExtension!], {
      target_node_ids: [nextId],
      priority: 'chat',
      hop_limit: 1,
    })
    return { type: migrationCarrierType, frame }
  }
  const post = {
    client_msg_id: randomUUID(),
    room_id: 'new-fallback',
    host_node_id: nextId,
    speaker_actor: 'default',
    speaker_name: 'Member',
    content: 'rejected',
  }
  const outsider = await migration('peer.room.post', { ...post, room_id: 'other-room' })
  expect((await sendFrame(outsider, memberKeys(), old)).status).toBe(403)
  const mismatchedHost = await migration('peer.room.post', { ...post, host_node_id: oldId })
  const endpoint = (frame: PeerRelayFrame) => ({
    ...frame,
    route_trace: [memberId, oldId],
    hop_limit: 0,
  })
  expect(
    (await sendFrame({ ...mismatchedHost, frame: endpoint(mismatchedHost.frame) }, oldKeys(), next))
      .status,
  ).toBe(422)
  const dm = await migration('peer.dm', {
    dm_id: randomUUID(),
    room_id: 'new-fallback',
    from_actor: 'default',
    from_name: 'Member',
    to_actor: 'default',
    content: 'rejected',
  })
  expect((await sendFrame({ ...dm, frame: endpoint(dm.frame) }, oldKeys(), next)).status).toBe(422)
  const matching = await migration('peer.room.post', post)
  expect(
    (
      await sendFrame(
        { ...matching, frame: { ...matching.frame, hop_limit: 2 } },
        memberKeys(),
        old,
      )
    ).status,
  ).toBe(403)

  seen.length = 0
  directStatus = 403
  expect(await member.sendDm(nextId, 'default', 'unrelated DM')).toMatchObject({ status: 'queued' })
  await member.postRoom('new-fallback', nextId, 'blocked direct refused')
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === oldId && migration),
  ).toBe(false)
  directStatus = undefined
  seen.length = 0
  expect(await member.postRoom('new-fallback', nextId, 'direct again')).toMatchObject({
    status: 'accepted',
  })
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === nextId && !migration),
  ).toBe(true)
  expect(
    seen.some(({ from, to, migration }) => from === memberId && to === oldId && migration),
  ).toBe(false)

  expect(
    await next.roomAction('new-fallback', nextId, 'room.settings', { allow_multi_hop: false }),
  ).toMatchObject({ status: 'accepted' })
  await expect
    .poll(() => member.listRooms().find((room) => room.room_id === 'new-fallback')?.allow_multi_hop)
    .toBe(false)
  expect(
    (await sendFrame({ ...matching, frame: endpoint(matching.frame) }, oldKeys(), next)).status,
  ).toBe(403)
}, 15000)

const recoveryCases = [
  ['recovers a migrated room through a configured relay when direct sync replies stall', 'manual'],
  [
    'automatically discovers a migrated room through a configured relay with its old host offline',
    'automatic',
  ],
] as const

it.each(recoveryCases)('%s', async (_title, mode) => verifyRelayRecovery(mode), 25000)

async function verifyRelayRecovery(mode: 'manual' | 'automatic') {
  let clock = Date.now()
  const now = () => clock
  const { runtime: old } = await host(now)
  const first = await host(now)
  const second = await host(now)
  // Discovery visits candidates in node-ID order. Put the non-host relay first.
  const [relayFixture, nextFixture] =
    id(first.runtime) < id(second.runtime) ? [first, second] : [second, first]
  const { runtime: next, privateIdentity: nextKeys } = nextFixture
  const { runtime: relay, privateIdentity: relayKeys } = relayFixture
  const { runtime: member, privateIdentity: memberKeys } = await host(now)
  const oldId = id(old)
  const nextId = id(next)
  const memberId = id(member)
  const relayId = id(relay)
  const seen: CarrierObservation[] = []
  let migrationStarted = false
  let memberToNextStatus: number | undefined
  let recoveryStartedAt: number | undefined
  const stalledPhases = new Set<'proof' | 'catch-up'>()
  const [nextCode, memberCode, relayHostCode] = await Promise.all([
    advertiseThroughProxy(
      next,
      (from) => (from === memberId ? memberToNextStatus : undefined),
      seen,
    ),
    advertiseThroughProxy(
      member,
      async (from, _to, body) => {
        if (!migrationStarted) return
        if (from === oldId) return 503
        if (from !== nextId) return
        if (recoveryStartedAt !== undefined) {
          const frame = JSON.parse(body) as PeerRelayFrame
          const reply = await decryptEnvelopeForRecipient(frame.encrypted, memberKeys(), frame)
          if (reply.type === 'peer.room.sync_response') {
            stalledPhases.add(reply.payload.migration_notice ? 'proof' : 'catch-up')
            return 'stall'
          }
        }
        return 503
      },
      seen,
    ),
    advertiseThroughProxy(relay, () => undefined, seen),
  ])
  const relayCode =
    mode === 'automatic'
      ? await encodePairingBundle(
          await buildImA2aAgentCard({
            identity: {
              ...relayKeys(),
              capabilities: { participant: true, relay: true, host: false },
            },
            name: 'Relay without host capability',
            url: (await decodePairingBundle(relayHostCode)).card.url,
          }),
        )
      : relayHostCode
  const oldCode = old.identity().pairingCode
  for (const code of [nextCode, memberCode]) await old.addPairing(code)
  for (const code of [oldCode, memberCode, relayCode]) await next.addPairing(code)
  for (const code of [oldCode, nextCode, relayCode]) await member.addPairing(code)
  for (const code of [memberCode, nextCode]) await relay.addPairing(code)

  const oldRoom = 'before-neighbor-recovery'
  const newRoom = 'after-neighbor-recovery'
  const beforeMove = 'History from the previous host'
  const afterMove = 'History written after the move'
  const memberPost = 'Member post through the relay'
  const hostPost = 'Successor fanout through the relay'
  const deniedPost = 'Direct authorization denial'
  await old.createRoom({ room_id: oldRoom, kind: 'group', name: 'Neighbor recovery' })
  await old.issueRoomInvite({
    room_id: oldRoom,
    host_node_id: oldId,
    target_node_id: memberId,
    target_actor: 'default',
  })
  await expect.poll(() => member.listRoomInvites().length).toBe(1)
  expect(
    await member.respondRoomInvite(member.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
  ).toMatchObject({ status: 'joined' })
  const contents = (node: HumanImRuntime, roomId: string) =>
    node
      .listRooms()
      .find((room) => room.room_id === roomId)
      ?.messages.map(({ content }) => content)
  expect(await old.postRoom(oldRoom, oldId, beforeMove)).toMatchObject({ status: 'accepted' })
  await expect.poll(() => contents(member, oldRoom)).toEqual([beforeMove])

  migrationStarted = true
  memberToNextStatus = 503
  seen.length = 0
  expect(
    await old.roomAction(oldRoom, oldId, 'room.migrate', {
      new_room_id: newRoom,
      new_host_node_id: nextId,
    }),
  ).toMatchObject({ notice: { relay_available_via_old_host: true } })
  await expect.poll(() => old.listRooms()).toEqual([])
  await expect.poll(() => seen.some(({ from, to }) => from === oldId && to === memberId)).toBe(true)
  await old.close()
  expect(await next.postRoom(newRoom, nextId, afterMove)).toMatchObject({ status: 'accepted' })
  expect(member.listRooms().map(({ room_id }) => room_id)).toEqual([oldRoom])

  for (const [origin, originNodeId, targetNodeId] of [
    [member, memberId, nextId],
    [next, nextId, memberId],
  ] as const) {
    await origin.setRelayRoute({ originNodeId, targetNodeId, nextHopNodeId: relayId })
    await relay.setRelayRoute({ originNodeId, targetNodeId, nextHopNodeId: targetNodeId })
  }
  seen.length = 0
  if (mode === 'manual') {
    recoveryStartedAt = performance.now()
    const recovery = await member.roomAction(oldRoom, oldId, 'room.migration.recover', {
      new_room_id: newRoom,
      new_host_node_id: nextId,
    })
    expect(recovery).toMatchObject({ status: 'accepted', room_id: newRoom, host_node_id: nextId })
    expect([...stalledPhases]).toEqual(['proof', 'catch-up'])
    expect(performance.now() - recoveryStartedAt).toBeGreaterThanOrEqual(
      2 * REQUEST_TIMEOUT_MS - 100,
    )
    recoveryStartedAt = undefined
  } else {
    // Let the background poll fail against the closed predecessor and then probe paired Hosts.
    clock += 10_000
    await expect
      .poll(() => contents(member, newRoom), { timeout: 6000 })
      .toEqual([beforeMove, afterMove])

    const viaRelay = async (target: string, keys: () => ImNodeIdentity) =>
      Promise.all(
        seen
          .filter(({ from, to }) => from === relayId && to === target)
          .map(({ body }) => {
            const frame = JSON.parse(body) as PeerRelayFrame
            return decryptEnvelopeForRecipient(frame.encrypted, keys(), frame)
          }),
      )
    const requests = (await viaRelay(nextId, nextKeys)).flatMap((envelope) =>
      envelope.type === 'peer.room.sync_request' ? [envelope.payload] : [],
    )
    const proof = (await viaRelay(memberId, memberKeys)).flatMap((envelope) =>
      envelope.type === 'peer.room.sync_response' && envelope.payload.migration_notice
        ? [envelope.payload]
        : [],
    )
    expect(proof).toEqual([
      expect.objectContaining({
        sync_id: requests[0]?.sync_id,
        migration_notice: expect.objectContaining({
          old_room_id: oldRoom,
          old_host_node_id: oldId,
          new_room_id: newRoom,
        }),
      }),
    ])
    expect(requests).toEqual([
      expect.objectContaining({
        host_node_id: nextId,
        room_id: oldRoom,
        migration_from: { host_node_id: oldId, room_id: oldRoom },
        discover_migration: true,
      }),
      expect.objectContaining({
        host_node_id: nextId,
        room_id: newRoom,
        migration_signature: expect.any(String),
      }),
    ])
  }
  expect(member.listRooms().map(({ room_id }) => room_id)).toEqual([newRoom])
  expect(contents(member, newRoom)).toEqual([beforeMove, afterMove])

  for (const [from, to] of [
    [memberId, relayId],
    [relayId, nextId],
    [nextId, relayId],
    [relayId, memberId],
  ]) {
    expect(seen.some((entry) => entry.from === from && entry.to === to && !entry.migration)).toBe(
      true,
    )
  }

  const postStart = seen.length
  expect(await member.postRoom(newRoom, nextId, memberPost)).toMatchObject({ status: 'accepted' })
  expect(contents(next, newRoom)).toEqual([beforeMove, afterMove, memberPost])
  expect(await next.postRoom(newRoom, nextId, hostPost)).toMatchObject({ status: 'accepted' })
  await expect
    .poll(() => contents(member, newRoom))
    .toEqual([beforeMove, afterMove, memberPost, hostPost])

  const carried = seen.filter(({ from, to }) => from === relayId || to === relayId)
  expect(carried.length).toBeGreaterThan(0)
  for (const { from, to, body, migration } of carried) {
    expect(migration).toBe(false)
    const frame = JSON.parse(body) as PeerRelayFrame
    const origin = from === relayId ? frame.origin_node_id : from
    const target = origin === memberId ? nextId : memberId
    expect(frame.origin_node_id).toBe(origin)
    expect(frame.target_node_ids).toEqual([target])
    expect(frame.encrypted.recipients.map(({ node_id }) => node_id)).toEqual([target])
    expect(frame.route_trace).toEqual(to === relayId ? [origin] : [origin, relayId])
    for (const text of [beforeMove, afterMove, memberPost, hostPost])
      expect(body).not.toContain(text)
  }
  const postTraffic = seen.slice(postStart)
  for (const [from, to] of [
    [memberId, nextId],
    [nextId, memberId],
  ]) {
    const direct = postTraffic.findIndex((entry) => entry.from === from && entry.to === to)
    const throughRelay = postTraffic.findIndex(
      (entry) => entry.from === from && entry.to === relayId,
    )
    expect(direct).toBeGreaterThanOrEqual(0)
    expect(throughRelay).toBeGreaterThan(direct)
  }

  memberToNextStatus = 403
  const deniedStart = seen.length
  expect(await member.postRoom(newRoom, nextId, deniedPost)).toMatchObject({ status: 'pending' })
  const deniedTraffic = seen.slice(deniedStart)
  expect(deniedTraffic.some(({ from, to }) => from === memberId && to === nextId)).toBe(true)
  expect(deniedTraffic.some(({ from, to }) => from === memberId && to === relayId)).toBe(false)
  expect(contents(next, newRoom)).toEqual([beforeMove, afterMove, memberPost, hostPost])
  expect(relay.listRooms()).toEqual([])
}
