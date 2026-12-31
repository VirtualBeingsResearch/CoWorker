import path from 'node:path'
import { getLogger } from '@coworker/logging'
import { tr } from '@coworker/i18n'
import type { AgentRuntime } from '../agent.js'
import type { AttentionControl } from '../attention/control.js'
import type { Bubble, BubbleStore } from '../bubble/bubble.js'
import type { IncomingEvent } from '../context/incomingContent.js'
import type { InboundInterceptor, InboxWatcher } from '../runtime/inboxWatcher.js'
import { findSpriteBinding, isValidSpriteId, type SpriteManifest } from './sprite.js'
import type {
  CommunicateDispatcher,
  CommunicateDispatchRequest,
  ConnectionSummary,
} from '../tools/communicateTools.js'

const log = getLogger('core.sprite.messaging')

/** Canonical participant id of the main line inside internal messaging. */
export const MAIN_PARTICIPANT_ID = 'main'
export const SPRITE_PARTICIPANT_PREFIX = 'sprite:'
/** Each life's own attention controller; it never reaches an external channel. */
export const ATTENTION_CONTROL_PARTICIPANT_ID = 'attention:control'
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
  | { kind: 'attention_control' }

/** Reserve internal and IM destinations from external routing and delegation. */
export function parseInternalAddress(raw: string): InternalAddress | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === MAIN_PARTICIPANT_ID) return { kind: 'main' }
  if (text === ATTENTION_CONTROL_PARTICIPANT_ID) return { kind: 'attention_control' }
  const spriteId = parseSpriteParticipantId(text)
  if (spriteId) return { kind: 'sprite', id: spriteId }
  const bubbleId = parseBubbleParticipantId(text)
  if (bubbleId) return { kind: 'bubble', id: bubbleId }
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
  listConnections?(): ConnectionSummary[] | Promise<ConnectionSummary[]>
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
  'attention_tray',
  'bubble',
  'im',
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

/** Main line -> sprite: deliver in process, waking a sleeping sprite immediately.
 * A bubble opening the conversation passes its address as `actor`, so the
 * sprite reads the message from that bubble instead of from the main line. */
export function deliverMainToSprite(
  registry: SpriteMessagingRegistry,
  spriteId: string,
  request: CommunicateDispatchRequest,
): string {
  const { manifest, runtime } = getSpriteOrThrow(registry, spriteId)
  const actorBubble = request.actor ? parseBubbleParticipantId(request.actor) : null
  runtime.enqueue({
    sender_id: actorBubble ? bubbleParticipantId(actorBubble) : MAIN_PARTICIPANT_ID,
    content: request.message,
    conversation_id: request.conversation_id ?? null,
    // Sourced as the sender's kind: the main line reads "from the main line",
    // an initiating bubble reads "from that bubble" (and never relays further
    // through the sprite's inbound router).
    source: actorBubble ? 'bubble' : 'main',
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

async function deliverToAttentionControl(
  control: AttentionControl,
  ownerId: string,
  request: CommunicateDispatchRequest,
): Promise<string> {
  return await control.handle(ownerId, request)
}

/**
 * The unified external channel bus the communicate adapters dispatch to. The
 * host binds it to the channel registry, which owns routing, access policy,
 * traffic, and activity; the adapters here only add internal addressing and
 * (for `host_allowlist` channels) the sprite authorization.
 */
export interface ExternalCommunicateDispatch {
  send(request: CommunicateDispatchRequest): Promise<string>
  /**
   * `'channel_managed'` when the participant's channel authenticates its
   * actors itself (builtin trust only); `null` when no channel matches.
   */
  spriteAuthorizationFor(participantId: string): 'channel_managed' | 'host_allowlist' | null
  listConnections(actor: string): Promise<ConnectionSummary[]>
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
  /**
   * The unified external channel bus (the channel registry): every external
   * address that is not internal goes through exactly this one dispatcher.
   */
  getExternalDispatch?: () => ExternalCommunicateDispatch | null
  workspaceRoot?: string
  getMainDisplayName?: () => string
  /** Optional metadata-only traffic recorder for in-process deliveries. */
  recordTraffic?: (entry: SpriteTrafficRecord) => void
  /**
   * Host bookkeeping for a successful destination-route delivery (e.g. clearing
   * the pending-reply tracking so later cycle failures stop notifying that
   * participant). Only fires for routed external addresses — internal
   * deliveries and the fallback (which keeps its own bookkeeping) are excluded.
   */
  onDelivered?: (participantId: string) => void
}): CommunicateDispatcher {
  return {
    async send(request) {
      if (request.participant_id.trim() === ATTENTION_CONTROL_PARTICIPANT_ID) {
        const control = options.getAttentionControl?.() ?? null
        if (!control) throw new Error(tr('attention.control.control_unavailable'))
        return await deliverToAttentionControl(control, MAIN_PARTICIPANT_ID, request)
      }
      // Internal addresses resolve before plugin destination routes so an
      // over-broad plugin matcher can never hijack `sprite:<id>` / `bubble:<id>`.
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
      // The unified external bus resolves external addresses only (IM,
      // telegram, ...); internal addresses never reach it.
      const routed = await options.getExternalDispatch?.()?.send({
        ...request,
        actor: request.actor ?? MAIN_PARTICIPANT_ID,
        actor_name: request.actor_name ?? (options.getMainDisplayName?.() || MAIN_PARTICIPANT_ID),
        workspace_root: request.workspace_root ?? options.workspaceRoot ?? '',
      })
      if (routed !== null && routed !== undefined) {
        // Bookkeeping must never break the delivery it follows.
        try {
          options.onDelivered?.(request.participant_id.trim())
        } catch (error) {
          log.warn(`communicate onDelivered hook failed for ${request.participant_id}:`, error)
        }
        return routed
      }
      return options.fallback.send(request)
    },
    async listConnections() {
      const manifests = options.getSpriteManifests?.() ?? options.getRegistry()?.list() ?? []
      const external = options.getExternalDispatch?.() ?? null
      const externalConnections = await (external?.listConnections(MAIN_PARTICIPANT_ID) ??
        Promise.resolve([]))
      return mergeConnections(
        [
          ...spriteConnectionSummaries(manifests),
          ...bubbleConnectionSummaries(options.getBubbles?.()?.listActive() ?? []),
          ...externalConnections,
        ],
        await options.fallback.listConnections(),
      )
    },
  }
}

/**
 * Per-sprite `communicate` adapter. It knows only its own manifest, the shared
 * sprite registry, the main inbox, and the external channel bus. A
 * `bubble:<id>` address is resolved by `resolveBubble` wherever the bubble
 * lives — the sprite's own store first, other runtimes' stores after — so a
 * bubble that opens a conversation can be answered regardless of ownership.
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
  getExternalDispatch?: () => ExternalCommunicateDispatch | null
  workspaceRoot?: string
  /**
   * Resolves a bubble id to a live bubble anywhere in the process. `own` marks
   * the sprite's own bubbles: their instruction is pinned, while a foreign
   * bubble receives the message as an ordinary peer message.
   */
  resolveBubble?: (bubbleId: string) => { bubble: Bubble; own: boolean } | null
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
      // A `bubble:<id>` address resolves wherever the bubble lives; without
      // this branch the address would fall through to the external channel
      // bus and silently vanish instead of failing loudly on a bad id.
      const bubbleTargetId = parseBubbleParticipantId(participant)
      if (bubbleTargetId) {
        const target = bubbleParticipantId(bubbleTargetId)
        const found = options.resolveBubble?.(bubbleTargetId)
        if (!found) {
          throw new Error(tr('tool_result.bubble.missing', { id: target }))
        }
        if (found.bubble.isTerminal()) {
          throw new Error(
            tr('bubble.messaging.bubble_terminal', {
              target,
              status: found.bubble.status,
              hint: bubbleTerminalHint(found.bubble),
            }),
          )
        }
        found.bubble.enqueueInbox({
          kind: 'bubble_message',
          sender_id: spriteParticipantId(manifest.id),
          message: request.message,
          // The sprite's own bubbles pin this as an owner instruction; a
          // bubble of another runtime receives it as an ordinary peer message.
          owner: found.own,
          conversation_id: request.conversation_id ?? null,
          attachments: incomingAttachments(request.attachments),
        })
        options.host.recordTraffic?.({
          direction: 'outbound',
          channel: 'internal',
          participant_id: target,
          status: 'sent',
          source: 'sprite',
          actor: spriteParticipantId(manifest.id),
          actor_name: manifest.name,
        })
        return tr('bubble.messaging.delivered_to_bubble', { target })
      }
      // The unified external bus resolves external addresses only; internal
      // and control addresses were all handled above.
      const external = options.getExternalDispatch?.() ?? null
      const spriteActor = spriteParticipantId(manifest.id)
      // A `channel_managed` channel (e.g. IM) authenticates the sending actor
      // itself: the host allowlist and signature never apply, and the actor
      // provenance passes through unchanged.
      if (external?.spriteAuthorizationFor(participant) === 'channel_managed') {
        return await external.send({
          ...request,
          actor: spriteActor,
          actor_name: manifest.name,
          workspace_root: request.workspace_root ?? options.workspaceRoot ?? '',
        })
      }
      return deliverSpriteToExternal(
        manifest,
        options.host,
        {
          ...request,
          ...(request.workspace_root || options.workspaceRoot
            ? { workspace_root: request.workspace_root ?? options.workspaceRoot }
            : {}),
        },
        options.resolveWebChatReply?.(participant, request.conversation_id ?? null) ??
          NOT_A_WEB_CHAT_REPLY,
      )
    },
    async listConnections() {
      const main: ConnectionSummary = {
        participant_id: MAIN_PARTICIPANT_ID,
        channel: 'sprite',
        kind: 'main',
        display_name: MAIN_PARTICIPANT_ID,
        active: true,
        last_sent_at: null,
        last_received_at: null,
      }
      const manifest = currentManifest()
      if (!manifest || manifest.status === 'archived') return []
      // Keep discovery aligned with what communicate actually allows: main,
      // active peers other than self, IM connections owned by this sprite, and
      // external contacts this sprite may reach through its allow-list, a
      // handed-over conversation, or a remembered direct Web Chat thread. Host
      // control addresses always stay hidden, even when a wildcard covers them
      // in the allow-list.
      const peers = spriteConnectionSummaries(
        options.registry
          .list()
          .filter((peer) => peer.id !== options.spriteId && peer.status !== 'archived'),
      )
      // The unified external bus scopes `channel_managed` connections (e.g. IM)
      // to this sprite actor; `host_allowlist` channels still filter through
      // the sprite's allow-list, handover bindings, and direct Web Chat threads.
      const spriteActor = spriteParticipantId(manifest.id)
      const external = options.getExternalDispatch?.() ?? null
      const rawExternalRows = external
        ? await external.listConnections(spriteActor)
        : ((await options.host.external.listConnections?.()) ?? [])
      const externalRows = rawExternalRows.filter((connection) => {
        const participant = connection.participant_id.trim()
        if (
          !participant ||
          isHostControlParticipant(participant) ||
          parseInternalAddress(participant)
        ) {
          return false
        }
        if (external?.spriteAuthorizationFor(participant) === 'channel_managed') return true
        if (spriteMayMessage(manifest, participant)) return true
        return options.resolveWebChatReply?.(participant, null)?.allowed === true
      })
      return mergeConnections([main, ...peers], externalRows)
    },
  }
}
