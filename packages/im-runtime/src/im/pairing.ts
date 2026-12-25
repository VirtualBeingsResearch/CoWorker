import { randomUUID } from 'node:crypto'
import type { JsonKeyValueStore } from '@virtualbeings/im-proto/storage'
import {
  IM_NODE_ID_PATTERN,
  MAX_PAIRING_NOTE_LENGTH,
  MAX_PAIRING_REQUEST_BYTES,
  createPairingSecret,
  createPairingTokenId,
  decryptEnvelopeForRecipient,
  derivePairingHopKey,
  encodePairingInvite,
  extractImA2aPeerExtension,
  hashPairingSecret,
  signPairingHopProof,
  validPairTokenId,
  validatePeerRelayFrame,
  verifyEnvelope,
  verifyHopRequestSignature,
  verifyPairingHopProof,
  verifyPairingSecretHash,
  type A2aAgentCard,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type ImNodeReachability,
  type NodeCapabilities,
  type PeerEnvelope,
  type PeerPairRequestPayload,
  type PeerRelayFrame,
} from '@virtualbeings/im-proto/wire'
import type { ImPeer, PeerRegistry } from './peers.js'

export const DEFAULT_PAIR_INVITE_TTL_MS = 15 * 60 * 1000
export const MAX_PAIR_INVITE_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_AUTO_ACCEPT_TTL_MS = 15 * 60 * 1000
export const MIN_PAIR_INVITE_TTL_MS = 1000
export const MAX_ACTIVE_PAIR_INVITES = 32
export const MAX_PENDING_PAIR_REQUESTS = 32
export const MAX_PAIR_INVITE_USES = 10
export const MAX_PAIR_LABEL_LENGTH = 80

const INVITE_PREFIX = 'im:pair:invite:'
const REQUEST_PREFIX = 'im:pair:request:'
const OUTBOUND_PREFIX = 'im:pair:outbound:'
const FAIL_WINDOW_MS = 60_000
const FAIL_MAX_PER_WINDOW = 30

export type PairInviteMode = 'confirm' | 'auto_accept'
export type PairInviteStatus = 'active' | 'claimed' | 'consumed' | 'revoked' | 'expired'
export type PairRequestStatus = 'pending' | 'accepted' | 'declined' | 'expired'

export interface CreatePairInviteInput {
  label?: string
  ttl_ms?: number
  max_uses?: number
  mode?: PairInviteMode
}

export interface ImPairInviteView {
  token_id: string
  label?: string
  mode: PairInviteMode
  max_uses: number
  used_count: number
  pending_count: number
  status: PairInviteStatus
  created_at: string
  expires_at: string
  revoked_at?: string
}

export interface ImPairInviteCreated {
  invite: ImPairInviteView
  invite_code: string
}

export interface ImPairRequestView {
  request_id: string
  token_id: string
  invite_label?: string
  requester_node_id: string
  requester_name: string
  requester_public_key: string
  requester_endpoint?: string
  requester_reachability?: ImNodeReachability
  requester_actors: string[]
  requester_capabilities: NodeCapabilities
  requester_room_dm?: boolean
  note?: string
  loopback_warning?: boolean
  existing_disabled?: boolean
  created_at: string
  expires_at: string
  status: PairRequestStatus
}

export interface ReceivePairSourceMeta {
  fromLoopback?: boolean
}

export interface PairRequestReceiveResult {
  status: 'delivered' | 'duplicate'
  pair_status: 'paired' | 'pending'
  event_id: string
  request_id?: string
}

export interface ApprovePairRequestOptions {
  reEnable?: boolean
  keepLoopbackEndpoint?: boolean
}

export interface StoredOutboundPairAttempt {
  peer_node_id: string
  token_id: string
  hop_auth_key: string
  request_id: string
  frame: PeerRelayFrame
  expires_at: string
}

interface StoredPairInvite {
  token_id: string
  hop_auth_key: string
  token_verifier: string
  label?: string
  mode: PairInviteMode
  max_uses: number
  used_count: number
  created_at: string
  expires_at: string
  revoked_at?: string
}

interface StoredPairRequest {
  request_id: string
  token_id: string
  invite_label?: string
  requester_card: A2aAgentCard
  requester_identity: ImNodeIdentityPublic
  requester_name: string
  requester_endpoint?: string
  requester_reachability?: ImNodeReachability
  requester_actors: string[]
  requester_room_dm?: true
  note?: string
  loopback_warning?: true
  created_at: string
  expires_at: string
  status: PairRequestStatus
}

export class PairError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
    this.name = 'PairError'
  }
}

export function isLoopbackUrl(value: string | undefined): boolean {
  if (!value) return false
  try {
    const url = new URL(value)
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

export function isSafeDirectUrl(value: string | undefined): boolean {
  if (!value) return false
  try {
    const url = new URL(value)
    if (url.username || url.password || url.search || url.hash) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && isLoopbackUrl(value)
  } catch {
    return false
  }
}

function authRejected(): PairError {
  return new PairError('IM_AUTH_FAILED', 401, 'IM_AUTH_FAILED')
}

export class PairInviteManager {
  private pending = Promise.resolve()
  private readonly failedAttempts: number[] = []

  constructor(
    private readonly storage: JsonKeyValueStore,
    private readonly identity: ImNodeIdentity,
    private readonly peers: PeerRegistry,
    private readonly buildLocalCard: () => Promise<A2aAgentCard>,
    private readonly now: () => number,
    private readonly notifyAccepted?: (
      peer: ImPeer,
      requestId: string,
      tokenId: string,
    ) => Promise<void>,
  ) {}

  private withStore<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation)
    this.pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private isRateLimited(nowMs: number): boolean {
    const cutoff = nowMs - FAIL_WINDOW_MS
    while (this.failedAttempts.length > 0 && this.failedAttempts[0]! <= cutoff) {
      this.failedAttempts.shift()
    }
    return this.failedAttempts.length >= FAIL_MAX_PER_WINDOW
  }

  private recordFailure(nowMs: number): void {
    const cutoff = nowMs - FAIL_WINDOW_MS
    while (this.failedAttempts.length > 0 && this.failedAttempts[0]! <= cutoff) {
      this.failedAttempts.shift()
    }
    this.failedAttempts.push(nowMs)
  }

  private async storedInvites(): Promise<StoredPairInvite[]> {
    return (await this.storage.entries<StoredPairInvite>(INVITE_PREFIX)).map((entry) => entry.value)
  }

  private async storedRequests(): Promise<StoredPairRequest[]> {
    return (await this.storage.entries<StoredPairRequest>(REQUEST_PREFIX)).map(
      (entry) => entry.value,
    )
  }

  private inviteStatus(
    invite: StoredPairInvite,
    pendingCount: number,
    nowMs: number,
  ): PairInviteStatus {
    if (invite.revoked_at) return 'revoked'
    if (invite.used_count >= invite.max_uses) return 'consumed'
    if (Date.parse(invite.expires_at) <= nowMs) return 'expired'
    if (invite.used_count + pendingCount >= invite.max_uses) return 'claimed'
    return 'active'
  }

  private inviteView(
    invite: StoredPairInvite,
    pendingCount: number,
    nowMs: number,
  ): ImPairInviteView {
    return {
      token_id: invite.token_id,
      ...(invite.label ? { label: invite.label } : {}),
      mode: invite.mode,
      max_uses: invite.max_uses,
      used_count: invite.used_count,
      pending_count: pendingCount,
      status: this.inviteStatus(invite, pendingCount, nowMs),
      created_at: invite.created_at,
      expires_at: invite.expires_at,
      ...(invite.revoked_at ? { revoked_at: invite.revoked_at } : {}),
    }
  }

  private async requestView(req: StoredPairRequest, nowMs: number): Promise<ImPairRequestView> {
    const expired = req.status === 'pending' && Date.parse(req.expires_at) <= nowMs
    const existing = await this.peers.get(req.requester_identity.node_id)
    return {
      request_id: req.request_id,
      token_id: req.token_id,
      ...(req.invite_label ? { invite_label: req.invite_label } : {}),
      requester_node_id: req.requester_identity.node_id,
      requester_name: req.requester_name,
      requester_public_key: req.requester_identity.public_key,
      ...(req.requester_endpoint ? { requester_endpoint: req.requester_endpoint } : {}),
      ...(req.requester_reachability ? { requester_reachability: req.requester_reachability } : {}),
      requester_actors: [...req.requester_actors],
      requester_capabilities: { ...req.requester_identity.capabilities },
      ...(req.requester_room_dm ? { requester_room_dm: true } : {}),
      ...(req.note ? { note: req.note } : {}),
      ...(req.loopback_warning ? { loopback_warning: true } : {}),
      ...(existing?.enabled === false ? { existing_disabled: true } : {}),
      created_at: req.created_at,
      expires_at: req.expires_at,
      status: expired ? 'expired' : req.status,
    }
  }

  private pendingCountByToken(requests: readonly StoredPairRequest[], nowMs: number) {
    const counts = new Map<string, number>()
    for (const req of requests) {
      if (req.status !== 'pending' || Date.parse(req.expires_at) <= nowMs) continue
      counts.set(req.token_id, (counts.get(req.token_id) ?? 0) + 1)
    }
    return counts
  }

  async createInvite(input: CreatePairInviteInput = {}): Promise<ImPairInviteCreated> {
    const mode: PairInviteMode = input.mode ?? 'confirm'
    if (mode !== 'confirm' && mode !== 'auto_accept') {
      throw new PairError('invalid pairing invite mode', 400, 'IM_PAIR_INVITE_INVALID')
    }
    const maxUses = input.max_uses ?? 1
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_PAIR_INVITE_USES) {
      throw new PairError('invalid pairing invite max_uses', 400, 'IM_PAIR_INVITE_INVALID')
    }
    const ttlMs = input.ttl_ms ?? DEFAULT_PAIR_INVITE_TTL_MS
    if (
      !Number.isFinite(ttlMs) ||
      ttlMs < MIN_PAIR_INVITE_TTL_MS ||
      ttlMs > MAX_PAIR_INVITE_TTL_MS
    ) {
      throw new PairError('invalid pairing invite ttl_ms', 400, 'IM_PAIR_INVITE_INVALID')
    }
    if (mode === 'auto_accept' && (maxUses !== 1 || ttlMs > MAX_AUTO_ACCEPT_TTL_MS)) {
      throw new PairError(
        'auto_accept invite must be single-use and <= 15 minutes',
        400,
        'IM_PAIR_INVITE_INVALID',
      )
    }
    const label = input.label?.trim()
    if (label !== undefined && label.length > MAX_PAIR_LABEL_LENGTH) {
      throw new PairError('pairing invite label too long', 400, 'IM_PAIR_INVITE_INVALID')
    }
    const card = await this.buildLocalCard()
    return this.withStore(async () => {
      const nowMs = this.now()
      const existing = await this.storedInvites()
      const requests = await this.storedRequests()
      const pendingCounts = this.pendingCountByToken(requests, nowMs)
      const activeCount = existing.filter((inv) => {
        const status = this.inviteStatus(inv, pendingCounts.get(inv.token_id) ?? 0, nowMs)
        return status === 'active' || status === 'claimed'
      }).length
      if (activeCount >= MAX_ACTIVE_PAIR_INVITES) {
        throw new PairError('active pairing invite limit reached', 429, 'IM_PAIR_INVITE_LIMIT')
      }
      const tokenId = createPairingTokenId()
      const tokenSecret = createPairingSecret()
      const hopAuthKey = await derivePairingHopKey(tokenId, tokenSecret)
      const tokenVerifier = await hashPairingSecret(tokenId, tokenSecret)
      const createdAt = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + ttlMs).toISOString()
      const stored: StoredPairInvite = {
        token_id: tokenId,
        hop_auth_key: hopAuthKey,
        token_verifier: tokenVerifier,
        ...(label ? { label } : {}),
        mode,
        max_uses: maxUses,
        used_count: 0,
        created_at: createdAt,
        expires_at: expiresAt,
      }
      const inviteCode = await encodePairingInvite({
        card,
        token_id: tokenId,
        token_secret: tokenSecret,
        expires_at: expiresAt,
      })
      await this.storage.set(INVITE_PREFIX + tokenId, stored)
      return {
        invite: this.inviteView(stored, 0, nowMs),
        invite_code: inviteCode,
      }
    })
  }

  async listInvites(): Promise<ImPairInviteView[]> {
    return this.withStore(async () => {
      const nowMs = this.now()
      const [invites, requests] = await Promise.all([this.storedInvites(), this.storedRequests()])
      const pendingCounts = this.pendingCountByToken(requests, nowMs)
      return invites
        .map((inv) => this.inviteView(inv, pendingCounts.get(inv.token_id) ?? 0, nowMs))
        .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
    })
  }

  async revokeInvite(tokenId: string): Promise<boolean> {
    if (!validPairTokenId(tokenId)) return false
    return this.withStore(async () => {
      const invite = await this.storage.get<StoredPairInvite>(INVITE_PREFIX + tokenId)
      if (!invite) return false
      if (!invite.revoked_at) {
        await this.storage.set(INVITE_PREFIX + tokenId, {
          ...invite,
          revoked_at: new Date(this.now()).toISOString(),
        })
      }
      return true
    })
  }

  async listRequests(): Promise<ImPairRequestView[]> {
    return this.withStore(async () => {
      const nowMs = this.now()
      const requests = await this.storedRequests()
      const views = await Promise.all(requests.map((req) => this.requestView(req, nowMs)))
      return views.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
    })
  }

  /** Fast O(1) header pre-check before reading body bytes. */
  async canAcceptInviteHeader(
    tokenId: string,
    requesterNodeId: string,
    nowMs = this.now(),
  ): Promise<boolean> {
    if (this.isRateLimited(nowMs)) return false
    if (!validPairTokenId(tokenId) || !IM_NODE_ID_PATTERN.test(requesterNodeId)) {
      this.recordFailure(nowMs)
      return false
    }
    const invite = await this.storage.get<StoredPairInvite>(INVITE_PREFIX + tokenId)
    if (
      !invite ||
      invite.revoked_at ||
      invite.used_count >= invite.max_uses ||
      Date.parse(invite.expires_at) <= nowMs
    ) {
      this.recordFailure(nowMs)
      return false
    }
    const requests = await this.storedRequests()
    let pendingForToken = 0
    let duplicatePending = false
    for (const req of requests) {
      if (
        req.token_id !== tokenId ||
        req.status !== 'pending' ||
        Date.parse(req.expires_at) <= nowMs
      )
        continue
      pendingForToken += 1
      if (req.requester_identity.node_id === requesterNodeId) duplicatePending = true
    }
    if (!duplicatePending && invite.used_count + pendingForToken >= invite.max_uses) {
      this.recordFailure(nowMs)
      return false
    }
    return true
  }

  async receivePairingFrame(
    rawBody: Uint8Array,
    headers: Headers,
    sourceMeta: ReceivePairSourceMeta = {},
    nowMs = this.now(),
  ): Promise<PairRequestReceiveResult> {
    if (rawBody.byteLength > MAX_PAIRING_REQUEST_BYTES) {
      throw new PairError('IM_PAIR_PAYLOAD_TOO_LARGE', 413, 'IM_PAIR_PAYLOAD_TOO_LARGE')
    }
    if (this.isRateLimited(nowMs)) throw authRejected()

    const nodeId = headers.get('x-im-node-id') ?? ''
    const timestamp = headers.get('x-im-timestamp') ?? ''
    const signature = headers.get('x-im-signature') ?? ''
    const tokenId = headers.get('x-im-pair-token-id') ?? ''
    const proof = headers.get('x-im-pair-proof') ?? ''

    if (
      !validPairTokenId(tokenId) ||
      !IM_NODE_ID_PATTERN.test(nodeId) ||
      nodeId === this.identity.node_id
    ) {
      this.recordFailure(nowMs)
      throw authRejected()
    }
    const inviteSnapshot = await this.storage.get<StoredPairInvite>(INVITE_PREFIX + tokenId)
    if (
      !inviteSnapshot ||
      inviteSnapshot.revoked_at ||
      inviteSnapshot.used_count >= inviteSnapshot.max_uses ||
      Date.parse(inviteSnapshot.expires_at) <= nowMs
    ) {
      this.recordFailure(nowMs)
      throw authRejected()
    }
    const proofValid = await verifyPairingHopProof(
      rawBody,
      tokenId,
      nodeId,
      timestamp,
      proof,
      inviteSnapshot.hop_auth_key,
      { nowMs },
    )
    if (!proofValid) {
      this.recordFailure(nowMs)
      throw authRejected()
    }

    let frame: PeerRelayFrame
    try {
      frame = validatePeerRelayFrame(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)),
      )
    } catch {
      throw new PairError('IM_FRAME_INVALID', 400, 'IM_FRAME_INVALID')
    }
    if (
      frame.origin_node_id !== nodeId ||
      frame.hop_limit !== 0 ||
      frame.priority !== 'control' ||
      frame.room_id !== undefined ||
      frame.route_trace.length !== 1 ||
      frame.route_trace[0] !== nodeId ||
      frame.target_node_ids.length !== 1 ||
      frame.target_node_ids[0] !== this.identity.node_id ||
      frame.encrypted.recipients.length !== 1 ||
      (frame.expires_at !== undefined && frame.expires_at <= nowMs)
    ) {
      throw new PairError('IM_FRAME_INVALID', 400, 'IM_FRAME_INVALID')
    }

    let envelope: PeerEnvelope
    try {
      envelope = await decryptEnvelopeForRecipient(frame.encrypted, this.identity, {
        event_id: frame.event_id,
        origin_node_id: frame.origin_node_id,
      })
    } catch {
      this.recordFailure(nowMs)
      throw authRejected()
    }
    if (envelope.type !== 'peer.pair.request' || envelope.from_node_id !== nodeId) {
      this.recordFailure(nowMs)
      throw authRejected()
    }
    const payload: PeerPairRequestPayload = envelope.payload
    if (payload.token_id !== tokenId) {
      this.recordFailure(nowMs)
      throw authRejected()
    }
    const requesterIdentity = await extractImA2aPeerExtension(payload.requester_card)
    if (
      !requesterIdentity ||
      requesterIdentity.node_id !== nodeId ||
      requesterIdentity.node_id === this.identity.node_id
    ) {
      this.recordFailure(nowMs)
      throw authRejected()
    }
    const [hopOk, envOk, secretOk] = await Promise.all([
      verifyHopRequestSignature(rawBody, nodeId, timestamp, signature, requesterIdentity, {
        nowMs,
      }),
      verifyEnvelope(envelope, requesterIdentity, { nowMs }),
      verifyPairingSecretHash(tokenId, payload.token_secret, inviteSnapshot.token_verifier),
    ])
    if (!hopOk || !envOk || !secretOk) {
      this.recordFailure(nowMs)
      throw authRejected()
    }

    const rawEndpoint = (
      (typeof payload.requester_card.url === 'string' ? payload.requester_card.url : '') ||
      requesterIdentity.endpoints?.[0] ||
      ''
    ).trim()
    const validEndpoint = isSafeDirectUrl(rawEndpoint) ? rawEndpoint : undefined
    const requesterReachability = requesterIdentity.reachability
    const loopbackWarning =
      validEndpoint !== undefined &&
      isLoopbackUrl(validEndpoint) &&
      sourceMeta.fromLoopback !== true
    const requesterName = payload.requester_card.name.trim().slice(0, 160) || nodeId
    const requesterActors = [...new Set(requesterIdentity.actors ?? ['main'])].filter(Boolean)
    const note = payload.note?.trim().slice(0, MAX_PAIRING_NOTE_LENGTH) || undefined
    const supportsRoomDm =
      Array.isArray(payload.requester_card.capabilities?.extensions) &&
      payload.requester_card.capabilities.extensions.some(
        (ext) => ext?.uri === 'urn:virtualbeings:im:room-dm:1',
      )

    return this.withStore(async () => {
      const currentNow = this.now()
      const invite = await this.storage.get<StoredPairInvite>(INVITE_PREFIX + tokenId)
      if (
        !invite ||
        invite.revoked_at ||
        invite.used_count >= invite.max_uses ||
        Date.parse(invite.expires_at) <= currentNow
      ) {
        this.recordFailure(currentNow)
        throw authRejected()
      }

      const existingPeer = await this.peers.get(nodeId)
      if (
        existingPeer &&
        (existingPeer.public_key !== requesterIdentity.public_key ||
          existingPeer.enc_key_epoch > requesterIdentity.enc_key_epoch ||
          (existingPeer.enc_key_epoch === requesterIdentity.enc_key_epoch &&
            existingPeer.enc_public_key !== requesterIdentity.enc_public_key))
      ) {
        this.recordFailure(currentNow)
        throw authRejected()
      }
      if (existingPeer?.enabled === false && invite.mode === 'auto_accept') {
        this.recordFailure(currentNow)
        throw authRejected()
      }

      // If already an enabled paired peer (not pending_outbound), safely refresh without consuming pending cap.
      if (
        existingPeer &&
        existingPeer.enabled &&
        existingPeer.pairing_state !== 'pending_outbound'
      ) {
        await this.peers.addFromCard(payload.requester_card, {
          pairing_state: 'paired',
          ...(loopbackWarning ? { overrideEndpoint: null } : {}),
        })
        return {
          status: 'delivered',
          pair_status: 'paired',
          event_id: frame.event_id,
        }
      }

      const allRequests = await this.storedRequests()
      const activePending = allRequests.filter(
        (req) => req.status === 'pending' && Date.parse(req.expires_at) > currentNow,
      )
      const duplicate = activePending.find(
        (req) => req.token_id === tokenId && req.requester_identity.node_id === nodeId,
      )
      if (duplicate) {
        return {
          status: 'duplicate',
          pair_status: 'pending',
          event_id: frame.event_id,
          request_id: duplicate.request_id,
        }
      }

      const pendingForToken = activePending.filter((req) => req.token_id === tokenId).length
      if (invite.used_count + pendingForToken >= invite.max_uses) {
        this.recordFailure(currentNow)
        throw authRejected()
      }

      if (invite.mode === 'auto_accept') {
        await this.storage.set(INVITE_PREFIX + tokenId, {
          ...invite,
          used_count: invite.used_count + 1,
        })
        await this.peers.addFromCard(payload.requester_card, {
          pairing_state: 'paired',
          ...(loopbackWarning ? { overrideEndpoint: null } : {}),
        })
        return {
          status: 'delivered',
          pair_status: 'paired',
          event_id: frame.event_id,
        }
      }

      if (activePending.length >= MAX_PENDING_PAIR_REQUESTS) {
        throw new PairError('IM_PAIR_QUEUE_FULL', 429, 'IM_PAIR_QUEUE_FULL')
      }

      const requestId = payload.request_id || randomUUID()
      const storedReq: StoredPairRequest = {
        request_id: requestId,
        token_id: tokenId,
        ...(invite.label ? { invite_label: invite.label } : {}),
        requester_card: payload.requester_card,
        requester_identity: requesterIdentity,
        requester_name: requesterName,
        ...(validEndpoint ? { requester_endpoint: validEndpoint } : {}),
        ...(requesterReachability ? { requester_reachability: requesterReachability } : {}),
        requester_actors: requesterActors,
        ...(supportsRoomDm ? { requester_room_dm: true } : {}),
        ...(note ? { note } : {}),
        ...(loopbackWarning ? { loopback_warning: true } : {}),
        created_at: new Date(currentNow).toISOString(),
        expires_at: invite.expires_at,
        status: 'pending',
      }
      await this.storage.set(REQUEST_PREFIX + requestId, storedReq)
      return {
        status: 'delivered',
        pair_status: 'pending',
        event_id: frame.event_id,
        request_id: requestId,
      }
    })
  }

  async approveRequest(
    requestId: string,
    options: ApprovePairRequestOptions = {},
  ): Promise<{ peer: ImPeer; request: ImPairRequestView }> {
    const outcome = await this.withStore(async () => {
      const nowMs = this.now()
      const req = await this.storage.get<StoredPairRequest>(REQUEST_PREFIX + requestId)
      if (!req || req.status !== 'pending') {
        throw new PairError('pair request not found', 404, 'IM_PAIR_REQUEST_NOT_FOUND')
      }
      if (Date.parse(req.expires_at) <= nowMs) {
        await this.storage.set(REQUEST_PREFIX + requestId, { ...req, status: 'expired' })
        throw new PairError('pair request expired', 410, 'IM_PAIR_REQUEST_EXPIRED')
      }
      const existing = await this.peers.get(req.requester_identity.node_id)
      if (existing?.enabled === false && options.reEnable !== true) {
        throw new PairError(
          'peer is disabled and requires explicit re-enable',
          409,
          'IM_PEER_DISABLED',
        )
      }
      const keepEndpoint = !req.loopback_warning || options.keepLoopbackEndpoint === true
      let peer = await this.peers.addFromCard(req.requester_card, {
        pairing_state: 'paired',
        ...(keepEndpoint ? {} : { overrideEndpoint: null }),
      })
      if (existing?.enabled === false && options.reEnable === true) {
        peer = await this.peers.update(peer.node_id, { enabled: true })
      }
      const updatedReq: StoredPairRequest = { ...req, status: 'accepted' }
      await this.storage.set(REQUEST_PREFIX + requestId, updatedReq)
      const invite = await this.storage.get<StoredPairInvite>(INVITE_PREFIX + req.token_id)
      if (invite) {
        await this.storage.set(INVITE_PREFIX + req.token_id, {
          ...invite,
          used_count: invite.used_count + 1,
        })
      }
      return {
        peer,
        req: updatedReq,
        requestView: await this.requestView(updatedReq, nowMs),
        shouldNotify:
          (keepEndpoint && Boolean(peer.endpoint)) ||
          peer.reachability === 'outbound_only' ||
          !peer.endpoint,
      }
    })
    if (outcome.shouldNotify && this.notifyAccepted) {
      await this.notifyAccepted(outcome.peer, outcome.req.request_id, outcome.req.token_id).catch(
        () => undefined,
      )
    }
    return { peer: outcome.peer, request: outcome.requestView }
  }

  async declineRequest(requestId: string): Promise<ImPairRequestView> {
    return this.withStore(async () => {
      const nowMs = this.now()
      const req = await this.storage.get<StoredPairRequest>(REQUEST_PREFIX + requestId)
      if (!req || req.status !== 'pending') {
        throw new PairError('pair request not found', 404, 'IM_PAIR_REQUEST_NOT_FOUND')
      }
      const updatedReq: StoredPairRequest = { ...req, status: 'declined' }
      await this.storage.set(REQUEST_PREFIX + requestId, updatedReq)
      const invite = await this.storage.get<StoredPairInvite>(INVITE_PREFIX + req.token_id)
      if (invite && invite.max_uses === 1 && !invite.revoked_at) {
        await this.storage.set(INVITE_PREFIX + req.token_id, {
          ...invite,
          revoked_at: new Date(nowMs).toISOString(),
        })
      }
      return this.requestView(updatedReq, nowMs)
    })
  }

  async saveOutboundAttempt(attempt: StoredOutboundPairAttempt): Promise<void> {
    const expiresMs = Date.parse(attempt.expires_at)
    await this.storage.set(
      OUTBOUND_PREFIX + attempt.peer_node_id,
      attempt,
      Number.isFinite(expiresMs) ? expiresMs : undefined,
    )
  }

  async getOutboundAttempt(peerNodeId: string): Promise<StoredOutboundPairAttempt | undefined> {
    const item = await this.storage.get<StoredOutboundPairAttempt>(OUTBOUND_PREFIX + peerNodeId)
    if (!item) return undefined
    if (Date.parse(item.expires_at) <= this.now()) {
      await this.storage.delete(OUTBOUND_PREFIX + peerNodeId)
      return undefined
    }
    return item
  }

  async clearOutboundAttempt(peerNodeId: string): Promise<void> {
    await this.storage.delete(OUTBOUND_PREFIX + peerNodeId)
  }
}

export async function buildPairingHopHeaders(
  rawBody: Uint8Array,
  tokenId: string,
  nodeId: string,
  timestamp: string,
  hopAuthKey: string,
): Promise<Record<string, string>> {
  return {
    'x-im-pair-token-id': tokenId,
    'x-im-pair-proof': await signPairingHopProof(rawBody, tokenId, nodeId, timestamp, hopAuthKey),
  }
}
