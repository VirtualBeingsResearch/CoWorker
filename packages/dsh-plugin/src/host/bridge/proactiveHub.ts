import { randomBytes } from 'node:crypto'
import type { ChannelNotificationLevel } from '../config.js'

export type HubStatus = 'online' | 'offline' | 'connecting' | 'error'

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
}

export interface ProactiveRoom {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly members: readonly Record<string, unknown>[]
  readonly defaultUnmentionedPolicy: string
  readonly maxAutoHops: number
  readonly updatedAt: string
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

function newId(): string {
  return randomBytes(9).toString('base64url')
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
  return {
    id,
    name: text(room['name']) || id,
    description: text(room['description']),
    members,
    defaultUnmentionedPolicy:
      text(room['default_unmentioned_policy'] ?? room['defaultUnmentionedPolicy']) || 'main_only',
    maxAutoHops: Number(room['max_auto_hops'] ?? room['maxAutoHops'] ?? 0) || 0,
    updatedAt: text(room['updated_at'] ?? room['updatedAt']),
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
    const state = this.states.get(coworkerId)
    const list = state?.channels.get(channelId) ?? []
    return list.slice(Math.max(0, list.length - limit))
  }

  roomMessages(coworkerId: string, roomId: string, limit = 100): readonly ProactiveMessage[] {
    const state = this.states.get(coworkerId)
    const list = state?.roomMessages.get(roomId) ?? []
    return list.slice(Math.max(0, list.length - limit))
  }

  rooms(coworkerId: string): readonly ProactiveRoom[] {
    const state = this.states.get(coworkerId)
    return state ? [...state.rooms.values()] : []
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
      this.emit({ type: 'coworker.message', data: message })
    }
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
    const mentions = Array.isArray(data['mentions'])
      ? data['mentions'].map((item) => String(item))
      : []
    const speakerKind = text(rawMessage['speaker_kind'])
    const speakerId = text(rawMessage['speaker_id'])
    const message: ProactiveMessage = {
      id: text(rawMessage['message_id']) || newId(),
      coworkerId: state.coworkerId,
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
    }
    this.appendRoom(state, room.id, message)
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
      if (room) state.rooms.set(room.id, room)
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
      rooms: [...state.rooms.values()],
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
