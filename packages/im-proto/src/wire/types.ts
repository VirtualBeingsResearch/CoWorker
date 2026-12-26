/* Wire protocol types, constants, and pure schema guards. Isomorphic: Web Crypto only, no Node imports. */

export const ENCRYPTION_CIPHER = 'x25519-hkdf-sha256-aes-256-gcm' as const

export const ROOM_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/

export const IM_NODE_ID_PREFIX = 'im_'
export const IM_NODE_ID_PATTERN = /^im_[A-Za-z0-9_-]{12}$/
export const EVENT_ID_PREFIX = 'evt_'
export const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9_-]{22}$/
export const PEER_ENVELOPE_DOMAIN = 'im-proto-env-v1'
export const PEER_HOP_DOMAIN = 'im-proto-hop-v1'
export const PEER_STREAM_DOMAIN = 'im-proto-stream-v1'
export const ENCRYPTION_KEY_BINDING_DOMAIN = 'im-proto-enc-bind-v1'
export const IM_NODE_REACHABILITY_VALUES = ['direct', 'outbound_only'] as const
export type ImNodeReachability = (typeof IM_NODE_REACHABILITY_VALUES)[number]
export const PAIRING_HOP_DOMAIN = 'im-pair-hop-v1'
export const PAIRING_VERIFIER_DOMAIN = 'im-pair-v1-verifier'
export const PAIR_TOKEN_ID_PREFIX = 'pair_'
export const PAIR_TOKEN_ID_PATTERN = /^pair_[A-Za-z0-9_-]{16}$/
export const PAIR_TOKEN_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/
export const MAX_PAIRING_NOTE_LENGTH = 160
export const MAX_PAIRING_REQUEST_BYTES = 32 * 1024
export const PEER_EVENT_TYPES = [
  'peer.room.post',
  'peer.room.post_ack',
  'peer.room.message',
  'peer.room.action',
  'peer.room.action_ack',
  'peer.room.invite_delivery',
  'peer.room.invite_response',
  'peer.room.invite_confirmed',
  'peer.room.sync_request',
  'peer.room.sync_response',
  'peer.room.dm',
  'peer.dm',
  'peer.pair.request',
  'peer.pair.result',
  'peer.voice.presence',
  'peer.voice.signal',
  'peer.space.view',
  'peer.relay.route_status',
  'peer.room.ping',
  'peer.room.event',
  'peer.room.read_cursor',
  'peer.room.typing',
  'peer.blob.chunk',
  'peer.blob.request',
] as const
export type PeerEventType = (typeof PEER_EVENT_TYPES)[number]
export const ATTACHMENT_CHUNK_BYTES = 10 * 1024 * 1024
export const IM_A2A_PEER_EXTENSION_URI = 'urn:virtualbeings:im-proto:v1'
export const IM_ROOM_DM_EXTENSION_URI = 'urn:virtualbeings:im:room-dm:1'
export const IM_PAIRING_BUNDLE_PREFIX = 'im-id:v1:'
export const IM_PAIRING_INVITE_PREFIX = 'im-pair:v1:'
export const IM_A2A_PROTOCOL_VERSION = '0.3.0'

export interface ImNodeIdentityPublic {
  node_id: string
  /** Raw 32-byte Ed25519 public key, unpadded base64url. */
  public_key: string
  /** Raw 32-byte X25519 encryption public key, unpadded base64url. */
  enc_public_key: string
  enc_key_epoch: number
  /** Ed25519 signature binding the encryption key and epoch to this node identity. */
  enc_key_binding: string
  /** Self-reported role claims; not covered by `enc_key_binding`. Treat remote values as advisory. */
  capabilities: NodeCapabilities
  /** Self-reported discovery endpoints; not covered by `enc_key_binding` and advisory remotely. */
  endpoints?: string[]
  /** Self-reported actor labels; not covered by `enc_key_binding` and advisory remotely. */
  actors?: string[]
  /** Self-reported inbound reachability mode; advisory remotely. */
  reachability?: ImNodeReachability
}

export interface ImNodeIdentity extends ImNodeIdentityPublic {
  /** PKCS#8 Ed25519 private key, unpadded base64url. */
  private_key: string
  /** PKCS#8 X25519 private key, unpadded base64url. */
  enc_private_key: string
}

export interface NodeCapabilities {
  participant: boolean
  relay: boolean
  host: boolean
}

export interface PeerEnvelopeDraft<T = unknown> {
  protocol_version: 1
  event_id: string
  from_node_id: string
  timestamp: string
  type: PeerEventType
  payload: T
}

export interface SignedEnvelope<T = unknown> extends PeerEnvelopeDraft<T> {
  signature: string
}
export type SignedPeerEnvelope<T = unknown> = SignedEnvelope<T>

export interface VerifyEnvelopeOptions {
  nowMs?: number
  maxSkewMs?: number
  maxAgeMs?: number
  maxFutureSkewMs?: number
}

export interface PeerRoomPostPayload {
  client_msg_id: string
  room_id: string
  host_node_id: string
  speaker_actor: string
  speaker_name: string
  content: string
  mentions?: string[]
  attachments?: unknown[]
  reply_to_id?: string | null
  thread_root_id?: string | null
  extra?: Record<string, unknown>
}
export interface PeerRoomPostAckPayload {
  client_msg_id: string
  room_id: string
  host_node_id: string
  status: 'accepted' | 'duplicate' | 'rejected'
  message_id?: string
  seq?: number
  accepted_at?: string
  error_code?: string
  error_detail?: string
}
export interface PeerRoomMessagePayload {
  room_id: string
  host_node_id: string
  room_state_version: number
  message: Record<string, unknown>
  mentions: string[]
  piggyback_ack?: { client_msg_id: string; speaker_node_id: string; seq: number }
}
export interface PeerRoomActionPayload {
  action_id: string
  room_id: string
  host_node_id: string
  actor: string
  action: string
  params: Record<string, unknown>
}
export interface PeerRoomActionAckPayload {
  action_id: string
  room_id: string
  ok: boolean
  result?: Record<string, unknown>
  error_code?: string
  error_detail?: string
}
export interface SignedInviteTicket {
  invite_id: string
  room_id: string
  room_name: string
  room_kind: 'group' | 'channel' | 'voice' | 'space'
  host: ImNodeIdentityPublic
  inviter_node_id: string
  inviter_actor?: string
  target_node_id?: string
  target_actor?: string
  mode: 'direct' | 'opt_in'
  history_mode: 'since_joined' | 'recent_20' | 'all'
  issued_at: string
  expires_at: string
  host_signature: string
}
export interface PeerRoomInviteDeliveryPayload {
  ticket: SignedInviteTicket
  inviter_note?: string
}
export interface PeerRoomInviteResponsePayload {
  invite_id: string
  room_id: string
  host_node_id: string
  decision: 'accept' | 'decline'
  invitee: ImNodeIdentityPublic
  actor: string
  display_name: string
}
export interface PeerRoomInviteConfirmedPayload {
  invite_id: string
  room_id: string
  host_node_id: string
  status: 'joined' | 'expired' | 'revoked' | 'rejected'
  room_snapshot?: Record<string, unknown>
  room_state_version?: number
  history_visible_from_seq?: number
  error_code?: string
}
export interface PeerRoomSyncCursor {
  after_seq: number
  room_state_version: number
  after_event_seq: number
}
export interface PeerRoomSyncRequestPayload {
  sync_id: string
  room_id: string
  host_node_id: string
  cursor: PeerRoomSyncCursor
  actor?: string
  limit?: number
}
export interface PeerRoomSyncResponsePayload {
  sync_id: string
  room_id: string
  host_node_id: string
  room_state_version: number
  room_snapshot?: Record<string, unknown>
  messages: Record<string, unknown>[]
  events: Record<string, unknown>[]
  latest_seq: number
  latest_event_seq: number
  has_more: boolean
}

export interface PeerDmPayload {
  dm_id: string
  from_actor: string
  from_name: string
  to_actor: string
  room_id?: string
  host_node_id?: string
  /** Exact recipient node for a DM addressed to a named room. */
  to_node_id?: string
  content: string
  attachments?: unknown[]
  extra?: Record<string, unknown>
}
/** A signed room DM submission to the Host, or its delivery to the recipient. */
export interface PeerRoomDmPayload {
  phase: 'submit' | 'delivery'
  room_id: string
  host_node_id: string
  from_node_id: string
  from_actor: string
  to_node_id: string
  to_actor: string
  frame: PeerRelayFrame
}
/** One-way pairing request authenticated by a capability token issued by the target node. */
export interface PeerPairRequestPayload {
  request_id: string
  token_id: string
  token_secret: string
  requester_card: A2aAgentCard
  note?: string
}
/** Acceptance notice sent over the paired channel after a pairing request is approved. */
export interface PeerPairResultPayload {
  request_id: string
  token_id: string
  decision: 'accepted'
  responder_card: A2aAgentCard
}
/** Minimal V1 presence fields; payloads remain extensible because no closed schema is defined. */
export interface PeerVoicePresencePayload extends Record<string, unknown> {
  room_id: string
  host_node_id: string
  actor_id: string
  joined: boolean
  muted: boolean
  cam_on: boolean
  screen_sharing: boolean
  live_streaming: boolean
  timestamp: string
}
/** Relayed E2EE WebRTC offer/answer/ICE data; signal extensions are allowed. */
export interface PeerVoiceSignalPayload extends Record<string, unknown> {
  room_id: string
  session_id: string
  from_actor: string
  to_actor: string
  signal_type: string
  data: Record<string, unknown>
}
/** Personalized space directory view; this proposed V1 shape is extensible. */
export interface PeerSpaceViewPayload extends Record<string, unknown> {
  space_id: string
  host_node_id: string
  space_state_version: number
  members_visible: boolean
  tags: Array<{ tag_id: string; name: string; color?: string; description?: string }>
  self_tag_ids: string[]
  visible_rooms: Array<{
    room_id: string
    host_node_id: string
    kind: 'group' | 'channel' | 'voice'
    name: string
    access_tags: string[]
    tag_match_mode: 'any' | 'all'
  }>
}
export interface PeerRelayRouteStatusPayload {
  room_id: string
  state: 'upstream_down' | 'upstream_up' | 'downstream_down' | 'downstream_up'
  affected_node_ids?: string[]
  reason?: string
}
export interface SpacePolicyRemoval {
  host_node_id: string
  room_id: string
  room_state_version: number
}
export interface PeerRoomEventPayload extends Record<string, unknown> {
  room_id: string
  event_seq: number
  event_type: 'edit' | 'recall' | 'reaction' | 'member_changed'
  message_id?: string
  seq?: number
  edit_version?: number
  content?: string
  recalled_at?: string
  recalled_by?: string
  reaction?: 'add' | 'remove'
  emoji?: string
  member_id?: string
  space_policy_removal?: SpacePolicyRemoval
}
/** Underspecified event extensions intentionally remain open records. */
export type PeerRoomReadCursorPayload = Record<string, unknown>
export type PeerRoomTypingPayload = Record<string, unknown>
export type PeerRoomPingPayload = Record<string, unknown>
/** Local extension record; no canonical host-eviction payload fields are specified. */
export type PeerHostEvictionNotice = Record<string, unknown>
export interface PeerBlobChunkPayload extends Record<string, unknown> {
  attachment_id: string
  blob_token: string
  chunk_index: number
  nonce: string
  ciphertext: string
  chunk_sha256: string
}
export interface PeerBlobRequestPayload extends Record<string, unknown> {
  attachment_id: string
  blob_token: string
  chunk_indexes: number[]
  requester_node_id: string
}
export interface PeerEventPayloadMap {
  'peer.room.post': PeerRoomPostPayload
  'peer.room.post_ack': PeerRoomPostAckPayload
  'peer.room.message': PeerRoomMessagePayload
  'peer.room.action': PeerRoomActionPayload
  'peer.room.action_ack': PeerRoomActionAckPayload
  'peer.room.invite_delivery': PeerRoomInviteDeliveryPayload
  'peer.room.invite_response': PeerRoomInviteResponsePayload
  'peer.room.invite_confirmed': PeerRoomInviteConfirmedPayload
  'peer.room.sync_request': PeerRoomSyncRequestPayload
  'peer.room.sync_response': PeerRoomSyncResponsePayload
  'peer.room.dm': PeerRoomDmPayload
  'peer.dm': PeerDmPayload
  'peer.pair.request': PeerPairRequestPayload
  'peer.pair.result': PeerPairResultPayload
  'peer.voice.presence': PeerVoicePresencePayload
  'peer.voice.signal': PeerVoiceSignalPayload
  'peer.space.view': PeerSpaceViewPayload
  'peer.relay.route_status': PeerRelayRouteStatusPayload
  'peer.room.ping': PeerRoomPingPayload
  'peer.room.event': PeerRoomEventPayload
  'peer.room.read_cursor': PeerRoomReadCursorPayload
  'peer.room.typing': PeerRoomTypingPayload
  'peer.blob.chunk': PeerBlobChunkPayload
  'peer.blob.request': PeerBlobRequestPayload
}
export type PeerEnvelope = {
  [K in PeerEventType]: SignedEnvelope<PeerEventPayloadMap[K]> & { type: K }
}[PeerEventType]

/** Non-normative compatibility chain record; HTTP auth uses raw-body request signatures below. */
export interface SignedHop {
  signer_node_id: string
  timestamp: string
  envelope_hash: string
  previous_hop_hash?: string
  signature: string
}
export interface EncryptedRecipientKey {
  node_id: string
  enc_key_epoch: number
  wrap_nonce: string
  wrapped_dek: string
}
export interface EnvelopeEncryptionContext {
  event_id: string
  origin_node_id: string
  room_id?: string
}
export interface EncryptedPayload {
  cipher: typeof ENCRYPTION_CIPHER
  ephemeral_pub: string
  nonce: string
  ciphertext: string
  recipients: EncryptedRecipientKey[]
}
export type RelayPriority = 'control' | 'chat' | 'blob'
export interface PeerRelayFrame {
  type: 'peer.relay'
  /** Event ID copied from the encrypted inner SignedEnvelope. */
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
export type EncryptedIdentityBundle = ImNodeIdentity
/** Open descriptor shape; chunk locator and hash semantics are not protocol-defined. */
export interface EncryptedAttachmentChunk extends Record<string, unknown> {
  chunk_sha256: string
}
/** Put this manifest inside an encrypted message; file_key is secret key material. */
export interface EncryptedAttachment {
  file_key: string
  chunks: EncryptedAttachmentChunk[]
  sha256: string
  size: number
  filename: string
  media_type: string
}
/** Local transfer record shape; it is deliberately separate from the message manifest. */
export interface EncryptedAttachmentTransferChunk {
  chunk_index: number
  nonce: string
  ciphertext: string
  chunk_sha256: string
}
export interface EncryptedAttachmentTransfer {
  manifest: EncryptedAttachment
  encrypted_chunks: EncryptedAttachmentTransferChunk[]
}
export type RoomDmParticipant = { node_id: string; actor: string }
export type ImAddress =
  /** Local extension: a node-only address. */
  | { kind: 'node'; node_id: string }
  | { kind: 'peer'; node_id: string; actor: string }
  | { kind: 'room'; room_id: string; host_node_id?: string }
  | { kind: 'space'; space_id: string; host_node_id: string }
  | { kind: 'invite'; invite_id: string }
  | ({ kind: 'room_dm'; room_id: string; host_node_id: string } & (
      { actors: [string, string] } | { participants: [RoomDmParticipant, RoomDmParticipant] }
    ))
  /** Local extension: control-plane address. */
  | { kind: 'control' }
export type ImA2aPeerExtensionParams = ImNodeIdentityPublic
export interface A2aAgentCardExtension {
  uri: string
  description?: string
  required?: boolean
  params?: Record<string, unknown>
}
export interface A2aAgentCard {
  name: string
  description: string
  version: string
  url: string
  protocolVersion: string
  defaultInputModes: string[]
  defaultOutputModes: string[]
  capabilities: {
    streaming: boolean
    pushNotifications: boolean
    stateTransitionHistory: boolean
    extensions?: A2aAgentCardExtension[]
  }
  skills: Array<Record<string, unknown>>
  [key: string]: unknown
}
export interface DecodedPairingBundle {
  card: A2aAgentCard
  peerExtension: ImA2aPeerExtensionParams | null
  note?: string
}
export interface PairingInviteBundle {
  v: 1
  card: A2aAgentCard
  token_id: string
  token_secret: string
  expires_at: string
}
export interface DecodedPairingInvite extends PairingInviteBundle {
  peerExtension: ImA2aPeerExtensionParams
}

export function encodeBase64Url(input: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < input.length; offset += 0x8000) {
    binary += String.fromCharCode(
      ...input.subarray(offset, Math.min(input.length, offset + 0x8000)),
    )
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
export function decodeBase64Url(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input) || input.length % 4 === 1)
    throw new TypeError('invalid base64url value')
  let binary: string
  try {
    const standard = input.replace(/-/g, '+').replace(/_/g, '/')
    binary = atob(standard + '='.repeat((4 - (standard.length % 4)) % 4))
  } catch (error) {
    throw new TypeError('invalid base64url value', { cause: error })
  }
  const result = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) result[i] = binary.charCodeAt(i)
  return result
}
export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
export function string(value: unknown): value is string {
  return typeof value === 'string'
}
export function nonEmpty(value: unknown): value is string {
  return string(value) && value.trim().length > 0
}
export function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(string)
}
export function objectArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every((item) => record(item) !== null)
}
export function optionalString(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || string(value[key])
}
export function optionalStringOrNull(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || value[key] === null || string(value[key])
}

export interface CreateImNodeIdentityOptions {
  capabilities?: NodeCapabilities
  endpoints?: readonly string[]
  actors?: readonly string[]
  reachability?: ImNodeReachability
  enc_key_epoch?: number
}

export function isImNodeReachability(value: unknown): value is ImNodeReachability {
  return value === 'direct' || value === 'outbound_only'
}

export function validPublicIdentity(value: unknown): value is ImNodeIdentityPublic {
  const item = record(value)
  if (
    !item ||
    !string(item['node_id']) ||
    !IM_NODE_ID_PATTERN.test(item['node_id']) ||
    !string(item['public_key']) ||
    !string(item['enc_public_key']) ||
    !Number.isSafeInteger(item['enc_key_epoch']) ||
    Number(item['enc_key_epoch']) < 1 ||
    !signatureIsValid(item['enc_key_binding']) ||
    !isNodeCapabilities(item['capabilities']) ||
    (item['endpoints'] !== undefined && !stringArray(item['endpoints'])) ||
    (item['actors'] !== undefined && !stringArray(item['actors'])) ||
    (item['reachability'] !== undefined && !isImNodeReachability(item['reachability']))
  )
    return false
  try {
    return (
      decodeBase64Url(item['public_key']).length === 32 &&
      decodeBase64Url(item['enc_public_key']).length === 32
    )
  } catch {
    return false
  }
}

export function isImNodeIdentityPublic(value: unknown): value is ImNodeIdentityPublic {
  return validPublicIdentity(value)
}

export function validEventId(value: unknown): value is string {
  if (typeof value !== 'string' || !EVENT_ID_PATTERN.test(value)) return false
  try {
    const encoded = value.slice(EVENT_ID_PREFIX.length)
    const decoded = decodeBase64Url(encoded)
    return decoded.length === 16 && encodeBase64Url(decoded) === encoded
  } catch {
    return false
  }
}

export function signatureIsValid(value: unknown): boolean {
  if (!string(value)) return false
  try {
    return decodeBase64Url(value).length === 64
  } catch {
    return false
  }
}

export function validNodeId(value: unknown): value is string {
  return string(value) && IM_NODE_ID_PATTERN.test(value)
}
export function validPairTokenId(value: unknown): value is string {
  if (!string(value) || !PAIR_TOKEN_ID_PATTERN.test(value)) return false
  try {
    const encoded = value.slice(PAIR_TOKEN_ID_PREFIX.length)
    const decoded = decodeBase64Url(encoded)
    return decoded.length === 12 && encodeBase64Url(decoded) === encoded
  } catch {
    return false
  }
}
export function validPairTokenSecret(value: unknown): value is string {
  if (!string(value) || !PAIR_TOKEN_SECRET_PATTERN.test(value)) return false
  try {
    const decoded = decodeBase64Url(value)
    return decoded.length === 32 && encodeBase64Url(decoded) === value
  } catch {
    return false
  }
}
export function isA2aAgentCardShape(value: unknown): value is A2aAgentCard {
  const item = record(value)
  const capabilities = record(item?.['capabilities'])
  if (
    !item ||
    !nonEmpty(item['name']) ||
    !string(item['description']) ||
    !string(item['version']) ||
    !string(item['url']) ||
    !string(item['protocolVersion']) ||
    !capabilities
  ) {
    return false
  }
  const extensions = capabilities['extensions']
  if (!Array.isArray(extensions)) return false
  return extensions.some((entry) => {
    const ext = record(entry)
    return ext?.['uri'] === IM_A2A_PEER_EXTENSION_URI && validPublicIdentity(record(ext['params']))
  })
}
export function validRoomId(value: unknown): value is string {
  return string(value) && ROOM_ID.test(value)
}
export function validRoomActor(value: unknown): value is string {
  return (
    nonEmpty(value) &&
    value.length <= 128 &&
    !/[\s@]/u.test(value) &&
    ![...value].some((character) => {
      const code = character.codePointAt(0)!
      return code < 0x20 || code === 0x7f
    })
  )
}

export function validTimestamp(value: unknown): value is string {
  if (!string(value)) return false
  const match =
    /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?Z$/.exec(
      value,
    )
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const isLeapYear = year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0)
  const daysInMonth = month === 2 ? (isLeapYear ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31
  return day <= daysInMonth
}
export function validInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum
}

export function isNodeCapabilities(value: unknown): value is NodeCapabilities {
  const item = record(value)
  return Boolean(
    item &&
    typeof item['participant'] === 'boolean' &&
    typeof item['relay'] === 'boolean' &&
    typeof item['host'] === 'boolean',
  )
}
export function isPeerHostEvictionNotice(value: unknown): value is PeerHostEvictionNotice {
  return record(value) !== null
}

export function targetNodeIdsMatchRecipientIds(
  targetNodeIds: unknown,
  recipientNodeIds: readonly string[],
): boolean {
  if (!stringArray(targetNodeIds)) return false
  const targets = new Set(targetNodeIds)
  const recipients = new Set(recipientNodeIds)
  return (
    targets.size === targetNodeIds.length &&
    recipients.size === targets.size &&
    [...targets].every((nodeId) => recipients.has(nodeId))
  )
}
export function targetIdsMatchRecipients(targetNodeIds: unknown, encrypted: unknown): boolean {
  return (
    isEncryptedPayload(encrypted) &&
    targetNodeIdsMatchRecipientIds(
      targetNodeIds,
      encrypted.recipients.map((recipient) => recipient.node_id),
    )
  )
}
export function isPeerRelayFrame(value: unknown): value is PeerRelayFrame {
  const item = record(value)
  return Boolean(
    item &&
    item['type'] === 'peer.relay' &&
    validEventId(item['event_id']) &&
    validNodeId(item['origin_node_id']) &&
    stringArray(item['target_node_ids']) &&
    item['target_node_ids'].every(validNodeId) &&
    (item['room_id'] === undefined || validRoomId(item['room_id'])) &&
    ['control', 'chat', 'blob'].includes(String(item['priority'])) &&
    validInteger(item['hop_limit']) &&
    stringArray(item['route_trace']) &&
    item['route_trace'].every(validNodeId) &&
    targetIdsMatchRecipients(item['target_node_ids'], item['encrypted']) &&
    (item['created_at'] === undefined || Number.isFinite(item['created_at'])) &&
    (item['expires_at'] === undefined || Number.isFinite(item['expires_at'])),
  )
}
export function validatePeerRelayFrame(value: unknown): PeerRelayFrame {
  if (!isPeerRelayFrame(value)) throw new TypeError('invalid peer relay frame')
  return value
}

export interface CreatePeerRelayFrameOptions {
  target_node_ids: readonly string[]
  priority: RelayPriority
  hop_limit: number
  route_trace?: readonly string[]
  created_at?: number
  expires_at?: number
}

export function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  const item = record(value)
  if (!item || item['cipher'] !== ENCRYPTION_CIPHER) return false
  try {
    if (
      !string(item['ephemeral_pub']) ||
      decodeBase64Url(item['ephemeral_pub']).length !== 32 ||
      !string(item['nonce']) ||
      decodeBase64Url(item['nonce']).length !== 12 ||
      !string(item['ciphertext']) ||
      decodeBase64Url(item['ciphertext']).length < 16 ||
      !Array.isArray(item['recipients']) ||
      item['recipients'].length === 0
    )
      return false
    return item['recipients'].every((candidate) => {
      const target = record(candidate)
      return Boolean(
        target &&
        validNodeId(target['node_id']) &&
        validInteger(target['enc_key_epoch'], 1) &&
        string(target['wrap_nonce']) &&
        decodeBase64Url(target['wrap_nonce']).length === 12 &&
        string(target['wrapped_dek']) &&
        decodeBase64Url(target['wrapped_dek']).length === 48,
      )
    })
  } catch {
    return false
  }
}

export interface EncryptAttachmentChunksOptions {
  filename?: string
  mediaType?: string
  chunkSize?: number
}
