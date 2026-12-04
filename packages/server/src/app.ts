import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import {
  MessagePayloadSchema,
  ModelConfigPatchPayloadSchema,
  SwitchModelPayloadSchema,
} from '@coworker/contracts'
import {
  DesktopDispatcher,
  DesktopRegistry,
  renderDesktopInbound,
  resolveAttachmentMeta,
  saveInboundAttachment,
  type ChannelProgressCoordinator,
  type ChannelRegistry,
  type ChannelTrafficStore,
  type OpenAIChannel,
  type TelegramChannelManager,
  type WeComChannelManager,
  type WeixinChannelManager,
} from '@coworker/channels'
import type { AgentRuntime, CommunicationTokenRegistry } from '@coworker/core'
import {
  type AlarmStore,
  type BubbleManager,
  getLogger,
  hasInboundContent,
  type IncomingAttachment,
  InteractionLogStore,
  isHostControlParticipant,
  isValidSpriteId,
  loadTriggerRuntimeConfig,
  parseInternalAddress,
  readIdentityField,
  readIdentitySnapshot,
  type RelayClient,
  RuntimeEventCollector,
  type RuntimeConfig,
  type SpriteManager,
  spriteParticipantId,
  type SubconsciousScheduler,
  type TriggerRuntimeConfig,
  type TunnelManager,
  type WebhookTriggerSource,
  type WebSearchProviderConfig,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { runMigrationPreflight } from '@coworker/migrate'
import { buildEffectiveConfig, resolveDesktopRegistryDir } from './adminConfigSnapshot.js'
import { createAdminRouter } from './adminRoutes.js'
import type { AdminAuditStore } from './auditLog.js'
import {
  listAllBackupEntries,
  memoryDbDirOf,
  resolveBackupSearchDirs,
  restoreEmergencyBackup,
} from './backupHelpers.js'
import { buildAssetFileResponse } from './desktopAssetResponse.js'
import {
  buildDesktopVersionStatistics,
  buildPublishedReleaseManifest,
  buildRuntimeSpec,
  DesktopReleaseStore,
  DesktopReleaseStoreError,
  DesktopUpdateSyncService,
  enqueueDesktopUpdateChecks,
  InvalidReleaseDataError,
  isNewerVersion,
  normalizeVersion,
  parseDesktopUpdatesConfig,
  ReleaseExistsError,
  ReleaseNotFoundError,
  summarizeDesktopRelease,
  UnsafePathError,
} from './desktopUpdates.js'
import type { MemoryMigrationCoordinator } from './memorySetup.js'
import { createOpenAICompatRouter } from './openaiCompat.js'
import { desktopUpdateAssetUrl } from './requestUrls.js'
import { buildRuntimeDiagnostics } from './runtimeDiagnostics.js'
import { mountStaticSpa } from './staticSpa.js'
import {
  formatSseData,
  RegistrationActiveError,
  RegistrationNotFoundError,
  streamConnectionRejectedMessage,
  StreamHub,
} from './streamHub.js'

const log = getLogger('server.app')

const DESKTOP_DEDUP_LIMIT = 4096
/** How long a model-authored `/profile` readme stays fresh (Python `_PROFILE_README_INTERVAL`). */
const PROFILE_README_INTERVAL_DAYS = 14
const PROFILE_README_INTERVAL_MS = PROFILE_README_INTERVAL_DAYS * 24 * 60 * 60 * 1000
const PROFILE_README_MAX_CHARS = 200
/** `/logs/stream` history replay bounds, as declared by the Python API (`Query(..., ge, le)`). */
const LOG_HISTORY_LIMIT_RANGE = { fallback: 40, min: 0, max: 200 }
const LOG_HISTORY_DAYS_RANGE = { fallback: 1, min: 1, max: 30 }
const LOG_HISTORY_LINES_RANGE = { fallback: 2000, min: 0, max: 20_000 }

/** Read the model-authored profile readme and decide whether it is due for a refresh. */
function readProfileReadme(readmePath: string): { readme: string | null; needsUpdate: boolean } {
  try {
    const stats = statSync(readmePath)
    const text = readFileSync(readmePath, 'utf8').trim()
    return {
      readme: text || null,
      needsUpdate: !text || Date.now() - stats.mtimeMs >= PROFILE_README_INTERVAL_MS,
    }
  } catch {
    return { readme: null, needsUpdate: true }
  }
}

/**
 * Whether a request was dispatched by the end-to-end encrypted Relay client.
 * Relay requests are always authenticated by the tunnel; inbound routes still
 * demand a communication token so a paired peer cannot bypass the policy.
 */
function isRelayRequest(c: { req: { header: (name: string) => string | undefined } }): boolean {
  return Boolean(c.req.header('x-coworker-relay'))
}

class LruIdSet {
  private readonly set = new Set<string>()
  constructor(private readonly limit: number) {}

  remember(id: string): boolean {
    if (!id) return true
    if (this.set.has(id)) {
      this.set.delete(id)
      this.set.add(id)
      return false
    }
    this.set.add(id)
    while (this.set.size > this.limit) {
      const oldest = this.set.values().next().value
      if (oldest === undefined) break
      this.set.delete(oldest)
    }
    return true
  }
}

export interface ServerAppOptions {
  config: RuntimeConfig
  inheritedConfig?: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub?: StreamHub
  desktopRegistry?: DesktopRegistry
  desktopDispatcher?: DesktopDispatcher
  channels?: ChannelRegistry
  progressCoordinator?: ChannelProgressCoordinator
  openaiChannel?: OpenAIChannel
  telegramManager?: TelegramChannelManager
  wecomManager?: WeComChannelManager
  weixinManager?: WeixinChannelManager
  alarms?: AlarmStore
  bubbles?: BubbleManager
  subconscious?: SubconsciousScheduler
  sprites?: SpriteManager
  /** Online memory migration coordinator; one backed by `runtime.memory` is created when omitted. */
  memoryMigration?: MemoryMigrationCoordinator
  auditStore?: AdminAuditStore
  trafficStore?: ChannelTrafficStore
  interactionLogStore?: InteractionLogStore
  eventCollector?: RuntimeEventCollector
  workspaceRoot?: string
  adminToken?: string
  webDistDir?: string
  corsOrigins?: string[]
  /** Guardrails for webhook routing; defaults to the runtime engine's config. */
  triggerConfig?: TriggerRuntimeConfig
  resolvedDirs?: {
    identityDir?: string
    skillsDir?: string
    palacesDir?: string
    subconsciousDir?: string
    logsDir?: string
  }
  relayClient?: RelayClient
  tunnelManager?: TunnelManager
  desktopReleaseStore?: DesktopReleaseStore
  desktopUpdateSync?: DesktopUpdateSyncService
  getTunnelUrl?: () => string
  bootstrapReconnectProof?: string
  onWebSearchChange?: (next: WebSearchProviderConfig) => void
  onBubbleThinkingChange?: (thinking: boolean) => void
  onDesktopUpdatesChange?: (section: Record<string, unknown>) => Promise<void> | void
}

/**
 * Reads a webhook body while enforcing a byte cap. `null` means the request
 * exceeded the cap; callers answer 413. `Content-Length` is checked up front
 * and the streamed byte count is checked again, since the header can lie.
 */
async function readWebhookBody(
  c: Context,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = c.req.header('content-length')
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return { ok: false }
  }
  const body = c.req.raw.body
  if (!body) return { ok: true, text: '' }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // The stream may already be closed.
        }
        return { ok: false }
      }
      chunks.push(value)
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The stream may already be closed.
    }
  }
  if (chunks.length === 0) return { ok: true, text: '' }
  return {
    ok: true,
    text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'),
  }
}

function setupRequestAllowed(method: string, pathname: string): boolean {
  if (
    (method === 'GET' || method === 'HEAD') &&
    (pathname === '/admin' ||
      pathname === '/admin/' ||
      pathname === '/favicon.png' ||
      pathname === '/health' ||
      pathname.startsWith('/assets/'))
  ) {
    return true
  }
  if (pathname === '/api/admin/session/verify') return method === 'POST'
  if (pathname === '/api/admin/bootstrap') return method === 'GET' || method === 'POST'
  if (pathname === '/api/bootstrap/reconnect') return method === 'GET' || method === 'HEAD'
  return false
}

export function createApp(options: ServerAppOptions): Hono {
  const { config, runtime, tokens } = options
  const streamHub =
    options.streamHub ??
    new StreamHub({
      registrationsPath: path.join(config.dataDir, 'communicate_registrations.json'),
    })
  const desktopRegistry =
    options.desktopRegistry ??
    new DesktopRegistry(
      runtime.shortTerm,
      resolveDesktopRegistryDir({ dataDir: config.dataDir, workspaceRoot: options.workspaceRoot }),
    )
  const desktopDispatcher = options.desktopDispatcher ?? new DesktopDispatcher(desktopRegistry)
  if (!options.desktopRegistry) {
    streamHub.onConnectionsChange((ids) => desktopRegistry.updateConnections(ids))
  }
  // Emergency backups live next to the short-term snapshot (Python layout) and, for
  // installations that ran earlier TypeScript versions, in `<dataDir>/backups`.
  const backupDirs = resolveBackupSearchDirs({
    dataDir: config.dataDir,
    memoryDbDir: memoryDbDirOf({
      config,
      inheritedConfig: options.inheritedConfig,
      adminToken: options.adminToken,
      workspaceRoot: options.workspaceRoot,
    }),
  })
  const trafficStore = options.trafficStore ?? options.channels?.traffic
  const logsDir = options.resolvedDirs?.logsDir ?? path.join(config.dataDir, 'logs')
  const identityDir = options.resolvedDirs?.identityDir ?? path.join(config.dataDir, 'identity')
  const interactionLogStore = options.interactionLogStore ?? new InteractionLogStore(logsDir)
  const eventCollector =
    options.eventCollector ??
    (() => {
      const collector = new RuntimeEventCollector(interactionLogStore)
      runtime.interactionLog?.addListener(collector.onEntry)
      collector.setLiveActivityProvider(() => ({
        isThinking: runtime.isThinking,
        activeToolCallId: runtime.activeToolCallId,
      }))
      runtime.setOnActivityInterrupted((evt) => collector.notifyInterrupted(evt))
      return collector
    })()
  const app = new Hono()
  const desktopDedup = new LruIdSet(DESKTOP_DEDUP_LIMIT)
  const reconnectProof = options.bootstrapReconnectProof ?? ''
  let profileReadmeLastRemindedAt: number | null = null

  // Until the first model connection is configured, every route outside the setup
  // allow-list redirects to the console (Python `set_setup_required` is unconditional).
  app.use('*', async (c, next) => {
    if (!runtime.state.setup_mode || setupRequestAllowed(c.req.method, c.req.path)) {
      await next()
      return
    }
    if (c.req.path.startsWith('/v1')) {
      if (c.req.method === 'OPTIONS') {
        await next()
        return
      }
      return c.json(
        {
          error: {
            message: tr('api.openai.setup_required'),
            type: 'invalid_request_error',
            code: 'setup_required',
          },
        },
        503,
      )
    }
    c.header('Cache-Control', 'no-store')
    return c.redirect('/admin', 303)
  })

  const corsOrigins = options.corsOrigins ?? config.api.corsOrigins
  if (corsOrigins.length > 0) {
    app.use(
      '*',
      cors({
        origin: corsOrigins,
        allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
        allowHeaders: [
          'Accept',
          'Authorization',
          'Content-Type',
          'X-Coworker-Conversation-Id',
          'X-Coworker-Trigger-Token',
        ],
      }),
    )
  }

  function requireCommunicationAuth(
    authHeader: string | undefined,
  ): { ok: true } | { ok: false; status: 401 | 503; detail: string } {
    const res = tokens.resolveTokenName(authHeader)
    if (res.ok) return { ok: true }
    if (res.status === 503) {
      return { ok: false, status: 503, detail: tr('api.auth.communication_token_unconfigured') }
    }
    return { ok: false, status: 401, detail: tr('api.auth.communication_token_invalid') }
  }

  function modelConfigPayload(): Record<string, unknown> {
    const snap = runtime.brain.modelConfigSnapshot()
    return {
      ...snap,
      override_path: config.llm.runtimeConfigFile,
      persisted: existsSync(config.llm.runtimeConfigFile),
    }
  }

  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      profile: config.profile,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
    })
  })

  app.get('/api/migrate/preflight', (c) => {
    const report = runMigrationPreflight({ dataDir: config.dataDir })
    return c.json(report)
  })

  app.get('/api/bootstrap/reconnect', (c) => {
    if (!reconnectProof) return c.json({ detail: 'Not Found' }, 404)
    c.header('Access-Control-Allow-Origin', '*')
    c.header('Cache-Control', 'no-store')
    return c.json({ proof: reconnectProof })
  })

  app.get('/status', (c) => {
    const s = runtime.state
    const lifecycle = s.is_sleeping ? 'sleeping' : s.is_running ? 'running' : 'idle'

    if (tokens.isExplicit) {
      const authenticated = tokens.matches(c.req.header('authorization'))
      if (!authenticated) {
        return c.json({
          status: lifecycle,
          is_running: s.is_running,
          is_sleeping: s.is_sleeping,
          setup_mode: s.setup_mode,
          communication_token_configured: true,
          authenticated: false,
        })
      }
      const displayName =
        (readIdentityField(identityDir, 'name') || runtime.identity.name || '').trim() || undefined
      const usageSnap = runtime.usageStats ? runtime.usageStats.snapshot() : undefined
      return c.json({
        is_running: s.is_running,
        is_sleeping: s.is_sleeping,
        provider: s.current_provider,
        model: s.current_model,
        cycle_count: s.cycle_count,
        setup_mode: s.setup_mode,
        error_state: s.error_state ?? null,
        communication_token_configured: true,
        authenticated: true,
        ...(displayName ? { identity: { name: displayName } } : {}),
        providers: runtime.brain.listProviders(),
        model_config: modelConfigPayload(),
        ...(usageSnap ? { usage_stats: usageSnap } : {}),
      })
    }

    const displayName =
      (readIdentityField(identityDir, 'name') || runtime.identity.name || '').trim() || undefined
    const usageSnap = runtime.usageStats ? runtime.usageStats.snapshot() : undefined
    return c.json({
      is_running: s.is_running,
      is_sleeping: s.is_sleeping,
      provider: s.current_provider,
      model: s.current_model,
      cycle_count: s.cycle_count,
      setup_mode: s.setup_mode,
      error_state: s.error_state ?? null,
      ...(displayName ? { identity: { name: displayName } } : {}),
      providers: runtime.brain.listProviders(),
      model_config: modelConfigPayload(),
      ...(usageSnap ? { usage_stats: usageSnap } : {}),
    })
  })

  app.get('/profile', (c) => {
    if (tokens.isExplicit) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }
    const ident = readIdentitySnapshot(identityDir)
    const readmePath = path.join(identityDir, 'profile.md')
    const { readme, needsUpdate: readmeNeedsUpdate } = readProfileReadme(readmePath)

    // The identity page loads this endpoint right away. During first-run setup
    // there is no model to write the profile, so only remind an instance that
    // has already run at least one cycle, at most once per interval.
    const now = Date.now()
    const reminderDue =
      profileReadmeLastRemindedAt === null ||
      now - profileReadmeLastRemindedAt >= PROFILE_README_INTERVAL_MS
    if (
      !runtime.state.setup_mode &&
      runtime.state.cycle_count > 0 &&
      readmeNeedsUpdate &&
      reminderDue
    ) {
      runtime.enqueue({
        sender_id: 'system',
        content: tr('notification.profile_reminder', {
          path: readmePath.split(path.sep).join('/'),
          max_chars: PROFILE_README_MAX_CHARS,
          days: PROFILE_README_INTERVAL_DAYS,
        }),
        conversation_id: null,
        source: 'system',
      })
      profileReadmeLastRemindedAt = now
    }

    const earliestLogTs =
      interactionLogStore.earliestTimestamp() ?? runtime.shortTerm.earliestTimestamp
    const resolvedName = (ident.name || runtime.identity.name || '').trim() || null
    return c.json({
      name: resolvedName,
      is_initialized: ident.isInitialized || Boolean(runtime.identity.name?.trim()),
      personality: ident.personality || null,
      current_location: ident.currentLocation || null,
      earliest_log_ts: earliestLogTs,
      earliest_memory_at: runtime.shortTerm.earliestTimestamp,
      readme,
    })
  })

  /**
   * First-party foreground directory for Web Chat: every non-archived sprite
   * the local browser may talk to. This is deliberately independent of the
   * external IM allow-lists; it uses the same communication-token rules as
   * `/profile`, `/messages`, and `/sse/:participant_id`.
   */
  app.get('/api/chat/sprites', (c) => {
    if (tokens.isExplicit || isRelayRequest(c)) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }
    if (!options.sprites) return c.json({ sprites: [] })
    const sprites = options.sprites
      .list()
      .filter((manifest) => manifest.status !== 'archived')
      .map((manifest) => {
        const handle = options.sprites!.get(manifest.id)
        const sleeping = !handle || handle.runtime.state.is_sleeping
        return {
          id: manifest.id,
          name: manifest.name,
          role: manifest.role,
          status: sleeping ? 'sleeping' : 'active',
          thinking: handle?.runtime.isThinking ?? false,
          updated_at: manifest.updated_at,
        }
      })
      .sort(
        (a, b) =>
          (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1) ||
          b.updated_at.localeCompare(a.updated_at),
      )
      .map(({ updated_at: _updatedAt, ...item }) => item)
    return c.json({ sprites })
  })

  /**
   * Policy namespace governing a non-Desktop REST inbound message.
   *
   * Python routes `/messages` through the channel that owns `sender_id` and checks
   * that channel's rules; participants without a more specific owner fall back to
   * the generic `stream` channel, so `{"stream": {"inbound_deny": [...]}}` applies.
   */
  const restInboundAccessChannel = (senderId: string): string => {
    let owner: string | null = null
    if (options.channels) {
      try {
        const { adapter } = options.channels.resolveParticipant(senderId)
        owner = (adapter ?? options.channels.fallbackChannel)?.name ?? null
      } catch {
        owner = null
      }
    }
    return owner && owner !== 'stream'
      ? owner
      : senderId.startsWith('coworker-desktop:')
        ? 'desktop'
        : 'stream'
  }

  app.post('/messages', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = MessagePayloadSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    const message = parsed.data
    const isDesktop =
      message.sender_id.startsWith('coworker-desktop:') ||
      (message.message_id !== undefined && message.message_id !== null) ||
      (message.type !== undefined && message.type !== null)

    // Ordinary REST inbound is protected once a communication token is configured,
    // and every request relayed through the end-to-end encrypted tunnel is forced
    // through token verification even when no dedicated token is set.
    if (isDesktop || tokens.isExplicit || isRelayRequest(c)) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }

    // Web Chat may address one sprite directly. This is a first-party
    // foreground channel: the same communication-token rules apply, and the
    // external IM allow-list is not consulted.
    const requestedTarget = (message.target ?? '').trim()
    if (requestedTarget && requestedTarget !== 'main') {
      if (!requestedTarget.startsWith('sprite:')) {
        return c.json(
          { detail: tr('api.message.invalid_target', { target: requestedTarget }) },
          400,
        )
      }
      if (isDesktop) {
        return c.json({ detail: tr('api.message.sprite_target_desktop') }, 422)
      }
      if (!options.sprites) {
        return c.json({ detail: tr('api.message.sprite_manager_unavailable') }, 503)
      }
      const spriteId = requestedTarget.slice('sprite:'.length).trim()
      const senderId = message.sender_id.trim()
      if (!spriteId || !isValidSpriteId(spriteId)) {
        return c.json(
          { detail: tr('api.message.invalid_target', { target: requestedTarget }) },
          400,
        )
      }
      if (!senderId || isHostControlParticipant(senderId) || parseInternalAddress(senderId)) {
        return c.json(
          {
            detail: tr('api.message.invalid_participant', { participant: message.sender_id }),
          },
          400,
        )
      }
      const accessChannel = restInboundAccessChannel(senderId)
      if (options.channels && !options.channels.access.allows(accessChannel, 'inbound', senderId)) {
        trafficStore?.record({
          direction: 'inbound',
          channel: accessChannel,
          participant_id: senderId,
          status: 'denied',
          source: 'rest',
          reason: 'policy',
        })
        return c.json(
          {
            detail: tr('api.message.channel_access_denied', {
              channel: accessChannel,
              participant: senderId,
            }),
          },
          403,
        )
      }
      const target = spriteParticipantId(spriteId)
      const manifest = options.sprites.getManifest(spriteId)
      if (!manifest) {
        return c.json({ detail: tr('sprite.messaging.not_found', { sprite: target }) }, 404)
      }
      if (manifest.status === 'archived') {
        return c.json({ detail: tr('sprite.messaging.archived', { sprite: target }) }, 409)
      }
      if (!options.sprites.get(spriteId)) {
        return c.json({ detail: tr('sprite.messaging.not_loaded', { sprite: target }) }, 503)
      }

      const savedAttachments: IncomingAttachment[] = []
      for (let i = 0; i < message.attachments.length; i += 1) {
        const rawAtt = message.attachments[i]!
        let buf: Buffer
        try {
          buf = Buffer.from(rawAtt.data, 'base64')
        } catch {
          continue
        }
        const { filename, mediaType } = resolveAttachmentMeta({
          buffer: buf,
          preferredFilename: rawAtt.filename || null,
          fallbackBasename: `upload-${i + 1}`,
          fallbackMime: rawAtt.media_type || 'application/octet-stream',
        })
        savedAttachments.push(
          saveInboundAttachment({ dataDir: config.dataDir, buffer: buf, filename, mediaType }),
        )
      }
      const conversationId = message.conversation_id?.trim() || target
      if (hasInboundContent(message.content, savedAttachments)) {
        options.sprites.deliverWebChatMessage(spriteId, {
          senderId,
          content: message.content,
          conversationId,
          ...(savedAttachments.length > 0 ? { attachments: savedAttachments } : {}),
          raw: rawBody as Record<string, unknown>,
        })
      }
      return c.json({
        status: 'queued',
        sender_id: senderId,
        conversation_id: conversationId,
        target,
      })
    }

    if (isDesktop) {
      if (message.protocol_version !== 1) {
        return c.json({ detail: tr('api.message.protocol_version') }, 422)
      }
      if (!message.message_id) {
        return c.json({ detail: tr('api.message.message_id_required') }, 422)
      }
      if (!message.type || !message.type.startsWith('desktop.')) {
        return c.json({ detail: tr('api.message.event_type_required') }, 422)
      }
      if (message.payload === null || message.payload === undefined) {
        return c.json({ detail: tr('api.message.payload_required') }, 422)
      }
      const desktopDenied =
        options.channels &&
        (!options.channels.access.allows('desktop', 'inbound', message.sender_id) ||
          !options.channels.access.allows('coworker_desktop', 'inbound', message.sender_id))
      if (desktopDenied) {
        trafficStore?.record({
          direction: 'inbound',
          channel: 'coworker_desktop',
          participant_id: message.sender_id,
          status: 'denied',
          source: 'coworker_desktop',
          reason: 'policy',
        })
        return c.json(
          {
            detail: tr('api.message.channel_access_denied', {
              channel: 'desktop',
              participant: message.sender_id,
            }),
          },
          403,
        )
      }
      if (!desktopDedup.remember(message.message_id)) {
        log.debug(`Duplicate desktop message_id ${message.message_id} ignored`, {
          sender_id: message.sender_id,
          type: message.type,
        })
        trafficStore?.record({
          direction: 'inbound',
          channel: 'coworker_desktop',
          participant_id: message.sender_id,
          status: 'duplicate',
          source: 'coworker_desktop',
          reason: 'message_id',
        })
        return c.json({
          message_id: message.message_id,
          accepted: true,
          duplicate: true,
        })
      }
    } else {
      const accessChannel = restInboundAccessChannel(message.sender_id)
      if (
        options.channels &&
        !options.channels.access.allows(accessChannel, 'inbound', message.sender_id)
      ) {
        trafficStore?.record({
          direction: 'inbound',
          channel: accessChannel,
          participant_id: message.sender_id,
          status: 'denied',
          source: 'rest',
          reason: 'policy',
        })
        return c.json(
          {
            detail: tr('api.message.channel_access_denied', {
              channel: accessChannel,
              participant: message.sender_id,
            }),
          },
          403,
        )
      }
    }

    let effectiveContent = message.content
    const rawAttachments: Array<{ filename: string; media_type: string; data: string }> = [
      ...message.attachments,
    ]
    if (isDesktop) {
      streamHub.recordReceived(message.sender_id)
      const rendered = renderDesktopInbound(rawBody, message.sender_id, desktopDispatcher)
      if (rendered === null) {
        trafficStore?.record({
          direction: 'inbound',
          channel: 'coworker_desktop',
          participant_id: message.sender_id,
          status: 'received',
          source: 'coworker_desktop',
          reason: 'consumed',
        })
        return c.json({
          message_id: message.message_id,
          accepted: true,
          duplicate: false,
        })
      }
      effectiveContent = rendered
      if (message.type === 'desktop.thread.event' && message.payload) {
        const nestedAtts = message.payload['attachments']
        if (Array.isArray(nestedAtts)) {
          for (const item of nestedAtts) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const rec = item as Record<string, unknown>
            if (
              typeof rec['filename'] === 'string' &&
              typeof rec['media_type'] === 'string' &&
              typeof rec['data'] === 'string'
            ) {
              rawAttachments.push({
                filename: rec['filename'],
                media_type: rec['media_type'],
                data: rec['data'],
              })
            }
          }
        }
      }
    }

    const savedAttachments: IncomingAttachment[] = []
    for (let i = 0; i < rawAttachments.length; i += 1) {
      const rawAtt = rawAttachments[i]!
      let buf: Buffer
      try {
        buf = Buffer.from(rawAtt.data, 'base64')
      } catch {
        continue
      }
      const { filename, mediaType } = resolveAttachmentMeta({
        buffer: buf,
        preferredFilename: rawAtt.filename || null,
        fallbackBasename: `upload-${i + 1}`,
        fallbackMime: rawAtt.media_type || 'application/octet-stream',
      })
      savedAttachments.push(
        saveInboundAttachment({
          dataDir: config.dataDir,
          buffer: buf,
          filename,
          mediaType,
        }),
      )
    }

    const inboundChannel = isDesktop ? 'coworker_desktop' : 'rest'
    // A message that carries neither text nor an attachment is not a message.
    // The caller is acknowledged as usual, so an integration that posts an
    // empty body keeps working, but nothing reaches the model as an empty turn.
    const deliverable = hasInboundContent(effectiveContent, savedAttachments)
    trafficStore?.record({
      direction: 'inbound',
      channel: isDesktop ? 'coworker_desktop' : restInboundAccessChannel(message.sender_id),
      participant_id: message.sender_id,
      conversation_id: message.conversation_id ?? null,
      status: 'received',
      source: inboundChannel,
      ...(deliverable ? {} : { reason: 'empty' }),
    })

    if (deliverable) {
      runtime.enqueue({
        sender_id: message.sender_id,
        content: effectiveContent,
        conversation_id: message.conversation_id ?? null,
        source: inboundChannel,
        ...(savedAttachments.length > 0 ? { attachments: savedAttachments } : {}),
        raw: rawBody as Record<string, unknown>,
      })
    } else {
      log.debug(`Dropped empty inbound message from ${message.sender_id} via ${inboundChannel}`)
    }

    if (message.message_id) {
      return c.json({
        message_id: message.message_id,
        accepted: true,
        duplicate: false,
      })
    }
    return c.json({
      status: 'queued',
      sender_id: message.sender_id,
      conversation_id: message.conversation_id ?? null,
    })
  })

  app.get('/model_config', (c) => {
    return c.json(modelConfigPayload())
  })

  app.patch('/model_config', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = ModelConfigPatchPayloadSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    const snap = runtime.brain.updateModelConfig(parsed.data)
    mkdirSync(path.dirname(config.llm.runtimeConfigFile), { recursive: true })
    writeFileSync(config.llm.runtimeConfigFile, JSON.stringify(snap, null, 2), 'utf8')
    return c.json(modelConfigPayload())
  })

  app.post('/switch_model', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = SwitchModelPayloadSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    const requestedSprite = (parsed.data.sprite_id ?? '').trim()
    if (requestedSprite) {
      if (!options.sprites) {
        return c.json({ detail: tr('api.message.sprite_manager_unavailable') }, 503)
      }
      const spriteId = requestedSprite.startsWith('sprite:')
        ? requestedSprite.slice('sprite:'.length).trim()
        : requestedSprite
      try {
        const updated = options.sprites.updateModel(spriteId, {
          provider: parsed.data.provider,
          model: parsed.data.model_id,
        })
        return c.json({
          status: 'switched',
          sprite_id: updated.manifest.id,
          provider: updated.provider,
          model_id: updated.model,
          active_changed: updated.activeChanged,
        })
      } catch (err) {
        return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
      }
    }
    if (!parsed.data.provider.trim()) {
      return c.json({ detail: 'provider is required' }, 422)
    }
    try {
      runtime.brain.switchModel(parsed.data.provider, parsed.data.model_id)
      runtime.state.current_provider = runtime.brain.currentProvider
      runtime.state.current_model = runtime.brain.currentModel
      return c.json({
        status: 'switched',
        provider: parsed.data.provider,
        model_id: runtime.brain.currentModel,
      })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/backfill_tree', async (c) => {
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown> | null
    const rawMax =
      rawBody && typeof rawBody['max_leaves'] === 'number'
        ? rawBody['max_leaves']
        : (config.memory.treeBackfillMaxLeaves ?? 64)
    const maxLeaves = Number.isFinite(rawMax) ? Math.max(1, Math.min(512, Math.trunc(rawMax))) : 64
    if (runtime.shortTerm.backfillProgress.running) {
      return c.json({ detail: tr('api.backfill.already_running') }, 409)
    }
    runtime.shortTerm.backfillProgress = { running: true, done: 0, total: 0 }
    void runtime.shortTerm
      .backfillTreeOnline(
        runtime.brain,
        interactionLogStore,
        maxLeaves,
        config.memory.treeBackfillConcurrency,
      )
      .then((n) => {
        const msg =
          n === 0
            ? tr('notification.backfill_empty')
            : tr('notification.backfill_done', {
                leaves: n,
                nodes: runtime.shortTerm.listTreeNodes().length,
              })
        log.info(msg)
        runtime.enqueue({
          sender_id: 'system',
          content: msg,
          conversation_id: null,
          source: 'system',
        })
      })
      .catch((err) => {
        const msg = tr('notification.backfill_failed', {
          error: err instanceof Error ? err.message : String(err),
        })
        // The log line names the failure itself; the notice above already quotes it.
        log.error('Memory tree backfill failed', err)
        runtime.enqueue({
          sender_id: 'system',
          content: msg,
          conversation_id: null,
          source: 'system',
        })
      })
      .finally(() => {
        runtime.shortTerm.backfillProgress.running = false
      })
    return c.json({
      status: 'started',
      max_leaves: maxLeaves,
      note: tr('api.backfill.started_note'),
    })
  })

  app.get('/backfill_tree', (c) => {
    return c.json(runtime.shortTerm.backfillProgress)
  })

  app.get('/backups', async (c) => {
    return c.json({ backups: await listAllBackupEntries(backupDirs) })
  })

  app.post('/backups/restore', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return c.json({ detail: 'Invalid backup restore payload' }, 422)
    }
    const body = rawBody as Record<string, unknown>
    const filename = typeof body['filename'] === 'string' ? body['filename'].trim() : ''
    const mode =
      body['mode'] === 'summarize'
        ? 'summarize'
        : body['mode'] === undefined || body['mode'] === 'full'
          ? 'full'
          : null
    if (!filename || mode === null) {
      return c.json({ detail: 'filename and valid mode are required' }, 422)
    }
    const outcome = await restoreEmergencyBackup({ runtime, backupDir: backupDirs, filename, mode })
    return outcome.ok ? c.json(outcome.body) : c.json({ detail: outcome.detail }, outcome.status)
  })

  /**
   * First come, first served: a later SSE stream for a live `participant_id` gets one
   * rejection event and ends (Python `_rejected_sse_response`). The Desktop bridge reads
   * `X-Connection-Rejected` before treating the response as a live stream.
   */
  const sseConnectionRejected = (participantId: string) => {
    const encoder = new TextEncoder()
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('retry: 60000\n'))
          controller.enqueue(
            encoder.encode(formatSseData(streamConnectionRejectedMessage(participantId))),
          )
          controller.close()
        },
      }),
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'close',
          'x-accel-buffering': 'no',
          'x-connection-rejected': 'duplicate-participant',
        },
      },
    )
  }

  app.get('/sse/:participant_id', (c) => {
    let participantId = ''
    try {
      participantId = decodeURIComponent(c.req.param('participant_id')).trim()
    } catch {
      return c.json({ detail: 'Invalid participant_id' }, 400)
    }
    if (!participantId) {
      return c.json({ detail: 'participant_id is required' }, 400)
    }
    if (tokens.isExplicit || participantId.startsWith('coworker-desktop:') || isRelayRequest(c)) {
      const headerAuth = c.req.header('authorization')
      const queryToken = c.req.query('token')?.trim()
      const effectiveAuth = headerAuth || (queryToken ? `Bearer ${queryToken}` : undefined)
      const auth = requireCommunicationAuth(effectiveAuth)
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }
    if (streamHub.hasLiveConnection(participantId)) {
      log.info(`SSE rejected duplicate participant_id: ${participantId}`)
      return sseConnectionRejected(participantId)
    }

    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let pingTimer: NodeJS.Timeout | null = null
        let unsubscribe = () => {}

        const safeEnqueue = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            cleanup()
          }
        }

        cleanup = () => {
          if (closed) return
          closed = true
          if (pingTimer) {
            clearInterval(pingTimer)
            pingTimer = null
          }
          unsubscribe()
          c.req.raw.signal?.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }

        const subscribed = streamHub.registerSse(participantId, (payload) => {
          safeEnqueue(formatSseData(JSON.stringify(payload)))
        })
        if (!subscribed) {
          // Lost the race against a connection accepted after the pre-check above.
          safeEnqueue('retry: 60000\n')
          safeEnqueue(formatSseData(streamConnectionRejectedMessage(participantId)))
          cleanup()
          return
        }
        unsubscribe = subscribed
        c.req.raw.signal?.addEventListener('abort', cleanup, { once: true })

        safeEnqueue(': connected\n\n')
        pingTimer = setInterval(() => {
          safeEnqueue(': ping\n\n')
        }, 25_000)
        pingTimer.unref?.()
      },
      cancel() {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })

  app.get('/logs/stream', (c) => {
    // Python declares these as validated query parameters: an out-of-range or
    // non-integer value is a 422, it is never silently clamped.
    const issues: Array<Record<string, unknown>> = []
    const queryInt = (param: string, spec: { fallback: number; min: number; max: number }) => {
      const raw = c.req.query(param)?.trim() ?? ''
      if (raw === '') return spec.fallback
      if (!/^[+-]?\d+$/.test(raw)) {
        issues.push({
          type: 'int_parsing',
          loc: ['query', param],
          msg: tr('api.logs.query_integer', { param }),
          input: raw,
        })
        return spec.fallback
      }
      const value = Number(raw)
      if (value < spec.min || value > spec.max) {
        issues.push({
          type: value < spec.min ? 'greater_than_equal' : 'less_than_equal',
          loc: ['query', param],
          msg: tr('api.logs.query_range', { param, min: spec.min, max: spec.max }),
          input: raw,
        })
        return spec.fallback
      }
      return value
    }
    const historyLimit = queryInt('history_limit', LOG_HISTORY_LIMIT_RANGE)
    const historyDays = queryInt('history_days', LOG_HISTORY_DAYS_RANGE)
    const historyLines = queryInt('history_lines', LOG_HISTORY_LINES_RANGE)
    if (issues.length > 0) return c.json({ detail: issues }, 422)
    if (tokens.isExplicit) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }

    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let pingTimer: NodeJS.Timeout | null = null
        let unsubscribe = () => {}

        const safeEnqueue = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            cleanup()
          }
        }

        cleanup = () => {
          if (closed) return
          closed = true
          if (pingTimer) {
            clearInterval(pingTimer)
            pingTimer = null
          }
          unsubscribe()
          // The administration console reconnects this stream on its own, so it
          // is detail for the file rather than for the console.
          log.debug('runtime-log SSE disconnected')
          c.req.raw.signal?.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }

        unsubscribe = eventCollector.subscribe((ev) => {
          safeEnqueue(`data: ${JSON.stringify(ev)}\n\n`)
        })
        c.req.raw.signal?.addEventListener('abort', cleanup, { once: true })
        log.debug('runtime-log SSE connected')

        safeEnqueue(': connected\n\n')
        for (const ev of eventCollector.recent(historyLimit, historyDays, historyLines)) {
          safeEnqueue(`data: ${JSON.stringify(ev)}\n\n`)
        }

        pingTimer = setInterval(() => {
          safeEnqueue(': ping\n\n')
        }, 25_000)
        pingTimer.unref?.()
      },
      cancel() {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })

  app.get('/api/debug/tasks', (c) => {
    return c.json(
      buildRuntimeDiagnostics({
        runtime,
        channels: options.channels,
        progressCoordinator: options.progressCoordinator ?? options.channels?.progress ?? undefined,
        bubbles: options.bubbles,
        relayClient: options.relayClient,
        tunnelManager: options.tunnelManager,
        currentRequestName: 'api-debug-tasks',
      }),
    )
  })

  const fallbackDuDir = path.join(config.dataDir, 'desktop_updates')
  let liveDuCfg = parseDesktopUpdatesConfig(
    buildEffectiveConfig(options.inheritedConfig ?? config, options.adminToken ?? '').effective[
      'desktop_updates'
    ],
    fallbackDuDir,
  )
  const desktopReleaseStore = options.desktopReleaseStore ?? new DesktopReleaseStore(liveDuCfg.dir)
  const desktopUpdateSync =
    options.desktopUpdateSync ??
    new DesktopUpdateSyncService(desktopReleaseStore, buildRuntimeSpec(liveDuCfg))
  desktopUpdateSync.onReleasePublished ??= (version) => {
    enqueueDesktopUpdateChecks(streamHub, version)
  }

  const handleDesktopUpdatesChange = async (section: Record<string, unknown>) => {
    liveDuCfg = parseDesktopUpdatesConfig(section, liveDuCfg.dir)
    if (options.onDesktopUpdatesChange) {
      await options.onDesktopUpdatesChange(section)
    } else {
      await desktopUpdateSync.reconfigure(buildRuntimeSpec(liveDuCfg))
    }
  }

  function tokensMatchConstantTime(supplied: string, expected: string): boolean {
    const a = createHash('sha256').update(supplied, 'utf8').digest()
    const b = createHash('sha256').update(expected, 'utf8').digest()
    return timingSafeEqual(a, b)
  }

  function requireDesktopAdminAuth(
    authHeader: string | undefined,
  ): { ok: true } | { ok: false; status: 401 | 403 | 503; detail: string } {
    const candidates = [
      liveDuCfg.admin_token,
      options.adminToken ?? config.admin.token ?? process.env['ADMIN__TOKEN'] ?? '',
    ]
      .map((t) => t.trim())
      .filter(Boolean)
    if (candidates.length === 0) {
      return { ok: false, status: 503, detail: tr('api.auth.desktop_token_unconfigured') }
    }
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, status: 401, detail: tr('api.auth.bearer_token_missing') }
    }
    const supplied = authHeader.slice('Bearer '.length)
    if (!candidates.some((expected) => tokensMatchConstantTime(supplied, expected))) {
      return { ok: false, status: 403, detail: tr('api.auth.bearer_token_invalid') }
    }
    return { ok: true }
  }

  function requireFeedAuth(
    authHeader: string | undefined,
  ): { ok: true } | { ok: false; status: 401 | 403 | 404; detail: string } {
    const token = liveDuCfg.feed_token
    if (!token) {
      return { ok: false, status: 404, detail: tr('api.desktop.feed_disabled') }
    }
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, status: 401, detail: tr('api.auth.invalid_bearer') }
    }
    const supplied = authHeader.slice('Bearer '.length).trim()
    if (!tokensMatchConstantTime(supplied, token)) {
      return { ok: false, status: 403, detail: tr('api.auth.forbidden') }
    }
    return { ok: true }
  }

  function desktopStoreErrorResponse(err: unknown): {
    status: 400 | 404 | 409 | 422
    detail: string
  } {
    if (err instanceof ReleaseNotFoundError) return { status: 404, detail: err.message }
    if (err instanceof ReleaseExistsError) return { status: 409, detail: err.message }
    if (err instanceof UnsafePathError) return { status: 400, detail: err.message }
    if (err instanceof InvalidReleaseDataError) return { status: 422, detail: err.message }
    return {
      status: 400,
      detail: err instanceof Error ? err.message : String(err),
    }
  }

  /** Absolute updater asset link; requests relayed through Relay get the public Relay base. */
  function desktopAssetUrl(
    c: { req: { url: string; header: (k: string) => string | undefined } },
    version: string,
    filename: string,
  ): string {
    return desktopUpdateAssetUrl(c.req.url, (name) => c.req.header(name), version, filename)
  }

  app.post('/api/communicate/register', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const kind = typeof body?.['kind'] === 'string' ? body['kind'] : ''
    const clientId = typeof body?.['client_id'] === 'string' ? body['client_id'] : ''
    if (!kind || !clientId) {
      return c.json({ detail: 'kind and client_id are required' }, 422)
    }
    if (kind !== 'coworker-desktop') {
      return c.json({ detail: tr('api.desktop.registration_kind_unsupported') }, 422)
    }
    const auth = requireCommunicationAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    const rawMeta = body?.['metadata']
    const metadata =
      rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : {}
    const versions = metadata['protocol_versions']
    if (!Array.isArray(versions) || !versions.includes(1)) {
      return c.json({ detail: tr('api.desktop.protocol_incompatible') }, 422)
    }
    try {
      const displayName = typeof body?.['display_name'] === 'string' ? body['display_name'] : ''
      const result = streamHub.registerParticipant({
        kind,
        client_id: clientId,
        display_name: displayName,
        metadata,
      })
      return c.json({ ...result, negotiated_protocol_version: 1 })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 422)
    }
  })

  app.get('/api/communicate/register', (c) => {
    const auth = requireCommunicationAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    return c.json({ registrations: streamHub.listRegistrations() })
  })

  app.delete('/api/communicate/register/:registration_id', (c) => {
    const auth = requireCommunicationAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    try {
      const deleted = streamHub.deleteRegistration(c.req.param('registration_id'))
      return c.json({ deleted })
    } catch (err) {
      if (err instanceof RegistrationNotFoundError) {
        return c.json({ detail: tr('api.desktop.registration_missing') }, 404)
      }
      if (err instanceof RegistrationActiveError) {
        return c.json({ detail: err.message }, 409)
      }
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/desktop-updates/releases', async (c) => {
    const auth = requireDesktopAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const rawVersion = typeof body?.['version'] === 'string' ? body['version'] : ''
    if (!rawVersion.trim()) return c.json({ detail: tr('api.desktop.version_semver') }, 422)
    try {
      const normalized = normalizeVersion(rawVersion)
      const release = await desktopReleaseStore.createRelease(normalized, {
        notes: typeof body?.['notes'] === 'string' ? body['notes'] : '',
        pub_date: typeof body?.['pub_date'] === 'string' ? body['pub_date'] : '',
      })
      return c.json(release)
    } catch (err) {
      if (err instanceof UnsafePathError) {
        return c.json({ detail: tr('api.desktop.version_semver') }, 422)
      }
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  })

  app.get('/api/desktop-updates/releases', async (c) => {
    const auth = requireDesktopAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    try {
      const releases = await desktopReleaseStore.listReleases()
      const latest = await desktopReleaseStore.readLatest()
      return c.json({
        latest_version: latest?.version ?? null,
        releases: releases.map(summarizeDesktopRelease),
      })
    } catch (err) {
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  })

  app.get('/api/desktop-updates/releases/:version', async (c) => {
    const auth = requireDesktopAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    try {
      const normalized = normalizeVersion(c.req.param('version'))
      return c.json(await desktopReleaseStore.readRelease(normalized))
    } catch (err) {
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  })

  app.post('/api/desktop-updates/releases/:version/assets', async (c) => {
    const auth = requireDesktopAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    try {
      const normalized = normalizeVersion(c.req.param('version'))
      const form = await c.req.formData()
      const platform = String(form.get('platform') ?? '')
      const signature = String(form.get('signature') ?? '')
      const kind = String(form.get('kind') ?? 'updater')
      const fileEntry = form.get('file')
      if (!(fileEntry instanceof File)) {
        return c.json({ detail: 'file upload is required' }, 422)
      }
      const bytes = new Uint8Array(await fileEntry.arrayBuffer())
      const updated = await desktopReleaseStore.uploadAsset(normalized, {
        platform,
        signature,
        kind,
        filename: fileEntry.name || '',
        content: bytes,
      })
      return c.json(updated)
    } catch (err) {
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  })

  const handlePublishOrRollback = async (c: {
    req: {
      url: string
      header: (k: string) => string | undefined
      param: (k: string) => string
      json: () => Promise<unknown>
    }
    json: (data: unknown, status?: number) => Response
  }) => {
    const auth = requireDesktopAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const rawPlatforms = body?.['platforms']
    const platforms = Array.isArray(rawPlatforms) ? rawPlatforms.map((p) => String(p)) : null
    try {
      const normalized = normalizeVersion(c.req.param('version'))
      const result = await desktopReleaseStore.publishRelease(normalized, platforms)
      const latestPlatforms: Record<string, { url: string; signature: string }> = {}
      for (const [platform, asset] of Object.entries(result.latest.platforms)) {
        latestPlatforms[platform] = {
          url: desktopAssetUrl(c, result.latest.version, asset.file),
          signature: asset.signature,
        }
      }
      return c.json({
        version: result.latest.version,
        notes: result.latest.notes,
        pub_date: result.latest.pub_date,
        platforms: latestPlatforms,
        push: enqueueDesktopUpdateChecks(streamHub, result.latest.version),
      })
    } catch (err) {
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  }

  app.post('/api/desktop-updates/releases/:version/publish', handlePublishOrRollback)
  app.post('/api/desktop-updates/releases/:version/rollback', handlePublishOrRollback)

  app.get('/api/desktop-updates/feed/v1/releases', async (c) => {
    const auth = requireFeedAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    const rawLimit = Number(c.req.query('limit') ?? '20')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20
    try {
      const all = await desktopReleaseStore.listReleases()
      const payload = {
        schema_version: 1,
        releases: all
          .filter((r) => r.published === true)
          .slice(0, limit)
          .map((r) => {
            const src = r.source && typeof r.source === 'object' ? r.source : {}
            return {
              id: r.version,
              version: r.version,
              notes: String(r.notes ?? ''),
              pub_date: String(r.pub_date || r.updated_at || ''),
              prerelease: Boolean((src as Record<string, unknown>)['prerelease']),
              manifest_url: `/api/desktop-updates/feed/v1/releases/${encodeURIComponent(r.version)}`,
            }
          }),
      }
      const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
      const etag = `"sha256:${digest}"`
      if (c.req.header('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } })
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: etag },
      })
    } catch (err) {
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  })

  app.get('/api/desktop-updates/feed/v1/releases/:version', async (c) => {
    const auth = requireFeedAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    try {
      const normalized = normalizeVersion(c.req.param('version'))
      const release = await desktopReleaseStore.readRelease(normalized)
      if (release.published !== true) {
        return c.json({ detail: tr('api.desktop.release_missing') }, 404)
      }
      const payload = await buildPublishedReleaseManifest(desktopReleaseStore, release)
      const etag = `"${payload.release.revision}"`
      if (c.req.header('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } })
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: etag },
      })
    } catch (err) {
      const mapped = desktopStoreErrorResponse(err)
      return c.json({ detail: mapped.detail }, mapped.status)
    }
  })

  const serveDesktopAsset = async (c: Context) => {
    try {
      const normalized = normalizeVersion(c.req.param('version') ?? '')
      const release = await desktopReleaseStore.readRelease(normalized)
      if (release.published !== true) {
        const auth = requireDesktopAdminAuth(c.req.header('authorization'))
        if (!auth.ok) {
          if (!c.req.header('authorization')) {
            return c.json({ detail: tr('api.desktop.update_asset_missing') }, 404)
          }
          return c.json({ detail: auth.detail }, auth.status)
        }
      }
      const assetFile = desktopReleaseStore.assetPath(normalized, c.req.param('filename') ?? '')
      if (!existsSync(assetFile) || !statSync(assetFile).isFile()) {
        return c.json({ detail: tr('api.desktop.update_asset_missing') }, 404)
      }
      // Same headers as Python's `FileResponse`: media type, ETag, Last-Modified, Range.
      return buildAssetFileResponse({
        filePath: assetFile,
        range: c.req.header('range'),
        ifRange: c.req.header('if-range'),
        head: c.req.method === 'HEAD',
      })
    } catch (err) {
      if (err instanceof DesktopReleaseStoreError) {
        const mapped = desktopStoreErrorResponse(err)
        return c.json({ detail: mapped.detail }, mapped.status)
      }
      return c.json({ detail: tr('api.desktop.update_asset_missing') }, 404)
    }
  }
  // A GET route also answers HEAD, as Starlette's `Route` does.
  app.on(['GET', 'HEAD'], '/api/desktop-updates/assets/:version/:filename', serveDesktopAsset)

  app.get('/api/desktop-updates/statistics', async (c) => {
    const auth = requireDesktopAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    const latest = await desktopReleaseStore.readLatest().catch(() => null)
    const latestVersion = latest?.version ? String(latest.version).trim() || null : null
    return c.json(
      buildDesktopVersionStatistics(
        streamHub.registrationRecords(),
        new Set(streamHub.connectedParticipants()),
        latestVersion,
      ),
    )
  })

  app.get('/api/desktop-updates/:target/:arch/:current_version', async (c) => {
    const latest = await desktopReleaseStore.readLatest().catch(() => null)
    if (
      !latest ||
      !latest.version ||
      !isNewerVersion(latest.version, c.req.param('current_version'))
    ) {
      return new Response(null, { status: 204 })
    }
    const platform = `${c.req.param('target')}-${c.req.param('arch')}`
    const asset = latest.platforms?.[platform]
    if (!asset) return new Response(null, { status: 204 })
    let filename = String(asset.file ?? '')
    if (!filename) {
      const rel = await desktopReleaseStore.readReleaseOrNone(latest.version).catch(() => null)
      filename = String(rel?.platforms?.[platform]?.file ?? '')
    }
    const url = filename ? desktopAssetUrl(c, latest.version, filename) : String(asset.url ?? '')
    const signature = String(asset.signature ?? '')
    if (!url || !signature) return new Response(null, { status: 204 })
    return c.json({
      version: latest.version,
      pub_date: latest.pub_date ?? '',
      url,
      signature,
      notes: latest.notes ?? '',
    })
  })

  // External webhook callbacks. These routes are deliberately independent of
  // `API__COMMUNICATION_TOKEN` and the admin token: possession of the
  // 256-bit trigger token is the authorization. `TRIGGER__ENABLE_WEBHOOK=false`
  // makes the routes indistinguishable from a missing one.
  const webhookRuntimeConfig =
    options.triggerConfig ?? runtime.triggerEngine?.config ?? loadTriggerRuntimeConfig()

  const activeWebhookSources = (): WebhookTriggerSource[] => {
    const sources: WebhookTriggerSource[] = []
    if (runtime.webhookTriggerSource) sources.push(runtime.webhookTriggerSource)
    if (options.sprites) {
      for (const manifest of options.sprites.listActive()) {
        const handle = options.sprites.get(manifest.id)
        if (handle?.webhookTriggerSource) sources.push(handle.webhookTriggerSource)
      }
    }
    return sources
  }

  const handleWebhook = async (c: Context) => {
    if (!webhookRuntimeConfig.enableWebhook) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    const headerToken = c.req.header('x-coworker-trigger-token')
    const token = (c.req.param('token') ?? headerToken ?? '').trim()
    if (!token) return c.json({ detail: 'Not Found' }, 404)

    const body = await readWebhookBody(c, webhookRuntimeConfig.webhookMaxBodyBytes)
    if (!body.ok) return c.json({ detail: 'Payload Too Large' }, 413)

    const contentType = c.req.header('content-type')
    const remoteHint = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? undefined
    for (const source of activeWebhookSources()) {
      if (!source.hasToken(token)) continue
      const result = source.receive(token, {
        bodyText: body.text,
        ...(contentType ? { contentType } : {}),
        method: c.req.method,
        ...(remoteHint ? { remoteHint } : {}),
      })
      switch (result.status) {
        case 'accepted':
          return c.json({ accepted: true, trigger_id: result.triggerId }, 202)
        case 'filtered':
          return c.json({ accepted: false, filtered: true }, 200)
        case 'rate_limited':
          return c.json({ detail: 'Rate limit exceeded' }, 429)
        case 'disabled':
        case 'not_found':
          // The token may belong to a later runtime in the list.
          continue
      }
    }
    return c.json({ detail: 'Not Found' }, 404)
  }

  app.post('/api/triggers/webhook/:token', handleWebhook)
  app.post('/api/triggers/webhook', handleWebhook)

  app.route(
    '/v1',
    createOpenAICompatRouter({
      runtime,
      tokens,
      openaiChannel: options.openaiChannel,
    }),
  )
  app.route(
    '/api/admin',
    createAdminRouter({
      config,
      inheritedConfig: options.inheritedConfig,
      runtime,
      tokens,
      streamHub,
      channels: options.channels,
      progressCoordinator: options.progressCoordinator,
      openaiChannel: options.openaiChannel,
      telegramManager: options.telegramManager,
      wecomManager: options.wecomManager,
      weixinManager: options.weixinManager,
      alarms: options.alarms,
      bubbles: options.bubbles,
      subconscious: options.subconscious,
      sprites: options.sprites,
      memoryMigration: options.memoryMigration,
      auditStore: options.auditStore,
      backupDirs,
      trafficStore,
      interactionLogStore,
      workspaceRoot: options.workspaceRoot,
      adminToken: options.adminToken,
      resolvedDirs: options.resolvedDirs,
      relayClient: options.relayClient,
      tunnelManager: options.tunnelManager,
      desktopUpdateSync,
      getTunnelUrl: options.getTunnelUrl,
      onWebSearchChange: options.onWebSearchChange,
      onBubbleThinkingChange: options.onBubbleThinkingChange,
      onDesktopUpdatesChange: handleDesktopUpdatesChange,
    }),
  )
  mountStaticSpa(app, options.webDistDir)

  return app
}
