import { randomUUID } from 'node:crypto'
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
import { ImAttachmentService, isImAttachmentManifest } from '@virtualbeings/im-proto/node'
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
  decodePairingInvite,
  decryptEnvelopeForRecipient,
  derivePairingHopKey,
  IM_ROOM_DM_EXTENSION_URI,
  isPairingInviteCode,
  MAX_PAIRING_NOTE_LENGTH,
  publicImIdentity,
  signEnvelope,
  verifyEnvelope,
  verifyStreamRequestSignature,
  type A2aAgentCard,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type ImNodeReachability,
  type PeerDmPayload,
  type PeerEnvelope,
  type PeerEventType,
  type PeerPairRequestPayload,
  type PeerPairResultPayload,
  type PeerRelayFrame,
  type PeerRoomDmPayload,
} from '@virtualbeings/im-proto/wire'
import { loadOrCreateIdentity } from './identity.js'
import {
  buildNodeDiagnosis,
  inspectPairingCode as inspectRawPairingCode,
  type ImNodeDiagnosis,
  type PairingCodeInspection,
} from './diagnostics.js'
import {
  PairError,
  PairInviteManager,
  type ApprovePairRequestOptions,
  type CreatePairInviteInput,
  type ImPairInviteCreated,
  type ImPairInviteView,
  type ImPairRequestView,
  type ReceivePairSourceMeta,
} from './pairing.js'
import { PeerRegistry, type ImPeer } from './peers.js'
import { authenticateFrame, sendSignedFrame, type SendSignedFrameOptions } from './transport.js'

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
  reachability?: ImNodeReachability | (() => ImNodeReachability)
  name?: string
  description?: string
  actors?: () => string[]
  listSpriteIds?: () => string[]
  capabilities?: ImSettings['capabilities']
  transport?: (
    peer: ImPeer,
    frame: PeerRelayFrame,
    options?: SendSignedFrameOptions,
  ) => Promise<{ pairStatus?: 'paired' | 'pending' } | void>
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
export type ImReceiveResult = ReceiveFrameResult & {
  pair_status?: 'paired' | 'pending'
  request_id?: string
}
export interface AddPairingResult {
  peer: ImPeer
  pair_status: 'static' | 'paired' | 'pending' | 'unreachable'
}
export type ReverseStreamFrameHandler = (frame: PeerRelayFrame) => void | Promise<void>
export interface ImDiagnoseContext {
  tunnelUrl?: string | null
  relayConnected?: boolean
  relayUrl?: string | null
}
export interface ImRuntime {
  readonly identity: ImNodeIdentity
  readonly publicIdentity: ImNodeIdentityPublic
  readonly name: string
  readonly peers: PeerRegistry
  readonly pairing: PairInviteManager
  readonly node: ImNode
  readonly rooms: RoomService
  readonly attachments: ImAttachmentService
  actors(): string[]
  settings(): ImSettings
  configure(patch: Partial<ImSettings>): Promise<ImSettings>
  card(): Promise<A2aAgentCard>
  pairingCode(): Promise<string>
  inspectPairingCode(code: string): Promise<PairingCodeInspection>
  diagnose(context?: ImDiagnoseContext): Promise<ImNodeDiagnosis>
  addPairingCode(code: string, options?: { note?: string }): Promise<AddPairingResult>
  resendPairingRequest(nodeId: string): Promise<AddPairingResult>
  /**
   * Unbind one peer: settle the room graph while the trust channel still
   * exists, then remove the peer, its outbox, pairing attempts, and any
   * frames parked for its reverse stream.
   */
  removePeer(nodeId: string): Promise<{
    removed: boolean
    removedFromHostedRooms: number
    deletedHostedOwnerRooms: number
    leftRemoteRooms: number
  }>
  createPairInvite(input?: CreatePairInviteInput): Promise<ImPairInviteCreated>
  listPairInvites(): Promise<ImPairInviteView[]>
  revokePairInvite(tokenId: string): Promise<boolean>
  listPairRequests(): Promise<ImPairRequestView[]>
  approvePairRequest(
    requestId: string,
    options?: ApprovePairRequestOptions,
  ): Promise<{ peer: ImPeer; request: ImPairRequestView }>
  declinePairRequest(requestId: string): Promise<ImPairRequestView>
  canAcceptPairingRequestHeader(headers: Headers): Promise<boolean>
  authenticateStreamRequest(
    method: 'GET' | 'POST',
    path: string,
    rawBody: Uint8Array,
    headers: Headers,
  ): Promise<{ nodeId: string; peer: ImNodeIdentityPublic }>
  openReverseStream(
    nodeId: string,
    onFrame: ReverseStreamFrameHandler,
    onClose?: () => void,
  ): Promise<() => void>
  acknowledgeReverseFrames(
    nodeId: string,
    eventIds: readonly string[],
  ): Promise<{ acked: string[] }>
  isReverseStreamConnected(nodeId: string): boolean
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
  receive(
    rawBody: Uint8Array,
    headers: Headers,
    sourceMeta?: ReceivePairSourceMeta,
  ): Promise<ImReceiveResult>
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
  readonly pairing: PairInviteManager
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
  private readonly reverseStreams = new Map<
    string,
    { onFrame: ReverseStreamFrameHandler; onClose?: () => void }
  >()
  private readonly transientEventIds = new Set<string>()
  private readonly transientRelayScopes = new Map<string, RoomRelayScope>()
  private config: ImSettings
  private timer?: NodeJS.Timeout
  private maintenance?: Promise<void>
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
    this.peers = new PeerRegistry(storage, identity.node_id, () => this.config.allow_relay, {
      isReverseConnected: (nodeId) => this.reverseStreams.has(nodeId),
      onPeerRevoked: (nodeId) => this.closeReverseStream(nodeId),
    })
    this.pairing = new PairInviteManager(
      storage,
      identity,
      this.peers,
      () => this.card(),
      () => this.opts.now?.() ?? Date.now(),
      (peer, requestId, tokenId) => this.pushPairAccepted(peer, requestId, tokenId),
    )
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
      now: () => this.opts.now?.() ?? Date.now(),
      maxHops: 4,
      allowRelay: settings.allow_relay,
    })
    this.rooms = new RoomService({
      identity,
      storage,
      now: () => this.opts.now?.() ?? Date.now(),
      sendEvent: (t, ty, p, priority) => this.sendEvent(t, ty, p, priority),
      sendTransient: (t, ty, p) => this.sendTransient(t, ty, p),
      events: { publish: (e) => this.publish(e) },
      actors: () => this.actors(),
      canAutoJoin: async (node, actor) =>
        this.config.allow_auto_join_rooms &&
        !!(await this.peers.get(node))?.enabled &&
        this.actors().includes(actor),
      resolvePeer: (id) => this.peers.resolve(id),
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
      now: () => this.opts.now?.() ?? Date.now(),
      sendEvent: (target, type, payload) => this.sendEvent([target], type, payload, 'blob'),
      roomUploadLimit: (room, from, actor) =>
        this.rooms.roomUploadLimit(room, from, actor ?? 'main'),
    })
  }
  private endpoints() {
    if (this.reachability() === 'outbound_only') return []
    return typeof this.opts.endpoints === 'function'
      ? this.opts.endpoints()
      : (this.opts.endpoints ?? this.identity.endpoints ?? [])
  }
  private reachability(): ImNodeReachability {
    if (typeof this.opts.reachability === 'function') return this.opts.reachability()
    return this.opts.reachability ?? this.identity.reachability ?? 'direct'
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
    const reachability = this.reachability()
    const endpoints = this.endpoints()
    const card = await buildImA2aAgentCard({
      identity: {
        ...this.publicIdentity,
        endpoints,
        actors: this.actors(),
        ...(reachability === 'outbound_only' ? { reachability } : {}),
      },
      name: this.name,
      url: endpoints[0] ?? '',
    })
    card.capabilities?.extensions?.push({ uri: IM_ROOM_DM_EXTENSION_URI, required: false })
    return card
  }
  async pairingCode() {
    const { encodePairingBundle } = await import('@virtualbeings/im-proto/wire')
    return encodePairingBundle(await this.card())
  }
  async inspectPairingCode(code: string): Promise<PairingCodeInspection> {
    return inspectRawPairingCode(code, {
      localNodeId: this.identity.node_id,
      nowMs: this.opts.now?.() ?? Date.now(),
    })
  }
  async diagnose(context: ImDiagnoseContext = {}): Promise<ImNodeDiagnosis> {
    const peers = await this.peers.list()
    return buildNodeDiagnosis({
      nodeId: this.identity.node_id,
      name: this.name,
      reachability: this.reachability(),
      endpoints: this.endpoints(),
      capabilities: this.identity.capabilities,
      peers,
      isReverseConnected: (nodeId) => this.reverseStreams.has(nodeId),
      ...context,
    })
  }
  isReverseStreamConnected(nodeId: string): boolean {
    return this.reverseStreams.has(nodeId)
  }
  private closeReverseStream(nodeId: string): void {
    const active = this.reverseStreams.get(nodeId)
    if (!active) return
    this.reverseStreams.delete(nodeId)
    try {
      active.onClose?.()
    } catch {
      // ignore close callback failures
    }
  }
  private reversePendingKey(nodeId: string, eventId: string): string {
    return `im:reverse-pending:${nodeId}:${eventId}`
  }
  private async enqueueReversePending(nodeId: string, frame: PeerRelayFrame): Promise<void> {
    const now = this.opts.now?.() ?? Date.now()
    const expiresAt = frame.expires_at ?? now + 24 * 60 * 60_000
    await this.storage.set(this.reversePendingKey(nodeId, frame.event_id), frame, expiresAt)
    const active = this.reverseStreams.get(nodeId)
    if (active) {
      await Promise.resolve(active.onFrame(frame)).catch(() => undefined)
    }
  }
  async authenticateStreamRequest(
    method: 'GET' | 'POST',
    path: string,
    rawBody: Uint8Array,
    headers: Headers,
  ): Promise<{ nodeId: string; peer: ImNodeIdentityPublic }> {
    const nodeId = headers.get('x-im-node-id') ?? ''
    const timestamp = headers.get('x-im-timestamp') ?? ''
    const signature = headers.get('x-im-signature') ?? ''
    const peer = await this.peers.resolve(nodeId)
    if (!peer) throw new ImTransportError('IM_PEER_UNKNOWN', 401, 'IM_AUTH_FAILED')
    const nowMs = this.opts.now?.() ?? Date.now()
    const ok = await verifyStreamRequestSignature(
      method,
      path,
      rawBody,
      nodeId,
      timestamp,
      signature,
      peer,
      { nowMs },
    )
    if (!ok) throw new ImTransportError('IM_SIGNATURE_INVALID', 401, 'IM_AUTH_FAILED')
    return { nodeId, peer }
  }
  async openReverseStream(
    nodeId: string,
    onFrame: ReverseStreamFrameHandler,
    onClose?: () => void,
  ): Promise<() => void> {
    if (this.closed) throw new ImTransportError('IM runtime closed', 503, 'IM_UNAVAILABLE')
    const peer = await this.peers.get(nodeId)
    if (!peer || !peer.enabled)
      throw new ImTransportError('unknown or disabled peer', 401, 'IM_AUTH_FAILED')
    this.closeReverseStream(nodeId)
    const session = { onFrame, ...(onClose ? { onClose } : {}) }
    this.reverseStreams.set(nodeId, session)
    await this.peers.markVerified(nodeId)

    const now = this.opts.now?.() ?? Date.now()
    const pendingEntries = await this.storage.entries<PeerRelayFrame>(
      `im:reverse-pending:${nodeId}:`,
    )
    for (const { key, value: frame } of pendingEntries) {
      if (this.reverseStreams.get(nodeId) !== session) break
      if (frame.expires_at !== undefined && frame.expires_at <= now) {
        await this.storage.delete(key)
        continue
      }
      await Promise.resolve(onFrame(frame)).catch(() => undefined)
    }

    const outbox = await this.node.getOutbox()
    for (const record of outbox) {
      if (this.reverseStreams.get(nodeId) !== session) break
      if (record.state === 'acked') continue
      if (!record.frame.target_node_ids.includes(nodeId)) continue
      if (record.expires_at !== undefined && record.expires_at <= now) continue
      const wireFrame = record.frame as unknown as PeerRelayFrame
      const projected: PeerRelayFrame =
        wireFrame.target_node_ids.length === 1
          ? wireFrame
          : {
              ...wireFrame,
              target_node_ids: [nodeId],
              encrypted: {
                ...wireFrame.encrypted,
                recipients: wireFrame.encrypted.recipients.filter((r) => r.node_id === nodeId),
              },
            }
      await Promise.resolve(onFrame(projected)).catch(() => undefined)
    }

    return () => {
      if (this.reverseStreams.get(nodeId) === session) {
        this.reverseStreams.delete(nodeId)
      }
    }
  }
  async acknowledgeReverseFrames(
    nodeId: string,
    eventIds: readonly string[],
  ): Promise<{ acked: string[] }> {
    const peer = await this.peers.resolve(nodeId)
    if (!peer) throw new ImTransportError('unknown or disabled peer', 401, 'IM_AUTH_FAILED')
    const acked: string[] = []
    for (const rawId of eventIds.slice(0, 100)) {
      if (typeof rawId !== 'string' || !rawId || rawId.length > 128) continue
      let matched = false
      const pendingKey = this.reversePendingKey(nodeId, rawId)
      if (await this.storage.get<PeerRelayFrame>(pendingKey)) {
        await this.storage.delete(pendingKey)
        matched = true
      }
      if (await this.acknowledgeOutboxFrame(rawId, nodeId)) {
        matched = true
      }
      if (matched) acked.push(rawId)
    }
    await this.peers.markVerified(nodeId)
    return { acked }
  }
  async createPairInvite(input?: CreatePairInviteInput) {
    return this.pairing.createInvite(input)
  }
  async listPairInvites() {
    return this.pairing.listInvites()
  }
  async revokePairInvite(tokenId: string) {
    return this.pairing.revokeInvite(tokenId)
  }
  async listPairRequests() {
    return this.pairing.listRequests()
  }
  async approvePairRequest(requestId: string, options?: ApprovePairRequestOptions) {
    return this.pairing.approveRequest(requestId, options)
  }
  async declinePairRequest(requestId: string) {
    return this.pairing.declineRequest(requestId)
  }
  async canAcceptPairingRequestHeader(headers: Headers) {
    const tokenId = headers.get('x-im-pair-token-id') ?? ''
    const nodeId = headers.get('x-im-node-id') ?? ''
    if (!tokenId) return false
    return this.pairing.canAcceptInviteHeader(tokenId, nodeId, this.opts.now?.() ?? Date.now())
  }
  private async pushPairAccepted(peer: ImPeer, requestId: string, tokenId: string) {
    if (this.closed) return
    const now = this.opts.now?.() ?? Date.now()
    const payload: PeerPairResultPayload = {
      request_id: requestId,
      token_id: tokenId,
      decision: 'accepted',
      responder_card: await this.card(),
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.identity.node_id,
        timestamp: new Date(now).toISOString(),
        type: 'peer.pair.result',
        payload,
      },
      this.identity,
    )
    const frame = await createPeerRelayFrame(envelope, [peer], {
      target_node_ids: [peer.node_id],
      priority: 'control',
      hop_limit: 0,
      created_at: now,
      expires_at: now + 24 * 60 * 60_000,
    })
    if (this.reverseStreams.has(peer.node_id) || (!peer.endpoint && !peer.relay_url)) {
      await this.enqueueReversePending(peer.node_id, frame)
      return
    }
    if (this.opts.transport) await this.opts.transport(peer, frame)
    else await sendSignedFrame(this.identity, this.peers, frame, 5000)
  }
  async addPairingCode(code: string, options: { note?: string } = {}): Promise<AddPairingResult> {
    if (!isPairingInviteCode(code)) {
      const peer = await this.peers.addCode(code)
      return { peer, pair_status: 'static' }
    }
    const decoded = await decodePairingInvite(code)
    const now = this.opts.now?.() ?? Date.now()
    if (decoded.peerExtension.node_id === this.identity.node_id) {
      throw new ImTransportError('cannot pair local identity', 400, 'IM_PAIR_SELF')
    }
    if (Date.parse(decoded.expires_at) <= now) {
      throw new ImTransportError('pairing invite expired', 400, 'IM_PAIR_INVITE_EXPIRED')
    }
    const note = options.note?.trim()
    if (note !== undefined && note.length > MAX_PAIRING_NOTE_LENGTH) {
      throw new ImTransportError('pairing note too long', 400, 'IM_PAIR_NOTE_TOO_LONG')
    }
    const existedBefore = await this.peers.get(decoded.peerExtension.node_id)
    const peer = await this.peers.addFromCard(decoded.card, {
      pairing_state: 'pending_outbound',
      pending_token_id: decoded.token_id,
      pending_expires_at: decoded.expires_at,
    })
    const requestId = randomUUID()
    const payload: PeerPairRequestPayload = {
      request_id: requestId,
      token_id: decoded.token_id,
      token_secret: decoded.token_secret,
      requester_card: await this.card(),
      ...(note ? { note } : {}),
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.identity.node_id,
        timestamp: new Date(now).toISOString(),
        type: 'peer.pair.request',
        payload,
      },
      this.identity,
    )
    const frame = await createPeerRelayFrame(envelope, [decoded.peerExtension], {
      target_node_ids: [decoded.peerExtension.node_id],
      priority: 'control',
      hop_limit: 0,
      created_at: now,
      expires_at: Date.parse(decoded.expires_at),
    })
    const hopAuthKey = await derivePairingHopKey(decoded.token_id, decoded.token_secret)
    await this.pairing.saveOutboundAttempt({
      peer_node_id: peer.node_id,
      token_id: decoded.token_id,
      hop_auth_key: hopAuthKey,
      request_id: requestId,
      frame,
      expires_at: decoded.expires_at,
    })
    return this.transmitOutboundPairAttempt(
      peer,
      !existedBefore,
      decoded.token_id,
      hopAuthKey,
      frame,
    )
  }
  async resendPairingRequest(nodeId: string): Promise<AddPairingResult> {
    const peer = await this.peers.get(nodeId)
    if (!peer) throw new ImTransportError('unknown peer', 404, 'IM_PEER_UNKNOWN')
    if (peer.pairing_state !== 'pending_outbound') {
      return { peer, pair_status: 'paired' }
    }
    const attempt = await this.pairing.getOutboundAttempt(nodeId)
    if (!attempt) {
      throw new ImTransportError('pairing invite expired', 410, 'IM_PAIR_INVITE_EXPIRED')
    }
    return this.transmitOutboundPairAttempt(
      peer,
      false,
      attempt.token_id,
      attempt.hop_auth_key,
      attempt.frame,
    )
  }

  async removePeer(nodeId: string): Promise<{
    removed: boolean
    removedFromHostedRooms: number
    deletedHostedOwnerRooms: number
    leftRemoteRooms: number
  }> {
    const peer = await this.peers.get(nodeId)
    if (!peer)
      return {
        removed: false,
        removedFromHostedRooms: 0,
        deletedHostedOwnerRooms: 0,
        leftRemoteRooms: 0,
      }
    // Room cleanup runs while the peer is still registered, so a peer that is
    // online through its reverse stream receives the transient removals live.
    const roomCleanup = await this.rooms.cleanupPeerBeforeUnbind(nodeId, {
      notifyPeer: peer.enabled === true,
      notifyTimeoutMs: 1500,
    })
    // The registry hook closes the reverse stream for the removed peer.
    await this.peers.remove(nodeId)
    await this.node.dropOutboxForTarget(nodeId)
    await this.pairing.clearOutboundAttempt(nodeId)
    for (const { key } of await this.storage.entries<PeerRelayFrame>(
      `im:reverse-pending:${nodeId}:`,
    ))
      await this.storage.delete(key)
    return { removed: true, ...roomCleanup }
  }
  private async transmitOutboundPairAttempt(
    peer: ImPeer,
    rollbackOnAuthFail: boolean,
    tokenId: string,
    hopAuthKey: string,
    frame: PeerRelayFrame,
  ): Promise<AddPairingResult> {
    try {
      const sendOpts: SendSignedFrameOptions = { pairInvite: { tokenId, hopAuthKey } }
      const receipt = this.opts.transport
        ? await this.opts.transport(peer, frame, sendOpts)
        : await sendSignedFrame(this.identity, this.peers, frame, 5000, sendOpts)
      if (receipt && receipt.pairStatus === 'paired') {
        await this.pairing.clearOutboundAttempt(peer.node_id)
        const updated = (await this.peers.markPaired(peer.node_id)) ?? peer
        return { peer: updated, pair_status: 'paired' }
      }
      const current = (await this.peers.get(peer.node_id)) ?? peer
      if (current.pairing_state !== 'pending_outbound') {
        await this.pairing.clearOutboundAttempt(peer.node_id)
        return { peer: current, pair_status: 'paired' }
      }
      return { peer: current, pair_status: 'pending' }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const isAuthRejected =
        message === 'IM_HTTP_401' ||
        message === 'IM_HTTP_403' ||
        (error instanceof PairError && error.status === 401) ||
        (error instanceof ImTransportError && (error.status === 401 || error.status === 403))
      if (isAuthRejected) {
        await this.pairing.clearOutboundAttempt(peer.node_id)
        if (rollbackOnAuthFail) await this.peers.remove(peer.node_id)
        throw new ImTransportError('pairing invite rejected', 401, 'IM_PAIR_INVITE_REJECTED')
      }
      return { peer, pair_status: 'unreachable' }
    }
  }
  private async acknowledgeOutboxFrame(eventId: string, peerNodeId: string): Promise<boolean> {
    const acked = await this.node.acknowledge(eventId, peerNodeId)
    if (acked) await this.storage.delete(`im:room-relay:${eventId}`)
    return acked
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
    if (eventId) {
      await this.acknowledgeOutboxFrame(eventId, host)
      await this.storage.delete(key)
    }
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
    if (scope) {
      if (transient) {
        this.transientRelayScopes.set(frame.event_id, scope)
      } else {
        await this.storage.set(`im:room-relay:${frame.event_id}`, scope, expiresAt)
      }
    }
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
      if (transient) this.transientEventIds.add(frame.event_id)
      sent = transient ? await this.node.sendTransient(frame) : await this.node.send(frame)
    } catch (error) {
      if (postCorrelationKey) await this.storage.delete(postCorrelationKey)
      throw error
    } finally {
      if (transient) {
        this.transientEventIds.delete(frame.event_id)
        this.transientRelayScopes.delete(frame.event_id)
      }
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
        const stream = this.reverseStreams.get(target)
        const hasDirectOrRelay = Boolean(peer.endpoint || peer.relay_url || peer.endpoints?.length)
        if (stream) {
          await stream.onFrame(frame)
        } else if (
          !hasDirectOrRelay &&
          (peer.reachability === 'outbound_only' || !this.opts.transport)
        ) {
          throw new RoomError('upstream_unreachable')
        } else if (this.opts.transport) {
          await this.opts.transport(peer, frame)
        } else {
          await sendSignedFrame(this.identity, this.peers, frame, 5000, { roomDm: true })
        }
      } catch (error) {
        if (error instanceof RoomError) throw error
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
        ? (this.transientRelayScopes.get(frame.event_id) ??
          (await this.storage.get<RoomRelayScope>(`im:room-relay:${frame.event_id}`)) ??
          roomRelayScopeFromFrame(frame))
        : undefined
    const outbound = !this.roomMultiHop(scope) ? { ...wireFrame, hop_limit: 0 } : wireFrame
    let reverseOffline = false
    let usedReverseStream = false
    for (const id of outbound.target_node_ids) {
      const p = await this.peers.get(id)
      if (!p || !p.enabled) throw new Error('IM_PEER_UNKNOWN')
      const targetFrame: PeerRelayFrame =
        outbound.target_node_ids.length === 1
          ? outbound
          : {
              ...outbound,
              target_node_ids: [id],
              encrypted: {
                ...outbound.encrypted,
                recipients: outbound.encrypted.recipients.filter((r) => r.node_id === id),
              },
            }
      const stream = this.reverseStreams.get(id)
      if (stream) {
        usedReverseStream = true
        await stream.onFrame(targetFrame)
        continue
      }
      const hasDirectOrRelay = Boolean(p.endpoint || p.relay_url || p.endpoints?.length)
      if (!hasDirectOrRelay && (p.reachability === 'outbound_only' || !this.opts.transport)) {
        reverseOffline = true
        continue
      }
      if (this.opts.transport) {
        await this.opts.transport(p, targetFrame)
      } else {
        await sendSignedFrame(this.identity, this.peers, targetFrame)
      }
    }
    if (reverseOffline) throw new Error('IM_REVERSE_OFFLINE')
    // Direct HTTP and relay hops confirm delivery synchronously via a verified receipt,
    // whereas reverse-stream pushes wait for explicit confirmation via acknowledgeReverseFrames().
    if (
      !usedReverseStream &&
      !this.transientEventIds.has(frame.event_id) &&
      outbound.target_node_ids.length > 0
    ) {
      await this.acknowledgeOutboxFrame(frame.event_id, outbound.target_node_ids[0]!)
    }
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
    if (envelope.type === 'peer.pair.request') {
      throw new ImTransportError('unexpected pairing request', 400, 'IM_FRAME_INVALID')
    }
    if (envelope.type === 'peer.pair.result') {
      if (wireFrame.route_trace.length > 1) {
        throw new ImTransportError('relayed pair result not allowed', 403, 'IM_ROUTE_DENIED')
      }
      const result = envelope.payload
      await this.peers.addFromCard(result.responder_card, { pairing_state: 'paired' })
      await this.peers.markPaired(envelope.from_node_id)
      await this.pairing.clearOutboundAttempt(envelope.from_node_id)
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
      if (p.attachments !== undefined) {
        if (!Array.isArray(p.attachments) || p.attachments.length > 8)
          throw new ImTransportError('invalid DM attachments', 422, 'IM_ATTACHMENT_INVALID')
        for (const item of p.attachments) {
          if (
            !isImAttachmentManifest(item) ||
            item.source_node_id !== envelope.from_node_id ||
            item.target_node_id !== this.identity.node_id ||
            (p.room_id ? item.room_id !== p.room_id : item.room_id !== undefined)
          ) {
            throw new ImTransportError('invalid DM attachment', 422, 'IM_ATTACHMENT_INVALID')
          }
          this.attachments.registerManifest(item)
        }
      }
    }
    if (envelope.type === 'peer.blob.chunk' || envelope.type === 'peer.blob.request')
      await this.attachments.receive(envelope.from_node_id, envelope.type, envelope.payload)
    await this.rooms.receive(envelope)
    this.registerRoomAttachmentManifests(envelope)
    for (const listener of this.envelopeListeners) await listener(envelope)
  }

  private registerRoomAttachmentManifests(envelope: PeerEnvelope): void {
    if (envelope.type === 'peer.room.post') {
      const p = envelope.payload as { room_id?: string; attachments?: unknown[] }
      if (!p.room_id || !Array.isArray(p.attachments)) return
      for (const item of p.attachments) {
        if (!isImAttachmentManifest(item)) continue
        const verified = this.rooms.hostedAttachment(
          p.room_id,
          item.attachment_id,
          envelope.from_node_id,
        )
        if (verified) this.attachments.registerManifest(verified)
      }
      return
    }
    if (envelope.type === 'peer.room.message') {
      const p = envelope.payload as {
        room_id?: string
        host_node_id?: string
        message?: { speaker_node_id?: string; attachments?: unknown[] }
      }
      const msg = p.message
      if (!p.room_id || !p.host_node_id || !msg?.speaker_node_id || !Array.isArray(msg.attachments))
        return
      for (const item of msg.attachments) {
        if (
          isImAttachmentManifest(item) &&
          item.room_id === p.room_id &&
          item.target_node_id === p.host_node_id &&
          item.source_node_id === msg.speaker_node_id
        ) {
          this.attachments.registerManifest(item)
        }
      }
      return
    }
    if (envelope.type === 'peer.room.sync_response') {
      const p = envelope.payload as {
        room_id?: string
        host_node_id?: string
        messages?: Array<{ speaker_node_id?: string; attachments?: unknown[] }>
      }
      if (!p.room_id || !p.host_node_id || !Array.isArray(p.messages)) return
      for (const msg of p.messages) {
        if (!msg?.speaker_node_id || !Array.isArray(msg.attachments)) continue
        for (const item of msg.attachments) {
          if (
            isImAttachmentManifest(item) &&
            item.room_id === p.room_id &&
            item.target_node_id === p.host_node_id &&
            item.source_node_id === msg.speaker_node_id
          ) {
            this.attachments.registerManifest(item)
          }
        }
      }
    }
  }
  async receive(
    rawBody: Uint8Array,
    headers: Headers,
    sourceMeta: ReceivePairSourceMeta = {},
  ): Promise<ImReceiveResult> {
    const nowMs = this.opts.now?.() ?? Date.now()
    const pairTokenId = headers.get('x-im-pair-token-id')
    if (pairTokenId !== null) {
      try {
        const result = await this.pairing.receivePairingFrame(rawBody, headers, sourceMeta, nowMs)
        return {
          status: result.status,
          event_id: result.event_id,
          pair_status: result.pair_status,
          ...(result.request_id ? { request_id: result.request_id } : {}),
        }
      } catch (error) {
        const x = error as Error & { status?: number; code?: string }
        throw new ImTransportError(x.message, x.status ?? 401, x.code ?? 'IM_AUTH_FAILED')
      }
    }
    let authenticated
    try {
      authenticated = await authenticateFrame(rawBody, headers, this.peers, nowMs)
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
    if (this.closed) return { sent: 0, expired: 0, remaining: 0 }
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
    for (const nodeId of [...this.reverseStreams.keys()]) {
      this.closeReverseStream(nodeId)
    }
    await Promise.allSettled([this.maintenance, ...this.roomDmInboxWrites.values()])
    await this.attachments.close()
    // A store the host brought is the host's to close.
    if (this.ownsStorage) this.storage.close?.()
  }
  private readonly roomSyncCursors = new Map<string, string | undefined>()
  private roomSyncActorIndex = 0
  private async syncNextRemoteRoom() {
    if (this.closed) return
    const actors = this.actors()
    if (actors.length === 0) return
    const actor = actors[this.roomSyncActorIndex % actors.length]!
    this.roomSyncActorIndex = (this.roomSyncActorIndex + 1) % actors.length
    const nextCursor = await this.rooms.syncNextRemote(actor, this.roomSyncCursors.get(actor))
    this.roomSyncCursors.set(actor, nextCursor)
  }
  async start() {
    await this.peers.list()
    await this.rooms.hydrate()
    this.timer = setInterval(() => {
      if (this.closed || this.maintenance) return
      this.maintenance = Promise.allSettled([
        this.flush(),
        this.rooms.retryPendingJoins(),
        this.syncNextRemoteRoom(),
      ])
        .then(() => undefined)
        .finally(() => {
          this.maintenance = undefined
        })
    }, 5000)
    this.timer.unref?.()
  }
}
export async function createImRuntime(options: ImRuntimeOptions): Promise<ImRuntime> {
  await mkdir(path.join(options.dataDir, 'im'), { recursive: true })
  const ownsStorage = options.storage === undefined
  const storage: JsonKeyValueStore =
    options.storage ??
    new SqliteStorage(
      path.join(options.dataDir, 'im', 'im.sqlite'),
      options.now ? { now: options.now } : undefined,
    )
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
