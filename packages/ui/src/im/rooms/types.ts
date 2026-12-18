/** Structural view models for the room views; hosts pass their protocol DTOs here. */
import type { ReactNode } from 'react'

export type RoomData = Record<string, unknown>
export type RoomKind = 'group' | 'channel' | 'voice' | 'space'
export type MemberRole = 'owner' | 'admin' | 'member'

export interface ActorMember {
  member_id: string
  actor: string
  node_id: string
  role: MemberRole
  tag_ids: string[]
  history_visible_from_seq: number
  last_read_seq: number
  room_dm_key_available?: boolean
}

export interface RoomMessage extends RoomData {
  message_id: string
  client_msg_id: string
  seq: number
  speaker_actor: string
  speaker_node_id: string
  speaker_name: string
  content: string
  created_at: string
  mentions: string[]
  mention_all: boolean
  attachments: unknown[]
  reply_to_id?: string | null
  thread_root_id?: string | null
  extra?: RoomData
  edit_version: number
  recalled_at?: string
  recalled_by?: string
  reactions: Array<{ emoji: string; member_id: string }>
}

export interface SpaceChild {
  room_id: string
  host_node_id: string
  name: string
  kind: Exclude<RoomKind, 'space'>
  access_tags: string[]
  tag_match_mode: 'any' | 'all'
  order: number
  updated_at?: number
}

export interface RoomTag {
  tag_id: string
  name: string
  color?: string
  description?: string
}

export interface RoomExtension {
  slot_key: string
  write_policy: 'members' | 'admins_only' | 'owner_only'
  schema_version: number
  max_bytes: number
  entries: Record<
    string,
    { data: unknown; version: number; created_by: string; updated_by: string; updated_at: string }
  >
}

export interface RoomPolicies {
  members_visible: boolean
  allow_member_dm: boolean
  read_receipts_enabled: boolean
  post_policy: 'all' | 'admins_only'
  invite_policy: 'all_members' | 'admins_only' | 'opt_in'
  allow_comments: boolean
  allow_multi_hop: boolean
  slow_mode_seconds: number
  voice_speak_policy: 'all' | 'admins_only' | 'request_to_speak'
  max_attachment_bytes: number
  rate_limit?: { window_seconds: number; per_member: number; per_room: number }
}

export interface RoomInfo extends RoomPolicies {
  room_id: string
  host_node_id: string
  name: string
  kind: RoomKind
  owner_member_id: string
  description?: string
  avatar?: string
  announcement?: { content: string; version: number; updated_by: string; updated_at: string }
  announcement_version: number
  extensions: Record<string, RoomExtension>
  parent_space?: { room_id: string; host_node_id: string }
  tags: RoomTag[]
  members: ActorMember[]
  latest_seq: number
  latest_event_seq: number
  room_state_version: number
  updated_at: number
}

export interface PeerRoomMigrationRejection {
  migration_signature: string
  migration_version: number
  new_room_id: string
  new_host_node_id: string
  error_code: 'migration_destination_conflict'
  rejected_at: number
}

export interface RoomView extends RoomInfo {
  migration_rejection?: PeerRoomMigrationRejection
  eviction_at?: number
  archived?: true
  space_access_expires_at?: number
  actor: string
  role: MemberRole
  member_count: number
  history_visible_from_seq: number
  self_tag_ids: string[]
  visible_rooms: SpaceChild[]
  messages: RoomMessage[]
  reachable: boolean
  sync_after_seq: number
  sync_after_event_seq: number
}

export interface SignedInviteTicket {
  invite_id: string
  room_id: string
  room_name: string
  room_kind: RoomKind
  host: { node_id: string }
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

export interface RoomInvite {
  ticket: SignedInviteTicket
  actor: string
  inviter_note?: string
  status: 'pending' | 'pending_join' | 'joined' | 'declined' | 'expired' | 'revoked' | 'rejected'
  autoJoined: boolean
}

export type RoomKey = string
export type RoomTranslate = (key: string, args?: Record<string, string | number>) => string
export type RoomCall = <T>(method: string, payload: unknown, signal: AbortSignal) => Promise<T>

export type InboxRow = {
  id: string
  type: string
  room_id?: string
  host_node_id?: string
  timestamp: number | string
  read?: boolean
  details?: Record<string, unknown>
}

export type RoomTarget = { roomId: string; hostNodeId: string }
export type RoomPeer = {
  nodeId: string
  name: string
  actors: readonly string[]
  canHost?: boolean
}

export type AttachmentRef = {
  attachmentId: string
  filename: string
  size: number
  mime: string
}

export type RoomTagView = RoomView['tags'][number]
export type RoomOutcome = {
  status?: string
  error_code?: string
  result?: Record<string, unknown>
  [key: string]: unknown
}

export type MigrationAttempt = {
  nodeId: string
  roomId: string
  status?: 'queued' | 'requested' | 'migrated' | 'conflict'
}

export type RoomAction = (
  action: string,
  params?: Record<string, unknown>,
) => Promise<RoomOutcome | undefined>

export type FormatDate = (value: string | number) => string

export interface RoomsPanelProps {
  call: RoomCall
  t: RoomTranslate
  peers: readonly RoomPeer[]
  localActor: { nodeId: string; actorId: string }
  locale: string
  renderVoice?: (
    props: RoomTarget & {
      memberId: string
      canSpeak: boolean
      membershipNotice?: string
      /** The room page gives the voice surface more room than its default frame. */
      placement?: 'room'
      textOverlay?: {
        hidden: boolean
        messages: readonly { id: string; seq: number; author: string; text: string }[]
        openText: () => void
        closeText: () => void
      }
    },
  ) => ReactNode
  renderAttachments?: (
    props: RoomTarget & { seq: number; attachments: AttachmentRef[] },
  ) => ReactNode
  uploadAttachment?: (
    props: RoomTarget & { file: File; signal: AbortSignal },
  ) => Promise<{ attachmentId: string }>
}

export type AcknowledgeInbox = (ids: readonly string[], signal: AbortSignal) => Promise<RoomOutcome>

export interface HumanImMessage {
  id: string
  peerNodeId: string
  actorId: string
  direction: 'inbound' | 'outbound'
  text: string
  timestamp: string
  status: 'received' | 'queued' | 'sent' | 'failed'
}

export function migrationTargets(
  host: string,
  localNode: string,
  peers: readonly RoomPeer[],
  localLabel: string,
): RoomPeer[] {
  const candidates = peers.filter(
    (peer) => peer.canHost && peer.nodeId !== host && peer.nodeId !== localNode,
  )
  if (host !== localNode) candidates.unshift({ nodeId: localNode, name: localLabel, actors: [] })
  return candidates
}

export function targetOf(room: RoomView | SpaceChild): RoomTarget {
  return { roomId: room.room_id, hostNodeId: room.host_node_id }
}

export function keyOf(room: RoomView | SpaceChild) {
  return `${room.host_node_id}/${room.room_id}`
}

export const KINDS = ['group', 'channel', 'voice', 'space'] as const

export function matchesTags(room: SpaceChild, tagIds: readonly string[]) {
  if (!room.access_tags.length) return true
  return room.tag_match_mode === 'all'
    ? room.access_tags.every((tag) => tagIds.includes(tag))
    : room.access_tags.some((tag) => tagIds.includes(tag))
}

export function localizedOutcome(t: RoomTranslate, result: RoomOutcome | undefined) {
  if (!result) return undefined
  if (result.status === 'pending' || result.status === 'pending_join' || result.status === 'queued')
    return t('rooms.pending')
  if (
    result.status !== 'rejected' &&
    result.status !== 'expired' &&
    result.status !== 'failed' &&
    result.status !== 'revoked' &&
    !result.error_code
  )
    return t('rooms.saved')
  switch (result.error_code) {
    case 'forbidden':
      return t('rooms.err.forbidden')
    case 'not_room_member':
      return t('rooms.err.membership')
    case 'slow_mode':
      return t('rooms.err.slow')
    case 'rate_limited':
      return t('rooms.err.rate')
    case 'transfer_owner_first':
      return t('rooms.err.transfer')
    case 'invite_expired':
      return t('rooms.err.expired')
    case 'upstream_unreachable':
      return t('rooms.err.unreachable')
    case 'migration_requires_space_topology':
      return t('rooms.err.migrationTopology')
    case 'untrusted_migration_host':
      return t('rooms.err.migrationHost')
    case 'migration_destination_conflict':
      return t('rooms.err.migrationConflict')
    case 'migration_pending':
      return t('rooms.settings.migrateRequested')
    case 'room_archived':
      return t('rooms.eviction.archived')
    case 'invalid_reference':
      return t('rooms.err.reference')
    default:
      return t('rooms.err.failed')
  }
}

export function succeeded(result: RoomOutcome | undefined) {
  return Boolean(
    result &&
    !result.error_code &&
    !['rejected', 'expired', 'failed', 'revoked'].includes(result.status ?? ''),
  )
}

export function projectAttachments(values: readonly unknown[]): AttachmentRef[] {
  return values.flatMap((value) => {
    if (!value || typeof value !== 'object') return []
    const manifest = value as Record<string, unknown>
    const attachmentId = manifest.attachment_id ?? manifest.attachmentId
    const mime = manifest.media_type ?? manifest.mime
    const { filename, size } = manifest
    if (
      typeof attachmentId !== 'string' ||
      typeof filename !== 'string' ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof mime !== 'string'
    )
      return []
    return [{ attachmentId, filename, size, mime }]
  })
}
