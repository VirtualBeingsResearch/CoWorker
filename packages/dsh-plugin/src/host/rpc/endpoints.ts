import type { ChannelNotificationLevel, CoworkerPluginConfig } from '../config.js'
import { configForRpc, normalizeConfig, validateCoworkerEntry } from '../config.js'
import type { DshContext, RpcHandler, RpcResult } from '../dsh/types.js'
import type { ConnectionPool, CoworkerAttachment } from '../bridge/connectionPool.js'
import type { ProactiveHub } from '../bridge/proactiveHub.js'
import type { CoworkerAgentOrchestrator } from '../bridge/agentOrchestrator.js'
import type { CrossNodeBridge, RoomFederationStatus } from '../bridge/crossNodeBridge.js'
import type { RoomMigrationOrchestrator } from '../bridge/roomMigration.js'
import type { HumanIdentityStore } from '../storage/humanIdentity.js'
import type { ClientMessageStore, StoredClientMessage } from '../storage/clientStore.js'
import type { MediaCache } from '../storage/mediaCache.js'
import type { StickerStore } from '../storage/stickerStore.js'
import { TransportError } from '../transport/types.js'

export interface RpcDependencies {
  readonly ctx: DshContext
  /** Read through a getter so a hot save is visible to later RPC calls. */
  readonly getConfig: () => CoworkerPluginConfig
  readonly pool: ConnectionPool
  readonly hub: ProactiveHub
  readonly orchestrator: CoworkerAgentOrchestrator
  /** Durable local cache of room metadata and transcripts. */
  readonly clientStore?: ClientMessageStore
  /** Downloaded-media cache used by the `/coworker/media` route. */
  readonly mediaCache?: MediaCache
  /** Local custom sticker collection served by `/coworker/stickers`. */
  readonly stickerStore?: StickerStore
  /** Independent human Ed25519 identity (never a local CoWorker node key). */
  readonly humanIdentity?: HumanIdentityStore
  /** Online cross-node bridge and peer-roster cache. */
  readonly crossNodeBridge?: CrossNodeBridge
  /** Host ↔ host room migration orchestration. */
  readonly roomMigration?: RoomMigrationOrchestrator
  readonly tokenConfigured: (id: string) => boolean
  readonly adminTokenConfigured: (id: string) => boolean
  readonly saveConfig: (
    next: Record<string, unknown>,
  ) => Promise<{ persisted: boolean; restartRequired: boolean }>
  readonly saveToken: (id: string, token: string, kind: 'communication' | 'admin') => Promise<void>
  /** Re-read credential records before answering a request (plugin restart safety). */
  readonly refreshSecrets?: () => Promise<void>
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function arrayOfText(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

/**
 * Client attachments carry inline base64 (`data`) or a reference the teammate
 * already owns: an `attachment_id` from `rooms.attachments.upload`, or a
 * `sticker_id` from the sticker collection. A room post accepts all three;
 * every other outbound path needs the bytes, so those callers keep the default
 * `references: false`.
 */
function attachmentsFrom(
  raw: unknown,
  options: { references?: boolean } = {},
): CoworkerAttachment[] {
  if (!Array.isArray(raw)) return []
  const allowReferences = options.references === true
  return raw
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => {
      const filename = str(item['filename']).trim()
      const data = str(item['data'])
      const attachmentId = str(item['attachment_id'] ?? item['attachmentId']).trim()
      const stickerId = str(item['sticker_id'] ?? item['stickerId']).trim()
      const size = Number(item['size'])
      const kind = str(item['kind']).trim()
      return {
        filename,
        media_type: str(item['media_type'] ?? item['mediaType']) || 'application/octet-stream',
        ...(data ? { data } : {}),
        ...(attachmentId ? { attachment_id: attachmentId } : {}),
        ...(stickerId ? { sticker_id: stickerId } : {}),
        ...(Number.isFinite(size) && size > 0 ? { size } : {}),
        ...(kind ? { kind } : {}),
      } satisfies CoworkerAttachment
    })
    .filter(
      (item) =>
        item.filename &&
        (item.data || (allowReferences && (item.attachment_id || item.sticker_id))),
    )
}

function fail(code: string, message: string, details: object = {}): RpcResult {
  return { ok: false, error: { code, message, details } }
}

function ok<T>(value: T): RpcResult<T> {
  return { ok: true, value }
}

function connectionFor(deps: RpcDependencies, payload: Record<string, unknown>): string {
  const id = str(payload['coworkerId'] ?? payload['coworker_id'] ?? payload['id']).trim()
  if (!id) throw new Error('coworkerId is required')
  return id
}

function coworkerListFrom(input: unknown): unknown[] {
  if (!Array.isArray(input)) return []
  return input
}

/** Never persist credential fields in the profile patch. */
function withoutSecrets(coworkers: unknown[]): Array<Record<string, unknown>> {
  return coworkers.map((candidate) => {
    const copy = { ...record(candidate) }
    delete copy['token']
    delete copy['adminToken']
    delete copy['admin_token']
    return copy
  })
}

/** Explain which entry would be dropped and why, for a visible UI error. */
function invalidCoworkerDetails(
  coworkers: readonly unknown[],
  developmentMode: boolean,
): Array<{ id: string; reason: string }> {
  const issues: Array<{ id: string; reason: string }> = []
  coworkers.forEach((candidate, index) => {
    const issue = validateCoworkerEntry(candidate, index, developmentMode)
    if (issue) issues.push(issue)
  })
  return issues
}

/** Drop credentials that belonged to teammates removed by this save. */
async function clearRemovedTokens(
  deps: RpcDependencies,
  previous: CoworkerPluginConfig,
  nextIds: ReadonlySet<string>,
): Promise<void> {
  for (const coworker of previous.coworkers) {
    if (nextIds.has(coworker.id)) continue
    await deps.saveToken(coworker.id, '', 'communication')
    await deps.saveToken(coworker.id, '', 'admin')
  }
}

function configInvalid(rawCoworkers: readonly unknown[], developmentMode: boolean): RpcResult {
  const invalid = invalidCoworkerDetails(rawCoworkers, developmentMode)
  const detail = invalid.map((issue) => `${issue.id}: ${issue.reason}`).join('; ')
  return fail(
    'coworker/config_invalid',
    detail
      ? `teammate address is invalid (${detail}); use HTTPS, a LAN/loopback address, or enable "allow plaintext HTTP" for this teammate`
      : 'one or more teammate entries are invalid or duplicated (check id and connection mode)',
    { invalid },
  )
}

function roomIdOfChannel(channelId: string): string {
  return channelId.startsWith('room:') ? channelId.slice('room:'.length) : channelId
}

/** Archived rooms from the durable cache, shaped like server room records. */
function archivedRoomRows(
  deps: RpcDependencies,
  coworkerId: string,
): Array<Record<string, unknown>> {
  if (!deps.clientStore) return []
  try {
    return deps.clientStore.listArchivedChannels(coworkerId).map((channel) => {
      const roomId = roomIdOfChannel(channel.channelId)
      return {
        ...channel.room,
        id: roomId,
        name: str(channel.room['name']) || channel.label || roomId,
        kind: str(channel.room['kind']) || channel.kind || 'group',
        archivedReason: channel.archivedReason,
        archived_reason: channel.archivedReason,
        archivedAt: channel.archivedAt,
      }
    })
  } catch {
    return []
  }
}

/** Merge server rooms with archived local rooms, preferring the server copy. */
function mergeRooms(
  primary: readonly unknown[],
  archived: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  for (const raw of primary) {
    const room = record(raw)
    const id = str(room['id'])
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(room)
  }
  for (const room of archived) {
    const id = str(room['id'])
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(room)
  }
  return out
}

function dedupeChannels(channels: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const seen = new Set<string>()
  return channels.filter((channel) => {
    const id = str(channel['id'])
    if (!id || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

async function baseline(deps: RpcDependencies): Promise<Record<string, unknown>> {
  const coworkers = deps.pool.list()
  const details = await Promise.all(
    coworkers.map(async (coworker) => {
      const archivedRooms = archivedRoomRows(deps, coworker.id)
      if (!coworker.online) {
        const rooms = mergeRooms(deps.hub.rooms(coworker.id), archivedRooms)
        const channels = dedupeChannels([
          mainChannel(deps, coworker.id),
          ...rooms.map((rawRoom) => roomChannel(deps, coworker.id, rawRoom)),
          ...extraChannels(deps, coworker.id),
        ])
        return {
          coworkerId: coworker.id,
          channels,
          messages: messagesFor(
            deps,
            coworker.id,
            channels.map((channel) => String(channel.id)),
          ),
          rooms,
          archivedRooms,
          attention: deps.hub.attention(coworker.id) ?? null,
        }
      }
      const [sprites, remoteRooms, attention] = await Promise.all([
        deps.pool.sprites(coworker.id).catch(() => []),
        deps.pool.listRooms(coworker.id).catch(() => [...deps.hub.rooms(coworker.id)]),
        deps.pool.attention(coworker.id).catch(() => null),
        deps.pool.refreshIdentity(coworker.id).catch(() => null),
      ])
      const rooms = mergeRooms(remoteRooms, archivedRooms)
      const channels = dedupeChannels([
        mainChannel(deps, coworker.id),
        ...sprites.map((sprite) => spriteChannel(deps, coworker.id, sprite)),
        ...rooms.map((rawRoom) => roomChannel(deps, coworker.id, rawRoom)),
        ...extraChannels(deps, coworker.id),
      ])
      return {
        coworkerId: coworker.id,
        channels,
        messages: messagesFor(
          deps,
          coworker.id,
          channels.map((channel) => String(channel.id)),
        ),
        rooms,
        archivedRooms,
        attention,
      }
    }),
  )
  const [capabilities, models] = await Promise.all([
    deps.orchestrator.capabilities().catch(() => ({ presets: [], subagents: [] })),
    deps.pool.listDshModels().catch(() => ({ defaultModel: null, providers: [] })),
  ])
  return {
    config: configForRpc(deps.getConfig()),
    coworkers: coworkers.map((coworker) => ({
      ...coworker,
      tokenConfigured: deps.tokenConfigured(coworker.id),
      adminTokenConfigured: deps.adminTokenConfigured(coworker.id),
    })),
    details,
    hub: deps.hub.baseline(),
    humanIdentity: humanIdentityInfo(deps),
    capabilities,
    models,
    stickers: deps.stickerStore?.list() ?? [],
    cacheStats: deps.mediaCache?.stats() ?? { fileCount: 0, totalBytes: 0 },
    generatedAt: new Date().toISOString(),
  }
}

/** User-defined remark for one `coworker::channel` key, or `undefined`. */
function aliasFor(
  deps: RpcDependencies,
  coworkerId: string,
  channelId: string,
): string | undefined {
  const alias = deps.getConfig().channelAliases[`${coworkerId}::${channelId}`]
  const trimmed = alias?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * The main channel never hardcodes a label. An empty `defaultLabel`/`label`
 * tells the Client to localize it as `roles.main` (搭档 / CoWorker).
 */
function mainChannel(deps: RpcDependencies, coworkerId: string): Record<string, unknown> {
  const info = deps.pool.identityInfo(coworkerId)
  const alias = aliasFor(deps, coworkerId, 'main')
  return {
    id: 'main',
    kind: 'main',
    ...(info.identityName ? { identityName: info.identityName } : {}),
    ...(info.modelName ? { model: info.modelName } : {}),
    defaultLabel: info.identityName || '',
    ...(alias ? { alias } : {}),
    label: alias || info.identityName || '',
  }
}

function spriteChannel(
  deps: RpcDependencies,
  coworkerId: string,
  sprite: Record<string, unknown>,
): Record<string, unknown> {
  const spriteId = str(sprite['id'])
  const channelId = `sprite:${spriteId}`
  const defaultLabel = str(sprite['name']) || spriteId
  const alias = aliasFor(deps, coworkerId, channelId)
  return {
    id: channelId,
    kind: 'sprite',
    defaultLabel,
    ...(alias ? { alias } : {}),
    label: alias || defaultLabel,
    status: str(sprite['status']),
    thinking: sprite['thinking'] === true,
  }
}

function roomChannel(
  deps: RpcDependencies,
  coworkerId: string,
  rawRoom: unknown,
): Record<string, unknown> {
  const room = record(rawRoom)
  const roomId = str(room['id'])
  const channelId = `room:${roomId}`
  const defaultLabel = str(room['name']) || roomId
  const alias = aliasFor(deps, coworkerId, channelId)
  return {
    id: channelId,
    kind: 'room',
    defaultLabel,
    ...(alias ? { alias } : {}),
    label: alias || defaultLabel,
    members: Array.isArray(room['members']) ? room['members'] : [],
    defaultUnmentionedPolicy: str(
      room['default_unmentioned_policy'] ?? room['defaultUnmentionedPolicy'],
    ),
  }
}

/**
 * Direct channels that are neither `main` nor a sprite: bubbles, bridged DSH
 * sessions, and any other conversation id a teammate addressed.
 *
 * The directory comes from the durable cache as well as the unread counters.
 * A direct chat with no unread still exists after a restart; deriving the list
 * from unread alone used to hide its transcript until a new message arrived.
 */
function extraChannels(deps: RpcDependencies, coworkerId: string): Array<Record<string, unknown>> {
  const known = new Set(['main'])
  for (const room of deps.hub.rooms(coworkerId)) known.add(`room:${room.id}`)
  const keys: string[] = [...Object.keys(deps.hub.unreadByChannel(coworkerId))]
  try {
    for (const channel of deps.clientStore?.listMessageChannels(coworkerId) ?? []) {
      keys.push(channel.channelId)
    }
  } catch {
    // A cache read must never break the baseline.
  }
  const out: Array<Record<string, unknown>> = []
  for (const key of keys) {
    // Sprites are listed from the teammate's live directory; rooms and the
    // main line already have their own entries.
    if (!key || known.has(key) || key.startsWith('room:') || key.startsWith('sprite:')) continue
    known.add(key)
    const alias = aliasFor(deps, coworkerId, key)
    out.push({
      id: key,
      kind: 'dm',
      defaultLabel: key,
      ...(alias ? { alias } : {}),
      label: alias || key,
    })
  }
  return out
}

function messagesFor(
  deps: RpcDependencies,
  coworkerId: string,
  channelIds: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const channelId of channelIds) {
    if (channelId.startsWith('room:')) {
      out[channelId] = deps.hub.roomMessages(coworkerId, channelId.slice('room:'.length))
    } else {
      out[channelId] = deps.hub.messages(coworkerId, channelId)
    }
  }
  return out
}

function roomMessageSummary(raw: Record<string, unknown>): Record<string, unknown> {
  const speakerKind = str(raw['speaker_kind'])
  return {
    id: str(raw['message_id']) || `${str(raw['seq'])}`,
    actor: speakerKind === 'sprite' ? str(raw['speaker_id']) : speakerKind || 'main',
    actorName: str(raw['speaker_name']) || str(raw['speaker_id']),
    text: str(raw['content']),
    timestamp: str(raw['created_at']),
    fromUser: speakerKind === 'user',
    mentions: Array.isArray(raw['mentions']) ? raw['mentions'] : [],
    attachments: Array.isArray(raw['attachments']) ? raw['attachments'] : [],
    seq: Number(raw['seq'] ?? 0) || 0,
    ...(str(raw['event_id']) ? { eventId: str(raw['event_id']) } : {}),
    replyToId: typeof raw['reply_to_id'] === 'string' ? raw['reply_to_id'] : null,
    threadRootId: typeof raw['thread_root_id'] === 'string' ? raw['thread_root_id'] : null,
    editedAt: typeof raw['edited_at'] === 'string' ? raw['edited_at'] : null,
    editVersion: Number(raw['edit_version'] ?? 0) || 0,
    ...(Array.isArray(raw['edit_history']) ? { editHistory: raw['edit_history'] } : {}),
    recalledAt: typeof raw['recalled_at'] === 'string' ? raw['recalled_at'] : null,
    recalledBy: typeof raw['recalled_by'] === 'string' ? raw['recalled_by'] : null,
    ...(Array.isArray(raw['forwarded_items']) ? { forwardedItems: raw['forwarded_items'] } : {}),
    ...(raw['reactions'] && typeof raw['reactions'] === 'object'
      ? { reactions: raw['reactions'] }
      : {}),
    ...(Number(raw['thread_reply_count'] ?? 0) > 0
      ? { threadReplyCount: Number(raw['thread_reply_count']) }
      : {}),
    threadLatestAt: typeof raw['thread_latest_at'] === 'string' ? raw['thread_latest_at'] : null,
    threadLatestSpeaker:
      typeof raw['thread_latest_speaker'] === 'string' ? raw['thread_latest_speaker'] : null,
  }
}

/** Convert one locally cached message into the same transport summary. */
function storedMessageSummary(message: StoredClientMessage): Record<string, unknown> {
  return {
    id: message.messageId,
    actor: message.actor,
    actorName: message.actorName,
    text: message.text,
    timestamp: message.timestamp,
    fromUser: message.fromUser,
    mentions: message.mentions ?? [],
    attachments: message.attachments ?? [],
    seq: message.seq ?? 0,
    ...(message.eventId ? { eventId: message.eventId } : {}),
    replyToId: message.replyToId ?? null,
    threadRootId: message.threadRootId ?? null,
    editedAt: message.editedAt ?? null,
    editVersion: message.editVersion ?? 0,
    ...(message.editHistory && message.editHistory.length > 0
      ? { editHistory: message.editHistory }
      : {}),
    recalledAt: message.recalledAt ?? null,
    recalledBy: message.recalledBy ?? null,
    ...(message.forwardedItems && message.forwardedItems.length > 0
      ? { forwardedItems: message.forwardedItems }
      : {}),
    ...(message.reactions && Object.keys(message.reactions).length > 0
      ? { reactions: message.reactions }
      : {}),
    ...(message.threadReplyCount > 0 ? { threadReplyCount: message.threadReplyCount } : {}),
    threadLatestAt: message.threadLatestAt,
    threadLatestSpeaker: message.threadLatestSpeaker,
  }
}

function mergeMessageSummaries(
  lists: ReadonlyArray<readonly Record<string, unknown>[]>,
): Array<Record<string, unknown>> {
  const merged = new Map<string, Record<string, unknown>>()
  for (const list of lists) {
    for (const message of list) {
      const id = str(message['id'])
      if (id) merged.set(id, message)
    }
  }
  return [...merged.values()].sort((left, right) => {
    const leftTime = Date.parse(str(left['timestamp']))
    const rightTime = Date.parse(str(right['timestamp']))
    const a = Number.isFinite(leftTime) ? leftTime : 0
    const b = Number.isFinite(rightTime) ? rightTime : 0
    if (a !== b) return a - b
    return Number(left['seq'] ?? 0) - Number(right['seq'] ?? 0)
  })
}

/** Router-safe media URL emitted to the Client and used by the Host route. */
function mediaUrl(coworkerId: string, roomId: string, attachmentId: string): string {
  return `/coworker/media/${encodeURIComponent(coworkerId)}/${encodeURIComponent(
    roomId,
  )}/${encodeURIComponent(attachmentId)}`
}

/** Whether a room is a read-only local archive (left or kicked). */
function isRoomArchived(deps: RpcDependencies, coworkerId: string, roomId: string): boolean {
  try {
    return deps.clientStore?.isArchived(coworkerId, `room:${roomId}`) === true
  } catch {
    return false
  }
}

/**
 * Public human identity, or `null` while the store has not initialized.
 * Never throws into the baseline snapshot.
 */
function humanIdentityInfo(deps: RpcDependencies): Record<string, unknown> | null {
  try {
    const info = deps.humanIdentity?.getPublicInfo()
    return info ? { ...info } : null
  } catch {
    return null
  }
}

/** Accept `all`, `none`, or an explicit sprite-id list from the Client. */
function exposedSpritesOf(value: unknown): 'all' | 'none' | string[] | undefined {
  if (value === 'all' || value === 'none') return value
  if (Array.isArray(value)) return value.map((item) => String(item))
  return undefined
}

interface PeerOverviewRow {
  coworkerId: string
  displayName: string
  online: boolean
  nodeId: string | null
  supported: boolean
  adminAuthorized: boolean
  settings: Record<string, unknown> | null
  peers: readonly Record<string, unknown>[]
  invites: readonly Record<string, unknown>[]
  sprites: readonly Record<string, unknown>[]
}

/**
 * Per-teammate peer roster, room federation modes, and pending invites.
 *
 * The bridge refreshes its cache first; a server without an admin token still
 * contributes a node id and communication-auth invites.
 */
async function peersOverview(deps: RpcDependencies): Promise<Record<string, unknown>> {
  const bridge = deps.crossNodeBridge
  if (!bridge) {
    return { coworkers: [], roomFederation: {}, pendingInvites: [] }
  }
  await bridge.refreshPeersCache()
  const list = deps.pool.list()
  const coworkers: PeerOverviewRow[] = await Promise.all(
    list.map(async (coworker) => {
      const overview = bridge.cachedOverview(coworker.id)
      const sprites = coworker.online ? await deps.pool.sprites(coworker.id).catch(() => []) : []
      return {
        coworkerId: coworker.id,
        displayName: coworker.displayName,
        online: coworker.online,
        nodeId: coworker.nodeId ?? overview?.node_id ?? null,
        supported: overview?.supported ?? false,
        adminAuthorized: overview?.adminAuthorized ?? false,
        settings: overview?.settings ? { ...overview.settings } : null,
        peers: (overview?.peers ?? []).map((peer) => ({ ...peer })),
        invites: (overview?.invites ?? []).map((invite) => ({ ...invite })),
        sprites,
      }
    }),
  )
  const roomFederation: Record<string, RoomFederationStatus> = {}
  for (const coworker of list) {
    if (!coworker.online) continue
    if (deps.hub.rooms(coworker.id).length === 0) {
      await deps.pool
        .listRooms(coworker.id)
        .then((rooms) => deps.hub.ingestRooms(coworker.id, rooms))
        .catch(() => undefined)
    }
    for (const room of deps.hub.rooms(coworker.id)) {
      if (room.archivedReason) continue
      roomFederation[`${coworker.id}::room:${room.id}`] = bridge.roomFederationStatus(
        coworker.id,
        room,
      )
    }
  }
  const pendingInvites: Array<Record<string, unknown>> = []
  for (const row of coworkers) {
    for (const invite of row.invites) {
      const status = str(record(invite)['status'])
      if (status && status !== 'pending') continue
      pendingInvites.push({
        coworkerId: row.coworkerId,
        coworkerName: row.displayName,
        invite,
      })
    }
  }
  // Third-party peers await explicit human consent; this surface never
  // auto-trusts anyone. A legacy teammate reports `supported: false` quietly.
  const pendingMigrationRequests: Array<Record<string, unknown>> = []
  for (const row of coworkers) {
    if (!row.online) continue
    // A partial pool mock (or an older composition) may not expose the method;
    // the overview must still answer with everything else.
    const listRequests =
      typeof deps.pool.listMigrationRequests === 'function'
        ? deps.pool.listMigrationRequests.bind(deps.pool)
        : null
    const result = listRequests
      ? await listRequests(row.coworkerId)
      : { supported: false, requests: [] as Record<string, unknown>[] }
    for (const request of result.requests) {
      if (str(request['status']) !== 'pending') continue
      pendingMigrationRequests.push({
        coworkerId: row.coworkerId,
        coworkerName: row.displayName,
        request,
      })
    }
  }
  return { coworkers, roomFederation, pendingInvites, pendingMigrationRequests }
}

interface MessageSearchQuery {
  q?: string
  speakerId?: string
  hasAttachments?: boolean
  limit?: number
}

/** Read a search query shared by the room and direct-chat routes. */
function messageSearchQuery(payload: Record<string, unknown>): MessageSearchQuery {
  const query: MessageSearchQuery = {}
  if (payload['q'] !== undefined) query.q = str(payload['q'])
  const speaker = str(payload['speakerId'] ?? payload['speaker_id']).trim()
  if (speaker) query.speakerId = speaker
  if (payload['hasAttachments'] !== undefined || payload['has_attachments'] !== undefined) {
    query.hasAttachments = payload['hasAttachments'] === true || payload['has_attachments'] === true
  }
  if (Number.isFinite(Number(payload['limit']))) query.limit = Number(payload['limit'])
  return query
}

/** Unique, non-empty migration room ids from either spelling. */
function migrationRoomIds(payload: Record<string, unknown>, key: string): string[] {
  const raw = payload[key] ?? payload[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)]
  if (!Array.isArray(raw)) return []
  return [
    ...new Set(
      raw
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
}

/** Parse the Client's before/after endpoint table. */
function migrationMappings(payload: Record<string, unknown>): Array<{ from: string; to: string }> {
  const raw = payload['addressMappings'] ?? payload['address_mappings']
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const entry = record(item)
      return { from: str(entry['from']).trim(), to: str(entry['to']).trim() }
    })
    .filter((mapping) => mapping.from && mapping.to)
}

/** Optional `{ roomId: newRoomId }` override table. */
function migrationNewRoomIds(payload: Record<string, unknown>): Record<string, string> | undefined {
  const raw = record(payload['newRoomIds'] ?? payload['new_room_ids'])
  const out: Record<string, string> = {}
  for (const [roomId, value] of Object.entries(raw)) {
    const next = str(value).trim()
    if (roomId.trim() && next) out[roomId.trim()] = next
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Search one room: the teammate's persisted index merged with the local cache.
 *
 * An archived room is read-only locally, so its remote index is not queried.
 */
async function searchRoomChannel(
  deps: RpcDependencies,
  coworkerId: string,
  roomId: string,
  query: MessageSearchQuery,
): Promise<Array<Record<string, unknown>>> {
  const local =
    deps.clientStore
      ?.searchMessages(coworkerId, `room:${roomId}`, query)
      .map(storedMessageSummary) ?? []
  let remote: Array<Record<string, unknown>> = []
  if (!isRoomArchived(deps, coworkerId, roomId)) {
    remote = await deps.pool
      .searchRoomMessages(coworkerId, roomId, query)
      .then((list) => list.map(roomMessageSummary))
      .catch(() => [])
  }
  return mergeMessageSummaries([remote, local])
}

/** Extract a filename from a `Content-Disposition` header (RFC 5987 first). */
function filenameFromDisposition(value: string | null): string {
  if (!value) return ''
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)
  if (extended?.[1]) {
    try {
      return decodeURIComponent(extended[1].trim())
    } catch {
      return extended[1].trim()
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"/i.exec(value) ?? /filename\s*=\s*([^;]+)/i.exec(value)
  return plain?.[1]?.trim() ?? ''
}

/** Complete Client ↔ Host RPC surface mounted at `/coworker`. */
export function createRpcHandler(deps: RpcDependencies): RpcHandler {
  return async (endpoint, payloadValue, signal): Promise<RpcResult> => {
    const payload = record(payloadValue)
    try {
      await deps.refreshSecrets?.()
      switch (endpoint) {
        case 'baseline':
          return ok(await baseline(deps))
        case 'identity.info': {
          const store = deps.humanIdentity
          if (!store) {
            return fail('coworker/identity_unavailable', 'the human identity store is unavailable')
          }
          try {
            return ok(store.getPublicInfo())
          } catch {
            try {
              return ok(await store.initialize())
            } catch (error) {
              return fail(
                'coworker/identity_invalid',
                error instanceof Error ? error.message : String(error),
              )
            }
          }
        }
        case 'identity.export': {
          const store = deps.humanIdentity
          if (!store) {
            return fail('coworker/identity_unavailable', 'the human identity store is unavailable')
          }
          const passphrase = str(payload['passphrase'])
          if (!passphrase) {
            return fail('coworker/identity_invalid', 'passphrase is required')
          }
          try {
            return ok(await store.exportEncrypted(passphrase))
          } catch (error) {
            return fail(
              'coworker/identity_invalid',
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        case 'identity.import': {
          const store = deps.humanIdentity
          if (!store) {
            return fail('coworker/identity_unavailable', 'the human identity store is unavailable')
          }
          const bundle = str(payload['bundle']).trim()
          const passphrase = str(payload['passphrase'])
          if (!bundle) return fail('coworker/identity_invalid', 'bundle is required')
          if (!passphrase) {
            return fail('coworker/identity_invalid', 'passphrase is required')
          }
          try {
            return ok(await store.importEncrypted(bundle, passphrase))
          } catch (error) {
            return fail(
              'coworker/identity_invalid',
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        case 'coworkers.list':
          return ok({
            coworkers: deps.pool.list().map((coworker) => ({
              ...coworker,
              tokenConfigured: deps.tokenConfigured(coworker.id),
              adminTokenConfigured: deps.adminTokenConfigured(coworker.id),
            })),
          })
        case 'coworkers.status': {
          const id = connectionFor(deps, payload)
          return ok(deps.pool.statusOf(id))
        }
        case 'coworkers.credentials': {
          const id = connectionFor(deps, payload)
          const credentials = deps.pool.credentialsFor(id)
          if (!credentials) {
            return fail('coworker/not_found', `unknown coworker ${id}`, { coworkerId: id })
          }
          return ok(credentials)
        }
        case 'coworkers.connect': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.connect(id))
        }
        case 'coworkers.reconnect': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.reconnect(id))
        }
        case 'coworkers.disconnect': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.stop(id))
        }
        case 'coworkers.diagnose': {
          const id = connectionFor(deps, payload)
          return ok({
            transport: await deps.pool.diagnose(id),
            local: deps.pool.localDiagnose(id),
            status: deps.pool.statusOf(id),
          })
        }
        case 'coworkers.upsert': {
          const rawCoworkers = coworkerListFrom(payload['coworkers'])
          const current = configForRpc(deps.getConfig())
          const next = {
            ...current,
            coworkers: withoutSecrets(rawCoworkers),
          }
          const normalized = normalizeConfig(next)
          if (normalized.coworkers.length !== rawCoworkers.length) {
            return configInvalid(rawCoworkers, normalized.developmentMode)
          }
          const previousConfig = deps.getConfig()
          for (const item of normalized.coworkers) {
            const source = rawCoworkers.find(
              (candidate) => str(record(candidate)['id']) === item.id,
            )
            const token = str(record(source)['token'])
            if (token) await deps.saveToken(item.id, token, 'communication')
            const adminToken = str(record(source)['adminToken'] ?? record(source)['admin_token'])
            if (adminToken) await deps.saveToken(item.id, adminToken, 'admin')
          }
          const result = await deps.saveConfig(next)
          await clearRemovedTokens(
            deps,
            previousConfig,
            new Set(normalized.coworkers.map((coworker) => coworker.id)),
          ).catch((error: unknown) => {
            deps.logger?.warn(`could not clear removed teammate tokens: ${String(error)}`)
          })
          return ok({ ...result, config: configForRpc(deps.getConfig()) })
        }
        case 'coworkers.remove': {
          const id = connectionFor(deps, payload)
          await deps.pool.stop(id).catch(() => undefined)
          const current = configForRpc(deps.getConfig())
          const next = {
            ...current,
            coworkers: deps
              .getConfig()
              .coworkers.filter((coworker) => coworker.id !== id)
              .map((coworker) => ({
                ...coworker,
                exposedActors: [...coworker.exposedActors],
              })),
          }
          const result = await deps.saveConfig(next)
          await deps.saveToken(id, '', 'communication').catch((error: unknown) => {
            deps.logger?.warn(`could not clear teammate token: ${String(error)}`)
          })
          await deps.saveToken(id, '', 'admin').catch((error: unknown) => {
            deps.logger?.warn(`could not clear teammate admin token: ${String(error)}`)
          })
          return ok(result)
        }
        case 'local.start': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.startLocal(id))
        }
        case 'local.stop': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.stopLocal(id))
        }
        case 'local.diagnose': {
          const id = connectionFor(deps, payload)
          return ok(deps.pool.localDiagnose(id))
        }
        case 'local.admin': {
          const id = connectionFor(deps, payload)
          const admin = deps.pool.localAdmin(id)
          if (!admin) {
            return fail(
              'coworker/local_not_running',
              'the local teammate is not running yet; start it first',
            )
          }
          return ok(admin)
        }
        case 'models.list':
          return ok(await deps.pool.listDshModels())
        case 'peers.overview':
          return ok(await peersOverview(deps))
        case 'peers.card': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.getPairingBundle(id))
        }
        case 'peers.pairCoworkers': {
          const bridge = deps.crossNodeBridge
          if (!bridge) {
            return fail('coworker/peer_unavailable', 'the cross-node bridge is unavailable')
          }
          const coworkerAId = str(payload['coworkerAId'] ?? payload['coworker_a_id']).trim()
          const coworkerBId = str(payload['coworkerBId'] ?? payload['coworker_b_id']).trim()
          if (!coworkerAId || !coworkerBId) {
            return fail('coworker/peer_required', 'coworkerAId and coworkerBId are required')
          }
          await bridge.pairCoworkers(coworkerAId, coworkerBId)
          return ok(await peersOverview(deps))
        }
        case 'peers.unpairCoworkers': {
          const bridge = deps.crossNodeBridge
          if (!bridge) {
            return fail('coworker/peer_unavailable', 'the cross-node bridge is unavailable')
          }
          const coworkerAId = str(payload['coworkerAId'] ?? payload['coworker_a_id']).trim()
          const coworkerBId = str(payload['coworkerBId'] ?? payload['coworker_b_id']).trim()
          if (!coworkerAId || !coworkerBId) {
            return fail('coworker/peer_required', 'coworkerAId and coworkerBId are required')
          }
          await bridge.unpairCoworkers(coworkerAId, coworkerBId)
          return ok(await peersOverview(deps))
        }
        case 'peers.add': {
          const id = connectionFor(deps, payload)
          const cardOrBundle =
            payload['cardOrBundle'] ??
            payload['card_or_bundle'] ??
            payload['card'] ??
            payload['pairing_bundle'] ??
            payload['bundle']
          if (
            typeof cardOrBundle !== 'string' &&
            (!cardOrBundle || typeof cardOrBundle !== 'object' || Array.isArray(cardOrBundle))
          ) {
            return fail('coworker/peer_card_required', 'cardOrBundle is required')
          }
          const result = await deps.pool.upsertPeer(id, {
            cardOrBundle: cardOrBundle as string | Record<string, unknown>,
            ...(str(payload['displayName'] ?? payload['display_name'])
              ? { displayName: str(payload['displayName'] ?? payload['display_name']) }
              : {}),
            ...(str(payload['authToken'] ?? payload['auth_token'])
              ? { authToken: str(payload['authToken'] ?? payload['auth_token']) }
              : {}),
            ...(exposedSpritesOf(payload['exposedSprites'] ?? payload['exposed_sprites']) !==
            undefined
              ? {
                  exposedSprites: exposedSpritesOf(
                    payload['exposedSprites'] ?? payload['exposed_sprites'],
                  )!,
                }
              : {}),
            ...(typeof payload['allowAutoJoinRooms'] === 'boolean' ||
            typeof payload['allow_auto_join_rooms'] === 'boolean'
              ? {
                  allowAutoJoinRooms:
                    payload['allowAutoJoinRooms'] === true ||
                    payload['allow_auto_join_rooms'] === true,
                }
              : {}),
          })
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('added', [id])
          return ok({ peer: result.peer })
        }
        case 'peers.update': {
          const id = connectionFor(deps, payload)
          const peerNodeId = str(payload['peerNodeId'] ?? payload['peer_node_id']).trim()
          if (!peerNodeId) {
            return fail('coworker/peer_required', 'peerNodeId is required')
          }
          const enabled = typeof payload['enabled'] === 'boolean' ? payload['enabled'] : undefined
          const displayName = str(payload['displayName'] ?? payload['display_name']).trim()
          const exposedSprites = exposedSpritesOf(
            payload['exposedSprites'] ?? payload['exposed_sprites'],
          )
          const allowAutoJoinRooms =
            typeof payload['allowAutoJoinRooms'] === 'boolean' ||
            typeof payload['allow_auto_join_rooms'] === 'boolean'
              ? payload['allowAutoJoinRooms'] === true || payload['allow_auto_join_rooms'] === true
              : undefined
          const authTokenValue = payload['authToken'] ?? payload['auth_token']
          const authToken =
            typeof authTokenValue === 'string' || authTokenValue === null
              ? (authTokenValue as string | null)
              : undefined
          const result = await deps.pool.updatePeer(id, peerNodeId, {
            ...(enabled !== undefined ? { enabled } : {}),
            ...(displayName ? { display_name: displayName } : {}),
            ...(exposedSprites !== undefined ? { exposed_sprites: exposedSprites } : {}),
            ...(allowAutoJoinRooms !== undefined
              ? { allow_auto_join_rooms: allowAutoJoinRooms }
              : {}),
            ...(authToken !== undefined ? { auth_token: authToken } : {}),
          })
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('updated', [id])
          return ok({ peer: result.peer })
        }
        case 'peers.remove': {
          const id = connectionFor(deps, payload)
          const peerNodeId = str(payload['peerNodeId'] ?? payload['peer_node_id']).trim()
          if (!peerNodeId) {
            return fail('coworker/peer_required', 'peerNodeId is required')
          }
          const result = await deps.pool.removePeer(id, peerNodeId)
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('removed', [id])
          return ok({ deleted: true, node_id: result.node_id })
        }
        case 'peers.updateSettings': {
          const id = connectionFor(deps, payload)
          const publicCardEnabled = payload['publicCardEnabled'] ?? payload['public_card_enabled']
          const defaultExposedSprites = exposedSpritesOf(
            payload['defaultExposedSprites'] ?? payload['default_exposed_sprites'],
          )
          const result = await deps.pool.updatePeerSettings(id, {
            ...(typeof publicCardEnabled === 'boolean'
              ? { public_card_enabled: publicCardEnabled }
              : {}),
            ...(defaultExposedSprites !== undefined
              ? { default_exposed_sprites: defaultExposedSprites }
              : {}),
          })
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('settings', [id])
          return ok({ settings: result.settings })
        }
        case 'migration.preflight': {
          const migration = deps.roomMigration
          if (!migration) {
            return fail('coworker/migration_unavailable', 'room migration is unavailable')
          }
          const sourceCoworkerId = str(
            payload['sourceCoworkerId'] ?? payload['source_coworker_id'],
          ).trim()
          const targetCoworkerId = str(
            payload['targetCoworkerId'] ?? payload['target_coworker_id'],
          ).trim()
          const roomIds = migrationRoomIds(payload, 'roomIds')
          if (!sourceCoworkerId || !targetCoworkerId) {
            return fail(
              'coworker/migration_target_required',
              'sourceCoworkerId and targetCoworkerId are required',
            )
          }
          if (roomIds.length === 0) {
            return fail('coworker/migration_room_required', 'at least one room is required')
          }
          return ok(
            await migration.preflightBatch({
              sourceCoworkerId,
              targetCoworkerId,
              roomIds,
              addressMappings: migrationMappings(payload),
              probeReachability:
                payload['probeReachability'] !== false && payload['probe_reachability'] !== false,
            }),
          )
        }
        case 'migration.execute': {
          const migration = deps.roomMigration
          if (!migration) {
            return fail('coworker/migration_unavailable', 'room migration is unavailable')
          }
          const sourceCoworkerId = str(
            payload['sourceCoworkerId'] ?? payload['source_coworker_id'],
          ).trim()
          const targetCoworkerId = str(
            payload['targetCoworkerId'] ?? payload['target_coworker_id'],
          ).trim()
          const roomIds = migrationRoomIds(payload, 'roomIds')
          if (!sourceCoworkerId || !targetCoworkerId) {
            return fail(
              'coworker/migration_target_required',
              'sourceCoworkerId and targetCoworkerId are required',
            )
          }
          if (roomIds.length === 0) {
            return fail('coworker/migration_room_required', 'at least one room is required')
          }
          const newRoomIds = migrationNewRoomIds(payload)
          return ok(
            await migration.executeBatch({
              sourceCoworkerId,
              targetCoworkerId,
              roomIds,
              addressMappings: migrationMappings(payload),
              ...(newRoomIds ? { newRoomIds } : {}),
              ...(str(payload['reason']).trim() ? { reason: str(payload['reason']).trim() } : {}),
            }),
          )
        }
        case 'migration.pairOwned': {
          const migration = deps.roomMigration
          if (!migration) {
            return fail('coworker/migration_unavailable', 'room migration is unavailable')
          }
          const targetCoworkerId = str(
            payload['targetCoworkerId'] ?? payload['target_coworker_id'],
          ).trim()
          if (!targetCoworkerId) {
            return fail('coworker/migration_target_required', 'targetCoworkerId is required')
          }
          const coworkerIds = migrationRoomIds(payload, 'coworkerIds')
          const result = await migration.pairMissingOwnedNodes(targetCoworkerId, coworkerIds)
          await deps.crossNodeBridge?.refreshPeersCache().catch(() => undefined)
          deps.hub.emitPeersUpdated('paired', result.paired)
          return ok(result)
        }
        case 'migration.requestPeerTrust': {
          const migration = deps.roomMigration
          if (!migration) {
            return fail('coworker/migration_unavailable', 'room migration is unavailable')
          }
          const sourceCoworkerId = str(
            payload['sourceCoworkerId'] ?? payload['source_coworker_id'],
          ).trim()
          const targetCoworkerId = str(
            payload['targetCoworkerId'] ?? payload['target_coworker_id'],
          ).trim()
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const peerNodeIds = migrationRoomIds(payload, 'peerNodeIds')
          if (!sourceCoworkerId || !targetCoworkerId) {
            return fail(
              'coworker/migration_target_required',
              'sourceCoworkerId and targetCoworkerId are required',
            )
          }
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (peerNodeIds.length === 0) {
            return fail('coworker/peer_required', 'at least one peerNodeId is required')
          }
          return ok(
            await migration.sendThirdPartyTrustRequests({
              sourceCoworkerId,
              targetCoworkerId,
              roomId,
              peerNodeIds,
              addressMappings: migrationMappings(payload),
              ...(str(payload['requesterName'] ?? payload['requester_name']).trim()
                ? {
                    requesterName: str(
                      payload['requesterName'] ?? payload['requester_name'],
                    ).trim(),
                  }
                : {}),
            }),
          )
        }
        case 'migration.requests.list': {
          const requested = str(payload['coworkerId'] ?? payload['coworker_id']).trim()
          const targets = requested
            ? [requested]
            : deps.pool
                .list()
                .filter((coworker) => coworker.online)
                .map((coworker) => coworker.id)
          const requests: Array<Record<string, unknown>> = []
          for (const id of targets) {
            const status = deps.pool.statusOf(id)
            if (!status) {
              return fail('coworker/not_found', `unknown coworker ${id}`, { coworkerId: id })
            }
            const result = await deps.pool.listMigrationRequests(id).catch(() => ({
              supported: false,
              requests: [],
            }))
            for (const request of result.requests) {
              requests.push({
                coworkerId: id,
                coworkerName: status.displayName,
                request,
                supported: result.supported,
              })
            }
          }
          return ok({ requests })
        }
        case 'migration.requests.accept': {
          const id = connectionFor(deps, payload)
          const requestId = str(payload['requestId'] ?? payload['request_id']).trim()
          if (!requestId) {
            return fail('coworker/migration_request_required', 'requestId is required')
          }
          const result = await deps.pool.acceptMigrationRequest(id, requestId)
          await deps.pool
            .listRooms(id)
            .then((rooms) => deps.hub.ingestRooms(id, rooms))
            .catch(() => undefined)
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('migration_request_accepted', [id])
          return ok(result)
        }
        case 'migration.requests.decline': {
          const id = connectionFor(deps, payload)
          const requestId = str(payload['requestId'] ?? payload['request_id']).trim()
          if (!requestId) {
            return fail('coworker/migration_request_required', 'requestId is required')
          }
          const result = await deps.pool.declineMigrationRequest(id, requestId)
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('migration_request_declined', [id])
          return ok(result)
        }
        case 'invites.list': {
          const requested = str(payload['coworkerId'] ?? payload['coworker_id']).trim()
          const targets = requested
            ? [requested]
            : deps.pool
                .list()
                .filter((coworker) => coworker.online)
                .map((coworker) => coworker.id)
          const invites: Array<Record<string, unknown>> = []
          for (const id of targets) {
            const status = deps.pool.statusOf(id)
            if (!status) {
              return fail('coworker/not_found', `unknown coworker ${id}`, { coworkerId: id })
            }
            const result = await deps.pool.listInvites(id).catch(() => ({
              supported: false,
              invites: [],
            }))
            for (const invite of result.invites) {
              invites.push({
                coworkerId: id,
                coworkerName: status.displayName,
                invite,
              })
            }
          }
          return ok({ invites })
        }
        case 'invites.accept': {
          const id = connectionFor(deps, payload)
          const inviteId = str(payload['inviteId'] ?? payload['invite_id']).trim()
          if (!inviteId) return fail('coworker/invite_required', 'inviteId is required')
          const result = await deps.pool.acceptInvite(id, inviteId)
          await deps.pool
            .listRooms(id)
            .then((rooms) => deps.hub.ingestRooms(id, rooms))
            .catch(() => undefined)
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('invite_accepted', [id])
          return ok({ invite: result.invite })
        }
        case 'invites.decline': {
          const id = connectionFor(deps, payload)
          const inviteId = str(payload['inviteId'] ?? payload['invite_id']).trim()
          if (!inviteId) return fail('coworker/invite_required', 'inviteId is required')
          const result = await deps.pool.declineInvite(id, inviteId)
          await deps.crossNodeBridge?.refreshPeersCache([id]).catch(() => undefined)
          deps.hub.emitPeersUpdated('invite_declined', [id])
          return ok({ invite: result.invite })
        }
        case 'rooms.memberDm': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const targetMemberId = str(
            payload['targetMemberId'] ?? payload['target_member_id'],
          ).trim()
          const content = str(payload['content'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!targetMemberId) {
            return fail('coworker/member_required', 'targetMemberId is required')
          }
          if (!content.trim()) return fail('coworker/content_required', 'content is required')
          return ok(
            await deps.pool.sendRoomMemberDm(id, roomId, {
              targetMemberId,
              content,
              ...(str(payload['senderId'] ?? payload['sender_id'])
                ? { senderId: str(payload['senderId'] ?? payload['sender_id']) }
                : {}),
            }),
          )
        }
        case 'messages.send': {
          const id = connectionFor(deps, payload)
          const text = str(payload['text'] ?? payload['message'])
          if (!text.trim()) return fail('coworker/message_required', 'text is required')
          const channelId = str(payload['channelId'] ?? payload['channel_id'], 'main')
          const attachments = attachmentsFrom(payload['attachments'])
          const message = await deps.pool.sendText(id, {
            text,
            channelId,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(str(payload['quote']) ? { quote: str(payload['quote']) } : {}),
          })
          return ok({ message })
        }
        case 'messages.history': {
          const id = connectionFor(deps, payload)
          const channelId = str(payload['channelId'] ?? payload['channel_id'], 'main')
          const limit = Math.min(Math.max(Number(payload['limit'] ?? 100), 1), 300)
          if (channelId.startsWith('room:')) {
            const roomId = channelId.slice('room:'.length)
            // A chat opens on the newest page; `limit` stays alongside `tail`
            // so an older teammate that ignores `tail` still returns a page.
            const [remote, cached] = await Promise.all([
              deps.pool.roomMessages(id, roomId, { limit, tail: limit }).catch(() => []),
              Promise.resolve(deps.hub.roomMessages(id, roomId, limit)),
            ])
            const merged = new Map<string, Record<string, unknown>>()
            for (const message of remote) {
              const summary = roomMessageSummary(message)
              merged.set(str(summary['id']), summary)
            }
            for (const message of cached) {
              merged.set(message.id, { ...message })
            }
            return ok({ messages: [...merged.values()] })
          }
          // A direct chat has no remote history route: the Host answers from
          // its own cache, in full, so the Client can scroll to the first
          // retained line instead of stopping at the newest page.
          return ok({ messages: deps.hub.fullChannelMessages(id, channelId) })
        }
        case 'messages.search': {
          const id = connectionFor(deps, payload)
          const channelId = str(payload['channelId'] ?? payload['channel_id'], 'main')
          const query = messageSearchQuery(payload)
          if (channelId.startsWith('room:')) {
            const roomId = channelId.slice('room:'.length)
            return ok({ messages: await searchRoomChannel(deps, id, roomId, query) })
          }
          const local =
            deps.clientStore?.searchMessages(id, channelId, query).map(storedMessageSummary) ?? []
          return ok({ messages: local })
        }
        case 'messages.recall': {
          const id = connectionFor(deps, payload)
          const channelId = str(payload['channelId'] ?? payload['channel_id']).trim()
          const messageId = str(payload['messageId'] ?? payload['message_id']).trim()
          if (!channelId) return fail('coworker/channel_required', 'channelId is required')
          if (channelId.startsWith('room:')) {
            return fail('coworker/room_recall', 'use rooms.messages.recall for room messages')
          }
          if (!messageId) return fail('coworker/message_required', 'messageId is required')
          const stored = deps.clientStore?.getMessage(id, channelId, messageId) ?? null
          if (deps.clientStore && !stored) {
            return fail('coworker/message_unknown', 'the message is not in the local cache')
          }
          // A direct chat has no server-side transcript, so the recall only
          // retracts the local copy; the human may only retract their own line.
          if (stored && !stored.fromUser) {
            return fail('coworker/recall_forbidden', 'only your own messages can be recalled')
          }
          const recalledAt = new Date().toISOString()
          const recalledBy = 'user'
          try {
            deps.clientStore?.applyRecall(id, channelId, messageId, { recalledAt, recalledBy })
          } catch (error) {
            return fail(
              'coworker/recall_failed',
              error instanceof Error ? error.message : String(error),
            )
          }
          deps.hub.applyLocalRecall(id, channelId, messageId, recalledAt, recalledBy)
          return ok({
            message: {
              id: messageId,
              channelId,
              text: '',
              attachments: [],
              fromUser: true,
              recalledAt,
              recalledBy,
            },
          })
        }
        case 'messages.markRead': {
          const id = connectionFor(deps, payload)
          const channelId = str(payload['channelId'] ?? payload['channel_id'], 'main')
          if (payload['all'] === true) deps.hub.markAllRead(id)
          else deps.hub.markRead(id, channelId)
          return ok({ unread: deps.hub.unreadByChannel(id), total: deps.hub.unreadFor(id) })
        }
        case 'rooms.list': {
          const id = connectionFor(deps, payload)
          const rooms = await deps.pool.listRooms(id).catch(() => deps.hub.rooms(id))
          deps.hub.ingestRooms(id, rooms)
          return ok({ rooms })
        }
        case 'rooms.create': {
          const id = connectionFor(deps, payload)
          const name = str(payload['name']).trim()
          if (!name) return fail('coworker/room_name_required', 'name is required')
          const kindRaw = str(payload['kind'])
          const kind =
            kindRaw === 'channel' || kindRaw === 'space' || kindRaw === 'group'
              ? kindRaw
              : undefined
          const room = await deps.pool.createRoom(id, {
            name,
            ...(str(payload['description']) ? { description: str(payload['description']) } : {}),
            ...(Array.isArray(payload['members'])
              ? {
                  members: payload['members'].filter(
                    (member) => member && typeof member === 'object',
                  ) as Array<Record<string, unknown>>,
                }
              : {}),
            ...(str(payload['defaultUnmentionedPolicy']) === 'member_modes'
              ? { defaultUnmentionedPolicy: 'member_modes' as const }
              : {}),
            ...(Number.isFinite(Number(payload['maxAutoHops']))
              ? { maxAutoHops: Number(payload['maxAutoHops']) }
              : {}),
            ...(kind ? { kind } : {}),
            ...(payload['spaceId'] !== undefined || payload['space_id'] !== undefined
              ? {
                  spaceId: str(payload['spaceId'] ?? payload['space_id']).trim() || null,
                }
              : {}),
            ...(Array.isArray(payload['childRoomIds'] ?? payload['child_room_ids'])
              ? {
                  childRoomIds: (
                    (payload['childRoomIds'] ?? payload['child_room_ids']) as unknown[]
                  ).map(String),
                }
              : {}),
            ...(str(payload['channelPostPolicy'] ?? payload['channel_post_policy']) ===
            'admins_only'
              ? { channelPostPolicy: 'admins_only' as const }
              : str(payload['channelPostPolicy'] ?? payload['channel_post_policy']) === 'all'
                ? { channelPostPolicy: 'all' as const }
                : {}),
            ...(typeof payload['allowComments'] === 'boolean'
              ? { allowComments: payload['allowComments'] }
              : typeof payload['allow_comments'] === 'boolean'
                ? { allowComments: payload['allow_comments'] }
                : {}),
            ...(typeof payload['allowMemberDm'] === 'boolean'
              ? { allowMemberDm: payload['allowMemberDm'] }
              : typeof payload['allow_member_dm'] === 'boolean'
                ? { allowMemberDm: payload['allow_member_dm'] }
                : {}),
            ...(typeof payload['readReceiptsEnabled'] === 'boolean'
              ? { readReceiptsEnabled: payload['readReceiptsEnabled'] }
              : typeof payload['read_receipts_enabled'] === 'boolean'
                ? { readReceiptsEnabled: payload['read_receipts_enabled'] }
                : {}),
            ...(str(payload['analyticsVisibility'] ?? payload['analytics_visibility']) === 'admins'
              ? { analyticsVisibility: 'admins' as const }
              : {}),
          })
          return ok({ room })
        }
        case 'rooms.update': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const patch = record(payload['patch'])
          const room = await deps.pool.updateRoom(id, roomId, patch)
          return ok({ room })
        }
        case 'rooms.messages': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const messages = await deps.pool.roomMessages(id, roomId, {
            ...(Number.isFinite(Number(payload['afterSeq']))
              ? { afterSeq: Number(payload['afterSeq']) }
              : {}),
            ...(Number.isFinite(Number(payload['limit']))
              ? { limit: Number(payload['limit']) }
              : {}),
          })
          return ok({ messages: messages.map(roomMessageSummary) })
        }
        case 'rooms.delete': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          return ok(await deps.pool.deleteRoom(id, roomId))
        }
        case 'rooms.send': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id'])
          const text = str(payload['text'] ?? payload['message'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const attachments = attachmentsFrom(payload['attachments'], { references: true })
          // A room post may carry files alone; the server accepts empty content
          // as long as something was said or attached.
          if (!text.trim() && attachments.length === 0) {
            return fail('coworker/message_required', 'text or attachments are required')
          }
          const mentions = Array.isArray(payload['mentions'])
            ? payload['mentions'].map((item) => String(item))
            : []
          const result = await deps.pool.sendRoomMessage(id, roomId, {
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(mentions.length > 0 ? { mentions } : {}),
            ...(str(payload['replyToId'] ?? payload['reply_to_id'])
              ? { replyToId: str(payload['replyToId'] ?? payload['reply_to_id']) }
              : {}),
            ...(str(payload['threadRootId'] ?? payload['thread_root_id'])
              ? { threadRootId: str(payload['threadRootId'] ?? payload['thread_root_id']) }
              : {}),
            ...(Array.isArray(payload['forwardedItems'] ?? payload['forwarded_items'])
              ? {
                  forwardedItems: (
                    (payload['forwardedItems'] ?? payload['forwarded_items']) as unknown[]
                  )
                    .filter(
                      (item): item is Record<string, unknown> =>
                        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
                    )
                    .map((item) => ({ ...item })),
                }
              : {}),
          })
          return ok(result)
        }
        case 'rooms.nudge': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id'])
          const memberIds = Array.isArray(payload['memberIds'])
            ? payload['memberIds'].map((item) => String(item))
            : []
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (memberIds.length === 0) {
            return fail('coworker/mentions_required', 'memberIds is required')
          }
          const note = str(payload['note'], 'Please review the unread messages.')
          const result = await deps.pool.sendRoomMessage(id, roomId, {
            text: note,
            mentions: memberIds,
          })
          return ok(result)
        }
        case 'rooms.invite': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const member = record(payload['member'])
          if (Object.keys(member).length === 0) {
            return fail('coworker/member_required', 'member is required')
          }
          const historyMode = str(payload['historyMode'] ?? payload['history_mode'])
          const result = await deps.pool.inviteRoomMember(id, roomId, {
            member,
            ...(historyMode === 'recent_20' ||
            historyMode === 'all' ||
            historyMode === 'since_joined'
              ? { historyMode }
              : {}),
          })
          return ok({
            room: record(result['room'] ?? result),
          })
        }
        case 'rooms.kick': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const memberId = str(payload['memberId'] ?? payload['member_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!memberId) return fail('coworker/member_required', 'memberId is required')
          const result = await deps.pool.kickRoomMember(id, roomId, memberId)
          return ok({ room: record(result['room'] ?? result) })
        }
        case 'rooms.leave': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const result = await deps.pool.leaveRoom(id, roomId)
          return ok({
            room: record(result['room'] ?? result),
            archived: true,
            archivedReason: 'left',
          })
        }
        case 'rooms.setRole': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const memberId = str(payload['memberId'] ?? payload['member_id']).trim()
          const role = str(payload['role'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!memberId) return fail('coworker/member_required', 'memberId is required')
          if (role !== 'admin' && role !== 'member') {
            return fail('coworker/role_invalid', 'role must be admin or member')
          }
          const result = await deps.pool.setRoomMemberRole(id, roomId, memberId, role)
          return ok({ room: record(result['room'] ?? result) })
        }
        case 'rooms.transferOwner': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const target = str(payload['targetMemberId'] ?? payload['target_member_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!target) return fail('coworker/member_required', 'targetMemberId is required')
          const result = await deps.pool.transferRoomOwner(id, roomId, target)
          return ok({ room: record(result['room'] ?? result) })
        }
        case 'rooms.announcement.set': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const content = str(payload['content'])
          if (!content.trim()) return fail('coworker/content_required', 'content is required')
          const result = await deps.pool.setRoomAnnouncement(id, roomId, {
            content,
            mentionAll: payload['mentionAll'] === true || payload['mention_all'] === true,
          })
          const room = record(result['room'] ?? result)
          return ok({ room, announcement: room['announcement'] ?? null })
        }
        case 'rooms.announcement.clear': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const result = await deps.pool.clearRoomAnnouncement(id, roomId)
          return ok({ room: record(result['room'] ?? result), announcement: null })
        }
        case 'rooms.board.list': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const board = await deps.pool.listRoomBoard(id, roomId)
          return ok({ board })
        }
        case 'rooms.board.upsert': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          const item = record(payload['item'] ?? payload)
          const title = str(item['title']).trim()
          if (!title) return fail('coworker/board_title_required', 'title is required')
          const statusRaw = item['status']
          const status =
            statusRaw === 'todo' || statusRaw === 'in_progress' || statusRaw === 'done'
              ? statusRaw
              : statusRaw === null
                ? null
                : undefined
          const board = await deps.pool.upsertRoomBoardItem(id, roomId, {
            ...(str(item['id']) ? { id: str(item['id']) } : {}),
            title,
            ...(item['content'] !== undefined ? { content: str(item['content']) } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(str(item['assigneeId'] ?? item['assignee_id'])
              ? { assigneeId: str(item['assigneeId'] ?? item['assignee_id']) }
              : {}),
            ...(str(item['pinnedMessageId'] ?? item['pinned_message_id'])
              ? {
                  pinnedMessageId: str(item['pinnedMessageId'] ?? item['pinned_message_id']),
                }
              : {}),
          })
          return ok({ board })
        }
        case 'rooms.board.delete': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const itemId = str(payload['itemId'] ?? payload['item_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!itemId) return fail('coworker/board_item_required', 'itemId is required')
          const board = await deps.pool.deleteRoomBoardItem(id, roomId, itemId)
          return ok({ board })
        }
        case 'rooms.messages.edit': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const messageId = str(payload['messageId'] ?? payload['message_id']).trim()
          const content = str(payload['content'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!messageId) return fail('coworker/message_required', 'messageId is required')
          if (!content.trim()) return fail('coworker/content_required', 'content is required')
          const result = await deps.pool.editRoomMessage(id, roomId, messageId, content)
          deps.hub.applyRoomMessageAction(id, 'edited', {
            room: result['room'],
            message: result['message'],
          })
          return ok({
            room: record(result['room']),
            message: roomMessageSummary(record(result['message'])),
          })
        }
        case 'rooms.messages.recall': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const messageId = str(payload['messageId'] ?? payload['message_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!messageId) return fail('coworker/message_required', 'messageId is required')
          const result = await deps.pool.recallRoomMessage(id, roomId, messageId)
          deps.hub.applyRoomMessageAction(id, 'recalled', {
            room: result['room'],
            message: result['message'],
          })
          return ok({
            room: record(result['room']),
            message: roomMessageSummary(record(result['message'])),
          })
        }
        case 'rooms.messages.react': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const messageId = str(payload['messageId'] ?? payload['message_id']).trim()
          const emoji = str(payload['emoji']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!messageId) return fail('coworker/message_required', 'messageId is required')
          if (!emoji) return fail('coworker/emoji_required', 'emoji is required')
          const modeRaw = str(payload['mode'], 'toggle')
          const mode = modeRaw === 'add' || modeRaw === 'remove' ? modeRaw : 'toggle'
          const result = await deps.pool.toggleRoomReaction(id, roomId, messageId, emoji, mode)
          deps.hub.applyRoomMessageAction(id, 'reaction', {
            room: result['room'],
            message: result['message'],
            emoji: result['emoji'] ?? emoji,
            actor_id: result['actor_id'] ?? 'user',
            added: result['added'],
          })
          return ok({
            room: record(result['room']),
            message: roomMessageSummary(record(result['message'])),
            emoji: str(result['emoji'], emoji),
            actorId: str(result['actor_id'], 'user'),
            added: result['added'] === true,
          })
        }
        case 'rooms.messages.forward': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const sourceRoomId = str(payload['sourceRoomId'] ?? payload['source_room_id']).trim()
          const messageIds = Array.isArray(payload['messageIds'] ?? payload['message_ids'])
            ? ((payload['messageIds'] ?? payload['message_ids']) as unknown[]).map(String)
            : []
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!sourceRoomId) return fail('coworker/room_required', 'sourceRoomId is required')
          if (messageIds.length === 0) {
            return fail('coworker/messages_required', 'messageIds is required')
          }
          const result = await deps.pool.forwardRoomMessages(id, roomId, {
            sourceRoomId,
            messageIds,
            ...(str(payload['note']) ? { note: str(payload['note']) } : {}),
          })
          return ok({
            room: record(result['room']),
            message: roomMessageSummary(record(result['message'])),
            forwardedCount: Number(result['forwarded_count'] ?? messageIds.length),
          })
        }
        case 'rooms.messages.search': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          return ok({
            messages: await searchRoomChannel(deps, id, roomId, messageSearchQuery(payload)),
          })
        }
        case 'rooms.messages.thread': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const threadRootId = str(payload['threadRootId'] ?? payload['thread_root_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!threadRootId) {
            return fail('coworker/thread_required', 'threadRootId is required')
          }
          const limit = Math.min(Math.max(Number(payload['limit'] ?? 100), 1), 500)
          const local =
            deps.clientStore
              ?.listMessages(id, `room:${roomId}`, {
                threadRootId,
                limit,
              })
              .map(storedMessageSummary) ?? []
          let remote: Array<Record<string, unknown>> = []
          if (!isRoomArchived(deps, id, roomId)) {
            remote = await deps.pool
              .roomThreadMessages(id, roomId, threadRootId, limit)
              .then((list) => list.map(roomMessageSummary))
              .catch(() => [])
          }
          return ok({ messages: mergeMessageSummaries([remote, local]) })
        }
        case 'rooms.readReceipts': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (isRoomArchived(deps, id, roomId)) {
            return ok({ enabled: false, cursors: [], archived: true })
          }
          const result = await deps.pool.getRoomReadReceipts(id, roomId)
          return ok(result)
        }
        case 'rooms.markReadSeq': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (isRoomArchived(deps, id, roomId)) {
            return ok({ enabled: false, skipped: 'archived' })
          }
          const upToSeq = Number(payload['upToSeq'] ?? payload['up_to_seq'])
          return ok(
            await deps.pool.markRoomRead(
              id,
              roomId,
              Number.isFinite(upToSeq) ? Math.trunc(upToSeq) : undefined,
            ),
          )
        }
        case 'rooms.typing': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (isRoomArchived(deps, id, roomId)) return ok({ active: false, skipped: 'archived' })
          return ok(await deps.pool.sendRoomTyping(id, roomId, payload['active'] !== false))
        }
        case 'rooms.operations': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (isRoomArchived(deps, id, roomId)) {
            return ok({ protocol_version: 0, operations: [], archived: true })
          }
          return ok(await deps.pool.getRoomOperations(id, roomId))
        }
        case 'rooms.attachments.upload': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const filename = str(payload['filename']).trim()
          const dataBase64 = str(payload['dataBase64'] ?? payload['data_base64'])
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!filename) return fail('coworker/filename_required', 'filename is required')
          if (!dataBase64) return fail('coworker/data_required', 'dataBase64 is required')
          const data = Buffer.from(dataBase64, 'base64')
          if (data.byteLength === 0) {
            return fail('coworker/data_required', 'dataBase64 is empty')
          }
          const result = await deps.pool.uploadRoomAttachment(id, roomId, {
            filename,
            mediaType: str(
              payload['mediaType'] ?? payload['media_type'],
              'application/octet-stream',
            ),
            data,
            ...(str(payload['kind']) ? { kind: str(payload['kind']) } : {}),
          })
          if (!result.supported) {
            return ok({ supported: false, reason: result.reason ?? '' })
          }
          return ok({ supported: true, attachment: result.attachment ?? {} })
        }
        case 'rooms.attachments.download': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          const attachmentId = str(payload['attachmentId'] ?? payload['attachment_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (!attachmentId) {
            return fail('coworker/attachment_required', 'attachmentId is required')
          }
          const cache = deps.mediaCache
          if (!cache) return fail('coworker/cache_unavailable', 'the media cache is unavailable')
          const key = cache.keyFor(id, roomId, attachmentId)
          const cached = cache.get(key)
          if (cached) {
            return ok({
              cached: true,
              url: mediaUrl(id, roomId, attachmentId),
              size: cached.size,
              filename: cached.filename,
              mediaType: cached.mediaType,
            })
          }
          if (isRoomArchived(deps, id, roomId)) {
            return fail(
              'coworker/attachment_unavailable',
              'this attachment was not downloaded before the room was archived',
              { archived: true, attachmentId },
            )
          }
          const fetched = await deps.pool.fetchRoomAttachment(id, roomId, attachmentId)
          if (!fetched.supported || !fetched.response) {
            return fail(
              'coworker/attachment_unavailable',
              'this teammate does not provide room attachments',
              { attachmentId },
            )
          }
          const response = fetched.response
          const headers = response.headers
          const filename =
            filenameFromDisposition(headers.get('content-disposition')) || `${attachmentId}`
          const mediaType =
            headers.get('content-type')?.split(';', 1)[0]?.trim() || 'application/octet-stream'
          const entry = cache.putBuffer(
            {
              coworkerId: id,
              roomId,
              attachmentId,
              filename,
              mediaType,
            },
            Buffer.from(response.body),
          )
          return ok({
            cached: true,
            url: mediaUrl(id, roomId, attachmentId),
            size: entry.size,
            filename: entry.filename,
            mediaType: entry.mediaType,
          })
        }
        case 'rooms.attachments.prune': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (isRoomArchived(deps, id, roomId)) {
            return ok({ supported: false, removed_count: 0, freed_bytes: 0, archived: true })
          }
          return ok(
            await deps.pool.pruneRoomAttachments(id, roomId, {
              ...(Number.isFinite(Number(payload['maxBytes'] ?? payload['max_bytes']))
                ? { maxBytes: Number(payload['maxBytes'] ?? payload['max_bytes']) }
                : {}),
              ...(str(payload['olderThanIso'] ?? payload['older_than_iso'])
                ? { olderThanIso: str(payload['olderThanIso'] ?? payload['older_than_iso']) }
                : {}),
              ...(Array.isArray(payload['excludeIds'] ?? payload['exclude_ids'])
                ? {
                    excludeIds: (
                      (payload['excludeIds'] ?? payload['exclude_ids']) as unknown[]
                    ).map(String),
                  }
                : {}),
            }),
          )
        }
        case 'rooms.analytics': {
          const id = connectionFor(deps, payload)
          const roomId = str(payload['roomId'] ?? payload['room_id']).trim()
          if (!roomId) return fail('coworker/room_required', 'roomId is required')
          if (isRoomArchived(deps, id, roomId)) return ok({ analytics: null, archived: true })
          const days = Number(payload['days'] ?? 14)
          return ok({
            analytics: await deps.pool.getRoomAnalytics(
              id,
              roomId,
              Number.isFinite(days) ? Math.trunc(days) : 14,
            ),
          })
        }
        case 'analytics.nodeSummary': {
          const id = connectionFor(deps, payload)
          const days = Number(payload['days'] ?? 14)
          return ok({
            analytics: await deps.pool.getNodeAnalytics(
              id,
              Number.isFinite(days) ? Math.trunc(days) : 14,
            ),
          })
        }
        case 'stickers.list':
          return ok({ stickers: deps.stickerStore?.list() ?? [] })
        case 'stickers.add': {
          const store = deps.stickerStore
          if (!store) return fail('coworker/cache_unavailable', 'the sticker cache is unavailable')
          const sticker = store.add({
            name: str(payload['name']),
            ...(str(payload['filename']) ? { filename: str(payload['filename']) } : {}),
            mediaType: str(payload['mediaType'] ?? payload['media_type']),
            dataBase64: str(payload['dataBase64'] ?? payload['data_base64']),
          })
          return ok({ sticker, stickers: store.list() })
        }
        case 'stickers.remove': {
          const store = deps.stickerStore
          if (!store) return fail('coworker/cache_unavailable', 'the sticker cache is unavailable')
          const id = str(payload['id'] ?? payload['stickerId'] ?? payload['sticker_id']).trim()
          if (!id) return fail('coworker/sticker_required', 'id is required')
          return ok({ removed: store.remove(id), stickers: store.list() })
        }
        case 'cache.stats':
          return ok({
            stats: deps.mediaCache?.stats() ?? { fileCount: 0, totalBytes: 0 },
            stickers: deps.stickerStore?.stats() ?? { fileCount: 0, totalBytes: 0 },
          })
        case 'cache.prune': {
          const cache = deps.mediaCache
          if (!cache) return fail('coworker/cache_unavailable', 'the media cache is unavailable')
          const result = cache.prune({
            ...(Number.isFinite(Number(payload['maxBytes'] ?? payload['max_bytes']))
              ? { maxBytes: Number(payload['maxBytes'] ?? payload['max_bytes']) }
              : {}),
            ...(Number.isFinite(Number(payload['olderThanMs'] ?? payload['older_than_ms']))
              ? { olderThanMs: Number(payload['olderThanMs'] ?? payload['older_than_ms']) }
              : {}),
          })
          return ok({ media: result, stats: cache.stats() })
        }
        case 'attention.snapshot': {
          const id = connectionFor(deps, payload)
          return ok(await deps.pool.attention(id))
        }
        case 'attention.setLock': {
          const id = connectionFor(deps, payload)
          const ownerId = str(payload['ownerId'] ?? payload['owner_id'], 'main')
          const channelKey = str(payload['channelKey'] ?? payload['channel_key'])
          if (!channelKey) return fail('coworker/channel_required', 'channelKey is required')
          const mode = str(payload['mode'])
          const result = await deps.pool.adminAttention(id, ownerId, 'lock', {
            channel_key: channelKey,
            ...(mode ? { mode } : {}),
            ...(str(payload['reason']) ? { reason: str(payload['reason']) } : {}),
          })
          return ok(result)
        }
        case 'attention.setPolicy': {
          const id = connectionFor(deps, payload)
          const ownerId = str(payload['ownerId'] ?? payload['owner_id'], 'main')
          const patch = record(payload['patch'])
          if (Object.keys(patch).length === 0) {
            return fail('coworker/policy_required', 'patch is required')
          }
          return ok(await deps.pool.adminAttention(id, ownerId, 'policy', patch))
        }
        case 'attention.rollback': {
          const id = connectionFor(deps, payload)
          const ownerId = str(payload['ownerId'] ?? payload['owner_id'], 'main')
          const version = Number(payload['version'])
          if (!Number.isInteger(version) || version < 1) {
            return fail('coworker/version_required', 'version must be a positive integer')
          }
          return ok(await deps.pool.adminAttention(id, ownerId, 'rollback', { version }))
        }
        case 'agents.presets':
          return ok(await deps.orchestrator.capabilities())
        case 'agents.conversations': {
          const limit = Number(payload['limit'] ?? 50)
          return ok({
            conversations: await deps.orchestrator.listConversations(
              Number.isFinite(limit) ? limit : 50,
            ),
          })
        }
        case 'agents.config': {
          const config = deps.getConfig()
          return ok({
            exposeAgents: config.exposeAgents,
            coworkers: config.coworkers.map((coworker) => ({
              id: coworker.id,
              permissionsMode: coworker.permissionsMode,
              approvalsReviewer: coworker.approvalsReviewer,
              exposedActors: coworker.exposedActors,
              agentPreset: coworker.agentPreset,
            })),
          })
        }
        case 'agents.saveConfig': {
          const current = configForRpc(deps.getConfig())
          const exposeAgents = record(payload['exposeAgents'])
          const merged = {
            ...current,
            exposeAgents: { ...record(current['exposeAgents']), ...exposeAgents },
          }
          const result = await deps.saveConfig(merged)
          return ok(result)
        }
        case 'profile.setUserName': {
          const current = configForRpc(deps.getConfig())
          const previous = record(current['userProfile'])
          const nextName =
            payload['name'] === undefined
              ? str(previous['name']).trim()
              : str(payload['name']).trim()
          const nextPrompted =
            payload['prompted'] === undefined ? true : payload['prompted'] === true
          const nextChecklistDismissed =
            payload['checklistDismissed'] === undefined &&
            payload['checklist_dismissed'] === undefined
              ? previous['checklistDismissed'] === true
              : payload['checklistDismissed'] === true || payload['checklist_dismissed'] === true
          const userProfile = {
            name: nextName,
            prompted: nextPrompted,
            ...(nextChecklistDismissed ? { checklistDismissed: true } : {}),
          }
          await deps.saveConfig({ ...current, userProfile })
          return ok({ userProfile })
        }
        case 'channels.setNotify': {
          const coworkerId = str(payload['coworkerId'] ?? payload['coworker_id']).trim()
          const channelId = str(payload['channelId'] ?? payload['channel_id']).trim()
          if (!coworkerId || !channelId) {
            return fail('coworker/channel_required', 'coworkerId and channelId are required')
          }
          const key = `${coworkerId}::${channelId}`
          const current = configForRpc(deps.getConfig())
          const levels: Record<string, ChannelNotificationLevel> = {}
          for (const [entryKey, entryValue] of Object.entries(
            record(current['channelNotifications']),
          )) {
            if (entryValue === 'all' || entryValue === 'mentions' || entryValue === 'off') {
              levels[entryKey] = entryValue
            }
          }
          const silentMentionAll = new Set(arrayOfText(current['silentMentionAll']))
          const rawLevel = payload['level']
          if (rawLevel !== undefined) {
            const level = str(rawLevel)
            if (level !== 'all' && level !== 'mentions' && level !== 'off') {
              return fail('coworker/notification_invalid', 'level must be all, mentions, or off')
            }
            if (level === 'all') delete levels[key]
            else levels[key] = level
          }
          const rawSilent = payload['silentMentionAll'] ?? payload['silent_mention_all']
          if (rawSilent !== undefined) {
            if (rawSilent === true) silentMentionAll.add(key)
            else silentMentionAll.delete(key)
          }
          const silent = [...silentMentionAll]
          await deps.saveConfig({
            ...current,
            channelNotifications: levels,
            silentMentionAll: silent,
          })
          // Update the fan-in immediately so the current Host process applies the
          // change without waiting for another save or a reconnect.
          deps.hub.applyConfig({ channelNotifications: levels, silentMentionAll: silent })
          return ok({ channelNotifications: levels, silentMentionAll: silent })
        }
        case 'channels.setAlias': {
          const coworkerId = str(payload['coworkerId'] ?? payload['coworker_id']).trim()
          const channelId = str(payload['channelId'] ?? payload['channel_id']).trim()
          if (!coworkerId || !channelId) {
            return fail('coworker/channel_required', 'coworkerId and channelId are required')
          }
          const key = `${coworkerId}::${channelId}`
          const current = configForRpc(deps.getConfig())
          const channelAliases: Record<string, string> = {}
          for (const [aliasKey, rawAlias] of Object.entries(record(current['channelAliases']))) {
            if (typeof rawAlias === 'string' && rawAlias.trim()) {
              channelAliases[aliasKey] = rawAlias.trim()
            }
          }
          const alias = str(payload['alias']).trim()
          if (alias) channelAliases[key] = alias
          else delete channelAliases[key]
          await deps.saveConfig({ ...current, channelAliases })
          return ok({ channelAliases })
        }
        case 'settings.get':
          return ok({
            config: configForRpc(deps.getConfig()),
            capabilities: await deps.orchestrator.capabilities().catch(() => ({
              presets: [],
              subagents: [],
            })),
            models: await deps.pool
              .listDshModels()
              .catch(() => ({ defaultModel: null, providers: [] })),
            coworkers: deps.pool.list().map((coworker) => ({
              ...coworker,
              tokenConfigured: deps.tokenConfigured(coworker.id),
              adminTokenConfigured: deps.adminTokenConfigured(coworker.id),
            })),
          })
        case 'settings.save': {
          const previousConfig = deps.getConfig()
          const current = configForRpc(previousConfig)
          const incoming = record(payload['config'])
          const incomingCoworkers = coworkerListFrom(incoming['coworkers'])
          const merged = {
            ...current,
            ...incoming,
            coworkers:
              incoming['coworkers'] !== undefined
                ? withoutSecrets(incomingCoworkers)
                : current['coworkers'],
          }
          const normalized = normalizeConfig(merged)
          const requestedCoworkers = Array.isArray(merged['coworkers'])
            ? merged['coworkers'].length
            : 0
          if (requestedCoworkers !== normalized.coworkers.length) {
            return configInvalid(incomingCoworkers, normalized.developmentMode)
          }
          // Credentials first: the hot apply below reads the secret record when
          // it reconnects changed teammates.
          for (const raw of incomingCoworkers) {
            const item = record(raw)
            const id = str(item['id'])
            if (!id) continue
            if (typeof item['token'] === 'string') {
              await deps.saveToken(id, str(item['token']), 'communication')
            }
            if (typeof item['adminToken'] === 'string' || typeof item['admin_token'] === 'string') {
              await deps.saveToken(id, str(item['adminToken'] ?? item['admin_token']), 'admin')
            }
          }
          const result = await deps.saveConfig(merged)
          // Only after a successful persist/apply; a failed save keeps tokens.
          await clearRemovedTokens(
            deps,
            previousConfig,
            new Set(normalized.coworkers.map((coworker) => coworker.id)),
          ).catch((error: unknown) => {
            deps.logger?.warn(`could not clear removed teammate tokens: ${String(error)}`)
          })
          return ok({ ...result, config: configForRpc(deps.getConfig()) })
        }
        case 'settings.setToken': {
          const id = connectionFor(deps, payload)
          const kind = str(payload['kind'], 'communication') === 'admin' ? 'admin' : 'communication'
          await deps.saveToken(id, str(payload['token']), kind)
          return ok({ saved: true })
        }
        default:
          return fail('coworker/unknown_endpoint', `unknown endpoint ${endpoint}`, { endpoint })
      }
    } catch (error) {
      const message =
        signal.aborted && (error as Error)?.name === 'AbortError'
          ? 'request aborted'
          : error instanceof Error
            ? error.message
            : String(error)
      deps.logger?.warn(`RPC ${endpoint} failed: ${message}`)
      const transportCode = error instanceof TransportError ? error.code : ''
      return fail(
        transportCode ? `coworker/${transportCode}` : 'coworker/rpc_failed',
        message,
        transportCode === 'unsupported' ? { unsupported: true } : {},
      )
    }
  }
}
