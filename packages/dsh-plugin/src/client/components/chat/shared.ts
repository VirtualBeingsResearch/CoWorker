import type {
  ChannelNotificationLevel,
  ChannelView,
  CoworkerDetail,
  CoworkerUiState,
  PeerRecordView,
  RoomMemberInput,
  RoomView,
  UiMessage,
} from '../../types.js'
import { roleLabel } from '../../i18n.js'

export type Translate = (key: string, vars?: Record<string, string | number>) => string

export type RoomMemberRole = NonNullable<RoomMemberInput['role']>

/** CoWorker's F2F peer metadata extension URI (mirrors `@coworker/core`). */
const COWORKER_A2A_PEER_EXTENSION_URI = 'urn:coworker:a2a:peer:v1'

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
  return kind === 'user' ||
    kind === 'main' ||
    kind === 'sprite' ||
    kind === 'local_agent' ||
    kind === 'peer'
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
  if (actor.includes('@cw_') || actor.includes('@a2a_')) {
    return 'var(--dsw-static-cyan-450, #14b8a6)'
  }
  if (actor.startsWith('sprite:')) return 'var(--dsw-static-violet-400, #a78bfa)'
  if (actor.startsWith('bubble:')) return 'var(--dsw-alias-state-warn-secondary, #f59e0b)'
  if (actor.startsWith('local_agent:')) return 'var(--dsw-alias-state-success-primary, #2da44e)'
  return 'var(--dsw-static-blue-450, #60a5fa)'
}

function peerNodeIdOf(state: CoworkerUiState, coworkerId: string): string | null {
  const coworker = state.coworkers.find((item) => item.id === coworkerId)
  return coworker?.nodeId ?? state.peersByCoworker[coworkerId]?.nodeId ?? null
}

/** Resolve the DSH coworker that owns one remote peer node, if any. */
export function coworkerForNode(
  state: CoworkerUiState,
  nodeId: string,
): { id: string; displayName: string; online: boolean } | null {
  if (!nodeId) return null
  for (const coworker of state.coworkers) {
    const candidate = coworker.nodeId ?? state.peersByCoworker[coworker.id]?.nodeId ?? null
    if (candidate === nodeId) {
      return { id: coworker.id, displayName: coworker.displayName, online: coworker.online }
    }
  }
  return null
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
  if (kind === 'peer') {
    // A peer member is owned by another node; its `display_name` is the only
    // trustworthy label here. Never fall back to the local-agent wording.
    return (
      memberName(member) ||
      (typeof member['node_id'] === 'string' && member['node_id']) ||
      t('roles.peer')
    )
  }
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
    const actorName = message.actorName?.trim() ?? ''
    const member = room.members.find((candidate) => {
      const candidateId = memberId(candidate)
      const participant =
        typeof candidate['participant_id'] === 'string' ? candidate['participant_id'] : ''
      if (candidateId === message.actor || participant === message.actor) return true
      if (message.actor === 'main' && candidate['kind'] === 'main') return true
      // A peer's broadcast speaker kind is generic; its speaker name is the
      // stable join key back to the room member record.
      if (message.actor === 'peer' && candidate['kind'] === 'peer') {
        return actorName !== '' && memberName(candidate) === actorName
      }
      return false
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
  /** Host node, remote CoWorker, or external peer shown as a selectable group. */
  groupLabel?: string
  /** Remote node that owns this member. */
  node_id?: string
  /** `main` or `sprite:<id>` on the remote node. */
  remote_actor?: string
  /** True for any member reached over F2F (DSH bridge or direct link). */
  federated?: boolean
  /** True when the host and the remote node exchanged pairing bundles. */
  directPaired?: boolean
}

interface PeerActor {
  id: string
  name: string
  kind: 'main' | 'sprite'
}

/** Actors advertised in a trusted peer card's CoWorker extension. */
function peerActorsOf(peer: PeerRecordView): PeerActor[] {
  const card = peer.card ?? {}
  const capabilities = card['capabilities']
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return []
  const extensions = (capabilities as Record<string, unknown>)['extensions']
  if (!Array.isArray(extensions)) return []
  for (const raw of extensions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const extension = raw as Record<string, unknown>
    if (extension['uri'] !== COWORKER_A2A_PEER_EXTENSION_URI) continue
    const params = extension['params']
    if (!params || typeof params !== 'object' || Array.isArray(params)) continue
    const actors = (params as Record<string, unknown>)['actors']
    if (!Array.isArray(actors)) continue
    const out: PeerActor[] = []
    for (const item of actors) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const actor = item as Record<string, unknown>
      const id = typeof actor['id'] === 'string' ? actor['id'].trim() : ''
      if (!id) continue
      out.push({
        id,
        name: (typeof actor['name'] === 'string' && actor['name'].trim()) || id,
        kind: actor['kind'] === 'sprite' ? 'sprite' : 'main',
      })
    }
    if (out.length > 0) return out
  }
  return []
}

/**
 * Selectable AI members for one host node: local main/sprites, every other
 * connected CoWorker grouped by node, and trusted external A2A peers.
 *
 * Keys are stable room-member ids (`main@cw_…`, `sprite:<id>@cw_…`) so the
 * create/invite checklists can round-trip the remote routing metadata.
 */
export function availableAiMembers(
  t: Translate,
  state: CoworkerUiState,
  coworkerId: string,
  room?: RoomView | null,
): AvailableRoomMember[] {
  const detail = state.details[coworkerId] ?? null
  const hostCoworker = state.coworkers.find((coworker) => coworker.id === coworkerId) ?? null
  const hostNodeId = peerNodeIdOf(state, coworkerId)
  const hostPeers = state.peersByCoworker[coworkerId]?.peers ?? []
  const pairedNodeIds = new Set(
    hostPeers.filter((peer) => peer.enabled).map((peer) => peer.node_id),
  )
  const hostGroup = hostCoworker?.displayName ?? t('roles.hostNode')
  const members: AvailableRoomMember[] = []
  const seen = new Set<string>()
  const seenNodeIds = new Set<string>()
  const push = (member: AvailableRoomMember): void => {
    if (seen.has(member.key)) return
    seen.add(member.key)
    members.push(member)
  }

  // Group 1 — the host node's own main and sprites.
  for (const channel of detail?.channels ?? []) {
    if (channel.kind === 'main') {
      push({
        key: 'main',
        id: 'main',
        kind: 'main',
        display_name: channelDisplayName(t, channel),
        attention_mode: 'immediate',
        groupLabel: hostGroup,
      })
    } else if (channel.kind === 'sprite') {
      push({
        key: channel.id,
        id: channel.id,
        kind: 'sprite',
        display_name: channelDisplayName(t, channel),
        participant_id: channel.id,
        attention_mode: 'mention_only',
        groupLabel: hostGroup,
      })
    }
  }

  // Group 2 — every other connected CoWorker, addressed through its node id.
  for (const other of state.coworkers) {
    if (other.id === coworkerId) continue
    const nodeId = peerNodeIdOf(state, other.id)
    if (!nodeId || nodeId === hostNodeId || seenNodeIds.has(nodeId)) continue
    seenNodeIds.add(nodeId)
    const isPaired = pairedNodeIds.has(nodeId)
    const otherDetail = state.details[other.id]
    const otherMain = otherDetail?.channels.find((channel) => channel.kind === 'main')
    const otherMainName = otherMain ? channelDisplayName(t, otherMain) : other.displayName
    push({
      key: `main@${nodeId}`,
      id: `main@${nodeId}`,
      kind: 'peer',
      display_name: otherMainName || other.displayName,
      node_id: nodeId,
      remote_actor: 'main',
      attention_mode: 'immediate',
      groupLabel: other.displayName,
      federated: true,
      directPaired: isPaired,
    })
    for (const sprite of otherDetail?.channels.filter((channel) => channel.kind === 'sprite') ??
      []) {
      push({
        key: `${sprite.id}@${nodeId}`,
        id: `${sprite.id}@${nodeId}`,
        kind: 'peer',
        display_name: channelDisplayName(t, sprite),
        node_id: nodeId,
        remote_actor: sprite.id,
        attention_mode: 'mention_only',
        groupLabel: other.displayName,
        federated: true,
        directPaired: isPaired,
      })
    }
  }

  // Group 3 — trusted external friends and A2A agents already in the roster.
  for (const peer of hostPeers) {
    if (!peer.enabled || seenNodeIds.has(peer.node_id)) continue
    seenNodeIds.add(peer.node_id)
    const actors = peerActorsOf(peer)
    if (actors.length > 0) {
      for (const actor of actors) {
        push({
          key: `${actor.id}@${peer.node_id}`,
          id: `${actor.id}@${peer.node_id}`,
          kind: 'peer',
          display_name: actor.name || peer.display_name,
          node_id: peer.node_id,
          remote_actor: actor.id,
          attention_mode: actor.kind === 'sprite' ? 'mention_only' : 'immediate',
          groupLabel: peer.display_name,
          federated: true,
          directPaired: true,
        })
      }
      continue
    }
    push({
      key: `main@${peer.node_id}`,
      id: `main@${peer.node_id}`,
      kind: 'peer',
      display_name: peer.display_name,
      node_id: peer.node_id,
      remote_actor: 'main',
      attention_mode: 'immediate',
      groupLabel: peer.display_name,
      federated: true,
      directPaired: true,
    })
  }

  // Keep existing local agents, archived sprites, and any peer member the
  // current rosters no longer advertise visible while editing.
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
    const nodeId = typeof member['node_id'] === 'string' ? member['node_id'] : ''
    const remoteActor = typeof member['remote_actor'] === 'string' ? member['remote_actor'] : ''
    const owner = nodeId ? coworkerForNode(state, nodeId) : null
    const peerLabel = nodeId
      ? (owner?.displayName ??
        hostPeers.find((peer) => peer.node_id === nodeId)?.display_name ??
        nodeId)
      : undefined
    push({
      key,
      id: key,
      kind,
      display_name: roomMemberDisplayName(t, coworkerId, member, detail, ''),
      ...(participant ? { participant_id: participant } : {}),
      ...(attention ? { attention_mode: attention } : {}),
      role: memberRole(member),
      ...(kind === 'peer' ? { groupLabel: peerLabel } : {}),
      ...(nodeId ? { node_id: nodeId } : {}),
      ...(remoteActor ? { remote_actor: remoteActor } : {}),
      ...(kind === 'peer' ? { federated: true } : {}),
      ...(kind === 'peer' && nodeId ? { directPaired: pairedNodeIds.has(nodeId) } : {}),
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
  if (available.kind === 'peer') {
    const nodeId = typeof member['node_id'] === 'string' ? member['node_id'] : ''
    const remoteActor = typeof member['remote_actor'] === 'string' ? member['remote_actor'] : ''
    if (available.node_id && nodeId === available.node_id) {
      if (!available.remote_actor || !remoteActor) {
        return id === available.id || kind === 'peer'
      }
      return remoteActor === available.remote_actor
    }
    return id === available.id
  }
  return kind === available.kind && id === available.id
}
