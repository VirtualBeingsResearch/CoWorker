import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type RequestListener } from 'node:http'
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
  type ImNodeIdentityPublic,
  type PeerDmPayload,
  type PeerEnvelope,
} from '@virtualbeings/im-proto/wire'
import { afterEach, expect, it, vi } from 'vitest'
import { createImRuntime, type ImRuntime } from '../../core/src/im/runtime.js'
import { ImToolService } from '../../core/src/im/tools.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'
import { MAX_FRAME_BYTES } from '../src/host/im/transport.js'

const credentialKey = 'coworker/human-identity'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir() {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-human-im-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

class TestCredentials implements HumanCredentials {
  private current: Awaited<ReturnType<HumanCredentials['modifyRecord']>>
  private lock = Promise.resolve()
  writes = 0

  modifyRecord(key: string, mutate: Parameters<HumanCredentials['modifyRecord']>[1]) {
    expect(key).toBe(credentialKey)
    const operation = this.lock.then(async () => {
      const next = await mutate(this.current)
      if (next) {
        this.writes += 1
        this.current = next
      }
      return this.current
    })
    this.lock = operation.then(
      () => undefined,
      () => undefined,
    )
    return operation
  }
}

async function listen(handler: RequestListener, port = 0) {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing test listener')
  const close = async () => {
    const stopping = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await stopping
  }
  cleanups.push(close)
  return { endpoint: `http://127.0.0.1:${address.port}/a2a`, close }
}

async function human(
  directory: string,
  credentials = new TestCredentials(),
  extra: { now?: () => number; port?: number } = {},
) {
  const runtime = await HumanImRuntime.start({
    credentials,
    credentialKey,
    databasePath: join(directory, 'human.sqlite'),
    label: 'Human',
    retryIntervalMs: 20,
    ...extra,
  })
  cleanups.push(() => runtime.close())
  return runtime
}

async function coworker() {
  let dropAcknowledgement = false
  const requests: Array<{ body: Buffer; headers: Headers }> = []
  const server = await listen((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks)
      const headers = new Headers()
      for (const key of ['x-im-node-id', 'x-im-timestamp', 'x-im-signature'])
        headers.set(key, String(req.headers[key]))
      requests.push({ body, headers })
      try {
        const result = await runtime.receive(body, headers)
        if (dropAcknowledgement) {
          dropAcknowledgement = false
          res.destroy()
          return
        }
        res
          .writeHead(202, { 'content-type': 'application/json' })
          .end(JSON.stringify({ accepted: true, status: result.status }))
      } catch (error) {
        res.writeHead((error as { status?: number }).status ?? 500).end()
      }
    })().catch(() => res.destroy())
  })
  const runtime: ImRuntime = await createImRuntime({
    dataDir: await tempDir(),
    endpoints: [server.endpoint],
    name: 'CoWorker',
    actors: () => ['sprite:researcher'],
  })
  cleanups.push(() => runtime.close())
  return {
    runtime,
    requests,
    dropNextAcknowledgement: () => {
      dropAcknowledgement = true
    },
  }
}

async function pairing(identity: ImNodeIdentityPublic, url: string) {
  return encodePairingBundle(await buildImA2aAgentCard({ identity, name: 'Test peer', url }))
}

async function signedDm(
  sender: ImNodeIdentity,
  receiver: ImNodeIdentityPublic,
  payload: PeerDmPayload,
  timestamp = new Date().toISOString(),
) {
  const envelope = await signEnvelope(
    {
      protocol_version: 1,
      event_id: createPeerEventId(),
      from_node_id: sender.node_id,
      timestamp,
      type: 'peer.dm',
      payload,
    },
    sender,
  )
  const frame = await createPeerRelayFrame(envelope, [receiver], {
    target_node_ids: [receiver.node_id],
    priority: 'chat',
    hop_limit: 4,
  })
  const body = Buffer.from(JSON.stringify(frame))
  const headers = {
    'content-type': 'application/json',
    'x-im-node-id': sender.node_id,
    'x-im-timestamp': timestamp,
    'x-im-signature': await signHopRequest(body, sender, timestamp),
  }
  return { method: 'POST', body, headers } as const
}

it('exchanges real CoWorker DMs by actor and persists conversation history', async () => {
  const directory = await tempDir()
  const credentials = new TestCredentials()
  const dsh = await human(directory, credentials)
  const cw = await coworker()
  const local = dsh.identity()
  const coPeer = await dsh.addPairing(await cw.runtime.pairingCode())
  expect(coPeer.actors).toEqual(['main', 'sprite:researcher'])
  await cw.runtime.peers.addCode(local.pairingCode)
  const view = await decodePairingBundle(local.pairingCode)
  expect(view.peerExtension).toMatchObject({
    actors: ['default'],
    capabilities: { participant: true, relay: false, host: true },
  })
  expect(view.card.url).toBe(local.endpoint)
  expect(view.peerExtension).not.toHaveProperty('private_key')
  expect(view.peerExtension).not.toHaveProperty('enc_private_key')

  const received: PeerEnvelope[] = []
  cw.runtime.onEnvelope((envelope) => {
    received.push(envelope)
  })
  const outbound = await dsh.sendDm(coPeer.nodeId, 'main', '  Hello, 搭档!  ')
  expect(outbound.status).toBe('sent')
  expect(received).toHaveLength(1)
  expect(received[0]).toMatchObject({
    type: 'peer.dm',
    from_node_id: local.nodeId,
    payload: {
      dm_id: outbound.id,
      from_actor: 'default',
      from_name: 'Human',
      to_actor: 'main',
      content: '  Hello, 搭档!  ',
      attachments: [],
      extra: { auto_generated: false },
    },
  })
  expect(cw.requests[0]?.body.toString()).not.toContain('Hello')
  expect(cw.requests[0]?.headers.get('x-im-signature')).toBeTruthy()

  const tools = new ImToolService({ resolveContext: () => ({ im: cw.runtime }) })
  const address = `peer:${local.nodeId}:default`
  await tools.send('main', 'CoWorker', { participant_id: address, message: 'Hello from CoWorker' })
  await tools.send('sprite:researcher', 'Researcher', {
    participant_id: address,
    message: 'Hello from a sprite',
  })
  expect(dsh.listMessages(coPeer.nodeId, 'main')).toMatchObject([
    { direction: 'outbound', status: 'sent', text: '  Hello, 搭档!  ' },
    { direction: 'inbound', status: 'received', text: 'Hello from CoWorker' },
  ])
  expect(dsh.listMessages(coPeer.nodeId, 'sprite:researcher')).toMatchObject([
    { direction: 'inbound', status: 'received', text: 'Hello from a sprite' },
  ])
  expect(dsh.listMessages(coPeer.nodeId, 'main', 1)).toMatchObject([
    { text: 'Hello from CoWorker' },
  ])
  const reply = await dsh.sendDm(coPeer.nodeId, 'main', 'My reply')
  const previews = dsh.listChatPreviews()
  expect(previews.latest).toHaveLength(2)
  expect(previews.latest).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: reply.id, actorId: 'main', status: 'sent', text: 'My reply' }),
      expect.objectContaining({ actorId: 'sprite:researcher', text: 'Hello from a sprite' }),
    ]),
  )
  expect(previews.inbound).toHaveLength(2)
  expect(previews.inbound).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        peerNodeId: coPeer.nodeId,
        actorId: 'main',
        direction: 'inbound',
        text: '',
      }),
      expect.objectContaining({
        peerNodeId: coPeer.nodeId,
        actorId: 'sprite:researcher',
        direction: 'inbound',
        text: '',
      }),
    ]),
  )
  await dsh.close()
  await expect(fetch(local.endpoint, { method: 'POST' })).rejects.toThrow()
  const reopened = await human(directory, credentials)
  expect(reopened.identity()).toEqual(local)
  expect(reopened.listPeers()).toEqual([coPeer])
  expect(reopened.listMessages(coPeer.nodeId, 'main')).toHaveLength(3)
  expect(reopened.listChatPreviews()).toEqual(previews)
  expect(credentials.writes).toBe(1)
})

it('retries a durable DM after a restart and completion of mutual pairing', async () => {
  const directory = await tempDir()
  const credentials = new TestCredentials()
  let now = Date.now()
  const options = { now: () => now }
  const dsh = await human(directory, credentials, options)
  const cw = await coworker()
  const peer = await dsh.addPairing(await cw.runtime.pairingCode())
  const message = await dsh.sendDm(peer.nodeId, 'main', 'queued while unpaired')
  expect(message.status).toBe('queued')
  expect(cw.requests).toHaveLength(1)
  await dsh.close()
  const active = await human(directory, credentials, options)
  await cw.runtime.peers.addCode(active.identity().pairingCode)
  const events: PeerEnvelope[] = []
  cw.runtime.onEnvelope((event) => {
    events.push(event)
  })
  now += 1500
  await vi.waitFor(() =>
    expect(active.listMessages(peer.nodeId, 'main')).toMatchObject([
      { id: message.id, status: 'sent' },
    ]),
  )
  expect(events).toHaveLength(1)
  expect(cw.requests).toHaveLength(2)
  expect(cw.requests[0]?.body.equals(cw.requests[1]!.body)).toBe(true)
  expect(cw.requests[0]?.headers.get('x-im-timestamp')).not.toBe(
    cw.requests[1]?.headers.get('x-im-timestamp'),
  )
})

it('accepts a duplicate receipt when a CoWorker delivery acknowledgement is lost', async () => {
  let now = Date.now()
  const dsh = await human(await tempDir(), new TestCredentials(), { now: () => now })
  const cw = await coworker()
  const peer = await dsh.addPairing(await cw.runtime.pairingCode())
  await cw.runtime.peers.addCode(dsh.identity().pairingCode)
  const received: PeerEnvelope[] = []
  cw.runtime.onEnvelope((envelope) => {
    received.push(envelope)
  })
  cw.dropNextAcknowledgement()
  const queued = await dsh.sendDm(peer.nodeId, 'main', 'received before the socket closed')
  expect(queued.status).toBe('queued')
  expect(received).toHaveLength(1)
  now += 1500
  await vi.waitFor(() =>
    expect(dsh.listMessages(peer.nodeId, 'main')).toMatchObject([
      { id: queued.id, status: 'sent' },
    ]),
  )
  expect(received).toHaveLength(1)
  expect(cw.requests).toHaveLength(2)
})

it('fails closed on unauthorized, stale, or misaddressed frames and deduplicates a valid DM', async () => {
  const dsh = await human(await tempDir())
  const local = dsh.identity()
  const decoded = await decodePairingBundle(local.pairingCode)
  const sender = await createImNodeIdentity({ actors: ['main'] })
  const receiver = decoded.peerExtension!
  const payload: PeerDmPayload = {
    dm_id: randomUUID(),
    from_actor: 'main',
    from_name: 'Peer',
    to_actor: 'default',
    content: 'once',
  }
  const request = await signedDm(sender, receiver, payload)
  expect((await fetch(local.endpoint, request)).status).toBe(401)
  await dsh.addPairing(await pairing(sender, 'http://127.0.0.1:1'))
  expect(
    (
      await fetch(local.endpoint, {
        ...request,
        body: Buffer.concat([request.body, Buffer.from(' ')]),
      })
    ).status,
  ).toBe(401)
  const oversizedStatus = await new Promise<number | undefined>((resolve, reject) => {
    const incoming = httpRequest(
      local.endpoint,
      {
        method: 'POST',
        headers: { ...request.headers, 'content-length': MAX_FRAME_BYTES + 1 },
      },
      (response) => {
        response.resume()
        resolve(response.statusCode)
      },
    )
    incoming.on('error', reject)
    incoming.flushHeaders()
  })
  expect(oversizedStatus).toBe(413)
  expect(
    (
      await fetch(
        local.endpoint,
        await signedDm(sender, receiver, { ...payload, to_actor: 'main' }),
      )
    ).status,
  ).toBe(422)
  expect(
    (
      await fetch(
        local.endpoint,
        await signedDm(sender, receiver, payload, new Date(Date.now() - 600_000).toISOString()),
      )
    ).status,
  ).toBe(401)
  expect(await (await fetch(local.endpoint, request)).json()).toEqual({
    accepted: true,
    status: 'delivered',
  })
  expect(await (await fetch(local.endpoint, request)).json()).toEqual({
    accepted: true,
    status: 'duplicate',
  })
  const changedEventId = await signedDm(sender, receiver, payload)
  expect(await (await fetch(local.endpoint, changedEventId)).json()).toEqual({
    accepted: true,
    status: 'duplicate',
  })
  expect(dsh.listMessages(sender.node_id, 'main')).toMatchObject([
    { text: 'once', status: 'received' },
  ])
  expect((await fetch(local.endpoint)).status).toBe(405)
  expect((await fetch(new URL('/other', local.endpoint), request)).status).toBe(404)
})

it('validates pairing endpoints and does not follow redirects', async () => {
  const dsh = await human(await tempDir())
  const peer = await createImNodeIdentity({ actors: ['main'] })
  for (const url of [
    'http://example.com',
    'http://user:secret@127.0.0.1',
    'https://@example.com',
    'https://example.com/?token=abc',
  ]) {
    await expect(dsh.addPairing(await pairing(peer, url))).rejects.toMatchObject({
      code: 'invalid_pairing',
    })
  }
  const target = vi.fn<RequestListener>((_req, res) => res.end())
  const redirectTarget = await listen(target)
  const redirect = await listen((_req, res) =>
    res.writeHead(307, { location: redirectTarget.endpoint }).end(),
  )
  const paired = await dsh.addPairing(
    await pairing(peer, redirect.endpoint.replace('127.0.0.1', 'localhost')),
  )
  expect(paired.actors).toEqual(['main'])
  expect((await dsh.sendDm(peer.node_id, 'main', 'no redirect')).status).toBe('failed')
  expect(target).not.toHaveBeenCalled()
})

it('creates one grant atomically, retains its port, and fails if its identity or port is lost', async () => {
  const credentials = new TestCredentials()
  const directory = await tempDir()
  const siblingDirectory = await tempDir()
  const [one, two] = await Promise.all([
    human(directory, credentials),
    human(siblingDirectory, credentials),
  ])
  expect(one.identity().nodeId).toBe(two.identity().nodeId)
  expect(credentials.writes).toBe(1)
  const endpoint = one.identity().endpoint
  const occupiedPort = Number(new URL(endpoint).port)
  await one.close()
  const blocker = await listen((_req, res) => res.end(), occupiedPort)
  await expect(human(directory, credentials)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  await blocker.close()
  await expect(human(directory)).rejects.toThrow('human_identity_missing')
  const reopened = await human(directory, credentials)
  expect(reopened.identity().endpoint).toBe(endpoint)
})

it('deletes a direct chat locally, keeps the peer and the other copy, and reopens on a new message', async () => {
  const directory = await tempDir()
  const credentials = new TestCredentials()
  const left = await human(directory, credentials)
  const right = await human(await tempDir())
  const leftId = left.identity().nodeId
  const rightPeer = await left.addPairing(right.identity().pairingCode)
  await right.addPairing(left.identity().pairingCode)
  expect((await left.sendDm(rightPeer.nodeId, 'default', 'First message')).status).toBe('sent')
  expect((await right.sendDm(leftId, 'default', 'Second message')).status).toBe('sent')
  expect(left.listMessages(rightPeer.nodeId, 'default').map((message) => message.text)).toEqual([
    'First message',
    'Second message',
  ])
  expect(left.listChatPreviews().latest).toHaveLength(1)

  expect(left.deleteDm(rightPeer.nodeId, 'default')).toBe(true)
  expect(left.listMessages(rightPeer.nodeId, 'default')).toEqual([])
  expect(left.listChatPreviews()).toEqual({ latest: [], inbound: [] })
  expect(left.listPeers()).toMatchObject([{ nodeId: rightPeer.nodeId }])
  expect(() => left.deleteDm(rightPeer.nodeId, 'missing')).toThrow('unknown_actor')
  expect(right.listMessages(leftId, 'default')).toHaveLength(2)
  expect(right.listMessages(leftId, 'default').map((message) => message.text)).toEqual([
    'First message',
    'Second message',
  ])

  expect((await right.sendDm(leftId, 'default', 'After deletion')).status).toBe('sent')
  expect(left.listMessages(rightPeer.nodeId, 'default')).toMatchObject([
    { text: 'After deletion', direction: 'inbound' },
  ])
  expect(left.listChatPreviews().latest).toMatchObject([{ text: 'After deletion' }])
  await left.close()
  const reopened = await human(directory, credentials)
  expect(reopened.listMessages(rightPeer.nodeId, 'default')).toMatchObject([
    { text: 'After deletion' },
  ])
})
