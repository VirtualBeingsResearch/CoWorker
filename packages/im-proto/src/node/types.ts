import type { JsonKeyValueStore } from '../storage/types.js'

export interface NodeCapabilities {
  participant: boolean
  relay: boolean
  host: boolean
}

export interface ImNodeIdentityPublic {
  node_id: string
  public_key: string
  enc_public_key: string
  enc_key_epoch: number
  enc_key_binding: string
  capabilities: NodeCapabilities
}

export interface WrappedDekRecipient {
  node_id: string
  enc_key_epoch: number
  wrap_nonce: string
  wrapped_dek: string
}

export interface EncryptedPayload {
  cipher: string
  ephemeral_pub: string
  nonce: string
  ciphertext: string
  recipients: WrappedDekRecipient[]
}

export type RelayPriority = 'control' | 'chat' | 'blob'

/** Structural mirror of the stable relay-frame fields in the wire package. */
export interface PeerRelayFrame {
  type: 'peer.relay'
  event_id: string
  origin_node_id: string
  target_node_ids: string[]
  room_id?: string
  priority: RelayPriority
  hop_limit: number
  route_trace: string[]
  encrypted: EncryptedPayload
  created_at?: number
  expires_at?: number
}

export type RelayFrameDraft = Omit<
  PeerRelayFrame,
  'type' | 'event_id' | 'origin_node_id' | 'hop_limit' | 'route_trace'
> & {
  event_id?: string
  hop_limit?: number
  route_trace?: string[]
  created_at?: number
  expires_at?: number
}

export type RoomType = 'group' | 'channel' | 'voice' | 'space'
export type RoomGovernance = 'owner' | 'majority' | 'unanimous'
export type RoomMemberStatus = 'pending' | 'active' | 'left'

export interface RoomMember {
  node_id: string
  status: RoomMemberStatus
  joined_at?: number
  role?: 'member' | 'admin' | 'owner'
}

export interface ImRoom {
  room_id: string
  name: string
  type: RoomType
  host_node_id: string
  owner_node_id: string
  members: RoomMember[]
  governance: RoomGovernance
  tags: string[]
  admins_only: boolean
  comments_enabled: boolean
  allow_member_dm: boolean
  created_at: number
  updated_at: number
  version: number
  migrated_to?: { node_id: string; room_id: string }
  attachment_ids: string[]
}

export interface RoomSnapshot {
  room: ImRoom
  exported_at: number
  source_node_id: string
}

export interface PendingJoin {
  room_id: string
  host_node_id: string
  requested_at: number
  attempts: number
  next_retry_at: number
  expires_at: number
  last_error?: string
}

export interface SignedInviteTicket {
  signature: string
  [key: string]: unknown
}

export interface InviteTicketDraft {
  invite_id: string
  issuer_node_id: string
  invitee_node_id: string
  room_id: string
  room_name: string
  room_kind: RoomType
  issued_at: number
  expires_at: number
}

export interface InviteVerificationContext {
  invite_id: string
  issuer_node_id: string
  invitee_node_id: string
  room_id: string
  expires_at: number
}

/** The adapter signs/verifies the wire ticket using the active key binding. */
export interface InviteAuthenticator {
  sign(ticket: InviteTicketDraft): Promise<SignedInviteTicket>
  verify(ticket: unknown, expected: InviteVerificationContext, now: number): Promise<boolean>
}

export interface MigrationNotice {
  type: 'peer.room.migrated'
  room_id: string
  old_host_node_id: string
  new_host_node_id: string
  new_room_id: string
  migrated_at: number
  address_mappings: Array<{ from: string; to: string }>
}

export interface MigrationNoticeAdapter {
  /** Sign and deliver this notice to the named peer nodes. */
  publish(notice: MigrationNotice, recipients: readonly string[]): Promise<void>
}

export type NodeRequest =
  | { type: 'room.join'; room_id: string; participant_node_id: string; attempt: number }
  | { type: 'rooms.sync'; participant_node_id: string; cursor?: number }
  | {
      type: 'room.invite'
      room_id: string
      invitee_node_id: string
      invite_id: string
      invited_by: string
      expires_at: number
      signed_ticket: SignedInviteTicket
    }
  | { type: 'room.migration.import'; snapshot: RoomSnapshot; new_room_id: string }
  | { type: 'room.message'; room_id: string; sender_node_id: string; encrypted: EncryptedPayload }
  | {
      type: 'room.attachment'
      room_id: string
      sender_node_id: string
      attachment_id: string
      encrypted: EncryptedPayload
    }

export type NodeResponse =
  | { accepted: true; room?: ImRoom; rooms?: ImRoom[]; cursor?: number; room_id?: string }
  | { accepted: false; reason?: string }
  | undefined

export interface NodePolicyContext {
  action: string
  node_id: string
  actor_node_id?: string
  room_id?: string
  details?: Readonly<Record<string, unknown>>
}

export interface NodePolicy {
  authorize(context: NodePolicyContext): boolean | Promise<boolean>
}

export interface NodeTransport {
  /**
   * Send through the secure peer adapter. This engine supplies an unsigned
   * structural frame; the adapter is responsible for authenticated transport,
   * identity/key-binding checks, and origin/hop signature processing.
   */
  sendFrame(frame: PeerRelayFrame): Promise<void>
  /**
   * In-process adapter RPC for control/testing. This raw JSON method is not the
   * production secure peer transport and must not carry plaintext message bodies.
   * Inbound operations require explicit NodePolicy authorization; invites also
   * require an InviteAuthenticator-verified signed ticket.
   */
  request?(targetNodeId: string, request: NodeRequest): Promise<NodeResponse>
}

export interface NodeEvent {
  type: string
  node_id: string
  at: number
  room_id?: string
  event_id?: string
  details?: Readonly<Record<string, unknown>>
}

export interface NodeEventBus {
  publish(event: NodeEvent): void | Promise<void>
}

export interface OutboxTtlPolicy {
  controlMs: number
  chatMs: number
  /** Optional local retention limit; omitted means resume/ack-driven retention. */
  blobMs?: number
}

export interface ImNodeOptions {
  identity: ImNodeIdentityPublic
  storage: JsonKeyValueStore
  transport: NodeTransport
  events?: NodeEventBus
  policy?: NodePolicy
  inviteAuthenticator?: InviteAuthenticator
  migrationNotices?: MigrationNoticeAdapter
  now?: () => number
  /** Generic identifier factory used for room and invite IDs. */
  newId?: () => string
  /** Relay event-ID factory; the default is `evt_` plus 16 random bytes in base64url. */
  newEventId?: () => string
  maxHops?: number
  allowRelay?: boolean
  canRelay?: () => boolean
  relayTargets?: readonly string[]
  canRoute?: (target: string, frame: PeerRelayFrame) => boolean
  /** Authenticated local dispatch. Failure leaves the frame eligible for retry. */
  deliver?: (frame: PeerRelayFrame) => Promise<void>
  retryBaseMs?: number
  pendingJoinTtlMs?: number
  dedupTtlMs?: number
  maxInviteTtlMs?: number
  outboxTtl?: Partial<OutboxTtlPolicy>
}

export type ReceiveFrameResult =
  | { status: 'delivered'; event_id: string }
  | { status: 'forwarded'; event_id: string }
  | { status: 'delivered-and-forwarded'; event_id: string }
  | { status: 'duplicate'; event_id: string }
  | { status: 'ignored'; event_id: string }
  | { status: 'rejected'; event_id?: string; reason: string }

export interface OutboxRecord {
  frame: PeerRelayFrame
  queued_at: number
  expires_at?: number
  state: 'queued' | 'sent' | 'acked'
  attempts: number
  next_retry_at?: number
  acked_by?: string[]
}
