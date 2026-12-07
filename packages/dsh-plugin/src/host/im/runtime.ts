import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import {
  buildImA2aAgentCard,
  createPeerEventId,
  createPeerRelayFrame,
  decodePairingBundle,
  decryptEnvelopeForRecipient,
  encodePairingBundle,
  IM_PAIRING_BUNDLE_PREFIX,
  isImAddress,
  publicImIdentity,
  signEnvelope,
  signHopRequest,
  validatePeerRelayFrame,
  verifyEnvelope,
  verifyHopRequestSignature,
  type ImNodeIdentity,
  type PeerDmPayload,
} from '@virtualbeings/im-proto/wire'
import { HUMAN_ACTOR, loadHumanIdentity, type HumanCredentials } from './identity.js'
import { HumanImStore, type PendingMessage, type StoredPeer } from './store.js'
import { directEndpoint, LOOPBACK, MAX_FRAME_BYTES, postFrame, readBody } from './transport.js'

export type { HumanCredentials } from './identity.js'

export interface HumanImIdentity {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
}

export interface HumanImPeer {
  nodeId: string
  name: string
  endpoint: string
  actors: string[]
}

export interface HumanImMessage {
  id: string
  peerNodeId: string
  actorId: string
  direction: 'inbound' | 'outbound'
  text: string
  timestamp: string
  status: 'received' | 'queued' | 'sent' | 'failed'
}

export type HumanImErrorCode =
  | 'invalid_pairing'
  | 'invalid_message'
  | 'unknown_peer'
  | 'unknown_actor'
  | 'invalid_limit'
  | 'outbox_full'

export class HumanImError extends Error {
  constructor(readonly code: HumanImErrorCode) {
    super(code)
    this.name = 'HumanImError'
  }
}

export interface HumanImRuntimeOptions<Key extends string = string> {
  credentials: HumanCredentials<Key>
  credentialKey: Key
  databasePath: string
  label?: string
  /** Explicit test or deployment override. Omit to reuse the persisted loopback port. */
  port?: number
  now?: () => number
  retryIntervalMs?: number
}

const MAX_TEXT_BYTES = 8 * 1024
const MAX_PAIRING_BYTES = 16 * 1024
const MAX_REQUESTS = 16
const MAX_SENDS = 4
const OUTBOX_TTL = 23 * 60 * 60 * 1000
const DECODER = new TextDecoder('utf-8', { fatal: true })

function publicPeer(peer: StoredPeer): HumanImPeer {
  return {
    nodeId: peer.identity.node_id,
    name: peer.name,
    endpoint: peer.endpoint,
    actors: [...peer.actors],
  }
}

function validText(text: unknown): text is string {
  return (
    typeof text === 'string' && Boolean(text.trim()) && Buffer.byteLength(text) <= MAX_TEXT_BYTES
  )
}

function fail(status: number, res: ServerResponse): void {
  res.writeHead(status, { connection: 'close' }).end()
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen({ host: LOOPBACK, port, exclusive: true }, () => {
      server.off('error', onError)
      const address = server.address()
      if (!address || typeof address === 'string')
        reject(new Error('human_im_listener_unavailable'))
      else resolve(address.port)
    })
  })
}

/** Direct text DM node. The Host UI is the only caller of the human send operation. */
export class HumanImRuntime {
  readonly #identity: ImNodeIdentity
  private view?: HumanImIdentity
  private readonly server: Server
  private readonly abort = new AbortController()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly sends = new Set<number>()
  private requests = 0
  private retryTimer?: ReturnType<typeof setInterval>
  private closing?: Promise<void>

  private constructor(
    identity: ImNodeIdentity,
    private readonly name: string,
    private readonly store: HumanImStore,
    private readonly now: () => number,
  ) {
    this.#identity = identity
    this.server = createServer(
      {
        maxHeaderSize: 8192,
        headersTimeout: 5000,
        requestTimeout: 10000,
        connectionsCheckingInterval: 1000,
      },
      (req, res) => this.handle(req, res),
    )
    this.server.maxConnections = MAX_REQUESTS * 2
    this.server.setTimeout(10000, (socket) => socket.destroy())
  }

  static async start<Key extends string>(
    options: HumanImRuntimeOptions<Key>,
  ): Promise<HumanImRuntime> {
    if (options.databasePath !== ':memory:') {
      await mkdir(dirname(options.databasePath), { recursive: true, mode: 0o700 })
    }
    const store = new HumanImStore(options.databasePath)
    let runtime: HumanImRuntime | undefined
    try {
      const saved = store.settings()
      const identity = await loadHumanIdentity(
        options.credentials,
        options.credentialKey,
        saved?.node_id,
      )
      store.bindIdentity(identity.node_id)
      const name = options.label?.trim().slice(0, 160) || identity.node_id
      runtime = new HumanImRuntime(identity, name, store, options.now ?? Date.now)
      const port = await listen(runtime.server, options.port ?? saved?.port ?? 0)
      if (options.port === undefined) store.retainPort(port)
      const endpoint = `http://${LOOPBACK}:${port}/a2a`
      const card = await buildImA2aAgentCard({
        identity: { ...publicImIdentity(identity), endpoints: [endpoint] },
        name,
        url: endpoint,
      })
      runtime.view = {
        nodeId: identity.node_id,
        actorId: HUMAN_ACTOR,
        endpoint,
        pairingCode: await encodePairingBundle(card),
      }
      runtime.retryTimer = setInterval(() => runtime?.retry(), options.retryIntervalMs ?? 1000)
      runtime.retryTimer.unref()
      runtime.retry()
      return runtime
    } catch (error) {
      if (runtime) await runtime.close()
      else store.close()
      throw error
    }
  }

  identity(): HumanImIdentity {
    this.assertActive()
    return { ...this.view! }
  }

  listPeers(): HumanImPeer[] {
    this.assertActive()
    return this.store.peers().map(publicPeer)
  }

  addPairing(code: string): Promise<HumanImPeer> {
    this.assertActive()
    return this.track(this.pair(code))
  }

  private async pair(code: string): Promise<HumanImPeer> {
    let peer: StoredPeer
    try {
      if (
        typeof code !== 'string' ||
        code.length > MAX_PAIRING_BYTES ||
        Buffer.byteLength(code) > MAX_PAIRING_BYTES ||
        !code.trim().startsWith(IM_PAIRING_BUNDLE_PREFIX)
      ) {
        throw new TypeError('invalid_pairing')
      }
      const { card, peerExtension } = await decodePairingBundle(code)
      if (!peerExtension || peerExtension.node_id === this.#identity.node_id)
        throw new TypeError('invalid_identity')
      const actors = [...new Set(peerExtension.actors)]
      if (
        !actors.length ||
        actors.length > 128 ||
        actors.some(
          (actor) =>
            actor !== actor.trim() || !isImAddress(`peer:${peerExtension.node_id}:${actor}`),
        )
      ) {
        throw new TypeError('invalid_actor')
      }
      const endpoint = directEndpoint(card.url || peerExtension.endpoints?.[0] || '')
      peer = {
        identity: { ...peerExtension, actors, endpoints: [endpoint] },
        endpoint,
        actors,
        name: card.name.trim().slice(0, 160),
      }
    } catch {
      throw new HumanImError('invalid_pairing')
    }
    this.assertActive()
    if (!this.store.savePeer(peer)) throw new HumanImError('invalid_pairing')
    return publicPeer(peer)
  }

  listMessages(peerNodeId: string, actorId: string, limit = 100): HumanImMessage[] {
    this.peerActor(peerNodeId, actorId)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new HumanImError('invalid_limit')
    return this.store.messages(peerNodeId, actorId, limit)
  }

  sendDm(peerNodeId: string, actorId: string, text: string): Promise<HumanImMessage> {
    const peer = this.peerActor(peerNodeId, actorId)
    if (!validText(text)) throw new HumanImError('invalid_message')
    return this.track(this.send(peer, actorId, text))
  }

  private peerActor(peerNodeId: string, actorId: string): StoredPeer {
    this.assertActive()
    const peer = typeof peerNodeId === 'string' ? this.store.peer(peerNodeId) : undefined
    if (!peer) throw new HumanImError('unknown_peer')
    if (!peer.actors.includes(actorId)) throw new HumanImError('unknown_actor')
    return peer
  }

  private async send(peer: StoredPeer, actorId: string, text: string): Promise<HumanImMessage> {
    const now = this.now()
    const timestamp = new Date(now).toISOString()
    const expiresAt = now + OUTBOX_TTL
    const id = randomUUID()
    const payload: PeerDmPayload = {
      dm_id: id,
      from_actor: HUMAN_ACTOR,
      from_name: this.name,
      to_actor: actorId,
      content: text,
      attachments: [],
      extra: { auto_generated: false },
    }
    const peerNodeId = peer.identity.node_id
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.#identity.node_id,
        timestamp,
        type: 'peer.dm',
        payload,
      },
      this.#identity,
    )
    const frame = await createPeerRelayFrame(envelope, [peer.identity], {
      target_node_ids: [peerNodeId],
      priority: 'chat',
      hop_limit: 1,
      created_at: now,
      expires_at: expiresAt,
    })
    this.assertActive()
    const message: HumanImMessage = {
      id,
      peerNodeId,
      actorId,
      direction: 'outbound',
      text,
      timestamp,
      status: 'queued',
    }
    const pending = this.store.enqueue(message, JSON.stringify(frame), now, expiresAt)
    if (!pending) throw new HumanImError('outbox_full')
    return { ...message, status: await this.deliver(pending) }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (req.url !== '/a2a') return fail(404, res)
    if (req.method !== 'POST') return fail(405, res)
    if (!this.view || this.abort.signal.aborted || this.requests >= MAX_REQUESTS)
      return fail(503, res)
    this.requests += 1
    const timeout = setTimeout(() => req.destroy(), 10000)
    void this.track(
      this.receive(req, res)
        .catch(() => {
          if (!res.headersSent && !res.destroyed) fail(500, res)
        })
        .finally(() => {
          clearTimeout(timeout)
          this.requests -= 1
        }),
    )
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const nodeId = req.headers['x-im-node-id']
    const timestamp = req.headers['x-im-timestamp']
    const signature = req.headers['x-im-signature']
    if (
      typeof nodeId !== 'string' ||
      typeof timestamp !== 'string' ||
      typeof signature !== 'string'
    )
      return fail(401, res)
    const peer = this.store.peer(nodeId)
    if (!peer) return fail(401, res)
    const raw = await readBody(req, MAX_FRAME_BYTES)
    if (!raw) return fail(413, res)
    const now = this.now()
    if (
      !(await verifyHopRequestSignature(raw, nodeId, timestamp, signature, peer.identity, {
        nowMs: now,
      }))
    )
      return fail(401, res)
    let message: HumanImMessage
    let eventId: string
    try {
      const frame = validatePeerRelayFrame(JSON.parse(DECODER.decode(raw)))
      if (
        frame.origin_node_id !== nodeId ||
        frame.route_trace.length !== 1 ||
        frame.route_trace[0] !== nodeId
      )
        return fail(401, res)
      if (
        frame.target_node_ids.length !== 1 ||
        frame.target_node_ids[0] !== this.#identity.node_id ||
        frame.priority !== 'chat' ||
        frame.room_id ||
        frame.hop_limit > 4 ||
        (frame.expires_at !== undefined && frame.expires_at <= now)
      )
        return fail(422, res)
      eventId = frame.event_id
      const envelope = await decryptEnvelopeForRecipient(frame.encrypted, this.#identity, {
        event_id: eventId,
        origin_node_id: nodeId,
      })
      if (
        envelope.from_node_id !== nodeId ||
        !(await verifyEnvelope(envelope, peer.identity, { nowMs: now }))
      )
        return fail(401, res)
      if (envelope.type !== 'peer.dm') return fail(422, res)
      const payload = envelope.payload as PeerDmPayload
      if (
        payload.room_id ||
        payload.dm_id.length > 128 ||
        payload.to_actor !== HUMAN_ACTOR ||
        !peer.actors.includes(payload.from_actor) ||
        !validText(payload.content)
      )
        return fail(422, res)
      message = {
        id: payload.dm_id,
        peerNodeId: nodeId,
        actorId: payload.from_actor,
        direction: 'inbound',
        text: payload.content,
        timestamp: new Date(envelope.timestamp).toISOString(),
        status: 'received',
      }
    } catch {
      return fail(400, res)
    }
    if (this.abort.signal.aborted || res.destroyed) return
    const inserted = this.store.receive(message, eventId)
    res
      .writeHead(202, { 'content-type': 'application/json', connection: 'close' })
      .end(JSON.stringify({ accepted: true, status: inserted ? 'delivered' : 'duplicate' }))
  }

  private async deliver(pending: PendingMessage): Promise<HumanImMessage['status']> {
    if (
      this.abort.signal.aborted ||
      this.sends.size >= MAX_SENDS ||
      this.sends.has(pending.sequence)
    )
      return 'queued'
    this.sends.add(pending.sequence)
    try {
      if (pending.expiresAt <= this.now()) {
        this.store.finish(pending.sequence, 'failed')
        return 'failed'
      }
      const peer = this.store.peer(pending.peerNodeId)
      if (!peer) {
        this.store.finish(pending.sequence, 'failed')
        return 'failed'
      }
      const body = Buffer.from(pending.frame)
      const timestamp = new Date(this.now()).toISOString()
      const signature = await signHopRequest(body, this.#identity, timestamp)
      const outcome = await postFrame(
        peer.endpoint,
        body,
        {
          'x-im-node-id': this.#identity.node_id,
          'x-im-timestamp': timestamp,
          'x-im-signature': signature,
        },
        this.abort.signal,
      )
      if (this.abort.signal.aborted) return 'queued'
      if (outcome === 'retry') {
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(pending.attempts, 6))
        this.store.defer(pending, Math.min(this.now() + delay, pending.expiresAt))
        return 'queued'
      }
      this.store.finish(pending.sequence, outcome)
      return outcome
    } finally {
      this.sends.delete(pending.sequence)
    }
  }

  private retry(): void {
    if (this.abort.signal.aborted || this.sends.size >= MAX_SENDS) return
    try {
      for (const pending of this.store.due(this.now(), MAX_SENDS)) {
        void this.track(this.deliver(pending)).catch(() => undefined)
      }
    } catch {
      // A temporary SQLite failure can be retried during the next tick.
    }
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation)
    const release = () => this.operations.delete(operation)
    void operation.then(release, release)
    return operation
  }

  private assertActive(): void {
    if (!this.view || this.abort.signal.aborted) throw new Error('human_im_unavailable')
  }

  close(): Promise<void> {
    return (this.closing ??= this.stop())
  }

  private async stop(): Promise<void> {
    this.abort.abort()
    if (this.retryTimer) clearInterval(this.retryTimer)
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()))
    this.server.closeAllConnections()
    await Promise.all([closed, Promise.allSettled(this.operations)])
    this.store.close()
  }
}
