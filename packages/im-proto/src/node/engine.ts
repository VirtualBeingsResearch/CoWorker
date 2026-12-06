import { randomBytes, randomUUID } from 'node:crypto'
import {
  IM_NODE_ID_PATTERN,
  isEncryptedPayload as isWireEncryptedPayload,
  isPeerRelayFrame,
} from '../wire/index.js'
import type { JsonKeyValueStore } from '../storage/types.js'
import type {
  EncryptedPayload,
  ImNodeIdentityPublic,
  ImNodeOptions,
  ImRoom,
  InviteTicketDraft,
  InviteVerificationContext,
  MigrationNotice,
  NodeEvent,
  NodeEventBus,
  NodePolicy,
  NodePolicyContext,
  NodeRequest,
  NodeResponse,
  NodeTransport,
  OutboxRecord,
  OutboxTtlPolicy,
  PeerRelayFrame,
  PendingJoin,
  ReceiveFrameResult,
  RelayFrameDraft,
  RelayPriority,
  RoomGovernance,
  RoomSnapshot,
  RoomType,
  SignedInviteTicket,
} from './types.js'

const ROOM_PREFIX = 'node:room:'
const PENDING_JOIN_PREFIX = 'node:pending-join:'
const MEMBERSHIP_PREFIX = 'node:membership:'
const OUTBOX_PREFIX = 'node:outbox:'
const DEDUP_PREFIX = 'node:dedup:'
const INVITE_PREFIX = 'node:invite:'
const DEFAULT_TTLS: OutboxTtlPolicy = {
  controlMs: 24 * 60 * 60_000,
  chatMs: 10 * 60_000,
}
const DEFAULT_DEDUP_TTL_MS = 7 * 24 * 60 * 60_000
const DEFAULT_RETRY_BASE_MS = 1_000
const DEFAULT_PENDING_JOIN_TTL_MS = 7 * 24 * 60 * 60_000
const DEFAULT_MAX_INVITE_TTL_MS = 7 * 24 * 60 * 60_000

function randomEventId(): string {
  return `evt_${randomBytes(16).toString('base64url')}`
}

const NOOP_POLICY: NodePolicy = { authorize: () => true }
const NOOP_EVENTS: NodeEventBus = { publish: () => undefined }

export interface CreateRoomInput {
  name: string
  type: RoomType
  members?: string[]
  owner_node_id?: string
  governance?: RoomGovernance
  tags?: string[]
  admins_only?: boolean
  comments_enabled?: boolean
  allow_member_dm?: boolean
  room_id?: string
}

export interface InviteRoomInput {
  room_id: string
  invitee_node_id: string
  expires_at?: number
}

export interface SendDirectMessageInput {
  target_node_id: string
  encrypted: EncryptedPayload
  room_id?: string
}

export interface SendRoomAttachmentInput {
  room_id: string
  attachment_id: string
  encrypted: EncryptedPayload
  target_node_ids?: string[]
}

export interface SendResult {
  status: 'sent' | 'queued'
  frame: PeerRelayFrame
}

export interface PendingJoinResult {
  status: 'pending' | 'joined' | 'expired'
  pending?: PendingJoin
}

export interface NodeMembership {
  room_id: string
  host_node_id: string
  status: 'pending' | 'active' | 'expired'
  joined_at?: number
  expires_at?: number
}

/** Accepts the five useful participant/relay/host role combinations. */
export function validateNodeCapabilities(
  value: unknown,
): value is ImNodeIdentityPublic['capabilities'] {
  if (typeof value !== 'object' || value === null) return false
  const capabilities = value as Record<string, unknown>
  if (
    typeof capabilities['participant'] !== 'boolean' ||
    typeof capabilities['relay'] !== 'boolean' ||
    typeof capabilities['host'] !== 'boolean'
  ) {
    return false
  }
  return (
    (capabilities['participant'] || capabilities['relay'] || capabilities['host']) &&
    (!capabilities['host'] || capabilities['participant'])
  )
}

export function assertValidNodeCapabilities(
  value: unknown,
): asserts value is ImNodeIdentityPublic['capabilities'] {
  if (!validateNodeCapabilities(value)) {
    throw new TypeError(
      'Node capabilities must enable a role, and host nodes must also be participants',
    )
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  return isWireEncryptedPayload(value)
}

function validateFrame(frame: unknown, maxHops: number): string | undefined {
  if (!isRecord(frame)) return 'frame must be an object'
  if (frame['type'] !== 'peer.relay') return 'unsupported frame type'
  if (typeof frame['event_id'] !== 'string' || !frame['event_id']) return 'event_id is required'
  if (typeof frame['origin_node_id'] !== 'string' || !frame['origin_node_id'])
    return 'origin_node_id is required'
  if (
    !Array.isArray(frame['target_node_ids']) ||
    frame['target_node_ids'].length === 0 ||
    !frame['target_node_ids'].every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return 'at least one valid target node is required'
  }
  if (new Set(frame['target_node_ids']).size !== frame['target_node_ids'].length) {
    return 'target_node_ids must be unique'
  }
  if (!['control', 'chat', 'blob'].includes(String(frame['priority']))) return 'invalid priority'
  if (
    !Number.isInteger(frame['hop_limit']) ||
    Number(frame['hop_limit']) < 0 ||
    Number(frame['hop_limit']) > maxHops
  ) {
    return 'hop_limit is outside the allowed range'
  }
  if (
    !Array.isArray(frame['route_trace']) ||
    frame['route_trace'].length === 0 ||
    !frame['route_trace'].every((id) => typeof id === 'string' && id.length > 0)
  ) {
    return 'route_trace must contain node IDs'
  }
  if (frame['route_trace'][0] !== frame['origin_node_id'])
    return 'route_trace must start with the origin node'
  if (new Set(frame['route_trace']).size !== frame['route_trace'].length)
    return 'route_trace contains a loop'
  if (!isEncryptedPayload(frame['encrypted']))
    return 'encrypted payload has an invalid recipient list'
  const targetNodeIds = frame['target_node_ids'] as string[]
  const targetNodeIdSet = new Set(targetNodeIds)
  const recipientNodeIds = frame['encrypted'].recipients.map((recipient) => recipient.node_id)
  const recipientNodeIdSet = new Set(recipientNodeIds)
  if (
    targetNodeIdSet.size !== targetNodeIds.length ||
    recipientNodeIdSet.size !== targetNodeIdSet.size ||
    [...targetNodeIdSet].some((nodeId) => !recipientNodeIdSet.has(nodeId))
  ) {
    return 'wrapped DEK recipients must match frame targets'
  }
  if (
    frame['created_at'] !== undefined &&
    (typeof frame['created_at'] !== 'number' || !Number.isFinite(frame['created_at']))
  ) {
    return 'created_at must be a finite timestamp'
  }
  if (!isPeerRelayFrame(frame)) return 'frame does not match the canonical peer relay schema'
  return undefined
}

function normalizedTags(tags: readonly string[] = []): string[] {
  return [...new Set(tags.map((tag) => tag.trim().toLocaleLowerCase()).filter(Boolean))].sort()
}

function priorityRank(priority: RelayPriority): number {
  if (priority === 'control') return 0
  if (priority === 'chat') return 1
  return 2
}

function isRoom(value: unknown): value is ImRoom {
  return (
    isRecord(value) &&
    typeof value['room_id'] === 'string' &&
    typeof value['name'] === 'string' &&
    ['group', 'channel', 'voice', 'space'].includes(String(value['type'])) &&
    typeof value['host_node_id'] === 'string' &&
    typeof value['owner_node_id'] === 'string' &&
    ['owner', 'majority', 'unanimous'].includes(String(value['governance'])) &&
    typeof value['admins_only'] === 'boolean' &&
    typeof value['comments_enabled'] === 'boolean' &&
    typeof value['allow_member_dm'] === 'boolean' &&
    Array.isArray(value['members']) &&
    Array.isArray(value['tags']) &&
    Array.isArray(value['attachment_ids']) &&
    typeof value['created_at'] === 'number' &&
    typeof value['updated_at'] === 'number' &&
    typeof value['version'] === 'number'
  )
}

/**
 * Composable host/participant/relay engine. The public frame is a structural
 * DTO, not a signed wire envelope: secure transport adapters must authenticate
 * node/key bindings and verify origin/hop signatures before calling receiveFrame,
 * and must add the required signatures when transmitting frames.
 */
export class ImNode {
  readonly identity: ImNodeIdentityPublic
  private readonly storage: JsonKeyValueStore
  private readonly transport: NodeTransport
  private readonly events: NodeEventBus
  private readonly policy: NodePolicy
  private readonly hasExplicitPolicy: boolean
  private readonly inviteAuthenticator?: ImNodeOptions['inviteAuthenticator']
  private readonly migrationNotices?: ImNodeOptions['migrationNotices']
  private readonly now: () => number
  private readonly newId: () => string
  private readonly newEventId: () => string
  private readonly maxHops: number
  private readonly allowRelay: boolean
  private readonly canRelay?: ImNodeOptions['canRelay']
  private readonly relayTargets: ReadonlySet<string>
  private readonly retryBaseMs: number
  private readonly pendingJoinTtlMs: number
  private readonly maxInviteTtlMs: number
  private readonly dedupTtlMs: number
  private readonly outboxTtl: OutboxTtlPolicy
  private readonly canRoute?: ImNodeOptions['canRoute']
  private readonly deliver?: ImNodeOptions['deliver']
  private readonly inFlight = new Map<string, Promise<ReceiveFrameResult>>()

  constructor(options: ImNodeOptions) {
    assertValidNodeCapabilities(options.identity.capabilities)
    if (!IM_NODE_ID_PATTERN.test(options.identity.node_id)) {
      throw new TypeError('identity.node_id must be a canonical node ID')
    }
    if (
      !options.identity.public_key.trim() ||
      !options.identity.enc_public_key.trim() ||
      !options.identity.enc_key_binding.trim()
    ) {
      throw new TypeError('identity public keys and encryption binding must not be empty')
    }
    if (
      !Number.isSafeInteger(options.identity.enc_key_epoch) ||
      options.identity.enc_key_epoch < 1
    ) {
      throw new TypeError('identity.enc_key_epoch must be a positive integer')
    }
    this.identity = options.identity
    this.storage = options.storage
    this.transport = options.transport
    this.events = options.events ?? NOOP_EVENTS
    this.hasExplicitPolicy = options.policy !== undefined
    this.policy = options.policy ?? NOOP_POLICY
    this.inviteAuthenticator = options.inviteAuthenticator
    this.migrationNotices = options.migrationNotices
    this.now = options.now ?? Date.now
    this.newId = options.newId ?? randomUUID
    this.newEventId = options.newEventId ?? randomEventId
    this.maxHops = options.maxHops ?? 4
    this.allowRelay = options.allowRelay ?? true
    this.canRelay = options.canRelay
    this.canRoute = options.canRoute
    this.deliver = options.deliver
    this.relayTargets = new Set(options.relayTargets ?? [])
    if ([...this.relayTargets].some((nodeId) => !nodeId.trim() || nodeId === this.nodeId)) {
      throw new TypeError('relayTargets must be non-empty remote node IDs')
    }
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
    this.pendingJoinTtlMs = options.pendingJoinTtlMs ?? DEFAULT_PENDING_JOIN_TTL_MS
    this.maxInviteTtlMs = options.maxInviteTtlMs ?? DEFAULT_MAX_INVITE_TTL_MS
    this.dedupTtlMs = options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS
    this.outboxTtl = { ...DEFAULT_TTLS, ...options.outboxTtl }
    if (!Number.isInteger(this.maxHops) || this.maxHops < 1)
      throw new TypeError('maxHops must be a positive integer')
    if (!Number.isFinite(this.retryBaseMs) || this.retryBaseMs < 0)
      throw new TypeError('retryBaseMs must be non-negative')
    if (!Number.isFinite(this.pendingJoinTtlMs) || this.pendingJoinTtlMs <= 0)
      throw new TypeError('pendingJoinTtlMs must be positive')
    if (!Number.isFinite(this.maxInviteTtlMs) || this.maxInviteTtlMs <= 0)
      throw new TypeError('maxInviteTtlMs must be positive')
    if (!Number.isFinite(this.dedupTtlMs) || this.dedupTtlMs <= 0) {
      throw new TypeError('dedupTtlMs must be positive')
    }
    for (const ttl of Object.values(this.outboxTtl)) {
      if (!Number.isFinite(ttl) || ttl <= 0)
        throw new TypeError('outbox TTL values must be positive')
    }
  }

  get nodeId(): string {
    return this.identity.node_id
  }

  get capabilities(): ImNodeIdentityPublic['capabilities'] {
    return this.identity.capabilities
  }

  async send(draft: RelayFrameDraft): Promise<SendResult> {
    const now = this.now()
    const ttl =
      draft.expires_at === undefined ? this.ttlFor(draft.priority) : draft.expires_at - now
    const expiresAt = draft.expires_at ?? (ttl === undefined ? undefined : now + ttl)
    const frame: PeerRelayFrame = {
      ...draft,
      type: 'peer.relay',
      event_id: draft.event_id ?? this.newEventId(),
      origin_node_id: this.nodeId,
      target_node_ids: [...new Set(draft.target_node_ids)],
      hop_limit: draft.hop_limit ?? this.maxHops,
      route_trace: draft.route_trace ? [...draft.route_trace] : [this.nodeId],
      created_at: draft.created_at ?? now,
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    }
    const invalid = validateFrame(frame, this.maxHops)
    if (invalid) throw new TypeError(`Invalid relay frame: ${invalid}`)
    if (frame.origin_node_id !== this.nodeId)
      throw new TypeError('Outgoing frame origin must match this node')
    if (frame.expires_at !== undefined && frame.expires_at <= now)
      throw new TypeError('Cannot send an expired frame')
    if (!this.capabilities.participant && !this.capabilities.host) {
      throw new Error('Only participant-capable nodes can originate encrypted messages')
    }
    await this.authorize({
      action: 'frame.send',
      details: { priority: frame.priority, targets: frame.target_node_ids },
    })
    return this.transmit(frame)
  }

  async sendTransient(draft: RelayFrameDraft): Promise<SendResult> {
    const now = this.now()
    const ttl =
      draft.expires_at === undefined ? this.ttlFor(draft.priority) : draft.expires_at - now
    const expiresAt = draft.expires_at ?? (ttl === undefined ? undefined : now + ttl)
    const frame: PeerRelayFrame = {
      ...draft,
      type: 'peer.relay',
      event_id: draft.event_id ?? this.newEventId(),
      origin_node_id: this.nodeId,
      target_node_ids: [...new Set(draft.target_node_ids)],
      hop_limit: draft.hop_limit ?? this.maxHops,
      route_trace: draft.route_trace ? [...draft.route_trace] : [this.nodeId],
      created_at: draft.created_at ?? now,
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    }
    const invalid = validateFrame(frame, this.maxHops)
    if (invalid) throw new TypeError(`Invalid relay frame: ${invalid}`)
    if (frame.origin_node_id !== this.nodeId)
      throw new TypeError('Outgoing frame origin must match this node')
    if (frame.expires_at !== undefined && frame.expires_at <= now)
      throw new TypeError('Cannot send an expired frame')
    if (!this.capabilities.participant && !this.capabilities.host)
      throw new Error('Only participant-capable nodes can originate encrypted messages')
    await this.authorize({
      action: 'frame.send',
      details: { priority: frame.priority, targets: frame.target_node_ids },
    })
    await this.transport.sendFrame(frame)
    await this.emit({
      type: 'frame.sent',
      at: this.now(),
      node_id: this.nodeId,
      event_id: frame.event_id,
    })
    return { status: 'sent', frame }
  }

  async receiveFrame(frame: PeerRelayFrame): Promise<ReceiveFrameResult> {
    const invalid = validateFrame(frame, this.maxHops)
    if (invalid)
      return {
        status: 'rejected',
        ...(frame?.event_id ? { event_id: frame.event_id } : {}),
        reason: invalid,
      }
    if (frame.route_trace.includes(this.nodeId)) {
      return {
        status: 'rejected',
        event_id: frame.event_id,
        reason: 'route_trace already contains this node',
      }
    }
    if (frame.expires_at !== undefined && frame.expires_at <= this.now()) {
      return { status: 'rejected', event_id: frame.event_id, reason: 'frame has expired' }
    }
    const dedupKey = `${DEDUP_PREFIX}${JSON.stringify([frame.origin_node_id, frame.event_id])}`
    const active = this.inFlight.get(dedupKey)
    if (active) {
      const result = await active
      return result.status === 'rejected' || result.status === 'ignored'
        ? result
        : { status: 'duplicate', event_id: frame.event_id }
    }
    const delivery = this.processFrame(frame, dedupKey)
    this.inFlight.set(dedupKey, delivery)
    try {
      return await delivery
    } finally {
      this.inFlight.delete(dedupKey)
    }
  }

  private async processFrame(frame: PeerRelayFrame, dedupKey: string): Promise<ReceiveFrameResult> {
    if (await this.storage.get(dedupKey)) {
      return { status: 'duplicate', event_id: frame.event_id }
    }

    const isTarget = frame.target_node_ids.includes(this.nodeId)
    const otherTargets = frame.target_node_ids.filter((target) => target !== this.nodeId)
    if (isTarget && !this.capabilities.participant && !this.capabilities.host) {
      return {
        status: 'rejected',
        event_id: frame.event_id,
        reason: 'node cannot consume participant messages',
      }
    }
    if (!isTarget && !this.capabilities.relay)
      return { status: 'ignored', event_id: frame.event_id }

    const wrappedKeyRecipients = new Set(
      frame.encrypted.recipients.map((recipient) => recipient.node_id),
    )
    const relayTargets =
      (this.canRelay?.() ?? this.allowRelay) && this.capabilities.relay
        ? otherTargets.filter(
            (target) =>
              (this.canRoute?.(target, frame) ?? this.relayTargets.has(target)) &&
              wrappedKeyRecipients.has(target),
          )
        : []
    const shouldForward = relayTargets.length > 0
    if (!isTarget && !shouldForward) {
      return {
        status: 'rejected',
        event_id: frame.event_id,
        reason:
          (this.canRelay?.() ?? this.allowRelay)
            ? 'no configured relay route with a wrapped DEK for target nodes'
            : 'relay forwarding is disabled',
      }
    }
    if (shouldForward && frame.hop_limit <= 0) {
      return { status: 'rejected', event_id: frame.event_id, reason: 'hop limit exhausted' }
    }
    if (isTarget && !wrappedKeyRecipients.has(this.nodeId)) {
      return {
        status: 'rejected',
        event_id: frame.event_id,
        reason: 'encrypted payload does not contain a wrapped DEK for this node',
      }
    }
    const forwardedFrame: PeerRelayFrame | undefined = shouldForward
      ? {
          ...frame,
          target_node_ids: relayTargets,
          hop_limit: frame.hop_limit - 1,
          route_trace: [...frame.route_trace, this.nodeId],
          encrypted: {
            ...frame.encrypted,
            recipients: frame.encrypted.recipients.filter((recipient) =>
              relayTargets.includes(recipient.node_id),
            ),
          },
        }
      : undefined
    if (forwardedFrame) {
      const invalidForward = validateFrame(forwardedFrame, this.maxHops)
      if (invalidForward) {
        return {
          status: 'rejected',
          event_id: frame.event_id,
          reason: `forwarded frame is invalid: ${invalidForward}`,
        }
      }
    }

    try {
      if (isTarget) {
        await this.authorize({
          action: 'frame.receive',
          actor_node_id: frame.origin_node_id,
          room_id: frame.room_id,
        })
      }
      if (shouldForward) {
        await this.authorize({
          action: 'frame.forward',
          actor_node_id: frame.origin_node_id,
          room_id: frame.room_id,
          details: { targets: relayTargets },
        })
      }
    } catch (error) {
      return {
        status: 'rejected',
        event_id: frame.event_id,
        reason: error instanceof Error ? error.message : String(error),
      }
    }

    if (isTarget) {
      const localFrame: PeerRelayFrame = {
        ...frame,
        target_node_ids: [this.nodeId],
        encrypted: {
          ...frame.encrypted,
          recipients: frame.encrypted.recipients.filter(
            (recipient) => recipient.node_id === this.nodeId,
          ),
        },
      }
      await this.deliver?.(localFrame)
      await this.emit({
        type: 'frame.received',
        at: this.now(),
        node_id: this.nodeId,
        event_id: frame.event_id,
        ...(frame.room_id ? { room_id: frame.room_id } : {}),
        details: { frame: localFrame },
      })
    }

    if (forwardedFrame) {
      await this.transmit(forwardedFrame)
    }

    await this.storage.set(dedupKey, { received_at: this.now() }, this.now() + this.dedupTtlMs)
    if (isTarget && shouldForward)
      return { status: 'delivered-and-forwarded', event_id: frame.event_id }
    if (isTarget) return { status: 'delivered', event_id: frame.event_id }
    if (shouldForward) return { status: 'forwarded', event_id: frame.event_id }
    return { status: 'ignored', event_id: frame.event_id }
  }

  async flushOutbox(): Promise<{ sent: number; expired: number; remaining: number }> {
    const records = await this.storage.entries<OutboxRecord>(OUTBOX_PREFIX)
    records.sort((left, right) => {
      const tierDifference =
        priorityRank(left.value.frame.priority) - priorityRank(right.value.frame.priority)
      return tierDifference || left.value.queued_at - right.value.queued_at
    })
    let sent = 0
    let expired = 0
    const now = this.now()
    for (const { key, value } of records) {
      if (value.state === 'acked') continue
      if (value.next_retry_at !== undefined && value.next_retry_at > now) continue
      if (value.expires_at !== undefined && value.expires_at <= now) {
        await this.storage.delete(key)
        expired += 1
        await this.emit({
          type: 'outbox.expired',
          at: now,
          node_id: this.nodeId,
          event_id: value.frame.event_id,
        })
        continue
      }
      const attempts = value.attempts + 1
      const next_retry_at =
        this.now() + Math.min(60_000, this.retryBaseMs * 2 ** Math.min(attempts - 1, 6))
      const attempt = { ...value, state: 'sent' as const, attempts, next_retry_at }
      await this.storage.set(key, attempt, value.expires_at)
      try {
        await this.transport.sendFrame(value.frame)
        const latest = await this.storage.get<OutboxRecord>(key)
        if (latest?.state !== 'acked') await this.storage.set(key, attempt, value.expires_at)
        sent += 1
        await this.emit({
          type: 'frame.sent',
          at: this.now(),
          node_id: this.nodeId,
          event_id: value.frame.event_id,
        })
      } catch {
        const latest = await this.storage.get<OutboxRecord>(key)
        if (latest?.state === 'acked') {
          sent += 1
          continue
        }
        await this.storage.set(
          key,
          { ...(latest ?? attempt), state: 'queued', attempts, next_retry_at },
          value.expires_at,
        )
      }
    }
    const remaining = (await this.storage.entries<OutboxRecord>(OUTBOX_PREFIX)).filter(
      ({ value }) => value.state !== 'acked',
    ).length
    return { sent, expired, remaining }
  }

  async dropExpiredChat(): Promise<number> {
    const now = this.now()
    const records = await this.storage.entries<OutboxRecord>(OUTBOX_PREFIX)
    let dropped = 0
    for (const { key, value } of records) {
      if (
        value.frame.priority !== 'chat' ||
        value.expires_at === undefined ||
        value.expires_at > now
      )
        continue
      await this.storage.delete(key)
      dropped += 1
      await this.emit({
        type: 'outbox.expired',
        at: now,
        node_id: this.nodeId,
        event_id: value.frame.event_id,
      })
    }
    return dropped
  }

  async acknowledge(eventId: string, peerNodeId: string): Promise<boolean> {
    const key = this.outboxKey(eventId)
    const record = await this.storage.get<OutboxRecord>(key)
    if (
      !record ||
      (record.state !== 'sent' && !(record.state === 'queued' && record.attempts > 0)) ||
      !record.frame.target_node_ids.includes(peerNodeId)
    )
      return false
    await this.storage.set(
      key,
      { ...record, state: 'acked', acked_by: [peerNodeId] },
      record.expires_at,
    )
    await this.emit({
      type: 'frame.acked',
      at: this.now(),
      node_id: this.nodeId,
      event_id: eventId,
      details: { peer_node_id: peerNodeId },
    })
    return true
  }

  async getOutbox(): Promise<OutboxRecord[]> {
    return (await this.storage.entries<OutboxRecord>(OUTBOX_PREFIX))
      .map(({ value }) => value)
      .sort(
        (left, right) =>
          priorityRank(left.frame.priority) - priorityRank(right.frame.priority) ||
          left.queued_at - right.queued_at,
      )
  }

  async createRoom(input: CreateRoomInput): Promise<ImRoom> {
    await this.requireHost('room.create')
    const name = input.name.trim()
    if (!name) throw new TypeError('Room name must not be empty')
    if (!['group', 'channel', 'voice', 'space'].includes(input.type))
      throw new TypeError('Unsupported room type')
    const now = this.now()
    const roomId = input.room_id?.trim() || this.newId()
    if (await this.getRoom(roomId)) throw new Error(`Room ${roomId} already exists`)
    const ownerNodeId = input.owner_node_id?.trim() || this.nodeId
    if (!ownerNodeId) throw new TypeError('Room owner must not be empty')
    const members = new Map<string, ImRoom['members'][number]>()
    members.set(ownerNodeId, {
      node_id: ownerNodeId,
      status: 'active',
      joined_at: now,
      role: 'owner',
    })
    if (ownerNodeId !== this.nodeId) {
      members.set(this.nodeId, {
        node_id: this.nodeId,
        status: 'active',
        joined_at: now,
        role: 'admin',
      })
    }
    for (const memberId of input.members ?? []) {
      const id = memberId.trim()
      if (id && !members.has(id))
        members.set(id, { node_id: id, status: 'pending', role: 'member' })
    }
    const isChannel = input.type === 'channel'
    const room: ImRoom = {
      room_id: roomId,
      name,
      type: input.type,
      host_node_id: this.nodeId,
      owner_node_id: ownerNodeId,
      members: [...members.values()],
      governance: input.governance ?? 'owner',
      tags: normalizedTags(input.tags),
      admins_only: isChannel && (input.admins_only ?? false),
      comments_enabled: isChannel && (input.comments_enabled ?? true),
      allow_member_dm: input.allow_member_dm ?? false,
      created_at: now,
      updated_at: now,
      version: 1,
      attachment_ids: [],
    }
    await this.storage.set(`${ROOM_PREFIX}${roomId}`, room)
    await this.emit({ type: 'room.created', at: now, node_id: this.nodeId, room_id: roomId })
    return room
  }

  async getRoom(roomId: string): Promise<ImRoom | undefined> {
    return this.storage.get<ImRoom>(`${ROOM_PREFIX}${roomId}`)
  }

  async listRooms(): Promise<ImRoom[]> {
    return (await this.storage.entries<ImRoom>(ROOM_PREFIX)).map(({ value }) => value)
  }

  async setRoomGovernance(
    roomId: string,
    governance: RoomGovernance,
    actorNodeId = this.nodeId,
  ): Promise<ImRoom> {
    await this.requireHost('room.governance', roomId, actorNodeId)
    const room = await this.requireRoom(roomId)
    if (actorNodeId !== room.owner_node_id)
      throw new Error('Only the room owner may change governance')
    const updated = { ...room, governance, updated_at: this.now(), version: room.version + 1 }
    await this.storage.set(`${ROOM_PREFIX}${roomId}`, updated)
    await this.emit({
      type: 'room.governance.updated',
      at: updated.updated_at,
      node_id: this.nodeId,
      room_id: roomId,
    })
    return updated
  }

  async addRoomTags(roomId: string, tags: readonly string[]): Promise<ImRoom> {
    await this.requireHost('room.tags.update', roomId)
    const room = await this.requireRoom(roomId)
    const updated = {
      ...room,
      tags: normalizedTags([...room.tags, ...tags]),
      updated_at: this.now(),
      version: room.version + 1,
    }
    await this.storage.set(`${ROOM_PREFIX}${roomId}`, updated)
    await this.emit({
      type: 'room.tags.updated',
      at: updated.updated_at,
      node_id: this.nodeId,
      room_id: roomId,
    })
    return updated
  }

  async inviteToRoom(
    input: InviteRoomInput,
  ): Promise<{ invite_id: string; expires_at: number; delivered: boolean }> {
    await this.requireHost('room.invite', input.room_id, input.invitee_node_id)
    const room = await this.requireRoom(input.room_id)
    if (
      room.members.some(
        (member) => member.node_id === input.invitee_node_id && member.status !== 'left',
      )
    ) {
      throw new Error('Node is already a room member')
    }
    if (!this.inviteAuthenticator)
      throw new Error('Invite signing and verification adapter is required')
    const now = this.now()
    const expiresAt = input.expires_at ?? now + this.maxInviteTtlMs
    if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + this.maxInviteTtlMs) {
      throw new TypeError('Invite expiry is outside the allowed TTL')
    }
    const inviteId = this.newId()
    const draft: InviteTicketDraft = {
      invite_id: inviteId,
      issuer_node_id: this.nodeId,
      invitee_node_id: input.invitee_node_id,
      room_id: input.room_id,
      room_name: room.name,
      room_kind: room.type,
      issued_at: now,
      expires_at: expiresAt,
    }
    const signedTicket = await this.inviteAuthenticator.sign(draft)
    const verificationContext: InviteVerificationContext = {
      invite_id: inviteId,
      issuer_node_id: this.nodeId,
      invitee_node_id: input.invitee_node_id,
      room_id: input.room_id,
      expires_at: expiresAt,
    }
    if (
      !signedTicket.signature.trim() ||
      !(await this.inviteAuthenticator.verify(signedTicket, verificationContext, now))
    ) {
      throw new Error('Invite signer returned an invalid signed ticket')
    }
    const invite = { ...draft, signed_ticket: signedTicket }
    await this.storage.set(`${INVITE_PREFIX}${inviteId}`, invite, expiresAt)
    await this.storage.set(
      `${INVITE_PREFIX}issued:${input.room_id}:${input.invitee_node_id}`,
      {
        invite_id: inviteId,
        expires_at: expiresAt,
        signed_ticket: signedTicket,
      },
      expiresAt,
    )
    const request: NodeRequest = {
      type: 'room.invite',
      room_id: input.room_id,
      invitee_node_id: input.invitee_node_id,
      invite_id: inviteId,
      invited_by: this.nodeId,
      expires_at: expiresAt,
      signed_ticket: signedTicket,
    }
    let delivered = false
    if (this.transport.request) {
      try {
        const response = await this.transport.request(input.invitee_node_id, request)
        delivered = response?.accepted === true
      } catch {
        delivered = false
      }
    }
    await this.emit({
      type: 'room.invite.created',
      at: now,
      node_id: this.nodeId,
      room_id: input.room_id,
      details: { invite_id: inviteId, invitee_node_id: input.invitee_node_id, delivered },
    })
    return { invite_id: inviteId, expires_at: expiresAt, delivered }
  }

  async handleRequest(fromNodeId: string, request: NodeRequest): Promise<NodeResponse> {
    if (!fromNodeId.trim()) return { accepted: false, reason: 'request sender is required' }
    if (!isRecord(request) || typeof request['type'] !== 'string') {
      return { accepted: false, reason: 'request must be a typed object' }
    }
    if (!this.hasExplicitPolicy)
      return { accepted: false, reason: 'adapter RPC requires an explicit NodePolicy' }
    try {
      await this.authorize({
        action: 'request.receive',
        actor_node_id: fromNodeId,
        details: { request_type: request.type },
      })
      switch (request.type) {
        case 'room.invite': {
          const now = this.now()
          if (
            request.invitee_node_id !== this.nodeId ||
            !Number.isFinite(request.expires_at) ||
            request.expires_at <= now ||
            request.expires_at > now + this.maxInviteTtlMs
          ) {
            return { accepted: false, reason: 'invitation target or expiry is invalid' }
          }
          if (request.invited_by !== fromNodeId)
            return { accepted: false, reason: 'invitation issuer mismatch' }
          const authenticator = this.inviteAuthenticator
          if (
            !authenticator ||
            !isRecord(request.signed_ticket) ||
            typeof request.signed_ticket['signature'] !== 'string' ||
            !request.signed_ticket['signature'].trim()
          ) {
            return { accepted: false, reason: 'signed invitation ticket is required' }
          }
          const expected: InviteVerificationContext = {
            invite_id: request.invite_id,
            issuer_node_id: fromNodeId,
            invitee_node_id: this.nodeId,
            room_id: request.room_id,
            expires_at: request.expires_at,
          }
          if (!(await authenticator.verify(request.signed_ticket, expected, now))) {
            return { accepted: false, reason: 'signed invitation ticket is invalid' }
          }
          await this.authorize({
            action: 'room.invite.receive',
            actor_node_id: fromNodeId,
            room_id: request.room_id,
          })
          const invitation = {
            invite_id: request.invite_id,
            room_id: request.room_id,
            invited_by: fromNodeId,
            expires_at: request.expires_at,
            signed_ticket: request.signed_ticket,
          }
          await this.storage.set(
            `${INVITE_PREFIX}received:${request.invite_id}`,
            invitation,
            request.expires_at,
          )
          await this.emit({
            type: 'room.invite.received',
            at: now,
            node_id: this.nodeId,
            room_id: request.room_id,
            details: { invite_id: request.invite_id, invited_by: fromNodeId },
          })
          return { accepted: true, room_id: request.room_id }
        }
        case 'room.join': {
          if (!Number.isSafeInteger(request.attempt) || request.attempt < 1) {
            return { accepted: false, reason: 'join attempt must be a positive integer' }
          }
          await this.requireHost('room.join.accept', request.room_id, fromNodeId)
          if (request.participant_node_id !== fromNodeId)
            return { accepted: false, reason: 'participant identity mismatch' }
          const room = await this.requireRoom(request.room_id)
          const issuedInvite = await this.storage.get<{
            invite_id: string
            expires_at: number
            signed_ticket: SignedInviteTicket
          }>(`${INVITE_PREFIX}issued:${room.room_id}:${fromNodeId}`)
          const member = room.members.find((candidate) => candidate.node_id === fromNodeId)
          let validInvite = false
          if (issuedInvite && issuedInvite.expires_at > this.now() && this.inviteAuthenticator) {
            validInvite = await this.inviteAuthenticator.verify(
              issuedInvite.signed_ticket,
              {
                invite_id: issuedInvite.invite_id,
                issuer_node_id: this.nodeId,
                invitee_node_id: fromNodeId,
                room_id: room.room_id,
                expires_at: issuedInvite.expires_at,
              },
              this.now(),
            )
          }
          if ((!member || member.status === 'left') && !validInvite) {
            return {
              accepted: false,
              reason: 'room membership or a valid signed invitation is required',
            }
          }
          const now = this.now()
          const members = room.members.filter((candidate) => candidate.node_id !== fromNodeId)
          members.push({
            node_id: fromNodeId,
            status: 'active',
            joined_at: now,
            role: member?.role === 'owner' || member?.role === 'admin' ? member.role : 'member',
          })
          const updated: ImRoom = { ...room, members, updated_at: now, version: room.version + 1 }
          await this.storage.set(`${ROOM_PREFIX}${room.room_id}`, updated)
          if (validInvite)
            await this.storage.delete(`${INVITE_PREFIX}issued:${room.room_id}:${fromNodeId}`)
          await this.emit({
            type: 'room.member.joined',
            at: now,
            node_id: this.nodeId,
            room_id: room.room_id,
            details: { member_node_id: fromNodeId },
          })
          return { accepted: true, room: updated, room_id: updated.room_id }
        }
        case 'rooms.sync': {
          await this.requireHost('rooms.sync.serve', undefined, fromNodeId)
          if (request.participant_node_id !== fromNodeId)
            return { accepted: false, reason: 'participant identity mismatch' }
          const rooms = (await this.listRooms()).filter((room) =>
            room.members.some(
              (member) => member.node_id === fromNodeId && member.status === 'active',
            ),
          )
          return { accepted: true, rooms, cursor: this.now() }
        }
        case 'room.migration.import': {
          await this.requireHost(
            'room.migration.receive',
            request.snapshot.room.room_id,
            fromNodeId,
          )
          if (request.snapshot.source_node_id !== fromNodeId) {
            return { accepted: false, reason: 'migration source identity mismatch' }
          }
          const room = await this.importRoomSnapshot(request.snapshot, request.new_room_id)
          return { accepted: true, room_id: room.room_id, room }
        }
        case 'room.message':
        case 'room.attachment': {
          if (request.sender_node_id !== fromNodeId || !isEncryptedPayload(request.encrypted)) {
            return { accepted: false, reason: 'sender identity or encrypted payload is invalid' }
          }
          const allowedKeys =
            request.type === 'room.message'
              ? ['type', 'room_id', 'sender_node_id', 'encrypted']
              : ['type', 'room_id', 'sender_node_id', 'attachment_id', 'encrypted']
          if (Object.keys(request).some((key) => !allowedKeys.includes(key))) {
            return { accepted: false, reason: 'plaintext fields are not accepted by adapter RPC' }
          }
          const room = await this.requireRoom(request.room_id)
          if (room.type === 'space' && request.type === 'room.message') {
            return { accepted: false, reason: 'chat messages are not supported in spaces' }
          }
          const member = room.members.find(
            (entry) => entry.node_id === fromNodeId && entry.status === 'active',
          )
          if (!member) return { accepted: false, reason: 'sender is not an active room member' }
          if (
            request.type === 'room.message' &&
            room.type === 'channel' &&
            room.admins_only &&
            member.role !== 'owner' &&
            member.role !== 'admin'
          ) {
            return { accepted: false, reason: 'channel messages are restricted to admins' }
          }
          if (
            request.type === 'room.message' &&
            room.type === 'channel' &&
            !room.comments_enabled
          ) {
            return { accepted: false, reason: 'channel comments are disabled' }
          }
          const recipients = request.encrypted.recipients
          if (recipients.length !== 1 || recipients[0]?.node_id !== this.nodeId) {
            return {
              accepted: false,
              reason: 'adapter RPC payload must contain only the host wrapped DEK',
            }
          }
          await this.authorize({
            action:
              request.type === 'room.message' ? 'room.message.receive' : 'room.attachment.receive',
            actor_node_id: fromNodeId,
            room_id: room.room_id,
          })
          await this.emit({
            type:
              request.type === 'room.message'
                ? 'room.message.received'
                : 'room.attachment.received',
            at: this.now(),
            node_id: this.nodeId,
            room_id: room.room_id,
            details:
              request.type === 'room.message'
                ? { sender_node_id: fromNodeId, encrypted: request.encrypted }
                : {
                    sender_node_id: fromNodeId,
                    attachment_id: request.attachment_id,
                    encrypted: request.encrypted,
                  },
          })
          return { accepted: true, room_id: room.room_id }
        }
      }
    } catch (error) {
      return { accepted: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  async joinRoom(roomId: string, hostNodeId: string): Promise<PendingJoinResult> {
    if (!this.capabilities.participant) throw new Error('Only participant nodes can join rooms')
    if (!roomId.trim() || !hostNodeId.trim())
      throw new TypeError('Room and host node IDs are required')
    await this.authorize({ action: 'room.join', actor_node_id: hostNodeId, room_id: roomId })
    const current = await this.getMembership(roomId)
    if (current?.status === 'active') return { status: 'joined' }
    const now = this.now()
    const pending: PendingJoin = {
      room_id: roomId,
      host_node_id: hostNodeId,
      requested_at: now,
      attempts: 0,
      next_retry_at: now,
      expires_at: now + this.pendingJoinTtlMs,
    }
    await this.storage.set(`${MEMBERSHIP_PREFIX}${roomId}`, {
      room_id: roomId,
      host_node_id: hostNodeId,
      status: 'pending',
      expires_at: pending.expires_at,
    } satisfies NodeMembership)
    await this.storage.set(`${PENDING_JOIN_PREFIX}${roomId}`, pending)
    return this.attemptJoin(pending)
  }

  async retryPendingJoins(): Promise<{ attempted: number; joined: number; expired: number }> {
    const now = this.now()
    const pendingJoins = (await this.storage.entries<PendingJoin>(PENDING_JOIN_PREFIX)).map(
      ({ value }) => value,
    )
    let attempted = 0
    let joined = 0
    let expired = 0
    for (const pending of pendingJoins) {
      if (pending.expires_at <= now) {
        await this.expirePendingJoin(pending)
        expired += 1
        continue
      }
      if (pending.next_retry_at > now) continue
      attempted += 1
      const result = await this.attemptJoin(pending)
      if (result.status === 'joined') joined += 1
      if (result.status === 'expired') expired += 1
    }
    return { attempted, joined, expired }
  }

  async acknowledgeJoin(roomId: string, hostNodeId: string): Promise<boolean> {
    const pending = await this.getPendingJoin(roomId)
    if (!pending || pending.host_node_id !== hostNodeId || pending.expires_at <= this.now())
      return false
    const now = this.now()
    const membership: NodeMembership = {
      room_id: roomId,
      host_node_id: hostNodeId,
      status: 'active',
      joined_at: now,
    }
    await this.storage.set(`${MEMBERSHIP_PREFIX}${roomId}`, membership)
    await this.storage.delete(`${PENDING_JOIN_PREFIX}${roomId}`)
    await this.emit({ type: 'room.joined', at: now, node_id: this.nodeId, room_id: roomId })
    return true
  }

  async getMembership(roomId: string): Promise<NodeMembership | undefined> {
    const membership = await this.storage.get<NodeMembership>(`${MEMBERSHIP_PREFIX}${roomId}`)
    if (
      membership?.status === 'pending' &&
      membership.expires_at !== undefined &&
      membership.expires_at <= this.now()
    ) {
      const pending = await this.storage.get<PendingJoin>(`${PENDING_JOIN_PREFIX}${roomId}`)
      if (pending) await this.expirePendingJoin(pending)
      else {
        const expired: NodeMembership = { ...membership, status: 'expired' }
        await this.storage.set(`${MEMBERSHIP_PREFIX}${roomId}`, expired)
        await this.emit({
          type: 'room.join.expired',
          at: this.now(),
          node_id: this.nodeId,
          room_id: roomId,
        })
        return expired
      }
      return this.storage.get<NodeMembership>(`${MEMBERSHIP_PREFIX}${roomId}`)
    }
    return membership
  }

  async getPendingJoin(roomId: string): Promise<PendingJoin | undefined> {
    const pending = await this.storage.get<PendingJoin>(`${PENDING_JOIN_PREFIX}${roomId}`)
    if (pending && pending.expires_at <= this.now()) {
      await this.expirePendingJoin(pending)
      return undefined
    }
    return pending
  }

  async syncRooms(hostNodeId: string, cursor?: number): Promise<ImRoom[]> {
    if (!this.capabilities.participant)
      throw new Error('Only participant nodes can synchronize rooms')
    await this.authorize({ action: 'rooms.sync', actor_node_id: hostNodeId })
    if (!this.transport.request) throw new Error('Transport does not support room synchronization')
    const request: NodeRequest = {
      type: 'rooms.sync',
      participant_node_id: this.nodeId,
      ...(cursor === undefined ? {} : { cursor }),
    }
    const response = await this.transport.request(hostNodeId, request)
    if (!response || !response.accepted || !response.rooms) return []
    const validRooms = response.rooms.filter(isRoom)
    for (const room of validRooms) {
      await this.storage.set(`${ROOM_PREFIX}${room.room_id}`, room)
      const member = room.members.find((candidate) => candidate.node_id === this.nodeId)
      if (member?.status === 'active') {
        await this.storage.set(`${MEMBERSHIP_PREFIX}${room.room_id}`, {
          room_id: room.room_id,
          host_node_id: room.host_node_id,
          status: 'active',
          joined_at: member.joined_at ?? this.now(),
        } satisfies NodeMembership)
        await this.storage.delete(`${PENDING_JOIN_PREFIX}${room.room_id}`)
      }
    }
    await this.emit({
      type: 'rooms.synced',
      at: this.now(),
      node_id: this.nodeId,
      details: { count: validRooms.length },
    })
    return validRooms
  }

  async exportRoomSnapshot(roomId: string): Promise<RoomSnapshot> {
    await this.requireHost('room.migration.export', roomId)
    const room = await this.requireRoom(roomId)
    return { room, exported_at: this.now(), source_node_id: this.nodeId }
  }

  async importRoomSnapshot(
    snapshot: RoomSnapshot,
    newRoomId = snapshot.room.room_id,
  ): Promise<ImRoom> {
    await this.requireHost('room.migration.import', snapshot.room.room_id, snapshot.source_node_id)
    if (
      !isRoom(snapshot.room) ||
      snapshot.room.host_node_id !== snapshot.source_node_id ||
      !Number.isFinite(snapshot.exported_at) ||
      snapshot.exported_at > this.now()
    ) {
      throw new TypeError('Room snapshot is invalid')
    }
    if (!newRoomId.trim()) throw new TypeError('New room ID must not be empty')
    if (await this.getRoom(newRoomId)) throw new Error(`Room ${newRoomId} already exists`)
    const now = this.now()
    const ownerNodeId =
      snapshot.room.owner_node_id === snapshot.source_node_id
        ? this.nodeId
        : snapshot.room.owner_node_id
    const members = new Map<string, ImRoom['members'][number]>()
    for (const member of snapshot.room.members) {
      if (member.node_id === snapshot.source_node_id || member.node_id === this.nodeId) continue
      members.set(member.node_id, { ...member })
    }
    members.set(ownerNodeId, {
      node_id: ownerNodeId,
      status: 'active',
      joined_at: now,
      role: 'owner',
    })
    if (ownerNodeId !== this.nodeId) {
      members.set(this.nodeId, {
        node_id: this.nodeId,
        status: 'active',
        joined_at: now,
        role: 'admin',
      })
    }
    const room: ImRoom = {
      ...snapshot.room,
      room_id: newRoomId,
      host_node_id: this.nodeId,
      owner_node_id: ownerNodeId,
      members: [...members.values()],
      updated_at: now,
      version: 1,
      migrated_to: undefined,
    }
    await this.storage.set(`${ROOM_PREFIX}${newRoomId}`, room)
    await this.emit({
      type: 'room.migration.imported',
      at: now,
      node_id: this.nodeId,
      room_id: newRoomId,
    })
    return room
  }

  async migrateRoom(roomId: string, targetNodeId: string, newRoomId = roomId): Promise<boolean> {
    await this.requireHost('room.migration.start', roomId, targetNodeId)
    if (!this.transport.request) throw new Error('Migration control adapter is not available')
    if (!this.migrationNotices) throw new Error('Signed migration route-notice adapter is required')
    if (!targetNodeId.trim() || targetNodeId === this.nodeId)
      throw new TypeError('Migration target must be a remote node')
    const room = await this.requireRoom(roomId)
    if (room.migrated_to) {
      if (room.migrated_to.node_id !== targetNodeId || room.migrated_to.room_id !== newRoomId)
        return false
      const recipients = [
        ...new Set(
          room.members
            .filter(
              (member) =>
                member.status === 'active' &&
                member.node_id !== this.nodeId &&
                member.node_id !== targetNodeId,
            )
            .map((member) => member.node_id),
        ),
      ]
      await this.migrationNotices.publish(
        {
          type: 'peer.room.migrated',
          room_id: roomId,
          old_host_node_id: this.nodeId,
          new_host_node_id: targetNodeId,
          new_room_id: newRoomId,
          migrated_at: room.updated_at,
          address_mappings: [{ from: roomId, to: newRoomId }],
        },
        recipients,
      )
      return true
    }
    const snapshot: RoomSnapshot = { room, exported_at: this.now(), source_node_id: this.nodeId }
    const response = await this.transport.request(targetNodeId, {
      type: 'room.migration.import',
      snapshot,
      new_room_id: newRoomId,
    })
    if (
      !response?.accepted ||
      !response.room ||
      !isRoom(response.room) ||
      response.room.room_id !== newRoomId ||
      response.room.host_node_id !== targetNodeId
    )
      return false
    const now = this.now()
    const updated: ImRoom = {
      ...room,
      members: room.members.map((member) =>
        member.node_id === this.nodeId ? { ...member, status: 'left' } : member,
      ),
      migrated_to: { node_id: targetNodeId, room_id: newRoomId },
      updated_at: now,
      version: room.version + 1,
    }
    await this.storage.set(`${ROOM_PREFIX}${roomId}`, updated)
    const recipients = [
      ...new Set(
        room.members
          .filter(
            (member) =>
              member.status === 'active' &&
              member.node_id !== this.nodeId &&
              member.node_id !== targetNodeId,
          )
          .map((member) => member.node_id),
      ),
    ]
    const notice: MigrationNotice = {
      type: 'peer.room.migrated',
      room_id: roomId,
      old_host_node_id: this.nodeId,
      new_host_node_id: targetNodeId,
      new_room_id: newRoomId,
      migrated_at: now,
      address_mappings: [{ from: roomId, to: newRoomId }],
    }
    await this.migrationNotices.publish(notice, recipients)
    await this.emit({
      type: 'room.migrated',
      at: now,
      node_id: this.nodeId,
      room_id: roomId,
      details: { target_node_id: targetNodeId, new_room_id: newRoomId, recipients },
    })
    return true
  }

  async sendRoomMessage(roomId: string, encrypted: EncryptedPayload): Promise<SendResult> {
    if (!this.capabilities.participant)
      throw new Error('Only participant nodes can send room messages')
    const room = await this.requireRoom(roomId)
    if (room.type === 'space') throw new Error('Chat messages are not supported in spaces')
    const membership = room.members.find(
      (member) => member.node_id === this.nodeId && member.status === 'active',
    )
    if (!membership) throw new Error('Node is not an active room member')
    if (
      room.type === 'channel' &&
      room.admins_only &&
      membership.role !== 'owner' &&
      membership.role !== 'admin'
    ) {
      throw new Error('Channel messages are restricted to admins')
    }
    if (room.type === 'channel' && !room.comments_enabled)
      throw new Error('Channel comments are disabled')
    const targets = room.members
      .filter((member) => member.node_id !== this.nodeId && member.status === 'active')
      .map((member) => member.node_id)
    if (!targets.length) throw new Error('Room has no other active members')
    await this.authorize({ action: 'room.message.send', room_id: roomId })
    return this.send({ room_id: roomId, target_node_ids: targets, priority: 'chat', encrypted })
  }

  async sendDirectMessage(input: SendDirectMessageInput): Promise<SendResult> {
    if (!this.capabilities.participant)
      throw new Error('Only participant nodes can send direct messages')
    if (!input.target_node_id.trim() || input.target_node_id === this.nodeId)
      throw new TypeError('A remote target node is required')
    if (input.room_id) {
      const room = await this.requireRoom(input.room_id)
      if (room.type === 'space')
        throw new Error('Member direct messages are not supported in spaces')
      if (!room.allow_member_dm)
        throw new Error('Member direct messages are disabled for this room')
      const senderIsMember = room.members.some(
        (member) => member.node_id === this.nodeId && member.status === 'active',
      )
      const targetIsMember = room.members.some(
        (member) => member.node_id === input.target_node_id && member.status === 'active',
      )
      if (!senderIsMember || !targetIsMember)
        throw new Error('Member direct messages require two active room members')
    }
    await this.authorize({
      action: 'direct-message.send',
      actor_node_id: input.target_node_id,
      ...(input.room_id ? { room_id: input.room_id } : {}),
    })
    return this.send({
      ...(input.room_id ? { room_id: input.room_id } : {}),
      target_node_ids: [input.target_node_id],
      priority: 'chat',
      encrypted: input.encrypted,
    })
  }

  async sendAttachment(input: SendRoomAttachmentInput): Promise<SendResult> {
    if (!this.capabilities.participant)
      throw new Error('Only participant nodes can send attachments')
    const room = await this.requireRoom(input.room_id)
    const membership = room.members.find(
      (member) => member.node_id === this.nodeId && member.status === 'active',
    )
    if (!membership) throw new Error('Node is not an active room member')
    const activeMembers = room.members.filter(
      (member) => member.node_id !== this.nodeId && member.status === 'active',
    )
    const targets = input.target_node_ids ?? activeMembers.map((member) => member.node_id)
    if (!targets.length) throw new Error('Attachment has no recipients')
    if (targets.some((target) => !activeMembers.some((member) => member.node_id === target))) {
      throw new Error('Attachment recipients must be active room members')
    }
    await this.authorize({
      action: 'room.attachment.send',
      room_id: input.room_id,
      details: { attachment_id: input.attachment_id },
    })
    const result = await this.send({
      room_id: input.room_id,
      target_node_ids: targets,
      priority: 'blob',
      encrypted: input.encrypted,
    })
    const updatedRoom = {
      ...room,
      attachment_ids: [...new Set([...room.attachment_ids, input.attachment_id])],
      updated_at: this.now(),
      version: room.version + 1,
    }
    await this.storage.set(`${ROOM_PREFIX}${input.room_id}`, updatedRoom)
    return result
  }

  private async attemptJoin(pending: PendingJoin): Promise<PendingJoinResult> {
    if (pending.expires_at <= this.now()) {
      await this.expirePendingJoin(pending)
      return { status: 'expired' }
    }
    const attempt = pending.attempts + 1
    const backoff = Math.min(60_000, this.retryBaseMs * 2 ** Math.min(attempt - 1, 6))
    const next: PendingJoin = {
      ...pending,
      attempts: attempt,
      next_retry_at: this.now() + backoff,
    }
    await this.storage.set(`${PENDING_JOIN_PREFIX}${pending.room_id}`, next)
    const request: NodeRequest = {
      type: 'room.join',
      room_id: pending.room_id,
      participant_node_id: this.nodeId,
      attempt,
    }
    try {
      const response = await this.transport.request?.(pending.host_node_id, request)
      if (response?.accepted && response.room) {
        const room = response.room
        if (
          !isRoom(room) ||
          room.room_id !== pending.room_id ||
          room.host_node_id !== pending.host_node_id ||
          !room.members.some(
            (member) => member.node_id === this.nodeId && member.status === 'active',
          )
        ) {
          throw new TypeError('Host returned an invalid room ACK')
        }
        await this.storage.set(`${ROOM_PREFIX}${room.room_id}`, room)
        const joinedAt = this.now()
        await this.storage.set(`${MEMBERSHIP_PREFIX}${pending.room_id}`, {
          room_id: pending.room_id,
          host_node_id: pending.host_node_id,
          status: 'active',
          joined_at: joinedAt,
        } satisfies NodeMembership)
        await this.storage.delete(`${PENDING_JOIN_PREFIX}${pending.room_id}`)
        await this.emit({
          type: 'room.joined',
          at: joinedAt,
          node_id: this.nodeId,
          room_id: pending.room_id,
        })
        return { status: 'joined' }
      }
      const reason = response && !response.accepted ? response.reason : undefined
      const retry = { ...next, ...(reason ? { last_error: reason } : {}) }
      await this.storage.set(`${PENDING_JOIN_PREFIX}${pending.room_id}`, retry)
      await this.emit({
        type: 'room.join.pending',
        at: this.now(),
        node_id: this.nodeId,
        room_id: pending.room_id,
        details: { attempt, ...(reason ? { reason } : {}) },
      })
      return { status: 'pending', pending: retry }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const retry = { ...next, last_error: reason }
      await this.storage.set(`${PENDING_JOIN_PREFIX}${pending.room_id}`, retry)
      await this.emit({
        type: 'room.join.pending',
        at: this.now(),
        node_id: this.nodeId,
        room_id: pending.room_id,
        details: { attempt, reason },
      })
      return { status: 'pending', pending: retry }
    }
  }

  private async expirePendingJoin(pending: PendingJoin): Promise<void> {
    const key = `${PENDING_JOIN_PREFIX}${pending.room_id}`
    const current = await this.storage.get<PendingJoin>(key)
    if (current && current.requested_at !== pending.requested_at) return
    await this.storage.delete(key)
    const membershipKey = `${MEMBERSHIP_PREFIX}${pending.room_id}`
    const membership = await this.storage.get<NodeMembership>(membershipKey)
    if (membership?.status === 'pending' && membership.host_node_id === pending.host_node_id) {
      await this.storage.set(membershipKey, {
        ...membership,
        status: 'expired',
      } satisfies NodeMembership)
      await this.emit({
        type: 'room.join.expired',
        at: this.now(),
        node_id: this.nodeId,
        room_id: pending.room_id,
      })
    }
  }

  private async transmit(frame: PeerRelayFrame): Promise<SendResult> {
    const now = this.now()
    const ttl = this.ttlFor(frame.priority)
    const expiresAt = frame.expires_at ?? (ttl === undefined ? undefined : now + ttl)
    const key = this.outboxKey(frame.event_id)
    const existing = await this.storage.get<OutboxRecord>(key)
    const record: OutboxRecord = existing ?? {
      frame,
      queued_at: now,
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
      state: 'queued',
      attempts: 0,
    }
    if (record.expires_at !== undefined && record.expires_at <= now)
      throw new TypeError('Cannot queue an expired frame')
    await this.storage.set(key, { ...record, frame }, record.expires_at)
    const attempts = record.attempts + 1
    const next_retry_at =
      this.now() + Math.min(60_000, this.retryBaseMs * 2 ** Math.min(attempts - 1, 6))
    const attempt = { ...record, frame, state: 'sent' as const, attempts, next_retry_at }
    await this.storage.set(key, attempt, record.expires_at)
    try {
      await this.transport.sendFrame(frame)
      const latest = await this.storage.get<OutboxRecord>(key)
      if (latest?.state !== 'acked') await this.storage.set(key, attempt, record.expires_at)
      await this.emit({
        type: 'frame.sent',
        at: this.now(),
        node_id: this.nodeId,
        event_id: frame.event_id,
      })
      return { status: 'sent', frame }
    } catch (error) {
      const latest = await this.storage.get<OutboxRecord>(key)
      if (latest?.state === 'acked') return { status: 'sent', frame }
      await this.storage.set(
        key,
        { ...(latest ?? attempt), frame, state: 'queued', attempts, next_retry_at },
        record.expires_at,
      )
      await this.emit({
        type: 'frame.queued',
        at: this.now(),
        node_id: this.nodeId,
        event_id: frame.event_id,
        details: {
          priority: frame.priority,
          reason: error instanceof Error ? error.message : String(error),
        },
      })
      return { status: 'queued', frame }
    }
  }

  private async requireHost(action: string, roomId?: string, actorNodeId?: string): Promise<void> {
    if (!this.capabilities.host) throw new Error('Operation requires host capability')
    await this.authorize({
      action,
      ...(roomId ? { room_id: roomId } : {}),
      ...(actorNodeId ? { actor_node_id: actorNodeId } : {}),
    })
  }

  private async requireRoom(roomId: string): Promise<ImRoom> {
    const room = await this.getRoom(roomId)
    if (!room) throw new Error(`Room ${roomId} does not exist`)
    return room
  }

  private async authorize(context: Omit<NodePolicyContext, 'node_id'>): Promise<void> {
    const allowed = await this.policy.authorize({ ...context, node_id: this.nodeId })
    if (!allowed) throw new Error(`Policy denied ${context.action}`)
  }

  private async emit(event: NodeEvent): Promise<void> {
    try {
      await this.events.publish(event)
    } catch {
      // Event sinks are observability adapters and cannot roll back protocol state.
    }
  }

  private ttlFor(priority: RelayPriority): number | undefined {
    if (priority === 'control') return this.outboxTtl.controlMs
    if (priority === 'chat') return this.outboxTtl.chatMs
    return this.outboxTtl.blobMs
  }

  private outboxKey(eventId: string): string {
    return `${OUTBOX_PREFIX}${eventId}`
  }
}

export function createImNode(options: ImNodeOptions): ImNode {
  return new ImNode(options)
}
