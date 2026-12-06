import type { HumanRoomView, HumanRoomMessage } from '../../imViews.js'
import type { CoworkerUiState } from '../../types.js'
export type Translate = (key: string, vars?: Record<string, string | number>) => string
export function formatTime(value: string): string {
  const n = Date.parse(value)
  return Number.isFinite(n)
    ? new Date(n).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : ''
}
export function messageDisplayName(message: HumanRoomMessage): string {
  return message.speaker_name || message.speaker_actor || message.speaker_node_id
}
export function userDisplayName(state: CoworkerUiState, t: Translate): string {
  return state.userProfile.name.trim() || t('roles.user')
}
export function roomMemberDisplayName(member: {
  member_id?: string
  actor?: string
  identity?: { display_name?: string }
}): string {
  return member.identity?.display_name || member.member_id || member.actor || 'member'
}
export function memberId(member: Record<string, unknown>): string {
  return String(member['id'] ?? member['member_id'] ?? 'member')
}
export function memberKind(
  _member: Record<string, unknown>,
): 'user' | 'peer' | 'main' | 'sprite' | 'local_agent' {
  return 'user'
}
export function memberName(member: Record<string, unknown>): string {
  return String(member['display_name'] ?? member['displayName'] ?? member['id'] ?? 'member')
}
export function roleTag(t: Translate, role: string): string {
  return t(`room.role.${role}`)
}
export function channelKey(a: string, b: string): string {
  return `${a}::${b}`
}
export function channelDisplayName(
  t: Translate,
  c: { alias?: string; label?: string; defaultLabel?: string },
): string {
  return c.alias || c.label || c.defaultLabel || t('roles.main')
}
export function avatarColor(_actor: string): string {
  return 'var(--dsw-static-blue-450, #60a5fa)'
}
export function roomUnreadCount(room: HumanRoomView): number {
  return Math.max(
    0,
    room.latest_seq - (room.members.find((m) => m.actor === room.actor)?.last_read_seq ?? 0),
  )
}
