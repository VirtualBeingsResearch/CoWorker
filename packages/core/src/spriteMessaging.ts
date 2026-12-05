import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { AgentRuntime } from './agent.js'
import type { AttentionControl } from './attention/control.js'
import type { Bubble, BubbleStore } from './bubble.js'
import type { IncomingEvent } from './incomingContent.js'
import type { InboundInterceptor, InboxWatcher } from './inboxWatcher.js'
import type { PeerManager } from './peers/peerManager.js'
import type { RoomManager } from './rooms/roomManager.js'
import { findSpriteBinding, isValidSpriteId, type SpriteManifest } from './sprite.js'
import type {
  CommunicateDispatcher,
  CommunicateDispatchRequest,
  ConnectionSummary,
} from './tools/communicateTools.js'

/** Canonical participant id of the main line inside internal messaging. */
export const MAIN_PARTICIPANT_ID = 'main'
export const SPRITE_PARTICIPANT_PREFIX = 'sprite:'
/** Each life's own attention controller; it never reaches an external channel. */
export const ATTENTION_CONTROL_PARTICIPANT_ID = 'attention:control'
/** A server-native room address: `room:<room_id>`. */
export const ROOM_PARTICIPANT_PREFIX = 'room:'
const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/
/**
 * Canonical internal address of one bubble inside the runtime that owns it:
 * `bubble:<id>`. A bare bubble id (`bbl_...`) is accepted as the same address.
 */
export const BUBBLE_PARTICIPANT_PREFIX = 'bubble:'
const BARE_BUBBLE_ID_PATTERN = /^bbl_[A-Za-z0-9_]+$/

/** Canonical internal address of one sprite: `sprite:<id>`. */
export function spriteParticipantId(spriteId: string): string {
  return `${SPRITE_PARTICIPANT_PREFIX}${spriteId.trim()}`
}

/** Returns the sprite id encoded in `sprite:<id>`, or `null` for another address. */
export function parseSpriteParticipantId(raw: string): string | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text.startsWith(SPRITE_PARTICIPANT_PREFIX)) return null
  const id = text.slice(SPRITE_PARTICIPANT_PREFIX.length)
  return isValidSpriteId(id) ? id : null
}

/** Canonical internal address of one bubble: `bubble:<id>`. */
export function bubbleParticipantId(bubbleId: string): string {
  return `${BUBBLE_PARTICIPANT_PREFIX}${bubbleId.trim()}`
}

/** Canonical room address: `room:<id>`. */
export function roomParticipantId(roomId: string): string {
  return `${ROOM_PARTICIPANT_PREFIX}${roomId.trim()}`
}

/** Returns the room id encoded in `room:<id>`, or `null` for another address. */
export function parseRoomParticipantId(raw: string): string | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text.startsWith(ROOM_PARTICIPANT_PREFIX)) return null
  const id = text.slice(ROOM_PARTICIPANT_PREFIX.length)
  return ROOM_ID_PATTERN.test(id) ? id : null
}

export interface RemoteRoomAddress {
  roomId: string
  hostNodeId: string
}

const HOST_NODE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const PEER_PARTICIPANT_PATTERN =
  /^peer:([A-Za-z0-9._-]{1,64})(?::(main|user|sprite:[A-Za-z0-9_-]{1,64}))?$/

/** Canonical address of a room hosted on another node: `room:<id>@<node>`. */
export function remoteRoomParticipantId(roomId: string, hostNodeId: string): string {
  return `${ROOM_PARTICIPANT_PREFIX}${roomId.trim()}@${hostNodeId.trim()}`
}

/** Parse `room:<room_id>@<host_node_id>`, or `null` for a local/other address. */
export function parseRemoteRoomParticipantId(raw: string): RemoteRoomAddress | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text.startsWith(ROOM_PARTICIPANT_PREFIX)) return null
  const rest = text.slice(ROOM_PARTICIPANT_PREFIX.length)
  const at = rest.indexOf('@')
  if (at <= 0 || at === rest.length - 1) return null
  const roomId = rest.slice(0, at)
  const hostNodeId = rest.slice(at + 1)
  if (!ROOM_ID_PATTERN.test(roomId) || !HOST_NODE_ID_PATTERN.test(hostNodeId)) return null
  return { roomId, hostNodeId }
}

export interface PeerParticipantAddress {
  nodeId: string
  actor: string
}

/** Canonical F2F direct address: `peer:<node_id>:<actor>` (default `main`). */
export function peerParticipantId(nodeId: string, actor = 'main'): string {
  return `peer:${nodeId.trim()}:${actor.trim() || 'main'}`
}

/** Parse `peer:<node_id>` / `peer:<node_id>:<main|sprite:<id>>`. */
export function parsePeerParticipantId(raw: string): PeerParticipantAddress | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const match = PEER_PARTICIPANT_PATTERN.exec(text)
  if (!match) return null
  return { nodeId: match[1]!, actor: match[2] || 'main' }
}

/**
 * Returns the bubble id encoded in `bubble:<id>`, or in a bare `bbl_...` id,
 * or `null` for another address.
 */
export function parseBubbleParticipantId(raw: string): string | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.startsWith(BUBBLE_PARTICIPANT_PREFIX)) {
    return text.slice(BUBBLE_PARTICIPANT_PREFIX.length) || null
  }
  return BARE_BUBBLE_ID_PATTERN.test(text) ? text : null
}

/** An address that stays inside this process and never reaches a channel. */
export type InternalAddress =
  | { kind: 'main' }
  | { kind: 'sprite'; id: string }
  | { kind: 'bubble'; id: string }
  | { kind: 'room'; id: string }
  | { kind: 'remote_room'; id: string; hostNodeId: string }
  | { kind: 'peer'; nodeId: string; actor: string }
  | { kind: 'attention_control' }

/** Parses `main`, `sprite:<id>`, `bubble:<id>`, `room:<id>[@host]`, `peer:<node>[:actor]`, or `attention:control`. */
export function parseInternalAddress(raw: string): InternalAddress | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === MAIN_PARTICIPANT_ID) return { kind: 'main' }
  if (text === ATTENTION_CONTROL_PARTICIPANT_ID) return { kind: 'attention_control' }
  const spriteId = parseSpriteParticipantId(text)
  if (spriteId) return { kind: 'sprite', id: spriteId }
  const bubbleId = parseBubbleParticipantId(text)
  if (bubbleId) return { kind: 'bubble', id: bubbleId }
  const roomId = parseRoomParticipantId(text)
  if (roomId) return { kind: 'room', id: roomId }
  const remoteRoom = parseRemoteRoomParticipantId(text)
  if (remoteRoom) {
    return { kind: 'remote_room', id: remoteRoom.roomId, hostNodeId: remoteRoom.hostNodeId }
  }
  const peer = parsePeerParticipantId(text)
  if (peer) return { kind: 'peer', nodeId: peer.nodeId, actor: peer.actor }
  return null
}

/** Whether `raw` is one of the internal addresses, which no channel can deliver to. */
export function isInternalAddress(raw: string): boolean {
  return parseInternalAddress(raw) !== null
}

/** Any host control address (`openai:control`, `weixin:control`, ...). */
export function isHostControlParticipant(participantId: string): boolean {
  return participantId.trim().toLowerCase().endsWith(':control')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Exact participant match or an allow-list pattern with `*` wildcards, e.g.
 * `wecom:group:proj1` or `wecom:group:*`.
 */
export function participantMatchesPattern(pattern: string, participantId: string): boolean {
  const rule = pattern.trim()
  const target = participantId.trim()
  if (!rule || !target) return false
  if (!rule.includes('*')) return rule === target
  if (rule === '*') return true
  const expression = rule.split('*').map(escapeRegExp).join('.*')
  return new RegExp(`^${expression}$`).test(target)
}

export function isParticipantAuthorized(
  authorizedParticipants: readonly string[],
  participantId: string,
): boolean {
  return authorizedParticipants.some((pattern) => participantMatchesPattern(pattern, participantId))
}

function incomingAttachments(
  attachments: Array<Record<string, unknown>> | undefined,
): IncomingEvent['attachments'] | undefined {
  if (!attachments || attachments.length === 0) return undefined
  const out: NonNullable<IncomingEvent['attachments']> = []
  for (const item of attachments) {
    const savedPath = String(item['saved_path'] ?? item['path'] ?? '').trim()
    const filename =
      String(item['filename'] ?? '').trim() || (savedPath ? path.basename(savedPath) : '')
    if (!savedPath && !filename) continue
    out.push({
      filename,
      media_type: String(item['media_type'] ?? '').trim() || 'application/octet-stream',
      saved_path: savedPath,
    })
  }
  return out.length > 0 ? out : undefined
}

/** The manifest/runtime view a messaging adapter needs from the sprite host. */
export interface SpriteMessagingRegistry {
  list(): SpriteManifest[]
  getManifest(spriteId: string): SpriteManifest | null
  getRuntime(spriteId: string): AgentRuntime | null
}

export interface SpriteExternalDispatcher {
  send(request: CommunicateDispatchRequest): Promise<string>
  supportsMessageExtra(participantId: string): boolean
  listConnections?(): ConnectionSummary[]
}

export interface SpriteTrafficRecord {
  direction: 'inbound' | 'outbound'
  channel: string
  participant_id: string
  status: 'received' | 'sent' | 'denied' | 'failed'
  source: string
  reason?: string
  actor?: string
  actor_name?: string
}

/** Host-side dependencies shared by the main-line and per-sprite adapters. */
export interface SpriteMessagingHost {
  /** The main line's inbox, which receives `source='sprite'` messages. */
  mainInbox: InboxWatcher
  /** The host channel bus used for an authorized external send. */
  external: SpriteExternalDispatcher
  /**
   * Rewords a live "thinking" placeholder of a participant without ending it
   * (`null` returns to the ordinary one); `true` when one was reworded. Used
   * when a conversation is handed to a sprite while the person is waiting.
   */
  setProgressHandler?(participantId: string, text: string | null): Promise<boolean>
  /** Optional metadata-only traffic recorder for in-process and direct-chat deliveries. */
  recordTraffic?(entry: SpriteTrafficRecord): void
}

/**
 * Where a handed-over conversation is delivered. The main line's inbox runs
 * this before its bubble router, so a sprite's conversation never falls
 * through to a bubble or to the main line.
 */
export interface SpriteInboundRouter {
  /** The sprite that owns the conversation of this message, or `null`. */
  routeInbound(event: {
    participant_id: string
    conversation_id?: string | null
  }): { runtime: AgentRuntime } | null
}

/** Sources that never carry an external participant's message. */
const SPRITE_ROUTER_SKIP_SOURCES = new Set([
  'alarm',
  'attention',
  'attention_digest',
  'attention_feedback',
  'bubble',
  'room',
  'sprite',
  'code_job',
  'compress_memory',
  'system',
  'task_reminder',
  'web_async',
  'web_chat',
  'channel_upload',
])

/**
 * Main-line inbox interceptor for conversations handed to sprites. The
 * message keeps its channel `source`, so the sprite reads the same
 * "[from WeCom][wecom:single:...] message:" header the main line would.
 */
export function createSpriteInboundRouter(
  getRouter: () => SpriteInboundRouter | null,
): InboundInterceptor {
  return (event: IncomingEvent): boolean => {
    if (SPRITE_ROUTER_SKIP_SOURCES.has(event.source) || !event.participant_id) return false
    const target = getRouter()?.routeInbound(event)
    if (!target) return false
    target.runtime.enqueue({
      sender_id: event.participant_id,
      content: event.content,
      conversation_id: event.conversation_id ?? null,
      source: event.source,
      attachments: event.attachments,
      raw: event.raw,
    })
    return true
  }
}

function getSpriteOrThrow(
  registry: SpriteMessagingRegistry,
  spriteId: string,
): { manifest: SpriteManifest; runtime: AgentRuntime } {
  const participant = spriteParticipantId(spriteId)
  const manifest = registry.getManifest(spriteId)
  if (!manifest) {
    throw new Error(tr('sprite.messaging.not_found', { sprite: participant }))
  }
  if (manifest.status === 'archived') {
    throw new Error(tr('sprite.messaging.archived', { sprite: participant }))
  }
  const runtime = registry.getRuntime(spriteId)
  if (!runtime) {
    throw new Error(tr('sprite.messaging.not_loaded', { sprite: participant }))
  }
  return { manifest, runtime }
}

/** Main line -> sprite: deliver in process, waking a sleeping sprite immediately. */
export function deliverMainToSprite(
  registry: SpriteMessagingRegistry,
  spriteId: string,
  request: CommunicateDispatchRequest,
): string {
  const { manifest, runtime } = getSpriteOrThrow(registry, spriteId)
  runtime.enqueue({
    sender_id: MAIN_PARTICIPANT_ID,
    content: request.message,
    conversation_id: request.conversation_id ?? null,
    // Sourced as the main line, so the sprite reads "from the main line"
    // rather than "from a sprite".
    source: 'main',
    attachments: incomingAttachments(request.attachments),
  })
  return tr('sprite.messaging.delivered_to_sprite', {
    name: manifest.name,
    sprite: spriteParticipantId(manifest.id),
  })
}

/**
 * Main line -> bubble: queue an instruction for the bubble's next cycle and
 * wake a `waiting` one. The message is an owner instruction, so the bubble
 * pins it against its own compressions.
 */
export function deliverMainToBubble(
  store: BubbleStore,
  bubbleId: string,
  request: CommunicateDispatchRequest,
): string {
  const target = bubbleParticipantId(bubbleId)
  const bubble: Bubble | undefined = store.get(bubbleId)
  if (!bubble) {
    throw new Error(tr('tool_result.bubble.missing', { id: target }))
  }
  if (bubble.isTerminal()) {
    throw new Error(
      tr('bubble.messaging.bubble_terminal', {
        target,
        status: bubble.status,
        hint: bubbleTerminalHint(bubble),
      }),
    )
  }
  bubble.enqueueInbox({
    kind: 'bubble_message',
    sender_id: MAIN_PARTICIPANT_ID,
    message: request.message,
    owner: true,
    conversation_id: request.conversation_id ?? null,
    attachments: incomingAttachments(request.attachments),
  })
  return tr('bubble.messaging.delivered_to_bubble', { target })
}

/** What the main line can do instead of messaging a bubble that already ended. */
function bubbleTerminalHint(bubble: Bubble): string {
  if (bubble.promoted_sprite_id) {
    return tr('bubble.messaging.hint_promoted', {
      sprite: spriteParticipantId(bubble.promoted_sprite_id),
    })
  }
  if (bubble.status === 'cancelled') return tr('bubble.messaging.hint_cancelled')
  return tr('bubble.messaging.hint_resume', { id: bubble.id })
}

/** Sprite -> main: queue an event whose sender is the sprite's canonical address. */
export function deliverSpriteToMain(
  spriteId: string,
  host: SpriteMessagingHost,
  request: Pick<
    CommunicateDispatchRequest,
    'message' | 'conversation_id' | 'attachments' | 'extra'
  >,
): string {
  const participant = spriteParticipantId(spriteId)
  host.mainInbox.push({
    participant_id: participant,
    content: request.message,
    conversation_id: request.conversation_id ?? null,
    source: 'sprite',
    attachments: incomingAttachments(request.attachments),
    raw: request.extra ? { extra: request.extra } : undefined,
  })
  return tr('sprite.messaging.delivered_to_main', { sprite: participant })
}

/** Sprite -> peer sprite: reject self-targeting and archived or missing peers. */
export function deliverSpriteToPeer(
  registry: SpriteMessagingRegistry,
  senderSpriteId: string,
  targetSpriteId: string,
  request: CommunicateDispatchRequest,
): string {
  if (senderSpriteId === targetSpriteId) {
    throw new Error(tr('sprite.messaging.self_send'))
  }
  const { manifest, runtime } = getSpriteOrThrow(registry, targetSpriteId)
  runtime.enqueue({
    sender_id: spriteParticipantId(senderSpriteId),
    content: request.message,
    conversation_id: request.conversation_id ?? null,
    source: 'sprite',
    attachments: incomingAttachments(request.attachments),
  })
  return tr('sprite.messaging.delivered_to_peer', {
    name: manifest.name,
    sprite: spriteParticipantId(manifest.id),
  })
}

/**
 * Whether the sprite may message this participant: the allow-list, or a
 * conversation the main line handed to it.
 */
export function spriteMayMessage(manifest: SpriteManifest, participantId: string): boolean {
  return (
    isParticipantAuthorized(manifest.authorized_participants, participantId) ||
    findSpriteBinding(manifest, participantId) !== null
  )
}

/**
 * Whether a sprite may answer this participant directly over Web Chat. The
 * participant is remembered by the sprite host as a local foreground contact,
 * which is independent of the external IM allow-list.
 */
export interface SpriteWebChatReply {
  allowed: boolean
  /**
   * The canonical direct conversation (`sprite:<id>`), or `null` while the
   * latest conversation with this participant is a handover and a reply that
   * omits `conversation_id` would be ambiguous.
   */
  directConversationId: string | null
}

const NOT_A_WEB_CHAT_REPLY: SpriteWebChatReply = {
  allowed: false,
  directConversationId: null,
}

/**
 * Sprite -> external participant. The host control namespace is permanently
 * closed; every other address needs the allow-list, a handed-over
 * conversation, or a remembered direct Web Chat contact. An authorized
 * external or handover message is always signed so a sprite never
 * impersonates the main line. A direct Web Chat reply instead keeps its
 * dedicated thread (`conversation_id: sprite:<id>`) and is attributed by the
 * top-level `actor` / `actor_name`, so it needs neither a signature nor
 * `extra.sprite` metadata.
 */
export async function deliverSpriteToExternal(
  manifest: SpriteManifest,
  host: SpriteMessagingHost,
  request: CommunicateDispatchRequest,
  webChatReply: SpriteWebChatReply = NOT_A_WEB_CHAT_REPLY,
): Promise<string> {
  const participant = request.participant_id.trim()
  if (isHostControlParticipant(participant)) {
    throw new Error(tr('sprite.messaging.control_forbidden', { participant }))
  }
  if (!spriteMayMessage(manifest, participant) && !webChatReply.allowed) {
    throw new Error(
      tr('sprite.messaging.external_not_authorized', {
        participant,
        sprite: spriteParticipantId(manifest.id),
        main: MAIN_PARTICIPANT_ID,
      }),
    )
  }
  const directConversationId = spriteParticipantId(manifest.id)
  const conversation =
    typeof request.conversation_id === 'string' ? request.conversation_id.trim() : ''
  const isDirectWebReply =
    webChatReply.allowed &&
    (conversation === directConversationId ||
      (!conversation && webChatReply.directConversationId !== null))
  const signature = tr('sprite.messaging.signature', { name: manifest.name })
  const message = isDirectWebReply
    ? request.message
    : request.message && !request.message.startsWith(signature)
      ? `${signature}${request.message}`
      : request.message
  return host.external.send({
    ...request,
    participant_id: participant,
    message,
    extra: request.extra,
    ...(isDirectWebReply ? { conversation_id: directConversationId } : {}),
    actor: spriteParticipantId(manifest.id),
    actor_name: manifest.name,
  })
}

/** `sprite:<id>` connection rows for the main line's `list_connections`. */
export function spriteConnectionSummaries(
  manifests: readonly SpriteManifest[],
): ConnectionSummary[] {
  return manifests
    .filter((manifest) => manifest.status !== 'archived')
    .map((manifest) => ({
      participant_id: spriteParticipantId(manifest.id),
      channel: 'sprite',
      kind: 'sprite',
      display_name: manifest.name,
      active: true,
      last_sent_at: null,
      last_received_at: null,
    }))
}

/** `bubble:<id>` connection rows for the owning runtime's `list_connections`. */
export function bubbleConnectionSummaries(bubbles: readonly Bubble[]): ConnectionSummary[] {
  return bubbles.map((bubble) => ({
    participant_id: bubbleParticipantId(bubble.id),
    channel: 'bubble',
    kind: 'bubble',
    display_name: bubble.goal.slice(0, 60),
    active: true,
    last_sent_at: null,
    last_received_at: null,
  }))
}

function mergeConnections(
  primary: ConnectionSummary[],
  extra: ConnectionSummary[],
): ConnectionSummary[] {
  const seen = new Set<string>()
  const out: ConnectionSummary[] = []
  for (const item of [...primary, ...extra]) {
    if (!item.participant_id || seen.has(item.participant_id)) continue
    seen.add(item.participant_id)
    out.push(item)
  }
  return out
}

/** Room post metadata shared by local and remote room delivery. */
function roomPostFields(request: CommunicateDispatchRequest): {
  mentions?: string[]
  replyToId?: string
  threadRootId?: string
} {
  const extra = request.extra ?? {}
  const mentions = Array.isArray(extra['mentions'])
    ? extra['mentions'].map((item) => String(item))
    : undefined
  const replyToId = typeof extra['reply_to_id'] === 'string' ? extra['reply_to_id'].trim() : ''
  const threadRootId =
    typeof extra['thread_root_id'] === 'string' ? extra['thread_root_id'].trim() : ''
  return {
    ...(mentions ? { mentions } : {}),
    ...(replyToId ? { replyToId } : {}),
    ...(threadRootId ? { threadRootId } : {}),
  }
}

/**
 * Delivers an in-process `communicate("room:<id>")` call. The room parses
 * mentions from the text and routes each AI member through its own attention
 * pipeline.
 */
async function deliverToRoom(
  rooms: RoomManager,
  speaker: { kind: 'main' | 'sprite'; id: string; name: string },
  request: CommunicateDispatchRequest,
): Promise<string> {
  const roomId = parseRoomParticipantId(request.participant_id)
  if (!roomId) throw new Error(tr('room.invalid_id', { id: request.participant_id }))
  const room = rooms.getRoom(roomId)
  if (!room) throw new Error(tr('room.missing', { id: roomId }))
  const extra = request.extra ?? {}
  const action = typeof extra['action'] === 'string' ? extra['action'].trim() : ''
  if (action) {
    return await rooms.handleCommunicationAction(roomId, speaker, action, {
      message: request.message,
      extra,
    })
  }
  const mentions = Array.isArray(extra['mentions'])
    ? extra['mentions'].map((item) => String(item))
    : undefined
  const messageId = typeof extra['message_id'] === 'string' ? extra['message_id'] : undefined
  const replyToId = typeof extra['reply_to_id'] === 'string' ? extra['reply_to_id'].trim() : ''
  const threadRootId =
    typeof extra['thread_root_id'] === 'string' ? extra['thread_root_id'].trim() : ''
  await rooms.postMessage(roomId, {
    speaker_kind: speaker.kind,
    speaker_id: speaker.id,
    speaker_name: speaker.name,
    content: request.message,
    ...(mentions ? { mentions } : {}),
    ...(request.attachments && request.attachments.length > 0
      ? { attachments: request.attachments }
      : {}),
    ...(messageId ? { message_id: messageId } : {}),
    ...(replyToId ? { reply_to_id: replyToId } : {}),
    ...(threadRootId ? { thread_root_id: threadRootId } : {}),
  })
  return tr('room.sent', { room: room.name })
}

async function deliverToAttentionControl(
  control: AttentionControl,
  ownerId: string,
  request: CommunicateDispatchRequest,
): Promise<string> {
  return await control.handle(ownerId, request)
}

/** Main-line `communicate` adapter. `sprite:<id>` and `bubble:<id>` addresses
 * are routed inside the process; every other address keeps using the host
 * channel bus. */
export function createMainCommunicateAdapter(options: {
  fallback: CommunicateDispatcher
  getRegistry: () => SpriteMessagingRegistry | null
  getSpriteManifests?: () => SpriteManifest[]
  /** The main line's bubble store; resolved per send so it may be created later. */
  getBubbles?: () => BubbleStore | null
  /** The main line's attention controller, resolved per send. */
  getAttentionControl?: () => AttentionControl | null
  /** Server-native rooms, resolved per send. */
  getRooms?: () => RoomManager | null
  /** F2F peer manager, resolved per send. */
  getPeers?: () => PeerManager | null
  getMainDisplayName?: () => string
  /** Optional metadata-only traffic recorder for in-process deliveries. */
  recordTraffic?: (entry: SpriteTrafficRecord) => void
}): CommunicateDispatcher {
  return {
    async send(request) {
      if (request.participant_id.trim() === ATTENTION_CONTROL_PARTICIPANT_ID) {
        const control = options.getAttentionControl?.() ?? null
        if (!control) throw new Error(tr('attention.control.control_unavailable'))
        return await deliverToAttentionControl(control, MAIN_PARTICIPANT_ID, request)
      }
      const roomId = parseRoomParticipantId(request.participant_id)
      if (roomId) {
        const rooms = options.getRooms?.() ?? null
        if (!rooms) throw new Error(tr('room.unavailable'))
        const reply = await deliverToRoom(
          rooms,
          {
            kind: 'main',
            id: MAIN_PARTICIPANT_ID,
            name: options.getMainDisplayName?.() || MAIN_PARTICIPANT_ID,
          },
          request,
        )
        options.recordTraffic?.({
          direction: 'outbound',
          channel: 'room',
          participant_id: roomParticipantId(roomId),
          status: 'sent',
          source: 'main',
          actor: MAIN_PARTICIPANT_ID,
        })
        return reply
      }
      const remoteRoom = parseRemoteRoomParticipantId(request.participant_id)
      if (remoteRoom) {
        const peers = options.getPeers?.() ?? null
        if (!peers) throw new Error(tr('peer.api.peers_unavailable'))
        const fields = roomPostFields(request)
        const result = await peers.sendRemoteRoomMessage({
          hostNodeId: remoteRoom.hostNodeId,
          roomId: remoteRoom.roomId,
          speakerActor: MAIN_PARTICIPANT_ID,
          speakerName: options.getMainDisplayName?.() || MAIN_PARTICIPANT_ID,
          content: request.message,
          ...fields,
          extra: request.extra,
        })
        options.recordTraffic?.({
          direction: 'outbound',
          channel: 'room',
          participant_id: remoteRoomParticipantId(remoteRoom.roomId, remoteRoom.hostNodeId),
          status: 'sent',
          source: 'main',
          actor: MAIN_PARTICIPANT_ID,
        })
        return tr(result.queued ? 'peer.remote_room_queued' : 'peer.remote_room_sent', {
          room: remoteRoom.roomId,
          host: remoteRoom.hostNodeId,
        })
      }
      const peerAddress = parsePeerParticipantId(request.participant_id)
      if (peerAddress) {
        const peers = options.getPeers?.() ?? null
        if (!peers) throw new Error(tr('peer.api.peers_unavailable'))
        const result = await peers.sendPeerDm({
          fromActor: MAIN_PARTICIPANT_ID,
          fromName: options.getMainDisplayName?.() || MAIN_PARTICIPANT_ID,
          targetNodeId: peerAddress.nodeId,
          targetActor: peerAddress.actor,
          content: request.message,
          attachments: request.attachments,
        })
        options.recordTraffic?.({
          direction: 'outbound',
          channel: 'peer',
          participant_id: peerParticipantId(peerAddress.nodeId, peerAddress.actor),
          status: 'sent',
          source: 'main',
          actor: MAIN_PARTICIPANT_ID,
        })
        return tr(result.queued ? 'peer.dm_queued' : 'peer.dm_sent', {
          peer: peerAddress.nodeId,
          actor: peerAddress.actor,
        })
      }
      const spriteId = parseSpriteParticipantId(request.participant_id)
      if (spriteId) {
        const registry = options.getRegistry()
        if (!registry) {
          throw new Error(
            tr('sprite.messaging.not_found', {
              sprite: request.participant_id.trim(),
            }),
          )
        }
        const reply = deliverMainToSprite(registry, spriteId, request)
        options.recordTraffic?.({
          direction: 'outbound',
          channel: 'internal',
          participant_id: spriteParticipantId(spriteId),
          status: 'sent',
          source: 'main',
          actor: MAIN_PARTICIPANT_ID,
        })
        return reply
      }
      const bubbleId = parseBubbleParticipantId(request.participant_id)
      if (bubbleId) {
        const store = options.getBubbles?.() ?? null
        if (!store) {
          throw new Error(
            tr('bubble.messaging.no_bubble_store', { target: bubbleParticipantId(bubbleId) }),
          )
        }
        const reply = deliverMainToBubble(store, bubbleId, request)
        options.recordTraffic?.({
          direction: 'outbound',
          channel: 'internal',
          participant_id: bubbleParticipantId(bubbleId),
          status: 'sent',
          source: 'main',
          actor: MAIN_PARTICIPANT_ID,
        })
        return reply
      }
      return options.fallback.send(request)
    },
    listConnections() {
      const manifests = options.getSpriteManifests?.() ?? options.getRegistry()?.list() ?? []
      return mergeConnections(
        [
          ...spriteConnectionSummaries(manifests),
          ...bubbleConnectionSummaries(options.getBubbles?.()?.listActive() ?? []),
          ...(options.getRooms?.()?.listConnectionsForOwner(MAIN_PARTICIPANT_ID) ?? []),
          ...(options.getPeers?.()?.listConnectionSummaries() ?? []),
        ],
        options.fallback.listConnections(),
      )
    },
  }
}

/**
 * Per-sprite `communicate` adapter. It knows only its own manifest, the shared
 * sprite registry, the main inbox, and the external channel bus.
 */
export function createSpriteCommunicateAdapter(options: {
  spriteId: string
  registry: SpriteMessagingRegistry
  host: SpriteMessagingHost
  /** Host data directory; direct-chat replies are persisted under the sprite directory. */
  dataDir: string
  /** Current manifest, consulted on every send so authorization changes apply at once. */
  getManifest?: () => SpriteManifest | null
  /** This sprite's attention controller, resolved per send. */
  getAttentionControl?: () => AttentionControl | null
  /** Server-native rooms, resolved per send. */
  getRooms?: () => RoomManager | null
  /** F2F peer manager, resolved per send. */
  getPeers?: () => PeerManager | null
  /**
   * Resolves whether this participant is a remembered direct Web Chat contact
   * of the sprite, and whether a reply may use the dedicated thread.
   */
  resolveWebChatReply?: (
    participantId: string,
    conversationId?: string | null,
  ) => SpriteWebChatReply
}): CommunicateDispatcher {
  const currentManifest = (): SpriteManifest | null => {
    const manifest = options.getManifest
      ? options.getManifest()
      : (options.registry.getManifest(options.spriteId) ?? null)
    return manifest
  }

  return {
    async send(request) {
      const participant = request.participant_id.trim()
      const manifest = currentManifest()
      if (!manifest) {
        throw new Error(
          tr('sprite.messaging.not_found', { sprite: spriteParticipantId(options.spriteId) }),
        )
      }
      if (manifest.status === 'archived') {
        throw new Error(
          tr('sprite.messaging.archived', { sprite: spriteParticipantId(options.spriteId) }),
        )
      }
      if (participant === ATTENTION_CONTROL_PARTICIPANT_ID) {
        const control = options.getAttentionControl?.() ?? null
        if (!control) throw new Error(tr('attention.control.control_unavailable'))
        return await deliverToAttentionControl(control, spriteParticipantId(manifest.id), request)
      }
      const roomId = parseRoomParticipantId(participant)
      if (roomId) {
        const rooms = options.getRooms?.() ?? null
        if (!rooms) throw new Error(tr('room.unavailable'))
        const reply = await deliverToRoom(
          rooms,
          {
            kind: 'sprite',
            id: spriteParticipantId(manifest.id),
            name: manifest.name,
          },
          request,
        )
        options.host.recordTraffic?.({
          direction: 'outbound',
          channel: 'room',
          participant_id: roomParticipantId(roomId),
          status: 'sent',
          source: 'sprite',
          actor: spriteParticipantId(manifest.id),
          actor_name: manifest.name,
        })
        return reply
      }
      const remoteRoom = parseRemoteRoomParticipantId(participant)
      if (remoteRoom) {
        const peers = options.getPeers?.() ?? null
        if (!peers) throw new Error(tr('peer.api.peers_unavailable'))
        const fields = roomPostFields(request)
        const result = await peers.sendRemoteRoomMessage({
          hostNodeId: remoteRoom.hostNodeId,
          roomId: remoteRoom.roomId,
          speakerActor: spriteParticipantId(manifest.id),
          speakerName: manifest.name,
          content: request.message,
          ...fields,
          extra: request.extra,
        })
        options.host.recordTraffic?.({
          direction: 'outbound',
          channel: 'room',
          participant_id: remoteRoomParticipantId(remoteRoom.roomId, remoteRoom.hostNodeId),
          status: 'sent',
          source: 'sprite',
          actor: spriteParticipantId(manifest.id),
          actor_name: manifest.name,
        })
        return tr(result.queued ? 'peer.remote_room_queued' : 'peer.remote_room_sent', {
          room: remoteRoom.roomId,
          host: remoteRoom.hostNodeId,
        })
      }
      const peerAddress = parsePeerParticipantId(participant)
      if (peerAddress) {
        const peers = options.getPeers?.() ?? null
        if (!peers) throw new Error(tr('peer.api.peers_unavailable'))
        const result = await peers.sendPeerDm({
          fromActor: spriteParticipantId(manifest.id),
          fromName: manifest.name,
          targetNodeId: peerAddress.nodeId,
          targetActor: peerAddress.actor,
          content: request.message,
          attachments: request.attachments,
        })
        options.host.recordTraffic?.({
          direction: 'outbound',
          channel: 'peer',
          participant_id: peerParticipantId(peerAddress.nodeId, peerAddress.actor),
          status: 'sent',
          source: 'sprite',
          actor: spriteParticipantId(manifest.id),
          actor_name: manifest.name,
        })
        return tr(result.queued ? 'peer.dm_queued' : 'peer.dm_sent', {
          peer: peerAddress.nodeId,
          actor: peerAddress.actor,
        })
      }
      if (isHostControlParticipant(participant)) {
        throw new Error(tr('sprite.messaging.control_forbidden', { participant }))
      }
      if (participant === MAIN_PARTICIPANT_ID) {
        const reply = deliverSpriteToMain(options.spriteId, options.host, request)
        options.host.recordTraffic?.({
          direction: 'outbound',
          channel: 'internal',
          participant_id: MAIN_PARTICIPANT_ID,
          status: 'sent',
          source: 'sprite',
          actor: spriteParticipantId(manifest.id),
          actor_name: manifest.name,
        })
        return reply
      }
      const targetSpriteId = parseSpriteParticipantId(participant)
      if (targetSpriteId) {
        const reply = deliverSpriteToPeer(
          options.registry,
          options.spriteId,
          targetSpriteId,
          request,
        )
        options.host.recordTraffic?.({
          direction: 'outbound',
          channel: 'internal',
          participant_id: spriteParticipantId(targetSpriteId),
          status: 'sent',
          source: 'sprite',
          actor: spriteParticipantId(manifest.id),
          actor_name: manifest.name,
        })
        return reply
      }
      // A bubble is not a sprite's correspondent: without this branch the
      // address would fall through to the external channel bus and silently
      // vanish instead of failing loudly here.
      if (parseBubbleParticipantId(participant)) {
        throw new Error(tr('sprite.messaging.bubble_forbidden', { participant }))
      }
      return deliverSpriteToExternal(
        manifest,
        options.host,
        request,
        options.resolveWebChatReply?.(participant, request.conversation_id ?? null) ??
          NOT_A_WEB_CHAT_REPLY,
      )
    },
    listConnections() {
      const peers = spriteConnectionSummaries(options.registry.list())
      const main: ConnectionSummary = {
        participant_id: MAIN_PARTICIPANT_ID,
        channel: 'sprite',
        kind: 'main',
        display_name: MAIN_PARTICIPANT_ID,
        active: true,
        last_sent_at: null,
        last_received_at: null,
      }
      return mergeConnections(
        [
          main,
          ...peers,
          ...(options
            .getRooms?.()
            ?.listConnectionsForOwner(spriteParticipantId(options.spriteId)) ?? []),
          ...(options.getPeers?.()?.listConnectionSummaries() ?? []),
        ],
        options.host.external.listConnections?.() ?? [],
      )
    },
  }
}
