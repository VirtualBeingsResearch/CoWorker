import { randomUUID } from 'node:crypto'
import { isImAttachmentManifest } from './attachments.js'
import {
  IM_NODE_ID_PATTERN,
  type ImNodeIdentityPublic,
  type PeerMigrationNotice,
  type PeerRoomMigrationRejection,
  type PeerRoomEventPayload,
  type PeerRoomPostPayload,
  type SignedInviteTicket,
} from '../wire/index.js'

export type RoomKind = SignedInviteTicket['room_kind']
export type MemberRole = 'owner' | 'admin' | 'member'
export type RoomData = Record<string, unknown>
export interface ActorMember {
  member_id: string
  actor: string
  node_id: string
  role: MemberRole
  tag_ids: string[]
  history_visible_from_seq: number
  last_read_seq: number
  identity?: ImNodeIdentityPublic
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
export interface RoomView extends RoomInfo {
  /** Most recent migration refusal for this Owner, if any. */
  migration_rejection?: PeerRoomMigrationRejection
  /** Host retirement deadline disclosed only to the room owner. */
  eviction_at?: number
  /** The Host has stopped accepting room writes. */
  archived?: true
  /** Expiry of the child host's delegated access grant for this recipient. */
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
export interface IssuedInvite {
  ticket: SignedInviteTicket
  floor: number
  actor: string
  target_actor: string
  status: 'pending' | 'joined' | 'declined' | 'revoked'
}
export interface SpaceAccessBinding {
  id: string
  space_room_id: string
  space_host_node_id: string
  version: number
  issued_at: number
  expires_at: number
}
export interface RoomRecord extends RoomInfo {
  space_access?: SpaceAccessBinding
  managed_links?: Record<string, string>
  /** Latest Tag-policy revocations by managed child. Never projected to a member view. */
  managed_policy_revocations?: { version: number; children: Record<string, string[]> }
  messages: RoomMessage[]
  events: PeerRoomEventPayload[]
  children: SpaceChild[]
  invites: IssuedInvite[]
  action_results: Record<string, RoomData>
  migration?: PeerMigrationNotice
  migration_pending?: PeerMigrationNotice
  migration_imported?: PeerMigrationNotice
  migration_rejections?: Array<PeerRoomMigrationRejection & { owner_member_id: string }>
  eviction_at?: number
  quota_bytes?: number
  deleted?: boolean
}
export interface CreateActorRoom {
  room_id?: string
  kind: RoomKind
  name: string
  actor: string
  owner_node_id?: string
  owner_actor?: string
  members_visible?: boolean
  parent_space?: { room_id: string; host_node_id: string }
}
export class RoomError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}
export function requireRoom(value: unknown, code: string): asserts value {
  if (!value) throw new RoomError(code)
}
export function text(value: unknown): string {
  requireRoom(typeof value === 'string' && value.length > 0, 'invalid_params')
  return value
}
export function validActor(value: unknown): string {
  const actor = text(value)
  requireRoom(
    actor.length <= 128 &&
      !/[\s@]/u.test(actor) &&
      ![...actor].some((character) => {
        const code = character.codePointAt(0)!
        return code < 0x20 || code === 0x7f
      }),
    'invalid_actor',
  )
  return actor
}
export function roomId(value: unknown): string {
  const id = text(value)
  requireRoom(/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id), 'invalid_room_id')
  return id
}
export function memberId(actor: string, node: string): string {
  return `${validActor(actor)}@${node}`
}
export function addMember(
  room: RoomRecord,
  node: string,
  actor: string,
  floor: number,
  identity?: ImNodeIdentityPublic,
): ActorMember {
  const id = memberId(actor, node)
  const existing = room.members.find((m) => m.member_id === id)
  if (existing) return existing
  const member: ActorMember = {
    member_id: id,
    node_id: node,
    actor,
    role: 'member',
    tag_ids: [],
    history_visible_from_seq: floor,
    last_read_seq: 0,
    identity,
  }
  room.members.push(member)
  return member
}
export function newRoom(input: CreateActorRoom, host: string, now: number): RoomRecord {
  requireRoom(['space', 'group', 'channel', 'voice'].includes(input.kind), 'invalid_kind')
  const ownerNode = input.owner_node_id ?? host
  requireRoom(IM_NODE_ID_PATTERN.test(ownerNode), 'invalid_node_id')
  const owner = memberId(input.owner_actor ?? input.actor, ownerNode)
  const room: RoomRecord = {
    room_id: roomId(input.room_id ?? randomUUID()),
    host_node_id: host,
    name: text(input.name),
    kind: input.kind,
    owner_member_id: owner,
    members_visible: input.members_visible ?? input.kind !== 'space',
    allow_member_dm: false,
    read_receipts_enabled: false,
    post_policy: input.kind === 'channel' ? 'admins_only' : 'all',
    invite_policy: 'all_members',
    allow_comments: true,
    allow_multi_hop: true,
    slow_mode_seconds: 0,
    voice_speak_policy: 'all',
    max_attachment_bytes: 1024 ** 3,
    announcement_version: 0,
    extensions: {},
    parent_space: input.parent_space,
    tags: [],
    members: [],
    children: [],
    events: [],
    messages: [],
    invites: [],
    action_results: {},
    latest_seq: 0,
    latest_event_seq: 0,
    room_state_version: 1,
    updated_at: now,
  }
  addMember(room, ownerNode, input.owner_actor ?? input.actor, 1).role = 'owner'
  return room
}
export function canSeeChild(member: ActorMember, child: SpaceChild): boolean {
  if (member.role !== 'member' || !child.access_tags.length) return true
  return child.tag_match_mode === 'all'
    ? child.access_tags.every((t) => member.tag_ids.includes(t))
    : child.access_tags.some((t) => member.tag_ids.includes(t))
}
export function viewOf(room: RoomRecord, member: ActorMember, withMessages = true): RoomView {
  const {
    events: _events,
    children,
    invites: _invites,
    action_results: _actions,
    migration: _migration,
    migration_pending: _pending,
    migration_imported: _imported,
    migration_rejections,
    eviction_at,
    space_access,
    managed_links: _managed_links,
    managed_policy_revocations: _managed_policy_revocations,
    quota_bytes: _quota,
    deleted: _deleted,
    messages: allMessages,
    members,
    ...info
  } = room
  const messages = allMessages.filter((m) => m.seq >= member.history_visible_from_seq)
  const visible = members.filter(
    (m) =>
      member.role !== 'member' ||
      room.members_visible ||
      m.role !== 'member' ||
      m.member_id === member.member_id ||
      messages.some((msg) => msg.speaker_node_id === m.node_id && msg.speaker_actor === m.actor),
  )
  const rejection =
    member.member_id === room.owner_member_id && member.role === 'owner'
      ? migration_rejections?.findLast((entry) => entry.owner_member_id === member.member_id)
      : undefined
  const { owner_member_id: _rejectedOwner, ...rejectionDetails } = rejection ?? {}
  return structuredClone({
    ...info,
    ...(rejection ? { migration_rejection: rejectionDetails as PeerRoomMigrationRejection } : {}),
    ...(member.role === 'owner' && eviction_at !== undefined ? { eviction_at } : {}),
    ...(space_access && member.member_id !== room.owner_member_id
      ? { space_access_expires_at: space_access.expires_at }
      : {}),
    actor: member.actor,
    role: member.role,
    member_count: members.length,
    history_visible_from_seq: member.history_visible_from_seq,
    self_tag_ids: member.tag_ids,
    visible_rooms: children.filter((c) => canSeeChild(member, c)).sort((a, b) => a.order - b.order),
    members: visible.map((m) => ({
      ...m,
      last_read_seq: room.read_receipts_enabled ? m.last_read_seq : 0,
    })),
    messages: withMessages ? messages : [],
    reachable: true,
    sync_after_seq: withMessages ? room.latest_seq : member.history_visible_from_seq - 1,
    sync_after_event_seq: withMessages ? room.latest_event_seq : 0,
  })
}
export function addEvent(
  room: RoomRecord,
  event: Omit<PeerRoomEventPayload, 'event_seq' | 'room_id'> & {
    event_type: PeerRoomEventPayload['event_type']
  },
  now: number,
): PeerRoomEventPayload {
  room.updated_at = now
  const value = { ...event, room_id: room.room_id, event_seq: ++room.latest_event_seq }
  room.events.push(value)
  return value
}
export function roomArchived(room: RoomRecord, now: number): boolean {
  return !room.migration && room.eviction_at !== undefined && now >= room.eviction_at
}
export function requireWritable(room: RoomRecord, now: number): void {
  requireRoom(!room.deleted, 'room_deleted')
  requireRoom(!room.migration, 'room_migrated')
  requireRoom(!room.migration_pending, 'migration_pending')
  requireRoom(!roomArchived(room, now), 'room_archived')
}
export function appendMessage(
  room: RoomRecord,
  member: ActorMember,
  p: PeerRoomPostPayload & { mention_all?: boolean },
  now: number,
): RoomMessage {
  requireWritable(room, now)
  requireRoom(room.kind !== 'space', 'space_not_chat')
  requireRoom(
    typeof p.content === 'string' && (p.content.length || p.attachments?.length),
    'empty_message',
  )
  const referenced = (id: string) => {
    const m = room.messages.find(
      (msg) =>
        msg.message_id === id && msg.seq >= member.history_visible_from_seq && !msg.recalled_at,
    )
    requireRoom(m, 'invalid_reference')
    return m
  }
  const reply = p.reply_to_id ? referenced(p.reply_to_id) : undefined
  const root = p.thread_root_id ? referenced(p.thread_root_id) : undefined
  const rootId = root?.thread_root_id ?? root?.message_id ?? reply?.thread_root_id
  if (rootId) requireRoom(room.allow_comments, 'comments_disabled')
  else requireRoom(room.post_policy === 'all' || member.role !== 'member', 'forbidden')
  if (room.slow_mode_seconds || room.rate_limit) {
    const mine = room.messages.filter(
      (m) => m.speaker_actor === member.actor && m.speaker_node_id === member.node_id,
    )
    const last = mine.at(-1)
    requireRoom(
      !last || now - Date.parse(last.created_at) >= 1000 * room.slow_mode_seconds,
      'slow_mode',
    )
    if (room.rate_limit) {
      const rate = room.rate_limit
      const recent = (m: RoomMessage) => Date.parse(m.created_at) > now - 1000 * rate.window_seconds
      requireRoom(
        (!rate.per_member || mine.filter(recent).length < rate.per_member) &&
          (!rate.per_room || room.messages.filter(recent).length < rate.per_room),
        'rate_limited',
      )
    }
  }
  for (const attachment of p.attachments ?? []) {
    requireRoom(
      isImAttachmentManifest(attachment, room.max_attachment_bytes),
      'invalid_attachment_manifest',
    )
  }
  const msg: RoomMessage = {
    message_id: randomUUID(),
    client_msg_id: p.client_msg_id,
    seq: ++room.latest_seq,
    speaker_node_id: member.node_id,
    speaker_actor: member.actor,
    speaker_name: p.speaker_name,
    created_at: new Date(now).toISOString(),
    content: p.content,
    mentions: p.mentions ?? [],
    mention_all: p.mention_all === true || p.extra?.mention_all === true,
    attachments: p.attachments ?? [],
    reply_to_id: p.reply_to_id,
    thread_root_id: rootId,
    extra: p.extra,
    edit_version: 0,
    reactions: [],
  }
  room.messages.push(msg)
  room.updated_at = now
  return msg
}
