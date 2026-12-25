import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname } from 'node:path'
import {
  inspectPairingCode as inspectRawPairingCode,
  type PairingCodeInspection,
} from '@coworker/im-runtime'
import {
  isImAttachmentManifest,
  RoomDmService,
  type ImAttachmentManifest,
  type RoomView,
} from '@virtualbeings/im-proto/node'
import {
  buildImA2aAgentCard,
  canonicalJson,
  createPairingSecret,
  createPairingTokenId,
  createPeerEventId,
  createPeerRelayFrame,
  decodePairingBundle,
  decodePairingInvite,
  decryptEnvelopeForRecipient,
  derivePairingHopKey,
  encodePairingBundle,
  encodePairingInvite,
  extractImA2aPeerExtension,
  hashPairingSecret,
  IM_NODE_ID_PATTERN,
  IM_PAIRING_BUNDLE_PREFIX,
  IM_PAIRING_INVITE_PREFIX,
  IM_ROOM_DM_EXTENSION_URI,
  isImAddress,
  MAX_PAIRING_NOTE_LENGTH,
  MAX_PAIRING_REQUEST_BYTES,
  publicImIdentity,
  signEnvelope,
  signHopRequest,
  signPairingHopProof,
  signStreamRequest,
  validPairTokenId,
  validatePeerRelayFrame,
  verifyEnvelope,
  verifyHopRequestSignature,
  verifyPairingHopProof,
  verifyPairingSecretHash,
  type A2aAgentCard,
  type PeerEnvelope,
  type ImNodeIdentity,
  type PeerDmPayload,
  type PeerPairRequestPayload,
  type PeerPairResultPayload,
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
  publicDmAttachments,
  type DmAttachmentRef,
  type HumanInboundMode,
  type HumanPairInviteMode,
  type HumanPairInviteStatus,
  type HumanPairRequestStatus,
  type PeerDeliveryErrorCode,
  type PeerDmCounts,
  type PeerPairingState,
  type HumanRoomDmMessage,
  type PendingMessage,
  type RoomDmScope,
  type StoredPairInvite,
  type StoredPairRequest,
  type StoredPeer,
} from './store.js'
import {
  directImAck,
  directImStream,
  ReverseStreamManager,
  type ReversePeerTarget,
  type ReverseStreamHandlers,
} from './reverseStream.js'
import { detectTailscaleHttpsCandidates, type HumanEndpointCandidate } from './tailscale.js'
import { MAX_DM_FILE_BYTES } from '../../wire.js'
import {
  HumanRelayStore,
  HumanRooms,
  RoomError,
  type HumanImRelayRoute,
  type HumanRoomInput,
  type HumanRoomInviteInput,
  type HumanRoomPostOptions,
} from './rooms.js'
import {
  directEndpoint,
  isLoopbackDirectEndpoint,
  LOOPBACK,
  MAX_FRAME_BYTES,
  postFrame,
  readBody,
  type SendOutcome,
} from './transport.js'

export type { HumanCredentials } from './identity.js'
export type {
  DmAttachmentRef,
  HumanInboundMode,
  HumanPairInviteMode,
  HumanPairInviteStatus,
  HumanPairRequestStatus,
  PeerDeliveryErrorCode,
  PeerPairingState,
  StoredPeer,
} from './store.js'
export type { HumanEndpointCandidate } from './tailscale.js'
export type { PairingCodeInspection } from '@coworker/im-runtime'
export { RoomError } from './rooms.js'
export type {
  HumanImRelayRoute,
  HumanRoomInput,
  HumanRoomInviteInput,
  HumanRoomPostOptions,
  HumanRoomInboxItem,
  HumanRoomAttachment,
  RoomView,
  RoomInvite,
} from './rooms.js'

export type HumanReachabilityScope = 'loopback_only' | 'direct_https' | 'outbound_only'

export interface HumanImIdentity {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
  listenPort?: number
  publicEndpoint?: string | null
  inboundMode?: HumanInboundMode
  scope?: HumanReachabilityScope
  managedByEnv?: { endpoint: boolean; port: boolean }
  /** Local capability labels for the governance top card. */
  capabilities?: { host?: boolean; roomDm?: boolean; relay?: boolean }
}

export interface HumanNetworkConfig {
  mode: HumanInboundMode
  listenHost: string
  listenPort: number
  publicEndpoint: string | null
  advertisedEndpoint: string
  scope: HumanReachabilityScope
  managedByEnv: { endpoint: boolean; port: boolean }
  candidates: HumanEndpointCandidate[]
}

export interface HumanSelfProbeResult {
  ok: boolean
  endpoint: string
  checkedAt: string
  error?: 'invalid_endpoint' | 'unreachable' | 'mismatch' | 'rejected'
}

export interface HumanNodeDiagnosis {
  node: {
    nodeId: string
    endpoint: string
    listenPort: number
    inboundMode: HumanInboundMode
    scope: HumanReachabilityScope
    publicEndpoint: string | null
    managedByEnv: { endpoint: boolean; port: boolean }
  }
  peers: Array<{
    nodeId: string
    name: string
    enabled: boolean
    pairingState?: PeerPairingState
    endpoint: string
    transportMode: 'direct' | 'relay' | 'multi_hop'
    reverseConnected: boolean
    healthStatus: PeerHealthStatus
    lastError?: PeerDeliveryErrorCode
    issues: string[]
  }>
  issues: Array<{
    code: string
    severity: 'info' | 'warning' | 'error'
    peerNodeId?: string
    remediation: string
  }>
}

export type PeerHealthStatus = 'disabled' | 'online' | 'degraded' | 'unknown'

export interface PeerProbeResult {
  nodeId: string
  ok: boolean
  status: PeerHealthStatus
  error?: PeerDeliveryErrorCode
  checkedAt: string
  transportMode: 'direct' | 'relay' | 'multi_hop'
  nextHopNodeId?: string
  /** True when routed via another peer so `ok` confirms next-hop forwarding custody. */
  viaHop?: boolean
}

export interface HumanImPeer {
  nodeId: string
  /** Effective display name: `displayName || name`. */
  name: string
  /** Original remote name from the pairing bundle. */
  originalName?: string
  /** Local custom display name, when one is set. */
  customName?: string
  endpoint: string
  actors: string[]
  canHost?: boolean
  /** Missing means enabled, for compatibility with older fixtures. */
  enabled?: boolean
  capabilities?: { participant: boolean; relay: boolean; host: boolean }
  roomDm?: boolean
  /** Ed25519 public key only; private keys never leave the host. */
  publicKey?: string
  encKeyEpoch?: number
  pairingState?: PeerPairingState
  pendingExpiresAt?: string
  pairStatus?: 'static' | 'paired' | 'pending' | 'unreachable'
  pairedAt?: string
  updatedAt?: string
  transport?: {
    mode: 'direct' | 'relay' | 'multi_hop'
    relayUrl?: string | null
    relayInvalid?: boolean
    reverseConnected?: boolean
    nextHopNodeId?: string
    relatedRouteCount?: number
  }
  health?: {
    status: PeerHealthStatus
    lastVerifiedAt?: string
    lastError?: PeerDeliveryErrorCode
    lastErrorAt?: string
  }
  outbox?: {
    dmQueued: number
    dmFailed: number
    roomPending: number
    relayQueued: number
  }
  /** What unbinding this peer would do to rooms on both sides. */
  rooms?: PeerRoomImpact
}

/** Room-relationship counts for the unbind confirmation dialog. */
export interface PeerRoomImpact {
  hostedMemberRooms: number
  hostedOwnerRooms: number
  remoteHostedRooms: number
  remoteOwnedRooms: number
}

export interface OutboxSummaryPeer {
  nodeId: string
  name?: string
  dmQueued: number
  dmFailed: number
  roomPending: number
  relayQueued: number
  nextAttemptAt?: string
  lastError?: PeerDeliveryErrorCode
}

export interface OutboxSummary {
  totals: { dmQueued: number; dmFailed: number; roomPending: number; relayQueued: number }
  byPeer: OutboxSummaryPeer[]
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
  attachments?: DmAttachmentRef[]
}

export interface HumanPairInviteInput {
  label?: string
  ttlMs?: number
  maxUses?: number
  mode?: HumanPairInviteMode
}

export interface HumanPairInvite {
  tokenId: string
  label?: string
  mode: HumanPairInviteMode
  maxUses: number
  usedCount: number
  pendingCount: number
  status: HumanPairInviteStatus
  createdAt: string
  expiresAt: string
  revokedAt?: string
}

export interface HumanPairInviteCreated {
  invite: HumanPairInvite
  inviteCode: string
}

export interface HumanPairRequest {
  requestId: string
  tokenId: string
  inviteLabel?: string
  requesterNodeId: string
  requesterName: string
  requesterPublicKey: string
  requesterEndpoint?: string
  requesterReachability?: 'direct' | 'outbound_only'
  requesterActors: string[]
  requesterCapabilities: { participant: boolean; relay: boolean; host: boolean }
  requesterRoomDm?: boolean
  note?: string
  loopbackWarning?: boolean
  existingDisabled?: boolean
  createdAt: string
  expiresAt: string
  status: HumanPairRequestStatus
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
  | 'peer_mismatch'
  | 'peer_disabled'
  | 'invalid_endpoint'
  | 'invalid_display_name'
  | 'invalid_request'
  | 'operation_pending'
  | 'invite_limit_reached'
  | 'invite_expired'
  | 'invite_rejected'
  | 'pair_request_not_found'
  | 'pair_request_expired'
  | 'pair_queue_full'
  | 'invalid_note'
  | 'port_unavailable'
  | 'managed_by_env'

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
    onError?: (code: PeerDeliveryErrorCode) => void,
    onPairStatus?: (status: 'paired' | 'pending' | undefined) => void,
  ) => Promise<SendOutcome>
  relayStream?: (
    peerNodeId: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    handlers: ReverseStreamHandlers,
    fallback: () => Promise<{ status: number }>,
  ) => Promise<{ status: number }>
  relayAck?: (
    peerNodeId: string,
    body: Buffer,
    headers: Record<string, string>,
    signal: AbortSignal,
    fallback: () => Promise<boolean>,
  ) => Promise<boolean>
  hasRelay?: (peerNodeId: string) => Promise<boolean>
  detectEndpointCandidates?: () => Promise<HumanEndpointCandidate[]>
  enableReverseStream?: boolean
  reverseStreamBackoffMs?: number
  now?: () => number
  retryIntervalMs?: number
}

const MAX_TEXT_BYTES = 8 * 1024
const MAX_DM_ATTACHMENTS = 8
const MAX_PAIRING_BYTES = 16 * 1024
const MAX_REQUESTS = 16
const MAX_SENDS = 4
const OUTBOX_TTL = 23 * 60 * 60 * 1000
const MAX_RELAY_SENDS = 2
const MAX_DISPLAY_NAME = 160
const HEALTH_WRITE_INTERVAL = 60_000
const DEFAULT_PAIR_INVITE_TTL_MS = 15 * 60 * 1000
const MAX_PAIR_INVITE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_AUTO_ACCEPT_TTL_MS = 15 * 60 * 1000
const MIN_PAIR_INVITE_TTL_MS = 1000
const MAX_ACTIVE_PAIR_INVITES = 32
const MAX_PENDING_PAIR_REQUESTS = 32
const MAX_PAIR_INVITE_USES = 10
const MAX_PAIR_LABEL_LENGTH = 80
const PAIR_FAIL_WINDOW_MS = 60_000
const PAIR_FAIL_MAX = 30
const DECODER = new TextDecoder('utf-8', { fatal: true })

function isSocketLoopback(req: IncomingMessage): boolean {
  if (
    req.headers['x-forwarded-for'] ||
    req.headers['x-real-ip'] ||
    req.headers['x-coworker-relay-session-id']
  ) {
    return false
  }
  const addr = (req.socket?.remoteAddress ?? '').toLowerCase()
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function parseFrame(raw: Buffer): PeerRelayFrame {
  return validatePeerRelayFrame(JSON.parse(DECODER.decode(raw)))
}

function healthStatus(peer: StoredPeer): PeerHealthStatus {
  if (peer.enabled === false) return 'disabled'
  if (peer.lastError !== undefined) return 'degraded'
  return peer.lastVerifiedAt !== undefined ? 'online' : 'unknown'
}

function publicPeer(
  peer: StoredPeer,
  routes: readonly HumanImRelayRoute[],
  localNodeId: string,
  dm?: PeerDmCounts,
  relayQueued = 0,
  reverseConnected = false,
  rooms?: PeerRoomImpact,
): HumanImPeer {
  const nodeId = peer.identity.node_id
  const nextHop = routes.find(
    (route) => route.originNodeId === localNodeId && route.targetNodeId === nodeId,
  )?.nextHopNodeId
  const multiHop = nextHop !== undefined && nextHop !== nodeId
  return {
    nodeId,
    name: peer.displayName ?? peer.name,
    originalName: peer.name,
    ...(peer.displayName !== undefined ? { customName: peer.displayName } : {}),
    endpoint: peer.endpoint,
    actors: [...peer.actors],
    canHost: peer.identity.capabilities.host,
    enabled: peer.enabled !== false,
    capabilities: {
      participant: true,
      relay: peer.identity.capabilities.relay,
      host: peer.identity.capabilities.host,
    },
    ...(peer.roomDm === true ? { roomDm: true } : {}),
    publicKey: peer.identity.public_key,
    encKeyEpoch: peer.identity.enc_key_epoch,
    ...(peer.pairingState ? { pairingState: peer.pairingState } : {}),
    ...(peer.pendingExpiresAt ? { pendingExpiresAt: peer.pendingExpiresAt } : {}),
    ...(peer.pairedAt !== undefined ? { pairedAt: peer.pairedAt } : {}),
    ...(peer.updatedAt !== undefined ? { updatedAt: peer.updatedAt } : {}),
    transport: {
      mode: multiHop ? 'multi_hop' : 'direct',
      ...(reverseConnected ? { reverseConnected: true } : {}),
      ...(multiHop ? { nextHopNodeId: nextHop } : {}),
      relatedRouteCount: routes.filter(
        (route) =>
          route.originNodeId === nodeId ||
          route.targetNodeId === nodeId ||
          route.nextHopNodeId === nodeId,
      ).length,
    },
    health: {
      status:
        peer.enabled === false ? 'disabled' : reverseConnected ? 'online' : healthStatus(peer),
      ...(peer.lastVerifiedAt !== undefined ? { lastVerifiedAt: peer.lastVerifiedAt } : {}),
      ...(peer.lastError !== undefined ? { lastError: peer.lastError } : {}),
      ...(peer.lastErrorAt !== undefined ? { lastErrorAt: peer.lastErrorAt } : {}),
    },
    outbox: {
      dmQueued: dm?.queued ?? 0,
      dmFailed: dm?.failed ?? 0,
      roomPending: 0,
      relayQueued,
    },
    ...(rooms ? { rooms } : {}),
  }
}

function validText(text: unknown): text is string {
  return (
    typeof text === 'string' && Boolean(text.trim()) && Buffer.byteLength(text) <= MAX_TEXT_BYTES
  )
}

function validOptionalText(text: unknown): text is string {
  return typeof text === 'string' && Buffer.byteLength(text) <= MAX_TEXT_BYTES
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
  private server: Server
  private readonly rooms: HumanRooms
  private readonly roomDm: RoomDmService
  private readonly reverseStreams: ReverseStreamManager
  private readonly authenticated = new WeakMap<
    PeerRelayFrame['encrypted']['recipients'][number],
    PeerEnvelope
  >()
  private readonly abort = new AbortController()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly sends = new Set<number>()
  private readonly probes = new Map<string, Promise<PeerProbeResult>>()
  private readonly selfProbes = new Map<string, { expiresAt: number; matched: boolean }>()
  private readonly pairFailAttempts: number[] = []
  private listenPort = 0
  private inboundMode: HumanInboundMode = 'auto'
  private persistedPublicEndpoint: string | null = null
  private envPublicEndpoint?: string
  private envPort?: number
  private roomDmSends = 0
  private relayDrain?: Promise<void>
  private outboxFlushRun?: Promise<void>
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
    private readonly relayStream?: HumanImRuntimeOptions['relayStream'],
    private readonly relayAck?: HumanImRuntimeOptions['relayAck'],
    private readonly hasRelay?: HumanImRuntimeOptions['hasRelay'],
    private readonly detectCandidatesImpl?: HumanImRuntimeOptions['detectEndpointCandidates'],
    private readonly enableReverseStream = true,
    reverseStreamBackoffMs?: number,
  ) {
    this.#identity = identity
    this.rooms = new HumanRooms(
      identity,
      name,
      databasePath,
      store,
      now,
      (frame, multiHop) => this.transmitRoom(frame, multiHop).then((outcome) => outcome === 'sent'),
      async (frame) => this.receiveRoomFrame(frame),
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
    this.reverseStreams = new ReverseStreamManager({
      signal: this.abort.signal,
      ...(reverseStreamBackoffMs !== undefined ? { baseBackoffMs: reverseStreamBackoffMs } : {}),
      signStreamHeaders: async (method, routePath, body) => {
        const timestamp = new Date(this.now()).toISOString()
        return {
          'x-im-node-id': this.#identity.node_id,
          'x-im-timestamp': timestamp,
          'x-im-signature': await signStreamRequest(
            method,
            routePath,
            body,
            this.#identity,
            timestamp,
          ),
        }
      },
      openStream: (target, headers, signal, handlers) => {
        const fallback = () => directImStream(target.endpoint, headers, signal, handlers)
        return this.relayStream
          ? this.relayStream(target.nodeId, headers, signal, handlers, fallback)
          : fallback()
      },
      sendAck: (target, body, headers, signal) => {
        const fallback = () => directImAck(target.endpoint, body, headers, signal)
        return this.relayAck
          ? this.relayAck(target.nodeId, body, headers, signal, fallback)
          : fallback()
      },
      onFrame: (peerNodeId, rawJson) => this.handleReverseStreamFrame(peerNodeId, rawJson),
      onStateChange: (peerNodeId, connected) => {
        if (connected) this.markHealth(peerNodeId, undefined)
      },
    })
    this.server = this.createHttpServer()
  }

  private createHttpServer(): Server {
    const server = createServer(
      {
        maxHeaderSize: 8192,
        headersTimeout: 5000,
        requestTimeout: 10000,
        connectionsCheckingInterval: 1000,
      },
      (req, res) => this.handle(req, res),
    )
    server.maxConnections = MAX_REQUESTS * 2
    server.setTimeout(10000, (socket) => socket.destroy())
    return server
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
      const persisted = store.settings()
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
        options.relayStream,
        options.relayAck,
        options.hasRelay,
        options.detectEndpointCandidates,
        options.enableReverseStream ?? true,
        options.reverseStreamBackoffMs,
      )
      await runtime.rooms.start()
      const port = await listen(runtime.server, options.port ?? persisted?.port ?? 0)
      if (options.port === undefined) store.retainPort(port)
      runtime.listenPort = port
      runtime.envPort = options.port
      runtime.inboundMode = persisted?.inbound_mode ?? 'auto'
      runtime.persistedPublicEndpoint = persisted?.public_endpoint ?? null
      if (options.publicEndpoint) {
        const normalizedEnv = directEndpoint(options.publicEndpoint)
        if (!normalizedEnv.startsWith('https://')) throw new TypeError('invalid_endpoint')
        runtime.envPublicEndpoint = normalizedEnv
      }
      const advertised = runtime.computeAdvertisedEndpoint()
      identity.endpoints = advertised ? [advertised] : []
      await runtime.refreshIdentity(advertised)
      runtime.retryTimer = setInterval(() => runtime?.retry(), options.retryIntervalMs ?? 1000)
      runtime.retryTimer.unref()
      runtime.retry()
      void runtime.syncReverseStreams()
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

  private effectivePublicEndpoint(): string | null {
    return this.envPublicEndpoint ?? this.persistedPublicEndpoint
  }

  private computeReachabilityScope(): HumanReachabilityScope {
    const publicEp = this.effectivePublicEndpoint()
    if (this.inboundMode === 'outbound_only' && !this.envPublicEndpoint) {
      return 'outbound_only'
    }
    if (publicEp) return 'direct_https'
    return 'loopback_only'
  }

  private computeAdvertisedEndpoint(): string {
    const scope = this.computeReachabilityScope()
    if (scope === 'outbound_only') return ''
    if (scope === 'direct_https') return this.effectivePublicEndpoint()!
    return `http://${LOOPBACK}:${this.listenPort}/a2a`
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
  removeRoomInbox(ids: readonly string[]) {
    this.assertActive()
    return this.track(this.rooms.removeInbox(ids))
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
  prepareDmAttachment(peerNodeId: string, filename: string, mime: string, bytes: Uint8Array) {
    this.assertActive()
    return this.track(this.rooms.prepareDmAttachment(peerNodeId, filename, mime, bytes))
  }
  dmAttachmentProgress(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
  ) {
    this.assertActive()
    return this.rooms.dmAttachmentProgress(peerNodeId, actorId, messageId, attachmentId)
  }
  openDmAttachment(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    this.assertActive()
    return this.track(
      this.rooms.openDmAttachment(peerNodeId, actorId, messageId, attachmentId, signal),
    )
  }

  identity(): HumanImIdentity {
    this.assertActive()
    return { ...this.view! }
  }

  private async refreshIdentity(endpoint: string) {
    const scope = this.computeReachabilityScope()
    const identity = publicImIdentity(this.#identity)
    identity.capabilities.relay = this.relay
      .routes()
      .some((route) => route.originNodeId !== identity.node_id)
    identity.endpoints = endpoint ? [endpoint] : []
    if (scope === 'outbound_only') identity.reachability = 'outbound_only'
    else delete identity.reachability
    this.#identity.endpoints = identity.endpoints
    if (scope === 'outbound_only') this.#identity.reachability = 'outbound_only'
    else delete this.#identity.reachability
    const card = await buildImA2aAgentCard({ identity, name: this.name, url: endpoint })
    card.capabilities?.extensions?.push({ uri: IM_ROOM_DM_EXTENSION_URI, required: false })
    const pairingCode = await encodePairingBundle(card)
    this.view = {
      nodeId: identity.node_id,
      actorId: HUMAN_ACTOR,
      endpoint,
      pairingCode,
      listenPort: this.listenPort,
      publicEndpoint: this.effectivePublicEndpoint(),
      inboundMode: this.inboundMode,
      scope,
      managedByEnv: {
        endpoint: this.envPublicEndpoint !== undefined,
        port: this.envPort !== undefined,
      },
      capabilities: {
        host: identity.capabilities.host,
        roomDm: true,
        relay: identity.capabilities.relay,
      },
    }
  }

  async getNetworkConfig(
    options: { detectCandidates?: boolean } = {},
  ): Promise<HumanNetworkConfig> {
    this.assertActive()
    const detect = this.detectCandidatesImpl ?? detectTailscaleHttpsCandidates
    const candidates = options.detectCandidates === false ? [] : await detect().catch(() => [])
    return {
      mode: this.inboundMode,
      listenHost: LOOPBACK,
      listenPort: this.listenPort,
      publicEndpoint: this.effectivePublicEndpoint(),
      advertisedEndpoint: this.view!.endpoint,
      scope: this.computeReachabilityScope(),
      managedByEnv: {
        endpoint: this.envPublicEndpoint !== undefined,
        port: this.envPort !== undefined,
      },
      candidates,
    }
  }

  updateNetworkConfig(patch: {
    mode?: HumanInboundMode
    publicEndpoint?: string | null
    port?: number | null
  }): Promise<{ config: HumanNetworkConfig; identity: HumanImIdentity }> {
    this.assertActive()
    return this.track(this.applyNetworkConfig(patch))
  }

  private async applyNetworkConfig(patch: {
    mode?: HumanInboundMode
    publicEndpoint?: string | null
    port?: number | null
  }): Promise<{ config: HumanNetworkConfig; identity: HumanImIdentity }> {
    if (
      patch.mode !== undefined &&
      patch.mode !== 'auto' &&
      patch.mode !== 'direct_https' &&
      patch.mode !== 'outbound_only'
    ) {
      throw new HumanImError('invalid_request')
    }
    if (patch.publicEndpoint !== undefined && this.envPublicEndpoint !== undefined) {
      throw new HumanImError('managed_by_env')
    }
    if (patch.port !== undefined && this.envPort !== undefined) {
      throw new HumanImError('managed_by_env')
    }

    let nextPublicEndpoint = this.persistedPublicEndpoint
    if (patch.publicEndpoint !== undefined) {
      if (patch.publicEndpoint === null || patch.publicEndpoint.trim() === '') {
        nextPublicEndpoint = null
      } else {
        let normalized: string
        try {
          normalized = directEndpoint(patch.publicEndpoint.trim())
        } catch {
          throw new HumanImError('invalid_endpoint')
        }
        if (!normalized.startsWith('https://')) throw new HumanImError('invalid_endpoint')
        nextPublicEndpoint = normalized
      }
    }

    const nextMode: HumanInboundMode = patch.mode ?? this.inboundMode
    if (nextMode === 'direct_https' && !(this.envPublicEndpoint ?? nextPublicEndpoint)) {
      throw new HumanImError('invalid_endpoint')
    }

    if (patch.port !== undefined && patch.port !== null && patch.port !== this.listenPort) {
      if (!Number.isInteger(patch.port) || patch.port < 0 || patch.port > 65_535) {
        throw new HumanImError('invalid_request')
      }
      const replacement = this.createHttpServer()
      let boundPort: number
      try {
        boundPort = await listen(replacement, patch.port)
      } catch {
        try {
          replacement.close()
        } catch {
          // ignore
        }
        throw new HumanImError('port_unavailable')
      }
      const previous = this.server
      this.server = replacement
      this.listenPort = boundPort
      this.store.setPort(boundPort)
      previous.close()
      previous.closeAllConnections()
    }

    this.persistedPublicEndpoint = nextPublicEndpoint
    this.inboundMode = nextMode
    this.store.setNetworkSettings({
      publicEndpoint: nextPublicEndpoint,
      inboundMode: nextMode,
    })
    const advertised = this.computeAdvertisedEndpoint()
    await this.refreshIdentity(advertised)
    await this.syncReverseStreams()
    return {
      config: await this.getNetworkConfig({ detectCandidates: false }),
      identity: this.identity(),
    }
  }

  probeSelfEndpoint(candidateUrl?: string): Promise<HumanSelfProbeResult> {
    this.assertActive()
    return this.track(this.runSelfProbe(candidateUrl))
  }

  private async runSelfProbe(candidateUrl?: string): Promise<HumanSelfProbeResult> {
    const checkedAt = new Date(this.now()).toISOString()
    const rawTarget = (candidateUrl ?? this.effectivePublicEndpoint() ?? this.view!.endpoint).trim()
    let endpoint: string
    try {
      endpoint = directEndpoint(rawTarget)
    } catch {
      return { ok: false, endpoint: rawTarget, checkedAt, error: 'invalid_endpoint' }
    }
    const nonce = randomUUID()
    const expiresAt = this.now() + 10_000
    const entry = { expiresAt, matched: false }
    this.selfProbes.set(nonce, entry)
    const body = Buffer.from(JSON.stringify({ self_probe: nonce }), 'utf8')
    const url = new URL(endpoint)
    const reqFn = url.protocol === 'https:' ? httpsRequest : httpRequest
    try {
      const outcome = await new Promise<{ status: number; bytes: Buffer } | { networkError: true }>(
        (resolve) => {
          const req = reqFn(
            url,
            {
              method: 'POST',
              agent: false,
              signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(5_000)]),
              ...(url.protocol === 'http:' && url.hostname === 'localhost'
                ? { hostname: LOOPBACK, setHost: false }
                : {}),
              headers: {
                host: url.host,
                'content-type': 'application/json',
                'content-length': String(body.length),
                'x-im-self-probe': nonce,
              },
            },
            (response) => {
              void (async () => {
                try {
                  const bytes = (await readBody(response, 4096)) ?? Buffer.alloc(0)
                  resolve({ status: response.statusCode ?? 500, bytes })
                } catch {
                  resolve({ networkError: true })
                }
              })()
            },
          )
          req.once('error', () => resolve({ networkError: true }))
          req.end(body)
        },
      )
      const doneAt = new Date(this.now()).toISOString()
      if ('networkError' in outcome) {
        return { ok: false, endpoint, checkedAt: doneAt, error: 'unreachable' }
      }
      if (outcome.status !== 200) {
        return {
          ok: false,
          endpoint,
          checkedAt: doneAt,
          error: outcome.status >= 500 || outcome.status === 408 ? 'unreachable' : 'rejected',
        }
      }
      try {
        const parsed = JSON.parse(outcome.bytes.toString('utf8')) as {
          ok?: unknown
          node_id?: unknown
          nonce?: unknown
        }
        if (
          entry.matched &&
          parsed?.ok === true &&
          parsed.node_id === this.#identity.node_id &&
          parsed.nonce === nonce
        ) {
          return { ok: true, endpoint, checkedAt: doneAt }
        }
        return { ok: false, endpoint, checkedAt: doneAt, error: 'mismatch' }
      } catch {
        return { ok: false, endpoint, checkedAt: doneAt, error: 'mismatch' }
      }
    } finally {
      this.selfProbes.delete(nonce)
    }
  }

  inspectPairingCode(code: string): Promise<PairingCodeInspection> {
    this.assertActive()
    return inspectRawPairingCode(code, {
      localNodeId: this.#identity.node_id,
      nowMs: this.now(),
    })
  }

  async diagnose(): Promise<HumanNodeDiagnosis> {
    this.assertActive()
    const scope = this.computeReachabilityScope()
    const peers = this.peerViews()
    const issues: HumanNodeDiagnosis['issues'] = []
    if (scope === 'loopback_only') {
      issues.push({
        code: 'local_loopback_only',
        severity: 'info',
        remediation:
          'Local node advertises loopback only (ideal for same-machine pairing). For remote CoWorker peers, connect via outbound-only reverse stream or configure a public HTTPS endpoint in network settings.',
      })
    }
    const peerSummaries: HumanNodeDiagnosis['peers'] = []
    for (const peer of peers) {
      const hasRelayGrant = this.hasRelay ? await this.hasRelay(peer.nodeId) : false
      const transportMode: 'direct' | 'relay' | 'multi_hop' =
        peer.transport?.mode === 'multi_hop' ? 'multi_hop' : hasRelayGrant ? 'relay' : 'direct'
      const reverseConnected = this.reverseStreams.isConnected(peer.nodeId)
      const peerIssues: string[] = []
      if (peer.enabled === false) {
        peerIssues.push('peer_disabled')
      } else if (peer.pairingState === 'pending_outbound') {
        peerIssues.push('peer_pending_approval')
        issues.push({
          code: 'peer_pending_approval',
          severity: 'info',
          peerNodeId: peer.nodeId,
          remediation: 'Waiting for the remote node to approve the friend request.',
        })
      } else if (peer.health?.lastError === 'unauthorized') {
        peerIssues.push('half_paired_401')
        issues.push({
          code: 'half_paired_401',
          severity: 'warning',
          peerNodeId: peer.nodeId,
          remediation:
            'Remote node rejected authentication (401). Import this node’s code on the remote node or re-pair using a one-time invite.',
        })
      } else if (peer.health?.lastError === 'relay_error') {
        peerIssues.push('relay_error')
        issues.push({
          code: 'relay_error',
          severity: 'error',
          peerNodeId: peer.nodeId,
          remediation:
            'Configured infrastructure relay failed. Check the Relay Base URL and token.',
        })
      } else if (peer.health?.lastError === 'unreachable' && !reverseConnected) {
        peerIssues.push('endpoint_unreachable')
        issues.push({
          code: 'endpoint_unreachable',
          severity: 'warning',
          peerNodeId: peer.nodeId,
          remediation:
            'Cannot reach the remote endpoint. Verify network connectivity or configure an infrastructure relay.',
        })
      }
      peerSummaries.push({
        nodeId: peer.nodeId,
        name: peer.name,
        enabled: peer.enabled !== false,
        ...(peer.pairingState ? { pairingState: peer.pairingState } : {}),
        endpoint: peer.endpoint,
        transportMode,
        reverseConnected,
        healthStatus: peer.health?.status ?? 'unknown',
        ...(peer.health?.lastError ? { lastError: peer.health.lastError } : {}),
        issues: peerIssues,
      })
    }
    return {
      node: {
        nodeId: this.#identity.node_id,
        endpoint: this.view!.endpoint,
        listenPort: this.listenPort,
        inboundMode: this.inboundMode,
        scope,
        publicEndpoint: this.effectivePublicEndpoint(),
        managedByEnv: {
          endpoint: this.envPublicEndpoint !== undefined,
          port: this.envPort !== undefined,
        },
      },
      peers: peerSummaries,
      issues,
    }
  }

  async syncReverseStreams(): Promise<void> {
    if (!this.enableReverseStream || this.abort.signal.aborted) return
    const hasPublicInbound =
      Boolean(this.effectivePublicEndpoint()) && this.inboundMode !== 'outbound_only'
    const targets: ReversePeerTarget[] = []
    for (const peer of this.store.peers()) {
      if (peer.enabled === false) continue
      const peerNodeId = peer.identity.node_id
      const hasRelayGrant = this.hasRelay ? await this.hasRelay(peerNodeId) : false
      const hasDirectEndpoint = Boolean(peer.endpoint)
      if (!hasDirectEndpoint && !hasRelayGrant) continue
      const isRemoteTarget =
        hasRelayGrant || (hasDirectEndpoint && !isLoopbackDirectEndpoint(peer.endpoint))
      const shouldStream =
        this.inboundMode === 'outbound_only' || (!hasPublicInbound && isRemoteTarget)
      if (!shouldStream) continue
      targets.push({
        nodeId: peerNodeId,
        endpoint: peer.endpoint,
        pendingOutbound: peer.pairingState === 'pending_outbound',
      })
    }
    this.reverseStreams.sync(targets)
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
    if (
      nextHopNodeId !== null &&
      ids.some((id) => id !== local && this.store.peer(id)?.enabled === false)
    ) {
      throw new HumanImError('peer_disabled')
    }
    if (!this.relay.setRoute(originNodeId, targetNodeId, nextHopNodeId))
      throw new HumanImError('relay_routes_full')
    await this.refreshIdentity(this.view!.endpoint)
    return this.relay.routes()
  }

  listPeers(): HumanImPeer[] {
    this.assertActive()
    return this.peerViews()
  }

  private peerViews(dmCounts = this.store.dmOutboxCounts()): HumanImPeer[] {
    const routes = this.relay.routes()
    const local = this.#identity.node_id
    const dm = new Map(dmCounts.map((entry) => [entry.nodeId, entry]))
    const relayQueued = this.relay.pendingCounts()
    return this.store.peers().map((peer) =>
      publicPeer(
        peer,
        routes,
        local,
        dm.get(peer.identity.node_id),
        relayQueued.get(peer.identity.node_id) ?? 0,
        this.reverseStreams.isConnected(peer.identity.node_id),
        // Synchronous room-relationship counts, so `listPeers` and
        // `describePeers` agree on what an unbind would touch.
        this.rooms.describePeerRoomImpact(peer.identity.node_id),
      ),
    )
  }

  /**
   * Peer list enriched with the room Outbox backlog, which lives in the
   * sequence-ordered node storage and is therefore only readable asynchronously.
   */
  async describePeers(): Promise<HumanImPeer[]> {
    this.assertActive()
    const dmCounts = this.store.dmOutboxCounts()
    const roomCounts = await this.roomOutboxCounts()
    return this.peerViews(dmCounts).map((peer) => ({
      ...peer,
      outbox: {
        dmQueued: peer.outbox?.dmQueued ?? 0,
        dmFailed: peer.outbox?.dmFailed ?? 0,
        roomPending: roomCounts.get(peer.nodeId) ?? 0,
        relayQueued: peer.outbox?.relayQueued ?? 0,
      },
    }))
  }

  private async roomOutboxCounts(): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    const records = await this.rooms.node.getOutbox()
    for (const record of records) {
      if (record.state === 'acked') continue
      const target = record.frame.target_node_ids[0]
      if (!target) continue
      counts.set(target, (counts.get(target) ?? 0) + 1)
    }
    return counts
  }

  /** Aggregate queue state for Outbox operations, without frame contents or credentials. */
  async outboxSummary(): Promise<OutboxSummary> {
    this.assertActive()
    const dmCounts = new Map(this.store.dmOutboxCounts().map((entry) => [entry.nodeId, entry]))
    const roomCounts = await this.roomOutboxCounts()
    const relayCounts = this.relay.pendingCounts()
    const known = new Set<string>()
    const byPeer: OutboxSummaryPeer[] = this.store.peers().map((peer) => {
      const nodeId = peer.identity.node_id
      known.add(nodeId)
      const dm = dmCounts.get(nodeId)
      const roomPending = roomCounts.get(nodeId) ?? 0
      const relayQueued = relayCounts.get(nodeId) ?? 0
      return {
        nodeId,
        name: peer.displayName ?? peer.name,
        dmQueued: dm?.queued ?? 0,
        dmFailed: dm?.failed ?? 0,
        roomPending,
        relayQueued,
        ...(dm?.nextAttemptAt !== undefined
          ? { nextAttemptAt: new Date(dm.nextAttemptAt).toISOString() }
          : {}),
        ...(peer.lastError !== undefined ? { lastError: peer.lastError } : {}),
      }
    })
    // Include failed outbound rows retained after unbinding without purge so
    // `totals.dmFailed` matches what `outboxDropFailed()` clears.
    for (const [nodeId, dm] of dmCounts) {
      if (known.has(nodeId) || dm.queued + dm.failed === 0) continue
      byPeer.push({
        nodeId,
        dmQueued: dm.queued,
        dmFailed: dm.failed,
        roomPending: roomCounts.get(nodeId) ?? 0,
        relayQueued: relayCounts.get(nodeId) ?? 0,
        ...(dm.nextAttemptAt !== undefined
          ? { nextAttemptAt: new Date(dm.nextAttemptAt).toISOString() }
          : {}),
      })
    }
    const totals = byPeer.reduce(
      (sum, entry) => ({
        dmQueued: sum.dmQueued + entry.dmQueued,
        dmFailed: sum.dmFailed + entry.dmFailed,
        roomPending: sum.roomPending + entry.roomPending,
        relayQueued: sum.relayQueued + entry.relayQueued,
      }),
      { dmQueued: 0, dmFailed: 0, roomPending: 0, relayQueued: 0 },
    )
    return { totals, byPeer }
  }

  /** Make queued work due immediately; a second call while running is rejected. */
  async outboxFlush(peerNodeId?: string): Promise<{ triggered: true }> {
    this.assertActive()
    if (peerNodeId !== undefined && !this.store.peer(peerNodeId))
      throw new HumanImError('unknown_peer')
    if (this.outboxFlushRun) throw new HumanImError('operation_pending')
    const run = this.track(
      (async () => {
        const now = this.now()
        this.flushDueForPeerOrHop(now, peerNodeId)
        this.relay.flushDue(now, peerNodeId)
        this.retry()
        await this.rooms.flushPeerOutbox(peerNodeId)
        if (peerNodeId === undefined) await this.rooms.tick()
      })(),
    )
    this.outboxFlushRun = run
    try {
      await run
    } finally {
      this.outboxFlushRun = undefined
    }
    return { triggered: true }
  }

  private flushDueForPeerOrHop(now: number, peerNodeId?: string): string[] {
    if (peerNodeId === undefined) {
      this.store.flushDueDm(now)
      return []
    }
    const local = this.#identity.node_id
    const routedTargets = this.relay
      .routes()
      .filter((route) => route.originNodeId === local && route.nextHopNodeId === peerNodeId)
      .map((route) => route.targetNodeId)
    const targets = [...new Set([peerNodeId, ...routedTargets])]
    for (const target of targets) this.store.flushDueDm(now, target)
    return targets
  }

  /** Drop failed outbound direct messages; sent and received history is preserved. */
  async outboxDropFailed(peerNodeId?: string): Promise<{ removed: number }> {
    this.assertActive()
    if (peerNodeId !== undefined && !this.store.peer(peerNodeId))
      throw new HumanImError('unknown_peer')
    const removed = this.store.dropFailedDm(peerNodeId)
    const expired = await this.rooms.node.dropExpiredChat()
    return { removed: removed + expired }
  }

  hasPeerIdentity(nodeId: string, publicKey: string): boolean {
    this.assertActive()
    return this.store.peer(nodeId)?.identity.public_key === publicKey
  }

  private async localCard(options: { forceOutboundOnly?: boolean } = {}): Promise<A2aAgentCard> {
    const identity = publicImIdentity(this.#identity)
    identity.capabilities.relay = this.relay
      .routes()
      .some((route) => route.originNodeId !== identity.node_id)
    const outboundOnly =
      options.forceOutboundOnly === true || this.computeReachabilityScope() === 'outbound_only'
    const url = outboundOnly ? '' : (this.view?.endpoint ?? identity.endpoints?.[0] ?? '')
    identity.endpoints = url ? [url] : []
    if (outboundOnly) identity.reachability = 'outbound_only'
    else delete identity.reachability
    const card = await buildImA2aAgentCard({
      identity,
      name: this.name,
      url,
    })
    card.capabilities?.extensions?.push({ uri: IM_ROOM_DM_EXTENSION_URI, required: false })
    return card
  }

  private pairInviteStatus(
    invite: StoredPairInvite,
    pendingCount: number,
    nowMs: number,
  ): HumanPairInviteStatus {
    if (invite.revokedAt) return 'revoked'
    if (invite.usedCount >= invite.maxUses) return 'consumed'
    if (Date.parse(invite.expiresAt) <= nowMs) return 'expired'
    if (invite.usedCount + pendingCount >= invite.maxUses) return 'claimed'
    return 'active'
  }

  private pairInviteView(
    invite: StoredPairInvite,
    pendingCount: number,
    nowMs: number,
  ): HumanPairInvite {
    return {
      tokenId: invite.tokenId,
      ...(invite.label ? { label: invite.label } : {}),
      mode: invite.mode,
      maxUses: invite.maxUses,
      usedCount: invite.usedCount,
      pendingCount,
      status: this.pairInviteStatus(invite, pendingCount, nowMs),
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
      ...(invite.revokedAt ? { revokedAt: invite.revokedAt } : {}),
    }
  }

  private pairRequestView(req: StoredPairRequest, nowMs: number): HumanPairRequest {
    const expired = req.status === 'pending' && Date.parse(req.expiresAt) <= nowMs
    const existing = this.store.peer(req.requesterIdentity.node_id)
    return {
      requestId: req.requestId,
      tokenId: req.tokenId,
      ...(req.inviteLabel ? { inviteLabel: req.inviteLabel } : {}),
      requesterNodeId: req.requesterIdentity.node_id,
      requesterName: req.requesterName,
      requesterPublicKey: req.requesterIdentity.public_key,
      ...(req.requesterEndpoint ? { requesterEndpoint: req.requesterEndpoint } : {}),
      ...(req.requesterReachability ? { requesterReachability: req.requesterReachability } : {}),
      requesterActors: [...req.requesterActors],
      requesterCapabilities: { ...req.requesterIdentity.capabilities },
      ...(req.requesterRoomDm ? { requesterRoomDm: true } : {}),
      ...(req.note ? { note: req.note } : {}),
      ...(req.loopbackWarning ? { loopbackWarning: true } : {}),
      ...(existing?.enabled === false ? { existingDisabled: true } : {}),
      createdAt: req.createdAt,
      expiresAt: req.expiresAt,
      status: expired ? 'expired' : req.status,
    }
  }

  createPairInvite(input: HumanPairInviteInput = {}): Promise<HumanPairInviteCreated> {
    this.assertActive()
    return this.track(this.issuePairInvite(input))
  }

  private async issuePairInvite(input: HumanPairInviteInput): Promise<HumanPairInviteCreated> {
    const mode: HumanPairInviteMode = input.mode ?? 'confirm'
    if (mode !== 'confirm' && mode !== 'auto_accept') throw new HumanImError('invalid_request')
    const maxUses = input.maxUses ?? 1
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_PAIR_INVITE_USES)
      throw new HumanImError('invalid_request')
    const ttlMs = input.ttlMs ?? DEFAULT_PAIR_INVITE_TTL_MS
    if (!Number.isFinite(ttlMs) || ttlMs < MIN_PAIR_INVITE_TTL_MS || ttlMs > MAX_PAIR_INVITE_TTL_MS)
      throw new HumanImError('invalid_request')
    if (mode === 'auto_accept' && (maxUses !== 1 || ttlMs > MAX_AUTO_ACCEPT_TTL_MS))
      throw new HumanImError('invalid_request')
    const label = input.label?.trim()
    if (label !== undefined && label.length > MAX_PAIR_LABEL_LENGTH)
      throw new HumanImError('invalid_request')

    const nowMs = this.now()
    const createdAt = new Date(nowMs).toISOString()
    const expiresAt = new Date(nowMs + ttlMs).toISOString()
    const tokenId = createPairingTokenId()
    const tokenSecret = createPairingSecret()
    const [card, hopAuthKey, tokenVerifier] = await Promise.all([
      this.localCard(),
      derivePairingHopKey(tokenId, tokenSecret),
      hashPairingSecret(tokenId, tokenSecret),
    ])
    this.assertActive()
    const inviteCode = await encodePairingInvite({
      card,
      token_id: tokenId,
      token_secret: tokenSecret,
      expires_at: expiresAt,
    })
    const stored: StoredPairInvite = {
      tokenId,
      hopAuthKey,
      tokenVerifier,
      ...(label ? { label } : {}),
      mode,
      maxUses,
      usedCount: 0,
      createdAt,
      expiresAt,
    }
    if (!this.store.createPairInvite(stored, MAX_ACTIVE_PAIR_INVITES, nowMs)) {
      throw new HumanImError('invite_limit_reached')
    }
    return { invite: this.pairInviteView(stored, 0, nowMs), inviteCode }
  }

  listPairInvites(): HumanPairInvite[] {
    this.assertActive()
    const nowMs = this.now()
    const pendingByToken = new Map<string, number>()
    for (const req of this.store.pairRequests()) {
      if (req.status !== 'pending' || Date.parse(req.expiresAt) <= nowMs) continue
      pendingByToken.set(req.tokenId, (pendingByToken.get(req.tokenId) ?? 0) + 1)
    }
    return this.store
      .pairInvites()
      .map((inv) => this.pairInviteView(inv, pendingByToken.get(inv.tokenId) ?? 0, nowMs))
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
  }

  revokePairInvite(tokenId: string): boolean {
    this.assertActive()
    if (typeof tokenId !== 'string' || !validPairTokenId(tokenId)) return false
    return this.store.revokePairInvite(tokenId, new Date(this.now()).toISOString())
  }

  listPairRequests(): HumanPairRequest[] {
    this.assertActive()
    const nowMs = this.now()
    return this.store
      .pairRequests()
      .map((req) => this.pairRequestView(req, nowMs))
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
  }

  respondPairRequest(
    requestId: string,
    decision: 'accept' | 'decline',
    options: { reEnable?: boolean; keepLoopbackEndpoint?: boolean } = {},
  ): Promise<{ request: HumanPairRequest; peer?: HumanImPeer }> {
    this.assertActive()
    return this.track(this.handlePairRequestDecision(requestId, decision, options))
  }

  private async handlePairRequestDecision(
    requestId: string,
    decision: 'accept' | 'decline',
    options: { reEnable?: boolean; keepLoopbackEndpoint?: boolean },
  ): Promise<{ request: HumanPairRequest; peer?: HumanImPeer }> {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128)
      throw new HumanImError('pair_request_not_found')
    const nowMs = this.now()
    if (decision === 'decline') {
      const declined = this.store.declinePairRequest(requestId, new Date(nowMs).toISOString())
      if (!declined) throw new HumanImError('pair_request_not_found')
      return { request: this.pairRequestView(declined, nowMs) }
    }
    const approved = this.store.approvePairRequest(requestId, nowMs, options)
    if (!approved.ok) throw new HumanImError(approved.error)
    if (approved.shouldNotify && approved.peer.endpoint) {
      void this.track(
        this.pushPairAccepted(approved.peer, approved.request.requestId, approved.request.tokenId),
      ).catch(() => undefined)
    }
    const peerView = this.peerViews().find(
      (entry) => entry.nodeId === approved.peer.identity.node_id,
    )
    return {
      request: this.pairRequestView(approved.request, nowMs),
      ...(peerView ? { peer: peerView } : {}),
    }
  }

  private async pushPairAccepted(
    peer: StoredPeer,
    requestId: string,
    tokenId: string,
  ): Promise<void> {
    if (this.abort.signal.aborted || !peer.endpoint) return
    const now = this.now()
    const payload: PeerPairResultPayload = {
      request_id: requestId,
      token_id: tokenId,
      decision: 'accepted',
      responder_card: await this.localCard(),
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.#identity.node_id,
        timestamp: new Date(now).toISOString(),
        type: 'peer.pair.result',
        payload,
      },
      this.#identity,
    )
    const frame = await createPeerRelayFrame(envelope, [peer.identity], {
      target_node_ids: [peer.identity.node_id],
      priority: 'control',
      hop_limit: 0,
      created_at: now,
      expires_at: now + 30_000,
    })
    await this.transmit(
      peer.endpoint,
      peer.identity.node_id,
      Buffer.from(JSON.stringify(frame)),
      undefined,
      undefined,
    )
  }

  addPairing(
    code: string,
    expectedNodeId?: string,
    options: { note?: string } = {},
  ): Promise<HumanImPeer> {
    this.assertActive()
    return this.track(this.pair(code, expectedNodeId, options))
  }

  resendPairingRequest(nodeId: string): Promise<HumanImPeer> {
    this.assertActive()
    return this.track(this.retryOutboundPairing(nodeId))
  }

  private async retryOutboundPairing(nodeId: string): Promise<HumanImPeer> {
    if (typeof nodeId !== 'string' || !IM_NODE_ID_PATTERN.test(nodeId))
      throw new HumanImError('unknown_peer')
    const peer = this.store.peer(nodeId)
    if (!peer) throw new HumanImError('unknown_peer')
    if (peer.pairingState !== 'pending_outbound') {
      return { ...this.peerViews().find((entry) => entry.nodeId === nodeId)!, pairStatus: 'paired' }
    }
    const attempt = this.store.outboundPairAttempt(nodeId, this.now())
    if (!attempt) throw new HumanImError('invite_expired')
    return this.sendOutboundPairFrame(
      peer,
      false,
      attempt.tokenId,
      attempt.hopAuthKey,
      attempt.frame,
    )
  }

  private async pair(
    code: string,
    expectedNodeId?: string,
    options: { note?: string } = {},
  ): Promise<HumanImPeer> {
    if (typeof code === 'string' && code.trim().startsWith(IM_PAIRING_INVITE_PREFIX)) {
      return this.pairWithInvite(code, expectedNodeId, options.note)
    }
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
      if (
        expectedNodeId !== undefined &&
        (typeof expectedNodeId !== 'string' ||
          !IM_NODE_ID_PATTERN.test(expectedNodeId) ||
          peerExtension.node_id !== expectedNodeId)
      )
        throw new HumanImError('peer_mismatch')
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
      const pairedAt = new Date(this.now()).toISOString()
      peer = {
        identity: { ...peerExtension, actors, endpoints: [endpoint] },
        endpoint,
        actors,
        name: card.name.trim().slice(0, 160),
        pairedAt,
        updatedAt: pairedAt,
        ...(card.capabilities?.extensions?.some((entry) => entry.uri === IM_ROOM_DM_EXTENSION_URI)
          ? { roomDm: true }
          : {}),
      }
    } catch (error) {
      if (error instanceof HumanImError) throw error
      throw new HumanImError('invalid_pairing')
    }
    this.assertActive()
    if (this.store.savePeer(peer)) {
      void this.syncReverseStreams()
      return this.peerViews().find((entry) => entry.nodeId === peer.identity.node_id)!
    }
    throw new HumanImError('invalid_pairing')
  }

  private async pairWithInvite(
    code: string,
    expectedNodeId?: string,
    rawNote?: string,
  ): Promise<HumanImPeer> {
    if (rawNote !== undefined && typeof rawNote !== 'string') throw new HumanImError('invalid_note')
    const note = rawNote?.trim()
    if (note !== undefined && note.length > MAX_PAIRING_NOTE_LENGTH)
      throw new HumanImError('invalid_note')

    let decoded: Awaited<ReturnType<typeof decodePairingInvite>>
    let actors: string[]
    let endpoint: string
    try {
      if (code.length > MAX_PAIRING_BYTES || Buffer.byteLength(code) > MAX_PAIRING_BYTES) {
        throw new TypeError('invalid_pairing')
      }
      decoded = await decodePairingInvite(code)
      if (decoded.peerExtension.node_id === this.#identity.node_id)
        throw new TypeError('invalid_identity')
      if (
        expectedNodeId !== undefined &&
        (typeof expectedNodeId !== 'string' ||
          !IM_NODE_ID_PATTERN.test(expectedNodeId) ||
          decoded.peerExtension.node_id !== expectedNodeId)
      )
        throw new HumanImError('peer_mismatch')
      actors = [...new Set(decoded.peerExtension.actors ?? ['main'])]
      if (
        !actors.length ||
        actors.length > 128 ||
        actors.some(
          (actor) =>
            actor !== actor.trim() ||
            !isImAddress(`peer:${decoded.peerExtension.node_id}:${actor}`),
        )
      ) {
        throw new TypeError('invalid_actor')
      }
      const rawUrl = decoded.card.url || decoded.peerExtension.endpoints?.[0] || ''
      endpoint = rawUrl ? directEndpoint(rawUrl) : ''
    } catch (error) {
      if (error instanceof HumanImError) throw error
      throw new HumanImError('invalid_pairing')
    }
    const now = this.now()
    if (Date.parse(decoded.expires_at) <= now) throw new HumanImError('invite_expired')

    const nodeId = decoded.peerExtension.node_id
    const existedBefore = this.store.peer(nodeId)
    const nowIso = new Date(now).toISOString()
    const peer: StoredPeer = {
      identity: {
        ...decoded.peerExtension,
        actors,
        endpoints: endpoint ? [endpoint] : [],
      },
      endpoint,
      actors,
      name: decoded.card.name.trim().slice(0, 160),
      pairingState: 'pending_outbound',
      pendingTokenId: decoded.token_id,
      pendingExpiresAt: decoded.expires_at,
      pairedAt: nowIso,
      updatedAt: nowIso,
      ...(decoded.card.capabilities?.extensions?.some(
        (entry) => entry.uri === IM_ROOM_DM_EXTENSION_URI,
      )
        ? { roomDm: true }
        : {}),
    }
    if (!this.store.savePeer(peer)) throw new HumanImError('invalid_pairing')
    const saved = this.store.peer(nodeId)!

    const requestId = randomUUID()
    const useOutboundOnlyCard =
      this.computeReachabilityScope() === 'outbound_only' ||
      (!this.effectivePublicEndpoint() && Boolean(endpoint) && !isLoopbackDirectEndpoint(endpoint))
    const payload: PeerPairRequestPayload = {
      request_id: requestId,
      token_id: decoded.token_id,
      token_secret: decoded.token_secret,
      requester_card: await this.localCard({ forceOutboundOnly: useOutboundOnlyCard }),
      ...(note ? { note } : {}),
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: this.#identity.node_id,
        timestamp: nowIso,
        type: 'peer.pair.request',
        payload,
      },
      this.#identity,
    )
    const frame = await createPeerRelayFrame(envelope, [decoded.peerExtension], {
      target_node_ids: [nodeId],
      priority: 'control',
      hop_limit: 0,
      created_at: now,
      expires_at: Date.parse(decoded.expires_at),
    })
    const hopAuthKey = await derivePairingHopKey(decoded.token_id, decoded.token_secret)
    this.store.saveOutboundPairAttempt({
      peerNodeId: nodeId,
      tokenId: decoded.token_id,
      hopAuthKey,
      requestId,
      frame,
      expiresAt: decoded.expires_at,
    })
    return this.sendOutboundPairFrame(saved, !existedBefore, decoded.token_id, hopAuthKey, frame)
  }

  private async sendOutboundPairFrame(
    peer: StoredPeer,
    rollbackOnAuthFail: boolean,
    tokenId: string,
    hopAuthKey: string,
    frame: PeerRelayFrame,
  ): Promise<HumanImPeer> {
    const nodeId = peer.identity.node_id
    const body = Buffer.from(JSON.stringify(frame))
    let capturedError: PeerDeliveryErrorCode | undefined
    let receivedPairStatus: 'paired' | 'pending' | undefined
    const outcome = await this.transmit(
      peer.endpoint,
      nodeId,
      body,
      undefined,
      (code) => {
        capturedError = code
      },
      { tokenId, hopAuthKey },
      (pairStatus) => {
        receivedPairStatus = pairStatus
      },
    )
    this.assertActive()
    if (outcome === 'sent') {
      if (receivedPairStatus === 'paired') {
        this.store.markPeerPaired(nodeId, new Date(this.now()).toISOString())
        void this.syncReverseStreams()
        return {
          ...this.peerViews().find((entry) => entry.nodeId === nodeId)!,
          pairStatus: 'paired',
        }
      }
      const current = this.store.peer(nodeId)
      if (current && current.pairingState !== 'pending_outbound') {
        this.store.clearOutboundPairAttempt(nodeId)
        void this.syncReverseStreams()
        return {
          ...this.peerViews().find((entry) => entry.nodeId === nodeId)!,
          pairStatus: 'paired',
        }
      }
      void this.syncReverseStreams()
      return {
        ...this.peerViews().find((entry) => entry.nodeId === nodeId)!,
        pairStatus: 'pending',
      }
    }
    if (capturedError === 'unauthorized') {
      this.store.clearOutboundPairAttempt(nodeId)
      if (rollbackOnAuthFail) this.store.deletePeer(nodeId, { purgeDmHistory: false })
      void this.syncReverseStreams()
      throw new HumanImError('invite_rejected')
    }
    if (capturedError) this.markHealth(nodeId, capturedError)
    void this.syncReverseStreams()
    return {
      ...this.peerViews().find((entry) => entry.nodeId === nodeId)!,
      pairStatus: 'unreachable',
    }
  }

  /**
   * Send one transient, signed `peer.room.ping` probe without queueing or
   * persisting chat records, then update passive health from the outcome.
   */
  probePeer(nodeId: string): Promise<PeerProbeResult> {
    this.assertActive()
    if (typeof nodeId !== 'string' || !IM_NODE_ID_PATTERN.test(nodeId) || !this.store.peer(nodeId))
      throw new HumanImError('unknown_peer')
    const existing = this.probes.get(nodeId)
    if (existing) return existing
    const run = this.track(this.runProbe(nodeId))
    this.probes.set(nodeId, run)
    const release = () => {
      if (this.probes.get(nodeId) === run) this.probes.delete(nodeId)
    }
    void run.then(release, release)
    return run
  }

  private async runProbe(nodeId: string): Promise<PeerProbeResult> {
    const peer = this.store.peer(nodeId)
    if (!peer) throw new HumanImError('unknown_peer')
    const now = this.now()
    const checkedAt = new Date(now).toISOString()
    const local = this.#identity.node_id
    const nextHop = this.relay.nextHop(local, nodeId) ?? nodeId
    const viaHop = nextHop !== nodeId
    const route = viaHop
      ? { transportMode: 'multi_hop' as const, nextHopNodeId: nextHop, viaHop: true }
      : { transportMode: 'direct' as const }
    if (peer.enabled === false) {
      return { nodeId, ok: false, status: 'disabled', checkedAt, ...route }
    }
    const hopPeer = viaHop ? this.store.peer(nextHop) : peer
    if (!hopPeer || hopPeer.enabled === false) {
      return { nodeId, ok: false, status: 'degraded', error: 'unreachable', checkedAt, ...route }
    }
    const envelope = await signEnvelope(
      {
        protocol_version: 1,
        event_id: createPeerEventId(),
        from_node_id: local,
        timestamp: checkedAt,
        type: 'peer.room.ping',
        payload: {},
      },
      this.#identity,
    )
    const frame = await createPeerRelayFrame(envelope, [peer.identity], {
      target_node_ids: [nodeId],
      priority: 'control',
      hop_limit: HUMAN_MAX_HOPS,
      created_at: now,
      expires_at: now + 30_000,
    })
    this.assertActive()
    const body = Buffer.from(JSON.stringify(frame))
    let capturedError: PeerDeliveryErrorCode | undefined
    const outcome = await this.transmit(hopPeer.endpoint, nextHop, body, undefined, (code) => {
      capturedError = code
      this.markHealth(nextHop, code)
    })
    const current = this.store.peer(nodeId)
    if (!current) throw new HumanImError('unknown_peer')
    const doneAt = new Date(this.now()).toISOString()
    if (current.enabled === false) {
      return { nodeId, ok: false, status: 'disabled', checkedAt: doneAt, ...route }
    }
    if (outcome === 'sent') {
      this.markHealth(nextHop, undefined)
      return { nodeId, ok: true, status: 'online', checkedAt: doneAt, ...route }
    }
    const error = capturedError ?? (outcome === 'failed' ? 'rejected' : 'unreachable')
    if (!capturedError) this.markHealth(nextHop, error)
    return { nodeId, ok: false, status: 'degraded', error, checkedAt: doneAt, ...route }
  }

  /**
   * Change local metadata for one peer: a local display name, the enable switch,
   * or an explicit direct endpoint. Never touches the remote cryptographic identity.
   */
  async updatePeer(
    nodeId: string,
    patch: { displayName?: string | null; enabled?: boolean; endpoint?: string },
  ): Promise<HumanImPeer> {
    this.assertActive()
    const current = this.peerForUpdate(nodeId)
    const fields = Object.keys(patch)
    if (
      !fields.length ||
      fields.some((field) => !['displayName', 'enabled', 'endpoint'].includes(field)) ||
      (patch.enabled !== undefined && typeof patch.enabled !== 'boolean')
    )
      throw new HumanImError('invalid_request')
    const now = new Date(this.now()).toISOString()
    const reenabled = patch.enabled === true && current.enabled === false
    const updated = this.store.updatePeer(nodeId, (peer) => {
      const next: StoredPeer = { ...peer, updatedAt: now }
      if (patch.displayName !== undefined) {
        if (patch.displayName === null) delete next.displayName
        else {
          const displayName = patch.displayName.trim()
          if (displayName.length > MAX_DISPLAY_NAME) throw new HumanImError('invalid_display_name')
          if (displayName) next.displayName = displayName
          else delete next.displayName
        }
      }
      if (patch.enabled !== undefined) {
        if (patch.enabled) delete next.enabled
        else next.enabled = false
      }
      if (patch.endpoint !== undefined) {
        let endpoint: string
        try {
          endpoint = directEndpoint(patch.endpoint)
        } catch {
          throw new HumanImError('invalid_endpoint')
        }
        next.endpoint = endpoint
        next.identity = { ...next.identity, endpoints: [endpoint] }
        next.endpointOverride = true
      }
      return next
    })
    if (!updated) throw new HumanImError('unknown_peer')
    void this.syncReverseStreams()
    if (reenabled) {
      const now = this.now()
      const targets = this.flushDueForPeerOrHop(now, nodeId)
      this.relay.flushDue(now, nodeId)
      this.retry()
      for (const target of targets) {
        void this.track(this.rooms.flushPeerOutbox(target)).catch(() => undefined)
      }
    }
    return this.peerViews().find((entry) => entry.nodeId === nodeId)!
  }

  private peerForUpdate(nodeId: string): StoredPeer {
    const peer = typeof nodeId === 'string' ? this.store.peer(nodeId) : undefined
    if (!peer) throw new HumanImError('unknown_peer')
    return peer
  }

  /**
   * Unbind one peer and every local artefact that only made sense for it:
   * multi-hop routes, pending relay transit, and queued room frames. Room
   * relationships are settled first, while the trust channel still exists:
   * the peer leaves hosted rooms, rooms it owns on this node terminate, and
   * our views of its rooms are dropped. Room membership history and
   * room-scoped private chats follow room lifecycle.
   */
  removePeer(
    nodeId: string,
    options: { purgeDmHistory?: boolean } = {},
  ): Promise<{
    removed: true
    removedRoutes: number
    droppedRoomOutbox: number
    removedFromHostedRooms: number
    deletedHostedOwnerRooms: number
    leftRemoteRooms: number
  }> {
    this.assertActive()
    return this.track(this.unbindPeer(nodeId, options))
  }

  private async unbindPeer(
    nodeId: string,
    options: { purgeDmHistory?: boolean } = {},
  ): Promise<{
    removed: true
    removedRoutes: number
    droppedRoomOutbox: number
    removedFromHostedRooms: number
    deletedHostedOwnerRooms: number
    leftRemoteRooms: number
  }> {
    this.assertActive()
    if (typeof nodeId !== 'string' || !IM_NODE_ID_PATTERN.test(nodeId) || !this.store.peer(nodeId))
      throw new HumanImError('unknown_peer')
    const peer = this.store.peer(nodeId)
    // Room cleanup runs before `deletePeer`, so a still-enabled peer is told
    // (best effort, time-boxed) about the removals it caused on this node.
    const roomCleanup = await this.rooms.cleanupPeerBeforeUnbind(nodeId, {
      notifyPeer: peer?.enabled !== false,
      notifyTimeoutMs: 1500,
    })
    if (!this.store.deletePeer(nodeId, { purgeDmHistory: options.purgeDmHistory === true }))
      throw new HumanImError('unknown_peer')
    const removedRoutes = this.relay.removeRoutesForNode(nodeId)
    const droppedRoomOutbox = await this.rooms.dropPeerOutbox(nodeId)
    await this.refreshIdentity(this.view!.endpoint)
    await this.syncReverseStreams()
    return { removed: true, removedRoutes, droppedRoomOutbox, ...roomCleanup }
  }

  /**
   * Persist passive connectivity health. A state change is written immediately;
   * repeated successes are throttled so one chatty peer cannot rewrite SQLite.
   * The peer row is re-read first so a concurrent unbind is never resurrected.
   */
  private markHealth(nodeId: string, error: PeerDeliveryErrorCode | undefined): void {
    const peer = this.store.peer(nodeId)
    if (!peer) return
    const now = this.now()
    const timestamp = new Date(now).toISOString()
    try {
      if (error === undefined) {
        if (peer.pairingState === 'pending_outbound') {
          this.store.markPeerPaired(nodeId, timestamp)
          return
        }
        const lastVerified = peer.lastVerifiedAt ? Date.parse(peer.lastVerifiedAt) : 0
        if (peer.lastError === undefined && now - lastVerified < HEALTH_WRITE_INTERVAL) return
        this.store.updatePeer(nodeId, (current) => ({
          ...current,
          lastVerifiedAt: timestamp,
          lastError: undefined,
          lastErrorAt: undefined,
        }))
        return
      }
      if (peer.lastError === error) return
      this.store.updatePeer(nodeId, (current) => ({
        ...current,
        lastError: error,
        lastErrorAt: timestamp,
      }))
    } catch {
      // Health is best-effort: a busy or closing database must not fail a delivery.
    }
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

  deleteDm(peerNodeId: string, actorId: string): boolean {
    this.peerActor(peerNodeId, actorId)
    this.store.deleteDm(peerNodeId, actorId)
    return true
  }

  sendDm(
    peerNodeId: string,
    actorId: string,
    text: string,
    attachmentIds?: readonly string[],
  ): Promise<HumanImMessage> {
    const peer = this.peerActor(peerNodeId, actorId)
    if (peer.enabled === false) throw new HumanImError('peer_disabled')
    const ids = attachmentIds ?? []
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_DM_ATTACHMENTS ||
      ids.some((id) => typeof id !== 'string' || !id || id.length > 128)
    )
      throw new HumanImError('invalid_request')
    if (ids.length ? !validOptionalText(text) : !validText(text))
      throw new HumanImError('invalid_message')
    return this.track(this.send(peer, actorId, text, ids))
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

  deleteRoomDm(scope: RoomDmScope): boolean {
    this.assertActive()
    this.store.deleteRoomDm(scope)
    return true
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
    if (
      (scope.hostNodeId !== this.#identity.node_id &&
        this.store.peer(scope.hostNodeId)?.enabled === false) ||
      this.store.peer(scope.peerNodeId)?.enabled === false
    )
      throw new HumanImError('peer_disabled')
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

  private async send(
    peer: StoredPeer,
    actorId: string,
    text: string,
    attachmentIds: readonly string[] = [],
  ): Promise<HumanImMessage> {
    const peerNodeId = peer.identity.node_id
    return this.rooms.withDmAttachments(peerNodeId, attachmentIds, async (manifests) => {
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
        attachments: manifests,
        extra: { auto_generated: false },
      }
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
      const attachments = publicDmAttachments(manifests)
      const message: HumanImMessage = {
        id,
        peerNodeId,
        actorId,
        direction: 'outbound',
        text,
        timestamp,
        status: 'queued',
        ...(attachments ? { attachments } : {}),
      }
      const pending = this.store.enqueue(message, JSON.stringify(frame), now, expiresAt, manifests)
      if (!pending) throw new HumanImError('outbox_full')
      return { commit: true, value: { ...message, status: await this.deliver(pending) } }
    })
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (req.url !== '/a2a') return fail(404, res)
    if (req.method !== 'POST') return fail(405, res)
    if (!this.view || this.abort.signal.aborted || this.requests >= MAX_REQUESTS)
      return fail(503, res)
    const selfProbeNonce = req.headers['x-im-self-probe']
    if (typeof selfProbeNonce === 'string' && selfProbeNonce) {
      const pending = this.selfProbes.get(selfProbeNonce)
      if (pending && pending.expiresAt > this.now()) {
        pending.matched = true
        req.resume()
        res
          .writeHead(200, { 'content-type': 'application/json', connection: 'close' })
          .end(JSON.stringify({ ok: true, node_id: this.#identity.node_id, nonce: selfProbeNonce }))
        return
      }
    }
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

  private isPairRateLimited(now: number): boolean {
    const cutoff = now - PAIR_FAIL_WINDOW_MS
    while (this.pairFailAttempts.length > 0 && this.pairFailAttempts[0]! <= cutoff) {
      this.pairFailAttempts.shift()
    }
    return this.pairFailAttempts.length >= PAIR_FAIL_MAX
  }

  private recordPairFailure(now: number): void {
    const cutoff = now - PAIR_FAIL_WINDOW_MS
    while (this.pairFailAttempts.length > 0 && this.pairFailAttempts[0]! <= cutoff) {
      this.pairFailAttempts.shift()
    }
    this.pairFailAttempts.push(now)
  }

  private async receivePairingRequest(
    req: IncomingMessage,
    res: ServerResponse,
    nodeId: string,
    timestamp: string,
    signature: string,
    pairTokenId: string,
    pairProof: unknown,
  ): Promise<void> {
    const now = this.now()
    if (
      this.isPairRateLimited(now) ||
      typeof pairProof !== 'string' ||
      !validPairTokenId(pairTokenId) ||
      !IM_NODE_ID_PATTERN.test(nodeId) ||
      nodeId === this.#identity.node_id
    ) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    const invite = this.store.pairInvite(pairTokenId)
    if (!invite || !this.store.canAcceptPairInviteHeader(pairTokenId, nodeId, now)) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    const raw = await readBody(req, MAX_PAIRING_REQUEST_BYTES)
    if (!raw) return fail(413, res)
    if (
      !(await verifyPairingHopProof(
        raw,
        pairTokenId,
        nodeId,
        timestamp,
        pairProof,
        invite.hopAuthKey,
        { nowMs: now },
      ))
    ) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    let frame: PeerRelayFrame
    try {
      frame = parseFrame(raw)
    } catch {
      return fail(400, res)
    }
    const local = this.#identity.node_id
    if (
      frame.origin_node_id !== nodeId ||
      frame.hop_limit !== 0 ||
      frame.priority !== 'control' ||
      frame.room_id !== undefined ||
      frame.route_trace.length !== 1 ||
      frame.route_trace[0] !== nodeId ||
      frame.target_node_ids.length !== 1 ||
      frame.target_node_ids[0] !== local ||
      frame.encrypted.recipients.length !== 1 ||
      (frame.expires_at !== undefined && frame.expires_at <= now)
    ) {
      return fail(422, res)
    }
    let envelope: PeerEnvelope
    try {
      envelope = await decryptEnvelopeForRecipient(frame.encrypted, this.#identity, {
        event_id: frame.event_id,
        origin_node_id: frame.origin_node_id,
      })
    } catch {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    if (envelope.type !== 'peer.pair.request' || envelope.from_node_id !== nodeId) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    const payload = envelope.payload
    if (payload.token_id !== pairTokenId) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    const requesterIdentity = await extractImA2aPeerExtension(payload.requester_card)
    if (
      !requesterIdentity ||
      requesterIdentity.node_id !== nodeId ||
      requesterIdentity.node_id === local
    ) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    const [hopOk, envOk, secretOk] = await Promise.all([
      verifyHopRequestSignature(raw, nodeId, timestamp, signature, requesterIdentity, {
        nowMs: now,
      }),
      verifyEnvelope(envelope, requesterIdentity, { nowMs: now }),
      verifyPairingSecretHash(pairTokenId, payload.token_secret, invite.tokenVerifier),
    ])
    if (!hopOk || !envOk || !secretOk) {
      this.recordPairFailure(now)
      return fail(401, res)
    }
    const actors = [...new Set(requesterIdentity.actors ?? ['main'])]
    if (
      !actors.length ||
      actors.length > 128 ||
      actors.some((actor) => actor !== actor.trim() || !isImAddress(`peer:${nodeId}:${actor}`))
    ) {
      return fail(422, res)
    }
    const rawUrl = (payload.requester_card.url || requesterIdentity.endpoints?.[0] || '').trim()
    let validEndpoint = ''
    if (rawUrl) {
      try {
        validEndpoint = directEndpoint(rawUrl)
      } catch {
        validEndpoint = ''
      }
    }
    const requesterReachability = requesterIdentity.reachability
    const loopbackWarning =
      Boolean(validEndpoint) && isLoopbackDirectEndpoint(validEndpoint) && !isSocketLoopback(req)
    const nowIso = new Date(now).toISOString()
    const requesterName = payload.requester_card.name.trim().slice(0, 160) || nodeId
    const note = payload.note?.trim().slice(0, MAX_PAIRING_NOTE_LENGTH) || undefined
    const supportsRoomDm = Boolean(
      payload.requester_card.capabilities?.extensions?.some(
        (entry) => entry.uri === IM_ROOM_DM_EXTENSION_URI,
      ),
    )
    const peerEndpoint = loopbackWarning ? '' : validEndpoint
    const peerToSave: StoredPeer = {
      identity: {
        ...requesterIdentity,
        actors,
        endpoints: peerEndpoint ? [peerEndpoint] : [],
      },
      endpoint: peerEndpoint,
      actors,
      name: requesterName,
      pairedAt: nowIso,
      updatedAt: nowIso,
      ...(supportsRoomDm ? { roomDm: true } : {}),
    }
    if (this.abort.signal.aborted || res.destroyed) return
    const result = this.store.acceptInboundPairRequest({
      tokenId: pairTokenId,
      request: {
        requestId: payload.request_id || randomUUID(),
        tokenId: pairTokenId,
        requesterCard: payload.requester_card,
        requesterIdentity,
        requesterName,
        ...(validEndpoint ? { requesterEndpoint: validEndpoint } : {}),
        ...(requesterReachability ? { requesterReachability } : {}),
        requesterActors: actors,
        ...(supportsRoomDm ? { requesterRoomDm: true } : {}),
        ...(note ? { note } : {}),
        ...(loopbackWarning ? { loopbackWarning: true } : {}),
        createdAt: nowIso,
      },
      peerToSave,
      maxPending: MAX_PENDING_PAIR_REQUESTS,
      now: this.now(),
    })
    if (result.outcome === 'auth_failed') {
      this.recordPairFailure(this.now())
      return fail(401, res)
    }
    if (result.outcome === 'queue_full') return fail(429, res)
    if (result.outcome === 'paired') {
      this.accept(res, 'delivered', 'paired')
      return
    }
    this.accept(res, result.outcome === 'duplicate' ? 'duplicate' : 'delivered', 'pending')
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
    const pairTokenId = req.headers['x-im-pair-token-id']
    if (typeof pairTokenId === 'string') {
      return this.receivePairingRequest(
        req,
        res,
        nodeId,
        timestamp,
        signature,
        pairTokenId,
        req.headers['x-im-pair-proof'],
      )
    }
    // A disabled or unbound hop is indistinguishable from an unknown node.
    const peer = this.store.peer(nodeId)
    if (!peer || peer.enabled === false) return fail(401, res)
    const raw = await readBody(req, MAX_FRAME_BYTES)
    if (!raw) return fail(413, res)
    const now = this.now()
    if (
      !(await verifyHopRequestSignature(raw, nodeId, timestamp, signature, peer.identity, {
        nowMs: now,
      }))
    )
      return fail(401, res)
    let frame: PeerRelayFrame
    try {
      frame = parseFrame(raw)
    } catch {
      return fail(400, res)
    }
    const outcome = await this.ingestAuthenticatedFrame(frame, nodeId, peer, now, res)
    if (this.abort.signal.aborted || res.destroyed) return
    if (outcome.kind === 'forwarded') return
    if (outcome.kind === 'fail') return fail(outcome.status, res)
    this.accept(res, outcome.status)
  }

  private async handleReverseStreamFrame(
    peerNodeId: string,
    rawJson: string,
  ): Promise<string | null> {
    if (this.abort.signal.aborted) return null
    const peer = this.store.peer(peerNodeId)
    if (!peer || peer.enabled === false) return null
    let frame: PeerRelayFrame
    try {
      frame = validatePeerRelayFrame(JSON.parse(rawJson))
    } catch {
      return null
    }
    const outcome = await this.ingestAuthenticatedFrame(frame, peerNodeId, peer, this.now())
    if (outcome.kind === 'accept') return frame.event_id
    return null
  }

  private async ingestAuthenticatedFrame(
    frame: PeerRelayFrame,
    nodeId: string,
    peer: StoredPeer,
    now: number,
    res?: ServerResponse,
  ): Promise<
    | { kind: 'accept'; status: 'delivered' | 'duplicate' }
    | { kind: 'forwarded' }
    | { kind: 'fail'; status: number }
  > {
    let message: HumanImMessage
    let inboundManifests: ImAttachmentManifest[]
    let eventId: string
    try {
      if (frame.route_trace[0] !== frame.origin_node_id || frame.route_trace.at(-1) !== nodeId)
        return { kind: 'fail', status: 401 }
      const local = this.#identity.node_id
      if (
        frame.route_trace.includes(local) ||
        new Set(frame.route_trace).size !== frame.route_trace.length ||
        frame.route_trace.length + frame.hop_limit > HUMAN_MAX_HOPS + 1 ||
        (frame.expires_at !== undefined && frame.expires_at <= now)
      )
        return { kind: 'fail', status: 422 }
      const origin = frame.origin_node_id === nodeId ? peer : this.store.peer(frame.origin_node_id)
      const isEndpoint = frame.target_node_ids.includes(local)
      if (!origin || origin.enabled === false) return { kind: 'fail', status: 401 }
      if (!isEndpoint) {
        if (!res) return { kind: 'fail', status: 422 }
        this.forward(frame, nodeId, res, now)
        return { kind: 'forwarded' }
      }
      eventId = frame.event_id
      const envelope = await decryptEnvelopeForRecipient(frame.encrypted, this.#identity, {
        event_id: eventId,
        origin_node_id: frame.origin_node_id,
        ...(frame.room_id ? { room_id: frame.room_id } : {}),
      })
      if (
        envelope.from_node_id !== frame.origin_node_id ||
        !(await verifyEnvelope(envelope, origin.identity, { nowMs: now }))
      )
        return { kind: 'fail', status: 401 }
      if (envelope.type === 'peer.room.dm') {
        if (
          !peer.roomDm ||
          nodeId !== envelope.from_node_id ||
          frame.route_trace.length !== 1 ||
          frame.target_node_ids.length !== 1 ||
          frame.encrypted.recipients.length !== 1 ||
          frame.hop_limit !== 0 ||
          frame.priority !== 'chat' ||
          frame.expires_at === undefined
        )
          return { kind: 'fail', status: 422 }
        if (!this.peersStillEnabled(nodeId)) return { kind: 'fail', status: 401 }
        try {
          const inserted = await this.roomDm.receive(nodeId, envelope.payload)
          this.markHealth(nodeId, undefined)
          return { kind: 'accept', status: inserted ? 'delivered' : 'duplicate' }
        } catch (error) {
          if (error instanceof RoomError && error.code === 'upstream_unreachable')
            return { kind: 'fail', status: 503 }
          return { kind: 'fail', status: 422 }
        }
      }
      if (frame.route_trace.length > 1 && !this.rooms.acceptsRelay(envelope))
        return { kind: 'fail', status: 422 }
      if (envelope.type === 'peer.pair.request') return { kind: 'fail', status: 422 }
      if (envelope.type === 'peer.pair.result') {
        if (
          nodeId !== envelope.from_node_id ||
          frame.route_trace.length !== 1 ||
          frame.target_node_ids.length !== 1 ||
          frame.target_node_ids[0] !== local ||
          frame.hop_limit !== 0 ||
          frame.room_id
        )
          return { kind: 'fail', status: 422 }
        if (!this.peersStillEnabled(nodeId)) return { kind: 'fail', status: 401 }
        const responderIdentity = await extractImA2aPeerExtension(envelope.payload.responder_card)
        if (!responderIdentity || responderIdentity.node_id !== nodeId)
          return { kind: 'fail', status: 422 }
        this.store.markPeerPaired(nodeId, new Date(now).toISOString())
        return { kind: 'accept', status: 'delivered' }
      }
      if (envelope.type === 'peer.room.ping') {
        if (
          frame.target_node_ids.length !== 1 ||
          frame.target_node_ids[0] !== local ||
          frame.priority !== 'control' ||
          frame.room_id ||
          frame.encrypted.recipients.length !== 1 ||
          frame.expires_at === undefined
        )
          return { kind: 'fail', status: 422 }
        if (!this.peersStillEnabled(nodeId, frame.origin_node_id))
          return { kind: 'fail', status: 401 }
        this.markHealth(nodeId, undefined)
        if (frame.origin_node_id !== nodeId) this.markHealth(frame.origin_node_id, undefined)
        return { kind: 'accept', status: 'delivered' }
      }
      if (envelope.type !== 'peer.dm') {
        const recipient = frame.encrypted.recipients.find(
          (entry) => entry.node_id === this.#identity.node_id,
        )
        if (!recipient) return { kind: 'fail', status: 422 }
        // In-flight frames must not land after the sender was disabled or unbound.
        if (!this.peersStillEnabled(nodeId, frame.origin_node_id))
          return { kind: 'fail', status: 401 }
        this.authenticated.set(recipient, envelope)
        const result = await this.rooms.node.receiveFrame(frame)
        if (result.status !== 'delivered' && result.status !== 'duplicate')
          return { kind: 'fail', status: 422 }
        this.markHealth(nodeId, undefined)
        if (frame.origin_node_id !== nodeId) this.markHealth(frame.origin_node_id, undefined)
        return { kind: 'accept', status: result.status }
      }
      if (frame.target_node_ids.length !== 1 || frame.priority !== 'chat' || frame.room_id)
        return { kind: 'fail', status: 422 }
      const payload = envelope.payload as PeerDmPayload
      const rawAttachments = payload.attachments ?? []
      if (!Array.isArray(rawAttachments) || rawAttachments.length > MAX_DM_ATTACHMENTS)
        return { kind: 'fail', status: 422 }
      const dmManifests: ImAttachmentManifest[] = []
      for (const item of rawAttachments) {
        if (
          !isImAttachmentManifest(item, MAX_DM_FILE_BYTES) ||
          item.room_id !== undefined ||
          item.source_node_id !== frame.origin_node_id ||
          item.target_node_id !== local
        )
          return { kind: 'fail', status: 422 }
        dmManifests.push(item)
      }
      if (
        payload.room_id ||
        payload.dm_id.length > 128 ||
        payload.to_actor !== HUMAN_ACTOR ||
        !origin.actors.includes(payload.from_actor) ||
        (dmManifests.length ? !validOptionalText(payload.content) : !validText(payload.content))
      )
        return { kind: 'fail', status: 422 }
      const attachments = publicDmAttachments(dmManifests)
      message = {
        id: payload.dm_id,
        peerNodeId: frame.origin_node_id,
        actorId: payload.from_actor,
        direction: 'inbound',
        text: payload.content,
        timestamp: new Date(envelope.timestamp).toISOString(),
        status: 'received',
        ...(attachments ? { attachments } : {}),
      }
      inboundManifests = dmManifests
    } catch {
      return { kind: 'fail', status: 400 }
    }
    if (this.abort.signal.aborted || res?.destroyed) return { kind: 'fail', status: 503 }
    // A disable or unbind that raced the async read/verify/decrypt must win.
    if (!this.peersStillEnabled(nodeId, message.peerNodeId)) return { kind: 'fail', status: 401 }
    for (const manifest of inboundManifests) this.rooms.registerDmAttachment(manifest)
    const inserted = this.store.receive(message, eventId, inboundManifests)
    this.markHealth(nodeId, undefined)
    if (message.peerNodeId !== nodeId) this.markHealth(message.peerNodeId, undefined)
    return { kind: 'accept', status: inserted ? 'delivered' : 'duplicate' }
  }

  /** Re-read every node a frame depends on after async work, before it is persisted. */
  private peersStillEnabled(...nodeIds: readonly string[]): boolean {
    return nodeIds.every((nodeId) => {
      if (nodeId === this.#identity.node_id) return true
      const peer = this.store.peer(nodeId)
      return peer !== undefined && peer.enabled !== false
    })
  }

  private forward(
    frame: PeerRelayFrame,
    previousHop: string,
    res: ServerResponse,
    now: number,
  ): void {
    const target = frame.target_node_ids[0]
    if (
      !target ||
      frame.target_node_ids.length !== 1 ||
      frame.hop_limit < 1 ||
      target === frame.origin_node_id
    )
      return fail(422, res)
    const nextHop = this.relay.nextHop(frame.origin_node_id, target)
    const targetPeer = this.store.peer(target)
    const hopPeer = nextHop ? this.store.peer(nextHop) : undefined
    const originPeer = this.store.peer(frame.origin_node_id)
    if (!nextHop || !targetPeer || !hopPeer || !originPeer) return fail(403, res)
    if (targetPeer.enabled === false || hopPeer.enabled === false || originPeer.enabled === false)
      return fail(403, res)
    if (frame.route_trace.includes(nextHop) || frame.route_trace.includes(target))
      return fail(422, res)
    const forwarded: PeerRelayFrame = {
      ...frame,
      hop_limit: frame.hop_limit - 1,
      route_trace: [...frame.route_trace, this.#identity.node_id],
      expires_at: Math.min(frame.expires_at ?? now + OUTBOX_TTL, now + OUTBOX_TTL),
    }
    const body = Buffer.from(JSON.stringify(forwarded))
    if (body.length > MAX_FRAME_BYTES) return fail(413, res)
    // The immutable sealed payload shares a custody receipt.
    const digest = createHash('sha256')
      .update(canonicalJson([frame.room_id ?? null, frame.encrypted]))
      .digest('hex')
    const outcome = this.relay.enqueue(forwarded, previousHop, body, digest, now)
    if (outcome === 'full') return fail(429, res)
    if (outcome === 'conflict') return fail(409, res)
    this.markHealth(previousHop, undefined)
    this.accept(res, 'forwarded')
  }

  private accept(
    res: ServerResponse,
    status: 'delivered' | 'duplicate' | 'forwarded',
    pairStatus?: 'paired' | 'pending',
  ) {
    if (!res.destroyed)
      res.writeHead(202, { 'content-type': 'application/json', connection: 'close' }).end(
        JSON.stringify({
          accepted: true,
          status,
          ...(pairStatus ? { pair_status: pairStatus } : {}),
        }),
      )
  }

  private async receiveRoomFrame(frame: PeerRelayFrame) {
    // ImNode projects the authenticated frame to this recipient before dispatch.
    const recipient = frame.encrypted.recipients[0]
    const envelope = recipient && this.authenticated.get(recipient)
    if (!envelope || this.abort.signal.aborted) throw new RoomError('unauthenticated_event')
    await this.rooms.receive(envelope)
  }

  private async transmitRoomDm(nodeId: string, payload: PeerRoomDmPayload) {
    const peer = this.store.peer(nodeId)
    if (!peer?.roomDm) throw new RoomError('dm_not_allowed')
    if (peer.enabled === false) throw new RoomError('upstream_unreachable')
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
    const result = await this.transmit(
      peer.endpoint,
      nodeId,
      Buffer.from(JSON.stringify(frame)),
      undefined,
      (code) => this.markHealth(nodeId, code),
    )
    if (result !== 'sent')
      throw new RoomError(result === 'retry' ? 'upstream_unreachable' : 'dm_not_allowed')
    this.markHealth(nodeId, undefined)
  }

  private async transmitRoom(frame: PeerRelayFrame, multiHop: boolean): Promise<SendOutcome> {
    const target = frame.target_node_ids[0]!
    const body = Buffer.from(JSON.stringify(multiHop ? frame : { ...frame, hop_limit: 0 }))
    if (body.length > MAX_FRAME_BYTES) return 'failed'
    const peer = this.store.peer(target)
    if (!peer) return 'failed'
    if (peer.enabled === false) return 'retry'
    return this.transmitOrigin(target, body, multiHop)
  }

  private async transmit(
    endpoint: string,
    nodeId: string,
    body: Buffer,
    onUnavailable?: () => void,
    onError?: (code: PeerDeliveryErrorCode) => void,
    pairInvite?: { tokenId: string; hopAuthKey: string },
    onPairStatus?: (status: 'paired' | 'pending' | undefined) => void,
  ) {
    const timestamp = new Date(this.now()).toISOString()
    const headers: Record<string, string> = {
      'x-im-node-id': this.#identity.node_id,
      'x-im-timestamp': timestamp,
      'x-im-signature': await signHopRequest(body, this.#identity, timestamp),
    }
    if (pairInvite) {
      headers['x-im-pair-token-id'] = pairInvite.tokenId
      headers['x-im-pair-proof'] = await signPairingHopProof(
        body,
        pairInvite.tokenId,
        this.#identity.node_id,
        timestamp,
        pairInvite.hopAuthKey,
      )
    }
    const signal = this.abort.signal
    const fallback = () =>
      postFrame(endpoint, body, headers, signal, onUnavailable, onError, onPairStatus)
    return this.relayPost
      ? this.relayPost(nodeId, body, headers, signal, fallback, onError, onPairStatus)
      : fallback()
  }

  private async transmitOrigin(
    target: string,
    body: Buffer,
    multiHop = true,
  ): Promise<SendOutcome> {
    if (body.length > MAX_FRAME_BYTES) return 'failed'
    const targetPeer = this.store.peer(target)
    if (!targetPeer) return 'failed'
    const nextHop =
      (multiHop ? this.relay.nextHop(this.#identity.node_id, target) : undefined) ?? target
    const hopPeer = nextHop === target ? targetPeer : this.store.peer(nextHop)
    if (!hopPeer) return 'failed'
    // A disabled route endpoint is not a permanent failure: defer until it is
    // re-enabled or the queued frame expires, and never forward silently.
    if (targetPeer.enabled === false || hopPeer.enabled === false) return 'retry'
    // Attribute transport success/failure to the hop actually contacted: when
    // direct/relay, nextHop === target; when multi-hop, only nextHop was reached.
    const outcome = await this.transmit(hopPeer.endpoint, nextHop, body, undefined, (code) =>
      this.markHealth(nextHop, code),
    )
    if (outcome === 'sent') this.markHealth(nextHop, undefined)
    return outcome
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
        const frame = parseFrame(body)
        const nextHop = this.relay.nextHop(entry.originNodeId, entry.targetNodeId)
        const peer = nextHop ? this.store.peer(nextHop) : undefined
        const targetPeer = this.store.peer(entry.targetNodeId)
        const originPeer = this.store.peer(entry.originNodeId)
        if (!nextHop || !peer || nextHop === entry.previousHop || !targetPeer) {
          this.relay.finish(entry, false)
          return
        }
        if (
          peer.enabled === false ||
          targetPeer.enabled === false ||
          originPeer?.enabled === false
        ) {
          const delay = Math.min(60_000, 1000 * 2 ** Math.min(entry.attempts, 6))
          this.relay.defer(entry, Math.min(this.now() + delay, entry.expiresAt))
          return
        }
        if (frame.route_trace.includes(nextHop)) {
          this.relay.finish(entry, false)
          return
        }
        const outcome = await this.transmit(peer.endpoint, nextHop, body, undefined, (code) =>
          this.markHealth(nextHop, code),
        )
        if (outcome === 'sent') this.markHealth(nextHop, undefined)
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
      if (outcome === 'sent') {
        const manifests = this.store.dmManifestsForSequence(pending.sequence)
        if (manifests.length) this.rooms.uploadDmAttachments(manifests)
      }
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
    const closingStreams = this.reverseStreams.close()
    await Promise.all([closed, closingRooms, closingStreams, Promise.allSettled(this.operations)])
    await this.rooms.close()
    this.relay.close()
    this.store.close()
  }
}
