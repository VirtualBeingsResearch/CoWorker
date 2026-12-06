import type { ImNodeIdentityPublic } from '@virtualbeings/im-proto/wire'

export type HumanRoomKind = 'group' | 'channel' | 'voice' | 'space'
export type HumanRoomRole = 'member' | 'admin' | 'owner'
export interface HumanRoomMember {
  member_id: string
  actor: string
  node_id: string
  role: HumanRoomRole
  tag_ids: string[]
  history_visible_from_seq: number
  last_read_seq: number
  identity?: ImNodeIdentityPublic
}
export interface HumanRoomMessage {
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
  extra?: Record<string, unknown>
  edit_version: number
  recalled_at?: string
  recalled_by?: string
  reactions: Array<{ emoji: string; member_id: string }>
}
export interface HumanRoomTag {
  tag_id: string
  name: string
  color?: string
  description?: string
}
export interface HumanRoomExtension {
  slot_key: string
  write_policy: 'members' | 'admins_only' | 'owner_only'
  schema_version: number
  max_bytes: number
  entries: Record<
    string,
    { data: unknown; version: number; created_by: string; updated_by: string; updated_at: string }
  >
}
export interface HumanRoomView {
  self_node_id?: string
  room_id: string
  host_node_id: string
  name: string
  kind: HumanRoomKind
  owner_member_id: string
  description?: string
  avatar?: string
  announcement?: { content: string; version: number; updated_by: string; updated_at: string }
  announcement_version: number
  extensions: Record<string, HumanRoomExtension>
  parent_space?: { room_id: string; host_node_id: string }
  tags: HumanRoomTag[]
  members: HumanRoomMember[]
  latest_seq: number
  latest_event_seq: number
  room_state_version: number
  updated_at: number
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
  actor: string
  role: HumanRoomRole
  member_count: number
  history_visible_from_seq: number
  self_tag_ids: string[]
  visible_rooms: Array<{
    room_id: string
    host_node_id: string
    name: string
    kind: Exclude<HumanRoomKind, 'space'>
    access_tags: string[]
    tag_match_mode: 'any' | 'all'
    order: number
  }>
  messages: HumanRoomMessage[]
  reachable: boolean
  sync_after_seq: number
  sync_after_event_seq: number
  local_prefs?: {
    local_alias?: string
    muted?: boolean
    notify_mode?: 'all' | 'mentions' | 'off'
    pinned?: boolean
  }
  [key: string]: unknown
}
export type ImCall = (endpoint: string, payload?: Record<string, unknown>) => Promise<unknown>
export function isHumanRoomView(value: unknown): value is HumanRoomView {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>)['room_id'] === 'string',
  )
}
export function roomAddress(room: Pick<HumanRoomView, 'room_id' | 'host_node_id'>): string {
  return `room:${room.room_id}@${room.host_node_id}`
}
