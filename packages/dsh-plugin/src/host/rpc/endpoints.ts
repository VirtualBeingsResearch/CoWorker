import type { ChannelNotificationLevel, CoworkerPluginConfig } from '../config.js'
import { configForRpc, normalizeConfig, validateCoworkerEntry } from '../config.js'
import type { DshContext, RpcHandler, RpcResult } from '../dsh/types.js'
import type { ConnectionPool, CoworkerAttachment } from '../bridge/connectionPool.js'
import type { ProactiveHub } from '../bridge/proactiveHub.js'
import type { CoworkerAgentOrchestrator } from '../bridge/agentOrchestrator.js'

export interface RpcDependencies {
  readonly ctx: DshContext
  /** Read through a getter so a hot save is visible to later RPC calls. */
  readonly getConfig: () => CoworkerPluginConfig
  readonly pool: ConnectionPool
  readonly hub: ProactiveHub
  readonly orchestrator: CoworkerAgentOrchestrator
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

/** Client attachments need a filename and base64 payload; anything else is noise. */
function attachmentsFrom(raw: unknown): CoworkerAttachment[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => ({
      filename: str(item['filename']),
      media_type: str(item['media_type'] ?? item['mediaType']) || 'application/octet-stream',
      data: str(item['data']),
    }))
    .filter((item) => item.filename && item.data)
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

async function baseline(deps: RpcDependencies): Promise<Record<string, unknown>> {
  const coworkers = deps.pool.list()
  await deps.orchestrator.publishSnapshots(false).catch(() => {})
  const details = await Promise.all(
    coworkers.map(async (coworker) => {
      if (!coworker.online) {
        return {
          coworkerId: coworker.id,
          channels: defaultChannels(deps, coworker.id),
          messages: messagesFor(deps, coworker.id, ['main']),
          rooms: deps.hub.rooms(coworker.id),
          attention: deps.hub.attention(coworker.id) ?? null,
        }
      }
      const [sprites, rooms, attention] = await Promise.all([
        deps.pool.sprites(coworker.id).catch(() => []),
        deps.pool.listRooms(coworker.id).catch(() => [...deps.hub.rooms(coworker.id)]),
        deps.pool.attention(coworker.id).catch(() => null),
        deps.pool.refreshIdentity(coworker.id).catch(() => null),
      ])
      const channels = [
        mainChannel(deps, coworker.id),
        ...sprites.map((sprite) => spriteChannel(deps, coworker.id, sprite)),
        ...rooms.map((rawRoom) => roomChannel(deps, coworker.id, rawRoom)),
        ...extraChannels(deps, coworker.id),
      ]
      return {
        coworkerId: coworker.id,
        channels,
        messages: messagesFor(
          deps,
          coworker.id,
          channels.map((channel) => String(channel.id)),
        ),
        rooms,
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
    capabilities,
    models,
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

function defaultChannels(
  deps: RpcDependencies,
  coworkerId: string,
): Array<Record<string, unknown>> {
  return [mainChannel(deps, coworkerId), ...extraChannels(deps, coworkerId)]
}

function extraChannels(deps: RpcDependencies, coworkerId: string): Array<Record<string, unknown>> {
  const known = new Set(['main'])
  for (const room of deps.hub.rooms(coworkerId)) known.add(`room:${room.id}`)
  const out: Array<Record<string, unknown>> = []
  for (const key of Object.keys(deps.hub.unreadByChannel(coworkerId))) {
    if (known.has(key)) continue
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
  }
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
          return ok({ messages: deps.hub.messages(id, channelId, limit) })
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
          const attachments = attachmentsFrom(payload['attachments'])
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
          const userProfile = {
            name: str(payload['name']).trim(),
            prompted: payload['prompted'] === undefined ? true : payload['prompted'] === true,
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
      return fail('coworker/rpc_failed', message)
    }
  }
}
