import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { RoomDmService, type RoomService, type RoomView } from '@virtualbeings/im-proto/node'
import {
  buildImA2aAgentCard,
  canonicalJson,
  createPeerEventId,
  createPeerRelayFrame,
  decodePairingBundle,
  decryptEnvelopeForRecipient,
  encodePairingBundle,
  IM_NODE_ID_PATTERN,
  IM_PAIRING_BUNDLE_PREFIX,
  IM_ROOM_DM_EXTENSION_URI,
  isImAddress,
  publicImIdentity,
  signEnvelope,
  signHopRequest,
  validatePeerRelayFrame,
  verifyEnvelope,
  verifyHopRequestSignature,
  type PeerEnvelope,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type PeerDmPayload,
  type PeerRelayFrame,
  type PeerRoomDmPayload,
} from '@virtualbeings/im-proto/wire'
import {
  HUMAN_ACTOR,
  HUMAN_MAX_HOPS,
  loadHumanIdentity,
  type HumanCredentials,
} from './identity.js'
import {
  DM_HISTORY_LIMIT,
  HumanImStore,
  type HumanRoomDmMessage,
  type PendingMessage,
  type RoomDmScope,
  type StoredPeer,
} from './store.js'
import {
  HumanRelayStore,
  HumanRooms,
  RoomError,
  type HumanImRelayRoute,
  type HumanRoomInput,
  type HumanRoomInviteInput,
  type HumanRoomPostOptions,
  type HumanVoicePresenceInput,
  type HumanVoiceSignalInput,
} from './rooms.js'
import {
  directEndpoint,
  LOOPBACK,
  MAX_FRAME_BYTES,
  postFrame,
  readBody,
  type SendOutcome,
} from './transport.js'

export type { HumanCredentials } from './identity.js'
export { RoomError } from './rooms.js'
export type {
  HumanImRelayRoute,
  HumanRoomInput,
  HumanRoomInviteInput,
  HumanRoomPostOptions,
  HumanRoomInboxItem,
  HumanRoomAttachment,
  HumanVoicePresenceInput,
  HumanVoiceSignalInput,
  RoomView,
  RoomInvite,
} from './rooms.js'
import type { RoomHooks } from './rooms.js'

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
  canHost?: boolean
}

type HumanRoomView = Omit<RoomView, 'members'> & {
  member_dm_via_host: boolean
  members: Array<Omit<RoomView['members'][number], 'identity'> & { room_dm_key_available: boolean }>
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
  | 'invalid_relay_route'
  | 'relay_routes_full'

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
  publicEndpoint?: string
  relayPost?: (
    peerNodeId: string,
    body: Buffer,
    headers: Record<string, string>,
    signal: AbortSignal,
    fallback: () => Promise<SendOutcome>,
  ) => Promise<SendOutcome>
  /**
   * Ties the collaboration platform on this device to the node from its first
   * moment: who else may act on it, and every change to a Space it hosts.
   */
  platform?: RoomHooks
  now?: () => number
  retryIntervalMs?: number
}

const MAX_TEXT_BYTES = 8 * 1024
const MAX_PAIRING_BYTES = 16 * 1024
const MAX_REQUESTS = 16
const MAX_SENDS = 4
const OUTBOX_TTL = 23 * 60 * 60 * 1000
const MAX_RELAY_SENDS = 2
const DECODER = new TextDecoder('utf-8', { fatal: true })
const MIGRATION_CARRIER = 'peer.relay.migration'
const MIGRATION_EXTENSION = 'urn:virtualbeings:im:dsh:migration-relay:1'

function parseCarrier(raw: Buffer): { frame: PeerRelayFrame; migration: boolean } {
  const value: unknown = JSON.parse(DECODER.decode(raw))
  if (value && typeof value === 'object' && 'type' in value && value.type === MIGRATION_CARRIER) {
    return {
      frame: validatePeerRelayFrame('frame' in value ? value.frame : undefined),
      migration: true,
    }
  }
  return { frame: validatePeerRelayFrame(value), migration: false }
}

function migrationBody(frame: PeerRelayFrame): Buffer {
  const { cipher, ephemeral_pub, nonce, ciphertext, recipients } = frame.encrypted
  const encrypted = {
    cipher,
    ephemeral_pub,
    nonce,
    ciphertext,
    recipients: recipients.map(({ node_id, enc_key_epoch, wrap_nonce, wrapped_dek }) => ({
      node_id,
      enc_key_epoch,
      wrap_nonce,
      wrapped_dek,
    })),
  }
  return Buffer.from(
    JSON.stringify({
      type: MIGRATION_CARRIER,
      frame: {
        type: frame.type,
        event_id: frame.event_id,
        origin_node_id: frame.origin_node_id,
        room_id: frame.room_id,
        target_node_ids: frame.target_node_ids,
        priority: frame.priority,
        hop_limit: frame.hop_limit,
        route_trace: frame.route_trace,
        encrypted,
        created_at: frame.created_at,
        expires_at: frame.expires_at,
      },
    }),
  )
}

function publicPeer(peer: StoredPeer): HumanImPeer {
  return {
    nodeId: peer.identity.node_id,
    name: peer.name,
    endpoint: peer.endpoint,
    actors: [...peer.actors],
    canHost: peer.identity.capabilities.host,
  }
}

function validText(text: unknown): text is string {
  return (
    typeof text === 'string' && Boolean(text.trim()) && Buffer.byteLength(text) <= MAX_TEXT_BYTES
  )
}

/**
 * What the collaboration platform needs of the node, and nothing more of it.
 * The runtime gives it through `platformNode()`; anything else that keeps
 * rooms may give the same.
 */
export interface PlatformNode {
  node_id: string
  /** What the person at the device is called. */
  name: string
  /** The rooms the node hosts, which are its Spaces. */
  rooms: () => RoomService
  /** A key for something of the node's own to seal with. Drawn from the node's signing key, which itself is never given out. */
  secret(label: string): Uint8Array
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
  private readonly rooms: HumanRooms
  private readonly roomDm: RoomDmService
  private readonly authenticated = new WeakMap<
    PeerRelayFrame['encrypted']['recipients'][number],
    { envelope: PeerEnvelope; migrationActors?: readonly string[] }
  >()
  private readonly abort = new AbortController()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly sends = new Set<number>()
  private roomDmSends = 0
  private relayDrain?: Promise<void>
  private requests = 0
  private retryTimer?: ReturnType<typeof setInterval>
  private closing?: Promise<void>

  private constructor(
    identity: ImNodeIdentity,
    private readonly name: string,
    private readonly store: HumanImStore,
    private readonly relay: HumanRelayStore,
    private readonly now: () => number,
    databasePath: string,
    private readonly relayPost?: HumanImRuntimeOptions['relayPost'],
    platformHooks: RoomHooks = {},
  ) {
    this.#identity = identity
    this.rooms = new HumanRooms(
      identity,
      name,
      databasePath,
      store,
      now,
      (frame, multiHop, migration) =>
        this.transmitRoom(frame, multiHop, migration).then((outcome) => outcome === 'sent'),
      async (frame) => this.receiveRoomFrame(frame),
      platformHooks,
    )
    this.roomDm = new RoomDmService(identity, this.rooms.rooms, {
      now,
      transmit: (nodeId, payload) => this.transmitRoomDm(nodeId, payload),
      receive: (envelope) => {
        this.assertActive()
        const p = envelope.payload
        return store.saveRoomDm(
          {
            id: p.dm_id,
            roomId: p.room_id!,
            hostNodeId: p.host_node_id!,
            peerNodeId: envelope.from_node_id,
            actorId: p.from_actor,
            direction: 'inbound',
            text: p.content,
            timestamp: new Date(envelope.timestamp).toISOString(),
            status: 'received',
          },
          envelope.from_node_id,
          envelope.event_id,
        )
      },
    })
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
    let relay: HumanRelayStore | undefined
    try {
      const saved = store.settings()
      const identity = await loadHumanIdentity(
        options.credentials,
        options.credentialKey,
        saved?.node_id,
      )
      store.bindIdentity(identity.node_id)
      relay = new HumanRelayStore(options.databasePath)
      const name = options.label?.trim().slice(0, 160) || identity.node_id
      runtime = new HumanImRuntime(
        identity,
        name,
        store,
        relay,
        options.now ?? Date.now,
        options.databasePath,
        options.relayPost,
        options.platform,
      )
      await runtime.rooms.start()
      const port = await listen(runtime.server, options.port ?? saved?.port ?? 0)
      if (options.port === undefined) store.retainPort(port)
      const endpoint = options.publicEndpoint
        ? directEndpoint(options.publicEndpoint)
        : `http://${LOOPBACK}:${port}/a2a`
      if (options.publicEndpoint && !endpoint.startsWith('https://'))
        throw new TypeError('invalid_endpoint')
      identity.endpoints = [endpoint]
      await runtime.refreshIdentity(endpoint)
      runtime.retryTimer = setInterval(() => runtime?.retry(), options.retryIntervalMs ?? 1000)
      runtime.retryTimer.unref()
      runtime.retry()
      return runtime
    } catch (error) {
      if (runtime) await runtime.close()
      else {
        relay?.close()
        store.close()
      }
      throw error
    }
  }

  /**
   * For the collaboration platform on this device: the node's id, the rooms it
   * hosts, and a key drawn from its own.
   */
  platformNode(): PlatformNode {
    return {
      node_id: this.#identity.node_id,
      name: this.name,
      rooms: () => this.rooms.rooms,
      secret: (label) =>
        createHmac('sha256', this.#identity.private_key)
          .update(`coworker-platform:${this.#identity.node_id}:${label}`)
          .digest(),
    }
  }

  listRooms(): HumanRoomView[] {
    this.assertActive()
    return this.rooms.list().map((room) => ({
      ...room,
      member_dm_via_host: this.supportsRoomDm(room.host_node_id),
      members: room.members.map(({ identity, ...member }) => ({
        ...member,
        room_dm_key_available: identity?.node_id === member.node_id,
      })),
    }))
  }
  listHostedRooms(): ReturnType<HumanRooms['listHosted']> {
    this.assertActive()
    return this.track(this.rooms.listHosted())
  }
  retireHostedRoom(roomId: string) {
    this.assertActive()
    return this.track(this.rooms.retireHosted(roomId))
  }
  listRoomInvites() {
    this.assertActive()
    return this.rooms.invites()
  }
  listRoomInbox() {
    this.assertActive()
    return this.track(this.rooms.listInbox())
  }
  readRoomInbox(id: string) {
    this.assertActive()
    return this.track(this.rooms.readInbox(id))
  }
  createRoom(input: HumanRoomInput, hostNodeId?: string) {
    this.assertActive()
    return this.track(this.rooms.create(input, hostNodeId))
  }
  syncRoom(roomId: string, hostNodeId: string) {
    this.assertActive()
    return this.track(this.rooms.sync(roomId, hostNodeId))
  }
  postRoom(roomId: string, hostNodeId: string, content: string, options?: HumanRoomPostOptions) {
    this.assertActive()
    return this.track(this.rooms.post(roomId, hostNodeId, content, options))
  }
  roomAction(roomId: string, hostNodeId: string, action: string, params?: Record<string, unknown>) {
    this.assertActive()
    return this.track(this.rooms.action(roomId, hostNodeId, action, params))
  }
  issueRoomInvite(input: HumanRoomInviteInput) {
    this.assertActive()
    return this.track(this.rooms.issueInvite(input))
  }
  respondRoomInvite(inviteId: string, decision: 'accept' | 'decline') {
    this.assertActive()
    return this.track(this.rooms.respondInvite(inviteId, decision))
  }
  prepareRoomAttachment(
    roomId: string,
    hostNodeId: string,
    filename: string,
    mime: string,
    bytes: Uint8Array,
  ) {
    this.assertActive()
    return this.track(this.rooms.prepareAttachment(roomId, hostNodeId, filename, mime, bytes))
  }
  roomAttachmentProgress(roomId: string, hostNodeId: string, seq: number, attachmentId: string) {
    this.assertActive()
    return this.rooms.attachmentProgress(roomId, hostNodeId, seq, attachmentId)
  }
  openRoomAttachment(
    roomId: string,
    hostNodeId: string,
    seq: number,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    this.assertActive()
    return this.track(this.rooms.openAttachment(roomId, hostNodeId, seq, attachmentId, signal))
  }
  setVoicePresence(roomId: string, hostNodeId: string, presence: HumanVoicePresenceInput) {
    this.assertActive()
    return this.track(this.rooms.voice.setPresence(roomId, hostNodeId, presence))
  }
  sendVoiceSignal(roomId: string, hostNodeId: string, signal: HumanVoiceSignalInput) {
    this.assertActive()
    return this.track(this.rooms.voice.sendSignal(roomId, hostNodeId, signal))
  }
  pollRoomVoice(roomId: string, hostNodeId: string, cursor = 0) {
    this.assertActive()
    return this.rooms.voice.poll(roomId, hostNodeId, cursor)
  }

  identity(): HumanImIdentity {
    this.assertActive()
    return { ...this.view! }
  }

  private async refreshIdentity(endpoint: string) {
    const identity = publicImIdentity(this.#identity)
    identity.capabilities.relay = this.relay
      .routes()
      .some((route) => route.originNodeId !== identity.node_id)
    const card = await buildImA2aAgentCard({ identity, name: this.name, url: endpoint })
    card.capabilities?.extensions?.push(
      { uri: MIGRATION_EXTENSION, required: false },
      { uri: IM_ROOM_DM_EXTENSION_URI, required: false },
    )
    const pairingCode = await encodePairingBundle(card)
    this.view = { nodeId: identity.node_id, actorId: HUMAN_ACTOR, endpoint, pairingCode }
  }

  async listRelayRoutes(): Promise<HumanImRelayRoute[]> {
    this.assertActive()
    return this.relay.routes()
  }

  setRelayRoute(
    route: Omit<HumanImRelayRoute, 'nextHopNodeId'> & { nextHopNodeId: string | null },
  ): Promise<HumanImRelayRoute[]> {
    this.assertActive()
    return this.track(this.updateRelayRoute(route))
  }

  private async updateRelayRoute({
    originNodeId,
    targetNodeId,
    nextHopNodeId,
  }: Omit<HumanImRelayRoute, 'nextHopNodeId'> & { nextHopNodeId: string | null }) {
    const local = this.#identity.node_id
    const ids =
      nextHopNodeId === null
        ? [originNodeId, targetNodeId]
        : [originNodeId, targetNodeId, nextHopNodeId]
    if (
      ids.some((id) => typeof id !== 'string' || !IM_NODE_ID_PATTERN.test(id)) ||
      targetNodeId === local ||
      originNodeId === targetNodeId ||
      nextHopNodeId === local ||
      nextHopNodeId === originNodeId ||
      (originNodeId === local && nextHopNodeId === targetNodeId)
    ) {
      throw new HumanImError('invalid_relay_route')
    }
    if (nextHopNodeId !== null && ids.some((id) => id !== local && !this.store.peer(id))) {
      throw new HumanImError('unknown_peer')
    }
    if (!this.relay.setRoute(originNodeId, targetNodeId, nextHopNodeId))
      throw new HumanImError('relay_routes_full')
    await this.refreshIdentity(this.view!.endpoint)
    return this.relay.routes()
  }

  listPeers(): HumanImPeer[] {
    this.assertActive()
    return this.store.peers().map(publicPeer)
  }

  hasPeerIdentity(nodeId: string, publicKey: string): boolean {
    this.assertActive()
    return this.store.peer(nodeId)?.identity.public_key === publicKey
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
        ...(card.capabilities?.extensions?.some(
          (extension) => extension?.uri === MIGRATION_EXTENSION,
        )
          ? { migrationRelay: true }
          : {}),
        ...(card.capabilities?.extensions?.some((entry) => entry.uri === IM_ROOM_DM_EXTENSION_URI)
          ? { roomDm: true }
          : {}),
      }
    } catch {
      throw new HumanImError('invalid_pairing')
    }
    this.assertActive()
    if (!this.store.savePeer(peer)) throw new HumanImError('invalid_pairing')
    return publicPeer(peer)
  }

  listChatPreviews() {
    this.assertActive()
    return this.store.chatPreviews()
  }

  listMessages(peerNodeId: string, actorId: string, limit = DM_HISTORY_LIMIT): HumanImMessage[] {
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

  private supportsRoomDm(hostNodeId: string) {
    return hostNodeId === this.#identity.node_id || this.store.peer(hostNodeId)?.roomDm === true
  }

  private roomDmView(scope: RoomDmScope) {
    if (!this.supportsRoomDm(scope.hostNodeId) || scope.peerNodeId === this.#identity.node_id)
      return undefined
    return this.rooms.rooms.memberDmRoomView(
      scope.roomId,
      this.#identity.node_id,
      scope.peerNodeId,
      HUMAN_ACTOR,
      scope.actorId,
      scope.hostNodeId,
    )
  }

  listRoomDmMessages(scope: RoomDmScope) {
    this.assertActive()
    if (!this.roomDmView(scope)) throw new RoomError('dm_not_allowed')
    return this.store.roomDmMessages(scope, DM_HISTORY_LIMIT)
  }

  listRoomDmPreviews() {
    this.assertActive()
    const { latest, inbound } = this.store.roomDmPreviews()
    return {
      latest: latest.filter((message) => this.roomDmView(message)),
      inbound: inbound.filter((message) => this.roomDmView(message)),
    }
  }

  async sendRoomDm(scope: RoomDmScope, text: string) {
    this.assertActive()
    if (!validText(text)) throw new HumanImError('invalid_message')
    if (!this.roomDmView(scope)) throw new RoomError('dm_not_allowed')
    if (this.roomDmSends >= MAX_SENDS) throw new RoomError('operation_pending')
    this.roomDmSends++
    try {
      return await this.track(this.persistSentRoomDm(scope, text))
    } finally {
      this.roomDmSends--
    }
  }

  private async persistSentRoomDm(scope: RoomDmScope, text: string) {
    const id = randomUUID()
    const envelope = await this.roomDm.send(
      {
        room_id: scope.roomId,
        host_node_id: scope.hostNodeId,
        to_node_id: scope.peerNodeId,
        to_actor: scope.actorId,
      },
      id,
      HUMAN_ACTOR,
      this.name,
      text,
    )
    this.assertActive()
    const message: HumanRoomDmMessage = {
      ...scope,
      id,
      text,
      direction: 'outbound',
      timestamp: envelope.timestamp,
      status: 'sent',
    }
    this.store.saveRoomDm(message, this.#identity.node_id, envelope.event_id)
    return message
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
      hop_limit: HUMAN_MAX_HOPS,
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
      const { frame, migration } = parseCarrier(raw)
      if (frame.route_trace[0] !== frame.origin_node_id || frame.route_trace.at(-1) !== nodeId)
        return fail(401, res)
      const local = this.#identity.node_id
      if (
        frame.route_trace.includes(local) ||
        new Set(frame.route_trace).size !== frame.route_trace.length ||
        frame.route_trace.length + frame.hop_limit > HUMAN_MAX_HOPS + 1 ||
        (frame.expires_at !== undefined && frame.expires_at <= now)
      )
        return fail(422, res)
      const origin = frame.origin_node_id === nodeId ? peer : this.store.peer(frame.origin_node_id)
      const target = frame.target_node_ids[0]
      const isEndpoint = frame.target_node_ids.includes(local)
      const route = migration ? this.migrationRoute(frame) : undefined
      if (migration) {
        if (!route || !target || !peer.migrationRelay) return fail(403, res)
        if (isEndpoint) {
          if (
            frame.route_trace.length !== 2 ||
            frame.hop_limit !== 0 ||
            nodeId !== route.oldHostNodeId
          )
            return fail(422, res)
        } else if (
          local !== route.oldHostNodeId ||
          frame.route_trace.length !== 1 ||
          frame.hop_limit !== 1 ||
          !this.store.peer(target)?.migrationRelay
        ) {
          return fail(403, res)
        }
      } else if (!origin) {
        return fail(401, res)
      }
      if (!isEndpoint) return this.forward(frame, nodeId, res, now, migration)
      const scopedOrigin =
        route && !origin
          ? this.rooms.migrationRelayIdentity(frame.room_id!, frame.origin_node_id, local)
          : undefined
      const originIdentity = origin?.identity ?? scopedOrigin
      if (!originIdentity) return fail(401, res)
      eventId = frame.event_id
      const envelope = await decryptEnvelopeForRecipient(frame.encrypted, this.#identity, {
        event_id: eventId,
        origin_node_id: frame.origin_node_id,
        ...(frame.room_id ? { room_id: frame.room_id } : {}),
      })
      if (
        envelope.from_node_id !== frame.origin_node_id ||
        !(await verifyEnvelope(envelope, originIdentity, { nowMs: now }))
      )
        return fail(401, res)
      if (route) {
        const current = this.migrationRoute(frame)
        if (
          current?.oldHostNodeId !== route.oldHostNodeId ||
          current.newHostNodeId !== route.newHostNodeId
        )
          return fail(403, res)
        if (!this.rooms.migrationRelayMatches(frame, envelope, route.newHostNodeId))
          return fail(422, res)
      }
      if (envelope.type === 'peer.room.dm') {
        if (
          migration ||
          !peer.roomDm ||
          nodeId !== envelope.from_node_id ||
          frame.route_trace.length !== 1 ||
          frame.target_node_ids.length !== 1 ||
          frame.encrypted.recipients.length !== 1 ||
          frame.hop_limit !== 0 ||
          frame.priority !== 'chat' ||
          frame.expires_at === undefined
        )
          return fail(422, res)
        try {
          const inserted = await this.roomDm.receive(nodeId, envelope.payload)
          this.accept(res, inserted ? 'delivered' : 'duplicate')
        } catch (error) {
          if (error instanceof RoomError && error.code === 'upstream_unreachable')
            return fail(503, res)
          return fail(422, res)
        }
        return
      }
      if (frame.route_trace.length > 1 && !this.rooms.acceptsRelay(envelope)) return fail(422, res)
      if (envelope.type !== 'peer.dm') {
        const recipient = frame.encrypted.recipients.find(
          (entry) => entry.node_id === this.#identity.node_id,
        )
        if (!recipient) return fail(422, res)
        this.authenticated.set(recipient, {
          envelope,
          ...(scopedOrigin ? { migrationActors: scopedOrigin.actors } : {}),
        })
        const result = await this.rooms.node.receiveFrame(frame)
        if (result.status !== 'delivered' && result.status !== 'duplicate') return fail(422, res)
        this.accept(res, result.status)
        return
      }
      if (frame.target_node_ids.length !== 1 || frame.priority !== 'chat' || frame.room_id)
        return fail(422, res)
      const payload = envelope.payload as PeerDmPayload
      if (
        payload.room_id ||
        payload.dm_id.length > 128 ||
        payload.to_actor !== HUMAN_ACTOR ||
        !origin?.actors.includes(payload.from_actor) ||
        !validText(payload.content)
      )
        return fail(422, res)
      message = {
        id: payload.dm_id,
        peerNodeId: frame.origin_node_id,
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
    this.accept(res, inserted ? 'delivered' : 'duplicate')
  }

  private migrationRoute(frame: PeerRelayFrame) {
    const target = frame.target_node_ids[0]
    if (
      !frame.room_id ||
      frame.target_node_ids.length !== 1 ||
      frame.encrypted.recipients.length !== 1 ||
      !target ||
      target === frame.origin_node_id
    )
      return undefined
    const route = this.rooms.migrationRelayRoute(frame.room_id, frame.origin_node_id, target)
    if (
      !route ||
      route.oldHostNodeId === frame.origin_node_id ||
      route.oldHostNodeId === target ||
      (route.newHostNodeId !== frame.origin_node_id && route.newHostNodeId !== target)
    )
      return undefined
    return route
  }

  private forward(
    frame: PeerRelayFrame,
    previousHop: string,
    res: ServerResponse,
    now: number,
    migration: boolean,
  ): void {
    const target = frame.target_node_ids[0]
    if (
      !target ||
      frame.target_node_ids.length !== 1 ||
      frame.hop_limit < 1 ||
      target === frame.origin_node_id
    )
      return fail(422, res)
    const nextHop = migration ? target : this.relay.nextHop(frame.origin_node_id, target)
    if (!nextHop || !this.store.peer(target) || !this.store.peer(nextHop)) return fail(403, res)
    if (frame.route_trace.includes(nextHop) || frame.route_trace.includes(target))
      return fail(422, res)
    const forwarded: PeerRelayFrame = {
      ...frame,
      hop_limit: frame.hop_limit - 1,
      route_trace: [...frame.route_trace, this.#identity.node_id],
      expires_at: Math.min(frame.expires_at ?? now + OUTBOX_TTL, now + OUTBOX_TTL),
    }
    const body = migration ? migrationBody(forwarded) : Buffer.from(JSON.stringify(forwarded))
    if (body.length > MAX_FRAME_BYTES) return fail(413, res)
    // The immutable sealed payload and carrier type share a custody receipt.
    const digest = createHash('sha256')
      .update(
        canonicalJson(
          migration
            ? [MIGRATION_CARRIER, frame.room_id, frame.encrypted]
            : [frame.room_id ?? null, frame.encrypted],
        ),
      )
      .digest('hex')
    const outcome = this.relay.enqueue(forwarded, previousHop, body, digest, now)
    if (outcome === 'full') return fail(429, res)
    if (outcome === 'conflict') return fail(409, res)
    this.accept(res, 'forwarded')
  }

  private accept(res: ServerResponse, status: 'delivered' | 'duplicate' | 'forwarded') {
    if (!res.destroyed)
      res
        .writeHead(202, { 'content-type': 'application/json', connection: 'close' })
        .end(JSON.stringify({ accepted: true, status }))
  }

  private async receiveRoomFrame(frame: PeerRelayFrame) {
    // ImNode projects the authenticated frame to this recipient before dispatch.
    const recipient = frame.encrypted.recipients[0]
    const authenticated = recipient && this.authenticated.get(recipient)
    if (!authenticated || this.abort.signal.aborted) throw new RoomError('unauthenticated_event')
    await this.rooms.receive(authenticated.envelope, authenticated.migrationActors)
  }

  private async transmitRoomDm(nodeId: string, payload: PeerRoomDmPayload) {
    const peer = this.store.peer(nodeId)
    if (!peer?.roomDm) throw new RoomError('dm_not_allowed')
    const now = this.now()
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.#identity.node_id,
        timestamp: new Date(now).toISOString(),
        type: 'peer.room.dm',
        payload,
      },
      this.#identity,
    )
    const frame = await createPeerRelayFrame(envelope, [peer.identity], {
      target_node_ids: [nodeId],
      priority: 'chat',
      hop_limit: 0,
      created_at: now,
      expires_at: payload.frame.expires_at,
    })
    const result = await this.transmit(peer.endpoint, nodeId, Buffer.from(JSON.stringify(frame)))
    if (result !== 'sent')
      throw new RoomError(result === 'retry' ? 'upstream_unreachable' : 'dm_not_allowed')
  }

  private async transmitRoom(
    frame: PeerRelayFrame,
    multiHop: boolean,
    scope?: { roomId: string; hostNodeId: string; recipientKey?: string },
  ): Promise<SendOutcome> {
    const target = frame.target_node_ids[0]!
    const route =
      multiHop && scope?.roomId === frame.room_id ? this.migrationRoute(frame) : undefined
    const directBody = Buffer.from(JSON.stringify(multiHop ? frame : { ...frame, hop_limit: 0 }))
    if (directBody.length > MAX_FRAME_BYTES) return 'failed'
    const peer = this.store.peer(target)
    if (peer && scope?.recipientKey && !this.roomRecipientMatches(frame, scope, peer.identity))
      return 'failed'
    if (!route || route.newHostNodeId !== scope?.hostNodeId)
      return peer ? this.transmitOrigin(target, directBody, multiHop) : 'failed'

    let result: SendOutcome = 'retry'
    if (peer) {
      let unavailable = false
      result = await this.transmit(peer.endpoint, target, directBody, () => {
        unavailable = true
      })
      if (result !== 'retry' || !unavailable) return result
    }
    if (this.abort.signal.aborted) return result
    const current = this.migrationRoute(frame)
    if (
      current?.oldHostNodeId !== route.oldHostNodeId ||
      current.newHostNodeId !== route.newHostNodeId
    )
      return result
    const currentPeer = this.store.peer(target)
    // A pairing installed during dispatch is handled as direct on the next retry.
    if (!peer && currentPeer) return result
    const recipient =
      currentPeer?.identity ??
      this.rooms.migrationRelayIdentity(frame.room_id!, frame.origin_node_id, target)
    if (!recipient || !this.roomRecipientMatches(frame, scope, recipient)) return result
    if (frame.expires_at !== undefined && frame.expires_at <= this.now()) return result
    // A configured neighbor can carry traffic after the predecessor goes offline.
    const nextHop = currentPeer && this.relay.nextHop(frame.origin_node_id, target)
    const neighbor = nextHop && nextHop !== target ? this.store.peer(nextHop) : undefined
    if (neighbor) {
      let unavailable = false
      result = await this.transmit(neighbor.endpoint, neighbor.identity.node_id, directBody, () => {
        unavailable = true
      })
      if (result !== 'retry' || !unavailable || this.abort.signal.aborted) return result
      const updatedRoute = this.migrationRoute(frame)
      if (
        updatedRoute?.oldHostNodeId !== route.oldHostNodeId ||
        updatedRoute.newHostNodeId !== route.newHostNodeId ||
        (frame.expires_at !== undefined && frame.expires_at <= this.now())
      )
        return result
    }
    const old = this.store.peer(route.oldHostNodeId)
    if (!old?.migrationRelay) return result
    const body = migrationBody({ ...frame, hop_limit: 1 })
    if (body.length > MAX_FRAME_BYTES) return 'failed'
    return this.transmit(old.endpoint, route.oldHostNodeId, body)
  }

  private roomRecipientMatches(
    frame: PeerRelayFrame,
    scope: { recipientKey?: string } | undefined,
    recipient: ImNodeIdentityPublic,
  ): boolean {
    const wrapped = frame.encrypted.recipients[0]
    return (
      wrapped?.node_id === recipient.node_id &&
      wrapped.enc_key_epoch === recipient.enc_key_epoch &&
      (scope?.recipientKey === undefined || scope.recipientKey === recipient.enc_public_key)
    )
  }

  private async transmit(
    endpoint: string,
    nodeId: string,
    body: Buffer,
    onUnavailable?: () => void,
  ) {
    const timestamp = new Date(this.now()).toISOString()
    const headers = {
      'x-im-node-id': this.#identity.node_id,
      'x-im-timestamp': timestamp,
      'x-im-signature': await signHopRequest(body, this.#identity, timestamp),
    }
    const signal = this.abort.signal
    const fallback = () => postFrame(endpoint, body, headers, signal, onUnavailable)
    return this.relayPost ? this.relayPost(nodeId, body, headers, signal, fallback) : fallback()
  }

  private async transmitOrigin(
    target: string,
    body: Buffer,
    multiHop = true,
  ): Promise<SendOutcome> {
    if (body.length > MAX_FRAME_BYTES) return 'failed'
    const nextHop =
      (multiHop ? this.relay.nextHop(this.#identity.node_id, target) : undefined) ?? target
    const peer = this.store.peer(nextHop)
    if (!peer) return 'failed'
    return this.transmit(peer.endpoint, nextHop, body)
  }

  private drainRelay(): void {
    if (this.relayDrain) return
    this.relayDrain = this.track(this.flushRelay())
      .catch(() => undefined)
      .finally(() => {
        this.relayDrain = undefined
      })
  }

  private async flushRelay(): Promise<void> {
    await Promise.allSettled(
      this.relay.due(this.now(), MAX_RELAY_SENDS).map(async (entry) => {
        const body = Buffer.from(entry.body)
        const { frame, migration } = parseCarrier(body)
        const local = this.#identity.node_id
        const route = migration ? this.migrationRoute(frame) : undefined
        if (
          migration &&
          (route?.oldHostNodeId !== local ||
            frame.origin_node_id !== entry.originNodeId ||
            frame.target_node_ids[0] !== entry.targetNodeId ||
            frame.route_trace.length !== 2 ||
            frame.route_trace[0] !== entry.previousHop ||
            frame.route_trace[1] !== local ||
            frame.hop_limit !== 0 ||
            !this.store.peer(entry.originNodeId)?.migrationRelay ||
            !this.store.peer(entry.targetNodeId)?.migrationRelay)
        ) {
          this.relay.finish(entry, false)
          return
        }
        const nextHop = migration
          ? entry.targetNodeId
          : this.relay.nextHop(entry.originNodeId, entry.targetNodeId)
        const peer = nextHop ? this.store.peer(nextHop) : undefined
        if (
          !nextHop ||
          !peer ||
          nextHop === entry.previousHop ||
          !this.store.peer(entry.targetNodeId)
        ) {
          this.relay.finish(entry, false)
          return
        }
        if (frame.route_trace.includes(nextHop)) {
          this.relay.finish(entry, false)
          return
        }
        const outcome = await this.transmit(peer.endpoint, nextHop, body)
        if (this.abort.signal.aborted) return
        if (outcome === 'retry') {
          const delay = Math.min(60_000, 1000 * 2 ** Math.min(entry.attempts, 6))
          this.relay.defer(entry, Math.min(this.now() + delay, entry.expiresAt))
        } else {
          this.relay.finish(entry, outcome === 'sent')
        }
      }),
    )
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
      const outcome = await this.transmitOrigin(pending.peerNodeId, Buffer.from(pending.frame))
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
    if (this.abort.signal.aborted) return
    void this.rooms.tick()
    this.drainRelay()
    if (this.sends.size >= MAX_SENDS) return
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
    const closingRooms = this.rooms.stopTransfers()
    await Promise.all([closed, closingRooms, Promise.allSettled(this.operations)])
    await this.rooms.close()
    this.relay.close()
    this.store.close()
  }
}
