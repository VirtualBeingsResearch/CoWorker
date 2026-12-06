import { randomBytes } from 'node:crypto'
import type { ChannelNotificationLevel } from '../config.js'
import type {
  ClientEditRecord,
  ClientForwardedItem,
  ClientMessageStore,
  StoredClientMessage,
} from '../storage/clientStore.js'

export type HubStatus = 'online' | 'offline' | 'connecting' | 'error'

export type RoomArchivedReason = 'left' | 'kicked'

export interface ProactiveMessage {
  readonly id: string
  readonly coworkerId: string
  readonly channelId: string
  readonly actor: string
  readonly actorName?: string
  readonly text: string
  readonly attachments: readonly unknown[]
  readonly extra: Record<string, unknown>
  readonly timestamp: string
  readonly fromUser: boolean
  readonly roomId?: string
  readonly mentions?: readonly string[]
  readonly pending?: boolean
  readonly seq?: number
  readonly eventId?: string
  readonly replyToId?: string | null
  readonly threadRootId?: string | null
  readonly editedAt?: string | null
  readonly editVersion?: number
  readonly editHistory?: readonly ClientEditRecord[]
  readonly recalledAt?: string | null
  readonly recalledBy?: string | null
  readonly forwardedItems?: readonly ClientForwardedItem[]
  readonly reactions?: Readonly<Record<string, readonly string[]>>
  readonly threadReplyCount?: number
  readonly threadLatestAt?: string | null
  readonly threadLatestSpeaker?: string | null
}

export interface ProactiveRoom {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly members: readonly Record<string, unknown>[]
  readonly defaultUnmentionedPolicy: string
  readonly maxAutoHops: number
  readonly updatedAt: string
  readonly kind?: 'group' | 'channel' | 'space'
  readonly spaceId?: string | null
  readonly childRoomIds?: readonly string[]
  readonly announcement?: Record<string, unknown> | null
  readonly board?: readonly Record<string, unknown>[]
  readonly channelPostPolicy?: 'all' | 'admins_only'
  readonly allowComments?: boolean
  readonly allowMemberDm?: boolean
  readonly readReceiptsEnabled?: boolean
  readonly analyticsVisibility?: 'owner_only' | 'admins'
  readonly maxAttachmentBytes?: number
  readonly maxRoomStorageBytes?: number
  readonly archivedReason?: RoomArchivedReason | null
  /** Redirect installed on the old host after a room host migration. */
  readonly migratedTo?: Record<string, unknown> | null
}

export type HubEvent =
  | { readonly type: 'coworker.message'; readonly data: ProactiveMessage }
  | {
      readonly type: 'coworker.notify'
      readonly data: {
        readonly id: string
        readonly coworkerId: string
        readonly coworkerName: string
        readonly channelId: string
        readonly actor: string
        readonly actorName?: string
        readonly text: string
        readonly timestamp: string
        /** True when the message addresses this user or the whole room. */
        readonly mentioned?: boolean
      }
    }
  | {
      readonly type: 'coworker.room.message'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly message: ProactiveMessage
        readonly mentions: readonly string[]
      }
    }
  | {
      readonly type: 'coworker.room.read_cursor'
      readonly data: Record<string, unknown>
    }
  | {
      readonly type: 'coworker.room.deleted'
      readonly data: {
        readonly coworkerId: string
        readonly roomId: string
      }
    }
  | {
      readonly type: 'coworker.room.updated'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
      }
    }
  | {
      readonly type: 'coworker.room.archived'
      readonly data: {
        readonly coworkerId: string
        readonly roomId: string
        readonly reason: RoomArchivedReason
        readonly room: ProactiveRoom
      }
    }
  | {
      readonly type: 'coworker.room.message.edited'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly message: ProactiveMessage
      }
    }
  | {
      readonly type: 'coworker.room.message.recalled'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly message: ProactiveMessage
      }
    }
  | {
      readonly type: 'coworker.room.message.reaction'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly message: ProactiveMessage
        readonly emoji: string
        readonly actorId: string
        readonly added: boolean
      }
    }
  | {
      readonly type: 'coworker.room.announcement.updated'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly announcement: Record<string, unknown> | null
      }
    }
  | {
      readonly type: 'coworker.room.board.updated'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly board: readonly Record<string, unknown>[]
      }
    }
  | {
      readonly type: 'coworker.room.member.changed'
      readonly data: {
        readonly coworkerId: string
        readonly room: ProactiveRoom
        readonly action: string
        readonly memberId: string
      }
    }
  | {
      readonly type: 'coworker.room.read_receipts'
      readonly data: {
        readonly coworkerId: string
        readonly roomId: string
        readonly cursors: readonly Record<string, unknown>[]
      }
    }
  | {
      readonly type: 'coworker.room.typing'
      readonly data: {
        readonly coworkerId: string
        readonly roomId: string
        readonly actorId: string
        readonly actorName: string
        readonly active: boolean
        readonly timestamp: string
      }
    }
  | {
      readonly type: 'coworker.attention.updated'
      readonly data: Record<string, unknown>
    }
  | {
      readonly type: 'coworker.status'
      readonly data: {
        readonly coworkerId: string
        readonly status: HubStatus
        readonly detail?: string
        readonly participantId?: string
      }
    }
  | {
      readonly type: 'coworker.unread'
      readonly data: {
        readonly coworkerId: string
        readonly channelId: string
        readonly unread: number
        readonly total: number
      }
    }
  | {
      readonly type: 'coworker.message.recalled'
      readonly data: {
        readonly coworkerId: string
        readonly channelId: string
        readonly messageId: string
        readonly recalledAt: string
        readonly recalledBy: string
      }
    }
  | {
      /** One pending F2F room invite arrived from a trusted peer. */
      readonly type: 'coworker.peer.invite'
      readonly data: {
        readonly coworkerId: string
        readonly invite: Record<string, unknown>
      }
    }
  | {
      /** The peer roster of one or more teammates changed. */
      readonly type: 'coworker.peers.updated'
      readonly data: {
        readonly reason: string
        readonly coworkerIds?: readonly string[]
      }
    }
  | {
      /** One room was moved to another host and is now a read-only tombstone. */
      readonly type: 'coworker.room.migrated'
      readonly data: {
        readonly coworkerId: string
        readonly roomId: string
        readonly room: ProactiveRoom
        readonly tombstone: Record<string, unknown>
      }
    }
  | {
      /** A third-party peer asks this node to trust a room's new host. */
      readonly type: 'coworker.migration.request'
      readonly data: {
        readonly coworkerId: string
        readonly request: Record<string, unknown>
      }
    }
  | {
      /** Live batch-migration progress emitted by the Host orchestrator. */
      readonly type: 'coworker.migration.progress'
      readonly data: Record<string, unknown>
    }

export interface ProactiveHubOptions {
  readonly broadcast?: (event: HubEvent) => void
  readonly onMessage?: (message: ProactiveMessage) => void | Promise<void>
  readonly onCommand?: (
    coworkerId: string,
    payload: Record<string, unknown>,
  ) => void | Promise<void>
  /** Route a `conversation_id=<local session>` chat frame straight to that session. */
  readonly onSessionMessage?: (
    coworkerId: string,
    payload: Record<string, unknown>,
  ) => boolean | Promise<boolean>
  readonly displayName?: (coworkerId: string) => string
  readonly toast?: boolean
  readonly now?: () => Date
  /** Durable local Client cache; messages survive a DSH restart when present. */
  readonly store?: ClientMessageStore
  /** `${coworkerId}::${channelId}` -> how much that channel may interrupt. */
  readonly channelNotifications?: Readonly<Record<string, ChannelNotificationLevel>>
  /** `${coworkerId}::${channelId}` keys where `@所有人` does not count as a mention. */
  readonly silentMentionAll?: readonly string[]
  /** Human display name used to recognize `@Name` room mentions. */
  readonly userName?: string
}

interface CoworkerState {
  readonly coworkerId: string
  status: HubStatus
  detail?: string
  participantId?: string
  readonly channels: Map<string, ProactiveMessage[]>
  readonly unread: Map<string, number>
  readonly rooms: Map<string, ProactiveRoom>
  readonly roomMessages: Map<string, ProactiveMessage[]>
  attention?: Record<string, unknown>
  readCursors: Map<string, Record<string, unknown>>
}

const CHANNEL_LIMIT = 300
const ROOM_LIMIT = 300

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberValue(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function newId(): string {
  return randomBytes(9).toString('base64url')
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

function normalizeRoom(value: unknown): ProactiveRoom | null {
  const room = record(value)
  const id = text(room['id']).trim()
  if (!id) return null
  const members = Array.isArray(room['members'])
    ? room['members'].filter(
        (member): member is Record<string, unknown> =>
          Boolean(member) && typeof member === 'object' && !Array.isArray(member),
      )
    : []
  const kindRaw = text(room['kind']) || 'group'
  const kind: 'group' | 'channel' | 'space' =
    kindRaw === 'channel' || kindRaw === 'space' ? kindRaw : 'group'
  const postPolicyRaw = text(room['channel_post_policy'] ?? room['channelPostPolicy'])
  const visibilityRaw = text(room['analytics_visibility'] ?? room['analyticsVisibility'])
  const archivedRaw = text(room['archived_reason'] ?? room['archivedReason'])
  const announcement = record(room['announcement'])
  const board = Array.isArray(room['board'])
    ? room['board'].filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      )
    : []
  const spaceId = text(room['space_id'] ?? room['spaceId'])
  const migratedRaw = record(room['migrated_to'] ?? room['migratedTo'])
  return {
    id,
    name: text(room['name']) || id,
    description: text(room['description']),
    members,
    defaultUnmentionedPolicy:
      text(room['default_unmentioned_policy'] ?? room['defaultUnmentionedPolicy']) || 'main_only',
    maxAutoHops: Number(room['max_auto_hops'] ?? room['maxAutoHops'] ?? 0) || 0,
    updatedAt: text(room['updated_at'] ?? room['updatedAt']),
    kind,
    spaceId: spaceId || null,
    childRoomIds: stringList(room['child_room_ids'] ?? room['childRoomIds']),
    announcement: Object.keys(announcement).length > 0 ? announcement : null,
    board,
    channelPostPolicy:
      postPolicyRaw === 'admins_only' ? 'admins_only' : kind === 'channel' ? 'admins_only' : 'all',
    allowComments: boolValue(room['allow_comments'] ?? room['allowComments'], true),
    allowMemberDm: boolValue(room['allow_member_dm'] ?? room['allowMemberDm'], false),
    readReceiptsEnabled: boolValue(
      room['read_receipts_enabled'] ?? room['readReceiptsEnabled'],
      false,
    ),
    analyticsVisibility: visibilityRaw === 'admins' ? 'admins' : 'owner_only',
    maxAttachmentBytes:
      Number(room['max_attachment_bytes'] ?? room['maxAttachmentBytes']) || 5 * 1024 * 1024 * 1024,
    maxRoomStorageBytes:
      Number(room['max_room_storage_bytes'] ?? room['maxRoomStorageBytes']) ||
      10 * 1024 * 1024 * 1024,
    archivedReason: archivedRaw === 'left' || archivedRaw === 'kicked' ? archivedRaw : null,
    migratedTo: Object.keys(migratedRaw).length > 0 ? migratedRaw : null,
  }
}

/**
 * Shared mention predicate: explicit metadata, the room's human seats, and a
 * textual fallback for older servers that never populated `mention_all`.
 */
export function mentionKindOf(
  room: ProactiveRoom | null,
  mentions: readonly string[],
  textValue: string,
  participantId?: string,
  extra: Record<string, unknown> = {},
  userName = '',
): { direct: boolean; all: boolean } {
  const normalized = new Set<string>()
  for (const raw of mentions) {
    const token = String(raw).trim().toLowerCase().replace(/^@/, '')
    if (token) normalized.add(token)
  }
  const humanTokens = new Set<string>()
  const addToken = (value: unknown): void => {
    const token = typeof value === 'string' ? value.trim().toLowerCase() : ''
    if (token) humanTokens.add(token)
  }
  addToken(participantId)
  for (const member of room?.members ?? []) {
    if (member['kind'] !== 'user') continue
    addToken(member['id'])
    addToken(member['participant_id'])
  }
  addToken(userName)

  const allAliases = new Set(['all', 'everyone', '所有人'])
  let all = extra['mention_all'] === true
  for (const token of normalized) {
    if (allAliases.has(token)) all = true
  }
  if (/@(?:all|everyone|所有人)(?![a-z0-9_:-])/iu.test(textValue)) all = true

  // A `@all` broadcast mentions every member, so the human seat in `mentions`
  // says nothing about a direct call; only an `@Name` in the text still does.
  let direct = false
  if (!all) {
    for (const token of normalized) {
      if (allAliases.has(token)) continue
      // `user` is the generic human seat older servers wrote; it is always direct.
      if (token === 'user' || humanTokens.has(token)) {
        direct = true
        break
      }
    }
  }
  if (!direct && userName && textValue.toLowerCase().includes(`@${userName.toLowerCase()}`)) {
    direct = true
  }
  // Old servers only wrote the generic human seat, never the display name.
  if (!direct && !all && /@user(?![A-Za-z0-9_:-])/iu.test(textValue)) direct = true
  return { direct, all }
}

export function isMentioningUser(
  room: ProactiveRoom | null,
  mentions: readonly string[],
  textValue: string,
  participantId?: string,
  extra: Record<string, unknown> = {},
  userName = '',
): boolean {
  const kind = mentionKindOf(room, mentions, textValue, participantId, extra, userName)
  return kind.direct || kind.all
}

function actorLabel(actor: string): string {
  // An empty label lets the Client localize the main author as `roles.main`.
  if (actor === 'main') return ''
  if (actor.startsWith('sprite:')) return `Sprite ${actor.slice('sprite:'.length)}`
  if (actor.startsWith('bubble:')) return `Bubble ${actor.slice('bubble:'.length)}`
  if (actor.startsWith('local_agent:')) return `Local agent ${actor.slice('local_agent:'.length)}`
  return actor
}

/**
 * Fan-in for every teammate's SSE stream.
 *
 * It owns unread counts and bounded recent-message caches, forwards commands to
 * the orchestrator, emits DSH-client SSE events, and optionally bridges a
 * partner-initiated message into a local Session through one write path.
 */
export class ProactiveHub {
  private readonly options: ProactiveHubOptions
  private readonly now: () => Date
  private readonly states = new Map<string, CoworkerState>()
  private readonly listeners = new Set<(event: HubEvent) => void>()
  private displayNameOf: ((coworkerId: string) => string) | undefined
  private toastsEnabled: boolean
  private channelNotifications: Map<string, ChannelNotificationLevel>
  private silentMentionAll: Set<string>
  private userName: string
  private readonly store: ClientMessageStore | undefined
  private bridgedMessageHandler:
    | ((
        coworkerId: string,
        conversationId: string,
        payload: Record<string, unknown>,
      ) => void | Promise<void>)
    | null = null

  /** Register a handler for `dsh-bridge:*` replies so they never leak into DM tabs. */
  setBridgedMessageHandler(
    handler:
      | ((
          coworkerId: string,
          conversationId: string,
          payload: Record<string, unknown>,
        ) => void | Promise<void>)
      | null,
  ): void {
    this.bridgedMessageHandler = handler
  }

  constructor(options: ProactiveHubOptions = {}) {
    this.options = options
    this.now = options.now ?? (() => new Date())
    this.displayNameOf = options.displayName
    this.toastsEnabled = options.toast !== false
    this.channelNotifications = new Map(
      Object.entries(options.channelNotifications ?? {}).map(([key, level]) => [key, level]),
    )
    this.silentMentionAll = new Set(
      (options.silentMentionAll ?? []).map((key) => String(key).trim()).filter(Boolean),
    )
    this.userName = (options.userName ?? '').trim()
    this.store = options.store
  }

  /** Refresh settings that affect future notifications without a restart. */
  applyConfig(options: {
    displayName?: (coworkerId: string) => string
    toast?: boolean
    channelNotifications?: Readonly<Record<string, ChannelNotificationLevel>>
    silentMentionAll?: readonly string[]
    userName?: string
  }): void {
    if (options.displayName) this.displayNameOf = options.displayName
    if (options.toast !== undefined) this.toastsEnabled = options.toast
    if (options.channelNotifications !== undefined) {
      this.channelNotifications = new Map(Object.entries(options.channelNotifications))
    }
    if (options.silentMentionAll !== undefined) {
      this.silentMentionAll = new Set(
        options.silentMentionAll.map((key) => String(key).trim()).filter(Boolean),
      )
    }
    if (options.userName !== undefined) this.userName = String(options.userName).trim()
  }

  /** Notification level of one channel; everything notifies until configured otherwise. */
  notificationLevelOf(coworkerId: string, channelId: string): ChannelNotificationLevel {
    return this.channelNotifications.get(`${coworkerId}::${channelId}`) ?? 'all'
  }

  /** Whether `@所有人` is downgraded to an ordinary message on this channel. */
  private silencesMentionAll(coworkerId: string, channelId: string): boolean {
    return this.silentMentionAll.has(`${coworkerId}::${channelId}`)
  }

  /**
   * Whether a room message addresses the human user or the entire room.
   *
   * The check combines the server's explicit `mentions` metadata, the room's
   * human member records, and a textual fallback for older servers that never
   * populated `mention_all`.
   */
  isMentioningUser(
    room: ProactiveRoom | null,
    mentions: readonly string[],
    textValue: string,
    participantId?: string,
    extra: Record<string, unknown> = {},
  ): boolean {
    return isMentioningUser(room, mentions, textValue, participantId, extra, this.userName)
  }

  private state(coworkerId: string): CoworkerState {
    const existing = this.states.get(coworkerId)
    if (existing) return existing
    const created: CoworkerState = {
      coworkerId,
      status: 'offline',
      channels: new Map(),
      unread: new Map(),
      rooms: new Map(),
      roomMessages: new Map(),
      readCursors: new Map(),
    }
    this.states.set(coworkerId, created)
    return created
  }

  /** Full channel key used by the durable cache (`room:<id>` for rooms). */
  private channelKeyOf(message: ProactiveMessage): string {
    return message.roomId ? `room:${message.roomId}` : message.channelId
  }

  private roomJson(room: ProactiveRoom): Record<string, unknown> {
    return {
      id: room.id,
      name: room.name,
      description: room.description,
      members: room.members,
      default_unmentioned_policy: room.defaultUnmentionedPolicy,
      max_auto_hops: room.maxAutoHops,
      updated_at: room.updatedAt,
      kind: room.kind ?? 'group',
      space_id: room.spaceId ?? null,
      child_room_ids: room.childRoomIds ?? [],
      announcement: room.announcement ?? null,
      board: room.board ?? [],
      channel_post_policy: room.channelPostPolicy ?? 'all',
      allow_comments: room.allowComments ?? true,
      allow_member_dm: room.allowMemberDm ?? false,
      read_receipts_enabled: room.readReceiptsEnabled ?? false,
      analytics_visibility: room.analyticsVisibility ?? 'owner_only',
      max_attachment_bytes: room.maxAttachmentBytes ?? 5 * 1024 * 1024 * 1024,
      max_room_storage_bytes: room.maxRoomStorageBytes ?? 10 * 1024 * 1024 * 1024,
      archived_reason: room.archivedReason ?? null,
      migrated_to: room.migratedTo ?? null,
    }
  }

  /** Persist one room's metadata when a durable Client store is attached. */
  private persistRoom(coworkerId: string, room: ProactiveRoom, latestSeq?: number): void {
    if (!this.store) return
    try {
      this.store.upsertChannel(coworkerId, `room:${room.id}`, {
        kind: room.kind ?? 'group',
        label: room.name,
        room: this.roomJson(room),
        ...(latestSeq !== undefined
          ? { latestSeq }
          : { latestSeq: this.store.latestSeq(coworkerId, `room:${room.id}`) }),
        ...(room.archivedReason ? { archivedReason: room.archivedReason } : {}),
      })
    } catch {
      // A local cache write must never break message delivery.
    }
  }

  private messageToStored(message: ProactiveMessage) {
    return {
      coworkerId: message.coworkerId,
      channelId: this.channelKeyOf(message),
      messageId: message.id,
      ...(message.eventId ? { eventId: message.eventId } : {}),
      seq: message.seq ?? 0,
      actor: message.actor,
      actorName: message.actorName ?? '',
      text: message.text,
      timestamp: message.timestamp,
      fromUser: message.fromUser,
      replyToId: message.replyToId ?? null,
      threadRootId: message.threadRootId ?? null,
      editedAt: message.editedAt ?? null,
      editVersion: message.editVersion ?? 0,
      editHistory: message.editHistory ?? [],
      recalledAt: message.recalledAt ?? null,
      recalledBy: message.recalledBy ?? null,
      forwardedItems: message.forwardedItems ?? [],
      reactions: message.reactions ?? {},
      attachments: message.attachments,
      mentions: message.mentions ?? [],
      extra: message.extra,
    }
  }

  /** Persist one message; a cache failure never interrupts the live stream. */
  private persistMessage(message: ProactiveMessage): void {
    if (!this.store) return
    try {
      this.store.upsertMessage(this.messageToStored(message))
    } catch {
      // Local persistence is best-effort and must not block the fan-out.
    }
  }

  private storedToMessage(stored: StoredClientMessage): ProactiveMessage {
    const roomId = stored.channelId.startsWith('room:')
      ? stored.channelId.slice('room:'.length)
      : undefined
    return {
      id: stored.messageId,
      coworkerId: stored.coworkerId,
      channelId: stored.channelId,
      actor: stored.actor,
      actorName: stored.actorName,
      text: stored.text,
      attachments: stored.attachments ?? [],
      extra: stored.extra ?? {},
      timestamp: stored.timestamp,
      fromUser: stored.fromUser,
      ...(roomId ? { roomId } : {}),
      ...(stored.mentions && stored.mentions.length > 0 ? { mentions: stored.mentions } : {}),
      seq: stored.seq ?? 0,
      ...(stored.eventId ? { eventId: stored.eventId } : {}),
      replyToId: stored.replyToId ?? null,
      threadRootId: stored.threadRootId ?? null,
      editedAt: stored.editedAt ?? null,
      editVersion: stored.editVersion ?? 0,
      ...(stored.editHistory && stored.editHistory.length > 0
        ? { editHistory: stored.editHistory }
        : {}),
      recalledAt: stored.recalledAt ?? null,
      recalledBy: stored.recalledBy ?? null,
      ...(stored.forwardedItems && stored.forwardedItems.length > 0
        ? { forwardedItems: stored.forwardedItems }
        : {}),
      ...(stored.reactions && Object.keys(stored.reactions).length > 0
        ? { reactions: stored.reactions }
        : {}),
      ...(stored.threadReplyCount > 0 ? { threadReplyCount: stored.threadReplyCount } : {}),
      threadLatestAt: stored.threadLatestAt ?? null,
      threadLatestSpeaker: stored.threadLatestSpeaker ?? null,
    }
  }

  /** Rebuild one room transcript from the durable cache after a restart. */
  private hydrateRoomMessages(
    coworkerId: string,
    roomId: string,
    limit: number,
  ): ProactiveMessage[] {
    if (!this.store) return []
    try {
      return this.store
        .listMessages(coworkerId, `room:${roomId}`, {
          limit: Math.max(limit, 1),
          includeThreads: true,
        })
        .map((stored) => this.storedToMessage(stored))
    } catch {
      return []
    }
  }

  private hydrateChannelMessages(
    coworkerId: string,
    channelId: string,
    limit: number,
  ): ProactiveMessage[] {
    if (!this.store || channelId.startsWith('room:')) return []
    try {
      return this.store
        .listMessages(coworkerId, channelId, { limit: Math.max(limit, 1) })
        .map((stored) => this.storedToMessage(stored))
    } catch {
      return []
    }
  }

  /** Replace a cached message in place, or append it when the event is newer. */
  private replaceRoomMessage(
    state: CoworkerState,
    roomId: string,
    message: ProactiveMessage,
  ): void {
    const list = state.roomMessages.get(roomId) ?? []
    const index = list.findIndex((item) => item.id === message.id)
    if (index >= 0) {
      const next = [...list]
      next[index] = message
      state.roomMessages.set(roomId, next)
    } else {
      list.push(message)
      if (list.length > ROOM_LIMIT) list.splice(0, list.length - ROOM_LIMIT)
      state.roomMessages.set(roomId, list)
    }
  }

  private applyRoomSnapshot(coworkerId: string, rawRoom: unknown): ProactiveRoom | null {
    const raw = record(rawRoom)
    const room = normalizeRoom(rawRoom)
    if (!room) return null
    const state = this.state(coworkerId)
    const cached = state.rooms.get(room.id)
    // A partial legacy event may omit fields it does not own (for example a
    // member change without the announcement). Keep the cached value then.
    const merged: ProactiveRoom = cached
      ? {
          ...room,
          announcement: 'announcement' in raw ? room.announcement : (cached.announcement ?? null),
          board: 'board' in raw ? room.board : (cached.board ?? []),
          childRoomIds:
            'child_room_ids' in raw || 'childRoomIds' in raw
              ? room.childRoomIds
              : (cached.childRoomIds ?? []),
          archivedReason:
            'archived_reason' in raw || 'archivedReason' in raw
              ? room.archivedReason
              : (cached.archivedReason ?? null),
          migratedTo:
            'migrated_to' in raw || 'migratedTo' in raw
              ? room.migratedTo
              : (cached.migratedTo ?? null),
        }
      : room
    state.rooms.set(room.id, merged)
    this.persistRoom(coworkerId, merged)
    return merged
  }

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: HubEvent): void {
    this.options.broadcast?.(event)
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // One broken UI subscriber must not stop the fan-out.
      }
    }
  }

  /** Forward a peer-room invite received on a teammate's SSE stream. */
  emitPeerInvite(coworkerId: string, invite: Record<string, unknown>): void {
    this.emit({ type: 'coworker.peer.invite', data: { coworkerId, invite } })
  }

  /** Forward a signed third-party migration-consent request to every open tab. */
  emitMigrationRequest(coworkerId: string, request: Record<string, unknown>): void {
    this.emit({ type: 'coworker.migration.request', data: { coworkerId, request } })
  }

  /** Stream one batch-migration progress frame to the Client. */
  emitMigrationProgress(data: Record<string, unknown>): void {
    this.emit({ type: 'coworker.migration.progress', data })
  }

  /** Broadcast one migrated room and its tombstone. */
  emitRoomMigrated(
    coworkerId: string,
    room: ProactiveRoom,
    tombstone: Record<string, unknown>,
  ): void {
    this.emit({
      type: 'coworker.room.migrated',
      data: { coworkerId, roomId: room.id, room, tombstone },
    })
  }

  /**
   * Install a migration tombstone on one cached room and broadcast it.
   *
   * The tombstone event from the teammate may omit unrelated room fields, so
   * missing values are merged from the cached copy before it is persisted.
   */
  applyRoomMigrated(
    coworkerId: string,
    rawRoom: unknown,
    tombstoneValue: unknown,
  ): ProactiveRoom | null {
    const raw = record(rawRoom)
    const room = normalizeRoom(rawRoom)
    if (!room) return null
    const tombstone = record(tombstoneValue)
    const state = this.state(coworkerId)
    const cached = state.rooms.get(room.id)
    const migrated: ProactiveRoom = {
      ...(cached ?? {}),
      ...room,
      id: room.id,
      name: 'name' in raw ? room.name : (cached?.name ?? room.name),
      description: 'description' in raw ? room.description : (cached?.description ?? ''),
      members: 'members' in raw ? room.members : (cached?.members ?? []),
      migratedTo: Object.keys(tombstone).length > 0 ? tombstone : (cached?.migratedTo ?? null),
    }
    state.rooms.set(migrated.id, migrated)
    this.persistRoom(coworkerId, migrated)
    this.emitRoomMigrated(coworkerId, migrated, tombstone)
    return migrated
  }

  /** Announce a peer roster change so the Client can refresh its overview. */
  emitPeersUpdated(reason: string, coworkerIds?: readonly string[]): void {
    this.emit({
      type: 'coworker.peers.updated',
      data: {
        reason,
        ...(coworkerIds && coworkerIds.length > 0 ? { coworkerIds: [...coworkerIds] } : {}),
      },
    })
  }

  setDisplayName(coworkerId: string, displayName: string): void {
    this.state(coworkerId).detail = displayName
  }

  setStatus(coworkerId: string, status: HubStatus, detail?: string, participantId?: string): void {
    const state = this.state(coworkerId)
    state.status = status
    if (detail !== undefined) state.detail = detail
    if (participantId !== undefined) state.participantId = participantId
    this.emit({
      type: 'coworker.status',
      data: {
        coworkerId,
        status,
        ...(detail !== undefined ? { detail } : {}),
        ...(participantId !== undefined ? { participantId } : {}),
      },
    })
  }

  statusOf(coworkerId: string): HubStatus {
    return this.state(coworkerId).status
  }

  participantOf(coworkerId: string): string | undefined {
    return this.state(coworkerId).participantId
  }

  private addUnread(state: CoworkerState, channelId: string): number {
    const next = (state.unread.get(channelId) ?? 0) + 1
    state.unread.set(channelId, next)
    const total = this.unreadFor(state.coworkerId)
    this.emit({
      type: 'coworker.unread',
      data: { coworkerId: state.coworkerId, channelId, unread: next, total },
    })
    return next
  }

  unreadFor(coworkerId: string): number {
    const state = this.states.get(coworkerId)
    if (!state) return 0
    let total = 0
    for (const count of state.unread.values()) total += count
    return total
  }

  totalUnread(): number {
    let total = 0
    for (const coworkerId of this.states.keys()) total += this.unreadFor(coworkerId)
    return total
  }

  unreadByChannel(coworkerId: string): Record<string, number> {
    const state = this.states.get(coworkerId)
    return state ? Object.fromEntries(state.unread) : {}
  }

  markRead(coworkerId: string, channelId: string): void {
    const state = this.states.get(coworkerId)
    if (!state) return
    state.unread.delete(channelId)
    this.emit({
      type: 'coworker.unread',
      data: {
        coworkerId,
        channelId,
        unread: 0,
        total: this.unreadFor(coworkerId),
      },
    })
  }

  markAllRead(coworkerId: string): void {
    const state = this.states.get(coworkerId)
    if (!state) return
    const channels = [...state.unread.keys()]
    state.unread.clear()
    for (const channelId of channels) {
      this.emit({
        type: 'coworker.unread',
        data: { coworkerId, channelId, unread: 0, total: 0 },
      })
    }
  }

  messages(coworkerId: string, channelId: string, limit = 100): readonly ProactiveMessage[] {
    const state = this.state(coworkerId)
    let list = state.channels.get(channelId) ?? []
    if (list.length === 0) {
      const hydrated = this.hydrateChannelMessages(coworkerId, channelId, Math.max(limit, 1))
      if (hydrated.length > 0) {
        list = hydrated
        state.channels.set(channelId, list)
      }
    }
    return list.slice(Math.max(0, list.length - limit))
  }

  roomMessages(coworkerId: string, roomId: string, limit = 100): readonly ProactiveMessage[] {
    const state = this.state(coworkerId)
    let list = state.roomMessages.get(roomId) ?? []
    if (list.length === 0) {
      const hydrated = this.hydrateRoomMessages(coworkerId, roomId, Math.max(limit, 1))
      if (hydrated.length > 0) {
        list = hydrated
        state.roomMessages.set(roomId, list)
      }
    }
    return list.slice(Math.max(0, list.length - limit))
  }

  /**
   * Every retained message of one direct channel, oldest first.
   *
   * `messages()` answers with the newest page for the live UI; opening a
   * direct chat asks for the whole local transcript instead so scrolling up
   * reaches the first line this installation still caches. A live (in-memory)
   * copy wins over its stored row because a recall is applied to both.
   */
  fullChannelMessages(coworkerId: string, channelId: string): readonly ProactiveMessage[] {
    const live = this.state(coworkerId).channels.get(channelId) ?? []
    if (!this.store || channelId.startsWith('room:')) return live
    let stored: ProactiveMessage[] = []
    try {
      stored = this.store
        .listAllMessages(coworkerId, channelId, { includeThreads: true })
        .map((message) => this.storedToMessage(message))
    } catch {
      // An unreadable cache simply leaves the live list in place.
    }
    if (stored.length === 0) return live
    const liveById = new Map(live.map((message) => [message.id, message]))
    const merged = stored.map((message) => liveById.get(message.id) ?? message)
    const storedIds = new Set(stored.map((message) => message.id))
    for (const message of live) {
      if (!storedIds.has(message.id)) merged.push(message)
    }
    return merged
  }

  /**
   * Apply a direct-chat recall to the live cache and tell every open tab.
   *
   * A direct chat has no server-side transcript, so the recall is a local
   * retraction: the cached row loses its body and the partner's own memory is
   * untouched.
   */
  applyLocalRecall(
    coworkerId: string,
    channelId: string,
    messageId: string,
    recalledAt: string,
    recalledBy: string,
  ): void {
    const state = this.states.get(coworkerId)
    const list = state?.channels.get(channelId)
    if (state && list) {
      const index = list.findIndex((message) => message.id === messageId)
      if (index >= 0) {
        const next = [...list]
        next[index] = {
          ...next[index]!,
          text: '',
          attachments: [],
          forwardedItems: [],
          recalledAt,
          recalledBy,
          editedAt: null,
        }
        state.channels.set(channelId, next)
      }
    }
    this.emit({
      type: 'coworker.message.recalled',
      data: { coworkerId, channelId, messageId, recalledAt, recalledBy },
    })
  }

  rooms(coworkerId: string): readonly ProactiveRoom[] {
    const state = this.state(coworkerId)
    if (this.store) {
      try {
        for (const channel of this.store.listChannels(coworkerId)) {
          if (!channel.channelId.startsWith('room:')) continue
          const roomId = channel.channelId.slice('room:'.length)
          const cached = state.rooms.get(roomId)
          const room = normalizeRoom({
            ...channel.room,
            id: roomId,
            name: text(channel.room['name']) || channel.label || roomId,
            kind: text(channel.room['kind']) || channel.kind,
            archived_reason: channel.archivedReason ?? null,
          })
          if (!room) continue
          if (!cached) {
            state.rooms.set(roomId, room)
          } else if (channel.archivedReason && !cached.archivedReason) {
            state.rooms.set(roomId, { ...cached, archivedReason: channel.archivedReason })
          }
        }
      } catch {
        // A missing cache row simply leaves the in-memory directory untouched.
      }
    }
    return [...state.rooms.values()]
  }

  /**
   * Drop a deleted room from every Host cache and tell all open tabs.
   * Unread counts and read cursors disappear with it, so no stale badge or
   * cursor can survive the server-side delete.
   */
  removeRoom(coworkerId: string, roomId: string): void {
    const state = this.states.get(coworkerId)
    const channelId = `room:${roomId}`
    if (state) {
      state.rooms.delete(roomId)
      state.roomMessages.delete(roomId)
      state.unread.delete(channelId)
      state.readCursors.delete(channelId)
      for (const [key, cursor] of [...state.readCursors]) {
        if (text(cursor['channel_key']) === channelId) state.readCursors.delete(key)
      }
    }
    try {
      this.store?.deleteChannel(coworkerId, channelId)
    } catch {
      // The in-memory removal already happened; a stuck cache row is repaired
      // by the next successful delete.
    }
    this.emit({
      type: 'coworker.unread',
      data: {
        coworkerId,
        channelId,
        unread: 0,
        total: this.unreadFor(coworkerId),
      },
    })
    this.emit({ type: 'coworker.room.deleted', data: { coworkerId, roomId } })
  }

  /**
   * Keep a left/kicked room's transcript readable while marking the room
   * archived. The remote server is gone from this seat's perspective, but all
   * locally downloaded history and media remain available.
   */
  archiveRoom(
    coworkerId: string,
    roomId: string,
    reason: RoomArchivedReason,
  ): ProactiveRoom | null {
    const state = this.state(coworkerId)
    const cached = state.rooms.get(roomId) ?? null
    if (cached) {
      const archived: ProactiveRoom = { ...cached, archivedReason: reason }
      state.rooms.set(roomId, archived)
      try {
        this.store?.upsertChannel(coworkerId, `room:${roomId}`, {
          kind: archived.kind ?? 'group',
          label: archived.name,
          room: this.roomJson(archived),
          latestSeq: this.store.latestSeq(coworkerId, `room:${roomId}`),
          archivedReason: reason,
        })
      } catch {
        // Keep the archive event flowing even when the local disk is read-only.
      }
      this.emit({
        type: 'coworker.room.archived',
        data: { coworkerId, roomId, reason, room: archived },
      })
      return archived
    }
    try {
      this.store?.archiveChannel(coworkerId, `room:${roomId}`, reason)
    } catch {
      // No cached room and no writable store: nothing else to archive.
    }
    const fallback: ProactiveRoom = {
      id: roomId,
      name: roomId,
      description: '',
      members: [],
      defaultUnmentionedPolicy: 'main_only',
      maxAutoHops: 0,
      updatedAt: '',
      kind: 'group',
      archivedReason: reason,
    }
    state.rooms.set(roomId, fallback)
    this.emit({
      type: 'coworker.room.archived',
      data: { coworkerId, roomId, reason, room: fallback },
    })
    return fallback
  }

  attention(coworkerId: string): Record<string, unknown> | undefined {
    return this.states.get(coworkerId)?.attention
  }

  private appendChannel(state: CoworkerState, channelId: string, message: ProactiveMessage): void {
    const list = state.channels.get(channelId) ?? []
    list.push(message)
    if (list.length > CHANNEL_LIMIT) list.splice(0, list.length - CHANNEL_LIMIT)
    state.channels.set(channelId, list)
  }

  private appendRoom(state: CoworkerState, roomId: string, message: ProactiveMessage): void {
    const list = state.roomMessages.get(roomId) ?? []
    list.push(message)
    if (list.length > ROOM_LIMIT) list.splice(0, list.length - ROOM_LIMIT)
    state.roomMessages.set(roomId, list)
  }

  /** Record a local user message before/after it is accepted by the teammate. */
  recordOutgoing(
    coworkerId: string,
    channelId: string,
    input: {
      text: string
      attachments?: readonly unknown[]
      actor?: string
      roomId?: string
      mentions?: readonly string[]
      pending?: boolean
    },
  ): ProactiveMessage {
    const state = this.state(coworkerId)
    const message: ProactiveMessage = {
      id: newId(),
      coworkerId,
      channelId,
      actor: input.actor ?? 'user',
      text: input.text,
      attachments: input.attachments ?? [],
      extra: {},
      timestamp: this.now().toISOString(),
      fromUser: true,
      ...(input.roomId ? { roomId: input.roomId } : {}),
      ...(input.mentions ? { mentions: input.mentions } : {}),
      ...(input.pending ? { pending: true } : {}),
    }
    if (input.roomId) {
      this.appendRoom(state, input.roomId, message)
      this.persistMessage(message)
      this.emit({
        type: 'coworker.room.message',
        data: {
          coworkerId,
          room: state.rooms.get(input.roomId) ?? {
            id: input.roomId,
            name: input.roomId,
            description: '',
            members: [],
            defaultUnmentionedPolicy: 'main_only',
            maxAutoHops: 0,
            updatedAt: '',
          },
          message,
          mentions: input.mentions ?? [],
        },
      })
    } else {
      this.appendChannel(state, channelId, message)
      this.persistMessage(message)
      this.emit({ type: 'coworker.message', data: message })
    }
    return message
  }

  /** Convert one raw `MailboxMessage` into the Client-facing message shape. */
  private messageFromRaw(
    coworkerId: string,
    room: ProactiveRoom,
    rawMessage: Record<string, unknown>,
    mentions: readonly string[] = [],
  ): ProactiveMessage {
    const speakerKind = text(rawMessage['speaker_kind'])
    const speakerId = text(rawMessage['speaker_id'])
    const editHistory: ClientEditRecord[] = Array.isArray(rawMessage['edit_history'])
      ? rawMessage['edit_history'].map((item) => {
          const entry = record(item)
          return {
            version: numberValue(entry['version']),
            content: text(entry['content']),
            edited_at: text(entry['edited_at']),
            edited_by: text(entry['edited_by']),
          }
        })
      : []
    const forwardedItems: ClientForwardedItem[] = Array.isArray(rawMessage['forwarded_items'])
      ? rawMessage['forwarded_items'].map((item) => {
          const entry = record(item)
          return {
            speaker_name: text(entry['speaker_name']),
            content: text(entry['content']),
            timestamp: text(entry['timestamp']),
            ...(text(entry['source_channel'])
              ? { source_channel: text(entry['source_channel']) }
              : {}),
            ...(text(entry['source_message_id'])
              ? { source_message_id: text(entry['source_message_id']) }
              : {}),
          }
        })
      : []
    const reactions = record(rawMessage['reactions'])
    return {
      id: text(rawMessage['message_id']) || newId(),
      coworkerId,
      channelId: `room:${room.id}`,
      actor: speakerKind === 'sprite' ? speakerId : speakerKind || 'main',
      actorName: text(rawMessage['speaker_name']) || speakerId || speakerKind || 'member',
      text: text(rawMessage['content']),
      attachments: Array.isArray(rawMessage['attachments']) ? rawMessage['attachments'] : [],
      extra: record(rawMessage['extra']),
      timestamp: text(rawMessage['created_at']) || this.now().toISOString(),
      fromUser: speakerKind === 'user',
      roomId: room.id,
      mentions,
      seq: numberValue(rawMessage['seq']),
      ...(text(rawMessage['event_id']) ? { eventId: text(rawMessage['event_id']) } : {}),
      replyToId: typeof rawMessage['reply_to_id'] === 'string' ? rawMessage['reply_to_id'] : null,
      threadRootId:
        typeof rawMessage['thread_root_id'] === 'string' ? rawMessage['thread_root_id'] : null,
      editedAt: typeof rawMessage['edited_at'] === 'string' ? rawMessage['edited_at'] : null,
      editVersion: numberValue(rawMessage['edit_version']),
      ...(editHistory.length > 0 ? { editHistory } : {}),
      recalledAt: typeof rawMessage['recalled_at'] === 'string' ? rawMessage['recalled_at'] : null,
      recalledBy: typeof rawMessage['recalled_by'] === 'string' ? rawMessage['recalled_by'] : null,
      ...(forwardedItems.length > 0 ? { forwardedItems } : {}),
      ...(Object.keys(reactions).length > 0
        ? { reactions: reactions as Record<string, string[]> }
        : {}),
      ...(numberValue(rawMessage['thread_reply_count']) > 0
        ? { threadReplyCount: numberValue(rawMessage['thread_reply_count']) }
        : {}),
      threadLatestAt:
        typeof rawMessage['thread_latest_at'] === 'string' ? rawMessage['thread_latest_at'] : null,
      threadLatestSpeaker:
        typeof rawMessage['thread_latest_speaker'] === 'string'
          ? rawMessage['thread_latest_speaker']
          : null,
    }
  }

  /** Apply a room-wide broadcast (`room.updated`, announcement, board, member). */
  private ingestRoomControl(
    state: CoworkerState,
    payload: Record<string, unknown>,
    kind: 'updated' | 'announcement' | 'board' | 'member' | 'edited' | 'recalled' | 'reaction',
  ): ProactiveMessage | null {
    const data = record(payload['data'])
    const room = this.applyRoomSnapshot(state.coworkerId, data['room'])
    if (!room) return null
    if (kind === 'updated') {
      this.emit({
        type: 'coworker.room.updated',
        data: { coworkerId: state.coworkerId, room },
      })
      return null
    }
    if (kind === 'announcement') {
      const announcement = record(data['announcement'])
      const next = {
        ...room,
        announcement: Object.keys(announcement).length > 0 ? announcement : null,
      }
      state.rooms.set(room.id, next)
      this.persistRoom(state.coworkerId, next)
      this.emit({
        type: 'coworker.room.announcement.updated',
        data: {
          coworkerId: state.coworkerId,
          room: next,
          announcement: next.announcement ?? null,
        },
      })
      return null
    }
    if (kind === 'board') {
      const board = Array.isArray(data['board'])
        ? data['board'].filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object' && !Array.isArray(item),
          )
        : []
      const next = { ...room, board }
      state.rooms.set(room.id, next)
      this.persistRoom(state.coworkerId, next)
      this.emit({
        type: 'coworker.room.board.updated',
        data: { coworkerId: state.coworkerId, room: next, board },
      })
      return null
    }
    if (kind === 'member') {
      this.emit({
        type: 'coworker.room.member.changed',
        data: {
          coworkerId: state.coworkerId,
          room,
          action: text(data['action']),
          memberId: text(data['member_id']),
        },
      })
      return null
    }
    const mentions = Array.isArray(data['mentions']) ? data['mentions'].map(String) : []
    const message = this.messageFromRaw(state.coworkerId, room, record(data['message']), mentions)
    if (kind === 'edited') {
      try {
        this.store?.applyEdit(state.coworkerId, `room:${room.id}`, message.id, {
          text: message.text,
          editedAt: message.editedAt ?? this.now().toISOString(),
          editVersion: message.editVersion ?? 0,
          ...(message.editHistory ? { editHistory: message.editHistory } : {}),
        })
      } catch {
        // Keep the live cache correct even when the local write failed.
      }
    } else if (kind === 'recalled') {
      try {
        this.store?.applyRecall(state.coworkerId, `room:${room.id}`, message.id, {
          recalledAt: message.recalledAt ?? this.now().toISOString(),
          recalledBy: message.recalledBy ?? message.actor,
        })
      } catch {
        // Same as above: persistence is best-effort.
      }
    } else {
      try {
        this.store?.applyReactions(
          state.coworkerId,
          `room:${room.id}`,
          message.id,
          (message.reactions ?? {}) as Record<string, string[]>,
        )
      } catch {
        // Same as above: persistence is best-effort.
      }
    }
    this.replaceRoomMessage(state, room.id, message)
    if (kind === 'edited') {
      this.emit({
        type: 'coworker.room.message.edited',
        data: { coworkerId: state.coworkerId, room, message },
      })
    } else if (kind === 'recalled') {
      this.emit({
        type: 'coworker.room.message.recalled',
        data: { coworkerId: state.coworkerId, room, message },
      })
    } else {
      this.emit({
        type: 'coworker.room.message.reaction',
        data: {
          coworkerId: state.coworkerId,
          room,
          message,
          emoji: text(data['emoji']),
          actorId: text(data['actor_id']),
          added: data['added'] === true,
        },
      })
    }
    return message
  }

  /**
   * Apply the result of a Host-issued room action without waiting for the SSE
   * echo. This keeps the UI correct against servers whose broadcast may be
   * delayed, and keeps offline tests deterministic.
   */
  applyRoomUpdate(coworkerId: string, roomValue: unknown): ProactiveRoom | null {
    const room = this.applyRoomSnapshot(coworkerId, roomValue)
    if (room) {
      this.emit({
        type: 'coworker.room.updated',
        data: { coworkerId, room },
      })
    }
    return room
  }

  applyRoomMessageAction(
    coworkerId: string,
    kind: 'edited' | 'recalled' | 'reaction',
    data: Record<string, unknown>,
  ): ProactiveMessage | null {
    return this.ingestRoomControl(this.state(coworkerId), { data }, kind)
  }

  /**
   * Merge a server-echoed new message without treating it as an edit, so the
   * transcript is current even when the SSE echo is delayed or unavailable.
   */
  applyRoomMessage(
    coworkerId: string,
    roomValue: unknown,
    messageValue: unknown,
    mentions: readonly string[] = [],
  ): ProactiveMessage | null {
    const state = this.state(coworkerId)
    const room = this.applyRoomSnapshot(coworkerId, roomValue)
    if (!room) return null
    const message = this.messageFromRaw(coworkerId, room, record(messageValue), mentions)
    this.replaceRoomMessage(state, room.id, message)
    this.persistMessage(message)
    this.persistRoom(coworkerId, room, message.seq)
    this.emit({
      type: 'coworker.room.message',
      data: { coworkerId, room, message, mentions },
    })
    return message
  }

  /** Feed one raw outbound frame from a teammate's SSE stream. */
  async ingest(coworkerId: string, payloadValue: unknown): Promise<void> {
    const payload = record(payloadValue)
    const type = text(payload['type'])
    const state = this.state(coworkerId)
    if (type === 'chat.reply') {
      await this.ingestChat(state, payload)
      return
    }
    if (type === 'room.message') {
      this.ingestRoom(state, payload)
      return
    }
    if (type === 'room.updated') {
      this.ingestRoomControl(state, payload, 'updated')
      return
    }
    if (type === 'room.deleted') {
      const data = record(payload['data'])
      const roomId = text(data['room_id'] ?? data['roomId'])
      if (roomId) this.removeRoom(coworkerId, roomId)
      return
    }
    if (type === 'room.message.edited') {
      this.ingestRoomControl(state, payload, 'edited')
      return
    }
    if (type === 'room.message.recalled') {
      this.ingestRoomControl(state, payload, 'recalled')
      return
    }
    if (type === 'room.message.reaction') {
      this.ingestRoomControl(state, payload, 'reaction')
      return
    }
    if (type === 'room.announcement.updated') {
      this.ingestRoomControl(state, payload, 'announcement')
      return
    }
    if (type === 'room.board.updated') {
      this.ingestRoomControl(state, payload, 'board')
      return
    }
    if (type === 'room.member.changed') {
      this.ingestRoomControl(state, payload, 'member')
      return
    }
    if (type === 'room.read_receipts') {
      const data = record(payload['data'])
      const roomId = text(data['room_id'] ?? data['roomId'])
      const cursors = Array.isArray(data['cursors'])
        ? data['cursors'].filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === 'object' && !Array.isArray(item),
          )
        : []
      this.emit({
        type: 'coworker.room.read_receipts',
        data: { coworkerId, roomId, cursors },
      })
      return
    }
    if (type === 'room.typing') {
      const data = record(payload['data'])
      this.emit({
        type: 'coworker.room.typing',
        data: {
          coworkerId,
          roomId: text(data['room_id'] ?? data['roomId']),
          actorId: text(data['actor_id']),
          actorName: text(data['actor_name']),
          active: data['active'] !== false,
          timestamp: text(data['timestamp']) || this.now().toISOString(),
        },
      })
      return
    }
    if (type === 'room.read_cursor') {
      const cursor = record(record(payload['data'])['cursor'])
      const channelKey = text(cursor['channel_key'])
      if (channelKey) state.readCursors.set(channelKey, cursor)
      this.emit({
        type: 'coworker.room.read_cursor',
        data: { coworkerId, ...record(payload['data']) },
      })
      return
    }
    if (type === 'attention.updated') {
      const data = record(payload['data'])
      const policy = record(data['policy'])
      state.attention = { ...policy, ...data }
      this.emit({ type: 'coworker.attention.updated', data: { coworkerId, ...data } })
      return
    }
    if (type === 'desktop_update_check_requested') {
      return
    }
    // Unknown control frames are still forwarded so the UI can diagnose them.
    this.emit({ type: 'coworker.status', data: { coworkerId, status: state.status } })
  }

  private async ingestChat(state: CoworkerState, payload: Record<string, unknown>): Promise<void> {
    const extra = record(payload['extra'])
    if (text(extra['operation'])) {
      // A command may carry `message` as its prompt; returning unconditionally
      // keeps it out of human chat tabs, unread counts, and toasts.
      await this.options.onCommand?.(state.coworkerId, payload)
      return
    }
    const actor = text(payload['actor']) || 'main'
    const conversationId = text(payload['conversation_id'])
    if (conversationId.startsWith('dsh-bridge:')) {
      // Bridged cross-node room replies belong to the originating group room,
      // never to this teammate's private DM or sprite channel.
      await this.bridgedMessageHandler?.(state.coworkerId, conversationId, payload)
      return
    }
    if (
      conversationId &&
      conversationId !== 'main' &&
      !conversationId.startsWith('sprite:') &&
      !conversationId.startsWith('bubble:') &&
      !conversationId.startsWith('room:')
    ) {
      const handled = await this.options.onSessionMessage?.(state.coworkerId, payload)
      if (handled) return
    }
    const spriteId = text(record(extra['sprite'])['id'])
    const bubbleId = text(record(extra['bubble'])['id'])
    let channelId = conversationId || actor
    if (spriteId) channelId = channelId.startsWith('sprite:') ? channelId : `sprite:${spriteId}`
    else if (actor.startsWith('sprite:')) channelId = actor
    else if (!conversationId && bubbleId) channelId = `bubble:${bubbleId}`
    else if (!conversationId && actor.startsWith('bubble:')) channelId = actor
    else if (!conversationId && (!actor || actor === 'main')) channelId = 'main'
    const textValue = text(payload['content'] ?? payload['message'])
    if (!textValue && !Array.isArray(payload['attachments'])) return
    const actorName = text(payload['actor_name']) || actorLabel(actor)
    const message: ProactiveMessage = {
      id: text(payload['id']) || newId(),
      coworkerId: state.coworkerId,
      channelId,
      actor,
      actorName,
      text: textValue,
      attachments: Array.isArray(payload['attachments']) ? payload['attachments'] : [],
      extra,
      timestamp: text(payload['timestamp']) || this.now().toISOString(),
      fromUser: false,
    }
    this.appendChannel(state, channelId, message)
    this.persistMessage(message)
    this.addUnread(state, channelId)
    this.emit({ type: 'coworker.message', data: message })
    if (
      this.toastsEnabled &&
      textValue &&
      this.notificationLevelOf(state.coworkerId, channelId) === 'all'
    ) {
      this.emit({
        type: 'coworker.notify',
        data: {
          id: message.id,
          coworkerId: state.coworkerId,
          coworkerName: this.displayNameOf?.(state.coworkerId) ?? state.detail ?? state.coworkerId,
          channelId,
          actor,
          actorName,
          text: textValue.slice(0, 280),
          timestamp: message.timestamp,
        },
      })
    }
    await this.options.onMessage?.(message)
  }

  private ingestRoom(state: CoworkerState, payload: Record<string, unknown>): void {
    const data = record(payload['data'])
    const room = normalizeRoom(data['room'])
    const rawMessage = record(data['message'])
    if (!room) return
    state.rooms.set(room.id, room)
    this.persistRoom(state.coworkerId, room, numberValue(rawMessage['seq']))
    const mentions = Array.isArray(data['mentions'])
      ? data['mentions'].map((item) => String(item))
      : []
    const message = this.messageFromRaw(state.coworkerId, room, rawMessage, mentions)
    this.appendRoom(state, room.id, message)
    this.persistMessage(message)
    if (!message.fromUser) this.addUnread(state, `room:${room.id}`)
    this.emit({
      type: 'coworker.room.message',
      data: { coworkerId: state.coworkerId, room, message, mentions },
    })
    const level = this.notificationLevelOf(state.coworkerId, `room:${room.id}`)
    const kind = mentionKindOf(
      room,
      mentions,
      message.text,
      state.participantId,
      message.extra,
      this.userName,
    )
    // `@所有人` can be downgraded to an ordinary message per room; a direct
    // mention always addresses the human.
    const announced =
      !message.fromUser &&
      (kind.direct || (kind.all && !this.silencesMentionAll(state.coworkerId, `room:${room.id}`)))
    const shouldNotify = level === 'all' ? true : level === 'mentions' ? announced : false
    if (!message.fromUser && this.toastsEnabled && message.text && shouldNotify) {
      this.emit({
        type: 'coworker.notify',
        data: {
          id: message.id,
          coworkerId: state.coworkerId,
          coworkerName: this.displayNameOf?.(state.coworkerId) ?? state.detail ?? state.coworkerId,
          channelId: `room:${room.id}`,
          actor: message.actor,
          actorName: message.actorName,
          text: `${room.name}: ${message.text}`.slice(0, 280),
          timestamp: message.timestamp,
          ...(announced ? { mentioned: true } : {}),
        },
      })
    }
  }

  /** Merge server-provided room directories into the cache. */
  ingestRooms(coworkerId: string, rooms: unknown): void {
    if (!Array.isArray(rooms)) return
    const state = this.state(coworkerId)
    for (const raw of rooms) {
      const room = normalizeRoom(raw)
      if (!room) continue
      state.rooms.set(room.id, room)
      this.persistRoom(coworkerId, room)
    }
  }

  setAttention(coworkerId: string, snapshot: unknown): void {
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
      this.state(coworkerId).attention = snapshot as Record<string, unknown>
    }
  }

  snapshot(coworkerId: string): Record<string, unknown> {
    const state = this.state(coworkerId)
    return {
      coworkerId,
      status: state.status,
      detail: state.detail ?? null,
      participantId: state.participantId ?? null,
      unread: Object.fromEntries(state.unread),
      totalUnread: this.unreadFor(coworkerId),
      rooms: this.rooms(coworkerId),
      attention: state.attention ?? null,
    }
  }

  private get statesSnapshot(): CoworkerState[] {
    return [...this.states.values()]
  }

  baseline(): Record<string, unknown> {
    return {
      unread: Object.fromEntries(
        this.statesSnapshot.map((state) => [state.coworkerId, this.unreadFor(state.coworkerId)]),
      ),
      totalUnread: this.totalUnread(),
      coworkers: this.statesSnapshot.map((state) => this.snapshot(state.coworkerId)),
    }
  }
}
