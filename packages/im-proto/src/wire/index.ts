/* Isomorphic peer wire protocol: Web Crypto only, with no Node-specific imports. */

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const IDENTITY_PREFIX = 'im-id:v1:'
const IDENTITY_SCRYPT = { n: 16_384, r: 8, p: 1 } as const
export const ENCRYPTION_CIPHER = 'x25519-hkdf-sha256-aes-256-gcm' as const
const ROOM_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/

export const IM_NODE_ID_PREFIX = 'im_'
export const IM_NODE_ID_PATTERN = /^im_[A-Za-z0-9_-]{12}$/
export const EVENT_ID_PREFIX = 'evt_'
export const EVENT_ID_PATTERN = /^evt_[A-Za-z0-9_-]{22}$/
export const PEER_ENVELOPE_DOMAIN = 'im-proto-env-v1'
export const PEER_HOP_DOMAIN = 'im-proto-hop-v1'
export const ENCRYPTION_KEY_BINDING_DOMAIN = 'im-proto-enc-bind-v1'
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
  'peer.room.migrated',
  'peer.room.migration_ack',
  'peer.room.dm',
  'peer.dm',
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
  migration_signature?: string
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
  migration_signature?: string
  migration_from?: { room_id: string; host_node_id: string }
  /** Request the successor's signed migration notice using the predecessor room ID. */
  discover_migration?: true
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
  migration_notice?: PeerMigrationNotice
}
export interface PeerMigrationNotice {
  migration_version: number
  old_room_id: string
  new_room_id: string
  old_host_node_id: string
  new_host: ImNodeIdentityPublic
  new_host_endpoints: string[]
  migrated_at_seq: number
  migrated_at: string
  relay_available_via_old_host: boolean
  old_host_signature: string
}
export interface PeerRoomMigratedPayload {
  notice: PeerMigrationNotice
  room_id?: string
  actor?: string
  sync_id?: string
  client_msg_id?: string
}
export interface PeerRoomMigrationAckPayload {
  old_room_id: string
  new_room_id: string
  migration_version: number
  connected_mode: 'direct' | 'via_old_host'
  migration_signature?: string
}

export interface PeerMigrationRejection {
  migration_signature: string
  migration_version: number
  new_room_id: string
  new_host_node_id: string
  error_code: 'migration_destination_conflict'
}

export interface PeerRoomMigrationRejection extends PeerMigrationRejection {
  rejected_at: number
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
  'peer.room.migrated': PeerRoomMigratedPayload
  'peer.room.migration_ack': PeerRoomMigrationAckPayload
  'peer.room.dm': PeerRoomDmPayload
  'peer.dm': PeerDmPayload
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
type RoomDmParticipant = { node_id: string; actor: string }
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

function cryptoApi() {
  const value = globalThis.crypto
  if (!value?.subtle || !value.getRandomValues) throw new Error('Web Crypto is unavailable')
  return value
}
type WebCryptoKey = Awaited<ReturnType<ReturnType<typeof cryptoApi>['subtle']['importKey']>>
type WebCryptoKeyPair = { publicKey: WebCryptoKey; privateKey: WebCryptoKey }
type DeriveBitsParams = Parameters<ReturnType<typeof cryptoApi>['subtle']['deriveBits']>[0]
function ab(value: Uint8Array): ArrayBuffer {
  return Uint8Array.from(value).buffer as ArrayBuffer
}
function fromAb(value: ArrayBuffer): Uint8Array {
  return new Uint8Array(value)
}
function randomBytes(length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 1 || length > 65_536)
    throw new RangeError('invalid random byte count')
  const output = new Uint8Array(length)
  cryptoApi().getRandomValues(output)
  return output
}
function encodeBase64Url(input: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < input.length; offset += 0x8000) {
    binary += String.fromCharCode(
      ...input.subarray(offset, Math.min(input.length, offset + 0x8000)),
    )
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
function decodeBase64Url(input: string): Uint8Array {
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
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
function string(value: unknown): value is string {
  return typeof value === 'string'
}
function nonEmpty(value: unknown): value is string {
  return string(value) && value.trim().length > 0
}
function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(string)
}
function objectArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every((item) => record(item) !== null)
}
function optionalString(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || string(value[key])
}
function optionalStringOrNull(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || value[key] === null || string(value[key])
}
function canonicalValue(value: unknown, active = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('wire values cannot contain non-finite numbers')
    return value
  }
  if (Array.isArray(value)) {
    if (active.has(value)) throw new TypeError('cyclic wire value')
    active.add(value)
    const result = value.map((item) => canonicalValue(item, active))
    active.delete(value)
    return result
  }
  if (typeof value === 'object' && value !== null) {
    if (active.has(value)) throw new TypeError('cyclic wire value')
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null)
      throw new TypeError('wire objects must be plain objects')
    active.add(value)
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item === undefined) throw new TypeError('wire values cannot contain undefined')
      result[key] = canonicalValue(item, active)
    }
    active.delete(value)
    return result
  }
  throw new TypeError('wire values must be JSON data')
}
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}
async function sha256(value: Uint8Array): Promise<Uint8Array> {
  return fromAb(await cryptoApi().subtle.digest('SHA-256', ab(value)))
}
async function sha256Hex(value: Uint8Array): Promise<string> {
  return [...(await sha256(value))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
async function digestText(value: string): Promise<string> {
  return encodeBase64Url(await sha256(encoder.encode(value)))
}

export async function deriveImNodeId(publicKey: string | Uint8Array): Promise<string> {
  const raw = typeof publicKey === 'string' ? decodeBase64Url(publicKey) : publicKey
  if (raw.length !== 32) throw new TypeError('Ed25519 public keys must be 32 bytes')
  return `${IM_NODE_ID_PREFIX}${encodeBase64Url((await sha256(raw)).subarray(0, 9))}`
}
export const deriveNodeId = deriveImNodeId

export function createPeerEventId(): string {
  return `${EVENT_ID_PREFIX}${encodeBase64Url(randomBytes(16))}`
}
export const createEventId = createPeerEventId

export interface CreateImNodeIdentityOptions {
  capabilities?: NodeCapabilities
  endpoints?: readonly string[]
  actors?: readonly string[]
  enc_key_epoch?: number
}

export function getEncryptionKeyBindingMessage(
  identity: Pick<ImNodeIdentityPublic, 'node_id' | 'enc_public_key' | 'enc_key_epoch'>,
): Uint8Array {
  return encoder.encode(
    `${ENCRYPTION_KEY_BINDING_DOMAIN}\n${identity.node_id}\n${identity.enc_public_key}\n${identity.enc_key_epoch}`,
  )
}

export async function createImNodeIdentity(
  options: CreateImNodeIdentityOptions = {},
): Promise<ImNodeIdentity> {
  const subtle = cryptoApi().subtle
  const signing = (await subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as unknown as WebCryptoKeyPair
  const agreement = (await subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as unknown as WebCryptoKeyPair
  const edPublic = fromAb(await subtle.exportKey('raw', signing.publicKey))
  const xPublic = fromAb(await subtle.exportKey('raw', agreement.publicKey))
  const capabilities = options.capabilities ?? { participant: true, relay: false, host: false }
  if (!isNodeCapabilities(capabilities)) throw new TypeError('invalid node capabilities')
  const endpoints = options.endpoints ? [...options.endpoints] : undefined
  const actors = options.actors ? [...options.actors] : undefined
  if ((endpoints && !stringArray(endpoints)) || (actors && !stringArray(actors))) {
    throw new TypeError('identity endpoints and actors must be string arrays')
  }
  const enc_key_epoch = options.enc_key_epoch ?? 1
  if (!Number.isSafeInteger(enc_key_epoch) || enc_key_epoch < 1)
    throw new TypeError('invalid encryption key epoch')
  const publicIdentity: ImNodeIdentityPublic = {
    node_id: await deriveImNodeId(edPublic),
    public_key: encodeBase64Url(edPublic),
    enc_public_key: encodeBase64Url(xPublic),
    enc_key_epoch,
    enc_key_binding: '',
    capabilities,
    ...(endpoints ? { endpoints } : {}),
    ...(actors ? { actors } : {}),
  }
  const binding = await subtle.sign(
    { name: 'Ed25519' },
    signing.privateKey,
    ab(getEncryptionKeyBindingMessage(publicIdentity)),
  )
  return {
    ...publicIdentity,
    enc_key_binding: encodeBase64Url(fromAb(binding)),
    private_key: encodeBase64Url(fromAb(await subtle.exportKey('pkcs8', signing.privateKey))),
    enc_private_key: encodeBase64Url(fromAb(await subtle.exportKey('pkcs8', agreement.privateKey))),
  }
}
function validPublicIdentity(value: unknown): value is ImNodeIdentityPublic {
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
    (item['actors'] !== undefined && !stringArray(item['actors']))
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
export function publicImIdentity(identity: ImNodeIdentityPublic): ImNodeIdentityPublic {
  const { node_id, public_key, enc_public_key, enc_key_epoch, enc_key_binding, capabilities } =
    identity
  return {
    node_id,
    public_key,
    enc_public_key,
    enc_key_epoch,
    enc_key_binding,
    capabilities: {
      participant: capabilities.participant,
      relay: capabilities.relay,
      host: capabilities.host,
    },
    ...(identity.endpoints ? { endpoints: [...identity.endpoints] } : {}),
    ...(identity.actors ? { actors: [...identity.actors] } : {}),
  }
}
export function isImNodeIdentityPublic(value: unknown): value is ImNodeIdentityPublic {
  return validPublicIdentity(value)
}
/** Validates the node ID and encryption-key binding; role/discovery metadata remains advisory. */
export async function validateImNodeIdentityPublic(value: unknown): Promise<ImNodeIdentityPublic> {
  if (!validPublicIdentity(value)) throw new TypeError('invalid public node identity')
  if ((await deriveImNodeId(value.public_key)) !== value.node_id)
    throw new TypeError('node id is not bound to Ed25519 public key')
  const validBinding = await cryptoApi().subtle.verify(
    { name: 'Ed25519' },
    await importEdPublic(value.public_key),
    ab(decodeBase64Url(value.enc_key_binding)),
    ab(getEncryptionKeyBindingMessage(value)),
  )
  if (!validBinding) throw new TypeError('encryption key binding is invalid')
  return publicImIdentity(value)
}
async function importEdPublic(value: string): Promise<WebCryptoKey> {
  const raw = decodeBase64Url(value)
  if (raw.length !== 32) throw new TypeError('Ed25519 public keys must be 32 bytes')
  return await cryptoApi().subtle.importKey('raw', ab(raw), { name: 'Ed25519' }, false, ['verify'])
}
async function importEdPrivate(value: string): Promise<WebCryptoKey> {
  return await cryptoApi().subtle.importKey(
    'pkcs8',
    ab(decodeBase64Url(value)),
    { name: 'Ed25519' },
    false,
    ['sign'],
  )
}
async function importXPublic(value: string): Promise<WebCryptoKey> {
  const raw = decodeBase64Url(value)
  if (raw.length !== 32) throw new TypeError('X25519 public keys must be 32 bytes')
  return await cryptoApi().subtle.importKey('raw', ab(raw), { name: 'X25519' }, false, [])
}
async function importXPrivate(value: string): Promise<WebCryptoKey> {
  return await cryptoApi().subtle.importKey(
    'pkcs8',
    ab(decodeBase64Url(value)),
    { name: 'X25519' },
    false,
    ['deriveBits'],
  )
}
async function rawPublicFromPrivate(
  privateKey: string,
  algorithm: 'Ed25519' | 'X25519',
): Promise<string> {
  const key = await cryptoApi().subtle.importKey(
    'pkcs8',
    ab(decodeBase64Url(privateKey)),
    { name: algorithm },
    true,
    algorithm === 'Ed25519' ? ['sign'] : ['deriveBits'],
  )
  const jwk = await cryptoApi().subtle.exportKey('jwk', key)
  if (!jwk.x) throw new TypeError('private key does not expose a public component')
  return encodeBase64Url(decodeBase64Url(jwk.x))
}

export async function validatePrivateIdentity(value: unknown): Promise<ImNodeIdentity> {
  const item = record(value)
  if (!item || !string(item['private_key']) || !string(item['enc_private_key'])) {
    throw new TypeError('invalid private node identity')
  }
  await validateImNodeIdentityPublic(item)
  const [edPublic, xPublic] = await Promise.all([
    rawPublicFromPrivate(item['private_key'], 'Ed25519'),
    rawPublicFromPrivate(item['enc_private_key'], 'X25519'),
  ])
  if (edPublic !== item['public_key'] || xPublic !== item['enc_public_key']) {
    throw new TypeError('private and public identity keys do not match')
  }
  return item as unknown as ImNodeIdentity
}

const MAX_HOP_SKEW_MS = 5 * 60 * 1000
const MAX_ENVELOPE_AGE_MS = 24 * 60 * 60 * 1000
function validEventId(value: unknown): value is string {
  if (typeof value !== 'string' || !EVENT_ID_PATTERN.test(value)) return false
  try {
    const encoded = value.slice(EVENT_ID_PREFIX.length)
    const decoded = decodeBase64Url(encoded)
    return decoded.length === 16 && encodeBase64Url(decoded) === encoded
  } catch {
    return false
  }
}
function isPeerDraft(value: unknown): value is PeerEnvelopeDraft {
  const item = record(value)
  if (
    !item ||
    Object.keys(item).some(
      (key) =>
        !['protocol_version', 'event_id', 'from_node_id', 'timestamp', 'type', 'payload'].includes(
          key,
        ),
    )
  ) {
    return false
  }
  return (
    item['protocol_version'] === 1 &&
    validEventId(item['event_id']) &&
    string(item['from_node_id']) &&
    IM_NODE_ID_PATTERN.test(item['from_node_id']) &&
    string(item['timestamp']) &&
    validTimestamp(item['timestamp']) &&
    string(item['type']) &&
    (PEER_EVENT_TYPES as readonly string[]).includes(item['type']) &&
    item['payload'] !== undefined &&
    validatePeerEventPayload(item['type'] as PeerEventType, item['payload'])
  )
}
function signatureIsValid(value: unknown): boolean {
  if (!string(value)) return false
  try {
    return decodeBase64Url(value).length === 64
  } catch {
    return false
  }
}
function isPeerEnvelopeInternal(value: unknown): value is SignedEnvelope {
  const item = record(value)
  if (
    !item ||
    Object.keys(item).some(
      (key) =>
        ![
          'protocol_version',
          'event_id',
          'from_node_id',
          'timestamp',
          'type',
          'payload',
          'signature',
        ].includes(key),
    )
  ) {
    return false
  }
  return Boolean(
    isPeerDraft({
      protocol_version: item['protocol_version'],
      event_id: item['event_id'],
      from_node_id: item['from_node_id'],
      timestamp: item['timestamp'],
      type: item['type'],
      payload: item['payload'],
    }) && signatureIsValid(item['signature']),
  )
}
async function envelopeSigningText(draft: PeerEnvelopeDraft): Promise<string> {
  const payloadHash = await sha256Hex(encoder.encode(canonicalJson(draft.payload)))
  return [
    PEER_ENVELOPE_DOMAIN,
    draft.protocol_version,
    draft.event_id,
    draft.from_node_id,
    draft.timestamp,
    draft.type,
    payloadHash,
  ].join('\n')
}
export async function signEnvelope<T>(
  draft: PeerEnvelopeDraft<T>,
  identity: ImNodeIdentity,
): Promise<SignedEnvelope<T>> {
  await validatePrivateIdentity(identity)
  if ((await deriveImNodeId(identity.public_key)) !== draft.from_node_id)
    throw new TypeError('envelope node id does not match signing identity')
  if (!isPeerDraft(draft)) throw new TypeError('invalid peer envelope draft')
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode(await envelopeSigningText(draft))),
  )
  return { ...draft, signature: encodeBase64Url(fromAb(signature)) }
}
export const signPeerEnvelope = signEnvelope
export async function verifyEnvelope(
  value: unknown,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (!isPeerEnvelopeInternal(value)) return false
    const keyValue =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if ((await deriveImNodeId(keyValue)) !== value.from_node_id) return false
    const timestamp = Date.parse(value.timestamp)
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const maxAge = Math.max(0, Number(options.maxAgeMs ?? MAX_ENVELOPE_AGE_MS))
    const maxFutureSkew = Math.max(
      0,
      Number(options.maxFutureSkewMs ?? options.maxSkewMs ?? MAX_HOP_SKEW_MS),
    )
    if (now - timestamp > maxAge || timestamp - now > maxFutureSkew) return false
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(keyValue),
      ab(decodeBase64Url(value.signature)),
      ab(encoder.encode(await envelopeSigningText(value))),
    )
  } catch {
    return false
  }
}
export const verifyPeerEnvelope = verifyEnvelope
export function isPeerEnvelope(value: unknown): value is PeerEnvelope {
  return isPeerEnvelopeInternal(value)
}
export const isSignedEnvelope = isPeerEnvelope
export function validatePeerEnvelope(value: unknown): PeerEnvelope {
  if (!isPeerEnvelope(value)) throw new TypeError('invalid peer envelope or event payload')
  return value
}
export function validatePeerEnvelopeDraft(value: unknown): PeerEnvelopeDraft {
  if (!isPeerDraft(value)) throw new TypeError('invalid peer envelope draft or event payload')
  return value
}

export async function signHop(
  envelope: SignedEnvelope,
  identity: ImNodeIdentity,
  previousHop?: SignedHop,
  timestamp = new Date().toISOString(),
): Promise<SignedHop> {
  if (!isPeerEnvelope(envelope)) throw new TypeError('invalid signed envelope')
  if (!validTimestamp(timestamp)) throw new TypeError('invalid hop timestamp')
  await validatePrivateIdentity(identity)
  const envelopeHash = await digestText(canonicalJson(envelope))
  const previousHash = previousHop ? await digestText(canonicalJson(previousHop)) : undefined
  const draft = {
    signer_node_id: identity.node_id,
    timestamp,
    envelope_hash: envelopeHash,
    ...(previousHash ? { previous_hop_hash: previousHash } : {}),
  }
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode([PEER_HOP_DOMAIN, canonicalJson(draft)].join('\n'))),
  )
  return { ...draft, signature: encodeBase64Url(fromAb(signature)) }
}
function isSignedHop(value: unknown): value is SignedHop {
  const item = record(value)
  if (
    !item ||
    !string(item['signer_node_id']) ||
    !IM_NODE_ID_PATTERN.test(item['signer_node_id']) ||
    !string(item['timestamp']) ||
    !validTimestamp(item['timestamp']) ||
    !string(item['envelope_hash']) ||
    !signatureIsValid(item['signature'])
  )
    return false
  try {
    if (decodeBase64Url(item['envelope_hash']).length !== 32) return false
    return (
      item['previous_hop_hash'] === undefined ||
      (string(item['previous_hop_hash']) &&
        decodeBase64Url(item['previous_hop_hash']).length === 32)
    )
  } catch {
    return false
  }
}
export async function verifyHop(
  envelope: SignedEnvelope,
  hop: SignedHop,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  previousHop?: SignedHop,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (!isPeerEnvelope(envelope) || !isSignedHop(hop)) return false
    const publicKey =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if (
      (await deriveImNodeId(publicKey)) !== hop.signer_node_id ||
      hop.envelope_hash !== (await digestText(canonicalJson(envelope)))
    )
      return false
    const previousHash = previousHop ? await digestText(canonicalJson(previousHop)) : undefined
    if (hop.previous_hop_hash !== previousHash) return false
    const timestamp = Date.parse(hop.timestamp)
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    if (Math.abs(now - timestamp) > Math.max(0, Number(options.maxSkewMs ?? MAX_HOP_SKEW_MS)))
      return false
    const { signature, ...draft } = hop
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(publicKey),
      ab(decodeBase64Url(signature)),
      ab(encoder.encode([PEER_HOP_DOMAIN, canonicalJson(draft)].join('\n'))),
    )
  } catch {
    return false
  }
}
export async function verifyHopChain(
  envelope: SignedEnvelope,
  hops: readonly SignedHop[],
  publicKeys: ReadonlyMap<string, string | ImNodeIdentityPublic>,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  let previous: SignedHop | undefined
  for (const hop of hops) {
    const key = publicKeys.get(hop.signer_node_id)
    if (!key || !(await verifyHop(envelope, hop, key, previous, options))) return false
    previous = hop
  }
  return hops.length > 0
}

export async function getHopRequestSigningText(
  nodeId: string,
  timestamp: string,
  rawBody: Uint8Array,
): Promise<string> {
  if (!validNodeId(nodeId) || !validTimestamp(timestamp) || !(rawBody instanceof Uint8Array)) {
    throw new TypeError('invalid hop request signing input')
  }
  return `${PEER_HOP_DOMAIN}\n${nodeId}\n${timestamp}\n${await sha256Hex(Uint8Array.from(rawBody))}`
}
/** Sign raw HTTP request bytes; callers should create a fresh timestamp/signature for every retry. */
export async function signHopRequest(
  rawBody: Uint8Array,
  identity: ImNodeIdentity,
  timestamp = new Date().toISOString(),
): Promise<string> {
  await validatePrivateIdentity(identity)
  const message = await getHopRequestSigningText(identity.node_id, timestamp, rawBody)
  const signature = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(identity.private_key),
    ab(encoder.encode(message)),
  )
  return encodeBase64Url(fromAb(signature))
}
export const signPeerHopRequest = signHopRequest
/** Verify a raw-body HTTP signature and its default ±5 minute replay window. */
export async function verifyHopRequestSignature(
  rawBody: Uint8Array,
  nodeId: string,
  timestamp: string,
  signature: string,
  publicKeyOrIdentity: string | ImNodeIdentityPublic,
  options: VerifyEnvelopeOptions = {},
): Promise<boolean> {
  try {
    if (
      !(rawBody instanceof Uint8Array) ||
      !validNodeId(nodeId) ||
      !validTimestamp(timestamp) ||
      !signatureIsValid(signature)
    ) {
      return false
    }
    const publicKey =
      typeof publicKeyOrIdentity === 'string'
        ? publicKeyOrIdentity
        : (await validateImNodeIdentityPublic(publicKeyOrIdentity)).public_key
    if ((await deriveImNodeId(publicKey)) !== nodeId) return false
    const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
    const maxSkewMs = Number(options.maxSkewMs ?? MAX_HOP_SKEW_MS)
    if (
      !Number.isFinite(maxSkewMs) ||
      Math.abs(now - Date.parse(timestamp)) > Math.max(0, maxSkewMs)
    )
      return false
    const message = await getHopRequestSigningText(nodeId, timestamp, rawBody)
    return await cryptoApi().subtle.verify(
      { name: 'Ed25519' },
      await importEdPublic(publicKey),
      ab(decodeBase64Url(signature)),
      ab(encoder.encode(message)),
    )
  } catch {
    return false
  }
}
export const verifyPeerHopRequest = verifyHopRequestSignature

function validNodeId(value: unknown): value is string {
  return string(value) && IM_NODE_ID_PATTERN.test(value)
}
function validRoomId(value: unknown): value is string {
  return string(value) && ROOM_ID.test(value)
}
function validRoomActor(value: unknown): value is string {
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
function validSealedRoomDmFrame(
  value: unknown,
  roomId: string,
  fromNodeId: string,
  toNodeId: string,
): boolean {
  const frame = record(value)
  if (
    !frame ||
    frame['room_id'] !== roomId ||
    frame['origin_node_id'] !== fromNodeId ||
    frame['priority'] !== 'chat' ||
    frame['hop_limit'] !== 0 ||
    !Number.isFinite(frame['expires_at']) ||
    !Array.isArray(frame['target_node_ids']) ||
    frame['target_node_ids'].length !== 1 ||
    frame['target_node_ids'][0] !== toNodeId ||
    !Array.isArray(frame['route_trace']) ||
    frame['route_trace'].length !== 1 ||
    frame['route_trace'][0] !== fromNodeId ||
    Object.keys(frame).some((key) => !ROOM_DM_FRAME_FIELDS.has(key))
  )
    return false

  // Limit encoded sizes before invoking the general relay frame decoder.
  const sealed = record(frame['encrypted'])
  if (!sealed || !Array.isArray(sealed['recipients']) || sealed['recipients'].length !== 1)
    return false
  const recipient = record(sealed['recipients'][0])
  return (
    Object.keys(sealed).length === 5 &&
    string(sealed['ephemeral_pub']) &&
    sealed['ephemeral_pub'].length === 43 &&
    string(sealed['nonce']) &&
    sealed['nonce'].length === 16 &&
    string(sealed['ciphertext']) &&
    sealed['ciphertext'].length <= 32 * 1024 &&
    recipient !== null &&
    Object.keys(recipient).length === 4 &&
    recipient['node_id'] === toNodeId &&
    string(recipient['wrap_nonce']) &&
    recipient['wrap_nonce'].length === 16 &&
    string(recipient['wrapped_dek']) &&
    recipient['wrapped_dek'].length === 64 &&
    isPeerRelayFrame(value)
  )
}
const ROOM_DM_FRAME_FIELDS = new Set([
  'type',
  'event_id',
  'origin_node_id',
  'target_node_ids',
  'room_id',
  'priority',
  'hop_limit',
  'route_trace',
  'encrypted',
  'created_at',
  'expires_at',
])
function validTimestamp(value: unknown): value is string {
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
function validInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum
}
function validateInviteTicket(value: unknown): value is SignedInviteTicket {
  const item = record(value)
  if (
    !item ||
    !nonEmpty(item['invite_id']) ||
    !validRoomId(item['room_id']) ||
    !string(item['room_name']) ||
    !['group', 'channel', 'voice', 'space'].includes(String(item['room_kind'])) ||
    !isImNodeIdentityPublic(item['host']) ||
    !validNodeId(item['inviter_node_id']) ||
    (item['inviter_actor'] !== undefined && !nonEmpty(item['inviter_actor'])) ||
    (item['target_actor'] !== undefined &&
      (!nonEmpty(item['target_actor']) || !validNodeId(item['target_node_id']))) ||
    (item['target_node_id'] !== undefined && !validNodeId(item['target_node_id'])) ||
    !['direct', 'opt_in'].includes(String(item['mode'])) ||
    !['since_joined', 'recent_20', 'all'].includes(String(item['history_mode'])) ||
    !validTimestamp(item['issued_at']) ||
    !validTimestamp(item['expires_at']) ||
    !signatureIsValid(item['host_signature'])
  )
    return false
  return Date.parse(item['expires_at']) > Date.parse(item['issued_at'])
}
export function isMigrationRejection(value: unknown): value is PeerMigrationRejection {
  const item = record(value)
  return Boolean(
    item &&
    signatureIsValid(item['migration_signature']) &&
    validInteger(item['migration_version'], 1) &&
    validRoomId(item['new_room_id']) &&
    validNodeId(item['new_host_node_id']) &&
    item['error_code'] === 'migration_destination_conflict',
  )
}

function validateMigrationNotice(value: unknown): value is PeerMigrationNotice {
  const item = record(value)
  return Boolean(
    item &&
    validInteger(item['migration_version'], 1) &&
    validRoomId(item['old_room_id']) &&
    validRoomId(item['new_room_id']) &&
    validNodeId(item['old_host_node_id']) &&
    isImNodeIdentityPublic(item['new_host']) &&
    stringArray(item['new_host_endpoints']) &&
    validInteger(item['migrated_at_seq']) &&
    validTimestamp(item['migrated_at']) &&
    typeof item['relay_available_via_old_host'] === 'boolean' &&
    signatureIsValid(item['old_host_signature']),
  )
}
function validatePeerRoomEvent(value: Record<string, unknown>): boolean {
  if (
    !validRoomId(value['room_id']) ||
    !validInteger(value['event_seq'], 1) ||
    !['edit', 'recall', 'reaction', 'member_changed'].includes(String(value['event_type']))
  )
    return false
  if (value['space_policy_removal'] !== undefined) {
    const parent = record(value['space_policy_removal'])
    if (
      value['event_type'] !== 'member_changed' ||
      value['removed'] !== true ||
      value['view'] !== undefined ||
      !nonEmpty(value['actor']) ||
      !validInteger(value['room_state_version'], 1) ||
      !parent ||
      Object.keys(parent).length !== 3 ||
      !validNodeId(parent['host_node_id']) ||
      !validRoomId(parent['room_id']) ||
      !validInteger(parent['room_state_version'], 1)
    )
      return false
  }
  if (value['event_type'] === 'member_changed') return true
  if (!nonEmpty(value['message_id']) || !validInteger(value['seq'], 1)) return false
  if (value['event_type'] === 'edit') {
    return (
      validInteger(value['edit_version'], 1) &&
      (value['content'] === undefined || string(value['content']))
    )
  }
  if (value['event_type'] === 'recall') {
    return (
      validTimestamp(value['recalled_at']) &&
      nonEmpty(value['recalled_by']) &&
      (value['content'] === undefined || value['content'] === '')
    )
  }
  return (
    ['add', 'remove'].includes(String(value['reaction'])) &&
    nonEmpty(value['emoji']) &&
    nonEmpty(value['member_id'])
  )
}
function validatePeerEventPayload(type: PeerEventType, value: unknown): boolean {
  const item = record(value)
  if (!item) return false
  switch (type) {
    case 'peer.room.post':
      return (
        nonEmpty(item['client_msg_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        nonEmpty(item['speaker_actor']) &&
        string(item['speaker_name']) &&
        string(item['content']) &&
        (item['mentions'] === undefined || stringArray(item['mentions'])) &&
        (item['attachments'] === undefined || Array.isArray(item['attachments'])) &&
        optionalStringOrNull(item, 'reply_to_id') &&
        optionalStringOrNull(item, 'thread_root_id') &&
        (item['extra'] === undefined || record(item['extra']) !== null) &&
        (item['migration_signature'] === undefined || signatureIsValid(item['migration_signature']))
      )
    case 'peer.room.post_ack':
      return (
        nonEmpty(item['client_msg_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        ['accepted', 'duplicate', 'rejected'].includes(String(item['status'])) &&
        optionalString(item, 'message_id') &&
        (item['seq'] === undefined || validInteger(item['seq'], 1)) &&
        (item['accepted_at'] === undefined || validTimestamp(item['accepted_at'])) &&
        optionalString(item, 'error_code') &&
        optionalString(item, 'error_detail')
      )
    case 'peer.room.message':
      return (
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        validInteger(item['room_state_version']) &&
        record(item['message']) !== null &&
        stringArray(item['mentions']) &&
        (item['piggyback_ack'] === undefined ||
          Boolean(
            record(item['piggyback_ack']) &&
            nonEmpty(record(item['piggyback_ack'])!['client_msg_id']) &&
            validNodeId(record(item['piggyback_ack'])!['speaker_node_id']) &&
            validInteger(record(item['piggyback_ack'])!['seq'], 1),
          ))
      )
    case 'peer.room.action':
      return (
        nonEmpty(item['action_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        nonEmpty(item['actor']) &&
        nonEmpty(item['action']) &&
        record(item['params']) !== null
      )
    case 'peer.room.action_ack':
      return (
        nonEmpty(item['action_id']) &&
        validRoomId(item['room_id']) &&
        typeof item['ok'] === 'boolean' &&
        (item['result'] === undefined || record(item['result']) !== null) &&
        optionalString(item, 'error_code') &&
        optionalString(item, 'error_detail')
      )
    case 'peer.room.invite_delivery':
      return validateInviteTicket(item['ticket']) && optionalString(item, 'inviter_note')
    case 'peer.room.invite_response':
      return (
        nonEmpty(item['invite_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        ['accept', 'decline'].includes(String(item['decision'])) &&
        isImNodeIdentityPublic(item['invitee']) &&
        nonEmpty(item['actor']) &&
        string(item['display_name'])
      )
    case 'peer.room.invite_confirmed':
      return (
        nonEmpty(item['invite_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        ['joined', 'expired', 'revoked', 'rejected'].includes(String(item['status'])) &&
        (item['room_snapshot'] === undefined || record(item['room_snapshot']) !== null) &&
        (item['room_state_version'] === undefined || validInteger(item['room_state_version'])) &&
        (item['history_visible_from_seq'] === undefined ||
          validInteger(item['history_visible_from_seq'])) &&
        optionalString(item, 'error_code')
      )
    case 'peer.room.sync_request': {
      const cursor = record(item['cursor'])
      const migrationFrom = record(item['migration_from'])
      return (
        nonEmpty(item['sync_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        cursor !== null &&
        validInteger(cursor['after_seq']) &&
        validInteger(cursor['room_state_version']) &&
        validInteger(cursor['after_event_seq']) &&
        (item['limit'] === undefined ||
          (validInteger(item['limit'], 1) && Number(item['limit']) <= 500)) &&
        (item['migration_signature'] === undefined ||
          signatureIsValid(item['migration_signature'])) &&
        (item['migration_from'] === undefined ||
          (item['migration_signature'] === undefined &&
            migrationFrom !== null &&
            validRoomId(migrationFrom['room_id']) &&
            validNodeId(migrationFrom['host_node_id']) &&
            migrationFrom['host_node_id'] !== item['host_node_id'])) &&
        (item['discover_migration'] === undefined ||
          (item['discover_migration'] === true &&
            migrationFrom !== null &&
            migrationFrom['room_id'] === item['room_id'] &&
            item['limit'] === undefined &&
            validRoomActor(item['actor']) &&
            cursor['after_seq'] === 0 &&
            cursor['room_state_version'] === 0 &&
            cursor['after_event_seq'] === 0))
      )
    }
    case 'peer.room.sync_response':
      return (
        nonEmpty(item['sync_id']) &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        validInteger(item['room_state_version']) &&
        (item['room_snapshot'] === undefined || record(item['room_snapshot']) !== null) &&
        objectArray(item['messages']) &&
        objectArray(item['events']) &&
        validInteger(item['latest_seq']) &&
        validInteger(item['latest_event_seq']) &&
        typeof item['has_more'] === 'boolean' &&
        (item['migration_notice'] === undefined ||
          (validateMigrationNotice(item['migration_notice']) &&
            item['room_snapshot'] === undefined &&
            Array.isArray(item['messages']) &&
            item['messages'].length === 0 &&
            Array.isArray(item['events']) &&
            item['events'].length === 0 &&
            item['has_more'] === false))
      )
    case 'peer.room.migrated':
      return (
        validateMigrationNotice(item['notice']) &&
        (item['room_id'] === undefined || validRoomId(item['room_id'])) &&
        optionalString(item, 'actor') &&
        optionalString(item, 'sync_id') &&
        optionalString(item, 'client_msg_id') &&
        (item['sync_id'] === undefined || item['client_msg_id'] === undefined)
      )
    case 'peer.room.migration_ack':
      return (
        validRoomId(item['old_room_id']) &&
        validRoomId(item['new_room_id']) &&
        validInteger(item['migration_version'], 1) &&
        ['direct', 'via_old_host'].includes(String(item['connected_mode'])) &&
        (item['migration_signature'] === undefined || signatureIsValid(item['migration_signature']))
      )
    case 'peer.room.dm':
      return (
        (item['phase'] === 'submit' || item['phase'] === 'delivery') &&
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        validNodeId(item['from_node_id']) &&
        validRoomActor(item['from_actor']) &&
        validNodeId(item['to_node_id']) &&
        validRoomActor(item['to_actor']) &&
        Object.keys(item).length === 8 &&
        validSealedRoomDmFrame(
          item['frame'],
          item['room_id'],
          item['from_node_id'],
          item['to_node_id'],
        )
      )
    case 'peer.dm':
      return (
        nonEmpty(item['dm_id']) &&
        nonEmpty(item['from_actor']) &&
        string(item['from_name']) &&
        nonEmpty(item['to_actor']) &&
        (item['room_id'] === undefined || validRoomId(item['room_id'])) &&
        (item['host_node_id'] === undefined ||
          (validRoomId(item['room_id']) && validNodeId(item['host_node_id']))) &&
        (item['to_node_id'] === undefined ||
          (validNodeId(item['host_node_id']) && validNodeId(item['to_node_id']))) &&
        string(item['content']) &&
        (item['attachments'] === undefined || Array.isArray(item['attachments'])) &&
        (item['extra'] === undefined || record(item['extra']) !== null)
      )
    case 'peer.voice.presence':
      return (
        validRoomId(item['room_id']) &&
        validNodeId(item['host_node_id']) &&
        nonEmpty(item['actor_id']) &&
        typeof item['joined'] === 'boolean' &&
        typeof item['muted'] === 'boolean' &&
        typeof item['cam_on'] === 'boolean' &&
        typeof item['screen_sharing'] === 'boolean' &&
        typeof item['live_streaming'] === 'boolean' &&
        validTimestamp(item['timestamp'])
      )
    case 'peer.voice.signal':
      return (
        validRoomId(item['room_id']) &&
        nonEmpty(item['session_id']) &&
        nonEmpty(item['from_actor']) &&
        nonEmpty(item['to_actor']) &&
        nonEmpty(item['signal_type']) &&
        record(item['data']) !== null
      )
    case 'peer.space.view':
      return (
        nonEmpty(item['space_id']) &&
        validNodeId(item['host_node_id']) &&
        validInteger(item['space_state_version']) &&
        typeof item['members_visible'] === 'boolean' &&
        Array.isArray(item['tags']) &&
        item['tags'].every((tag) =>
          Boolean(
            record(tag) &&
            nonEmpty(record(tag)!['tag_id']) &&
            string(record(tag)!['name']) &&
            optionalString(record(tag)!, 'color') &&
            optionalString(record(tag)!, 'description'),
          ),
        ) &&
        stringArray(item['self_tag_ids']) &&
        Array.isArray(item['visible_rooms']) &&
        item['visible_rooms'].every((room) => {
          const entry = record(room)
          return Boolean(
            entry &&
            validRoomId(entry['room_id']) &&
            validNodeId(entry['host_node_id']) &&
            ['group', 'channel', 'voice'].includes(String(entry['kind'])) &&
            string(entry['name']) &&
            stringArray(entry['access_tags']) &&
            ['any', 'all'].includes(String(entry['tag_match_mode'])),
          )
        })
      )
    case 'peer.relay.route_status':
      return (
        validRoomId(item['room_id']) &&
        ['upstream_down', 'upstream_up', 'downstream_down', 'downstream_up'].includes(
          String(item['state']),
        ) &&
        (item['affected_node_ids'] === undefined ||
          (stringArray(item['affected_node_ids']) &&
            item['affected_node_ids'].every(validNodeId))) &&
        optionalString(item, 'reason')
      )
    case 'peer.room.event':
      return validatePeerRoomEvent(item)
    case 'peer.blob.chunk': {
      if (
        !nonEmpty(item['attachment_id']) ||
        !/^[A-Za-z0-9_-]{43}$/.test(String(item['blob_token'])) ||
        !validInteger(item['chunk_index']) ||
        !nonEmpty(item['nonce']) ||
        !nonEmpty(item['ciphertext']) ||
        !/^[a-f0-9]{64}$/.test(String(item['chunk_sha256']))
      )
        return false
      try {
        const nonce = decodeBase64Url(String(item['nonce']))
        const ciphertext = decodeBase64Url(String(item['ciphertext']))
        return (
          nonce.length === 12 &&
          ciphertext.length >= 16 &&
          ciphertext.length <= ATTACHMENT_CHUNK_BYTES
        )
      } catch {
        return false
      }
    }
    case 'peer.blob.request':
      return (
        nonEmpty(item['attachment_id']) &&
        /^[A-Za-z0-9_-]{43}$/.test(String(item['blob_token'])) &&
        validNodeId(item['requester_node_id']) &&
        Array.isArray(item['chunk_indexes']) &&
        item['chunk_indexes'].length > 0 &&
        item['chunk_indexes'].length <= 1024 &&
        item['chunk_indexes'].every((index) => validInteger(index))
      )
    case 'peer.room.read_cursor':
    case 'peer.room.typing':
    case 'peer.room.ping':
      return true
  }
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
function targetNodeIdsMatchRecipientIds(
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
function targetIdsMatchRecipients(targetNodeIds: unknown, encrypted: unknown): boolean {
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
function isEnvelopeEncryptionContext(value: unknown): value is EnvelopeEncryptionContext {
  const item = record(value)
  return Boolean(
    item &&
    validEventId(item['event_id']) &&
    validNodeId(item['origin_node_id']) &&
    (item['room_id'] === undefined || item['room_id'] === '' || validRoomId(item['room_id'])),
  )
}
export function getEnvelopeEncryptionContext(envelope: unknown): EnvelopeEncryptionContext {
  if (!isPeerEnvelopeInternal(envelope)) throw new TypeError('a valid signed envelope is required')
  const payload = record(envelope.payload)
  const roomId = payload?.['room_id']
  return {
    event_id: envelope.event_id,
    origin_node_id: envelope.from_node_id,
    ...(typeof roomId === 'string' ? { room_id: roomId } : {}),
  }
}
function contentEncryptionAad(context: EnvelopeEncryptionContext): Uint8Array {
  return encoder.encode(
    `im-proto-e2ee-v1\0${context.event_id}\0${context.origin_node_id}\0${context.room_id ?? ''}`,
  )
}
async function deriveWrapKey(
  secret: Uint8Array,
  recipient: Pick<ImNodeIdentityPublic, 'node_id' | 'enc_key_epoch' | 'enc_public_key'>,
  ephemeralPub: string,
  originNodeId: string,
): Promise<WebCryptoKey> {
  const ephemeralRaw = decodeBase64Url(ephemeralPub)
  const recipientRaw = decodeBase64Url(recipient.enc_public_key)
  const saltInput = new Uint8Array(ephemeralRaw.length + recipientRaw.length)
  saltInput.set(ephemeralRaw)
  saltInput.set(recipientRaw, ephemeralRaw.length)
  const salt = await sha256(saltInput)
  const info = encoder.encode(
    `im-proto-dek-wrap-v1\0${originNodeId}\0${recipient.node_id}\0${recipient.enc_key_epoch}`,
  )
  const base = await cryptoApi().subtle.importKey('raw', ab(secret), 'HKDF', false, ['deriveKey'])
  return await cryptoApi().subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: ab(salt), info },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
function recipientWrapAad(eventId: string, recipientNodeId: string): Uint8Array {
  return encoder.encode(`${eventId}\0${recipientNodeId}`)
}
async function encryptBytes(
  plaintext: Uint8Array,
  recipients: readonly ImNodeIdentityPublic[],
  context: EnvelopeEncryptionContext,
): Promise<EncryptedPayload> {
  if (!recipients.length) throw new TypeError('at least one encryption recipient is required')
  if (!isEnvelopeEncryptionContext(context))
    throw new TypeError('invalid envelope encryption context')
  const subtle = cryptoApi().subtle
  const ephemeral = (await subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as unknown as WebCryptoKeyPair
  const ephemeralPub = encodeBase64Url(fromAb(await subtle.exportKey('raw', ephemeral.publicKey)))
  const nonce = randomBytes(12)
  const contentKeyBytes = randomBytes(32)
  const wrapped: EncryptedRecipientKey[] = []
  const seen = new Set<string>()
  try {
    for (const identity of recipients) {
      await validateImNodeIdentityPublic(identity)
      const key = `${identity.node_id}\n${identity.enc_key_epoch}`
      if (seen.has(key)) throw new TypeError('duplicate encryption recipient')
      seen.add(key)
      const publicKey = await importXPublic(identity.enc_public_key)
      const secret = fromAb(
        await subtle.deriveBits(
          { name: 'X25519', public: publicKey } as DeriveBitsParams,
          ephemeral.privateKey,
          256,
        ),
      )
      try {
        const wrapKey = await deriveWrapKey(secret, identity, ephemeralPub, context.origin_node_id)
        const recipient: EncryptedRecipientKey = {
          node_id: identity.node_id,
          enc_key_epoch: identity.enc_key_epoch,
          wrap_nonce: encodeBase64Url(randomBytes(12)),
          wrapped_dek: '',
        }
        const wrappedDek = await subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: ab(decodeBase64Url(recipient.wrap_nonce)),
            additionalData: ab(recipientWrapAad(context.event_id, recipient.node_id)),
          },
          wrapKey,
          ab(contentKeyBytes),
        )
        recipient.wrapped_dek = encodeBase64Url(fromAb(wrappedDek))
        wrapped.push(recipient)
      } finally {
        secret.fill(0)
      }
    }
    const payloadBase = {
      cipher: ENCRYPTION_CIPHER,
      ephemeral_pub: ephemeralPub,
      nonce: encodeBase64Url(nonce),
      recipients: wrapped,
    }
    const contentKey = await subtle.importKey(
      'raw',
      ab(contentKeyBytes),
      { name: 'AES-GCM' },
      false,
      ['encrypt'],
    )
    const ciphertext = await subtle.encrypt(
      { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(contentEncryptionAad(context)) },
      contentKey,
      ab(plaintext),
    )
    return { ...payloadBase, ciphertext: encodeBase64Url(fromAb(ciphertext)) }
  } finally {
    contentKeyBytes.fill(0)
  }
}
export async function encryptEnvelopeForRecipients(
  envelope: unknown,
  recipients: readonly ImNodeIdentityPublic[],
): Promise<EncryptedPayload> {
  if (!isPeerEnvelopeInternal(envelope)) throw new TypeError('a valid signed envelope is required')
  return await encryptBytes(
    encoder.encode(canonicalJson(envelope)),
    recipients,
    getEnvelopeEncryptionContext(envelope),
  )
}
export interface CreatePeerRelayFrameOptions {
  target_node_ids: readonly string[]
  priority: RelayPriority
  hop_limit: number
  route_trace?: readonly string[]
  created_at?: number
  expires_at?: number
}
/** Builds a frame whose public event/origin fields are copied from its signed encrypted envelope. */
export async function createPeerRelayFrame(
  envelope: unknown,
  recipients: readonly ImNodeIdentityPublic[],
  options: CreatePeerRelayFrameOptions,
): Promise<PeerRelayFrame> {
  if (!isPeerEnvelopeInternal(envelope)) throw new TypeError('a valid signed envelope is required')
  const recipientNodeIds = recipients.map((recipient) => recipient.node_id)
  if (!targetNodeIdsMatchRecipientIds(options.target_node_ids, recipientNodeIds)) {
    throw new TypeError('relay targets must match encrypted recipients')
  }
  const context = getEnvelopeEncryptionContext(envelope)
  const frame: PeerRelayFrame = {
    type: 'peer.relay',
    event_id: context.event_id,
    origin_node_id: context.origin_node_id,
    ...(context.room_id ? { room_id: context.room_id } : {}),
    target_node_ids: [...options.target_node_ids],
    priority: options.priority,
    hop_limit: options.hop_limit,
    route_trace: [...(options.route_trace ?? [context.origin_node_id])],
    encrypted: await encryptEnvelopeForRecipients(envelope, recipients),
    ...(options.created_at === undefined ? {} : { created_at: options.created_at }),
    ...(options.expires_at === undefined ? {} : { expires_at: options.expires_at }),
  }
  return validatePeerRelayFrame(frame)
}
async function decryptBytes(
  payload: EncryptedPayload,
  identity: ImNodeIdentity,
  context: EnvelopeEncryptionContext,
): Promise<Uint8Array> {
  if (!isEncryptedPayload(payload)) throw new TypeError('invalid encrypted payload')
  if (!isEnvelopeEncryptionContext(context))
    throw new TypeError('invalid envelope encryption context')
  await validatePrivateIdentity(identity)
  const recipient = payload.recipients.find(
    (item) => item.node_id === identity.node_id && item.enc_key_epoch === identity.enc_key_epoch,
  )
  if (!recipient) throw new Error('encrypted payload is not addressed to this identity')
  const ephemeralPub = await importXPublic(payload.ephemeral_pub)
  const privateKey = await importXPrivate(identity.enc_private_key)
  const secret = fromAb(
    await cryptoApi().subtle.deriveBits(
      { name: 'X25519', public: ephemeralPub } as DeriveBitsParams,
      privateKey,
      256,
    ),
  )
  try {
    const wrapKey = await deriveWrapKey(
      secret,
      identity,
      payload.ephemeral_pub,
      context.origin_node_id,
    )
    const contentKeyBytes = new Uint8Array(
      await cryptoApi().subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: ab(decodeBase64Url(recipient.wrap_nonce)),
          additionalData: ab(recipientWrapAad(context.event_id, recipient.node_id)),
        },
        wrapKey,
        ab(decodeBase64Url(recipient.wrapped_dek)),
      ),
    )
    const contentKey = await cryptoApi().subtle.importKey(
      'raw',
      ab(contentKeyBytes),
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    )
    contentKeyBytes.fill(0)
    const clear = await cryptoApi().subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: ab(decodeBase64Url(payload.nonce)),
        additionalData: ab(contentEncryptionAad(context)),
      },
      contentKey,
      ab(decodeBase64Url(payload.ciphertext)),
    )
    return fromAb(clear)
  } finally {
    secret.fill(0)
  }
}
export async function decryptEnvelopeForRecipient(
  payload: EncryptedPayload,
  identity: ImNodeIdentity,
  context: EnvelopeEncryptionContext,
): Promise<PeerEnvelope> {
  const clear = await decryptBytes(payload, identity, context)
  const envelope = validatePeerEnvelope(JSON.parse(decoder.decode(clear)))
  const expectedContext = getEnvelopeEncryptionContext(envelope)
  if (
    expectedContext.event_id !== context.event_id ||
    expectedContext.origin_node_id !== context.origin_node_id ||
    (expectedContext.room_id ?? '') !== (context.room_id ?? '')
  ) {
    throw new TypeError('encrypted envelope context does not match the signed envelope')
  }
  return envelope
}
export function stripRecipientsForBranch(
  payload: EncryptedPayload,
  localNodeId: string,
  branchNodeIds: readonly string[],
): EncryptedPayload {
  if (!isEncryptedPayload(payload)) throw new TypeError('invalid encrypted payload')
  if (!validNodeId(localNodeId) || !branchNodeIds.every(validNodeId))
    throw new TypeError('invalid branch node id')
  const branch = new Set(branchNodeIds)
  const recipients = payload.recipients.filter(
    (item) => item.node_id !== localNodeId && branch.has(item.node_id),
  )
  if (!recipients.length) throw new TypeError('branch has no downstream encryption recipients')
  return { ...payload, recipients: recipients.map((item) => ({ ...item })) }
}
export const encryptForRecipients = encryptEnvelopeForRecipients
export const decryptForRecipient = decryptEnvelopeForRecipient
export const stripRecipients = stripRecipientsForBranch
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
/* RFC 7914 scrypt: PBKDF2-HMAC-SHA256 + ROMix(BlockMix(Salsa20/8)). */
function readLE32(data: Uint8Array, offset: number): number {
  return (
    (data[offset]! |
      (data[offset + 1]! << 8) |
      (data[offset + 2]! << 16) |
      (data[offset + 3]! << 24)) >>>
    0
  )
}
function writeLE32(data: Uint8Array, offset: number, value: number): void {
  data.set(
    [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff],
    offset,
  )
}
function salsa208(block: Uint32Array): Uint32Array {
  const x = new Uint32Array(block)
  for (let i = 0; i < 8; i += 2) {
    x[4] = x[4]! ^ ((Math.imul((x[0]! + x[12]!) >>> 0, 1) << 7) | ((x[0]! + x[12]!) >>> 25))
    x[8] = x[8]! ^ ((Math.imul((x[4]! + x[0]!) >>> 0, 1) << 9) | ((x[4]! + x[0]!) >>> 23))
    x[12] = x[12]! ^ ((Math.imul((x[8]! + x[4]!) >>> 0, 1) << 13) | ((x[8]! + x[4]!) >>> 19))
    x[0] = x[0]! ^ ((Math.imul((x[12]! + x[8]!) >>> 0, 1) << 18) | ((x[12]! + x[8]!) >>> 14))
    x[9] = x[9]! ^ ((Math.imul((x[5]! + x[1]!) >>> 0, 1) << 7) | ((x[5]! + x[1]!) >>> 25))
    x[13] = x[13]! ^ ((Math.imul((x[9]! + x[5]!) >>> 0, 1) << 9) | ((x[9]! + x[5]!) >>> 23))
    x[1] = x[1]! ^ ((Math.imul((x[13]! + x[9]!) >>> 0, 1) << 13) | ((x[13]! + x[9]!) >>> 19))
    x[5] = x[5]! ^ ((Math.imul((x[1]! + x[13]!) >>> 0, 1) << 18) | ((x[1]! + x[13]!) >>> 14))
    x[14] = x[14]! ^ ((Math.imul((x[10]! + x[6]!) >>> 0, 1) << 7) | ((x[10]! + x[6]!) >>> 25))
    x[2] = x[2]! ^ ((Math.imul((x[14]! + x[10]!) >>> 0, 1) << 9) | ((x[14]! + x[10]!) >>> 23))
    x[6] = x[6]! ^ ((Math.imul((x[2]! + x[14]!) >>> 0, 1) << 13) | ((x[2]! + x[14]!) >>> 19))
    x[10] = x[10]! ^ ((Math.imul((x[6]! + x[2]!) >>> 0, 1) << 18) | ((x[6]! + x[2]!) >>> 14))
    x[3] = x[3]! ^ ((Math.imul((x[15]! + x[11]!) >>> 0, 1) << 7) | ((x[15]! + x[11]!) >>> 25))
    x[7] = x[7]! ^ ((Math.imul((x[3]! + x[15]!) >>> 0, 1) << 9) | ((x[3]! + x[15]!) >>> 23))
    x[11] = x[11]! ^ ((Math.imul((x[7]! + x[3]!) >>> 0, 1) << 13) | ((x[7]! + x[3]!) >>> 19))
    x[15] = x[15]! ^ ((Math.imul((x[11]! + x[7]!) >>> 0, 1) << 18) | ((x[11]! + x[7]!) >>> 14))
    x[1] = x[1]! ^ ((Math.imul((x[0]! + x[3]!) >>> 0, 1) << 7) | ((x[0]! + x[3]!) >>> 25))
    x[2] = x[2]! ^ ((Math.imul((x[1]! + x[0]!) >>> 0, 1) << 9) | ((x[1]! + x[0]!) >>> 23))
    x[3] = x[3]! ^ ((Math.imul((x[2]! + x[1]!) >>> 0, 1) << 13) | ((x[2]! + x[1]!) >>> 19))
    x[0] = x[0]! ^ ((Math.imul((x[3]! + x[2]!) >>> 0, 1) << 18) | ((x[3]! + x[2]!) >>> 14))
    x[6] = x[6]! ^ ((Math.imul((x[5]! + x[4]!) >>> 0, 1) << 7) | ((x[5]! + x[4]!) >>> 25))
    x[7] = x[7]! ^ ((Math.imul((x[6]! + x[5]!) >>> 0, 1) << 9) | ((x[6]! + x[5]!) >>> 23))
    x[4] = x[4]! ^ ((Math.imul((x[7]! + x[6]!) >>> 0, 1) << 13) | ((x[7]! + x[6]!) >>> 19))
    x[5] = x[5]! ^ ((Math.imul((x[4]! + x[7]!) >>> 0, 1) << 18) | ((x[4]! + x[7]!) >>> 14))
    x[11] = x[11]! ^ ((Math.imul((x[10]! + x[9]!) >>> 0, 1) << 7) | ((x[10]! + x[9]!) >>> 25))
    x[8] = x[8]! ^ ((Math.imul((x[11]! + x[10]!) >>> 0, 1) << 9) | ((x[11]! + x[10]!) >>> 23))
    x[9] = x[9]! ^ ((Math.imul((x[8]! + x[11]!) >>> 0, 1) << 13) | ((x[8]! + x[11]!) >>> 19))
    x[10] = x[10]! ^ ((Math.imul((x[9]! + x[8]!) >>> 0, 1) << 18) | ((x[9]! + x[8]!) >>> 14))
    x[12] = x[12]! ^ ((Math.imul((x[15]! + x[14]!) >>> 0, 1) << 7) | ((x[15]! + x[14]!) >>> 25))
    x[13] = x[13]! ^ ((Math.imul((x[12]! + x[15]!) >>> 0, 1) << 9) | ((x[12]! + x[15]!) >>> 23))
    x[14] = x[14]! ^ ((Math.imul((x[13]! + x[12]!) >>> 0, 1) << 13) | ((x[13]! + x[12]!) >>> 19))
    x[15] = x[15]! ^ ((Math.imul((x[14]! + x[13]!) >>> 0, 1) << 18) | ((x[14]! + x[13]!) >>> 14))
  }
  const out = new Uint32Array(16)
  for (let i = 0; i < 16; i += 1) out[i] = (x[i]! + block[i]!) >>> 0
  return out
}
function blockMix(input: Uint32Array, r: number): Uint32Array {
  const blocks = 2 * r
  let x: Uint32Array<ArrayBufferLike> = input.slice((blocks - 1) * 16, blocks * 16)
  const y = new Uint32Array(input.length)
  for (let i = 0; i < blocks; i += 1) {
    const mixed = new Uint32Array(16)
    for (let j = 0; j < 16; j += 1) mixed[j] = x[j]! ^ input[i * 16 + j]!
    x = salsa208(mixed)
    y.set(x, i * 16)
  }
  const output = new Uint32Array(input.length)
  for (let i = 0; i < r; i += 1) {
    output.set(y.subarray(i * 32, i * 32 + 16), i * 16)
    output.set(y.subarray((i * 2 + 1) * 16, (i * 2 + 2) * 16), (i + r) * 16)
  }
  return output
}
function integerify(value: Uint32Array, r: number): number {
  return value[(2 * r - 1) * 16]! >>> 0
}
async function scrypt(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  const subtle = cryptoApi().subtle
  const passwordBytes = encoder.encode(passphrase)
  const material = await subtle.importKey('raw', ab(passwordBytes), 'PBKDF2', false, ['deriveBits'])
  const initial = fromAb(
    await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: ab(salt), iterations: 1 },
      material,
      128 * IDENTITY_SCRYPT.r * 8,
    ),
  )
  const words = new Uint32Array(initial.length / 4)
  for (let i = 0; i < words.length; i += 1) words[i] = readLE32(initial, i * 4)
  const blockWords = words.length
  const v = new Uint32Array(IDENTITY_SCRYPT.n * blockWords)
  let x: Uint32Array<ArrayBufferLike> = words
  for (let i = 0; i < IDENTITY_SCRYPT.n; i += 1) {
    v.set(x, i * blockWords)
    x = blockMix(x, IDENTITY_SCRYPT.r)
  }
  for (let i = 0; i < IDENTITY_SCRYPT.n; i += 1) {
    const j = integerify(x, IDENTITY_SCRYPT.r) & (IDENTITY_SCRYPT.n - 1)
    const start = j * blockWords
    for (let k = 0; k < blockWords; k += 1) x[k] = x[k]! ^ v[start + k]!
    x = blockMix(x, IDENTITY_SCRYPT.r)
  }
  const mixed = new Uint8Array(x.length * 4)
  for (let i = 0; i < x.length; i += 1) writeLE32(mixed, i * 4, x[i]!)
  const finalMaterial = await subtle.importKey('raw', ab(passwordBytes), 'PBKDF2', false, [
    'deriveBits',
  ])
  return fromAb(
    await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: ab(mixed), iterations: 1 },
      finalMaterial,
      256,
    ),
  )
}

export async function deriveIdentityExportKey(
  passphrase: string,
  salt: Uint8Array,
): Promise<Uint8Array> {
  if (!nonEmpty(passphrase)) throw new TypeError('a non-empty passphrase is required')
  if (!(salt instanceof Uint8Array) || salt.length !== 16)
    throw new TypeError('identity salt must be 16 bytes')
  return await scrypt(passphrase, salt)
}

export async function exportEncryptedIdentity(
  identity: ImNodeIdentity,
  passphrase: string,
): Promise<string> {
  if (!nonEmpty(passphrase)) throw new TypeError('a non-empty passphrase is required')
  const validatedIdentity = await validatePrivateIdentity(identity)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const keyMaterial = await deriveIdentityExportKey(passphrase, salt)
  const key = await cryptoApi().subtle.importKey(
    'raw',
    ab(keyMaterial),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )
  keyMaterial.fill(0)
  const plaintext = encoder.encode(canonicalJson(validatedIdentity))
  const aad = encoder.encode('im-identity-bundle-v1')
  const ciphertext = await cryptoApi().subtle.encrypt(
    { name: 'AES-GCM', iv: ab(iv), additionalData: ab(aad) },
    key,
    ab(plaintext),
  )
  plaintext.fill(0)
  const outer = JSON.stringify({
    version: 1,
    kdf: 'scrypt',
    scrypt: IDENTITY_SCRYPT,
    cipher: 'AES-256-GCM',
    salt: encodeBase64Url(salt),
    iv: encodeBase64Url(iv),
    ciphertext: encodeBase64Url(fromAb(ciphertext)),
  })
  return IDENTITY_PREFIX + encodeBase64Url(encoder.encode(outer))
}
export async function importEncryptedIdentity(
  bundle: string,
  passphrase: string,
): Promise<EncryptedIdentityBundle> {
  if (!nonEmpty(passphrase)) throw new TypeError('a non-empty passphrase is required')
  if (!string(bundle) || !bundle.startsWith(IDENTITY_PREFIX))
    throw new TypeError('invalid encrypted identity bundle')
  let outer: Record<string, unknown> | null
  try {
    outer = record(
      JSON.parse(decoder.decode(decodeBase64Url(bundle.slice(IDENTITY_PREFIX.length)))),
    )
  } catch (error) {
    throw new TypeError('invalid encrypted identity bundle', { cause: error })
  }
  const params = record(outer?.['scrypt'])
  if (
    !outer ||
    outer['version'] !== 1 ||
    outer['kdf'] !== 'scrypt' ||
    outer['cipher'] !== 'AES-256-GCM' ||
    !params ||
    params['n'] !== IDENTITY_SCRYPT.n ||
    params['r'] !== IDENTITY_SCRYPT.r ||
    params['p'] !== IDENTITY_SCRYPT.p ||
    !string(outer['salt']) ||
    !string(outer['iv']) ||
    !string(outer['ciphertext'])
  )
    throw new TypeError('unsupported encrypted identity bundle')
  try {
    const salt = decodeBase64Url(outer['salt'])
    const iv = decodeBase64Url(outer['iv'])
    if (salt.length !== 16 || iv.length !== 12) throw new TypeError('invalid salt or nonce')
    const keyMaterial = await deriveIdentityExportKey(passphrase, salt)
    const key = await cryptoApi().subtle.importKey(
      'raw',
      ab(keyMaterial),
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    )
    keyMaterial.fill(0)
    const clear = await cryptoApi().subtle.decrypt(
      { name: 'AES-GCM', iv: ab(iv), additionalData: encoder.encode('im-identity-bundle-v1') },
      key,
      ab(decodeBase64Url(outer['ciphertext'])),
    )
    const raw = record(JSON.parse(decoder.decode(clear)))
    if (!raw || !string(raw['private_key']) || !string(raw['enc_private_key']))
      throw new TypeError('invalid decrypted identity')
    const identity = await validatePrivateIdentity(raw)
    return identity
  } catch (error) {
    throw new TypeError('identity decryption failed or passphrase incorrect', { cause: error })
  }
}

export interface EncryptAttachmentChunksOptions {
  filename?: string
  mediaType?: string
  chunkSize?: number
}
function attachmentChunkAad(index: number): Uint8Array {
  return encoder.encode(canonicalJson({ chunk_index: index }))
}
/**
 * Utility hash choices are local only: `sha256` covers plaintext bytes and
 * `chunk_sha256` covers each encrypted chunk. The protocol does not define
 * either hash's input or encoding.
 */
export async function encryptAttachmentChunks(
  data: Uint8Array,
  options: EncryptAttachmentChunksOptions = {},
): Promise<EncryptedAttachmentTransfer> {
  if (!(data instanceof Uint8Array)) throw new TypeError('attachment data must be Uint8Array')
  const maxPlaintextChunk = ATTACHMENT_CHUNK_BYTES - 16
  const chunkSize = options.chunkSize ?? maxPlaintextChunk
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > maxPlaintextChunk) {
    throw new RangeError('encrypted attachment chunks cannot exceed 10 MiB')
  }
  const filename = options.filename ?? 'attachment'
  const mediaType = options.mediaType ?? 'application/octet-stream'
  if (!nonEmpty(filename) || !nonEmpty(mediaType))
    throw new TypeError('attachment metadata is required')
  const fileKeyBytes = randomBytes(32)
  const fileKey = encodeBase64Url(fileKeyBytes)
  const key = await cryptoApi().subtle.importKey(
    'raw',
    ab(fileKeyBytes),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )
  const chunkCount = Math.max(1, Math.ceil(data.length / chunkSize))
  const descriptors: EncryptedAttachmentChunk[] = []
  const encryptedChunks: EncryptedAttachmentTransferChunk[] = []
  try {
    for (let index = 0; index < chunkCount; index += 1) {
      const part = data.slice(index * chunkSize, Math.min((index + 1) * chunkSize, data.length))
      const nonce = randomBytes(12)
      const ciphertext = fromAb(
        await cryptoApi().subtle.encrypt(
          { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(attachmentChunkAad(index)) },
          key,
          ab(part),
        ),
      )
      if (ciphertext.length > ATTACHMENT_CHUNK_BYTES)
        throw new RangeError('encrypted attachment chunk exceeds 10 MiB')
      const chunkHash = await sha256Hex(ciphertext)
      descriptors.push({ chunk_sha256: chunkHash })
      encryptedChunks.push({
        chunk_index: index,
        nonce: encodeBase64Url(nonce),
        ciphertext: encodeBase64Url(ciphertext),
        chunk_sha256: chunkHash,
      })
    }
    return {
      manifest: {
        file_key: fileKey,
        chunks: descriptors,
        sha256: await sha256Hex(data),
        size: data.length,
        filename,
        media_type: mediaType,
      },
      encrypted_chunks: encryptedChunks,
    }
  } finally {
    fileKeyBytes.fill(0)
  }
}
export async function decryptAttachmentChunks(
  transfer: EncryptedAttachmentTransfer,
): Promise<Uint8Array> {
  if (!isEncryptedAttachmentTransfer(transfer))
    throw new TypeError('invalid encrypted attachment transfer')
  const keyBytes = decodeBase64Url(transfer.manifest.file_key)
  if (keyBytes.length !== 32) throw new TypeError('invalid attachment file key')
  const key = await cryptoApi().subtle.importKey('raw', ab(keyBytes), { name: 'AES-GCM' }, false, [
    'decrypt',
  ])
  keyBytes.fill(0)
  const parts: Uint8Array[] = []
  let total = 0
  for (let index = 0; index < transfer.encrypted_chunks.length; index += 1) {
    const chunk = transfer.encrypted_chunks[index]!
    const ciphertext = decodeBase64Url(chunk.ciphertext)
    const expectedHash = transfer.manifest.chunks[index]!.chunk_sha256
    if (chunk.chunk_sha256 !== expectedHash || (await sha256Hex(ciphertext)) !== expectedHash) {
      throw new TypeError('encrypted attachment chunk hash mismatch')
    }
    const nonce = decodeBase64Url(chunk.nonce)
    const plaintext = fromAb(
      await cryptoApi().subtle.decrypt(
        { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(attachmentChunkAad(index)) },
        key,
        ab(ciphertext),
      ),
    )
    if (plaintext.length > ATTACHMENT_CHUNK_BYTES - 16)
      throw new TypeError('attachment chunk is too large')
    parts.push(plaintext)
    total += plaintext.length
  }
  if (total !== transfer.manifest.size) throw new TypeError('attachment length mismatch')
  const plaintext = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    plaintext.set(part, offset)
    offset += part.length
  }
  if ((await sha256Hex(plaintext)) !== transfer.manifest.sha256)
    throw new TypeError('attachment hash mismatch')
  return plaintext
}
export function isEncryptedAttachment(value: unknown): value is EncryptedAttachment {
  const item = record(value)
  if (
    !item ||
    !nonEmpty(item['file_key']) ||
    !validInteger(item['size']) ||
    !nonEmpty(item['filename']) ||
    !nonEmpty(item['media_type']) ||
    !nonEmpty(item['sha256']) ||
    !Array.isArray(item['chunks']) ||
    item['chunks'].length < 1
  )
    return false
  return item['chunks'].every((candidate) => {
    const chunk = record(candidate)
    return Boolean(chunk && nonEmpty(chunk['chunk_sha256']))
  })
}
export function isEncryptedAttachmentTransfer(
  value: unknown,
): value is EncryptedAttachmentTransfer {
  const item = record(value)
  if (
    !item ||
    !isEncryptedAttachment(item['manifest']) ||
    !Array.isArray(item['encrypted_chunks']) ||
    item['encrypted_chunks'].length !== (item['manifest'] as EncryptedAttachment).chunks.length
  )
    return false
  try {
    return item['encrypted_chunks'].every((candidate, index) => {
      const chunk = record(candidate)
      if (
        !chunk ||
        chunk['chunk_index'] !== index ||
        !nonEmpty(chunk['chunk_sha256']) ||
        !nonEmpty(chunk['nonce']) ||
        !nonEmpty(chunk['ciphertext'])
      )
        return false
      const nonce = decodeBase64Url(chunk['nonce'])
      const ciphertext = decodeBase64Url(chunk['ciphertext'])
      return (
        nonce.length === 12 &&
        ciphertext.length >= 16 &&
        ciphertext.length <= ATTACHMENT_CHUNK_BYTES
      )
    })
  } catch {
    return false
  }
}
const PEER_ADDRESS_ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.@/:-]{0,127}$/
const ADDRESS_ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.@/-]{0,127}$/
function validateAddress(address: ImAddress): void {
  switch (address.kind) {
    case 'node':
    case 'peer':
      if (!validNodeId(address.node_id)) throw new TypeError('invalid im node id')
      if (address.kind === 'peer' && !PEER_ADDRESS_ACTOR.test(address.actor))
        throw new TypeError('invalid peer actor')
      break
    case 'room':
      if (
        !validRoomId(address.room_id) ||
        (address.host_node_id !== undefined && !validNodeId(address.host_node_id))
      ) {
        throw new TypeError('invalid room address')
      }
      break
    case 'space':
      if (!validRoomId(address.space_id) || !validNodeId(address.host_node_id))
        throw new TypeError('invalid space address')
      break
    case 'invite':
      if (!nonEmpty(address.invite_id) || address.invite_id.includes(':'))
        throw new TypeError('invalid invite address')
      break
    case 'room_dm': {
      if (!validRoomId(address.room_id) || !validNodeId(address.host_node_id))
        throw new TypeError('invalid room DM address')
      if ('participants' in address) {
        const [first, second] = address.participants
        if (
          address.participants.length !== 2 ||
          !address.participants.every(
            ({ node_id, actor }) => validNodeId(node_id) && validRoomActor(actor),
          ) ||
          (first.node_id === second.node_id && first.actor === second.actor)
        )
          throw new TypeError('invalid room DM participants')
      } else if (
        address.actors.length !== 2 ||
        !address.actors.every((actor) => ADDRESS_ACTOR.test(actor))
      ) {
        throw new TypeError('invalid room DM address')
      }
      break
    }
    case 'control':
      break
  }
}
/** Format peer addresses and the local `node:`/`im:control` extensions. */
export function formatImAddress(address: ImAddress): string {
  validateAddress(address)
  switch (address.kind) {
    case 'node':
      return `node:${address.node_id}`
    case 'peer':
      return `peer:${address.node_id}:${address.actor}`
    case 'room':
      return `room:${address.room_id}${address.host_node_id ? `@${address.host_node_id}` : ''}`
    case 'space':
      return `space:${address.space_id}@${address.host_node_id}`
    case 'invite':
      return `invite:${address.invite_id}`
    case 'room_dm': {
      const prefix = `room_dm:${address.room_id}@${address.host_node_id}`
      if ('participants' in address) {
        const sides = address.participants
          .map(({ node_id, actor }) => `${node_id}:${encodeURIComponent(actor)}`)
          .sort()
        return `${prefix}:${sides.join(':')}`
      }
      return `${prefix}:${address.actors[0]}:${address.actors[1]}`
    }
    case 'control':
      return 'im:control'
  }
}
export function parseImAddress(value: string): ImAddress {
  if (!string(value)) throw new TypeError('invalid im address')
  if (value === 'im:control') return { kind: 'control' }
  if (value.startsWith('peer:')) {
    const actorStart = value.indexOf(':', 'peer:'.length)
    if (actorStart < 0) throw new TypeError('invalid peer address')
    const address: ImAddress = {
      kind: 'peer',
      node_id: value.slice('peer:'.length, actorStart),
      actor: value.slice(actorStart + 1),
    }
    validateAddress(address)
    return address
  }
  if (value.startsWith('node:')) {
    const node_id = value.slice('node:'.length)
    if (!validNodeId(node_id)) throw new TypeError('invalid node address')
    return { kind: 'node', node_id }
  }
  if (value.startsWith('room_dm:')) {
    const [scope, ...parts] = value.slice('room_dm:'.length).split(':')
    const [room_id, host_node_id, ...extra] = scope!.split('@')
    if (extra.length || !validRoomId(room_id) || !validNodeId(host_node_id))
      throw new TypeError('invalid room DM address')
    if (parts.length === 2) {
      const actors = parts as [string, string]
      if (actors.every((actor) => ADDRESS_ACTOR.test(actor)))
        return { kind: 'room_dm', room_id, host_node_id, actors }
    }
    if (parts.length === 4) {
      const [firstNode, firstActor, secondNode, secondActor] = parts as [
        string,
        string,
        string,
        string,
      ]
      // Percent encoding keeps Actor delimiters (including `sprite:`) out of the grammar.
      const decodeActor = (encoded: string) => {
        if (encoded.length > 128 * 9) throw new TypeError('invalid room DM participant')
        const actor = decodeURIComponent(encoded)
        if (encodeURIComponent(actor) !== encoded)
          throw new TypeError('invalid room DM participant')
        return actor
      }
      const address: ImAddress = {
        kind: 'room_dm',
        room_id,
        host_node_id,
        participants: [
          { node_id: firstNode, actor: decodeActor(firstActor) },
          { node_id: secondNode, actor: decodeActor(secondActor) },
        ],
      }
      validateAddress(address)
      return address
    }
    throw new TypeError('invalid room DM address')
  }
  if (value.startsWith('room:')) {
    const match = /^room:([a-z0-9][a-z0-9_-]{0,47})(?:@(im_[A-Za-z0-9_-]{12}))?$/.exec(value)
    if (!match) throw new TypeError('invalid room address')
    return { kind: 'room', room_id: match[1]!, ...(match[2] ? { host_node_id: match[2] } : {}) }
  }
  if (value.startsWith('space:')) {
    const match = /^space:([a-z0-9][a-z0-9_-]{0,47})@(im_[A-Za-z0-9_-]{12})$/.exec(value)
    if (!match) throw new TypeError('invalid space address')
    return { kind: 'space', space_id: match[1]!, host_node_id: match[2]! }
  }
  if (value.startsWith('invite:')) {
    const invite_id = value.slice('invite:'.length)
    const address: ImAddress = { kind: 'invite', invite_id }
    validateAddress(address)
    return address
  }
  throw new TypeError('unsupported im address scheme')
}
export function isImAddress(value: unknown): value is string {
  try {
    if (!string(value)) return false
    parseImAddress(value)
    return true
  } catch {
    return false
  }
}
export const buildImAddress = formatImAddress
export const parseImUri = parseImAddress
export async function buildImA2aAgentCard(input: {
  identity: ImNodeIdentityPublic
  name: string
  description?: string
  version?: string
  url?: string
}): Promise<A2aAgentCard> {
  const identity = await validateImNodeIdentityPublic(input.identity)
  const params: ImA2aPeerExtensionParams = { ...identity }
  return {
    name: nonEmpty(input.name) ? input.name.trim() : 'IM peer',
    description: input.description?.trim() ?? '',
    version: input.version?.trim() || '0.0.0',
    url: input.url?.trim() ?? '',
    protocolVersion: IM_A2A_PROTOCOL_VERSION,
    defaultInputModes: ['text'],
    defaultOutputModes: ['text'],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: IM_A2A_PEER_EXTENSION_URI,
          description: 'IM protocol peer identity and capabilities.',
          required: false,
          params: params as unknown as Record<string, unknown>,
        },
      ],
    },
    skills: [],
  }
}
export async function extractImA2aPeerExtension(
  card: unknown,
): Promise<ImA2aPeerExtensionParams | null> {
  const capabilities = record(record(card)?.['capabilities'])
  const extensions = capabilities?.['extensions']
  if (!Array.isArray(extensions)) return null
  for (const entry of extensions) {
    const extension = record(entry)
    if (extension?.['uri'] !== IM_A2A_PEER_EXTENSION_URI) continue
    const params = record(extension['params'])
    if (!params || !validPublicIdentity(params)) throw new TypeError('invalid A2A peer extension')
    return await validateImNodeIdentityPublic(params)
  }
  return null
}
export async function encodePairingBundle(
  card: A2aAgentCard,
  options: { note?: string } = {},
): Promise<string> {
  if (!record(card) || !nonEmpty(card.name)) throw new TypeError('invalid A2A card')
  return (
    IM_PAIRING_BUNDLE_PREFIX +
    encodeBase64Url(
      encoder.encode(
        JSON.stringify({ card, ...(options.note?.trim() ? { note: options.note.trim() } : {}) }),
      ),
    )
  )
}
export async function decodePairingBundle(value: string): Promise<DecodedPairingBundle> {
  const text = value.trim()
  if (!text) throw new TypeError('pairing bundle is empty')
  let parsed: Record<string, unknown> | null
  try {
    const decoded = text.startsWith(IM_PAIRING_BUNDLE_PREFIX)
      ? JSON.parse(decoder.decode(decodeBase64Url(text.slice(IM_PAIRING_BUNDLE_PREFIX.length))))
      : JSON.parse(text)
    parsed = record(decoded)
  } catch (error) {
    throw new TypeError('invalid pairing bundle', { cause: error })
  }
  if (!parsed) throw new TypeError('invalid pairing bundle')
  const cardValue = record(parsed['card']) ?? parsed
  if (!nonEmpty(cardValue['name'])) throw new TypeError('invalid A2A card')
  const card = cardValue as unknown as A2aAgentCard
  const peerExtension = await extractImA2aPeerExtension(card)
  return {
    card,
    peerExtension,
    ...(string(parsed['note']) && parsed['note'].trim() ? { note: parsed['note'].trim() } : {}),
  }
}
export const encodeImPairingBundle = encodePairingBundle
export const decodeImPairingBundle = decodePairingBundle
async function signHostDocument(
  domain: string,
  fields: unknown,
  host: ImNodeIdentity,
): Promise<string> {
  await validatePrivateIdentity(host)
  const signed = await cryptoApi().subtle.sign(
    { name: 'Ed25519' },
    await importEdPrivate(host.private_key),
    ab(encoder.encode(`${domain}\n${canonicalJson(fields)}`)),
  )
  return encodeBase64Url(fromAb(signed))
}

async function verifyHostDocument(
  domain: string,
  fields: unknown,
  signature: string,
  host: ImNodeIdentityPublic,
): Promise<boolean> {
  const trusted = await validateImNodeIdentityPublic(host)
  return cryptoApi().subtle.verify(
    { name: 'Ed25519' },
    await importEdPublic(trusted.public_key),
    ab(decodeBase64Url(signature)),
    ab(encoder.encode(`${domain}\n${canonicalJson(fields)}`)),
  )
}

const INVITE_DOMAIN = 'im-proto-invite-v1'
const MIGRATION_DOMAIN = 'im-proto-migration-v1'

export async function signInviteTicket(
  draft: Omit<SignedInviteTicket, 'host_signature'>,
  host: ImNodeIdentity,
): Promise<SignedInviteTicket> {
  if (draft.host.node_id !== host.node_id) throw new TypeError('invite host identity mismatch')
  const fields = { ...draft, host: await validateImNodeIdentityPublic(draft.host) }
  const ticket = { ...fields, host_signature: await signHostDocument(INVITE_DOMAIN, fields, host) }
  if (!validateInviteTicket(ticket)) throw new TypeError('invalid invite ticket')
  return ticket
}

export async function verifyInviteTicket(value: unknown, nowMs = Date.now()): Promise<boolean> {
  try {
    if (!validateInviteTicket(value) || !Number.isFinite(nowMs)) return false
    if (
      Date.parse(value.expires_at) <= nowMs ||
      Date.parse(value.issued_at) > nowMs + MAX_HOP_SKEW_MS
    )
      return false
    const { host_signature, ...fields } = value
    return await verifyHostDocument(INVITE_DOMAIN, fields, host_signature, fields.host)
  } catch {
    return false
  }
}

export async function signMigrationNotice(
  draft: Omit<PeerMigrationNotice, 'old_host_signature'>,
  oldHost: ImNodeIdentity,
): Promise<PeerMigrationNotice> {
  if (draft.old_host_node_id !== oldHost.node_id) throw new TypeError('migration signer mismatch')
  const fields = { ...draft, new_host: await validateImNodeIdentityPublic(draft.new_host) }
  const notice = {
    ...fields,
    old_host_signature: await signHostDocument(MIGRATION_DOMAIN, fields, oldHost),
  }
  if (!validateMigrationNotice(notice)) throw new TypeError('invalid migration notice')
  return notice
}

export async function verifyMigrationNotice(
  value: unknown,
  trustedOldHost: ImNodeIdentityPublic,
): Promise<boolean> {
  try {
    if (!validateMigrationNotice(value) || value.old_host_node_id !== trustedOldHost.node_id)
      return false
    await validateImNodeIdentityPublic(value.new_host)
    const { old_host_signature, ...fields } = value
    return await verifyHostDocument(MIGRATION_DOMAIN, fields, old_host_signature, trustedOldHost)
  } catch {
    return false
  }
}

export function isSignedInviteTicket(value: unknown): value is SignedInviteTicket {
  return validateInviteTicket(value)
}
export function isSignedMigrationNotice(value: unknown): value is PeerMigrationNotice {
  return validateMigrationNotice(value)
}
