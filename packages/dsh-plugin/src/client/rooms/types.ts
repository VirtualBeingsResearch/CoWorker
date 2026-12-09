import type { ReactNode } from 'react'
import type {
  ActorMember,
  RoomInvite,
  RoomMessage,
  RoomView,
  SpaceChild,
} from '@virtualbeings/im-proto/node'
import type { roomEn } from './locales.js'

export type { ActorMember, RoomInvite, RoomMessage, RoomView, SpaceChild }
export type RoomKey = keyof typeof roomEn
export type RoomTranslate = (key: RoomKey, args?: Record<string, string | number>) => string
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

export type AttachmentRef = { attachmentId: string; filename: string; size: number; mime: string }
export type RoomTag = RoomView['tags'][number]
export type RoomKind = RoomView['kind']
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
