import type {
  ChannelNotificationLevel,
  ChannelView,
  CoworkerDetail,
  CoworkerUiState,
  RoomMemberInput,
  RoomView,
  UiMessage,
} from '../../types.js'
import { roleLabel } from '../../i18n.js'

export type Translate = (key: string, vars?: Record<string, string | number>) => string

export type RoomMemberRole = NonNullable<RoomMemberInput['role']>

export function channelKey(coworkerId: string, channelId: string): string {
  return `${coworkerId}::${channelId}`
}

export function formatTime(value: string): string {
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return ''
  return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function memberId(member: Record<string, unknown>): string {
  return (typeof member['id'] === 'string' && member['id']) || memberName(member)
}

export function memberName(member: Record<string, unknown>): string {
  const id = typeof member['id'] === 'string' ? member['id'] : ''
  return (
    (typeof member['display_name'] === 'string' && member['display_name']) ||
    (typeof member['displayName'] === 'string' && member['displayName']) ||
    id ||
    'member'
  )
}

export function memberKind(member: Record<string, unknown>): RoomMemberInput['kind'] | null {
  const kind = member['kind']
  return kind === 'user' || kind === 'main' || kind === 'sprite' || kind === 'local_agent'
    ? kind
    : null
}

export function memberRole(member: Record<string, unknown>): RoomMemberRole {
  const role = member['role']
  return role === 'owner' || role === 'admin' || role === 'member' ? role : 'member'
}

export function roleTag(t: Translate, role: RoomMemberRole): string {
  return t(`room.role.${role}`)
}

export function userDisplayName(state: CoworkerUiState, t: Translate): string {
  return state.userProfile.name.trim() || t('roles.user')
}

/** Effective DM/sprite/room name, honoring an explicit remark first. */
export function channelDisplayName(t: Translate, channel: ChannelView): string {
  if (channel.alias) return channel.alias
  if (channel.kind === 'main') {
    return channel.identityName || channel.defaultLabel || t('roles.main')
  }
  return channel.defaultLabel || channel.label || t('roles.main')
}

export function avatarColor(actor: string): string {
  if (actor === 'user') return 'var(--dsw-alias-button-primary-fill, #4d6bfe)'
  if (actor.startsWith('sprite:')) return 'var(--dsw-static-violet-400, #a78bfa)'
  if (actor.startsWith('bubble:')) return 'var(--dsw-alias-state-warn-secondary, #f59e0b)'
  if (actor.startsWith('local_agent:')) return 'var(--dsw-alias-state-success-primary, #2da44e)'
  return 'var(--dsw-static-blue-450, #60a5fa)'
}

/** Resolve the display name for a room member, preferring the channel remark. */
export function roomMemberDisplayName(
  t: Translate,
  coworkerId: string,
  member: Record<string, unknown>,
  detail: CoworkerDetail | null,
  profileName: string,
): string {
  const kind = memberKind(member)
  if (kind === 'user') return profileName.trim() || t('roles.user')
  const rawId = memberId(member)
  const spriteId = rawId.startsWith('sprite:') ? rawId : `sprite:${rawId}`
  const channelId = kind === 'main' ? 'main' : kind === 'sprite' ? spriteId : rawId
  const channel = detail?.channels.find((item) => item.id === channelId)
  if (channel?.alias) return channel.alias
  if (kind === 'main') {
    // The stored `display_name` is only a snapshot from when the room was
    // created — the web console writes the localized generic label there — so
    // it must never win over the live persona name (or the localized role).
    return channel?.identityName || channel?.defaultLabel || t('roles.main')
  }
  if (kind === 'sprite') {
    return channel?.defaultLabel || memberName(member) || t('roles.sprite')
  }
  return memberName(member) || t('roles.localAgent')
}

/** Human-facing author for a message, using room/channel metadata when present. */
export function messageDisplayName(
  t: Translate,
  message: UiMessage,
  channel: ChannelView | null,
  room: RoomView | null,
  detail: CoworkerDetail | null,
  profileName: string,
): string {
  if (message.fromUser) return profileName.trim() || t('roles.user')
  if (room) {
    const member = room.members.find((candidate) => {
      const candidateId = memberId(candidate)
      const participant =
        typeof candidate['participant_id'] === 'string' ? candidate['participant_id'] : ''
      if (candidateId === message.actor || participant === message.actor) return true
      return message.actor === 'main' && candidate['kind'] === 'main'
    })
    if (member) return roomMemberDisplayName(t, message.coworkerId, member, detail, profileName)
    if (message.actor === 'main') {
      const main = detail?.channels.find((item) => item.kind === 'main')
      if (main) return channelDisplayName(t, main)
    }
  }
  if (message.actor === 'main' && channel) return channelDisplayName(t, channel)
  return message.actorName?.trim() || roleLabel(t, message.actor)
}

export function secondaryRoleLabel(
  t: Translate,
  message: UiMessage,
  displayName: string,
): string | null {
  if (message.fromUser) return null
  const label = roleLabel(t, message.actor)
  return label.trim().toLowerCase() === displayName.trim().toLowerCase() ? null : label
}

export function isMuted(state: CoworkerUiState, coworkerId: string, channelId: string): boolean {
  return notificationLevelOf(state, coworkerId, channelId) !== 'all'
}

/** Notification level of one channel; unset channels notify everything. */
export function notificationLevelOf(
  state: CoworkerUiState,
  coworkerId: string,
  channelId: string,
): ChannelNotificationLevel {
  return state.notificationLevels[channelKey(coworkerId, channelId)] ?? 'all'
}

/** Whether `@所有人` is downgraded to an ordinary message on this channel. */
export function silencesMentionAll(
  state: CoworkerUiState,
  coworkerId: string,
  channelId: string,
): boolean {
  return state.silentMentionAll[channelKey(coworkerId, channelId)] === true
}

export function isMentioned(
  state: CoworkerUiState,
  coworkerId: string,
  channelId: string,
): boolean {
  return state.mentionedChannels[channelKey(coworkerId, channelId)] === true
}

export function unreadOf(state: CoworkerUiState, coworkerId: string, channelId: string): number {
  return state.unread[coworkerId]?.[channelId] ?? 0
}

export interface AvailableRoomMember {
  key: string
  id: string
  kind: RoomMemberInput['kind']
  display_name: string
  participant_id?: string
  attention_mode?: RoomMemberInput['attention_mode']
  role?: RoomMemberRole
}

/** Selectable AI members for one host node (the human is handled separately). */
export function availableAiMembers(
  t: Translate,
  state: CoworkerUiState,
  coworkerId: string,
  room?: RoomView | null,
): AvailableRoomMember[] {
  const detail = state.details[coworkerId] ?? null
  const members: AvailableRoomMember[] = []
  const seen = new Set<string>()
  const push = (member: AvailableRoomMember): void => {
    if (seen.has(member.key)) return
    seen.add(member.key)
    members.push(member)
  }
  for (const channel of detail?.channels ?? []) {
    if (channel.kind === 'main') {
      push({
        key: 'main',
        id: 'main',
        kind: 'main',
        display_name: channelDisplayName(t, channel),
        attention_mode: 'immediate',
      })
    } else if (channel.kind === 'sprite') {
      push({
        key: channel.id,
        id: channel.id,
        kind: 'sprite',
        display_name: channelDisplayName(t, channel),
        participant_id: channel.id,
        attention_mode: 'mention_only',
      })
    }
  }
  // Keep existing local agents and archived sprites visible while editing.
  for (const member of room?.members ?? []) {
    const kind = memberKind(member)
    if (!kind || kind === 'user') continue
    const id = memberId(member)
    const key = kind === 'sprite' && !id.startsWith('sprite:') ? `sprite:${id}` : id
    if (seen.has(key)) continue
    const participant = typeof member['participant_id'] === 'string' ? member['participant_id'] : ''
    const attention =
      typeof member['attention_mode'] === 'string'
        ? (member['attention_mode'] as RoomMemberInput['attention_mode'])
        : undefined
    push({
      key,
      id: key,
      kind,
      display_name: roomMemberDisplayName(t, coworkerId, member, detail, ''),
      ...(participant ? { participant_id: participant } : {}),
      ...(attention ? { attention_mode: attention } : {}),
      role: memberRole(member),
    })
  }
  return members
}

export function roomMemberMatches(
  available: AvailableRoomMember,
  member: Record<string, unknown>,
): boolean {
  const kind = member['kind']
  const id = memberId(member)
  const participant = typeof member['participant_id'] === 'string' ? member['participant_id'] : ''
  if (available.kind === 'main') return kind === 'main' || id === 'main'
  if (available.kind === 'sprite') {
    return (
      kind === 'sprite' &&
      (id === available.id ||
        participant === available.id ||
        `sprite:${id}` === available.id ||
        id === available.id.replace(/^sprite:/, ''))
    )
  }
  return kind === available.kind && id === available.id
}
