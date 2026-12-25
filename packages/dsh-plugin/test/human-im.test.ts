import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
import {
  AttentionFeedbackScheduler,
  AttentionRouter,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  ShortTermMemory,
} from '../../core/src/index.js'
import { ImAttentionBridge } from '../../core/src/im/attentionBridge.js'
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
  extra: { now?: () => number; port?: number; retryIntervalMs?: number } = {},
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
  // Successful delivery is now tracked as passive connectivity health.
  expect(reopened.listPeers()).toEqual([
    { ...coPeer, health: { status: 'online', lastVerifiedAt: expect.any(String) } },
  ])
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

it('edits a local peer note without changing the paired identity', async () => {
  const dsh = await human(await tempDir())
  const cw = await coworker()
  const peer = await dsh.addPairing(await cw.runtime.pairingCode())
  expect(peer).toMatchObject({ name: 'CoWorker', originalName: 'CoWorker' })
  expect(peer.customName).toBeUndefined()

  const renamed = await dsh.updatePeer(peer.nodeId, { displayName: '  搭档  ' })
  expect(renamed).toMatchObject({
    nodeId: peer.nodeId,
    name: '搭档',
    customName: '搭档',
    originalName: 'CoWorker',
    publicKey: peer.publicKey,
    actors: peer.actors,
  })
  expect(dsh.listPeers()).toMatchObject([
    { nodeId: peer.nodeId, name: '搭档', customName: '搭档', originalName: 'CoWorker' },
  ])

  // `null` and blank strings both restore the original pairing-bundle name.
  for (const cleared of [null, '', '   '] as const) {
    await dsh.updatePeer(peer.nodeId, { displayName: '临时备注' })
    const restored = await dsh.updatePeer(peer.nodeId, { displayName: cleared })
    expect(restored.name).toBe('CoWorker')
    expect(restored.customName).toBeUndefined()
    expect(restored.originalName).toBe('CoWorker')
  }

  await dsh.updatePeer(peer.nodeId, { displayName: 'x'.repeat(160) })
  expect(dsh.listPeers()[0]!.name).toHaveLength(160)
  await expect(dsh.updatePeer(peer.nodeId, { displayName: 'x'.repeat(161) })).rejects.toMatchObject(
    { code: 'invalid_display_name' },
  )
  await expect(dsh.updatePeer(peer.nodeId, {})).rejects.toMatchObject({
    code: 'invalid_request',
  })
  await expect(dsh.updatePeer(peer.nodeId, { nickname: 'x' } as never)).rejects.toMatchObject({
    code: 'invalid_request',
  })
  await expect(dsh.updatePeer('im_aaaaaaaaaaaa', { displayName: 'x' })).rejects.toMatchObject({
    code: 'unknown_peer',
  })
})

it('disables a peer, refuses outgoing DMs, and resumes its queued backlog on re-enable', async () => {
  let now = Date.now()
  const dsh = await human(await tempDir(), new TestCredentials(), { now: () => now })
  const cw = await coworker()
  const peer = await dsh.addPairing(await cw.runtime.pairingCode())
  const queued = await dsh.sendDm(peer.nodeId, 'main', 'queued while unpaired')
  expect(queued.status).toBe('queued')

  const disabled = await dsh.updatePeer(peer.nodeId, { enabled: false })
  expect(disabled.enabled).toBe(false)
  expect(dsh.listPeers()).toMatchObject([
    { nodeId: peer.nodeId, enabled: false, health: { status: 'disabled' } },
  ])
  expect(() => dsh.sendDm(peer.nodeId, 'main', 'blocked')).toThrow('peer_disabled')
  // Read-only browsing and local deletion stay available while disabled.
  expect(dsh.listMessages(peer.nodeId, 'main')).toMatchObject([{ id: queued.id, status: 'queued' }])

  await cw.runtime.peers.addCode(dsh.identity().pairingCode)
  const events: PeerEnvelope[] = []
  cw.runtime.onEnvelope((envelope) => {
    events.push(envelope)
  })
  now += 1500
  const reenabled = await dsh.updatePeer(peer.nodeId, { enabled: true })
  expect(reenabled.enabled).toBe(true)
  await vi.waitFor(() =>
    expect(dsh.listMessages(peer.nodeId, 'main')).toMatchObject([
      { id: queued.id, status: 'sent' },
    ]),
  )
  expect(events).toHaveLength(1)
})

it('validates and normalizes explicit direct endpoint overrides', async () => {
  const dsh = await human(await tempDir())
  const identity = await createImNodeIdentity({ actors: ['main'] })
  const peer = await dsh.addPairing(await pairing(identity, 'http://127.0.0.1:1'))
  for (const endpoint of [
    'http://example.com/a2a',
    'http://example.com',
    'ftp://127.0.0.1/a2a',
    'https://user:secret@example.com/a2a',
    'https://example.com/a2a?token=abc',
    'https://example.com/a2a#fragment',
  ]) {
    await expect(dsh.updatePeer(peer.nodeId, { endpoint })).rejects.toMatchObject({
      code: 'invalid_endpoint',
    })
  }
  expect(dsh.listPeers()[0]!.endpoint).toBe('http://127.0.0.1:1/a2a')

  const loopback = await dsh.updatePeer(peer.nodeId, { endpoint: 'http://127.0.0.1:4567' })
  expect(loopback.endpoint).toBe('http://127.0.0.1:4567/a2a')
  expect(dsh.listPeers()[0]!.endpoint).toBe('http://127.0.0.1:4567/a2a')
  const https = await dsh.updatePeer(peer.nodeId, { endpoint: 'https://example.com/base/' })
  expect(https.endpoint).toBe('https://example.com/base/a2a')
  expect(https).toMatchObject({ name: 'Test peer', enabled: true, pairedAt: peer.pairedAt })
})

it('refreshes a pairing code without discarding local notes or the enable switch', async () => {
  const dsh = await human(await tempDir())
  const cw = await coworker()
  const original = await dsh.addPairing(await cw.runtime.pairingCode())
  await dsh.updatePeer(original.nodeId, { displayName: '旧备注', enabled: false })

  // Re-validating the same remote identity refreshes the pairing bundle but is
  // never allowed to reset local metadata to defaults.
  const refreshed = await dsh.addPairing(await cw.runtime.pairingCode())
  expect(refreshed).toMatchObject({
    nodeId: original.nodeId,
    name: '旧备注',
    customName: '旧备注',
    originalName: 'CoWorker',
    enabled: false,
    pairedAt: original.pairedAt,
    publicKey: original.publicKey,
  })
  expect(dsh.listPeers()).toMatchObject([
    { nodeId: original.nodeId, health: { status: 'disabled' } },
  ])
})

it('requires expectedNodeId to match the decoded pairing identity', async () => {
  const dsh = await human(await tempDir())
  const cw = await coworker()
  const code = await cw.runtime.pairingCode()
  const nodeId = cw.runtime.identity.node_id
  for (const expectedNodeId of ['im_aaaaaaaaaaaa', `${nodeId}x`, 'not a node id']) {
    await expect(dsh.addPairing(code, expectedNodeId)).rejects.toMatchObject({
      code: 'peer_mismatch',
    })
  }
  expect(dsh.listPeers()).toEqual([])
  await expect(dsh.addPairing(code, nodeId)).resolves.toMatchObject({ nodeId })
  expect(dsh.listPeers()).toMatchObject([{ nodeId }])
})

it('unbinds a peer with its relay routes, queued frames, and capability flag while keeping history', async () => {
  const dsh = await human(await tempDir())
  const partner = await human(await tempDir())
  const bystander = await human(await tempDir())
  const dshId = dsh.identity().nodeId
  const partnerPeer = await dsh.addPairing(partner.identity().pairingCode)
  const partnerId = partnerPeer.nodeId
  const bystanderId = bystander.identity().nodeId
  await dsh.addPairing(bystander.identity().pairingCode)
  await partner.addPairing(dsh.identity().pairingCode)
  // This node relays for the peer we are about to unbind.
  await dsh.setRelayRoute({
    originNodeId: partnerId,
    targetNodeId: bystanderId,
    nextHopNodeId: bystanderId,
  })
  expect(dsh.identity().capabilities?.relay).toBe(true)

  expect((await partner.sendDm(dshId, 'default', 'inbound history')).status).toBe('sent')
  expect((await dsh.sendDm(partnerId, 'default', 'sent history')).status).toBe('sent')
  await partner.updatePeer(dshId, { enabled: false })
  expect((await dsh.sendDm(partnerId, 'default', 'queued after disable')).status).toBe('queued')

  const removed = await dsh.removePeer(partnerId)
  expect(removed).toEqual({
    removed: true,
    removedRoutes: 1,
    droppedRoomOutbox: 0,
    removedFromHostedRooms: 0,
    deletedHostedOwnerRooms: 0,
    leftRemoteRooms: 0,
  })
  expect(await dsh.listRelayRoutes()).toEqual([])
  // No route originates outside this node anymore, so its relay claim drops.
  expect(dsh.identity().capabilities?.relay).toBe(false)
  expect(() => dsh.sendDm(partnerId, 'default', 'after removal')).toThrow('unknown_peer')
  expect(() => dsh.listMessages(partnerId, 'default')).toThrow('unknown_peer')

  // Without a purge, the conversation record survives; only the queued frame is
  // marked failed so it can never reach a re-paired stranger.
  await dsh.addPairing(partner.identity().pairingCode)
  expect(dsh.listMessages(partnerId, 'default').map(({ text, status }) => [text, status])).toEqual([
    ['inbound history', 'received'],
    ['sent history', 'sent'],
    ['queued after disable', 'failed'],
  ])

  await dsh.removePeer(partnerId, { purgeDmHistory: true })
  await dsh.addPairing(partner.identity().pairingCode)
  expect(dsh.listMessages(partnerId, 'default')).toEqual([])
  expect(dsh.listChatPreviews()).toEqual({ latest: [], inbound: [] })
})

it('fails closed for inbound frames from disabled or unknown peers without revealing state', async () => {
  const dsh = await human(await tempDir())
  const local = dsh.identity()
  const receiver = (await decodePairingBundle(local.pairingCode)).peerExtension!
  const disabled = await createImNodeIdentity({ actors: ['main'] })
  const unknown = await createImNodeIdentity({ actors: ['main'] })
  await dsh.addPairing(await pairing(disabled, 'http://127.0.0.1:1'))
  await dsh.updatePeer(disabled.node_id, { enabled: false })
  const before = dsh.listMessages(disabled.node_id, 'main')
  const payload: PeerDmPayload = {
    dm_id: randomUUID(),
    from_actor: 'main',
    from_name: 'Peer',
    to_actor: 'default',
    content: 'must not land',
  }

  const disabledResponse = await fetch(local.endpoint, await signedDm(disabled, receiver, payload))
  const unknownResponse = await fetch(
    local.endpoint,
    await signedDm(unknown, receiver, { ...payload, dm_id: randomUUID() }),
  )
  // A disabled peer and an unknown node are indistinguishable from outside.
  expect(disabledResponse.status).toBe(401)
  expect(unknownResponse.status).toBe(401)
  expect(await disabledResponse.text()).toBe('')
  expect(await unknownResponse.text()).toBe('')
  expect(dsh.listMessages(disabled.node_id, 'main')).toEqual(before)
  expect(() => dsh.listMessages(unknown.node_id, 'main')).toThrow('unknown_peer')
  expect(dsh.listChatPreviews()).toEqual({ latest: [], inbound: [] })
})

it('tracks passive connectivity and throttles the verification timestamp', async () => {
  let now = Date.now()
  const dsh = await human(await tempDir(), new TestCredentials(), { now: () => now })
  const cw = await coworker()
  const peer = await dsh.addPairing(await cw.runtime.pairingCode())
  await cw.runtime.peers.addCode(dsh.identity().pairingCode)

  expect((await dsh.sendDm(peer.nodeId, 'main', 'first')).status).toBe('sent')
  const first = dsh.listPeers()[0]!.health!
  expect(first).toEqual({ status: 'online', lastVerifiedAt: new Date(now).toISOString() })

  now += 30_000
  expect((await dsh.sendDm(peer.nodeId, 'main', 'second')).status).toBe('sent')
  expect(dsh.listPeers()[0]!.health).toEqual(first)

  // Exactly one 60s window later the success is persisted again.
  now += 30_000
  expect((await dsh.sendDm(peer.nodeId, 'main', 'third')).status).toBe('sent')
  expect(dsh.listPeers()[0]!.health).toEqual({
    status: 'online',
    lastVerifiedAt: new Date(now).toISOString(),
  })
})

it('records unauthorized and unreachable delivery failures as fixed categories', async () => {
  const dsh = await human(await tempDir())
  const unpaired = await coworker()
  const unauthorizedPeer = await dsh.addPairing(await unpaired.runtime.pairingCode())
  expect((await dsh.sendDm(unauthorizedPeer.nodeId, 'main', 'not paired yet')).status).toBe(
    'queued',
  )
  expect(
    dsh.listPeers().find((peer) => peer.nodeId === unauthorizedPeer.nodeId)?.health,
  ).toMatchObject({
    status: 'degraded',
    lastError: 'unauthorized',
    lastErrorAt: expect.any(String),
  })

  const unreachableIdentity = await createImNodeIdentity({ actors: ['main'] })
  const unreachablePeer = await dsh.addPairing(
    await pairing(unreachableIdentity, 'http://127.0.0.1:1'),
  )
  expect((await dsh.sendDm(unreachablePeer.nodeId, 'main', 'no listener')).status).toBe('queued')
  expect(
    dsh.listPeers().find((peer) => peer.nodeId === unreachablePeer.nodeId)?.health,
  ).toMatchObject({ status: 'degraded', lastError: 'unreachable' })
})

it('summarizes the outbox without frame contents and rejects concurrent flushes', async () => {
  const now = Date.now()
  const dsh = await human(await tempDir(), new TestCredentials(), { now: () => now })
  let requests = 0
  const target = await listen((req, res) => {
    requests += 1
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      res.writeHead(503).end()
    })()
  })
  const identity = await createImNodeIdentity({ actors: ['main'] })
  const peer = await dsh.addPairing(await pairing(identity, target.endpoint))
  const queued = await dsh.sendDm(peer.nodeId, 'main', 'secret payload text')
  expect(queued.status).toBe('queued')
  expect(requests).toBe(1)

  const summary = await dsh.outboxSummary()
  expect(summary.totals).toEqual({ dmQueued: 1, dmFailed: 0, roomPending: 0, relayQueued: 0 })
  expect(summary.byPeer).toHaveLength(1)
  expect(summary.byPeer[0]).toMatchObject({
    nodeId: peer.nodeId,
    dmQueued: 1,
    dmFailed: 0,
    nextAttemptAt: new Date(now + 1000).toISOString(),
  })
  // Only counts and fixed categories leave the Host, never the queued frame.
  expect(JSON.stringify(summary)).not.toContain('secret payload text')
  expect(summary.byPeer[0]).not.toHaveProperty('frame')
  expect(summary.byPeer[0]).not.toHaveProperty('text')

  const flushing = dsh.outboxFlush()
  await expect(dsh.outboxFlush()).rejects.toMatchObject({ code: 'operation_pending' })
  await flushing
  await vi.waitFor(() => expect(requests).toBe(2))
  await expect
    .poll(async () => (await dsh.outboxSummary()).byPeer[0]?.nextAttemptAt)
    .toBe(new Date(now + 2000).toISOString())
})

it('drops only failed outbound queue rows, optionally scoped to one peer', async () => {
  let now = Date.now()
  const dsh = await human(await tempDir(), new TestCredentials(), { now: () => now })
  const cw = await coworker()
  const cwPeer = await dsh.addPairing(await cw.runtime.pairingCode())
  await cw.runtime.peers.addCode(dsh.identity().pairingCode)
  expect((await dsh.sendDm(cwPeer.nodeId, 'main', 'sent history')).status).toBe('sent')
  const tools = new ImToolService({ resolveContext: () => ({ im: cw.runtime }) })
  await tools.send('main', 'CoWorker', {
    participant_id: `peer:${dsh.identity().nodeId}:default`,
    message: 'received history',
  })

  const firstUnreachable = await createImNodeIdentity({ actors: ['main'] })
  const secondUnreachable = await createImNodeIdentity({ actors: ['main'] })
  const firstPeer = await dsh.addPairing(await pairing(firstUnreachable, 'http://127.0.0.1:1'))
  const secondPeer = await dsh.addPairing(await pairing(secondUnreachable, 'http://127.0.0.1:1'))
  expect((await dsh.sendDm(firstPeer.nodeId, 'main', 'failed first')).status).toBe('queued')
  expect((await dsh.sendDm(secondPeer.nodeId, 'main', 'failed second')).status).toBe('queued')

  // Past the 23h envelope TTL the queued rows can only be marked failed.
  now += 24 * 60 * 60 * 1000
  await expect.poll(() => dsh.listMessages(firstPeer.nodeId, 'main')[0]?.status).toBe('failed')
  await expect.poll(() => dsh.listMessages(secondPeer.nodeId, 'main')[0]?.status).toBe('failed')
  const history = dsh.listMessages(cwPeer.nodeId, 'main')
  expect(history).toHaveLength(2)

  expect(await dsh.outboxDropFailed(firstPeer.nodeId)).toEqual({ removed: 1 })
  expect(dsh.listMessages(firstPeer.nodeId, 'main')).toEqual([])
  expect(dsh.listMessages(secondPeer.nodeId, 'main')).toMatchObject([
    { text: 'failed second', status: 'failed' },
  ])
  const scoped = await dsh.outboxSummary()
  expect(scoped.byPeer.find((entry) => entry.nodeId === firstPeer.nodeId)?.dmFailed).toBe(0)
  expect(scoped.byPeer.find((entry) => entry.nodeId === secondPeer.nodeId)?.dmFailed).toBe(1)
  // The scoped drop must never touch sent or received conversation history.
  expect(dsh.listMessages(cwPeer.nodeId, 'main')).toEqual(history)

  expect(await dsh.outboxDropFailed()).toEqual({ removed: 1 })
  expect((await dsh.outboxSummary()).totals).toEqual({
    dmQueued: 0,
    dmFailed: 0,
    roomPending: 0,
    relayQueued: 0,
  })
  expect(dsh.listMessages(cwPeer.nodeId, 'main')).toEqual(history)
})

it('reports a per-peer room outbox backlog through describePeers', async () => {
  const dsh = await human(await tempDir())
  const cw = await coworker()
  const cwPeer = await dsh.addPairing(await cw.runtime.pairingCode())
  const deadHost = await createImNodeIdentity({
    actors: ['main'],
    capabilities: { participant: true, relay: false, host: true },
  })
  const hostPeer = await dsh.addPairing(await pairing(deadHost, 'http://127.0.0.1:1'))
  expect(hostPeer.canHost).toBe(true)

  const created = await dsh.createRoom(
    { room_id: 'pending-room', kind: 'group', name: 'Pending room' },
    hostPeer.nodeId,
  )
  expect(created).toMatchObject({ status: 'pending' })

  const peers = await dsh.describePeers()
  const hostView = peers.find((peer) => peer.nodeId === hostPeer.nodeId)!
  expect(typeof hostView.outbox?.roomPending).toBe('number')
  expect(hostView.outbox?.roomPending).toBeGreaterThan(0)
  expect(hostView.outbox).toMatchObject({ dmQueued: 0, dmFailed: 0, relayQueued: 0 })
  expect(peers.find((peer) => peer.nodeId === cwPeer.nodeId)?.outbox?.roomPending).toBe(0)
  // The synchronous view has no access to the sequence-ordered room store.
  expect(dsh.listPeers().find((peer) => peer.nodeId === hostPeer.nodeId)?.outbox?.roomPending).toBe(
    0,
  )
})

it('marks a peer online on verified inbound DMs and clears prior delivery errors', async () => {
  let now = Date.now()
  const dsh = await human(await tempDir(), new TestCredentials(), { now: () => now })
  const partner = await human(await tempDir(), new TestCredentials(), { now: () => now })
  const partnerPeer = await dsh.addPairing(partner.identity().pairingCode)
  expect(dsh.listPeers()[0]?.health?.status).toBe('unknown')

  // Sending before mutual pairing degrades passive health to unauthorized.
  expect((await dsh.sendDm(partnerPeer.nodeId, 'default', 'before mutual pair')).status).toBe(
    'queued',
  )
  expect(dsh.listPeers()[0]?.health).toMatchObject({
    status: 'degraded',
    lastError: 'unauthorized',
  })

  // Once the partner pairs and sends a verified inbound DM, passive health recovers.
  await partner.addPairing(dsh.identity().pairingCode)
  now += 5_000
  expect((await partner.sendDm(dsh.identity().nodeId, 'default', 'hello inbound')).status).toBe(
    'sent',
  )
  expect(dsh.listPeers()[0]?.health).toEqual({
    status: 'online',
    lastVerifiedAt: new Date(now).toISOString(),
  })
})

it('flushes backed-off room outbox frames immediately, rejects disabled routes, and surfaces retained failed rows', async () => {
  const now = Date.now()
  let roomAttempts = 0
  const roomSink = await listen((req, res) => {
    roomAttempts += 1
    void (async () => {
      for await (const chunk of req) {
        void chunk
      }
      res.writeHead(503).end()
    })()
  })
  const dsh = await human(await tempDir(), new TestCredentials(), {
    now: () => now,
    retryIntervalMs: 60_000,
  })
  const hostId = await createImNodeIdentity({
    actors: ['main'],
    capabilities: { participant: true, relay: false, host: true },
  })
  const otherId = await createImNodeIdentity({ actors: ['main'] })
  const hostPeer = await dsh.addPairing(await pairing(hostId, roomSink.endpoint))
  const otherPeer = await dsh.addPairing(await pairing(otherId, 'http://127.0.0.1:1'))

  // A disabled peer cannot be added to a multi-hop route.
  await dsh.updatePeer(otherPeer.nodeId, { enabled: false })
  await expect(
    dsh.setRelayRoute({
      originNodeId: dsh.identity().nodeId,
      targetNodeId: hostPeer.nodeId,
      nextHopNodeId: otherPeer.nodeId,
    }),
  ).rejects.toMatchObject({ code: 'peer_disabled' })

  // A backed-off room frame retries immediately on outboxFlush even before backoff expires.
  await dsh.createRoom(
    { room_id: 'backoff-room', kind: 'group', name: 'Backoff room' },
    hostPeer.nodeId,
  )
  expect(roomAttempts).toBe(1)
  await dsh.outboxFlush(hostPeer.nodeId)
  expect(roomAttempts).toBe(2)

  // Unbinding without purge turns queued DMs into failed rows that outboxSummary still reports.
  await dsh.sendDm(hostPeer.nodeId, 'main', 'queued before unbind')
  await dsh.removePeer(hostPeer.nodeId, { purgeDmHistory: false })
  const summary = await dsh.outboxSummary()
  expect(summary.totals.dmFailed).toBe(1)
  expect(summary.byPeer).toContainEqual(
    expect.objectContaining({ nodeId: hostPeer.nodeId, dmFailed: 1 }),
  )
  expect(await dsh.outboxDropFailed()).toEqual({ removed: 1 })
  expect((await dsh.outboxSummary()).totals.dmFailed).toBe(0)
})

it('probes peer connectivity across unilateral, mutual, unreachable, and disabled states without side effects', async () => {
  const dsh = await human(await tempDir())
  const cw = await coworker()
  const cwPeer = await dsh.addPairing(await cw.runtime.pairingCode())

  // Unilateral pairing: CoWorker has not imported DSH yet -> 401 unauthorized.
  const unilateral = await dsh.probePeer(cwPeer.nodeId)
  expect(unilateral).toMatchObject({
    nodeId: cwPeer.nodeId,
    ok: false,
    status: 'degraded',
    error: 'unauthorized',
    transportMode: 'direct',
  })
  expect(dsh.listPeers().find((peer) => peer.nodeId === cwPeer.nodeId)?.health).toMatchObject({
    status: 'degraded',
    lastError: 'unauthorized',
  })
  expect(dsh.listMessages(cwPeer.nodeId, 'main')).toEqual([])
  expect(dsh.listChatPreviews()).toEqual({ latest: [], inbound: [] })

  // Mutual pairing: CoWorker accepts the transient ping without emitting a DM.
  await cw.runtime.peers.addCode(dsh.identity().pairingCode)
  const beforeRequests = cw.requests.length
  const [first, coalesced] = await Promise.all([
    dsh.probePeer(cwPeer.nodeId),
    dsh.probePeer(cwPeer.nodeId),
  ])
  expect(first).toEqual(coalesced)
  expect(first).toMatchObject({
    nodeId: cwPeer.nodeId,
    ok: true,
    status: 'online',
    transportMode: 'direct',
  })
  expect(cw.requests.length).toBe(beforeRequests + 1)
  expect(dsh.listPeers().find((peer) => peer.nodeId === cwPeer.nodeId)?.health?.status).toBe(
    'online',
  )
  expect(dsh.listMessages(cwPeer.nodeId, 'main')).toEqual([])
  expect(await dsh.listRoomInbox()).toEqual([])

  // DSH <-> DSH probe marks both sides online and leaves DM/inbox untouched.
  const partner = await human(await tempDir())
  const partnerPeer = await dsh.addPairing(partner.identity().pairingCode)
  await partner.addPairing(dsh.identity().pairingCode)
  expect(await dsh.probePeer(partnerPeer.nodeId)).toMatchObject({
    nodeId: partnerPeer.nodeId,
    ok: true,
    status: 'online',
    transportMode: 'direct',
  })
  expect(
    partner.listPeers().find((peer) => peer.nodeId === dsh.identity().nodeId)?.health?.status,
  ).toBe('online')
  expect(partner.listMessages(dsh.identity().nodeId, 'default')).toEqual([])
  expect(partner.listChatPreviews()).toEqual({ latest: [], inbound: [] })
  expect(await partner.listRoomInbox()).toEqual([])

  // Disabled partner fails closed (401) for inbound ping frames too.
  await partner.updatePeer(dsh.identity().nodeId, { enabled: false })
  expect(await dsh.probePeer(partnerPeer.nodeId)).toMatchObject({
    nodeId: partnerPeer.nodeId,
    ok: false,
    status: 'degraded',
    error: 'unauthorized',
  })

  // Locally disabled peer returns disabled without network I/O.
  await dsh.updatePeer(partnerPeer.nodeId, { enabled: false })
  expect(await dsh.probePeer(partnerPeer.nodeId)).toMatchObject({
    nodeId: partnerPeer.nodeId,
    ok: false,
    status: 'disabled',
  })

  // Unreachable endpoint reports unreachable.
  const dead = await createImNodeIdentity({ actors: ['main'] })
  const deadPeer = await dsh.addPairing(await pairing(dead, 'http://127.0.0.1:1'))
  expect(await dsh.probePeer(deadPeer.nodeId)).toMatchObject({
    nodeId: deadPeer.nodeId,
    ok: false,
    status: 'degraded',
    error: 'unreachable',
    transportMode: 'direct',
  })
})

it('round-trips direct messages between DSH and CoWorker through ImAttentionBridge and ImToolService', async () => {
  const dsh = await human(await tempDir())
  const cw = await coworker()
  const cwPeer = await dsh.addPairing(await cw.runtime.pairingCode())
  await cw.runtime.peers.addCode(dsh.identity().pairingCode)

  const mailbox = new MailboxStore(':memory:')
  const shortTerm = new ShortTermMemory(':memory:')
  const inbox = new InboxWatcher()
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 60_000 })
  const router = new AttentionRouter({ mailbox, feedbackScheduler: scheduler })
  const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: await tempDir() })
  router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })
  const bridge = new ImAttentionBridge({ runtime: cw.runtime, router, mailbox })
  cleanups.push(async () => {
    bridge.close()
    router.shutdown()
    scheduler.close()
    mailbox.close()
    shortTerm.close()
  })

  const observed: Array<{ participant_id: string; content: string }> = []
  inbox.addObserver((event) =>
    observed.push({ participant_id: event.participant_id, content: event.content }),
  )

  expect((await dsh.sendDm(cwPeer.nodeId, 'main', '你好 CoWorker')).status).toBe('sent')
  await vi.waitFor(() => expect(observed).toHaveLength(1), { timeout: 3000 })

  const tools = new ImToolService({ resolveContext: () => ({ im: cw.runtime }) })
  const replyAddress = observed[0]!.participant_id
  expect(replyAddress).toBe(`peer:${dsh.identity().nodeId}:default`)
  expect(tools.isDestination(replyAddress)).toBe(true)

  const connections = await tools.listConnections('main')
  expect(connections.map((entry) => entry.participant_id)).toContain(replyAddress)

  await tools.send('main', 'CoWorker', {
    participant_id: replyAddress,
    message: '收到，这里是 CoWorker 回复',
  })
  await vi.waitFor(
    () =>
      expect(dsh.listMessages(cwPeer.nodeId, 'main')).toContainEqual(
        expect.objectContaining({
          direction: 'inbound',
          text: '收到，这里是 CoWorker 回复',
        }),
      ),
    { timeout: 3000 },
  )
})

it('exchanges encrypted 1v1 DM attachments in both directions between DSH and CoWorker', async () => {
  const dshDir = await tempDir()
  const dsh = await human(dshDir)
  const cw = await coworker()
  const cwPeer = await dsh.addPairing(await cw.runtime.pairingCode())
  await cw.runtime.peers.addCode(dsh.identity().pairingCode)

  const mailbox = new MailboxStore(':memory:')
  const shortTerm = new ShortTermMemory(':memory:')
  const inbox = new InboxWatcher()
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 60_000 })
  const router = new AttentionRouter({ mailbox, feedbackScheduler: scheduler })
  const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: await tempDir() })
  router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })
  const bridge = new ImAttentionBridge({ runtime: cw.runtime, router, mailbox })
  cleanups.push(async () => {
    bridge.close()
    router.shutdown()
    scheduler.close()
    mailbox.close()
    shortTerm.close()
  })

  const observed: Array<{
    participant_id: string
    content: string
    attachments?: Array<{
      filename: string
      media_type: string
      saved_path: string
      data?: string | null
    }>
  }> = []
  inbox.addObserver((event) =>
    observed.push({
      participant_id: event.participant_id,
      content: event.content,
      attachments: event.attachments,
    }),
  )

  // 1. DSH -> CoWorker attachment-only DM (empty text + text file) materializes on CoWorker.
  const outboundBytes = Buffer.from('DM attachment from DSH to CoWorker\n', 'utf8')
  const prepared = await dsh.prepareDmAttachment(
    cwPeer.nodeId,
    'brief.txt',
    'text/plain',
    outboundBytes,
  )
  const sent = await dsh.sendDm(cwPeer.nodeId, 'main', '', [prepared.attachment_id])
  expect(sent.status).toBe('sent')
  expect(sent.attachments).toEqual([
    {
      attachmentId: prepared.attachment_id,
      filename: 'brief.txt',
      size: outboundBytes.length,
      mime: 'text/plain',
    },
  ])
  await vi.waitFor(() => expect(observed).toHaveLength(1), { timeout: 5000 })
  expect(observed[0]!.attachments).toHaveLength(1)
  const receivedByCore = observed[0]!.attachments![0]!
  expect(receivedByCore).toMatchObject({
    filename: 'brief.txt',
    media_type: 'text/plain',
  })
  expect(await readFile(receivedByCore.saved_path)).toEqual(outboundBytes)

  // 2. CoWorker -> DSH DM attachment downloads cleanly on DSH without exposing manifest keys.
  const workspaceRoot = await tempDir()
  const replyBytes = Buffer.from('Reply file from CoWorker to DSH', 'utf8')
  await writeFile(join(workspaceRoot, 'reply.md'), replyBytes)
  const tools = new ImToolService({ resolveContext: () => ({ im: cw.runtime }) })
  await tools.send(
    'main',
    'CoWorker',
    {
      participant_id: `peer:${dsh.identity().nodeId}:default`,
      message: '请查收回复文件',
      attachments: [{ path: 'reply.md', media_type: 'text/markdown' }],
    },
    { workspaceRoot },
  )
  await vi.waitFor(
    () =>
      expect(
        dsh
          .listMessages(cwPeer.nodeId, 'main')
          .some((row) => row.direction === 'inbound' && row.attachments?.length === 1),
      ).toBe(true),
    { timeout: 5000 },
  )
  const listed = dsh.listMessages(cwPeer.nodeId, 'main')
  expect(JSON.stringify(listed)).not.toContain('file_key')
  expect(JSON.stringify(listed)).not.toContain('blob_token')
  const inbound = listed.find((row) => row.direction === 'inbound')!
  const ref = inbound.attachments![0]!
  expect(ref).toMatchObject({ filename: 'reply.md', size: replyBytes.length })
  const opened = await dsh.openDmAttachment(cwPeer.nodeId, 'main', inbound.id, ref.attachmentId)
  expect(Buffer.from(opened.bytes)).toEqual(replyBytes)
  expect(dsh.dmAttachmentProgress(cwPeer.nodeId, 'main', inbound.id, ref.attachmentId)).toEqual({
    cachedBytes: replyBytes.length,
    size: replyBytes.length,
  })

  // Deleting the DM immediately revokes download access.
  dsh.deleteDm(cwPeer.nodeId, 'main')
  await expect(
    dsh.openDmAttachment(cwPeer.nodeId, 'main', inbound.id, ref.attachmentId),
  ).rejects.toThrow('attachment_not_found')
})

it('migrates legacy human_dm tables without attachments_json and uploads attachments on outbox retry', async () => {
  const dir = await tempDir()
  const dbPath = join(dir, 'human.sqlite')
  const legacyDb = new DatabaseSync(dbPath)
  legacyDb.exec(`
    CREATE TABLE human_dm (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      peer_node_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      status TEXT NOT NULL,
      event_id TEXT,
      frame TEXT,
      expires_at INTEGER,
      next_attempt INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      UNIQUE (peer_node_id, actor_id, direction, id),
      UNIQUE (peer_node_id, event_id)
    );
  `)
  legacyDb.close()

  const dsh = await human(dir)
  const partner = await human(await tempDir())
  const partnerPeer = await dsh.addPairing(partner.identity().pairingCode)

  // Partner hasn't paired yet -> DM queues on DSH.
  const payloadBytes = Buffer.from('queued-dm-file-bytes', 'utf8')
  const staged = await dsh.prepareDmAttachment(
    partnerPeer.nodeId,
    'queued.txt',
    'text/plain',
    payloadBytes,
  )
  const queued = await dsh.sendDm(partnerPeer.nodeId, 'default', '离线后重试附件', [
    staged.attachment_id,
  ])
  expect(queued.status).toBe('queued')

  // Partner pairs; outbox retry delivers the DM and pushes encrypted chunks so partner can open it.
  await partner.addPairing(dsh.identity().pairingCode)
  await dsh.outboxFlush(partnerPeer.nodeId)
  await vi.waitFor(
    () =>
      expect(partner.listMessages(dsh.identity().nodeId, 'default')).toMatchObject([
        { text: '离线后重试附件', attachments: [{ filename: 'queued.txt' }] },
      ]),
    { timeout: 5000 },
  )
  const received = partner.listMessages(dsh.identity().nodeId, 'default')[0]!
  const opened = await partner.openDmAttachment(
    dsh.identity().nodeId,
    'default',
    received.id,
    received.attachments![0]!.attachmentId,
  )
  expect(Buffer.from(opened.bytes)).toEqual(payloadBytes)
})
