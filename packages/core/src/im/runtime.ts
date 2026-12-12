import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { SqliteStorage } from '@virtualbeings/im-proto/storage-sqlite'
import type { JsonKeyValueStore } from '@virtualbeings/im-proto/storage'
import {
  ImNode,
  roomAllowsMultiHop,
  roomRelayScope,
  roomRelayScopeFromFrame,
  type NodeEvent,
  type ReceiveFrameResult,
  type RelayPriority,
  type RoomRelayScope,
  type PeerRelayFrame as NodePeerRelayFrame,
  type SpaceLifecycleHooks,
} from '@virtualbeings/im-proto/node'
import { ImAttachmentService } from '@virtualbeings/im-proto/node'
import {
  RoomDmService,
  RoomError,
  RoomService,
  type RoomDmTarget,
} from '@virtualbeings/im-proto/node'
import {
  buildImA2aAgentCard,
  createPeerEventId,
  createPeerRelayFrame,
  decryptEnvelopeForRecipient,
  IM_ROOM_DM_EXTENSION_URI,
  publicImIdentity,
  signEnvelope,
  verifyEnvelope,
  type A2aAgentCard,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type PeerDmPayload,
  type PeerEnvelope,
  type PeerEventType,
  type PeerRelayFrame,
  type PeerRoomDmPayload,
} from '@virtualbeings/im-proto/wire'
import { loadOrCreateIdentity } from './identity.js'
import { PeerRegistry, type ImPeer } from './peers.js'
import { authenticateFrame, sendSignedFrame } from './transport.js'

export interface ImSettings {
  capabilities: { participant: boolean; relay: boolean; host: boolean }
  exposed_sprites: 'all' | 'none' | string[]
  allow_auto_join_rooms: boolean
  allow_relay: boolean
  relay_locked: boolean
  max_auto_hops: number
  wait_timeout_ms: number
}
export interface ImRuntimeOptions {
  dataDir: string
  endpoints?: string[] | (() => string[])
  name?: string
  description?: string
  actors?: () => string[]
  listSpriteIds?: () => string[]
  capabilities?: ImSettings['capabilities']
  transport?: (peer: ImPeer, frame: PeerRelayFrame) => Promise<void>
  now?: () => number
  /**
   * Where `im-proto` keeps its state: peers, rooms, the outbox. Without it a
   * SQLite file under the data directory. A host that keeps other state of its
   * own in a database hands the store that database is read through, so that
   * a Space and what is kept beside it are written together.
   */
  storage?: JsonKeyValueStore
  /**
   * Told, read-only, by `im-proto` of a change to a Space this node hosts.
   * A host that derives state from a Space hears of it here.
   */
  lifecycle?: SpaceLifecycleHooks
}
export class ImTransportError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'IM_TRANSPORT_ERROR',
  ) {
    super(message)
    this.name = 'ImTransportError'
  }
}
export type ImEnvelopeListener = (envelope: PeerEnvelope) => void | Promise<void>
export interface ImRuntime {
  readonly identity: ImNodeIdentity
  readonly publicIdentity: ImNodeIdentityPublic
  readonly name: string
  readonly peers: PeerRegistry
  readonly node: ImNode
  readonly rooms: RoomService
  readonly attachments: ImAttachmentService
  actors(): string[]
  settings(): ImSettings
  configure(patch: Partial<ImSettings>): Promise<ImSettings>
  card(): Promise<A2aAgentCard>
  pairingCode(): Promise<string>
  sendEvent(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    priority?: RelayPriority,
    waitMs?: number,
  ): Promise<{ event_id: string; status: 'sent' | 'queued' }>
  sendTransient(targets: string[], type: PeerEventType, payload: unknown): Promise<unknown>
  sendRoomDm(
    target: RoomDmTarget,
    actor: string,
    text: string,
  ): Promise<{ event_id: string; status: 'sent' }>
  receive(rawBody: Uint8Array, headers: Headers): Promise<ReceiveFrameResult>
  onEnvelope(listener: ImEnvelopeListener): () => void
  onEvent(listener: (event: NodeEvent) => void | Promise<void>): () => void
  close(): Promise<void>
  health(): Promise<{ outbox: Awaited<ReturnType<ImNode['getOutbox']>> }>
  flush(): Promise<unknown>
  dropExpiredChat(): Promise<number>
  purgeExpiredChunks(roomId?: string): number
  setAgentRelay(enabled: boolean, actor?: string): Promise<void>
}
const DEFAULTS: ImSettings = {
  capabilities: { participant: true, relay: true, host: true },
  exposed_sprites: 'none',
  allow_auto_join_rooms: true,
  allow_relay: true,
  relay_locked: false,
  max_auto_hops: 0,
  wait_timeout_ms: 2000,
}
class Runtime implements ImRuntime {
  readonly publicIdentity: ImNodeIdentityPublic
  readonly peers: PeerRegistry
  readonly node: ImNode
  readonly rooms: RoomService
  readonly attachments: ImAttachmentService
  readonly name: string
  private readonly storage: JsonKeyValueStore
  /** Whether the storage is the runtime's own file, and is closed with it. */
  private readonly ownsStorage: boolean
  private readonly roomDm: RoomDmService
  private readonly directRoomDmRecipients = new WeakSet<
    PeerRelayFrame['encrypted']['recipients'][number]
  >()
  private readonly roomDmInboxWrites = new Map<string, Promise<boolean>>()
  private roomDmSends = 0
  private readonly envelopeListeners = new Set<ImEnvelopeListener>()
  private readonly eventListeners = new Set<(e: NodeEvent) => void | Promise<void>>()
  private config: ImSettings
  private timer?: NodeJS.Timeout
  private closed = false
  constructor(
    readonly identity: ImNodeIdentity,
    private readonly opts: ImRuntimeOptions,
    storage: JsonKeyValueStore,
    settings: ImSettings,
    ownsStorage: boolean,
  ) {
    this.storage = storage
    this.ownsStorage = ownsStorage
    this.name = opts.name?.trim() || identity.node_id
    this.publicIdentity = publicImIdentity(identity)
    this.config = settings
    Object.assign(this.identity.capabilities, settings.capabilities)
    Object.assign(this.publicIdentity.capabilities, settings.capabilities)
    this.peers = new PeerRegistry(storage, identity.node_id, () => this.config.allow_relay)
    this.node = new ImNode({
      identity: this.publicIdentity,
      storage,
      transport: { sendFrame: (frame) => this.dispatchFrame(frame) },
      events: { publish: (e) => this.publish(e) },
      policy: {
        authorize: async (c) => {
          await this.authorizeFrame(c.action, c.actor_node_id, c.room_id)
          return true
        },
      },
      canRoute: (target, frame) => this.routeAllowed(target, frame as NodePeerRelayFrame),
      canRelay: () => this.config.allow_relay,
      deliver: (frame) => this.deliverFrame(frame as NodePeerRelayFrame),
      maxHops: 4,
      allowRelay: settings.allow_relay,
    })
    this.rooms = new RoomService({
      identity,
      storage,
      sendEvent: (t, ty, p, priority) => this.sendEvent(t, ty, p, priority),
      sendTransient: (t, ty, p) => this.sendTransient(t, ty, p),
      events: { publish: (e) => this.publish(e) },
      actors: () => this.actors(),
      canAutoJoin: async (node, actor) =>
        this.config.allow_auto_join_rooms &&
        !!(await this.peers.get(node))?.enabled &&
        this.actors().includes(actor),
      resolvePeer: (id) => this.peers.resolve(id),
      resolveMigrationDestination: async (id) => {
        const peer = await this.peers.getExplicit(id)
        if (peer?.capabilities.host !== true) return
        const endpoints = [...new Set([peer.endpoint, ...(peer.endpoints ?? [])])].filter(
          (endpoint): endpoint is string => {
            const url = endpoint ? URL.parse(endpoint) : null
            return Boolean(
              url &&
              !url.username &&
              !url.password &&
              !url.search &&
              !url.hash &&
              (url.protocol === 'https:' ||
                (url.protocol === 'http:' &&
                  ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))),
            )
          },
        )
        return {
          identity: publicImIdentity({ ...peer, endpoints }),
          endpoints,
          // CoWorker does not implement DSH's predecessor migration relay transport.
          relayAvailable: false,
        }
      },
      routeViaOldHost: async (_new, old) => !!(await this.peers.get(old))?.enabled,
      ...(opts.lifecycle ? { lifecycle: opts.lifecycle } : {}),
    })
    this.roomDm = new RoomDmService(identity, this.rooms, {
      now: () => this.opts.now?.() ?? Date.now(),
      transmit: (target, payload) => this.transmitRoomDm(target, payload),
      receive: (envelope) => this.receiveRoomDm(envelope),
    })
    this.attachments = new ImAttachmentService({
      dataDir: opts.dataDir,
      nodeId: identity.node_id,
      sendEvent: (target, type, payload) => this.sendEvent([target], type, payload, 'blob'),
      roomUploadLimit: (room, from, actor) =>
        this.rooms.roomUploadLimit(room, from, actor ?? 'main'),
    })
  }
  private endpoints() {
    return typeof this.opts.endpoints === 'function'
      ? this.opts.endpoints()
      : (this.opts.endpoints ?? this.identity.endpoints ?? [])
  }
  actors(): string[] {
    const base = ['main', ...(this.opts.actors?.() ?? [])]
    const sprites = this.opts.listSpriteIds?.() ?? []
    const exposed =
      this.config.exposed_sprites === 'all'
        ? sprites
        : this.config.exposed_sprites === 'none'
          ? []
          : sprites.filter((id) => this.config.exposed_sprites.includes(id))
    return [...new Set([...base, ...exposed.map((id) => `sprite:${id}`)])]
  }
  settings(): ImSettings {
    return structuredClone(this.config)
  }
  async configure(patch: Partial<ImSettings>): Promise<ImSettings> {
    const next = {
      ...this.config,
      ...patch,
      capabilities: { ...this.config.capabilities, ...patch.capabilities },
    }
    if (!Object.values(next.capabilities).some(Boolean))
      throw new ImTransportError(
        'at least one capability is required',
        400,
        'IM_CAPABILITIES_INVALID',
      )
    if (next.capabilities.host) next.capabilities.participant = true
    if (
      !Number.isInteger(next.max_auto_hops) ||
      next.max_auto_hops < 0 ||
      next.max_auto_hops > 1000
    )
      throw new ImTransportError('invalid max_auto_hops', 400, 'IM_SETTINGS_INVALID')
    if (
      !Number.isFinite(next.wait_timeout_ms) ||
      next.wait_timeout_ms < 0 ||
      next.wait_timeout_ms > 60000
    )
      throw new ImTransportError('invalid wait_timeout_ms', 400, 'IM_SETTINGS_INVALID')
    this.config = next
    Object.assign(this.identity.capabilities, next.capabilities)
    Object.assign(this.publicIdentity.capabilities, next.capabilities)
    await this.storage.set('im:settings', next)
    return this.settings()
  }
  async card() {
    const card = await buildImA2aAgentCard({
      identity: { ...this.publicIdentity, endpoints: this.endpoints(), actors: this.actors() },
      name: this.name,
      url: this.endpoints()[0] ?? '',
    })
    card.capabilities?.extensions?.push({ uri: IM_ROOM_DM_EXTENSION_URI, required: false })
    return card
  }
  async pairingCode() {
    const { encodePairingBundle } = await import('@virtualbeings/im-proto/wire')
    return encodePairingBundle(await this.card())
  }
  private postAckKey(host: string, room: string, clientMsgId: string) {
    return `im:post-ack:${JSON.stringify([host, room, clientMsgId])}`
  }
  private async acknowledgeRoomPost(host: string, payload: unknown) {
    if (!payload || typeof payload !== 'object') return
    const p = payload as { room_id?: unknown; client_msg_id?: unknown; host_node_id?: unknown }
    if (
      p.host_node_id !== host ||
      typeof p.room_id !== 'string' ||
      typeof p.client_msg_id !== 'string'
    )
      return
    const key = this.postAckKey(host, p.room_id, p.client_msg_id),
      eventId = await this.storage.get<string>(key)
    if (eventId && (await this.node.acknowledge(eventId, host))) await this.storage.delete(key)
  }
  async sendEvent(
    targets: string[],
    type: PeerEventType,
    payload: unknown,
    priority: RelayPriority = 'control',
    _waitMs = this.config.wait_timeout_ms,
    transient = false,
  ) {
    if (!this.identity.capabilities.participant && !this.identity.capabilities.host)
      throw new ImTransportError('participant capability disabled', 403, 'IM_CAPABILITY_DENIED')
    const recipients = []
    for (const id of [...new Set(targets)]) {
      const p = await this.peers.resolve(id)
      if (!p) throw new ImTransportError('unknown or disabled peer', 404, 'IM_PEER_UNKNOWN')
      recipients.push(p)
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.identity.node_id,
        timestamp: new Date().toISOString(),
        type,
        // Optional room fields are omitted on the wire. Sign that same JSON representation.
        payload: JSON.parse(JSON.stringify(payload)) as unknown,
      } as never,
      this.identity,
    )
    const scope = this.relayScope(
      type,
      envelope.payload,
      this.identity.node_id,
      recipients.map((p) => p.node_id),
    )
    const expiresAt = scope
      ? (this.opts.now?.() ?? Date.now()) +
        (transient ? 30_000 : priority === 'chat' ? 10 * 60_000 : 24 * 60 * 60_000)
      : undefined
    const frame = await createPeerRelayFrame(envelope, recipients, {
      target_node_ids: recipients.map((x) => x.node_id),
      priority,
      hop_limit: 4,
      expires_at: expiresAt,
    })
    if (scope) await this.storage.set(`im:room-relay:${frame.event_id}`, scope, expiresAt)
    let postCorrelationKey: string | undefined
    if (!transient && type === 'peer.room.post' && payload && typeof payload === 'object') {
      const post = payload as { host_node_id?: unknown; room_id?: unknown; client_msg_id?: unknown }
      if (
        typeof post.host_node_id === 'string' &&
        typeof post.room_id === 'string' &&
        typeof post.client_msg_id === 'string' &&
        recipients.some((peer) => peer.node_id === post.host_node_id)
      ) {
        postCorrelationKey = this.postAckKey(post.host_node_id, post.room_id, post.client_msg_id)
        await this.storage.set(postCorrelationKey, frame.event_id, frame.expires_at)
      }
    }
    let sent
    try {
      sent = transient ? await this.node.sendTransient(frame) : await this.node.send(frame)
    } catch (error) {
      if (postCorrelationKey) await this.storage.delete(postCorrelationKey)
      throw error
    }
    return { event_id: frame.event_id, status: sent.status }
  }
  async sendTransient(targets: string[], type: PeerEventType, payload: unknown) {
    return this.sendEvent(targets, type, payload, 'control', 0, true)
  }
  async sendRoomDm(target: RoomDmTarget, actor: string, text: string) {
    if (this.closed || !this.identity.capabilities.participant || !this.actors().includes(actor))
      throw new RoomError('dm_not_allowed')
    const envelope = await this.roomDm.send(target, createPeerEventId(), actor, this.name, text)
    return { event_id: envelope.event_id, status: 'sent' as const }
  }

  private async transmitRoomDm(target: string, payload: PeerRoomDmPayload) {
    if (this.closed || this.roomDmSends >= 16) throw new RoomError('upstream_unreachable')
    this.roomDmSends++
    try {
      const peer = await this.peers.getRoomDmPeer(target)
      if (!peer) throw new RoomError('dm_not_allowed')
      const now = this.opts.now?.() ?? Date.now()
      const envelope = await signEnvelope(
        {
          protocol_version: 1,
          event_id: createPeerEventId(),
          from_node_id: this.identity.node_id,
          timestamp: new Date(now).toISOString(),
          type: 'peer.room.dm',
          payload,
        },
        this.identity,
      )
      const frame = await createPeerRelayFrame(envelope, [peer], {
        target_node_ids: [target],
        priority: 'chat',
        hop_limit: 0,
        created_at: now,
        expires_at: payload.frame.expires_at,
      })
      try {
        if (this.opts.transport) await this.opts.transport(peer, frame)
        else await sendSignedFrame(this.identity, this.peers, frame, 5000, { roomDm: true })
      } catch (error) {
        if (error instanceof ImTransportError && error.status === 422)
          throw new RoomError('dm_not_allowed')
        if (error instanceof Error && error.message === 'IM_HTTP_422')
          throw new RoomError('dm_not_allowed')
        throw new RoomError('upstream_unreachable')
      }
    } finally {
      this.roomDmSends--
    }
  }

  private async receiveRoomDm(envelope: Extract<PeerEnvelope, { type: 'peer.dm' }>) {
    const payload = envelope.payload
    const key = `im:room-dm-received:${JSON.stringify([
      payload.host_node_id,
      payload.room_id,
      envelope.from_node_id,
      payload.from_actor,
      payload.to_actor,
      envelope.event_id,
    ])}`
    const writing = this.roomDmInboxWrites.get(key)
    if (writing) {
      await writing
      return false
    }
    if (this.closed || this.roomDmInboxWrites.size >= 16 || !this.envelopeListeners.size)
      throw new RoomError('upstream_unreachable')
    const persist = (async () => {
      if (await this.storage.get(key)) return false
      for (const listener of this.envelopeListeners) await listener(envelope)
      const now = this.opts.now?.() ?? Date.now()
      await this.storage.set(key, true, now + 120_000)
      return true
    })()
    this.roomDmInboxWrites.set(key, persist)
    try {
      return await persist
    } finally {
      this.roomDmInboxWrites.delete(key)
    }
  }

  private async dispatchFrame(frame: NodePeerRelayFrame) {
    const wireFrame = frame as unknown as PeerRelayFrame
    const scope =
      frame.origin_node_id === this.identity.node_id
        ? ((await this.storage.get<RoomRelayScope>(`im:room-relay:${frame.event_id}`)) ??
          roomRelayScopeFromFrame(frame))
        : undefined
    const outbound = !this.roomMultiHop(scope) ? { ...wireFrame, hop_limit: 0 } : wireFrame
    if (this.opts.transport) {
      for (const id of frame.target_node_ids) {
        const p = await this.peers.get(id)
        if (!p) throw new Error('IM_PEER_UNKNOWN')
        await this.opts.transport(p, outbound)
      }
      return
    }
    await sendSignedFrame(this.identity, this.peers, outbound)
  }

  private roomMultiHop(scope: RoomRelayScope | undefined, accepting = false) {
    return roomAllowsMultiHop(scope, (room, host) => this.rooms.roomMultiHop(room, host), accepting)
  }

  private relayScope(
    type: PeerEventType,
    payload: unknown,
    origin: string,
    targets: readonly string[],
  ) {
    const attachment =
      type === 'peer.blob.chunk' || type === 'peer.blob.request'
        ? this.attachments.relayContext(payload)
        : undefined
    return roomRelayScope(type, attachment ?? payload, origin, targets)
  }
  private routeAllowed(target: string, _frame: NodePeerRelayFrame) {
    return this.peers.canRelay(target)
  }
  private async authorizeFrame(action: string, actor?: string, room?: string) {
    if (action === 'frame.forward' && !this.config.allow_relay) throw new Error('relay_disabled')
    if (action === 'frame.receive' && actor && !(await this.peers.get(actor)))
      throw new Error('unknown_origin_peer')
    void room
  }
  private async handleHostAck(envelope: PeerEnvelope) {
    if (envelope.type === 'peer.room.post_ack') {
      if (!envelope.payload || typeof envelope.payload !== 'object') return
      const p = envelope.payload as { status?: unknown }
      if (!['accepted', 'duplicate', 'rejected'].includes(String(p.status))) return
      await this.acknowledgeRoomPost(envelope.from_node_id, envelope.payload)
      return
    }
    if (
      envelope.type !== 'peer.room.message' ||
      !envelope.payload ||
      typeof envelope.payload !== 'object'
    )
      return
    const p = envelope.payload as {
      room_id?: unknown
      host_node_id?: unknown
      piggyback_ack?: { client_msg_id?: unknown; speaker_node_id?: unknown; seq?: unknown }
    }
    const ack = p.piggyback_ack
    if (
      p.host_node_id !== envelope.from_node_id ||
      typeof p.room_id !== 'string' ||
      !ack ||
      ack.speaker_node_id !== this.identity.node_id ||
      typeof ack.client_msg_id !== 'string' ||
      !Number.isSafeInteger(ack.seq) ||
      Number(ack.seq) < 1
    )
      return
    await this.acknowledgeRoomPost(envelope.from_node_id, {
      room_id: p.room_id,
      host_node_id: p.host_node_id,
      client_msg_id: ack.client_msg_id,
    })
  }
  private async deliverFrame(frame: NodePeerRelayFrame) {
    const wireFrame = frame as unknown as PeerRelayFrame
    const envelope = await decryptEnvelopeForRecipient(wireFrame.encrypted, this.identity, {
      event_id: wireFrame.event_id,
      origin_node_id: wireFrame.origin_node_id,
      ...(wireFrame.room_id ? { room_id: wireFrame.room_id } : {}),
    })
    const origin = await this.peers.resolve(envelope.from_node_id)
    if (!origin || !(await verifyEnvelope(envelope, origin)))
      throw new Error('IM_SIGNATURE_INVALID')
    if (envelope.from_node_id !== wireFrame.origin_node_id) throw new Error('IM_ORIGIN_MISMATCH')
    if (
      wireFrame.route_trace.length > 1 &&
      !this.roomMultiHop(
        this.relayScope(envelope.type, envelope.payload, envelope.from_node_id, [
          this.identity.node_id,
        ]),
        true,
      )
    )
      throw new ImTransportError('room relay disabled', 403, 'IM_ROOM_RELAY_DISABLED')
    if (envelope.type === 'peer.room.dm') {
      const recipient = wireFrame.encrypted.recipients[0]
      if (
        !recipient ||
        !this.directRoomDmRecipients.has(recipient) ||
        !(await this.peers.getRoomDmPeer(envelope.from_node_id)) ||
        !this.identity.capabilities.participant ||
        (envelope.payload.phase === 'submit' && !this.identity.capabilities.host)
      )
        throw new ImTransportError('room DM not allowed', 422, 'IM_ROOM_DM_DENIED')
      try {
        await this.roomDm.receive(envelope.from_node_id, envelope.payload)
      } catch (error) {
        if (error instanceof RoomError && error.code === 'upstream_unreachable')
          throw new ImTransportError('room DM recipient unavailable', 503, 'IM_ROOM_DM_UNAVAILABLE')
        throw new ImTransportError('room DM not allowed', 422, 'IM_ROOM_DM_DENIED')
      }
      return
    }
    await this.handleHostAck(envelope)
    if (envelope.type === 'peer.dm') {
      const p = envelope.payload as PeerDmPayload
      if (p.to_node_id !== undefined && p.to_node_id !== this.identity.node_id)
        throw new Error('IM_ROOM_DM_DENIED')
      if (!this.actors().includes(p.to_actor)) throw new Error('IM_ACTOR_DENIED')
      if (
        p.room_id &&
        !(await this.rooms.authorizeMemberDm(
          p.room_id,
          envelope.from_node_id,
          this.identity.node_id,
          p.from_actor,
          p.to_actor,
          p.host_node_id,
        ))
      )
        throw new Error('IM_ROOM_DM_DENIED')
    }
    if (envelope.type === 'peer.blob.chunk' || envelope.type === 'peer.blob.request')
      await this.attachments.receive(envelope.from_node_id, envelope.type, envelope.payload)
    await this.rooms.receive(envelope)
    for (const listener of this.envelopeListeners) await listener(envelope)
  }
  async receive(rawBody: Uint8Array, headers: Headers) {
    let authenticated
    try {
      authenticated = await authenticateFrame(
        rawBody,
        headers,
        this.peers,
        this.opts.now?.() ?? Date.now(),
      )
    } catch (e) {
      const x = e as Error & { status?: number; code?: string }
      throw new ImTransportError(x.message, x.status ?? 401, x.code ?? 'IM_AUTH_FAILED')
    }
    const frame = authenticated.frame
    const hop = authenticated.peer.node_id
    if (
      frame.route_trace[0] !== frame.origin_node_id ||
      frame.route_trace.at(-1) !== hop ||
      new Set(frame.route_trace).size !== frame.route_trace.length ||
      frame.route_trace.length + frame.hop_limit > 5
    )
      throw new ImTransportError('invalid authenticated route', 401, 'IM_ROUTE_INVALID')
    if (frame.origin_node_id !== hop) {
      const origin = await this.peers.resolve(frame.origin_node_id)
      if (!origin) throw new ImTransportError('unknown origin peer', 401, 'IM_PEER_UNKNOWN')
      // This extends final delivery to paired origins and hops, without granting
      // relayed traffic new transit privileges in the CoWorker relay.
      if (frame.target_node_ids.length !== 1 || frame.target_node_ids[0] !== this.identity.node_id)
        throw new ImTransportError('relayed frame must target this node', 403, 'IM_ROUTE_DENIED')
    }
    if (
      frame.priority === 'chat' &&
      frame.hop_limit === 0 &&
      frame.route_trace.length === 1 &&
      frame.target_node_ids.length === 1 &&
      frame.target_node_ids[0] === this.identity.node_id &&
      frame.encrypted.recipients.length === 1 &&
      frame.expires_at !== undefined
    ) {
      // The node engine projects multi-target frames to the local recipient before delivery.
      this.directRoomDmRecipients.add(frame.encrypted.recipients[0]!)
    }
    await this.peers.markVerified(hop)
    return this.node.receiveFrame(frame)
  }
  onEnvelope(listener: ImEnvelopeListener) {
    this.envelopeListeners.add(listener)
    return () => this.envelopeListeners.delete(listener)
  }
  onEvent(listener: (e: NodeEvent) => void | Promise<void>) {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }
  private async publish(event: NodeEvent) {
    for (const listener of this.eventListeners)
      try {
        await listener(event)
      } catch {
        /* Event listeners are isolated from the runtime. */
      }
  }
  async health() {
    return { outbox: await this.node.getOutbox() }
  }
  async flush() {
    return this.node.flushOutbox()
  }
  async dropExpiredChat() {
    return this.node.dropExpiredChat()
  }
  purgeExpiredChunks(roomId?: string) {
    return this.attachments.purgeExpired(roomId)
  }
  async setAgentRelay(enabled: boolean, actor = 'main') {
    if (actor !== 'main')
      throw new ImTransportError('only main can change relay setting', 403, 'IM_POLICY_DENIED')
    if (this.config.relay_locked)
      throw new ImTransportError('relay setting is locked', 403, 'IM_RELAY_LOCKED')
    await this.configure({ allow_relay: enabled })
  }
  async close() {
    if (this.closed) return
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    await Promise.allSettled(this.roomDmInboxWrites.values())
    await this.attachments.close()
    // A store the host brought is the host's to close.
    if (this.ownsStorage) this.storage.close?.()
  }
  async start() {
    await this.peers.list()
    await this.rooms.hydrate()
    this.timer = setInterval(() => {
      void this.flush()
      void this.rooms.retryPendingJoins()
    }, 5000)
    this.timer.unref?.()
  }
}
export async function createImRuntime(options: ImRuntimeOptions): Promise<ImRuntime> {
  await mkdir(path.join(options.dataDir, 'im'), { recursive: true })
  const ownsStorage = options.storage === undefined
  const storage: JsonKeyValueStore =
    options.storage ?? new SqliteStorage(path.join(options.dataDir, 'im', 'im.sqlite'))
  const saved = await storage.get<ImSettings>('im:settings')
  const settings: ImSettings = saved ?? {
    ...DEFAULTS,
    capabilities: options.capabilities ?? DEFAULTS.capabilities,
  }
  const identity = await loadOrCreateIdentity(options.dataDir, {
    capabilities: settings.capabilities,
    endpoints: typeof options.endpoints === 'function' ? options.endpoints() : options.endpoints,
    actors: ['main', ...(options.actors?.() ?? [])],
  })
  const runtime = new Runtime(identity, options, storage, settings, ownsStorage)
  await runtime.start()
  return runtime
}
