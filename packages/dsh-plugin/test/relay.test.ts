import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildImA2aAgentCard,
  createImNodeIdentity,
  createPeerEventId,
  createPeerRelayFrame,
  encodePairingBundle,
  signEnvelope,
  signHopRequest,
  verifyHopRequestSignature,
} from '@virtualbeings/im-proto/wire'
import { expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { loadConfig } from '../../core/src/runtime/config.js'
import { createImRuntime } from '../../core/src/im/runtime.js'
import { RelayClient } from '../../core/src/relay/client.js'
import {
  deriveRelayPrivateKey,
  exportRelayPrivateKeyText,
  generateRelayCommunicationToken,
  generateRelayInstanceKeyPair,
  loadRelayPublicKey,
  relayChallengePayload,
  relayKeySyncPayload,
  relayPublicKeyText,
  relaySessionPayload,
  signRelayText,
  verifyRelayText,
} from '../../core/src/relay/crypto.js'
import { HumanImRuntime } from '../src/host/im/runtime.js'
import { parseRelayEndpoint, relayImPost, relayImStream } from '../src/host/relay.js'
import { RelaySettings, type RelayCredentials } from '../src/host/relaySettings.js'
import { okValue, relayCredentialKey, startPlugin } from './pluginHarness.js'

const instanceId = 'cw_relay_fixture'
const nodeId = 'im_relayFixture'
const loopback = '127.0.0.1'
const controlPath = `/_relay/v1/coworker?instance_id=${instanceId}`
const desktopPath = `/i/${instanceId}/_relay/v1/connect`

// Model the Go relay's signed control and entry messages using real WebSockets.
// TLS and virtual HTTP run entirely inside the production Core RelayClient.
async function startRelay(
  dispatchRequest: (request: Request) => Promise<Response>,
  overrideEntryToken?: string,
) {
  const directory = await mkdtemp(join(tmpdir(), 'coworker-dsh-relay-'))
  const relayKey = generateRelayInstanceKeyPair()
  const instanceKey = generateRelayInstanceKeyPair()
  const communicationToken = generateRelayCommunicationToken()
  const server = new WebSocketServer({ host: loopback, port: 0, maxPayload: 256 * 1024 })
  let client: RelayClient | undefined
  async function close() {
    for (const ws of server.clients) ws.terminate()
    await client?.stop()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing relay listener')
    const origin = `http://${loopback}:${address.port}`
    const desktopSessions = new Map<string, WebSocket>()
    const controlId = randomUUID()
    const instancePublic = loadRelayPublicKey(instanceKey.publicKeyText)
    let control: WebSocket | undefined
    let entryPublicKey: string | undefined
    let epoch = 0
    const send = (ws: WebSocket, message: Record<string, unknown>) =>
      ws.send(JSON.stringify(message))
    const sendSession = (kind: 'open' | 'close', sessionId: string) => {
      if (control?.readyState !== WebSocket.OPEN) return
      send(control, {
        type: `session_${kind}`,
        protocol_version: 1,
        instance_id: instanceId,
        connection_id: controlId,
        session_id: sessionId,
        source_ip: loopback,
        public_origin: origin,
        signature: signRelayText(
          relayKey.privateKey,
          relaySessionPayload(
            `session-${kind}`,
            instanceId,
            controlId,
            sessionId,
            loopback,
            origin,
          ),
        ),
      })
    }
    server.on('connection', (ws, request) => {
      if (request.url !== controlPath && request.url !== desktopPath) {
        ws.close(1008)
        return
      }
      const isControl = request.url === controlPath
      if (!isControl && (!entryPublicKey || control?.readyState !== WebSocket.OPEN)) {
        ws.close(1008)
        return
      }
      const connectionId = isControl ? controlId : randomUUID()
      const nonce = randomBytes(32).toString('base64url')
      const expiresAt = Math.floor(Date.now() / 1000) + 30
      const payload = relayChallengePayload(
        isControl ? 'control' : 'desktop',
        instanceId,
        connectionId,
        nonce,
        epoch,
        expiresAt,
      )
      send(ws, {
        type: isControl ? 'control_challenge' : 'auth_challenge',
        protocol_version: 1,
        instance_id: instanceId,
        connection_id: connectionId,
        nonce,
        epoch,
        expires_at: expiresAt,
        ...(isControl ? { signature: signRelayText(relayKey.privateKey, payload) } : {}),
      })
      let authenticated = false
      let sessionId: string | undefined
      ws.on('message', (raw, binary) => {
        try {
          if (!Buffer.isBuffer(raw)) throw new Error('Unexpected WebSocket message type')
          if (authenticated && binary && isControl && control === ws) {
            const desktop = desktopSessions.get(raw.subarray(0, 16).toString('hex'))
            if (desktop?.readyState === WebSocket.OPEN) desktop.send(raw.subarray(16))
            return
          }
          if (authenticated && binary && sessionId && control?.readyState === WebSocket.OPEN) {
            control.send(Buffer.concat([Buffer.from(sessionId, 'hex'), raw]))
            return
          }
          if (binary) throw new Error('Unexpected relay binary message')
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>
          if (msg.connection_id !== connectionId || typeof msg.signature !== 'string') {
            throw new Error('Invalid relay proof')
          }
          if (!authenticated && msg.type === (isControl ? 'control_proof' : 'auth_proof')) {
            const authKey = isControl ? instancePublic : loadRelayPublicKey(entryPublicKey!)
            if (!verifyRelayText(authKey, payload, msg.signature))
              throw new Error('Bad relay proof')
            authenticated = true
            if (isControl) {
              control = ws
              send(ws, { type: 'control_ready', protocol_version: 1 })
            } else {
              sessionId = randomBytes(16).toString('hex')
              desktopSessions.set(sessionId, ws)
              sendSession('open', sessionId)
              send(ws, { type: 'auth_ok', protocol_version: 1, session_id: sessionId, epoch })
            }
            return
          }
          if (
            authenticated &&
            isControl &&
            msg.type === 'auth_key' &&
            typeof msg.public_key === 'string' &&
            msg.epoch === epoch + 1 &&
            verifyRelayText(
              instancePublic,
              relayKeySyncPayload(instanceId, connectionId, msg.public_key, msg.epoch),
              msg.signature,
            )
          ) {
            epoch = msg.epoch
            entryPublicKey = overrideEntryToken
              ? relayPublicKeyText(
                  deriveRelayPrivateKey(overrideEntryToken, instanceId, 'relay-entry-auth'),
                )
              : msg.public_key
            send(ws, { type: 'auth_key_ack', epoch })
            return
          }
          throw new Error('Unexpected relay control message')
        } catch (error) {
          ws.close(1008, error instanceof Error ? error.message : 'Relay fixture rejected message')
        }
      })
      ws.on('close', () => {
        if (sessionId) {
          desktopSessions.delete(sessionId)
          sendSession('close', sessionId)
        }
      })
    })
    const config = loadConfig({
      COWORKER_DATA_DIR: directory,
      API__COMMUNICATION_TOKEN: communicationToken,
    })
    Object.assign(config.relay, {
      enabled: true,
      url: origin,
      instanceId,
      instancePrivateKey: exportRelayPrivateKeyText(instanceKey.privateKey),
      relayPublicKey: relayKey.publicKeyText,
    })
    const relayClient = new RelayClient({ config, dispatchRequest, onPersist: () => {} })
    client = relayClient
    await relayClient.start()
    await vi.waitFor(
      () =>
        expect(relayClient.snapshot()).toMatchObject({
          status: 'connected',
          auth_key_synced: true,
        }),
      { timeout: 3000 },
    )
    return { url: `${origin}/i/${instanceId}`, communicationToken, close }
  } catch (error) {
    await close()
    throw error
  }
}

// Opt-in transport for the same end-to-end assertions, using a disposable Go Relay.
const relayAdminOrigin = process.env['COWORKER_DSH_TEST_RELAY_ADMIN']

async function startGoRelay(dispatchRequest: (request: Request) => Promise<Response>) {
  const admin = new URL(relayAdminOrigin!)
  const adminToken = process.env['COWORKER_DSH_TEST_RELAY_TOKEN']
  if (
    admin.origin !== admin.href.slice(0, -1) ||
    admin.hostname !== loopback ||
    admin.protocol !== 'http:' ||
    !adminToken
  ) {
    throw new Error('Expected a loopback HTTP Relay admin origin and COWORKER_DSH_TEST_RELAY_TOKEN')
  }
  const instances = new URL('/_relay/v1/admin/instances', admin)
  const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }
  const directory = await mkdtemp(join(tmpdir(), 'coworker-dsh-go-relay-'))
  const communicationToken = generateRelayCommunicationToken()
  const config = loadConfig({
    COWORKER_DATA_DIR: directory,
    API__COMMUNICATION_TOKEN: communicationToken,
  })
  const client = new RelayClient({ config, dispatchRequest, onPersist: () => {} })
  let createdId: string | undefined
  async function close() {
    try {
      await client.stop()
      if (createdId) {
        const response = await fetch(`${instances}/${createdId}`, {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(5_000),
          redirect: 'error',
        })
        if (!response.ok) throw new Error(`Go Relay fixture cleanup failed (${response.status})`)
        await response.body?.cancel()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  try {
    const response = await fetch(instances, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'DSH IM smoke test' }),
      signal: AbortSignal.timeout(5_000),
      redirect: 'error',
    })
    if (response.status !== 201)
      throw new Error(`Go Relay fixture provisioning failed (${response.status})`)
    const created = (await response.json()) as {
      instance?: { id?: string }
      pairing_code?: string
      relay_url?: string
    }
    const id = created.instance?.id
    if (!id || !/^cw_[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid Go Relay instance ID')
    createdId = id
    if (!created.pairing_code || !created.relay_url)
      throw new Error('Incomplete Go Relay provisioning response')
    await client.enroll(created.relay_url, created.pairing_code)
    await vi.waitFor(
      () => expect(client.snapshot()).toMatchObject({ status: 'connected', auth_key_synced: true }),
      { timeout: 10_000 },
    )
    expect(config.relay.instanceId).toBe(id)
    const url = new URL(`/i/${id}`, config.relay.url).href
    return { url, communicationToken, close }
  } catch (error) {
    await close()
    throw error
  }
}

function memoryCredentials() {
  const records = new Map<
    string,
    NonNullable<Awaited<ReturnType<RelayCredentials['readRecord']>>>
  >()
  const credentials: RelayCredentials = {
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
  return { records, credentials }
}

it('forwards a chunked, signed POST /a2a into Core and accepts a 2048-byte ACK', async () => {
  const timestamp = new Date().toISOString()
  const sender = await createImNodeIdentity({ actors: ['default'] })
  const peer = await createImNodeIdentity({ actors: ['main'] })
  const envelope = await signEnvelope(
    {
      protocol_version: 1,
      event_id: createPeerEventId(),
      from_node_id: sender.node_id,
      timestamp,
      type: 'peer.dm',
      payload: {
        dm_id: randomUUID(),
        from_actor: 'default',
        from_name: 'Test',
        to_actor: 'main',
        content: '你好',
      },
    },
    sender,
  )
  const frame = await createPeerRelayFrame(envelope, [peer], {
    target_node_ids: [peer.node_id],
    priority: 'chat',
    hop_limit: 4,
  })
  // Valid JSON padded past one request frame. The hop signature covers the padding too.
  const body = Buffer.from(JSON.stringify(frame).padEnd(72 * 1024))
  const signature = await signHopRequest(body, sender, timestamp)
  const headers = {
    'x-im-node-id': sender.node_id,
    'x-im-timestamp': timestamp,
    'x-im-signature': signature,
  }
  const dispatch = vi.fn(async (request: Request) => ({
    method: request.method,
    url: request.url,
    headers: request.headers,
    body: Buffer.from(await request.arrayBuffer()),
  }))
  const relay = await startRelay(async (request) => {
    await dispatch(request)
    return new Response(JSON.stringify({ accepted: true, status: 'delivered' }).padEnd(2048), {
      status: 202,
    })
  })
  try {
    const { credentials } = memoryCredentials()
    const settings = new RelaySettings(credentials, 'fixture')
    await settings.save(peer.node_id, relay.url, relay.communicationToken)
    const fallback = vi.fn(async () => 'sent' as const)
    await expect(
      settings.post(peer.node_id, body, headers, AbortSignal.timeout(3000), fallback),
    ).resolves.toBe('sent')
    expect(fallback).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledTimes(1)
    const received = await dispatch.mock.results[0]!.value
    expect(received.method).toBe('POST')
    expect(received.url).toBe('http://127.0.0.1/a2a')
    expect(received.headers.get('content-type')).toBe('application/json')
    expect(received.headers.get('content-length')).toBe(String(body.length))
    expect(received.headers.get('authorization')).toBeNull()
    expect(received.headers.get('x-coworker-relay-original-url')).toBe(`${relay.url}/a2a`)
    for (const [name, value] of Object.entries(headers))
      expect(received.headers.get(name)).toBe(value)
    expect(received.body.equals(body)).toBe(true)
    expect(
      await verifyHopRequestSignature(
        received.body,
        sender.node_id,
        timestamp,
        signature,
        sender.public_key,
      ),
    ).toBe(true)
  } finally {
    await relay.close()
  }
})

const runtimes = [{ name: 'fixture Relay', start: startRelay }]
if (relayAdminOrigin) runtimes.push({ name: 'Go Relay', start: startGoRelay })

it.each(runtimes)(
  'retries a persisted DSH private message through $name when delivery is unconfirmed',
  async ({ start }) => {
    const directory = await mkdtemp(join(tmpdir(), 'coworker-dsh-relay-runtime-'))
    const cleanup: Array<() => Promise<void>> = []
    try {
      const core = await createImRuntime({
        dataDir: join(directory, 'core'),
        endpoints: ['http://127.0.0.1:1/a2a'],
        name: 'CoWorker',
        actors: () => [],
      })
      cleanup.push(() => core.close())
      const delivered = vi.fn()
      core.onEnvelope(delivered)
      const attempts: Buffer[] = []
      const receipts: string[] = []
      const relay = await start(async (request) => {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/a2a')
          return new Response(null, { status: 404 })
        const body = Buffer.from(await request.arrayBuffer())
        attempts.push(body)
        const { status } = await core.receive(body, request.headers)
        receipts.push(status)
        if (receipts.length === 1) return new Response(null, { status: 503 })
        return Response.json({ accepted: true, status }, { status: 202 })
      })
      cleanup.push(relay.close)
      const { credentials } = memoryCredentials()
      const settings = new RelaySettings(credentials, 'fixture')
      const directFallback = vi.fn()
      let clock = Date.now()
      const openHuman = async () => {
        const human = await HumanImRuntime.start({
          credentials,
          credentialKey: 'fixture/human',
          databasePath: join(directory, 'human.sqlite'),
          now: () => clock,
          retryIntervalMs: 20,
          relayPost: (target, body, headers, signal, direct) =>
            settings.post(target, body, headers, signal, () => {
              directFallback(target)
              return direct()
            }),
        })
        cleanup.push(() => human.close())
        return human
      }
      const human = await openHuman()
      const sender = human.identity()
      const peer = await human.addPairing(await core.pairingCode())
      await core.peers.addCode(sender.pairingCode)
      await settings.save(peer.nodeId, relay.url, relay.communicationToken)

      const text = '从 DSH 经基础设施中继送达'
      const queued = await human.sendDm(peer.nodeId, 'main', text)
      expect(queued.status).toBe('queued')
      expect(receipts).toEqual(['delivered'])
      await human.close()

      clock += 2000
      const restarted = await openHuman()
      expect(restarted.identity().nodeId).toBe(sender.nodeId)
      await expect
        .poll(() => restarted.listMessages(peer.nodeId, 'main'))
        .toMatchObject([{ id: queued.id, status: 'sent', text }])
      expect(receipts).toEqual(['delivered', 'duplicate'])
      expect(attempts[1]).toEqual(attempts[0])
      expect(delivered).toHaveBeenCalledTimes(1)
      expect(delivered.mock.calls[0]?.[0]).toMatchObject({
        type: 'peer.dm',
        from_node_id: sender.nodeId,
        payload: { dm_id: queued.id, from_actor: 'default', to_actor: 'main', content: text },
      })
      expect(directFallback).not.toHaveBeenCalled()
    } finally {
      try {
        for (const close of cleanup.reverse()) await close()
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  },
  30_000,
)

it('rejects a wrong TLS certificate pin even after entry authentication and never falls back', async () => {
  const entryToken = generateRelayCommunicationToken()
  const dispatch = vi.fn(async () => new Response(null, { status: 202 }))
  const relay = await startRelay(dispatch, entryToken)
  try {
    const { credentials } = memoryCredentials()
    const settings = new RelaySettings(credentials, 'fixture')
    await settings.save(nodeId, relay.url, entryToken)
    const body = Buffer.from('{}')
    await expect(
      relayImPost(parseRelayEndpoint(relay.url), entryToken, body, {}, AbortSignal.timeout(3000)),
    ).rejects.toThrow('relay_certificate_pin_mismatch')
    const fallback = vi.fn(async () => 'sent' as const)
    await expect(
      settings.post(nodeId, body, {}, AbortSignal.timeout(3000), fallback),
    ).resolves.toBe('retry')
    expect(fallback).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    await relay.close()
  }
})

it('rejects an ACK that exceeds 2048 bytes across two response frames', async () => {
  const chunk = Buffer.from(JSON.stringify({ accepted: true, status: 'delivered' }).padEnd(2048))
  const relay = await startRelay(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk)
            controller.enqueue(new Uint8Array([0x20]))
            controller.close()
          },
        }),
        { status: 202 },
      ),
  )
  try {
    await expect(
      relayImPost(
        parseRelayEndpoint(relay.url),
        relay.communicationToken,
        Buffer.from('{}'),
        {},
        AbortSignal.timeout(3000),
      ),
    ).rejects.toThrow('relay_response_too_large')
  } finally {
    await relay.close()
  }
})

it('stores credentials per profile and peer, discloses only the URL, and restores direct delivery upon removal', async () => {
  const { records, credentials } = memoryCredentials()
  const settings = new RelaySettings(credentials, 'fixture')
  const otherProfile = new RelaySettings(credentials, 'other')
  const url = `https://relay.example.test/i/${instanceId}`
  const token = generateRelayCommunicationToken()
  await expect(settings.save(nodeId, `${url}?token=ignored`, token)).rejects.toMatchObject({
    code: 'invalid_relay_url',
  })
  await expect(settings.save(nodeId, url, 'short')).rejects.toMatchObject({
    code: 'invalid_relay_token',
  })
  expect(records.size).toBe(0)
  await expect(settings.save(nodeId, `${url}/`, token)).resolves.toEqual({ url })
  await expect(settings.status(nodeId)).resolves.toEqual({ url })
  await expect(otherProfile.status(nodeId)).resolves.toEqual({ url: null })
  expect(records.size).toBe(1)
  await expect(settings.remove(nodeId)).resolves.toEqual({ url: null })
  expect(records.size).toBe(0)
  const fallback = vi.fn(async () => 'sent' as const)
  await expect(
    settings.post(nodeId, Buffer.from('{}'), {}, AbortSignal.timeout(1000), fallback),
  ).resolves.toBe('sent')
  expect(fallback).toHaveBeenCalledTimes(1)
})

async function pluginPeerCode(identity: Awaited<ReturnType<typeof createImNodeIdentity>>) {
  return encodePairingBundle(
    await buildImA2aAgentCard({ identity, name: 'Relay peer', url: 'http://127.0.0.1:1/a2a' }),
  )
}

it('drops a peer relay credential on unbind and aggregates only public relay metadata', async () => {
  const plugin = await startPlugin()
  try {
    const first = await createImNodeIdentity({ actors: ['main'] })
    const second = await createImNodeIdentity({ actors: ['main'] })
    for (const identity of [first, second])
      expect(
        await plugin.call('addPairing', { code: await pluginPeerCode(identity) }),
      ).toMatchObject({ ok: true })

    const url = `https://relay.example.test/i/${instanceId}`
    const token = generateRelayCommunicationToken()
    await expect(plugin.call('relay.save', { nodeId: first.node_id, url, token })).resolves.toEqual(
      {
        ok: true,
        value: { url },
      },
    )
    const credentialKey = relayCredentialKey(plugin.profileId, first.node_id)
    expect(plugin.records.has(credentialKey)).toBe(true)
    expect(plugin.records.size).toBe(2)
    await expect(plugin.call('relay.status', { nodeId: first.node_id })).resolves.toEqual({
      ok: true,
      value: { url },
    })

    const listed = okValue<Array<Record<string, unknown>>>(await plugin.call('listPeers', {}))
    expect(listed).toHaveLength(2)
    expect(listed.find((peer) => peer['nodeId'] === first.node_id)?.['transport']).toMatchObject({
      mode: 'relay',
      relayUrl: url,
    })
    // The relay token must never cross the Host boundary.
    expect(JSON.stringify(listed)).not.toContain(token)
    expect(JSON.stringify(listed)).not.toContain('token')

    await expect(plugin.call('removePeer', { nodeId: first.node_id })).resolves.toMatchObject({
      ok: true,
      value: { removed: true, removedRoutes: 0, removedRelay: true, droppedRoomOutbox: 0 },
    })
    expect(plugin.records.has(credentialKey)).toBe(false)
    expect(plugin.records.size).toBe(1)
    // Only the relay grant is dropped; the peer's local identity grant remains.
    expect([...plugin.records.keys()]).toContain(`coworker-im/human-${plugin.profileId}`)
    // The unbound peer no longer resolves for relay management.
    await expect(plugin.call('relay.status', { nodeId: first.node_id })).resolves.toMatchObject({
      ok: false,
      error: { code: 'unknown_peer' },
    })

    const remaining = okValue<Array<Record<string, unknown>>>(await plugin.call('listPeers', {}))
    expect(remaining.map((peer) => peer['nodeId'])).toEqual([second.node_id])
    // Unbinding a peer that never had a relay credential reports removedRelay: false.
    await expect(plugin.call('removePeer', { nodeId: second.node_id })).resolves.toMatchObject({
      ok: true,
      value: { removed: true, removedRoutes: 0, removedRelay: false, droppedRoomOutbox: 0 },
    })
  } finally {
    await plugin.dispose()
  }
})

it('degrades one corrupted relay credential without hiding the other peers', async () => {
  const plugin = await startPlugin()
  try {
    const healthy = await createImNodeIdentity({ actors: ['main'] })
    const brokenPayload = await createImNodeIdentity({ actors: ['main'] })
    const brokenUrl = await createImNodeIdentity({ actors: ['main'] })
    for (const identity of [healthy, brokenPayload, brokenUrl])
      await plugin.call('addPairing', { code: await pluginPeerCode(identity) })
    const url = `https://relay.example.test/i/${instanceId}`
    const token = generateRelayCommunicationToken()
    await plugin.call('relay.save', { nodeId: healthy.node_id, url, token })
    // Credential records that no longer decode only degrade their own rows.
    plugin.records.set(relayCredentialKey(plugin.profileId, brokenPayload.node_id), {
      kind: 'grant',
      payload: 'garbage',
    })
    plugin.records.set(relayCredentialKey(plugin.profileId, brokenUrl.node_id), {
      kind: 'grant',
      payload: { url: 'http://example.com/not-a-relay', token },
    })

    const listed = okValue<Array<Record<string, unknown>>>(await plugin.call('listPeers', {}))
    expect(listed).toHaveLength(3)
    expect(listed.find((peer) => peer['nodeId'] === healthy.node_id)?.['transport']).toMatchObject({
      mode: 'relay',
      relayUrl: url,
    })
    for (const identity of [brokenPayload, brokenUrl])
      expect(
        listed.find((peer) => peer['nodeId'] === identity.node_id)?.['transport'],
      ).toMatchObject({ mode: 'relay', relayInvalid: true })
    expect(JSON.stringify(listed)).not.toContain(token)
    expect(JSON.stringify(listed)).not.toContain('garbage')
    expect(JSON.stringify(listed)).not.toContain('not-a-relay')

    // A multi-hop route takes delivery precedence over the target's own relay,
    // so listPeers keeps mode: 'multi_hop' while retaining relayUrl metadata.
    const localId = okValue<{ nodeId: string }>(await plugin.call('identity', {})).nodeId
    expect(
      await plugin.call('relayRoutes.set', {
        originNodeId: localId,
        targetNodeId: healthy.node_id,
        nextHopNodeId: brokenPayload.node_id,
      }),
    ).toMatchObject({ ok: true })
    const routed = okValue<Array<Record<string, unknown>>>(await plugin.call('listPeers', {}))
    expect(routed.find((peer) => peer['nodeId'] === healthy.node_id)?.['transport']).toMatchObject({
      mode: 'multi_hop',
      nextHopNodeId: brokenPayload.node_id,
      relayUrl: url,
    })

    // Unbinding a peer with a corrupt relay record deletes it and reports removedRelay: true.
    await expect(
      plugin.call('removePeer', { nodeId: brokenPayload.node_id }),
    ).resolves.toMatchObject({
      ok: true,
      value: { removed: true, removedRoutes: 1, removedRelay: true, droppedRoomOutbox: 0 },
    })
    expect(plugin.records.has(relayCredentialKey(plugin.profileId, brokenPayload.node_id))).toBe(
      false,
    )
  } finally {
    await plugin.dispose()
  }
})

it('probes relay-configured peers with relay transportMode and reports relay_error without direct fallback', async () => {
  const plugin = await startPlugin()
  try {
    const peerIdentity = await createImNodeIdentity({ actors: ['main'] })
    const code = await pluginPeerCode(peerIdentity)
    const initial = okValue<Record<string, unknown>>(await plugin.call('addPairing', { code }))
    expect(initial['transport']).toMatchObject({ mode: 'direct' })

    // Corrupt relay credential must keep mode: 'relay', fail with relay_error, and never hit direct.
    plugin.records.set(relayCredentialKey(plugin.profileId, peerIdentity.node_id), {
      kind: 'grant',
      payload: 'unreadable-relay-grant',
    })
    const refreshed = okValue<Record<string, unknown>>(
      await plugin.call('addPairing', { code, expectedNodeId: peerIdentity.node_id }),
    )
    expect(refreshed['transport']).toMatchObject({ mode: 'relay', relayInvalid: true })

    const probed = okValue<Record<string, unknown>>(
      await plugin.call('probePeer', { nodeId: peerIdentity.node_id }),
    )
    expect(probed).toMatchObject({
      nodeId: peerIdentity.node_id,
      ok: false,
      status: 'degraded',
      error: 'relay_error',
      transportMode: 'relay',
    })
  } finally {
    await plugin.dispose()
  }
})

it('streams SSE frames from GET /a2a/stream through Relay TLS 1.3 and posts /a2a/ack', async () => {
  const receivedAcks: string[][] = []
  const relay = await startRelay(async (request) => {
    const pathname = new URL(request.url).pathname
    if (pathname === '/a2a/stream' && request.method === 'GET') {
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('event: ready\ndata: {"node_id":"im_server123456"}\n\n'),
          )
          controller.enqueue(
            encoder.encode(
              'event: frame\nid: evt_relay_sse_1\ndata: {"type":"peer.relay","event_id":"evt_relay_sse_1"}\n\n',
            ),
          )
          controller.close()
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
    }
    if (pathname === '/a2a/ack' && request.method === 'POST') {
      const parsed = (await request.json()) as { event_ids: string[] }
      receivedAcks.push(parsed.event_ids)
      return new Response(JSON.stringify({ ok: true, acked: parsed.event_ids }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  })
  try {
    const endpoint = parseRelayEndpoint(relay.url)
    const frames: string[] = []
    let readyCount = 0
    const abort = new AbortController()
    const streamRes = await relayImStream(
      endpoint,
      relay.communicationToken,
      { 'x-im-node-id': nodeId },
      abort.signal,
      {
        onReady: () => {
          readyCount += 1
        },
        onFrame: (raw) => {
          frames.push(raw)
        },
      },
    )
    expect(streamRes.status).toBe(200)
    expect(readyCount).toBe(1)
    expect(frames).toEqual(['{"type":"peer.relay","event_id":"evt_relay_sse_1"}'])

    const ackRes = await relayImPost(
      endpoint,
      relay.communicationToken,
      Buffer.from(JSON.stringify({ event_ids: ['evt_relay_sse_1'] }), 'utf8'),
      { 'x-im-node-id': nodeId },
      abort.signal,
      '/a2a/ack',
    )
    expect(ackRes.status).toBe(200)
    expect(receivedAcks).toEqual([['evt_relay_sse_1']])
  } finally {
    await relay.close()
  }
})
