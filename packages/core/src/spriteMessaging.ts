import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { AgentRuntime } from './agent.js'
import type { IncomingEvent } from './incomingContent.js'
import type { InboxWatcher } from './inboxWatcher.js'
import {
  appendSpriteDirectChat,
  isValidSpriteId,
  type SpriteDirectChatAttachment,
  type SpriteManifest,
} from './sprite.js'
import type {
  CommunicateDispatcher,
  CommunicateDispatchRequest,
  ConnectionSummary,
} from './tools/communicateTools.js'

/** Canonical participant id of the main line inside sprite messaging. */
export const MAIN_PARTICIPANT_ID = 'main'
export const SPRITE_PARTICIPANT_PREFIX = 'sprite:'
/**
 * Local Web/Desktop caretaker's direct-chat address. This is a foreground,
 * same-machine channel and never an external IM allow-list entry.
 */
export const ADMIN_DIRECT_PARTICIPANT_ID = 'admin:direct'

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

/** Host-side dependencies shared by the main-line and per-sprite adapters. */
export interface SpriteMessagingHost {
  /** The main line's inbox, which receives `source='sprite'` messages. */
  mainInbox: InboxWatcher
  /** The host channel bus used for an authorized external send. */
  external: SpriteExternalDispatcher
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
    source: 'sprite',
    attachments: incomingAttachments(request.attachments),
  })
  return tr('sprite.messaging.delivered_to_sprite', {
    name: manifest.name,
    sprite: spriteParticipantId(manifest.id),
  })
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

function directChatAttachments(
  attachments: Array<Record<string, unknown>> | undefined,
): SpriteDirectChatAttachment[] {
  return (incomingAttachments(attachments) ?? []).map((item) => ({
    filename: item.filename,
    media_type: item.media_type,
    saved_path: item.saved_path,
  }))
}

/**
 * Sprite -> local caretaker. This path deliberately bypasses the external IM
 * allow-list because it stays inside the Web/Desktop foreground, but it still
 * rejects host control addresses before reaching here. The reply is persisted
 * so the caretaker can read the conversation after a restart.
 */
export function deliverSpriteToAdminDirect(
  spriteId: string,
  dataDir: string,
  request: Pick<CommunicateDispatchRequest, 'message' | 'conversation_id' | 'attachments'>,
): string {
  const participant = spriteParticipantId(spriteId)
  const attachments = directChatAttachments(request.attachments)
  if (!request.message.trim() && attachments.length === 0) {
    throw new Error(tr('sprite.messaging.direct_message_required'))
  }
  appendSpriteDirectChat(dataDir, spriteId, {
    role: 'sprite',
    participant_id: participant,
    content: request.message,
    conversation_id: request.conversation_id ?? null,
    attachments,
  })
  return tr('sprite.messaging.delivered_to_admin', { sprite: participant })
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
 * Sprite -> external participant. The host control namespace is permanently
 * closed; every other address requires an explicit allow-list entry. An
 * authorized message is always signed so a sprite never impersonates the main
 * line, and channels that support `extra` receive structured sprite metadata.
 */
export async function deliverSpriteToExternal(
  manifest: SpriteManifest,
  host: SpriteMessagingHost,
  request: CommunicateDispatchRequest,
): Promise<string> {
  const participant = request.participant_id.trim()
  if (isHostControlParticipant(participant)) {
    throw new Error(tr('sprite.messaging.control_forbidden', { participant }))
  }
  if (!isParticipantAuthorized(manifest.authorized_participants, participant)) {
    throw new Error(
      tr('sprite.messaging.external_not_authorized', {
        participant,
        sprite: spriteParticipantId(manifest.id),
        main: MAIN_PARTICIPANT_ID,
      }),
    )
  }
  const signature = tr('sprite.messaging.signature', { name: manifest.name })
  const message =
    request.message && !request.message.startsWith(signature)
      ? `${signature}${request.message}`
      : request.message
  let extra = request.extra
  if (host.external.supportsMessageExtra(participant)) {
    extra = {
      ...(request.extra ?? {}),
      sprite: {
        id: manifest.id,
        name: manifest.name,
        role: manifest.role,
      },
    }
  }
  return host.external.send({ ...request, participant_id: participant, message, extra })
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

/**
 * Main-line `communicate` adapter. `sprite:<id>` addresses are routed inside
 * the process; every other address keeps using the host channel bus.
 */
export function createMainCommunicateAdapter(options: {
  fallback: CommunicateDispatcher
  getRegistry: () => SpriteMessagingRegistry | null
  getSpriteManifests?: () => SpriteManifest[]
}): CommunicateDispatcher {
  return {
    async send(request) {
      const spriteId = parseSpriteParticipantId(request.participant_id)
      if (!spriteId) return options.fallback.send(request)
      const registry = options.getRegistry()
      if (!registry) {
        throw new Error(
          tr('sprite.messaging.not_found', {
            sprite: request.participant_id.trim(),
          }),
        )
      }
      return deliverMainToSprite(registry, spriteId, request)
    },
    listConnections() {
      const manifests = options.getSpriteManifests?.() ?? options.getRegistry()?.list() ?? []
      return mergeConnections(
        spriteConnectionSummaries(manifests),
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
      if (isHostControlParticipant(participant)) {
        throw new Error(tr('sprite.messaging.control_forbidden', { participant }))
      }
      if (participant === ADMIN_DIRECT_PARTICIPANT_ID) {
        return deliverSpriteToAdminDirect(options.spriteId, options.dataDir, request)
      }
      if (participant === MAIN_PARTICIPANT_ID) {
        return deliverSpriteToMain(options.spriteId, options.host, request)
      }
      const targetSpriteId = parseSpriteParticipantId(participant)
      if (targetSpriteId) {
        return deliverSpriteToPeer(options.registry, options.spriteId, targetSpriteId, request)
      }
      return deliverSpriteToExternal(manifest, options.host, request)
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
      const adminDirect: ConnectionSummary = {
        participant_id: ADMIN_DIRECT_PARTICIPANT_ID,
        channel: 'sprite',
        kind: 'admin',
        display_name: ADMIN_DIRECT_PARTICIPANT_ID,
        active: true,
        last_sent_at: null,
        last_received_at: null,
      }
      return mergeConnections(
        [main, adminDirect, ...peers],
        options.host.external.listConnections?.() ?? [],
      )
    },
  }
}
