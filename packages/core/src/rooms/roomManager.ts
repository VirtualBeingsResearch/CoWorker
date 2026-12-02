import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from '../jsonPersistence.js'
import { getLogger } from '../logger.js'
import type { ConnectionSummary } from '../tools/communicateTools.js'
import type { MailboxMessage, MailboxStore } from '../attention/mailbox.js'
import type { AttentionRouter } from '../attention/router.js'
import type { AttentionMode, AttentionRoute } from '../attention/types.js'
const log = getLogger('core.rooms')

export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/
const MEMBER_ID_PATTERN = /^[^\s@]{1,64}$/

export type RoomMemberKind = 'user' | 'main' | 'sprite' | 'local_agent'
export type RoomDefaultUnmentionedPolicy = 'main_only' | 'member_modes'
export type RoomMemberAttentionMode = AttentionMode | 'mention_only'

export interface RoomMember {
  id: string
  kind: RoomMemberKind
  display_name: string
  attention_mode: RoomMemberAttentionMode
  participant_id?: string
}

export interface RoomRecord {
  id: string
  name: string
  description: string
  members: RoomMember[]
  default_unmentioned_policy: RoomDefaultUnmentionedPolicy
  max_auto_hops: number
  auto_hops_count: number
  created_at: string
  updated_at: string
}

export interface RoomCreateInput {
  id?: string
  name: string
  description?: string
  members?: RoomMemberInput[]
  default_unmentioned_policy?: RoomDefaultUnmentionedPolicy
  max_auto_hops?: number
}

export interface RoomMemberInput {
  id: string
  kind: RoomMemberKind
  display_name?: string
  attention_mode?: RoomMemberAttentionMode
  participant_id?: string
}

export interface RoomUpdatePatch {
  name?: string
  description?: string
  members?: RoomMemberInput[]
  default_unmentioned_policy?: RoomDefaultUnmentionedPolicy
  max_auto_hops?: number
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
}

export interface RoomMessageEvent {
  type: 'room.message'
  room: RoomRecord
  message: MailboxMessage
  mentions: string[]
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
  /** Broadcast callback used to fan `room.message` out to DSH/Stream clients. */
  onRoomMessage?: (event: RoomMessageEvent) => void | Promise<void>
  /** Bridges an explicitly mentioned local agent; room chatter never reaches it. */
  forwardLocalAgent?: (request: LocalAgentForwardRequest) => void | Promise<void>
}

export interface RoomDirectory {
  listRoomsForOwner(ownerId: string): RoomRecord[]
  listConnectionsForOwner(ownerId: string): ConnectionSummary[]
}

interface PersistedRooms {
  rooms: RoomRecord[]
}

const MEMBER_KINDS: ReadonlySet<string> = new Set(['user', 'main', 'sprite', 'local_agent'])
const MEMBER_MODES: ReadonlySet<string> = new Set([
  'immediate',
  'digest',
  'badge',
  'mention_or_badge',
  'mention_only',
])

function nowIso(now: () => Date): string {
  return now().toISOString()
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function defaultMemberMode(kind: RoomMemberKind): RoomMemberAttentionMode {
  if (kind === 'local_agent') return 'mention_only'
  if (kind === 'sprite') return 'mention_or_badge'
  return 'immediate'
}

function isMemberKind(value: unknown): value is RoomMemberKind {
  return typeof value === 'string' && MEMBER_KINDS.has(value)
}

function isMemberAttentionMode(value: unknown): value is RoomMemberAttentionMode {
  return typeof value === 'string' && MEMBER_MODES.has(value)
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
  return {
    id,
    kind,
    display_name: displayName,
    attention_mode:
      (attentionMode as RoomMemberAttentionMode | undefined) ?? defaultMemberMode(kind),
    ...(participant ? { participant_id: participant } : {}),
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

function normalizePolicy(raw: unknown): RoomDefaultUnmentionedPolicy {
  if (raw === undefined) return 'main_only'
  if (raw === 'main_only' || raw === 'member_modes') return raw
  throw new Error(tr('room.policy_invalid'))
}

function normalizeMaxHops(raw: unknown): number {
  if (raw === undefined) return 4
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(tr('room.max_hops_invalid'))
  return Math.min(100, Math.trunc(value))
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

function memberOwnerId(member: RoomMember): string | null {
  if (member.kind === 'main') return 'main'
  if (member.kind !== 'sprite') return null
  const participant = member.participant_id?.trim()
  if (participant?.startsWith('sprite:')) return participant
  return `sprite:${member.id}`
}

function ownerMatchesMember(member: RoomMember, ownerId: string): boolean {
  if (member.kind === 'main') return ownerId === 'main'
  if (member.kind !== 'sprite') return false
  if (ownerId === `sprite:${member.id}`) return true
  return Boolean(member.participant_id && member.participant_id === ownerId)
}

/** Canonical mailbox channel key for one room. */
export function roomChannelKey(roomId: string): string {
  return `room:${roomId.trim()}`
}

function normalizePersistedRoom(raw: unknown): RoomRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = typeof record['id'] === 'string' ? record['id'].trim() : ''
  if (!ROOM_ID_PATTERN.test(id)) return null
  const name = typeof record['name'] === 'string' ? record['name'].trim() : ''
  if (!name) return null
  try {
    const members = normalizeMembers(record['members'])
    const createdAt =
      typeof record['created_at'] === 'string' && record['created_at']
        ? record['created_at']
        : new Date().toISOString()
    const updatedAt =
      typeof record['updated_at'] === 'string' && record['updated_at']
        ? record['updated_at']
        : createdAt
    return {
      id,
      name,
      description: typeof record['description'] === 'string' ? record['description'] : '',
      members,
      default_unmentioned_policy: normalizePolicy(record['default_unmentioned_policy']),
      max_auto_hops: normalizeMaxHops(record['max_auto_hops']),
      auto_hops_count: Math.max(0, Math.trunc(Number(record['auto_hops_count']) || 0)),
      created_at: createdAt,
      updated_at: updatedAt,
    }
  } catch {
    return null
  }
}

/**
 * Server-native sprite rooms. Rooms persist only configuration here; every
 * message is appended to the unified `MailboxStore` under `room:<id>`, from
 * which the same `AttentionRouter` delivers it to each AI member independently.
 */
export class RoomManager implements RoomDirectory {
  readonly dataDir: string
  readonly roomsPath: string
  private readonly mailbox: MailboxStore
  private readonly router: AttentionRouter
  private readonly now: () => Date
  private readonly onRoomMessage: ((event: RoomMessageEvent) => void | Promise<void>) | null
  private readonly forwardLocalAgent:
    ((request: LocalAgentForwardRequest) => void | Promise<void>) | null
  private rooms = new Map<string, RoomRecord>()

  constructor(options: RoomManagerOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.roomsPath = path.join(this.dataDir, 'rooms', 'rooms.json')
    this.mailbox = options.mailbox
    this.router = options.router
    this.now = options.now ?? (() => new Date())
    this.onRoomMessage = options.onRoomMessage ?? null
    this.forwardLocalAgent = options.forwardLocalAgent ?? null
    mkdirSync(path.dirname(this.roomsPath), { recursive: true })
    this.load()
  }

  private load(): void {
    const raw = readJsonFileSync<unknown>(this.roomsPath)
    if (!raw) return
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as PersistedRooms).rooms)
        ? (raw as PersistedRooms).rooms
        : []
    for (const item of list) {
      const room = normalizePersistedRoom(item)
      if (room) this.rooms.set(room.id, room)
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

  listRooms(): RoomRecord[] {
    return [...this.rooms.values()]
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .map((room) => this.copyRoom(room))
  }

  getRoom(roomId: string): RoomRecord | null {
    const room = this.rooms.get(roomId.trim())
    return room ? this.copyRoom(room) : null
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
    const now = nowIso(this.now)
    const room: RoomRecord = {
      id,
      name,
      description: input.description?.trim() ?? '',
      members: normalizeMembers(input.members),
      default_unmentioned_policy: normalizePolicy(input.default_unmentioned_policy),
      max_auto_hops: normalizeMaxHops(input.max_auto_hops),
      auto_hops_count: 0,
      created_at: now,
      updated_at: now,
    }
    this.rooms.set(room.id, room)
    this.persist()
    return this.copyRoom(room)
  }

  updateRoom(roomId: string, patch: RoomUpdatePatch): RoomRecord {
    const id = roomId.trim()
    const existing = this.rooms.get(id)
    if (!existing) throw new Error(tr('room.missing', { id }))
    const name = patch.name === undefined ? existing.name : patch.name.trim()
    if (!name) throw new Error(tr('room.name_required'))
    const updated: RoomRecord = {
      ...existing,
      name,
      description:
        patch.description === undefined ? existing.description : String(patch.description),
      members: patch.members === undefined ? existing.members : normalizeMembers(patch.members),
      default_unmentioned_policy:
        patch.default_unmentioned_policy === undefined
          ? existing.default_unmentioned_policy
          : normalizePolicy(patch.default_unmentioned_policy),
      max_auto_hops:
        patch.max_auto_hops === undefined
          ? existing.max_auto_hops
          : normalizeMaxHops(patch.max_auto_hops),
      updated_at: nowIso(this.now),
    }
    this.rooms.set(id, updated)
    this.persist()
    return this.copyRoom(updated)
  }

  deleteRoom(roomId: string): boolean {
    const id = roomId.trim()
    const deleted = this.rooms.delete(id)
    if (deleted) this.persist()
    return deleted
  }

  listMessages(
    roomId: string,
    options: { afterSeq?: number; limit?: number } = {},
  ): MailboxMessage[] {
    const id = roomId.trim()
    if (!this.rooms.has(id)) throw new Error(tr('room.missing', { id }))
    return this.mailbox.listMessages(roomChannelKey(id), options)
  }

  private findSender(room: RoomRecord, input: RoomPostInput): RoomMember {
    const speakerId = input.speaker_id.trim()
    const member = room.members.find((candidate) => {
      if (candidate.kind !== input.speaker_kind) return false
      if (candidate.id === speakerId) return true
      if (candidate.participant_id && candidate.participant_id === speakerId) return true
      return input.speaker_kind === 'sprite' && `sprite:${candidate.id}` === speakerId
    })
    if (!member) {
      throw new Error(tr('room.member_missing', { speaker: speakerId, room: room.name }))
    }
    return member
  }

  /**
   * Resolves explicit mentions and `@<id>` / `@<display_name>` tokens in the
   * text against room members. Longest tokens win so `@frontend-lead` is not
   * partially matched by `@frontend`.
   */
  resolveMentions(room: RoomRecord, text: string, explicit?: readonly string[]): RoomMember[] {
    const resolved = new Set<string>()
    const byLookup = new Map<string, RoomMember>()
    for (const member of room.members) {
      for (const token of [member.id, member.display_name, member.participant_id ?? '']) {
        const normalized = token.trim().toLowerCase().replace(/^@/, '')
        if (!normalized) continue
        byLookup.set(normalized, member)
      }
    }
    for (const raw of explicit ?? []) {
      const key = String(raw).trim().toLowerCase().replace(/^@/, '')
      const member = byLookup.get(key)
      if (member) resolved.add(member.id)
    }
    const candidates = [...byLookup.entries()]
      .map(([token, member]) => ({ token, member }))
      .sort((a, b) => b.token.length - a.token.length)
    for (const candidate of candidates) {
      const escaped = candidate.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const expression = new RegExp(`@${escaped}(?![A-Za-z0-9_:-])`, 'iu')
      if (expression.test(text)) resolved.add(candidate.member.id)
    }
    return room.members.filter((member) => resolved.has(member.id))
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

  private renderInbound(room: RoomRecord, speaker: string, content: string): string {
    return tr('room.inbound_message', {
      room: room.name,
      speaker,
      content,
    })
  }

  async postMessage(roomId: string, input: RoomPostInput): Promise<RoomPostResult> {
    const id = roomId.trim()
    const existing = this.rooms.get(id)
    if (!existing) throw new Error(tr('room.missing', { id }))
    const room = this.copyRoom(existing)
    const sender = this.findSender(room, input)
    const speakerName = input.speaker_name?.trim() || sender.display_name
    const content = input.content ?? ''
    const mentionedMembers = this.resolveMentions(room, content, input.mentions)
    const mentionIds = mentionedMembers.map((member) => member.id)
    const mailboxMentions = this.mentionTokens(mentionedMembers)
    const message = this.mailbox.appendMessage({
      channel_key: roomChannelKey(room.id),
      channel_label: room.name,
      speaker_kind: input.speaker_kind,
      speaker_id: input.speaker_id.trim(),
      speaker_name: speakerName,
      content,
      attachments: input.attachments ?? [],
      mentions: mailboxMentions,
      ...(input.message_id ? { message_id: input.message_id } : {}),
      ...(input.created_at ? { created_at: input.created_at } : {}),
      extra: {
        ...(input.extra ?? {}),
        room_id: room.id,
        member_id: sender.id,
        mention_member_ids: mentionIds,
      },
    })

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

    const loopBreaker = !isUser && nextHops > updatedRoom.max_auto_hops
    const deliveries: RoomDelivery[] = []
    for (const member of updatedRoom.members) {
      if (member.id === sender.id) continue
      const isMention = mentionedMembers.some((item) => item.id === member.id)
      if (member.kind === 'local_agent') {
        if (!isMention || loopBreaker || !this.forwardLocalAgent) continue
        const participantId = member.participant_id?.trim() || member.id
        try {
          await this.forwardLocalAgent({
            room: visibleRoom,
            member: { ...member },
            participant_id: participantId,
            content: this.renderInbound(visibleRoom, speakerName, content),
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
      if (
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
          force_badge: loopBreaker,
          render_content: this.renderInbound(visibleRoom, speakerName, content),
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
    return {
      room: visibleRoom,
      message,
      mentions: mentionIds,
      deliveries,
      auto_hops_count: nextHops,
      loop_breaker: loopBreaker,
    }
  }

  listRoomsForOwner(ownerId: string): RoomRecord[] {
    const owner = ownerId.trim()
    return this.listRooms().filter((room) =>
      room.members.some(
        (member) =>
          (member.kind === 'user' && member.id === owner) || ownerMatchesMember(member, owner),
      ),
    )
  }

  listConnectionsForOwner(ownerId: string): ConnectionSummary[] {
    return this.listRoomsForOwner(ownerId).map((room) => ({
      participant_id: roomChannelKey(room.id),
      channel: 'room',
      kind: 'room',
      display_name: room.name,
      active: true,
      last_sent_at: null,
      last_received_at: null,
    }))
  }
}
