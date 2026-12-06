import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from '../jsonPersistence.js'
import { getLogger } from '../logger.js'
import type { ConnectionSummary } from '../tools/communicateTools.js'
import type {
  MailboxCursor,
  MailboxMessage,
  MailboxSearchQuery,
  MailboxStore,
} from '../attention/mailbox.js'
import type { AttentionRouter } from '../attention/router.js'
import type { AttentionMode, AttentionRoute } from '../attention/types.js'
import type { AnalyticsStore } from '../analytics/analyticsStore.js'
import type { RoomAttachmentRecord, RoomAttachmentStore } from './attachmentStore.js'
const log = getLogger('core.rooms')

export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/
const MEMBER_ID_PATTERN = /^[^\s@]{1,64}(?:@[A-Za-z0-9._-]{1,64})?$/
const BOARD_ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export type RoomMemberKind = 'user' | 'main' | 'sprite' | 'local_agent' | 'peer'
export type RoomDefaultUnmentionedPolicy = 'main_only' | 'member_modes'
export type RoomMemberAttentionMode = AttentionMode | 'mention_only'
export type RoomMemberRole = 'owner' | 'admin' | 'member'
export type RoomKind = 'group' | 'channel' | 'space'
export type RoomChannelPostPolicy = 'all' | 'admins_only'
export type RoomHistoryMode = 'since_joined' | 'recent_20' | 'all'
export type RoomMemberStatus = 'active' | 'left' | 'kicked'
export type RoomAnalyticsVisibility = 'owner_only' | 'admins'
export type RoomBoardItemStatus = null | 'todo' | 'in_progress' | 'done'

export const DEFAULT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024 * 1024
export const DEFAULT_MAX_ROOM_STORAGE_BYTES = 10 * 1024 * 1024 * 1024

export interface RoomAnnouncement {
  content: string
  updated_by: string
  updated_by_name: string
  updated_at: string
  version: number
}

export interface RoomBoardItem {
  id: string
  title: string
  content: string
  status: RoomBoardItemStatus
  assignee_id?: string
  pinned_message_id?: string
  created_by: string
  created_at: string
  updated_at: string
}

export interface RoomOperationDescriptor {
  id: string
  summary: string
  params_schema: Record<string, unknown>
  guide: string
}

export interface RoomOperationsSnapshot {
  protocol_version: number
  room_id: string
  room_kind: RoomKind
  caller_id: string
  caller_role: RoomMemberRole
  operations: RoomOperationDescriptor[]
  /** Present only for a migrated room; every operation list is empty. */
  migrated_to?: RoomMigrationTombstone | null
}

/** A source→target endpoint rewrite used when a host moves to a new address. */
export interface EndpointAddressMapping {
  from: string
  to: string
}

/** Read-only redirect installed on the old host after a room migration. */
export interface RoomMigrationTombstone {
  new_host_node_id: string
  new_host_name?: string
  new_host_endpoints: string[]
  new_room_id: string
  address_mappings?: EndpointAddressMapping[]
  migrated_at: string
  migrated_by: string
  reason?: string
}

export const ROOM_SNAPSHOT_VERSION = 1

/** Portable, host-to-host room migration payload. */
export interface RoomSnapshot {
  snapshot_version: number
  exported_at: string
  source_host_node_id: string | null
  room: RoomRecord
  messages: MailboxMessage[]
  cursors: MailboxCursor[]
  attachments: RoomAttachmentRecord[]
}

/** Raised by every room mutation while the room is a migration tombstone. */
export class RoomMigratedError extends Error {
  readonly code = 'room_migrated' as const
  readonly roomId: string
  readonly migratedTo: RoomMigrationTombstone

  constructor(roomId: string, migratedTo: RoomMigrationTombstone) {
    super(
      tr('room.migrated_read_only', {
        id: roomId,
        target: migratedTo.new_host_name || migratedTo.new_host_node_id,
      }),
    )
    this.name = 'RoomMigratedError'
    this.roomId = roomId
    this.migratedTo = migratedTo
  }
}

export interface RoomMember {
  id: string
  kind: RoomMemberKind
  display_name: string
  attention_mode: RoomMemberAttentionMode
  participant_id?: string
  /** Owning node of a remote participant; absent for local members. */
  node_id?: string
  /** The actor address on that node, e.g. `main` or `sprite:<id>`. */
  remote_actor?: string
  /** Room-scoped authority; loaded rooms without a role default to `member`. */
  role: RoomMemberRole
  /** Only active members remain in `RoomRecord.members`. */
  status: RoomMemberStatus
  joined_at_seq: number
  history_visible_from_seq: number
}

export interface RoomRecord {
  id: string
  name: string
  description: string
  /** Authoritative host node; local rooms populate it from `options.hostNodeId`. */
  host_node_id?: string
  members: RoomMember[]
  default_unmentioned_policy: RoomDefaultUnmentionedPolicy
  max_auto_hops: number
  auto_hops_count: number
  kind: RoomKind
  space_id: string | null
  child_room_ids: string[]
  announcement: RoomAnnouncement | null
  board: RoomBoardItem[]
  /** Ids explicitly removed by kick/leave/update; they never regain access by accident. */
  revoked_member_ids?: string[]
  channel_post_policy: RoomChannelPostPolicy
  allow_comments: boolean
  allow_member_dm: boolean
  read_receipts_enabled: boolean
  analytics_visibility: RoomAnalyticsVisibility
  max_attachment_bytes: number
  max_room_storage_bytes: number
  created_at: string
  updated_at: string
  /** Set on the old host after a migration; all mutations are rejected. */
  migrated_to?: RoomMigrationTombstone | null
}

export interface RoomCreateInput {
  id?: string
  name: string
  description?: string
  members?: RoomMemberInput[]
  default_unmentioned_policy?: RoomDefaultUnmentionedPolicy
  max_auto_hops?: number
  kind?: RoomKind
  space_id?: string | null
  child_room_ids?: string[]
  channel_post_policy?: RoomChannelPostPolicy
  allow_comments?: boolean
  allow_member_dm?: boolean
  read_receipts_enabled?: boolean
  analytics_visibility?: RoomAnalyticsVisibility
  max_attachment_bytes?: number
  max_room_storage_bytes?: number
}

export interface RoomMemberInput {
  id: string
  kind: RoomMemberKind
  display_name?: string
  attention_mode?: RoomMemberAttentionMode
  participant_id?: string
  node_id?: string
  remote_actor?: string
  role?: RoomMemberRole
  status?: RoomMemberStatus
  joined_at_seq?: number
  history_visible_from_seq?: number
}

export interface RoomUpdatePatch {
  name?: string
  description?: string
  members?: RoomMemberInput[]
  default_unmentioned_policy?: RoomDefaultUnmentionedPolicy
  max_auto_hops?: number
  kind?: RoomKind
  space_id?: string | null
  child_room_ids?: string[]
  channel_post_policy?: RoomChannelPostPolicy
  allow_comments?: boolean
  allow_member_dm?: boolean
  read_receipts_enabled?: boolean
  analytics_visibility?: RoomAnalyticsVisibility
  max_attachment_bytes?: number
  max_room_storage_bytes?: number
}

export interface RoomPostInput {
  speaker_kind: RoomMemberKind
  speaker_id: string
  speaker_name?: string
  content: string
  mentions?: string[]
  attachments?: unknown[]
  extra?: Record<string, unknown>
  message_id?: string
  created_at?: string
  reply_to_id?: string | null
  thread_root_id?: string | null
  /** Exact origin node of a forwarded peer post; recorded in `message.extra`. */
  speaker_node_id?: string
  /** Exact remote actor of a forwarded peer post (`main` / `sprite:<id>`). */
  speaker_actor?: string
  forwarded_items?: Array<{
    source_channel?: string
    source_message_id?: string
    speaker_name: string
    content: string
    timestamp: string
  }>
}

export interface RoomMessageEvent {
  type: 'room.message'
  room: RoomRecord
  message: MailboxMessage
  mentions: string[]
}

export type RoomBroadcastEvent =
  | { type: 'room.updated'; room: RoomRecord }
  | { type: 'room.deleted'; room_id: string }
  | { type: 'room.migrated'; room: RoomRecord; tombstone: RoomMigrationTombstone }
  | { type: 'room.message.edited'; room: RoomRecord; message: MailboxMessage }
  | { type: 'room.message.recalled'; room: RoomRecord; message: MailboxMessage }
  | {
      type: 'room.message.reaction'
      room: RoomRecord
      message: MailboxMessage
      emoji: string
      actor_id: string
      added: boolean
    }
  | {
      type: 'room.announcement.updated'
      room: RoomRecord
      announcement: RoomAnnouncement | null
    }
  | { type: 'room.board.updated'; room: RoomRecord; board: RoomBoardItem[] }
  | {
      type: 'room.member.changed'
      room: RoomRecord
      action: 'invited' | 'kicked' | 'left' | 'role_changed' | 'owner_transferred'
      member_id: string
    }
  | {
      type: 'room.read_receipts'
      room_id: string
      cursors: Array<{
        member_id: string
        owner_id: string
        last_read_seq: number
        updated_at: string
      }>
    }
  | {
      type: 'room.typing'
      room_id: string
      actor_id: string
      actor_name: string
      active: boolean
      timestamp: string
    }

export interface RoomDelivery {
  member_id: string
  owner_id: string
  route: AttentionRoute
  queued_for_digest: boolean
}

export interface RoomPostResult {
  room: RoomRecord
  message: MailboxMessage
  mentions: string[]
  deliveries: RoomDelivery[]
  auto_hops_count: number
  loop_breaker: boolean
}

export interface RoomMessageActionResult {
  room: RoomRecord
  message: MailboxMessage
}

export interface RoomReactionResult extends RoomMessageActionResult {
  emoji: string
  actor_id: string
  added: boolean
}

export interface RoomReadReceiptCursor {
  member_id: string
  owner_id: string
  last_read_seq: number
  updated_at: string
}

export interface RoomReadReceiptsResult {
  enabled: boolean
  cursors: RoomReadReceiptCursor[]
}

export interface RoomForwardInput {
  sourceRoomId: string
  messageIds: string[]
  note?: string
}

export interface RoomForwardResult extends RoomPostResult {
  forwarded_count: number
}

export interface RoomListMessagesOptions {
  tail?: number
  afterSeq?: number
  limit?: number
  minSeq?: number
  threadRootId?: string | null
  includeThreads?: boolean
  includeHistory?: boolean
  viewerMemberId?: string
  viewerOwnerId?: string
}

export interface RoomSearchQuery extends MailboxSearchQuery {
  viewerMemberId?: string
  viewerOwnerId?: string
}

export interface RoomInviteInput {
  member: RoomMemberInput
  history_mode?: RoomHistoryMode
}

export interface RoomActionSpeaker {
  kind: 'main' | 'sprite'
  id: string
  name: string
}

export interface RoomCaller {
  id: string
  kind?: RoomMemberKind
}

export type RoomCallerInput = string | RoomCaller

export interface LocalAgentForwardRequest {
  room: RoomRecord
  member: RoomMember
  participant_id: string
  content: string
  message: MailboxMessage
  mentions: string[]
}

export interface RoomManagerOptions {
  dataDir: string
  mailbox: MailboxStore
  router: AttentionRouter
  now?: () => Date
  /** F2F node that hosts locally created rooms. */
  hostNodeId?: string
  /** Broadcast callback used to fan `room.message` out to DSH/Stream clients. */
  onRoomMessage?: (event: RoomMessageEvent) => void | Promise<void>
  /** Broadcast callback for governance, edit, reaction, and receipt events. */
  onRoomEvent?: (event: RoomBroadcastEvent) => void | Promise<void>
  /** Bridges an explicitly mentioned local agent; room chatter never reaches it. */
  forwardLocalAgent?: (request: LocalAgentForwardRequest) => void | Promise<void>
  /** Sends one standard `{ room, message, mentions }` broadcast per remote node. */
  forwardPeerRoomMessage?: (targetNodeId: string, event: RoomMessageEvent) => void | Promise<void>
  /** Relays one room-scoped member DM to a remote peer member. */
  forwardPeerMemberDm?: (request: PeerMemberDmForwardRequest) => void | Promise<void>
  /** Metadata-only room/member analytics. Never receives message text. */
  analytics?: AnalyticsStore
  /** Content-addressed room attachment storage used for cascade deletion. */
  attachments?: RoomAttachmentStore
  /** Host-side hook: notify peers that this room now lives on another node. */
  onRoomMigrated?: (room: RoomRecord, tombstone: RoomMigrationTombstone) => void | Promise<void>
}

export interface PeerMemberDmForwardRequest {
  targetNodeId: string
  targetMemberId: string
  targetActor: string
  room: RoomRecord
  message: MailboxMessage
  channel_key: string
  caller: RoomMember
  target: RoomMember
  content: string
}

export interface RoomMemberDmResult {
  room: RoomRecord
  message: MailboxMessage
  target_member_id: string
  channel_key: string
  delivered: 'local' | 'peer'
}

export interface RoomDirectory {
  listRoomsForOwner(ownerId: string): RoomRecord[]
  listConnectionsForOwner(ownerId: string): ConnectionSummary[]
}

interface PersistedRooms {
  rooms: RoomRecord[]
}

const MEMBER_KINDS: ReadonlySet<string> = new Set(['user', 'main', 'sprite', 'local_agent', 'peer'])
const MEMBER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member'])
const MEMBER_STATUSES: ReadonlySet<string> = new Set(['active', 'left', 'kicked'])
const ROOM_KINDS: ReadonlySet<string> = new Set(['group', 'channel', 'space'])
const POST_POLICIES: ReadonlySet<string> = new Set(['all', 'admins_only'])
const ANALYTICS_VISIBILITIES: ReadonlySet<string> = new Set(['owner_only', 'admins'])
const BOARD_STATUSES: ReadonlySet<string> = new Set(['todo', 'in_progress', 'done'])
const MENTION_ALL_ALIASES: ReadonlySet<string> = new Set(['all', 'everyone', '所有人'])
const MENTION_ALL_PATTERN = /(?:^|[\s,，。!?！？(（])@(?:all|everyone|所有人)(?![A-Za-z0-9_:-])/iu
const MEMBER_MODES: ReadonlySet<string> = new Set([
  'immediate',
  'digest',
  'badge',
  'mention_or_badge',
  'mention_only',
])

const ROLE_RANK: Record<RoomMemberRole, number> = { member: 0, admin: 1, owner: 2 }

function nowIso(now: () => Date): string {
  return now().toISOString()
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Normalize a human-supplied endpoint rewrite table, dropping empty entries. */
export function normalizeEndpointAddressMappings(raw: unknown): EndpointAddressMapping[] {
  if (!Array.isArray(raw)) return []
  const out: EndpointAddressMapping[] = []
  for (const item of raw) {
    const record = asRecord(item)
    if (!record) continue
    const from = typeof record['from'] === 'string' ? record['from'].trim() : ''
    const to = typeof record['to'] === 'string' ? record['to'].trim() : ''
    if (!from || !to) continue
    if (out.some((mapping) => mapping.from === from && mapping.to === to)) continue
    out.push({ from, to })
  }
  return out
}

/** Safely parse a persisted tombstone; a malformed entry is ignored. */
export function normalizeRoomMigrationTombstone(
  raw: unknown,
  fallbackRoomId = '',
): RoomMigrationTombstone | null {
  const record = asRecord(raw)
  if (!record) return null
  const newHostNodeId =
    typeof record['new_host_node_id'] === 'string' ? record['new_host_node_id'].trim() : ''
  if (!newHostNodeId) return null
  const rawRoomId = typeof record['new_room_id'] === 'string' ? record['new_room_id'].trim() : ''
  const newRoomId = rawRoomId && ROOM_ID_PATTERN.test(rawRoomId) ? rawRoomId : fallbackRoomId
  if (!newRoomId) return null
  const endpoints = Array.isArray(record['new_host_endpoints'])
    ? [
        ...new Set(
          record['new_host_endpoints']
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      ]
    : []
  const mappings = normalizeEndpointAddressMappings(record['address_mappings'])
  const newHostName =
    typeof record['new_host_name'] === 'string' ? record['new_host_name'].trim() : ''
  const reason = typeof record['reason'] === 'string' ? record['reason'].trim() : ''
  return {
    new_host_node_id: newHostNodeId,
    ...(newHostName ? { new_host_name: newHostName } : {}),
    new_host_endpoints: endpoints,
    new_room_id: newRoomId,
    ...(mappings.length > 0 ? { address_mappings: mappings } : {}),
    migrated_at: typeof record['migrated_at'] === 'string' ? record['migrated_at'] : '',
    migrated_by: typeof record['migrated_by'] === 'string' ? record['migrated_by'] : 'admin',
    ...(reason ? { reason } : {}),
  }
}

function normalizeRevokedMemberIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .map((item) => item.trim())
}

function defaultMemberMode(kind: RoomMemberKind): RoomMemberAttentionMode {
  if (kind === 'local_agent') return 'mention_only'
  if (kind === 'sprite' || kind === 'peer') return 'mention_or_badge'
  return 'immediate'
}

function isMemberKind(value: unknown): value is RoomMemberKind {
  return typeof value === 'string' && MEMBER_KINDS.has(value)
}

function isMemberAttentionMode(value: unknown): value is RoomMemberAttentionMode {
  return typeof value === 'string' && MEMBER_MODES.has(value)
}

function isMemberRole(value: unknown): value is RoomMemberRole {
  return typeof value === 'string' && MEMBER_ROLES.has(value)
}

function isRoomKind(value: unknown): value is RoomKind {
  return typeof value === 'string' && ROOM_KINDS.has(value)
}

function normalizeSeq(raw: unknown): number {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

function normalizeMemberStatus(raw: unknown): RoomMemberStatus {
  return typeof raw === 'string' && MEMBER_STATUSES.has(raw) ? (raw as RoomMemberStatus) : 'active'
}

function normalizeRoomKind(raw: unknown, fallback: RoomKind = 'group'): RoomKind {
  if (raw === undefined) return fallback
  if (isRoomKind(raw)) return raw
  throw new Error(tr('room.kind_invalid', { kind: String(raw) }))
}

function normalizePostPolicy(
  raw: unknown,
  fallback: RoomChannelPostPolicy = 'all',
): RoomChannelPostPolicy {
  if (raw === undefined) return fallback
  if (typeof raw === 'string' && POST_POLICIES.has(raw)) {
    return raw as RoomChannelPostPolicy
  }
  throw new Error(tr('room.channel_post_policy_invalid', { policy: String(raw) }))
}

function normalizeHistoryMode(raw: unknown): RoomHistoryMode {
  if (raw === undefined) return 'since_joined'
  if (raw === 'since_joined' || raw === 'recent_20' || raw === 'all') return raw
  throw new Error(tr('room.history_mode_invalid', { mode: String(raw) }))
}

function normalizeAnalyticsVisibility(
  raw: unknown,
  fallback: RoomAnalyticsVisibility = 'owner_only',
): RoomAnalyticsVisibility {
  if (raw === undefined) return fallback
  if (typeof raw === 'string' && ANALYTICS_VISIBILITIES.has(raw)) {
    return raw as RoomAnalyticsVisibility
  }
  throw new Error(tr('room.analytics_visibility_invalid', { visibility: String(raw) }))
}

function normalizeBoolean(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback
  return Boolean(raw)
}

function normalizePositiveBytes(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(tr('room.byte_limit_invalid', { value: String(raw) }))
  }
  return Math.trunc(value)
}

function normalizeBoardStatus(raw: unknown): RoomBoardItemStatus {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string' && BOARD_STATUSES.has(raw)) {
    return raw as Exclude<RoomBoardItemStatus, null>
  }
  throw new Error(tr('room.board_status_invalid', { status: String(raw) }))
}

function normalizeMember(raw: unknown): RoomMember {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(tr('room.member_not_object'))
  }
  const record = raw as Record<string, unknown>
  const id = typeof record['id'] === 'string' ? record['id'].trim() : ''
  if (!id || !MEMBER_ID_PATTERN.test(id)) {
    throw new Error(tr('room.member_id_invalid', { id: id || '(empty)' }))
  }
  const kind = record['kind']
  if (!isMemberKind(kind)) {
    throw new Error(tr('room.member_kind_invalid', { id }))
  }
  const displayName =
    typeof record['display_name'] === 'string' && record['display_name'].trim()
      ? record['display_name'].trim()
      : id
  const attentionMode = record['attention_mode']
  if (attentionMode !== undefined && !isMemberAttentionMode(attentionMode)) {
    throw new Error(tr('room.member_mode_invalid', { id }))
  }
  const participant =
    typeof record['participant_id'] === 'string' ? record['participant_id'].trim() : ''
  const nodeId = typeof record['node_id'] === 'string' ? record['node_id'].trim() : ''
  const remoteActor =
    typeof record['remote_actor'] === 'string' ? record['remote_actor'].trim() : ''
  const role = record['role']
  return {
    id,
    kind,
    display_name: displayName,
    attention_mode:
      (attentionMode as RoomMemberAttentionMode | undefined) ?? defaultMemberMode(kind),
    ...(participant ? { participant_id: participant } : {}),
    ...(nodeId ? { node_id: nodeId } : {}),
    ...(remoteActor ? { remote_actor: remoteActor } : {}),
    role: isMemberRole(role) ? role : 'member',
    status: normalizeMemberStatus(record['status']),
    joined_at_seq: normalizeSeq(record['joined_at_seq'] ?? record['joinedAtSeq']),
    history_visible_from_seq: normalizeSeq(
      record['history_visible_from_seq'] ?? record['historyVisibleFromSeq'],
    ),
  }
}

function normalizeMembers(raw: unknown): RoomMember[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(tr('room.members_not_array'))
  const members: RoomMember[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const member = normalizeMember(item)
    if (seen.has(member.id)) {
      throw new Error(tr('room.member_duplicate', { id: member.id }))
    }
    seen.add(member.id)
    members.push(member)
  }
  return members
}

/**
 * Normalize a membership patch while carrying forward metadata the caller did
 * not explicitly change. This keeps an existing owner from silently demoting to
 * `member` when a client saves only the visible member checklist.
 */
function normalizeMembersForUpdate(
  raw: readonly RoomMemberInput[],
  existing: readonly RoomMember[],
): RoomMember[] {
  const normalized = normalizeMembers(raw)
  const rawById = new Map<string, Record<string, unknown>>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const recordValue = item as unknown as Record<string, unknown>
    const id = typeof recordValue['id'] === 'string' ? recordValue['id'].trim() : ''
    if (id) rawById.set(id, recordValue)
  }
  for (const member of normalized) {
    const previous = existing.find((candidate) => candidate.id === member.id)
    if (!previous) continue
    const source = rawById.get(member.id) ?? {}
    if (source['participant_id'] === undefined && previous.participant_id) {
      member.participant_id = previous.participant_id
    }
    if (source['role'] === undefined) member.role = previous.role
    if (source['status'] === undefined) member.status = previous.status
    if (source['joined_at_seq'] === undefined && source['joinedAtSeq'] === undefined) {
      member.joined_at_seq = previous.joined_at_seq
    }
    if (
      source['history_visible_from_seq'] === undefined &&
      source['historyVisibleFromSeq'] === undefined
    ) {
      member.history_visible_from_seq = previous.history_visible_from_seq
    }
    // Remote routing metadata is not visible in a member checklist; keep it
    // when the caller saved the form without re-sending these fields.
    if (source['node_id'] === undefined && previous.node_id) member.node_id = previous.node_id
    if (source['remote_actor'] === undefined && previous.remote_actor) {
      member.remote_actor = previous.remote_actor
    }
  }
  return normalized
}

function normalizePolicy(raw: unknown): RoomDefaultUnmentionedPolicy {
  if (raw === undefined) return 'main_only'
  if (raw === 'main_only' || raw === 'member_modes') return raw
  throw new Error(tr('room.policy_invalid'))
}

function normalizeMaxHops(raw: unknown): number {
  // `0` disables the loop breaker, so agent-to-agent collaboration is unlimited
  // unless a room explicitly opts into a positive hop budget.
  if (raw === undefined) return 0
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(tr('room.max_hops_invalid'))
  return Math.min(100, Math.trunc(value))
}

function normalizeChildRoomIds(raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(tr('room.child_rooms_invalid'))
  const ids: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(tr('room.child_rooms_invalid'))
    const id = item.trim()
    if (!id || !ROOM_ID_PATTERN.test(id)) throw new Error(tr('room.invalid_id', { id }))
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

function normalizeAnnouncement(raw: unknown): RoomAnnouncement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const content = typeof record['content'] === 'string' ? record['content'].trim() : ''
  if (!content) return null
  return {
    content,
    updated_by: typeof record['updated_by'] === 'string' ? record['updated_by'] : 'system',
    updated_by_name:
      typeof record['updated_by_name'] === 'string' && record['updated_by_name'].trim()
        ? record['updated_by_name'].trim()
        : 'system',
    updated_at:
      typeof record['updated_at'] === 'string' && record['updated_at']
        ? record['updated_at']
        : new Date().toISOString(),
    version: Math.max(1, Math.trunc(Number(record['version']) || 1)),
  }
}

function normalizeBoard(raw: unknown): RoomBoardItem[] {
  if (!Array.isArray(raw)) return []
  const items: RoomBoardItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record['id'] === 'string' ? record['id'].trim() : ''
    const title = typeof record['title'] === 'string' ? record['title'].trim() : ''
    if (!id || !BOARD_ITEM_ID_PATTERN.test(id) || !title) continue
    let status: RoomBoardItemStatus
    try {
      status = normalizeBoardStatus(record['status'])
    } catch {
      status = null
    }
    const createdAt =
      typeof record['created_at'] === 'string' && record['created_at']
        ? record['created_at']
        : new Date().toISOString()
    items.push({
      id,
      title,
      content: typeof record['content'] === 'string' ? record['content'] : '',
      status,
      ...(typeof record['assignee_id'] === 'string' && record['assignee_id'].trim()
        ? { assignee_id: record['assignee_id'].trim() }
        : {}),
      ...(typeof record['pinned_message_id'] === 'string' && record['pinned_message_id'].trim()
        ? { pinned_message_id: record['pinned_message_id'].trim() }
        : {}),
      created_by: typeof record['created_by'] === 'string' ? record['created_by'] : 'system',
      created_at: createdAt,
      updated_at:
        typeof record['updated_at'] === 'string' && record['updated_at']
          ? record['updated_at']
          : createdAt,
    })
  }
  return items
}

function roomSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || `room-${randomBytes(3).toString('hex')}`
}

/** Node suffix of a `member@node` id, or an empty string for a local id. */
function memberNodeIdFromId(memberId: string): string {
  const index = memberId.lastIndexOf('@')
  return index > 0 ? memberId.slice(index + 1) : ''
}

function memberOwnerId(member: RoomMember): string | null {
  if (member.kind === 'main') return 'main'
  if (member.kind !== 'sprite') return null
  const memberId = member.id.trim()
  // Callers may already address a sprite as `sprite:<id>`; never double-prefix.
  if (memberId.startsWith('sprite:')) return memberId
  const participant = member.participant_id?.trim()
  if (participant?.startsWith('sprite:')) return participant
  return `sprite:${memberId}`
}

/**
 * Stable mailbox owner id for read cursors and receipts. Human seats use the
 * `user:` namespace so a room member id can never collide with `main` or a
 * sprite address.
 */
function roomOwnerIdForMember(member: RoomMember): string | null {
  if (member.kind === 'main') return 'main'
  if (member.kind === 'sprite') return memberOwnerId(member)
  if (member.kind === 'user') return member.id.startsWith('user:') ? member.id : `user:${member.id}`
  return null
}

function memberAliases(member: RoomMember): string[] {
  const aliases = new Set([member.id])
  if (member.participant_id) aliases.add(member.participant_id)
  const owner = roomOwnerIdForMember(member)
  if (owner) aliases.add(owner)
  if (member.kind === 'sprite' || member.kind === 'user') {
    const bare = member.id.replace(new RegExp(`^${member.kind}:`), '')
    aliases.add(bare)
    aliases.add(`${member.kind}:${bare}`)
  }
  return [...aliases]
}

function ownerMatchesMember(member: RoomMember, ownerId: string): boolean {
  if (ownerId === 'main') return member.kind === 'main'
  if (ownerId.startsWith('sprite:') && member.kind !== 'sprite') return false
  if (ownerId.startsWith('user:') && member.kind !== 'user') return false
  return roomOwnerIdForMember(member) !== null && memberAliases(member).includes(ownerId)
}

function activeMember(room: RoomRecord, id: string, kind?: RoomMemberKind): RoomMember | undefined {
  if (room.revoked_member_ids?.includes(id)) return undefined
  // Remote seats can be named sprite:<id>@<node> too. Reserve the local
  // owner namespace only for local IDs, never for a fully qualified endpoint.
  const namespace = id.includes('@')
    ? null
    : id === 'main'
      ? 'main'
      : id.startsWith('sprite:')
        ? 'sprite'
        : id.startsWith('user:')
          ? 'user'
          : null
  const matches = room.members.filter(
    (member) =>
      member.status === 'active' &&
      (!kind || member.kind === kind) &&
      (!namespace || member.kind === namespace) &&
      memberAliases(member).includes(id),
  )
  return matches.length === 1 ? matches[0] : undefined
}

function truncateExcerpt(content: string, max = 120): string {
  const text = content.replace(/\s+/gu, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Whether a post addresses every room member.
 *
 * Explicit mentions accept `all`, `everyone`, and `所有人` (with or without a
 * leading `@`), while text mentions must be a standalone token so a URL or an
 * identifier such as `@all_list` never wakes the whole room.
 */
export function isMentionAll(text: string, explicit?: readonly string[]): boolean {
  for (const raw of explicit ?? []) {
    const token = String(raw).trim().toLowerCase().replace(/^@/, '')
    if (MENTION_ALL_ALIASES.has(token)) return true
  }
  return MENTION_ALL_PATTERN.test(text)
}

/** Canonical mailbox channel key for one room. */
export function roomChannelKey(roomId: string): string {
  return `room:${roomId.trim()}`
}

/**
 * Give a legacy ownerless room back to its human seat.
 *
 * Rooms written before `createRoom` started promoting the first human member
 * kept the neutral `member` role for everyone. Such a room can never be
 * managed again: invite, kick, announcements, feature switches, ownership
 * transfer and deletion all require an owner (or, for some actions, an
 * admin). Promote the first active human member once on load so an upgraded
 * host can run its governance actions again.
 *
 * @param room - normalized room record about to enter the manager.
 * @returns whether the record changed and needs persisting.
 */
function assignLegacyOwner(room: RoomRecord): boolean {
  const active = room.members.filter((member) => member.status === 'active')
  if (active.some((member) => member.role === 'owner')) return false
  const human = active.find((member) => member.kind === 'user')
  if (!human) return false
  human.role = 'owner'
  return true
}

function normalizePersistedRoom(raw: unknown): RoomRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = typeof record['id'] === 'string' ? record['id'].trim() : ''
  if (!ROOM_ID_PATTERN.test(id)) return null
  const name = typeof record['name'] === 'string' ? record['name'].trim() : ''
  if (!name) return null
  try {
    const members = normalizeMembers(record['members']).filter(
      (member) => member.status === 'active',
    )
    const createdAt =
      typeof record['created_at'] === 'string' && record['created_at']
        ? record['created_at']
        : new Date().toISOString()
    const updatedAt =
      typeof record['updated_at'] === 'string' && record['updated_at']
        ? record['updated_at']
        : createdAt
    const kind = normalizeRoomKind(record['kind'])
    const spaceId =
      typeof record['space_id'] === 'string' && record['space_id'].trim()
        ? record['space_id'].trim()
        : null
    const hostNodeId =
      typeof record['host_node_id'] === 'string' && record['host_node_id'].trim()
        ? record['host_node_id'].trim()
        : undefined
    return {
      id,
      name,
      description: typeof record['description'] === 'string' ? record['description'] : '',
      ...(hostNodeId ? { host_node_id: hostNodeId } : {}),
      members,
      default_unmentioned_policy: normalizePolicy(record['default_unmentioned_policy']),
      max_auto_hops: normalizeMaxHops(record['max_auto_hops']),
      auto_hops_count: Math.max(0, Math.trunc(Number(record['auto_hops_count']) || 0)),
      kind,
      space_id: spaceId,
      child_room_ids: kind === 'space' ? normalizeChildRoomIds(record['child_room_ids']) : [],
      announcement: normalizeAnnouncement(record['announcement']),
      board: normalizeBoard(record['board']),
      revoked_member_ids: normalizeRevokedMemberIds(record['revoked_member_ids']),
      channel_post_policy: normalizePostPolicy(
        record['channel_post_policy'],
        kind === 'channel' ? 'admins_only' : 'all',
      ),
      allow_comments: normalizeBoolean(record['allow_comments'], true),
      allow_member_dm: normalizeBoolean(record['allow_member_dm'], false),
      read_receipts_enabled: normalizeBoolean(record['read_receipts_enabled'], false),
      analytics_visibility: normalizeAnalyticsVisibility(record['analytics_visibility']),
      max_attachment_bytes: normalizePositiveBytes(
        record['max_attachment_bytes'],
        DEFAULT_MAX_ATTACHMENT_BYTES,
      ),
      max_room_storage_bytes: normalizePositiveBytes(
        record['max_room_storage_bytes'],
        DEFAULT_MAX_ROOM_STORAGE_BYTES,
      ),
      created_at: createdAt,
      updated_at: updatedAt,
      migrated_to: normalizeRoomMigrationTombstone(record['migrated_to'], id),
    }
  } catch {
    return null
  }
}

interface RoomOperationDefinition {
  id: string
  minRole: RoomMemberRole
  params_schema: Record<string, unknown>
  summaryKey: string
  guideKey: string
}

const EMPTY_SCHEMA: Record<string, unknown> = { type: 'object', properties: {} }

const ROOM_OPERATIONS: readonly RoomOperationDefinition[] = [
  {
    id: 'members.list',
    minRole: 'member',
    params_schema: EMPTY_SCHEMA,
    summaryKey: 'room.ops.members_list_summary',
    guideKey: 'room.ops.members_list_guide',
  },
  {
    id: 'messages.search',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        speaker_id: { type: 'string' },
        has_attachments: { type: 'boolean' },
        limit: { type: 'integer' },
      },
    },
    summaryKey: 'room.ops.messages_search_summary',
    guideKey: 'room.ops.messages_search_guide',
  },
  {
    id: 'board.list',
    minRole: 'member',
    params_schema: EMPTY_SCHEMA,
    summaryKey: 'room.ops.board_list_summary',
    guideKey: 'room.ops.board_list_guide',
  },
  {
    id: 'board.upsert',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        status: { type: ['string', 'null'] },
      },
      required: ['title'],
    },
    summaryKey: 'room.ops.board_upsert_summary',
    guideKey: 'room.ops.board_upsert_guide',
  },
  {
    id: 'react',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string' },
        emoji: { type: 'string' },
        mode: { type: 'string', enum: ['toggle', 'add', 'remove'] },
      },
      required: ['message_id', 'emoji'],
    },
    summaryKey: 'room.ops.react_summary',
    guideKey: 'room.ops.react_guide',
  },
  {
    id: 'edit_message',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: { message_id: { type: 'string' }, content: { type: 'string' } },
      required: ['message_id', 'content'],
    },
    summaryKey: 'room.ops.edit_message_summary',
    guideKey: 'room.ops.edit_message_guide',
  },
  {
    id: 'recall_message',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: { message_id: { type: 'string' } },
      required: ['message_id'],
    },
    summaryKey: 'room.ops.recall_message_summary',
    guideKey: 'room.ops.recall_message_guide',
  },
  {
    id: 'forward_messages',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: {
        source_room_id: { type: 'string' },
        message_ids: { type: 'array', items: { type: 'string' } },
        note: { type: 'string' },
      },
      required: ['source_room_id', 'message_ids'],
    },
    summaryKey: 'room.ops.forward_messages_summary',
    guideKey: 'room.ops.forward_messages_guide',
  },
  {
    id: 'room.leave',
    minRole: 'member',
    params_schema: EMPTY_SCHEMA,
    summaryKey: 'room.ops.room_leave_summary',
    guideKey: 'room.ops.room_leave_guide',
  },
  {
    id: 'dm',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: { member_id: { type: 'string' }, message: { type: 'string' } },
      required: ['member_id', 'message'],
    },
    summaryKey: 'room.ops.dm_summary',
    guideKey: 'room.ops.dm_guide',
  },
  {
    id: 'announcement.set',
    minRole: 'admin',
    params_schema: {
      type: 'object',
      properties: { content: { type: 'string' }, mention_all: { type: 'boolean' } },
      required: ['content'],
    },
    summaryKey: 'room.ops.announcement_set_summary',
    guideKey: 'room.ops.announcement_set_guide',
  },
  {
    id: 'announcement.clear',
    minRole: 'admin',
    params_schema: EMPTY_SCHEMA,
    summaryKey: 'room.ops.announcement_clear_summary',
    guideKey: 'room.ops.announcement_clear_guide',
  },
  {
    id: 'members.invite',
    minRole: 'member',
    params_schema: {
      type: 'object',
      properties: {
        member: { type: 'object' },
        history_mode: { type: 'string', enum: ['since_joined', 'recent_20', 'all'] },
      },
      required: ['member'],
    },
    summaryKey: 'room.ops.members_invite_summary',
    guideKey: 'room.ops.members_invite_guide',
  },
  {
    id: 'members.kick',
    minRole: 'admin',
    params_schema: {
      type: 'object',
      properties: { member_id: { type: 'string' } },
      required: ['member_id'],
    },
    summaryKey: 'room.ops.members_kick_summary',
    guideKey: 'room.ops.members_kick_guide',
  },
  {
    id: 'board.delete',
    minRole: 'admin',
    params_schema: {
      type: 'object',
      properties: { item_id: { type: 'string' } },
      required: ['item_id'],
    },
    summaryKey: 'room.ops.board_delete_summary',
    guideKey: 'room.ops.board_delete_guide',
  },
  {
    id: 'room.update_meta',
    minRole: 'admin',
    params_schema: {
      type: 'object',
      properties: { name: { type: 'string' }, description: { type: 'string' } },
    },
    summaryKey: 'room.ops.room_update_meta_summary',
    guideKey: 'room.ops.room_update_meta_guide',
  },
  {
    id: 'members.set_role',
    minRole: 'owner',
    params_schema: {
      type: 'object',
      properties: {
        member_id: { type: 'string' },
        role: { type: 'string', enum: ['admin', 'member'] },
      },
      required: ['member_id', 'role'],
    },
    summaryKey: 'room.ops.members_set_role_summary',
    guideKey: 'room.ops.members_set_role_guide',
  },
  {
    id: 'room.transfer_owner',
    minRole: 'owner',
    params_schema: {
      type: 'object',
      properties: { target_member_id: { type: 'string' } },
      required: ['target_member_id'],
    },
    summaryKey: 'room.ops.room_transfer_owner_summary',
    guideKey: 'room.ops.room_transfer_owner_guide',
  },
  {
    id: 'room.settings',
    minRole: 'owner',
    params_schema: {
      type: 'object',
      properties: {
        channel_post_policy: { type: 'string', enum: ['all', 'admins_only'] },
        allow_comments: { type: 'boolean' },
        allow_member_dm: { type: 'boolean' },
        read_receipts_enabled: { type: 'boolean' },
        analytics_visibility: { type: 'string', enum: ['owner_only', 'admins'] },
      },
    },
    summaryKey: 'room.ops.room_settings_summary',
    guideKey: 'room.ops.room_settings_guide',
  },
  {
    id: 'room.analytics',
    minRole: 'owner',
    params_schema: {
      type: 'object',
      properties: { days: { type: 'integer' } },
    },
    summaryKey: 'room.ops.room_analytics_summary',
    guideKey: 'room.ops.room_analytics_guide',
  },
  {
    id: 'room.delete',
    minRole: 'owner',
    params_schema: EMPTY_SCHEMA,
    summaryKey: 'room.ops.room_delete_summary',
    guideKey: 'room.ops.room_delete_guide',
  },
]

/**
 * Server-native rooms (group / channel / space). Rooms persist only
 * configuration here; every message is appended to the unified `MailboxStore`
 * under `room:<id>`, from which the same `AttentionRouter` delivers it to each
 * AI member independently.
 */
export class RoomManager implements RoomDirectory {
  readonly dataDir: string
  readonly roomsPath: string
  private readonly mailbox: MailboxStore
  private readonly router: AttentionRouter
  private readonly now: () => Date
  private readonly onRoomMessage: ((event: RoomMessageEvent) => void | Promise<void>) | null
  private readonly onRoomEvent: ((event: RoomBroadcastEvent) => void | Promise<void>) | null
  private readonly forwardLocalAgent:
    ((request: LocalAgentForwardRequest) => void | Promise<void>) | null
  private readonly forwardPeerRoomMessage:
    ((targetNodeId: string, event: RoomMessageEvent) => void | Promise<void>) | null
  private readonly forwardPeerMemberDm:
    ((request: PeerMemberDmForwardRequest) => void | Promise<void>) | null
  private readonly hostNodeId: string | null
  private readonly analytics: AnalyticsStore | null
  private readonly attachments: RoomAttachmentStore | null
  private readonly onRoomMigrated:
    ((room: RoomRecord, tombstone: RoomMigrationTombstone) => void | Promise<void>) | null
  private rooms = new Map<string, RoomRecord>()

  constructor(options: RoomManagerOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.roomsPath = path.join(this.dataDir, 'rooms', 'rooms.json')
    this.mailbox = options.mailbox
    this.router = options.router
    this.router.setRoomResolver(() => this)
    this.now = options.now ?? (() => new Date())
    this.onRoomMessage = options.onRoomMessage ?? null
    this.onRoomEvent = options.onRoomEvent ?? null
    this.forwardLocalAgent = options.forwardLocalAgent ?? null
    this.forwardPeerRoomMessage = options.forwardPeerRoomMessage ?? null
    this.forwardPeerMemberDm = options.forwardPeerMemberDm ?? null
    this.hostNodeId = options.hostNodeId?.trim() || null
    this.analytics = options.analytics ?? null
    this.attachments = options.attachments ?? null
    this.onRoomMigrated = options.onRoomMigrated ?? null
    mkdirSync(path.dirname(this.roomsPath), { recursive: true })
    this.load()
    this.reconcileSpaces()
  }

  private load(): void {
    const raw = readJsonFileSync<unknown>(this.roomsPath)
    if (!raw) return
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as PersistedRooms).rooms)
        ? (raw as PersistedRooms).rooms
        : []
    let repaired = false
    for (const item of list) {
      const room = normalizePersistedRoom(item)
      if (!room) continue
      if (assignLegacyOwner(room)) repaired = true
      this.rooms.set(room.id, room)
    }
    // Persist the repair once so the promoted owner survives the next restart
    // even when nothing else writes the room in between.
    if (repaired) this.persist()
  }

  /**
   * Repairs the two-way space link in either direction so a hand-edited or
   * legacy `rooms.json` cannot leave a child orphaned from its space.
   */
  private reconcileSpaces(): void {
    for (const room of this.rooms.values()) {
      if (room.kind === 'space') {
        room.child_room_ids = room.child_room_ids.filter((childId) => {
          if (childId === room.id) return false
          const child = this.rooms.get(childId)
          // Snapshots may arrive independently, including after a restart.
          if (!child) return true
          child.space_id ??= room.id
          return child.space_id === room.id
        })
      }
    }
    for (const room of this.rooms.values()) {
      if (!room.space_id) continue
      const parent = this.rooms.get(room.space_id)
      if (!parent) continue
      if (parent.kind !== 'space' || parent.id === room.id) {
        room.space_id = null
        continue
      }
      if (!parent.child_room_ids.includes(room.id)) parent.child_room_ids.push(room.id)
    }
  }

  private persist(): void {
    atomicWriteJsonSync(this.roomsPath, {
      rooms: [...this.rooms.values()].sort((a, b) => a.id.localeCompare(b.id)),
    })
  }

  private copyRoom(room: RoomRecord): RoomRecord {
    return deepClone(room)
  }

  private emitRoomEvent(event: RoomBroadcastEvent): void {
    if (!this.onRoomEvent) return
    try {
      const result = this.onRoomEvent(event)
      if (result && typeof (result as Promise<void>).catch === 'function') {
        ;(result as Promise<void>).catch((err: unknown) => {
          log.warn(`room event ${event.type} broadcast failed:`, err)
        })
      }
    } catch (err) {
      log.warn(`room event ${event.type} broadcast failed:`, err)
    }
  }

  listRooms(): RoomRecord[] {
    return [...this.rooms.values()]
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .map((room) => this.copyRoom(room))
  }

  getRoom(roomId: string): RoomRecord | null {
    const room = this.rooms.get(roomId.trim())
    return room ? this.copyRoom(room) : null
  }

  private requireRoom(roomId: string): RoomRecord {
    const id = roomId.trim()
    const room = this.rooms.get(id)
    if (!room) throw new Error(tr('room.missing', { id }))
    return room
  }

  /**
   * Migration tombstone guard. The old host keeps the whole transcript for
   * late/offline readers but must reject every write, so a mutation can never
   * fork the room after ownership has moved.
   */
  private assertRoomNotMigrated(room: RoomRecord): void {
    if (!room.migrated_to) return
    throw new RoomMigratedError(room.id, deepClone(room.migrated_to))
  }

  /** Owner-only migration action; throws the localized owner error otherwise. */
  private requireOwner(room: RoomRecord, callerId: string): RoomMember {
    const actor = this.resolveCaller(room, callerId)
    if (actor.role !== 'owner') {
      throw new Error(tr('room.owner_required', { room: room.name }))
    }
    return actor
  }

  /**
   * Resolve an API/agent caller against the active member list.
   *
   * The human `'user'` fallback mirrors `findSender`: it applies only when an
   * active user seat exists, so a human who explicitly left or was kicked can
   * never keep acting through a stale participant id.
   */
  resolveCaller(room: RoomRecord, caller: RoomCallerInput | undefined | null): RoomMember {
    const id = typeof caller === 'string' ? caller.trim() : (caller?.id?.trim() ?? '')
    if (!id) throw new Error(tr('room.caller_required'))
    const kind = caller && typeof caller !== 'string' ? caller.kind : undefined
    if (room.revoked_member_ids?.includes(id)) {
      throw new Error(tr('room.caller_missing', { caller: id, room: room.name }))
    }
    const exact = activeMember(room, id, kind)
    if (exact) return exact
    if (id === 'user' && (!kind || kind === 'user')) {
      const human = room.members.find(
        (member) => member.status === 'active' && member.kind === 'user',
      )
      if (human) return human
    }
    throw new Error(tr('room.caller_missing', { caller: id, room: room.name }))
  }

  /** Resolves the active member that owns a mailbox cursor (main/sprite/user). */
  resolveOwnerMember(roomId: string, ownerId: string): RoomMember | null {
    const room = this.rooms.get(roomId.trim())
    if (!room) return null
    const owner = ownerId.trim()
    const member = activeMember(room, owner)
    return member && ownerMatchesMember(member, owner) ? member : null
  }

  private requireRole(
    room: RoomRecord,
    member: RoomMember,
    roles: readonly RoomMemberRole[],
  ): void {
    if (!roles.includes(member.role)) {
      throw new Error(
        tr('room.role_forbidden', {
          role: member.role,
          room: room.name,
          allowed: roles.join(', '),
        }),
      )
    }
  }

  createRoom(input: RoomCreateInput): RoomRecord {
    const name = input.name?.trim()
    if (!name) throw new Error(tr('room.name_required'))
    let id = input.id?.trim() || roomSlug(name)
    if (!ROOM_ID_PATTERN.test(id)) throw new Error(tr('room.invalid_id', { id }))
    if (this.rooms.has(id)) {
      if (input.id?.trim()) throw new Error(tr('room.exists', { id }))
      const base = id.slice(0, 42)
      let suffix = 2
      do {
        id = `${base}-${suffix}`
        suffix += 1
      } while (this.rooms.has(id))
    }
    const kind = normalizeRoomKind(input.kind)
    const spaceId = input.space_id === null ? null : input.space_id?.trim() || null
    if (spaceId) {
      if (spaceId === id) throw new Error(tr('room.space_self', { id }))
      const parent = this.rooms.get(spaceId)
      if (!parent) throw new Error(tr('room.space_missing', { id: spaceId }))
      if (parent.kind !== 'space') throw new Error(tr('room.space_not_space', { id: spaceId }))
    }
    const now = nowIso(this.now)
    const members = normalizeMembers(input.members)
    if (
      members.some(
        (member) =>
          member.role === 'owner' && member.kind === 'peer' && member.node_id !== this.hostNodeId,
      )
    ) {
      throw new Error(tr('room.owner_must_be_local'))
    }
    // A new room always has an owner. Prefer an explicitly assigned role; when
    // the caller omits one, promote the first human member (legacy rooms keep
    // the neutral `member` default when they load from disk).
    if (!members.some((member) => member.role === 'owner')) {
      const firstUser = members.find((member) => member.kind === 'user')
      if (firstUser) firstUser.role = 'owner'
    }
    const room: RoomRecord = {
      id,
      name,
      description: input.description?.trim() ?? '',
      ...(this.hostNodeId ? { host_node_id: this.hostNodeId } : {}),
      members,
      default_unmentioned_policy: normalizePolicy(input.default_unmentioned_policy),
      max_auto_hops: normalizeMaxHops(input.max_auto_hops),
      auto_hops_count: 0,
      kind,
      space_id: spaceId,
      child_room_ids: kind === 'space' ? normalizeChildRoomIds(input.child_room_ids) : [],
      announcement: null,
      board: [],
      revoked_member_ids: [],
      channel_post_policy: normalizePostPolicy(input.channel_post_policy),
      allow_comments: normalizeBoolean(input.allow_comments, true),
      allow_member_dm: normalizeBoolean(input.allow_member_dm, false),
      read_receipts_enabled: normalizeBoolean(input.read_receipts_enabled, false),
      analytics_visibility: normalizeAnalyticsVisibility(input.analytics_visibility),
      max_attachment_bytes: normalizePositiveBytes(
        input.max_attachment_bytes,
        DEFAULT_MAX_ATTACHMENT_BYTES,
      ),
      max_room_storage_bytes: normalizePositiveBytes(
        input.max_room_storage_bytes,
        DEFAULT_MAX_ROOM_STORAGE_BYTES,
      ),
      created_at: now,
      updated_at: now,
    }
    this.rooms.set(room.id, room)
    if (spaceId) {
      const parent = this.rooms.get(spaceId)!
      if (!parent.child_room_ids.includes(room.id)) parent.child_room_ids.push(room.id)
    }
    this.persist()
    return this.copyRoom(room)
  }

  updateRoom(roomId: string, patch: RoomUpdatePatch): RoomRecord {
    const id = roomId.trim()
    const existing = this.rooms.get(id)
    if (!existing) throw new Error(tr('room.missing', { id }))
    this.assertRoomNotMigrated(existing)
    const name = patch.name === undefined ? existing.name : patch.name.trim()
    if (!name) throw new Error(tr('room.name_required'))
    const kind = patch.kind === undefined ? existing.kind : normalizeRoomKind(patch.kind)
    let spaceId = existing.space_id
    if (patch.space_id !== undefined) {
      spaceId = patch.space_id === null ? null : patch.space_id.trim() || null
      if (spaceId === id) throw new Error(tr('room.space_self', { id }))
      if (spaceId) {
        const parent = this.rooms.get(spaceId)
        if (!parent) throw new Error(tr('room.space_missing', { id: spaceId }))
        if (parent.kind !== 'space') {
          throw new Error(tr('room.space_not_space', { id: spaceId }))
        }
      }
    }
    const updated: RoomRecord = {
      ...existing,
      name,
      description:
        patch.description === undefined ? existing.description : String(patch.description),
      members:
        patch.members === undefined
          ? existing.members
          : normalizeMembersForUpdate(patch.members, existing.members),
      default_unmentioned_policy:
        patch.default_unmentioned_policy === undefined
          ? existing.default_unmentioned_policy
          : normalizePolicy(patch.default_unmentioned_policy),
      max_auto_hops:
        patch.max_auto_hops === undefined
          ? existing.max_auto_hops
          : normalizeMaxHops(patch.max_auto_hops),
      kind,
      space_id: spaceId,
      child_room_ids:
        kind === 'space'
          ? patch.child_room_ids === undefined
            ? existing.child_room_ids
            : normalizeChildRoomIds(patch.child_room_ids)
          : [],
      channel_post_policy:
        patch.channel_post_policy === undefined
          ? existing.channel_post_policy
          : normalizePostPolicy(patch.channel_post_policy),
      allow_comments:
        patch.allow_comments === undefined
          ? existing.allow_comments
          : Boolean(patch.allow_comments),
      allow_member_dm:
        patch.allow_member_dm === undefined
          ? existing.allow_member_dm
          : Boolean(patch.allow_member_dm),
      read_receipts_enabled:
        patch.read_receipts_enabled === undefined
          ? existing.read_receipts_enabled
          : Boolean(patch.read_receipts_enabled),
      analytics_visibility:
        patch.analytics_visibility === undefined
          ? existing.analytics_visibility
          : normalizeAnalyticsVisibility(patch.analytics_visibility),
      max_attachment_bytes:
        patch.max_attachment_bytes === undefined
          ? existing.max_attachment_bytes
          : normalizePositiveBytes(patch.max_attachment_bytes, existing.max_attachment_bytes),
      max_room_storage_bytes:
        patch.max_room_storage_bytes === undefined
          ? existing.max_room_storage_bytes
          : normalizePositiveBytes(patch.max_room_storage_bytes, existing.max_room_storage_bytes),
      updated_at: nowIso(this.now),
    }
    if (patch.members !== undefined) {
      const activeMembers = updated.members.filter((member) => member.status === 'active')
      const nextIds = new Set(activeMembers.map((member) => member.id))
      const nextAliases = new Set(activeMembers.flatMap(memberAliases))
      const removed = existing.members
        .filter((member) => !nextIds.has(member.id))
        .flatMap(memberAliases)
      updated.members = activeMembers
      updated.revoked_member_ids = [
        ...new Set([...(existing.revoked_member_ids ?? []), ...removed]),
      ].filter((memberId) => !nextAliases.has(memberId))
    }
    if (spaceId !== existing.space_id) {
      if (existing.space_id) {
        const oldParent = this.rooms.get(existing.space_id)
        if (oldParent) {
          oldParent.child_room_ids = oldParent.child_room_ids.filter((child) => child !== id)
        }
      }
      if (spaceId) {
        const parent = this.rooms.get(spaceId)
        if (parent && !parent.child_room_ids.includes(id)) parent.child_room_ids.push(id)
      }
    }
    this.rooms.set(id, updated)
    this.persist()
    this.emitRoomEvent({ type: 'room.updated', room: this.copyRoom(updated) })
    return this.copyRoom(updated)
  }

  deleteRoom(roomId: string, caller?: RoomCallerInput): boolean {
    const id = roomId.trim()
    const existing = this.rooms.get(id)
    if (!existing) return false
    this.assertRoomNotMigrated(existing)
    if (caller !== undefined) {
      const member = this.resolveCaller(existing, caller)
      this.requireRole(existing, member, ['owner'])
    }
    if (existing.space_id) {
      const parent = this.rooms.get(existing.space_id)
      if (parent) {
        parent.child_room_ids = parent.child_room_ids.filter((child) => child !== id)
      }
    }
    this.rooms.delete(id)
    this.persist()
    try {
      this.mailbox.deleteChannelMessages(roomChannelKey(id))
    } catch (err) {
      log.warn(`room ${id}: mailbox cleanup failed:`, err)
    }
    try {
      this.attachments?.deleteRoomAttachments(id)
    } catch (err) {
      log.warn(`room ${id}: attachment cleanup failed:`, err)
    }
    try {
      this.analytics?.deleteRoomAnalytics(id)
    } catch (err) {
      log.warn(`room ${id}: analytics cleanup failed:`, err)
    }
    this.emitRoomEvent({ type: 'room.deleted', room_id: id })
    return true
  }

  // -------------------------------------------------------------------------
  // Room host migration: snapshot export/import and old-host tombstone
  // -------------------------------------------------------------------------

  /**
   * Portable, complete export of one room. Reads only: a migrated tombstone is
   * still exportable so a recovery or a second redirect can read it.
   */
  exportRoomSnapshot(roomId: string, callerId?: string): RoomSnapshot {
    const room = this.requireRoom(roomId)
    if (callerId?.trim()) this.requireOwner(room, callerId.trim())
    const channel = roomChannelKey(room.id)
    return {
      snapshot_version: ROOM_SNAPSHOT_VERSION,
      exported_at: nowIso(this.now),
      source_host_node_id: this.hostNodeId ?? room.host_node_id ?? null,
      room: structuredClone(room),
      messages: this.mailbox.exportChannelMessages(channel),
      cursors: this.mailbox.listCursorsForChannel(channel),
      attachments: this.attachments?.listRoomAttachments(room.id) ?? [],
    }
  }

  /**
   * Remap members so room governance survives a host move:
   * - the old host's local `main`/`sprite` actors become `peer` members that
   *   point back at the source node;
   * - the new host's former `peer` actors become ordinary local actors;
   * - humans, local agents, and third-party peers are preserved as-is.
   */
  private remapSnapshotMembers(
    rawMembers: readonly RoomMember[],
    sourceHostNodeId: string,
    targetHostNodeId: string,
  ): RoomMember[] {
    const members = normalizeMembers(rawMembers)
    const out: RoomMember[] = []
    const seen = new Set<string>()
    for (const member of members) {
      let next: RoomMember = { ...member }
      if (member.kind === 'main' || member.kind === 'sprite') {
        const remoteActor =
          member.kind === 'main'
            ? 'main'
            : member.id.startsWith('sprite:')
              ? member.id
              : `sprite:${member.id}`
        next = {
          ...member,
          id: `${remoteActor}@${sourceHostNodeId}`,
          kind: 'peer',
          node_id: sourceHostNodeId,
          remote_actor: remoteActor,
        }
        if (
          next.participant_id &&
          (next.participant_id === remoteActor || next.participant_id.startsWith('sprite:'))
        ) {
          delete next.participant_id
        }
      } else if (member.kind === 'peer') {
        const peerNodeId = member.node_id?.trim() || memberNodeIdFromId(member.id)
        if (peerNodeId === targetHostNodeId) {
          const remoteActor =
            member.remote_actor?.trim() ||
            (member.id.includes('@') ? member.id.slice(0, member.id.lastIndexOf('@')) : 'main') ||
            'main'
          const isMain = remoteActor === 'main'
          const localId = isMain
            ? 'main'
            : remoteActor.startsWith('sprite:')
              ? remoteActor
              : `sprite:${remoteActor}`
          next = {
            ...member,
            id: localId,
            kind: isMain ? 'main' : 'sprite',
            ...(isMain ? {} : { participant_id: localId }),
          }
          delete next.node_id
          delete next.remote_actor
        }
      }
      if (seen.has(next.id)) throw new Error(tr('room.member_duplicate', { id: next.id }))
      seen.add(next.id)
      out.push(next)
    }
    return out
  }

  /**
   * Import a snapshot exported by `exportRoomSnapshot`. Re-importing the same
   * room is idempotent: duplicate messages/cursors are skipped, existing local
   * attachment blobs are kept, and the returned `pending_attachments` lists
   * exactly the blobs the caller still has to stream to this host.
   */
  importRoomSnapshot(
    snapshot: RoomSnapshot,
    options: {
      newRoomId?: string
      newHostNodeId?: string
      addressMappings?: readonly EndpointAddressMapping[]
      remapMembers?: boolean
    } = {},
  ): {
    room: RoomRecord
    imported_messages: number
    skipped_messages: number
    imported_cursors: number
    pending_attachments: RoomAttachmentRecord[]
  } {
    const parsedSnapshot = snapshot as unknown as Record<string, unknown> | null
    if (
      !parsedSnapshot ||
      typeof parsedSnapshot !== 'object' ||
      Number(parsedSnapshot['snapshot_version']) !== ROOM_SNAPSHOT_VERSION ||
      !asRecord(parsedSnapshot['room'])
    ) {
      throw new Error(tr('room.import_invalid'))
    }
    const snapshotRecord = snapshot
    const targetRoomId = (options.newRoomId?.trim() || snapshotRecord.room.id || '').trim()
    if (!ROOM_ID_PATTERN.test(targetRoomId)) {
      throw new Error(tr('room.invalid_id', { id: targetRoomId }))
    }
    const existing = this.rooms.get(targetRoomId)
    if (existing?.migrated_to) {
      throw new Error(tr('room.import_conflict_migrated', { id: targetRoomId }))
    }
    const rawSourceHost =
      snapshotRecord.source_host_node_id || snapshotRecord.room.host_node_id || null
    const sourceHostNodeId = typeof rawSourceHost === 'string' ? rawSourceHost.trim() : ''
    const targetHostNodeId = options.newHostNodeId?.trim() || this.hostNodeId?.trim() || ''
    let members = normalizeMembers(snapshotRecord.room.members)
    if (
      options.remapMembers !== false &&
      sourceHostNodeId &&
      targetHostNodeId &&
      sourceHostNodeId !== targetHostNodeId
    ) {
      members = this.remapSnapshotMembers(members, sourceHostNodeId, targetHostNodeId)
    }
    const now = nowIso(this.now)
    const imported = normalizePersistedRoom({
      ...snapshotRecord.room,
      id: targetRoomId,
      ...(targetHostNodeId ? { host_node_id: targetHostNodeId } : { host_node_id: undefined }),
      members,
      migrated_to: null,
      updated_at: now,
    })
    if (!imported) throw new Error(tr('room.import_invalid'))
    const importResult = this.mailbox.importChannelSnapshot(
      roomChannelKey(imported.id),
      Array.isArray(snapshotRecord.messages) ? snapshotRecord.messages : [],
      Array.isArray(snapshotRecord.cursors) ? snapshotRecord.cursors : [],
    )
    this.rooms.set(imported.id, imported)
    this.reconcileSpaces()
    this.persist()
    const pendingAttachments: RoomAttachmentRecord[] = []
    for (const attachment of Array.isArray(snapshotRecord.attachments)
      ? snapshotRecord.attachments
      : []) {
      const attachmentId =
        attachment && typeof attachment.attachment_id === 'string'
          ? attachment.attachment_id.trim()
          : ''
      if (!attachmentId) continue
      if (this.attachments?.hasAttachment(imported.id, attachmentId)) continue
      pendingAttachments.push({ ...attachment, room_id: imported.id })
    }
    this.emitRoomEvent({ type: 'room.updated', room: this.copyRoom(imported) })
    return {
      room: this.copyRoom(imported),
      imported_messages: importResult.imported_messages,
      skipped_messages: importResult.skipped_messages,
      imported_cursors: importResult.imported_cursors,
      pending_attachments: pendingAttachments,
    }
  }

  /**
   * Turn the old host into a read-only tombstone that redirects every client to
   * the new host. All mutations then throw `RoomMigratedError`, while reads and
   * exports keep working for late/offline clients.
   */
  async markRoomMigrated(
    roomId: string,
    input: {
      new_host_node_id: string
      new_host_name?: string
      new_host_endpoints: readonly string[]
      new_room_id?: string
      address_mappings?: readonly EndpointAddressMapping[]
      reason?: string
      migrated_by?: string
    },
    callerId?: string,
  ): Promise<{ room: RoomRecord; tombstone: RoomMigrationTombstone }> {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    if (callerId?.trim()) this.requireOwner(room, callerId.trim())
    const newHostNodeId = String(input.new_host_node_id ?? '').trim()
    if (!newHostNodeId) throw new Error(tr('room.migration_target_required'))
    const endpoints = [
      ...new Set(
        (Array.isArray(input.new_host_endpoints) ? input.new_host_endpoints : [])
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ]
    if (endpoints.length === 0) throw new Error(tr('room.migration_endpoints_required'))
    const newRoomId = input.new_room_id?.trim() || room.id
    if (!ROOM_ID_PATTERN.test(newRoomId)) {
      throw new Error(tr('room.invalid_id', { id: newRoomId }))
    }
    const addressMappings = normalizeEndpointAddressMappings(input.address_mappings)
    const newHostName = input.new_host_name?.trim() ?? ''
    const reason = input.reason?.trim() ?? ''
    const tombstone: RoomMigrationTombstone = {
      new_host_node_id: newHostNodeId,
      ...(newHostName ? { new_host_name: newHostName } : {}),
      new_host_endpoints: endpoints,
      new_room_id: newRoomId,
      ...(addressMappings.length > 0 ? { address_mappings: addressMappings } : {}),
      migrated_at: nowIso(this.now),
      migrated_by: input.migrated_by?.trim() || callerId?.trim() || 'admin',
      ...(reason ? { reason } : {}),
    }
    room.migrated_to = tombstone
    room.updated_at = tombstone.migrated_at
    this.rooms.set(room.id, room)
    this.persist()
    const visibleRoom = this.copyRoom(room)
    this.emitRoomEvent({
      type: 'room.migrated',
      room: visibleRoom,
      tombstone: deepClone(tombstone),
    })
    if (this.onRoomMigrated) {
      try {
        await this.onRoomMigrated(this.copyRoom(room), deepClone(tombstone))
      } catch (err) {
        log.warn(`room ${room.id}: migration notification failed:`, err)
      }
    }
    return { room: visibleRoom, tombstone: deepClone(tombstone) }
  }

  inviteMember(roomId: string, caller: RoomCallerInput, input: RoomInviteInput): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    const invite = normalizeMember(input.member)
    if (invite.role === 'owner') throw new Error(tr('room.owner_role_forbidden'))
    const historyMode = normalizeHistoryMode(input.history_mode)
    const currentSeq = this.latestSeq(room.id)
    const joinedAtSeq = currentSeq
    const requestedHistoryFromSeq =
      historyMode === 'all'
        ? 0
        : historyMode === 'recent_20'
          ? Math.max(1, currentSeq - 19)
          : currentSeq + 1
    // Regular members may invite new members, but cannot share history predating
    // what the inviter themselves are allowed to see.
    const historyVisibleFromSeq =
      actor.role === 'member'
        ? Math.max(actor.history_visible_from_seq, requestedHistoryFromSeq)
        : requestedHistoryFromSeq
    const existing = room.members.find((member) => member.id === invite.id)
    if (
      actor.role !== 'owner' &&
      (invite.role === 'admin' || (existing && existing.role !== 'member'))
    ) {
      this.requireRole(room, actor, ['owner'])
    }
    const aliases = new Set(memberAliases(invite))
    if (
      room.members.some(
        (member) => member.id !== invite.id && memberAliases(member).some((id) => aliases.has(id)),
      )
    ) {
      throw new Error(tr('room.member_duplicate', { id: invite.id }))
    }
    const wasRevoked = (room.revoked_member_ids ?? []).some((id) => aliases.has(id))
    if (wasRevoked) {
      // Only owners or admins may reinstate a kicked/revoked member.
      this.requireRole(room, actor, ['owner', 'admin'])
    }
    room.revoked_member_ids = (room.revoked_member_ids ?? []).filter((id) => !aliases.has(id))
    if (existing) {
      existing.display_name = invite.display_name
      existing.attention_mode = invite.attention_mode
      existing.role = invite.role === 'admin' ? 'admin' : existing.role
      existing.status = 'active'
      if (invite.participant_id) existing.participant_id = invite.participant_id
    } else {
      room.members.push({
        ...invite,
        role: invite.role === 'admin' ? 'admin' : 'member',
        status: 'active',
        joined_at_seq: joinedAtSeq,
        history_visible_from_seq: historyVisibleFromSeq,
      })
    }
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.member.changed',
      room: this.copyRoom(room),
      action: 'invited',
      member_id: invite.id,
    })
    return this.copyRoom(room)
  }

  kickMember(roomId: string, caller: RoomCallerInput, targetMemberId: string): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    this.requireRole(room, actor, ['owner', 'admin'])
    const targetId = targetMemberId.trim()
    const target = room.members.find((member) => member.id === targetId)
    if (!target)
      throw new Error(tr('room.member_not_active', { member: targetId, room: room.name }))
    if (target.id === actor.id) throw new Error(tr('room.cannot_kick_self'))
    if (target.role === 'owner') throw new Error(tr('room.cannot_kick_owner'))
    if (actor.role === 'admin' && target.role !== 'member') {
      throw new Error(
        tr('room.role_forbidden', { role: actor.role, room: room.name, allowed: 'member' }),
      )
    }
    room.members = room.members.filter((member) => member.id !== target.id)
    room.revoked_member_ids = [
      ...new Set([...(room.revoked_member_ids ?? []), ...memberAliases(target)]),
    ]
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.member.changed',
      room: this.copyRoom(room),
      action: 'kicked',
      member_id: target.id,
    })
    return this.copyRoom(room)
  }

  leaveRoom(roomId: string, caller: RoomCallerInput): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    if (actor.role === 'owner' && room.members.length > 1) {
      throw new Error(tr('room.owner_must_transfer_before_leave', { room: room.name }))
    }
    room.members = room.members.filter((member) => member.id !== actor.id)
    room.revoked_member_ids = [
      ...new Set([...(room.revoked_member_ids ?? []), ...memberAliases(actor)]),
    ]
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.member.changed',
      room: this.copyRoom(room),
      action: 'left',
      member_id: actor.id,
    })
    return this.copyRoom(room)
  }

  setMemberRole(
    roomId: string,
    caller: RoomCallerInput,
    targetMemberId: string,
    role: 'admin' | 'member',
  ): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    this.requireRole(room, actor, ['owner'])
    if (role !== 'admin' && role !== 'member') {
      throw new Error(tr('room.role_invalid', { role: String(role) }))
    }
    const target = room.members.find((member) => member.id === targetMemberId.trim())
    if (!target) {
      throw new Error(
        tr('room.member_not_active', { member: targetMemberId.trim(), room: room.name }),
      )
    }
    if (target.id === actor.id) throw new Error(tr('room.cannot_change_own_role'))
    if (target.role === 'owner') throw new Error(tr('room.cannot_change_owner_role'))
    target.role = role
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.member.changed',
      room: this.copyRoom(room),
      action: 'role_changed',
      member_id: target.id,
    })
    return this.copyRoom(room)
  }

  transferOwner(roomId: string, caller: RoomCallerInput, targetMemberId: string): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    this.requireRole(room, actor, ['owner'])
    const target = room.members.find((member) => member.id === targetMemberId.trim())
    if (!target) {
      throw new Error(
        tr('room.member_not_active', { member: targetMemberId.trim(), room: room.name }),
      )
    }
    if (target.id === actor.id) throw new Error(tr('room.transfer_self'))
    if (target.kind === 'peer' && target.node_id !== this.hostNodeId) {
      throw new Error(tr('room.owner_must_be_local'))
    }
    target.role = 'owner'
    actor.role = 'admin'
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.member.changed',
      room: this.copyRoom(room),
      action: 'owner_transferred',
      member_id: target.id,
    })
    return this.copyRoom(room)
  }

  async setAnnouncement(
    roomId: string,
    caller: RoomCallerInput,
    input: { content: string; mention_all?: boolean },
  ): Promise<RoomRecord> {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    this.requireRole(room, actor, ['owner', 'admin'])
    const content = String(input.content ?? '').trim()
    if (!content) return this.clearAnnouncement(room.id, caller)
    room.announcement = {
      content,
      updated_by: actor.id,
      updated_by_name: actor.display_name,
      updated_at: nowIso(this.now),
      version: (room.announcement?.version ?? 0) + 1,
    }
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.announcement.updated',
      room: this.copyRoom(room),
      announcement: deepClone(room.announcement),
    })
    if (input.mention_all === true) {
      await this.postMessage(room.id, {
        speaker_kind: actor.kind,
        speaker_id: actor.participant_id?.trim() || actor.id,
        speaker_name: actor.display_name,
        content: tr('room.announcement_notice', {
          version: room.announcement.version,
          content,
        }),
        mentions: ['all'],
      })
    }
    return this.copyRoom(this.requireRoom(room.id))
  }

  clearAnnouncement(roomId: string, caller: RoomCallerInput): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    this.requireRole(room, actor, ['owner', 'admin'])
    room.announcement = null
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.announcement.updated',
      room: this.copyRoom(room),
      announcement: null,
    })
    return this.copyRoom(room)
  }

  upsertBoardItem(
    roomId: string,
    caller: RoomCallerInput,
    input: {
      id?: string
      title: string
      content?: string
      status?: RoomBoardItemStatus
      assignee_id?: string
      pinned_message_id?: string
    },
  ): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    if (input.pinned_message_id?.trim()) {
      const pinned = this.mailbox.getMessage(input.pinned_message_id)
      // Legacy clients may reserve a future external message ID. Validate any
      // stored row strictly, but retain that unresolved placeholder behavior.
      if (pinned)
        this.requireRoomMessage(room, input.pinned_message_id, actor.history_visible_from_seq)
    }
    const title = String(input.title ?? '').trim()
    if (!title) throw new Error(tr('room.board_title_required'))
    const status =
      input.status === undefined
        ? null
        : input.status === null
          ? null
          : normalizeBoardStatus(input.status)
    const itemId = input.id?.trim() || `bi_${randomBytes(6).toString('hex')}`
    if (!BOARD_ITEM_ID_PATTERN.test(itemId)) {
      throw new Error(tr('room.board_item_id_invalid', { id: itemId }))
    }
    const now = nowIso(this.now)
    const existing = room.board.find((item) => item.id === itemId)
    if (existing) {
      existing.title = title
      if (input.content !== undefined) existing.content = String(input.content)
      if (input.status !== undefined) existing.status = status
      if (input.assignee_id !== undefined) {
        if (input.assignee_id.trim()) existing.assignee_id = input.assignee_id.trim()
        else delete existing.assignee_id
      }
      if (input.pinned_message_id !== undefined) {
        if (input.pinned_message_id.trim()) {
          existing.pinned_message_id = input.pinned_message_id.trim()
        } else {
          delete existing.pinned_message_id
        }
      }
      existing.updated_at = now
    } else {
      room.board.push({
        id: itemId,
        title,
        content: input.content === undefined ? '' : String(input.content),
        status,
        ...(input.assignee_id?.trim() ? { assignee_id: input.assignee_id.trim() } : {}),
        ...(input.pinned_message_id?.trim()
          ? { pinned_message_id: input.pinned_message_id.trim() }
          : {}),
        created_by: actor.id,
        created_at: now,
        updated_at: now,
      })
    }
    room.updated_at = now
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.board.updated',
      room: this.copyRoom(room),
      board: deepClone(room.board),
    })
    return this.copyRoom(room)
  }

  deleteBoardItem(roomId: string, caller: RoomCallerInput, itemId: string): RoomRecord {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    const id = itemId.trim()
    const item = room.board.find((candidate) => candidate.id === id)
    if (!item) throw new Error(tr('room.board_item_missing', { id }))
    const allowed = actor.role === 'owner' || actor.role === 'admin' || item.created_by === actor.id
    if (!allowed) {
      throw new Error(tr('room.board_delete_forbidden', { id }))
    }
    room.board = room.board.filter((candidate) => candidate.id !== id)
    room.updated_at = nowIso(this.now)
    this.rooms.set(room.id, room)
    this.persist()
    this.emitRoomEvent({
      type: 'room.board.updated',
      room: this.copyRoom(room),
      board: deepClone(room.board),
    })
    return this.copyRoom(room)
  }

  private findSender(room: RoomRecord, input: RoomPostInput): RoomMember {
    const speakerId = input.speaker_id.trim()
    if (room.revoked_member_ids?.includes(speakerId)) {
      throw new Error(tr('room.member_missing', { speaker: speakerId, room: room.name }))
    }
    // A forwarded peer post carries its exact origin. Match that pair before
    // the ordinary kind lookup so a remote sprite can never be confused with a
    // local sprite that happens to share an id.
    const speakerNodeId = input.speaker_node_id?.trim() ?? ''
    const speakerActor = input.speaker_actor?.trim() ?? ''
    if (speakerNodeId && speakerActor) {
      const remote = room.members.find(
        (candidate) =>
          candidate.status === 'active' &&
          candidate.node_id === speakerNodeId &&
          (candidate.remote_actor?.trim() || candidate.id) === speakerActor,
      )
      if (
        remote &&
        remote.kind === 'peer' &&
        input.speaker_kind === 'peer' &&
        remote.id === speakerId
      )
        return remote
      throw new Error(tr('room.member_missing', { speaker: speakerId, room: room.name }))
    }
    const member = activeMember(room, speakerId, input.speaker_kind)
    if (member) return member
    // Only the unambiguous DSH human seat supports participant rotation. Once
    // a human has left, an unbound participant must not inherit another seat.
    const transient =
      speakerId.startsWith('participant:') || speakerId === 'api:user' || speakerId === 'user'
    if (input.speaker_kind === 'user' && transient && !room.revoked_member_ids?.length) {
      const users = room.members.filter(
        (candidate) => candidate.kind === 'user' && candidate.status === 'active',
      )
      if (users.length === 1) return users[0]!
      if (users.length > 1 || room.members.some((candidate) => candidate.kind === 'user')) {
        throw new Error(tr('room.member_missing', { speaker: speakerId, room: room.name }))
      }
      // A legacy room may predate the human-member record entirely.
      return {
        id: speakerId || 'user',
        kind: 'user',
        role: 'member',
        status: 'active',
        display_name: input.speaker_name?.trim() || 'User',
        attention_mode: 'immediate',
        joined_at_seq: 0,
        history_visible_from_seq: 0,
      }
    }
    throw new Error(tr('room.member_missing', { speaker: speakerId, room: room.name }))
  }

  /** Public predicate mirroring the module-level `isMentionAll` helper. */
  isMentionAll(text: string, explicit?: readonly string[]): boolean {
    return isMentionAll(text, explicit)
  }

  /**
   * Resolves explicit mentions and `@<id>` / `@<display_name>` tokens in the
   * text against room members. Longest tokens win so `@frontend-lead` is not
   * partially matched by `@frontend`.
   */
  resolveMentions(room: RoomRecord, text: string, explicit?: readonly string[]): RoomMember[] {
    const active = room.members.filter((member) => member.status === 'active')
    if (isMentionAll(text, explicit)) return active.map((member) => ({ ...member }))
    const resolved = new Set<string>()
    const byExactId = new Map<string, RoomMember>()
    const byDisplayName = new Map<string, RoomMember[]>()
    for (const member of active) {
      const idTokens = [
        member.id,
        member.participant_id ?? '',
        ...(member.kind === 'sprite' && !member.id.startsWith('sprite:')
          ? [`sprite:${member.id}`]
          : []),
      ]
      for (const token of idTokens) {
        const normalized = token.trim().toLowerCase().replace(/^@/, '')
        if (!normalized) continue
        byExactId.set(normalized, member)
      }
      const displayKey = member.display_name.trim().toLowerCase().replace(/^@/, '')
      if (displayKey) {
        const list = byDisplayName.get(displayKey) ?? []
        list.push(member)
        byDisplayName.set(displayKey, list)
      }
    }
    // When explicit member IDs are provided, suppress ambiguous @display_name
    // text fallback for those display names so duplicate-named teammates (e.g.
    // two CoWorkers both named "搭档") do not all wake up at once.
    const suppressedNames = new Set<string>()
    for (const raw of explicit ?? []) {
      const key = String(raw).trim().toLowerCase().replace(/^@/, '')
      if (!key) continue
      const exact = byExactId.get(key)
      if (exact) {
        resolved.add(exact.id)
        const nameKey = exact.display_name.trim().toLowerCase().replace(/^@/, '')
        if (nameKey) suppressedNames.add(nameKey)
        continue
      }
      const named = byDisplayName.get(key)
      if (named) {
        for (const member of named) resolved.add(member.id)
      }
    }
    const idCandidates = [...byExactId.entries()]
      .map(([token, member]) => ({ token, member }))
      .sort((a, b) => b.token.length - a.token.length)
    for (const candidate of idCandidates) {
      const escaped = candidate.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const expression = new RegExp(`@${escaped}(?![A-Za-z0-9_:@-])`, 'iu')
      if (expression.test(text)) {
        resolved.add(candidate.member.id)
        const nameKey = candidate.member.display_name.trim().toLowerCase().replace(/^@/, '')
        if (nameKey) suppressedNames.add(nameKey)
      }
    }
    const nameCandidates = [...byDisplayName.entries()]
      .filter(([token]) => !suppressedNames.has(token))
      .sort((a, b) => b[0].length - a[0].length)
    for (const [token, members] of nameCandidates) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const expression = new RegExp(`@${escaped}(?![A-Za-z0-9_:-])`, 'iu')
      if (expression.test(text)) {
        for (const member of members) resolved.add(member.id)
      }
    }
    return active.filter((member) => resolved.has(member.id))
  }

  private mentionTokens(members: RoomMember[]): string[] {
    const tokens = new Set<string>()
    for (const member of members) {
      tokens.add(member.id)
      const owner = memberOwnerId(member)
      if (owner) tokens.add(owner)
    }
    return [...tokens]
  }

  /**
   * Room-scoped inbound rendering for AI members. An active announcement is a
   * per-room prefix rather than a global system pin, so it only enters context
   * when this room is actually read or wakes its member.
   */
  private renderInbound(
    room: RoomRecord,
    speaker: string,
    content: string,
    context: {
      replyToId?: string | null
      threadRootId?: string | null
      role?: RoomMemberRole
      minSeq?: number
    } = {},
  ): string {
    const lines: string[] = []
    if (room.announcement?.content) {
      lines.push(
        tr('room.inbound_announcement', {
          version: room.announcement.version,
          content: room.announcement.content,
        }),
      )
    }
    if (context.replyToId) {
      const target = this.mailbox.getMessage(context.replyToId)
      if (
        target &&
        target.channel_key === roomChannelKey(room.id) &&
        target.seq >= (context.minSeq ?? 0)
      ) {
        lines.push(
          tr('room.inbound_reply_context', {
            seq: target.seq,
            speaker: target.speaker_name,
            excerpt: truncateExcerpt(target.content),
          }),
        )
      }
    }
    if (context.threadRootId) {
      const target = this.mailbox.getMessage(context.threadRootId)
      if (
        target &&
        target.channel_key === roomChannelKey(room.id) &&
        target.seq >= (context.minSeq ?? 0)
      ) {
        lines.push(
          tr('room.inbound_thread_context', {
            seq: target.seq,
            speaker: target.speaker_name,
            excerpt: truncateExcerpt(target.content),
          }),
        )
      }
    }
    if (context.role) {
      lines.push(
        tr('room.inbound_role_hint', {
          channel_id: roomChannelKey(room.id),
          role: context.role,
        }),
      )
    }
    lines.push(tr('room.inbound_message', { room: room.name, speaker, content }))
    return lines.join('\n')
  }

  private requireRoomMessage(room: RoomRecord, messageId: string, minSeq = 0): MailboxMessage {
    const id = messageId.trim()
    const message = this.mailbox.getMessage(id)
    if (!message || message.channel_key !== roomChannelKey(room.id) || message.seq < minSeq) {
      throw new Error(tr('room.message_missing', { id }))
    }
    return message
  }

  private messageBelongsToMember(message: MailboxMessage, member: RoomMember): boolean {
    if (message.extra['member_id'] === member.id) return true
    if (message.speaker_id === member.id) return true
    if (member.participant_id && message.speaker_id === member.participant_id) return true
    if (member.kind === 'sprite' && message.speaker_id === `sprite:${member.id}`) return true
    return false
  }

  /** Light, non-waking inbox notice so an AI does not act on stale text. */
  private notifyAiAboutEdit(room: RoomRecord, message: MailboxMessage): void {
    const notice = tr('room.edit_notice', {
      seq: message.seq,
      version: message.edit_version,
    })
    for (const member of room.members) {
      if (member.status !== 'active' || member.history_visible_from_seq > message.seq) continue
      if (member.kind !== 'main' && member.kind !== 'sprite') continue
      const ownerId = memberOwnerId(member)
      if (!ownerId) continue
      const target = this.router.getOwner(ownerId)
      if (!target) continue
      try {
        target.inbox.push(
          {
            participant_id: roomChannelKey(room.id),
            content: notice,
            conversation_id: null,
            source: 'room',
            raw: {
              channel_key: roomChannelKey(room.id),
              room_id: room.id,
              mailbox_seq: message.seq,
              message_id: message.message_id,
              edit_version: message.edit_version,
              attention_route: 'edit_notice',
            },
          },
          { wake: false },
        )
      } catch (err) {
        log.warn(`room ${room.id}: edit notice for ${ownerId} failed:`, err)
      }
    }
  }

  /**
   * Resolve posted attachments against the room's content-addressed store.
   *
   * A client that uploaded bytes through the chunked route posts the returned
   * `attachment_id` instead of inline data; the store is then the source of
   * truth for the filename, media type, size, and kind. An id this room does
   * not own is rejected, so a message never advertises a file nobody can
   * download.
   */
  private resolveAttachments(
    roomId: string,
    sender: RoomMember,
    raw: readonly unknown[] | undefined,
  ): unknown[] {
    const out: unknown[] = []
    for (const item of raw ?? []) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const record = { ...(item as Record<string, unknown>) }
      const attachmentId =
        typeof record['attachment_id'] === 'string' ? record['attachment_id'].trim() : ''
      if (!attachmentId) {
        out.push(record)
        continue
      }
      const stored = this.attachments?.getAttachment(roomId, attachmentId, false) ?? null
      if (
        !stored ||
        (stored.message_seq === null
          ? !memberAliases(sender).includes(stored.uploader_id)
          : stored.message_seq < sender.history_visible_from_seq)
      ) {
        throw new Error(tr('room.attachment.not_found', { id: attachmentId, room: roomId }))
      }
      out.push({
        ...record,
        attachment_id: stored.attachment_id,
        filename: stored.filename || String(record['filename'] ?? ''),
        media_type: stored.media_type || String(record['media_type'] ?? ''),
        size: stored.size,
        ...(stored.kind ? { kind: stored.kind } : {}),
      })
    }
    return out
  }

  async postMessage(roomId: string, input: RoomPostInput): Promise<RoomPostResult> {
    const id = roomId.trim()
    const existing = this.rooms.get(id)
    if (!existing) throw new Error(tr('room.missing', { id }))
    this.assertRoomNotMigrated(existing)
    const room = this.copyRoom(existing)
    const sender = this.findSender(room, input)
    const prior = input.message_id ? this.mailbox.getMessage(input.message_id) : null
    if (
      prior &&
      (prior.channel_key !== roomChannelKey(id) ||
        prior.seq < sender.history_visible_from_seq ||
        !this.messageBelongsToMember(prior, sender))
    ) {
      throw new Error(tr('room.message_missing', { id: input.message_id }))
    }
    const speakerName = input.speaker_name?.trim() || sender.display_name
    const content = input.content ?? ''
    let threadRootId = input.thread_root_id?.trim() || null
    const replyToId = input.reply_to_id?.trim() || null
    if (threadRootId) {
      const root = this.requireRoomMessage(room, threadRootId, sender.history_visible_from_seq)
      if (room.kind === 'channel' && room.allow_comments === false) {
        throw new Error(tr('room.comments_disabled', { room: room.name }))
      }
      // Threads are strictly one level: a reply to a reply joins the root's
      // thread instead of building a nested chain.
      threadRootId = root.thread_root_id ?? root.message_id
      if (root.thread_root_id)
        this.requireRoomMessage(room, threadRootId, sender.history_visible_from_seq)
    }
    if (replyToId) this.requireRoomMessage(room, replyToId, sender.history_visible_from_seq)
    if (
      room.kind === 'channel' &&
      room.channel_post_policy === 'admins_only' &&
      !threadRootId &&
      sender.role !== 'owner' &&
      sender.role !== 'admin'
    ) {
      throw new Error(tr('room.channel_post_forbidden', { room: room.name }))
    }
    const mentionAll = isMentionAll(content, input.mentions)
    const mentionedMembers = this.resolveMentions(room, content, input.mentions).filter(
      (member) => !mentionAll || member.id !== sender.id,
    )
    const mentionIds = mentionedMembers.map((member) => member.id)
    const mailboxMentions = this.mentionTokens(mentionedMembers)
    if (mentionAll && !mailboxMentions.includes('all')) mailboxMentions.push('all')
    const attachments = this.resolveAttachments(room.id, sender, input.attachments)
    const message = this.mailbox.appendMessage({
      channel_key: roomChannelKey(room.id),
      channel_label: room.name,
      speaker_kind: input.speaker_kind,
      speaker_id: input.speaker_id.trim(),
      speaker_name: speakerName,
      content,
      attachments,
      mentions: mailboxMentions,
      ...(input.message_id ? { message_id: input.message_id } : {}),
      ...(input.created_at ? { created_at: input.created_at } : {}),
      ...(replyToId ? { reply_to_id: replyToId } : {}),
      ...(threadRootId ? { thread_root_id: threadRootId } : {}),
      ...(input.forwarded_items && input.forwarded_items.length > 0
        ? { forwarded_items: input.forwarded_items }
        : {}),
      extra: {
        ...(input.extra ?? {}),
        room_id: room.id,
        member_id: sender.id,
        mention_member_ids: mentionIds,
        ...(mentionAll ? { mention_all: true } : {}),
        ...(replyToId ? { reply_to_id: replyToId } : {}),
        ...(threadRootId ? { thread_root_id: threadRootId } : {}),
        ...(input.speaker_node_id ? { speaker_node_id: input.speaker_node_id } : {}),
        ...(input.speaker_actor ? { speaker_actor: input.speaker_actor } : {}),
      },
    })
    // Pin uploaded files to the posted sequence so LRU pruning keeps them.
    for (const attachment of message.attachments) {
      if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) continue
      const attachmentId = (attachment as Record<string, unknown>)['attachment_id']
      if (typeof attachmentId === 'string' && attachmentId) {
        this.attachments?.attachToMessage(room.id, attachmentId, message.seq)
      }
    }
    try {
      this.analytics?.recordRoomMessage({
        roomId: room.id,
        memberId: sender.id,
        speakerKind: input.speaker_kind,
        isThread: Boolean(threadRootId),
        createdAt: message.created_at,
      })
      for (const attachment of attachments) {
        const bytes =
          attachment && typeof attachment === 'object'
            ? Number((attachment as Record<string, unknown>)['size'])
            : Number.NaN
        this.analytics?.recordRoomEvent({
          roomId: room.id,
          kind: 'attachment',
          ...(Number.isFinite(bytes) && bytes > 0 ? { bytes: Math.trunc(bytes) } : {}),
          createdAt: message.created_at,
        })
      }
    } catch (err) {
      log.warn(`room ${id}: analytics recording failed:`, err)
    }

    const isUser = input.speaker_kind === 'user'
    const nextHops = isUser ? 0 : existing.auto_hops_count + 1
    const updatedRoom: RoomRecord = {
      ...existing,
      auto_hops_count: nextHops,
      updated_at: nowIso(this.now),
    }
    this.rooms.set(id, updatedRoom)
    this.persist()
    const visibleRoom = this.copyRoom(updatedRoom)
    try {
      await this.onRoomMessage?.({
        type: 'room.message',
        room: this.copyRoom(updatedRoom),
        message,
        mentions: mentionIds,
      })
    } catch (err) {
      log.warn(`room.message broadcast for ${id} failed:`, err)
    }

    const loopBreaker =
      !isUser && updatedRoom.max_auto_hops > 0 && nextHops > updatedRoom.max_auto_hops
    const deliveries: RoomDelivery[] = []
    for (const member of updatedRoom.members) {
      if (
        member.status !== 'active' ||
        member.id === sender.id ||
        message.seq < member.history_visible_from_seq
      )
        continue
      const isMention = mentionedMembers.some((item) => item.id === member.id)
      // The role hint is recipient-scoped: the same message renders a different
      // hint for an owner, an administrator, and a regular member.
      const renderedInbound = this.renderInbound(visibleRoom, speakerName, content, {
        replyToId,
        threadRootId,
        role: member.role,
        minSeq: member.history_visible_from_seq,
      })
      if (member.kind === 'local_agent') {
        if (!isMention || loopBreaker || !this.forwardLocalAgent) continue
        const participantId = member.participant_id?.trim() || member.id
        try {
          await this.forwardLocalAgent({
            room: visibleRoom,
            member: { ...member },
            participant_id: participantId,
            content: renderedInbound,
            message,
            mentions: mentionIds,
          })
        } catch (err) {
          log.warn(`local agent ${participantId} in room ${id} failed:`, err)
        }
        continue
      }
      if (member.kind !== 'main' && member.kind !== 'sprite') continue
      const ownerId = memberOwnerId(member)
      if (!ownerId) continue
      let attentionMode: RoomMemberAttentionMode = member.attention_mode
      if (mentionAll) {
        // `@all` is an ambient broadcast: it refreshes every member's unread
        // tray instead of interrupting a turn, so nobody's context is spent on
        // a message that was addressed to the whole room. A human L0 lock
        // still wins over this room policy.
        attentionMode = 'badge'
      } else if (threadRootId) {
        // A thread reply is side discussion under one message. It may still
        // join a member's digest or unread tray, but only an explicit
        // `@mention` may interrupt a turn: an unmentioned comment must never
        // wake the main line (or any other member) the way a room post does.
        if (!isMention && attentionMode === 'immediate') attentionMode = 'badge'
      } else if (
        !isMention &&
        updatedRoom.default_unmentioned_policy === 'main_only' &&
        input.speaker_kind === 'user'
      ) {
        attentionMode = member.kind === 'main' ? 'immediate' : member.attention_mode
      }
      try {
        const result = await this.router.routeInbound(ownerId, message, {
          is_mention: isMention,
          is_direct: false,
          is_system_alert: false,
          attention_mode: attentionMode,
          force_badge: loopBreaker || mentionAll,
          render_content: renderedInbound,
          source: 'room',
          room_id: id,
        })
        deliveries.push({
          member_id: member.id,
          owner_id: ownerId,
          route: result.delivery,
          queued_for_digest: result.queued_for_digest,
        })
      } catch (err) {
        // An archived sprite or a room edited during delivery must not break
        // the room for every other member.
        log.warn(`room ${id}: member ${member.id} (${ownerId}) was not delivered:`, err)
      }
    }
    // One standard broadcast per remote node, never one per remote sprite. The
    // payload deliberately carries only `{ room, message, mentions }`; the
    // receiver inspects room.members for its own node id and fans out locally.
    if (this.forwardPeerRoomMessage) {
      const peersByNode = new Map<string, RoomMember[]>()
      for (const member of updatedRoom.members) {
        if (member.kind !== 'peer' || member.status !== 'active') continue
        const nodeId = member.node_id?.trim()
        if (!nodeId) continue
        const list = peersByNode.get(nodeId) ?? []
        list.push(member)
        peersByNode.set(nodeId, list)
      }
      const speakerNodeId = input.speaker_node_id?.trim() ?? ''
      const speakerActor = input.speaker_actor?.trim() ?? ''
      for (const [targetNodeId, members] of peersByNode) {
        // On an echo round-trip the target node may have no participant in this
        // room other than the exact actor that just spoke. In every other
        // case the post is forwarded once so that node can deliver it to its
        // main line and every other local sprite.
        if (speakerNodeId === targetNodeId && speakerActor) {
          const hasAnotherMember = members.some(
            (member) => (member.remote_actor?.trim() || member.id) !== speakerActor,
          )
          if (!hasAnotherMember) continue
        }
        try {
          await this.forwardPeerRoomMessage(targetNodeId, {
            type: 'room.message',
            room: this.copyRoom(updatedRoom),
            message,
            mentions: mentionIds,
          })
        } catch (err) {
          log.warn(`room ${id}: forwarding to peer ${targetNodeId} failed:`, err)
        }
      }
    }
    return {
      room: visibleRoom,
      message,
      mentions: mentionIds,
      deliveries,
      auto_hops_count: nextHops,
      loop_breaker: loopBreaker,
    }
  }

  /**
   * Room-scoped member DM. `room.allow_member_dm` is enforced here regardless
   * of who calls, then the message is either routed to a local owner or
   * forwarded over the peer link to the target's host node. The channel key is
   * scoped to the sorted member pair so two member conversations can never
   * collide.
   */
  async relayMemberDm(
    roomId: string,
    caller: RoomCallerInput,
    targetMemberId: string,
    content: string,
  ): Promise<RoomMemberDmResult> {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    if (!room.allow_member_dm) {
      throw new Error(tr('room.member_dm_disabled', { room: room.name }))
    }
    const targetId = targetMemberId.trim()
    const nodeTargets = room.members.filter(
      (member) =>
        member.status === 'active' && member.kind === 'peer' && member.node_id === targetId,
    )
    const target =
      activeMember(room, targetId) ?? (nodeTargets.length === 1 ? nodeTargets[0] : null)
    if (!target) {
      throw new Error(tr('room.member_not_active', { member: targetId, room: room.name }))
    }
    const trimmed = String(content ?? '').trim()
    if (!trimmed) throw new Error(tr('room.message_content_required'))
    const channelKey = `room_dm:${room.id}:${[actor.id, target.id].sort().map(encodeURIComponent).join(':')}`
    const message = this.mailbox.appendMessage({
      channel_key: channelKey,
      channel_label: room.name,
      speaker_kind: actor.kind,
      speaker_id: actor.participant_id?.trim() || actor.id,
      speaker_name: actor.display_name,
      content: trimmed,
      recipient_owner_ids: [actor, target].flatMap((member) => roomOwnerIdForMember(member) ?? []),
      extra: {
        room_id: room.id,
        member_id: actor.id,
        target_member_id: target.id,
        direct_message: true,
        room_dm: true,
      },
    })
    if (target.kind === 'peer') {
      const targetNodeId = target.node_id?.trim()
      if (!targetNodeId) {
        throw new Error(tr('room.dm_target_unavailable', { member: target.id }))
      }
      if (!this.forwardPeerMemberDm) {
        throw new Error(tr('room.dm_target_unavailable', { member: target.id }))
      }
      await this.forwardPeerMemberDm({
        targetNodeId,
        targetMemberId: target.id,
        targetActor: target.remote_actor?.trim() || target.id,
        room: this.copyRoom(room),
        message,
        channel_key: channelKey,
        caller: { ...actor },
        target: { ...target },
        content: trimmed,
      })
      return {
        room: this.copyRoom(room),
        message,
        target_member_id: target.id,
        channel_key: channelKey,
        delivered: 'peer',
      }
    }
    const ownerId = memberOwnerId(target)
    if (!ownerId || (target.kind !== 'main' && target.kind !== 'sprite')) {
      throw new Error(tr('room.dm_target_unavailable', { member: target.id }))
    }
    await this.router.routeInbound(ownerId, message, {
      is_mention: true,
      is_direct: true,
      is_system_alert: false,
      attention_mode: 'immediate',
      render_content: tr('room.member_dm_inbound', {
        room: room.name,
        speaker: actor.display_name,
        content: trimmed,
      }),
      source: 'room',
      room_id: room.id,
    })
    return {
      room: this.copyRoom(room),
      message,
      target_member_id: target.id,
      channel_key: channelKey,
      delivered: 'local',
    }
  }

  async editMessage(
    roomId: string,
    caller: RoomCallerInput,
    messageId: string,
    content: string,
  ): Promise<RoomMessageActionResult> {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    const message = this.requireRoomMessage(room, messageId, actor.history_visible_from_seq)
    if (!this.messageBelongsToMember(message, actor)) {
      throw new Error(tr('room.edit_forbidden', { id: messageId }))
    }
    const trimmed = String(content ?? '').trim()
    if (!trimmed) throw new Error(tr('room.message_content_required'))
    const updated = this.mailbox.editMessage(message.message_id, {
      content,
      editedBy: actor.id,
      editedAt: nowIso(this.now),
    })
    try {
      this.analytics?.recordRoomEvent({
        roomId: room.id,
        kind: 'edit',
        createdAt: nowIso(this.now),
      })
    } catch (err) {
      log.warn(`room ${room.id}: analytics edit recording failed:`, err)
    }
    const visibleRoom = this.copyRoom(room)
    this.notifyAiAboutEdit(visibleRoom, updated)
    this.emitRoomEvent({
      type: 'room.message.edited',
      room: visibleRoom,
      message: updated,
    })
    return { room: visibleRoom, message: updated }
  }

  recallMessage(
    roomId: string,
    caller: RoomCallerInput,
    messageId: string,
  ): RoomMessageActionResult {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    const message = this.requireRoomMessage(room, messageId, actor.history_visible_from_seq)
    const allowed =
      this.messageBelongsToMember(message, actor) ||
      actor.role === 'owner' ||
      actor.role === 'admin'
    if (!allowed) throw new Error(tr('room.recall_forbidden', { id: messageId }))
    const updated = this.mailbox.recallMessage(message.message_id, {
      recalledBy: actor.id,
      recalledAt: nowIso(this.now),
    })
    const visibleRoom = this.copyRoom(room)
    this.emitRoomEvent({
      type: 'room.message.recalled',
      room: visibleRoom,
      message: updated,
    })
    return { room: visibleRoom, message: updated }
  }

  toggleReaction(
    roomId: string,
    caller: RoomCallerInput,
    messageId: string,
    emoji: string,
    mode: 'toggle' | 'add' | 'remove' = 'toggle',
  ): RoomReactionResult {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    const message = this.requireRoomMessage(room, messageId, actor.history_visible_from_seq)
    const result = this.mailbox.toggleReaction(message.message_id, emoji, actor.id, mode)
    try {
      this.analytics?.recordRoomEvent({
        roomId: room.id,
        kind: 'reaction',
        createdAt: nowIso(this.now),
      })
    } catch (err) {
      log.warn(`room ${room.id}: analytics reaction recording failed:`, err)
    }
    const visibleRoom = this.copyRoom(room)
    this.emitRoomEvent({
      type: 'room.message.reaction',
      room: visibleRoom,
      message: result.message,
      emoji: emoji.trim(),
      actor_id: actor.id,
      added: result.added,
    })
    return {
      room: visibleRoom,
      message: result.message,
      emoji: emoji.trim(),
      actor_id: actor.id,
      added: result.added,
    }
  }

  async forwardMessages(
    targetRoomId: string,
    caller: RoomCallerInput,
    input: RoomForwardInput,
  ): Promise<RoomForwardResult> {
    const targetRoom = this.requireRoom(targetRoomId)
    this.assertRoomNotMigrated(targetRoom)
    const targetMember = this.resolveCaller(targetRoom, caller)
    const sourceRoom = this.requireRoom(input.sourceRoomId)
    const sourceMember = this.resolveCaller(sourceRoom, caller)
    const snapshots: Array<{
      source_channel?: string
      source_message_id?: string
      speaker_name: string
      content: string
      timestamp: string
    }> = []
    for (const messageId of input.messageIds ?? []) {
      const id = String(messageId).trim()
      if (!id) continue
      const message = this.mailbox.getMessage(id)
      if (!message || message.channel_key !== roomChannelKey(sourceRoom.id)) continue
      if (message.recalled_at) continue
      if (message.seq < sourceMember.history_visible_from_seq) continue
      snapshots.push({
        source_channel: sourceRoom.name,
        source_message_id: message.message_id,
        speaker_name: message.speaker_name,
        content: message.content,
        timestamp: message.created_at,
      })
    }
    if (snapshots.length === 0) throw new Error(tr('room.forward_empty'))
    const note = input.note?.trim() || tr('room.forward_note_default', { count: snapshots.length })
    const result = await this.postMessage(targetRoom.id, {
      speaker_kind: targetMember.kind,
      speaker_id: targetMember.id,
      speaker_name: targetMember.display_name,
      content: note,
      forwarded_items: snapshots,
    })
    return { ...result, forwarded_count: snapshots.length }
  }

  private applyViewerBoundary(
    room: RoomRecord,
    minSeq: number | undefined,
    options: { viewerMemberId?: string; viewerOwnerId?: string },
  ): number | undefined {
    let floor = Number.isFinite(minSeq) ? Math.max(0, Number(minSeq)) : 0
    const viewerMemberId = options.viewerMemberId?.trim()
    if (viewerMemberId) {
      const member = activeMember(room, viewerMemberId)
      if (!member) {
        throw new Error(tr('room.caller_missing', { caller: viewerMemberId, room: room.name }))
      }
      floor = Math.max(floor, member.history_visible_from_seq)
    }
    const viewerOwnerId = options.viewerOwnerId?.trim()
    if (viewerOwnerId) {
      const member = this.resolveOwnerMember(room.id, viewerOwnerId)
      if (!member) {
        throw new Error(tr('room.caller_missing', { caller: viewerOwnerId, room: room.name }))
      }
      floor = Math.max(floor, member.history_visible_from_seq)
    }
    return minSeq === undefined && floor === 0 ? undefined : floor
  }

  listMessages(roomId: string, options: RoomListMessagesOptions = {}): MailboxMessage[] {
    const room = this.requireRoom(roomId)
    const minSeq = this.applyViewerBoundary(room, options.minSeq, options)
    return this.mailbox.listMessages(roomChannelKey(room.id), {
      ...(options.tail !== undefined ? { tail: options.tail } : {}),
      ...(options.afterSeq !== undefined ? { afterSeq: options.afterSeq } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(minSeq !== undefined ? { minSeq } : {}),
      ...(options.threadRootId !== undefined ? { threadRootId: options.threadRootId } : {}),
      ...(options.includeThreads !== undefined ? { includeThreads: options.includeThreads } : {}),
      ...(options.includeHistory !== undefined ? { includeHistory: options.includeHistory } : {}),
    })
  }

  searchMessages(
    roomId: string,
    query: RoomSearchQuery = {},
    caller?: RoomCallerInput,
  ): MailboxMessage[] {
    const room = this.requireRoom(roomId)
    const boundaryOptions: { viewerMemberId?: string; viewerOwnerId?: string } = {
      ...(query.viewerMemberId ? { viewerMemberId: query.viewerMemberId } : {}),
      ...(query.viewerOwnerId ? { viewerOwnerId: query.viewerOwnerId } : {}),
    }
    let floor = query.minSeq
    if (caller !== undefined) {
      const member = this.resolveCaller(room, caller)
      floor = Math.max(floor ?? 0, member.history_visible_from_seq)
    }
    const minSeq = this.applyViewerBoundary(room, floor, boundaryOptions)
    return this.mailbox.searchMessages(roomChannelKey(room.id), {
      ...query,
      ...(minSeq !== undefined ? { minSeq } : { minSeq: 0 }),
    })
  }

  /**
   * Highest sequence number stored for a room, or `0` for an empty room.
   *
   * A chat wants the newest page of a transcript, while `listMessages` pages
   * forward from `after_seq`; callers use this to turn "last N" into a window.
   */
  latestSeq(roomId: string): number {
    const id = roomId.trim()
    if (!this.rooms.has(id)) throw new Error(tr('room.missing', { id }))
    return this.mailbox.latestSeq(roomChannelKey(id))
  }

  getReadReceipts(roomId: string, caller?: RoomCallerInput): RoomReadReceiptsResult {
    const room = this.requireRoom(roomId)
    const viewer = caller !== undefined ? this.resolveCaller(room, caller) : null
    if (!room.read_receipts_enabled) return { enabled: false, cursors: [] }
    const cursors: RoomReadReceiptCursor[] = []
    for (const member of room.members) {
      if (member.status !== 'active') continue
      const ownerId = roomOwnerIdForMember(member)
      if (!ownerId) continue
      const cursor = this.mailbox.getCursor(ownerId, roomChannelKey(room.id))
      if (
        cursor.last_read_seq <
        Math.max(viewer?.history_visible_from_seq ?? 0, member.history_visible_from_seq)
      )
        continue
      cursors.push({
        member_id: member.id,
        owner_id: ownerId,
        last_read_seq: cursor.last_read_seq,
        updated_at: cursor.updated_at,
      })
    }
    cursors.sort((a, b) => a.member_id.localeCompare(b.member_id))
    return { enabled: true, cursors }
  }

  markMemberRead(
    roomId: string,
    caller: RoomCallerInput,
    upToSeq: number,
  ): { enabled: boolean; cursor: ReturnType<MailboxStore['markRead']> } {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, caller)
    if (upToSeq > 0 && upToSeq < actor.history_visible_from_seq)
      throw new Error(tr('room.message_missing', { id: String(upToSeq) }))
    const ownerId = roomOwnerIdForMember(actor)
    if (!ownerId) throw new Error(tr('room.read_receipt_owner_unsupported', { member: actor.id }))
    const cursor = this.mailbox.markRead(ownerId, roomChannelKey(room.id), upToSeq)
    if (room.read_receipts_enabled) {
      this.emitRoomEvent({
        type: 'room.read_receipts',
        room_id: room.id,
        cursors: this.getReadReceipts(room.id).cursors,
      })
    }
    return { enabled: room.read_receipts_enabled, cursor }
  }

  describeOperations(roomId: string, caller: RoomCallerInput): RoomOperationsSnapshot {
    const room = this.requireRoom(roomId)
    const actor = this.resolveCaller(room, caller)
    if (room.migrated_to) {
      return {
        protocol_version: 1,
        room_id: room.id,
        room_kind: room.kind,
        caller_id: actor.id,
        caller_role: actor.role,
        operations: [],
        migrated_to: deepClone(room.migrated_to),
      }
    }
    const rank = ROLE_RANK[actor.role]
    const operations: RoomOperationDescriptor[] = []
    for (const definition of ROOM_OPERATIONS) {
      if (ROLE_RANK[definition.minRole] > rank) continue
      if (definition.id === 'dm' && !room.allow_member_dm) continue
      operations.push({
        id: definition.id,
        summary: tr(definition.summaryKey),
        params_schema: deepClone(definition.params_schema),
        guide: tr(definition.guideKey),
      })
    }
    return {
      protocol_version: 1,
      room_id: room.id,
      room_kind: room.kind,
      caller_id: actor.id,
      caller_role: actor.role,
      operations,
    }
  }

  /** Ephemeral typing indicator; never persisted to the transcript. */
  broadcastTyping(
    roomId: string,
    input: { actor_id?: string; actor_name?: string; active?: boolean },
  ): RoomBroadcastEvent {
    const room = this.requireRoom(roomId)
    this.assertRoomNotMigrated(room)
    const actor = this.resolveCaller(room, input.actor_id?.trim() || 'user')
    const actorId = actor.id
    const actorName = input.actor_name?.trim() || actor.display_name
    const event: RoomBroadcastEvent = {
      type: 'room.typing',
      room_id: room.id,
      actor_id: actorId,
      actor_name: actorName,
      active: input.active !== false,
      timestamp: nowIso(this.now),
    }
    this.emitRoomEvent(event)
    return event
  }

  listRoomsForOwner(ownerId: string): RoomRecord[] {
    const owner = ownerId.trim()
    return this.listRooms().filter((room) => this.resolveOwnerMember(room.id, owner) !== null)
  }

  listConnectionsForOwner(ownerId: string): ConnectionSummary[] {
    const owner = ownerId.trim()
    const connections: ConnectionSummary[] = []
    for (const room of this.listRooms()) {
      const member = this.resolveOwnerMember(room.id, owner)
      if (!member) continue
      connections.push({
        participant_id: roomChannelKey(room.id),
        channel: 'room',
        kind: 'room',
        display_name: tr('room.connection_label', {
          room: room.name,
          kind: room.kind,
          role: member.role,
          dm: room.allow_member_dm ? tr('room.connection_member_dm_suffix') : '',
        }),
        active: true,
        last_sent_at: null,
        last_received_at: null,
      })
    }
    return connections
  }

  /**
   * Dispatch a `communicate("room:<id>", extra.action=...)` call and format a
   * concise, localized result for the model. A missing action is a normal post
   * and is handled by `deliverToRoom`.
   */
  async handleCommunicationAction(
    roomId: string,
    speaker: RoomActionSpeaker,
    action: string,
    request: { message: string; extra: Record<string, unknown> },
  ): Promise<string> {
    const room = this.requireRoom(roomId)
    const caller: RoomCaller = { id: speaker.id, kind: speaker.kind }
    const extra = request.extra ?? {}
    const readString = (key: string): string =>
      typeof extra[key] === 'string' ? (extra[key] as string) : ''
    switch (action) {
      case 'help':
      case 'operations': {
        const snapshot = this.describeOperations(room.id, caller)
        const lines = [
          tr('room.action.help_header', {
            room: snapshot.room_id,
            kind: snapshot.room_kind,
            role: snapshot.caller_role,
          }),
        ]
        for (const operation of snapshot.operations) {
          lines.push(
            tr('room.action.help_line', {
              id: operation.id,
              summary: operation.summary,
            }),
          )
        }
        return lines.join('\n')
      }
      case 'members.list': {
        this.resolveCaller(room, caller)
        const lines = [
          tr('room.action.members_header', { room: room.name, count: room.members.length }),
        ]
        for (const member of room.members) {
          lines.push(
            tr('room.action.members_line', {
              id: member.id,
              name: member.display_name,
              kind: member.kind,
              role: member.role,
            }),
          )
        }
        return lines.join('\n')
      }
      case 'board.list': {
        this.resolveCaller(room, caller)
        if (room.board.length === 0) return tr('room.action.board_empty', { room: room.name })
        const lines = [
          tr('room.action.board_header', { room: room.name, count: room.board.length }),
        ]
        for (const item of room.board) {
          lines.push(
            tr('room.action.board_line', {
              id: item.id,
              status: item.status ?? tr('room.action.board_stateless'),
              title: item.title,
              assignee: item.assignee_id ?? tr('room.action.none'),
            }),
          )
        }
        return lines.join('\n')
      }
      case 'board.upsert': {
        const updated = this.upsertBoardItem(room.id, caller, {
          ...(readString('id') ? { id: readString('id') } : {}),
          title: readString('title'),
          ...(extra['content'] !== undefined ? { content: String(extra['content']) } : {}),
          ...(extra['status'] !== undefined
            ? { status: extra['status'] === null ? null : (String(extra['status']) as never) }
            : {}),
          ...(readString('assignee_id') ? { assignee_id: readString('assignee_id') } : {}),
          ...(readString('pinned_message_id')
            ? { pinned_message_id: readString('pinned_message_id') }
            : {}),
        })
        const item = readString('id')
          ? updated.board.find((candidate) => candidate.id === readString('id'))
          : updated.board[updated.board.length - 1]
        return tr('room.action.board_upserted', {
          id: item?.id ?? '',
          title: item?.title ?? readString('title'),
        })
      }
      case 'board.delete': {
        const itemId = readString('item_id')
        this.deleteBoardItem(room.id, caller, itemId)
        return tr('room.action.board_deleted', { id: itemId })
      }
      case 'announcement.set': {
        const updated = await this.setAnnouncement(room.id, caller, {
          content: readString('content') || request.message,
          mention_all: extra['mention_all'] === true,
        })
        return tr('room.action.announcement_set', {
          version: updated.announcement?.version ?? 0,
        })
      }
      case 'announcement.clear': {
        this.clearAnnouncement(room.id, caller)
        return tr('room.action.announcement_cleared', { room: room.name })
      }
      case 'members.invite': {
        const rawMember = extra['member']
        const member =
          rawMember && typeof rawMember === 'object' && !Array.isArray(rawMember)
            ? (rawMember as Record<string, unknown>)
            : {
                id: readString('member_id'),
                kind: readString('kind') || 'sprite',
                ...(readString('display_name') ? { display_name: readString('display_name') } : {}),
                ...(readString('role') ? { role: readString('role') } : {}),
              }
        const historyMode = readString('history_mode')
        const updated = this.inviteMember(room.id, caller, {
          member: member as never,
          ...(historyMode ? { history_mode: historyMode as never } : {}),
        })
        const invited = updated.members.find(
          (candidate) => candidate.id === String((member as Record<string, unknown>)['id'] ?? ''),
        )
        return tr('room.action.members_invited', {
          member: invited?.id ?? String((member as Record<string, unknown>)['id'] ?? ''),
          role: invited?.role ?? 'member',
        })
      }
      case 'members.kick': {
        const memberId = readString('member_id')
        this.kickMember(room.id, caller, memberId)
        return tr('room.action.members_kicked', { member: memberId })
      }
      case 'members.set_role': {
        const memberId = readString('member_id')
        const role = readString('role')
        this.setMemberRole(room.id, caller, memberId, role as 'admin' | 'member')
        return tr('room.action.members_role_changed', { member: memberId, role })
      }
      case 'room.leave': {
        this.leaveRoom(room.id, caller)
        return tr('room.action.left', { room: room.name })
      }
      case 'room.transfer_owner': {
        const target = readString('target_member_id')
        this.transferOwner(room.id, caller, target)
        return tr('room.action.owner_transferred', { member: target })
      }
      case 'edit_message': {
        const result = await this.editMessage(
          room.id,
          caller,
          readString('message_id'),
          readString('content') || request.message,
        )
        return tr('room.action.edited', {
          seq: result.message.seq,
          version: result.message.edit_version,
        })
      }
      case 'recall_message': {
        const result = this.recallMessage(room.id, caller, readString('message_id'))
        return tr('room.action.recalled', { seq: result.message.seq })
      }
      case 'forward_messages': {
        const sourceRoomId = readString('source_room_id')
        const rawIds = extra['message_ids']
        const messageIds = Array.isArray(rawIds)
          ? rawIds.map((item) => String(item))
          : readString('message_id')
            ? [readString('message_id')]
            : []
        const result = await this.forwardMessages(room.id, caller, {
          sourceRoomId,
          messageIds,
          ...(readString('note') ? { note: readString('note') } : {}),
        })
        return tr('room.action.forwarded', {
          count: result.forwarded_count,
          target: room.name,
        })
      }
      case 'react': {
        const result = this.toggleReaction(
          room.id,
          caller,
          readString('message_id'),
          readString('emoji'),
          (readString('mode') || 'toggle') as 'toggle' | 'add' | 'remove',
        )
        return tr(result.added ? 'room.action.reaction_added' : 'room.action.reaction_removed', {
          emoji: result.emoji,
          seq: result.message.seq,
        })
      }
      case 'messages.search': {
        const q = readString('q') || request.message
        const results = this.searchMessages(
          room.id,
          {
            q,
            ...(readString('speaker_id') ? { speakerId: readString('speaker_id') } : {}),
            ...(extra['has_attachments'] === true ? { hasAttachments: true } : {}),
            limit: Number.isFinite(Number(extra['limit'])) ? Number(extra['limit']) : 20,
          },
          caller,
        )
        if (results.length === 0) {
          return tr('room.action.search_empty', { query: q })
        }
        const lines = [tr('room.action.search_header', { count: results.length, query: q })]
        for (const message of results) {
          lines.push(
            tr('room.action.search_line', {
              seq: message.seq,
              speaker: message.speaker_name,
              content: truncateExcerpt(message.content, 200),
            }),
          )
        }
        return lines.join('\n')
      }
      case 'dm': {
        this.assertRoomNotMigrated(room)
        if (!room.allow_member_dm) {
          throw new Error(tr('room.dm_disabled', { room: room.name }))
        }
        const targetId = readString('member_id') || readString('to')
        const dm = await this.relayMemberDm(room.id, caller, targetId, request.message)
        return tr('room.action.dm_sent', { member: dm.target_member_id })
      }
      default:
        throw new Error(tr('room.unknown_action', { action }))
    }
  }
}
