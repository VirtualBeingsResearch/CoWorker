import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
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
import type {
  AgentRuntime,
  AttentionControl,
  AttentionMode,
  AttentionRouter,
  AttentionRuleInput,
  CommunicationTokenRegistry,
  MailboxStore,
  ImRuntime,
} from '@coworker/core'
import {
  isAttentionMode,
  isAttentionRoute,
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
  getPublicUnreadSummaries,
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
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import { resolveDesktopRegistryDir } from './adminConfigSnapshot.js'
import { createAdminRouter } from './adminRoutes.js'
import { ackImFrames, receiveImFrame, streamImFrames } from './imRoutes.js'
import { detectTailscaleHttpsCandidates } from './tailscale.js'
import type { AdminAuditStore } from './auditLog.js'
import {
  listAllBackupEntries,
  memoryDbDirOf,
  resolveBackupSearchDirs,
  restoreEmergencyBackup,
} from './backupHelpers.js'
import { createOpenAICompatRouter } from './openaiCompat.js'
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
  mailbox?: MailboxStore
  attentionRouter?: AttentionRouter
  attentionControl?: AttentionControl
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
  getTunnelUrl?: () => string
  getImPublicEndpoint?: () => string | null
  setImPublicEndpoint?: (endpoint: string | null) => void
  detectEndpointCandidates?: typeof detectTailscaleHttpsCandidates
  bootstrapReconnectProof?: string
  im?: ImRuntime
  pluginHost?: CoworkerPluginHost
  onWebSearchChange?: (next: WebSearchProviderConfig) => void
  onBubbleThinkingChange?: (thinking: boolean) => void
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
    (method === 'POST' && pathname === '/a2a') ||
    (method === 'GET' && pathname === '/a2a/stream') ||
    (method === 'POST' && pathname === '/a2a/ack')
  ) {
    return true
  }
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
    if (
      !runtime.state.setup_mode ||
      setupRequestAllowed(c.req.method, c.req.path) ||
      Boolean(options.pluginHost?.publicHttp.isAllowedBeforeSetup(c.req.method, c.req.path))
    ) {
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
          'X-IM-Node-Id',
          'X-IM-Timestamp',
          'X-IM-Signature',
          'X-IM-Pair-Token-Id',
          'X-IM-Pair-Proof',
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

  /**
   * Communication-token guard for the room/mailbox/attention routes that Relay
   * is allowed to forward. The route policy and token policy intentionally
   * mirror each other.
   */
  function communicationEndpointAuth(c: Context): Response | null {
    if (!tokens.isExplicit && !isRelayRequest(c)) return null
    const auth = requireCommunicationAuth(c.req.header('authorization'))
    if (auth.ok) return null
    return c.json({ detail: auth.detail }, auth.status)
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
          node_id: options.im?.publicIdentity.node_id,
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
        node_id: options.im?.publicIdentity.node_id,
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
      node_id: options.im?.publicIdentity.node_id,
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

  function tokensMatchConstantTime(supplied: string, expected: string): boolean {
    const a = createHash('sha256').update(supplied, 'utf8').digest()
    const b = createHash('sha256').update(expected, 'utf8').digest()
    return timingSafeEqual(a, b)
  }

  /**
   * Local administration guard for attention-control writes. The administrator
   * token is the only credential; `DESKTOP_UPDATES__ADMIN_TOKEN` remains a
   * legacy fallback for installations that predate `ADMIN__TOKEN`.
   */
  function requireAdminAuth(
    authHeader: string | undefined,
  ): { ok: true } | { ok: false; status: 401 | 403 | 503; detail: string } {
    const candidates = [
      options.adminToken ?? config.admin.token ?? process.env['ADMIN__TOKEN'] ?? '',
      process.env['DESKTOP_UPDATES__ADMIN_TOKEN'] ?? '',
    ]
      .map((t) => t.trim())
      .filter(Boolean)
    if (candidates.length === 0) {
      return { ok: false, status: 503, detail: tr('api.auth.admin_token_unconfigured') }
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

  const isValidAttentionOwner = (owner: string): boolean =>
    owner === 'main' || /^sprite:[a-z0-9][a-z0-9_-]{0,47}$/.test(owner)

  const attentionOwnerExists = (owner: string): boolean => {
    try {
      options.attentionControl?.inspectOwner(owner)
      return Boolean(options.attentionControl)
    } catch {
      return false
    }
  }

  const jsonObjectBody = async (c: Context): Promise<Record<string, unknown> | null> => {
    const raw = await c.req.json().catch(() => null)
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null
  }

  function mutationError(c: Context, err: unknown): Response {
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
  }

  app.get('/api/mailbox/unread', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.mailbox) return c.json({ detail: tr('room.api.attention_unavailable') }, 503)
    const owner = c.req.query('owner')?.trim() || 'main'
    if (!isValidAttentionOwner(owner)) {
      return c.json({ detail: tr('room.api.mailbox_owner_invalid') }, 400)
    }
    return c.json({
      owner_id: owner,
      channels: getPublicUnreadSummaries(options.mailbox, owner),
    })
  })

  app.get('/api/attention/snapshot', (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.attentionControl) {
      if (!options.attentionRouter) {
        return c.json({ detail: tr('room.api.attention_unavailable') }, 503)
      }
      return c.json({
        owners: options.attentionRouter
          .listOwners()
          .map((owner) => owner.scorer.inspect())
          .sort((a, b) => a.owner_id.localeCompare(b.owner_id)),
        generated_at: new Date().toISOString(),
      })
    }
    return c.json({
      owners: options.attentionControl.snapshot(),
      generated_at: options.attentionControl.generatedAt(),
    })
  })

  app.post('/api/admin/attention/:owner_id/lock', async (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.attentionControl) {
      return c.json({ detail: tr('room.api.attention_unavailable') }, 503)
    }
    const owner = c.req.param('owner_id') ?? ''
    if (!isValidAttentionOwner(owner) || !attentionOwnerExists(owner)) {
      return c.json({ detail: tr('room.api.invalid_owner', { owner }) }, 404)
    }
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const channel = typeof body['channel_key'] === 'string' ? body['channel_key'].trim() : ''
    if (!channel) return c.json({ detail: tr('room.api.channel_required') }, 422)
    const rawMode = body['mode']
    if (rawMode !== undefined && rawMode !== null && !isAttentionMode(rawMode)) {
      return c.json({ detail: tr('attention.control.mode_invalid') }, 422)
    }
    try {
      const inspection = options.attentionControl.setL0Lock(
        owner,
        channel,
        rawMode === undefined || rawMode === null ? null : (rawMode as AttentionMode),
        typeof body['reason'] === 'string' ? body['reason'] : undefined,
      )
      return c.json(inspection)
    } catch (err) {
      return mutationError(c, err)
    }
  })

  app.post('/api/admin/attention/:owner_id/policy', async (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.attentionControl) {
      return c.json({ detail: tr('room.api.attention_unavailable') }, 503)
    }
    const owner = c.req.param('owner_id') ?? ''
    if (!isValidAttentionOwner(owner) || !attentionOwnerExists(owner)) {
      return c.json({ detail: tr('room.api.invalid_owner', { owner }) }, 404)
    }
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    let changed = false
    const patch: {
      channel_key?: string
      mode?: AttentionMode
      active_focus?: string[]
      rule?: AttentionRuleInput
      remove_rule_id?: string
    } = {}
    if (body['channel_key'] !== undefined) {
      if (typeof body['channel_key'] !== 'string' || !body['channel_key'].trim()) {
        return c.json({ detail: tr('room.api.channel_required') }, 422)
      }
      patch.channel_key = body['channel_key'].trim()
      changed = true
    }
    if (body['mode'] !== undefined) {
      if (!isAttentionMode(body['mode'])) {
        return c.json({ detail: tr('attention.control.mode_invalid') }, 422)
      }
      patch.mode = body['mode']
      changed = true
    }
    if (body['active_focus'] !== undefined) {
      if (
        !Array.isArray(body['active_focus']) ||
        body['active_focus'].some((item) => typeof item !== 'string')
      ) {
        return c.json({ detail: tr('attention.control.focus_invalid') }, 422)
      }
      patch.active_focus = (body['active_focus'] as string[]).map((item) => item.trim())
      changed = true
    }
    if (body['rule'] !== undefined) {
      const rawRule = body['rule']
      if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
        return c.json({ detail: tr('attention.control.rule_invalid') }, 422)
      }
      const record = rawRule as Record<string, unknown>
      if (
        (record['kind'] !== 'keyword' &&
          record['kind'] !== 'sender' &&
          record['kind'] !== 'channel') ||
        typeof record['pattern'] !== 'string' ||
        !record['pattern'].trim()
      ) {
        return c.json({ detail: tr('attention.control.rule_invalid') }, 422)
      }
      if (record['route'] !== undefined && !isAttentionRoute(record['route'])) {
        return c.json({ detail: tr('attention.control.rule_invalid') }, 422)
      }
      patch.rule = {
        kind: record['kind'],
        pattern: record['pattern'].trim(),
        ...(typeof record['id'] === 'string' && record['id'].trim()
          ? { id: record['id'].trim() }
          : {}),
        ...(record['delta'] !== undefined ? { delta: Number(record['delta']) } : {}),
        ...(record['route'] !== undefined && isAttentionRoute(record['route'])
          ? { route: record['route'] }
          : {}),
        ...(record['enabled'] === false ? { enabled: false } : {}),
      }
      changed = true
    }
    if (body['remove_rule_id'] !== undefined) {
      if (typeof body['remove_rule_id'] !== 'string') {
        return c.json({ detail: tr('attention.control.rule_invalid') }, 422)
      }
      patch.remove_rule_id = body['remove_rule_id'].trim()
      changed = true
    }
    if (!changed) return c.json({ detail: tr('attention.control.set_nothing') }, 422)
    try {
      return c.json(options.attentionControl.updatePolicy(owner, patch))
    } catch (err) {
      return mutationError(c, err)
    }
  })

  const adminImAuth = (c: Context): Response | null => {
    const adminToken = options.adminToken ?? config.admin.token
    if (!adminToken.trim()) return c.json({ detail: tr('api.auth.admin_token_unconfigured') }, 503)
    const authorization = c.req.header('authorization')
    if (!authorization?.startsWith('Bearer '))
      return c.json({ detail: tr('api.auth.admin_token_missing') }, 401)
    if (!tokensMatchConstantTime(authorization.slice('Bearer '.length), adminToken)) {
      return c.json({ detail: tr('api.auth.admin_token_invalid') }, 403)
    }
    return null
  }
  const imUnavailable = (c: Context) =>
    c.json({ error: { code: 'im_unavailable', message: tr('api.im.unavailable') } }, 503)
  const imError = (c: Context, error: unknown) => {
    const status =
      typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status: unknown }).status)
        : 400
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code: unknown }).code)
        : 'invalid_request'
    const codeStatus: Record<string, number> = {
      not_room_member: 403,
      unknown_target_actor: 404,
      room_not_found: 404,
      invite_not_found: 404,
      invalid_quota: 422,
      room_upload_limit_exceeded: 422,
      im_pair_invite_invalid: 400,
      im_pair_invite_limit: 429,
      im_pair_invite_expired: 410,
      im_pair_invite_rejected: 401,
      im_pair_request_not_found: 404,
      im_pair_request_expired: 410,
      im_peer_disabled: 409,
      im_pair_queue_full: 429,
    }
    const codeMessageKey: Record<string, string> = {
      im_pair_invite_invalid: 'api.im.pair_invite_invalid',
      im_pair_invite_limit: 'api.im.pair_invite_limit',
      im_pair_invite_expired: 'api.im.pair_invite_expired',
      im_pair_invite_rejected: 'api.im.pair_invite_rejected',
      im_pair_request_not_found: 'api.im.pair_request_not_found',
      im_pair_request_expired: 'api.im.pair_request_expired',
      im_peer_disabled: 'api.im.pair_peer_disabled',
      im_pair_queue_full: 'api.im.pair_queue_full',
    }
    const lowerCode = code.toLowerCase()
    const mappedStatus = codeStatus[lowerCode] ?? status
    const responseStatus = mappedStatus >= 400 && mappedStatus <= 599 ? mappedStatus : 400
    const specificKey = codeMessageKey[lowerCode]
    const message = specificKey
      ? tr(specificKey)
      : responseStatus === 403
        ? tr('api.im.forbidden')
        : responseStatus >= 500
          ? tr('api.im.internal_error')
          : tr('api.im.invalid_request')
    return c.json({ error: { code, message } }, responseStatus as ContentfulStatusCode)
  }
  const imBody = async (c: Context) => jsonObjectBody(c)

  const validImEndpoint = (value: string): boolean => {
    try {
      const url = new URL(value)
      if (url.username || url.password || url.hash) return false
      return (
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname.toLowerCase()))
      )
    } catch {
      return false
    }
  }
  const validImSettingsPatch = (body: Record<string, unknown>): boolean => {
    const boolKeys = ['allow_auto_join_rooms', 'allow_relay', 'relay_locked']
    if (boolKeys.some((key) => body[key] !== undefined && typeof body[key] !== 'boolean'))
      return false
    if (
      body['max_auto_hops'] !== undefined &&
      (!Number.isInteger(body['max_auto_hops']) ||
        Number(body['max_auto_hops']) < 0 ||
        Number(body['max_auto_hops']) > 1000)
    )
      return false
    if (
      body['wait_timeout_ms'] !== undefined &&
      (typeof body['wait_timeout_ms'] !== 'number' ||
        !Number.isFinite(body['wait_timeout_ms']) ||
        Number(body['wait_timeout_ms']) < 0 ||
        Number(body['wait_timeout_ms']) > 60_000)
    )
      return false
    const sprites = body['exposed_sprites']
    if (
      sprites !== undefined &&
      sprites !== 'all' &&
      sprites !== 'none' &&
      (!Array.isArray(sprites) || sprites.some((item) => typeof item !== 'string' || !item.trim()))
    )
      return false
    const capabilities = body['capabilities']
    if (capabilities !== undefined) {
      if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))
        return false
      const record = capabilities as Record<string, unknown>
      if (Object.keys(record).some((key) => !['participant', 'relay', 'host'].includes(key)))
        return false
      if (Object.values(record).some((value) => typeof value !== 'boolean')) return false
    }
    return true
  }

  app.get('/api/admin/im/node', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({
      identity: options.im.publicIdentity,
      name: options.im.name,
      settings: options.im.settings(),
      card: await options.im.card(),
    })
  })
  app.get('/api/admin/im/pairing', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    try {
      return c.json({ pairing_code: await options.im.pairingCode(), card: await options.im.card() })
    } catch (error) {
      return imError(c, error)
    }
  })
  const imDiagnoseContext = () => {
    const relaySnap = options.relayClient?.snapshot(false)
    const relayConnected = relaySnap?.['status'] === 'connected'
    const relayUrl =
      typeof relaySnap?.['public_base_url'] === 'string' && relaySnap['public_base_url']
        ? relaySnap['public_base_url']
        : null
    const tunnelUrl = options.getTunnelUrl?.() || options.tunnelManager?.url || null
    return { tunnelUrl, relayConnected, relayUrl }
  }
  app.post('/api/admin/im/inspect', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    if (!body || typeof body['pairing_code'] !== 'string') {
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    }
    return c.json(await options.im.inspectPairingCode(body['pairing_code']))
  })
  app.get('/api/admin/im/diagnose', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json(await options.im.diagnose(imDiagnoseContext()))
  })
  const normalizeImA2aEndpoint = (raw: string | null | undefined): string | null => {
    const trimmed = raw?.trim()
    if (!trimmed || !trimmed.toLowerCase().startsWith('https://')) return null
    try {
      const parsed = new URL(trimmed)
      if (parsed.username || parsed.password) return null
      const base = parsed.pathname.replace(/\/+$/u, '')
      parsed.pathname = base.endsWith('/a2a') ? base : `${base}/a2a`
      return parsed.href
    } catch {
      return null
    }
  }
  const inferTunnelMode = (tunnelUrl: string | null): 'named' | 'quick' | null => {
    if (!tunnelUrl) return null
    const snapMode = options.tunnelManager?.snapshot()?.['mode']
    if (snapMode === 'quick' || snapMode === 'named') return snapMode
    try {
      return new URL(tunnelUrl).hostname.toLowerCase().endsWith('.trycloudflare.com')
        ? 'quick'
        : 'named'
    } catch {
      return 'named'
    }
  }
  const buildImNetworkView = async () => {
    const ctx = imDiagnoseContext()
    const diagnosis = await options.im!.diagnose(ctx)
    const manualEndpoint = options.getImPublicEndpoint?.() ?? null
    const autoTunnelEndpoint = normalizeImA2aEndpoint(ctx.tunnelUrl)
    const effectiveEndpoint = manualEndpoint ?? autoTunnelEndpoint ?? null
    const endpointSource: 'manual' | 'tunnel' | 'none' = manualEndpoint
      ? 'manual'
      : autoTunnelEndpoint
        ? 'tunnel'
        : 'none'
    const detect = options.detectEndpointCandidates ?? detectTailscaleHttpsCandidates
    const tailscaleCandidates = (await detect()).filter((c) => c.url !== effectiveEndpoint)
    const candidates = [
      ...(autoTunnelEndpoint && manualEndpoint && manualEndpoint !== autoTunnelEndpoint
        ? [
            {
              kind: 'tunnel' as const,
              label: 'Cloudflare Tunnel',
              url: autoTunnelEndpoint,
            },
          ]
        : []),
      ...tailscaleCandidates,
    ]
    return {
      public_endpoint: manualEndpoint,
      effective_endpoint: effectiveEndpoint,
      endpoint_source: endpointSource,
      endpoints: diagnosis.node.endpoints,
      scope: diagnosis.node.scope,
      reachability: diagnosis.node.reachability,
      tunnel_url: ctx.tunnelUrl,
      tunnel_mode: inferTunnelMode(ctx.tunnelUrl),
      relay_connected: ctx.relayConnected,
      relay_url: ctx.relayUrl,
      candidates,
    }
  }
  app.get('/api/admin/im/network', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json(await buildImNetworkView())
  })
  app.patch('/api/admin/im/network', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    if (!body || !('public_endpoint' in body)) {
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    }
    const raw = body['public_endpoint']
    let normalized: string | null = null
    if (raw !== null && raw !== '') {
      if (typeof raw !== 'string') {
        return c.json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      const trimmed = raw.trim()
      if (!validImEndpoint(trimmed) || !trimmed.toLowerCase().startsWith('https://')) {
        return c.json(
          { error: { code: 'invalid_endpoint', message: tr('api.im.invalid_request') } },
          400,
        )
      }
      const parsed = new URL(trimmed)
      const base = parsed.pathname.replace(/\/+$/u, '')
      parsed.pathname = base.endsWith('/a2a') ? base : `${base}/a2a`
      normalized = parsed.href
    }
    options.setImPublicEndpoint?.(normalized)
    return c.json({
      ...(await buildImNetworkView()),
      pairing_code: await options.im.pairingCode(),
      card: await options.im.card(),
    })
  })
  app.patch('/api/admin/im/settings', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    if (!body)
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    const allowed = new Set([
      'capabilities',
      'exposed_sprites',
      'allow_auto_join_rooms',
      'allow_relay',
      'relay_locked',
      'max_auto_hops',
      'wait_timeout_ms',
    ])
    if (Object.keys(body).some((key) => !allowed.has(key)) || !validImSettingsPatch(body))
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    try {
      return c.json(await options.im.configure(body as Parameters<ImRuntime['configure']>[0]))
    } catch (error) {
      return imError(c, error)
    }
  })
  const redactPeerRelayToken = (peer: unknown): unknown => {
    if (!peer || typeof peer !== 'object' || Array.isArray(peer)) return peer
    const record = { ...(peer as Record<string, unknown>) }
    const hadToken = typeof record['relay_token'] === 'string' && Boolean(record['relay_token'])
    delete record['relay_token']
    record['relay_token_configured'] =
      typeof record['relay_token_configured'] === 'boolean'
        ? record['relay_token_configured']
        : hadToken
    return record
  }
  app.get('/api/admin/im/peers', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({ peers: (await options.im.peers.list()).map(redactPeerRelayToken) })
  })
  app.post('/api/admin/im/peers', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    if (
      !body ||
      typeof body['pairing_code'] !== 'string' ||
      (body['note'] !== undefined && typeof body['note'] !== 'string')
    )
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    try {
      const result = await options.im.addPairingCode(body['pairing_code'], {
        ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
      })
      return c.json(
        { peer: redactPeerRelayToken(result.peer), pair_status: result.pair_status },
        201,
      )
    } catch (error) {
      return imError(c, error)
    }
  })
  app.post('/api/admin/im/peers/:node_id/resend-pairing', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    try {
      const result = await options.im.resendPairingRequest(c.req.param('node_id') ?? '')
      return c.json({ peer: redactPeerRelayToken(result.peer), pair_status: result.pair_status })
    } catch (error) {
      return imError(c, error)
    }
  })
  app.get('/api/admin/im/pair-invites', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({ invites: await options.im.listPairInvites() })
  })
  app.post('/api/admin/im/pair-invites', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = (await imBody(c)) ?? {}
    const allowed = new Set(['label', 'ttl_ms', 'max_uses', 'mode'])
    if (
      Object.keys(body).some((key) => !allowed.has(key)) ||
      (body['label'] !== undefined && typeof body['label'] !== 'string') ||
      (body['ttl_ms'] !== undefined && typeof body['ttl_ms'] !== 'number') ||
      (body['max_uses'] !== undefined && typeof body['max_uses'] !== 'number') ||
      (body['mode'] !== undefined && body['mode'] !== 'confirm' && body['mode'] !== 'auto_accept')
    ) {
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.pair_invite_invalid') } },
        400,
      )
    }
    try {
      const created = await options.im.createPairInvite({
        ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
        ...(typeof body['ttl_ms'] === 'number' ? { ttl_ms: body['ttl_ms'] } : {}),
        ...(typeof body['max_uses'] === 'number' ? { max_uses: body['max_uses'] } : {}),
        ...(body['mode'] === 'confirm' || body['mode'] === 'auto_accept'
          ? { mode: body['mode'] }
          : {}),
      })
      return c.json(created, 201)
    } catch (error) {
      return imError(c, error)
    }
  })
  app.delete('/api/admin/im/pair-invites/:token_id', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const revoked = await options.im.revokePairInvite(c.req.param('token_id') ?? '')
    if (!revoked) {
      return c.json({ error: { code: 'not_found', message: tr('api.im.invalid_request') } }, 404)
    }
    return c.json({ revoked: true })
  })
  app.get('/api/admin/im/pair-requests', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({ requests: await options.im.listPairRequests() })
  })
  app.post('/api/admin/im/pair-requests/:request_id/respond', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    if (
      !body ||
      (body['decision'] !== 'accept' && body['decision'] !== 'decline') ||
      (body['re_enable'] !== undefined && typeof body['re_enable'] !== 'boolean') ||
      (body['keep_loopback_endpoint'] !== undefined &&
        typeof body['keep_loopback_endpoint'] !== 'boolean')
    ) {
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    }
    const requestId = c.req.param('request_id') ?? ''
    try {
      if (body['decision'] === 'decline') {
        const request = await options.im.declinePairRequest(requestId)
        return c.json({ request })
      }
      const approved = await options.im.approvePairRequest(requestId, {
        ...(body['re_enable'] === true ? { reEnable: true } : {}),
        ...(body['keep_loopback_endpoint'] === true ? { keepLoopbackEndpoint: true } : {}),
      })
      return c.json({
        request: approved.request,
        peer: redactPeerRelayToken(approved.peer),
      })
    } catch (error) {
      return imError(c, error)
    }
  })
  app.patch('/api/admin/im/peers/:node_id', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    if (!body)
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    const patch: Record<string, unknown> = {}
    for (const key of ['enabled', 'allow_relay']) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean')
          return c.json(
            { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
            400,
          )
        patch[key] = body[key]
      }
    }
    for (const key of ['endpoint', 'via_node_id', 'relay_url']) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'string' || !(body[key] as string).trim())
          return c.json(
            { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
            400,
          )
        if (
          (key === 'endpoint' || key === 'relay_url') &&
          !validImEndpoint((body[key] as string).trim())
        )
          return c.json(
            { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
            400,
          )
        patch[key] = (body[key] as string).trim()
      }
    }
    if (body['relay_token'] !== undefined) {
      if (
        body['relay_token'] !== null &&
        (typeof body['relay_token'] !== 'string' || !body['relay_token'].trim())
      )
        return c.json(
          { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
          400,
        )
      patch['relay_token'] =
        body['relay_token'] === null ? null : (body['relay_token'] as string).trim()
    }
    try {
      const peer = await options.im.peers.update(
        c.req.param('node_id') ?? '',
        patch as Parameters<ImRuntime['peers']['update']>[1],
      )
      return c.json(redactPeerRelayToken(peer))
    } catch (error) {
      return imError(c, error)
    }
  })
  app.delete('/api/admin/im/peers/:node_id', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    try {
      // Unbind settles the room graph (memberships, owned rooms, remote views)
      // before the peer is removed, and reports what it cleaned up.
      const result = await options.im.removePeer(c.req.param('node_id') ?? '')
      return c.json({ deleted: true, ...result })
    } catch (error) {
      return imError(c, error)
    }
  })
  app.get('/api/admin/im/rooms', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const rooms = await options.im.rooms.listHosted()
    return c.json({
      rooms: rooms.map((room) => ({
        ...room,
        attachment_bytes: options.im!.attachments.usageBytes(room.room_id),
      })),
    })
  })
  app.get('/api/admin/im/rooms/:room_id/audit', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const actor = c.req.query('actor')
    if (!actor)
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    try {
      return c.json(await options.im.rooms.audit(c.req.param('room_id') ?? '', actor))
    } catch (error) {
      return imError(c, error)
    }
  })
  app.patch('/api/admin/im/rooms/:room_id/quota', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    const body = await imBody(c)
    const bytes = body?.['quota_bytes']
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0)
      return c.json(
        { error: { code: 'invalid_request', message: tr('api.im.invalid_request') } },
        400,
      )
    try {
      return c.json(await options.im.rooms.setQuota(c.req.param('room_id') ?? '', bytes))
    } catch (error) {
      return imError(c, error)
    }
  })
  app.post('/api/admin/im/rooms/:room_id/retire', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    try {
      return c.json({ eviction_at: await options.im.rooms.retire(c.req.param('room_id') ?? '') })
    } catch (error) {
      return imError(c, error)
    }
  })
  app.post('/api/admin/im/rooms/:room_id/purge', (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({
      removed_chunks: options.im.attachments.purgeExpired(c.req.param('room_id') ?? ''),
    })
  })
  app.get('/api/admin/im/relay', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({
      health: await options.im.health(),
      attachment_bytes: options.im.attachments.usageBytes(),
    })
  })
  app.post('/api/admin/im/relay/flush', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    try {
      await options.im.flush()
      return c.json({ flushed: true })
    } catch (error) {
      return imError(c, error)
    }
  })
  app.post('/api/admin/im/relay/drop-expired-chat', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    try {
      await options.im.dropExpiredChat()
      return c.json({ dropped: true })
    } catch (error) {
      return imError(c, error)
    }
  })
  app.get('/api/admin/im/attention/:actor', (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    const actor = c.req.param('actor') ?? ''
    if (!isValidAttentionOwner(actor) || !attentionOwnerExists(actor))
      return c.json({ error: { code: 'not_found', message: tr('api.im.invalid_request') } }, 404)
    if (!options.im || !options.attentionControl) return imUnavailable(c)
    return c.json({
      policy: options.attentionControl.inspectOwner(actor),
      rooms: options.im.rooms.list(actor),
    })
  })
  app.get('/api/admin/im/attention/:actor/invites', async (c) => {
    const denied = adminImAuth(c)
    if (denied) return denied
    if (!options.im) return imUnavailable(c)
    return c.json({ invites: await options.im.rooms.listInvites(c.req.param('actor') ?? '') })
  })

  app.post('/api/admin/attention/:owner_id/rollback', async (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.attentionControl) {
      return c.json({ detail: tr('room.api.attention_unavailable') }, 503)
    }
    const owner = c.req.param('owner_id') ?? ''
    if (!isValidAttentionOwner(owner) || !attentionOwnerExists(owner)) {
      return c.json({ detail: tr('room.api.invalid_owner', { owner }) }, 404)
    }
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const version = Number(body['version'])
    if (!Number.isFinite(version) || !Number.isInteger(version) || version < 1) {
      return c.json({ detail: tr('room.api.version_required') }, 422)
    }
    try {
      return c.json(options.attentionControl.adminRollback(owner, version))
    } catch (err) {
      return mutationError(c, err)
    }
  })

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

  app.post('/a2a', (c) => receiveImFrame(c, options.im))
  app.get('/a2a/stream', (c) => streamImFrames(c, options.im))
  app.post('/a2a/ack', (c) => ackImFrames(c, options.im))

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
      auditStore: options.auditStore,
      backupDirs,
      trafficStore,
      interactionLogStore,
      workspaceRoot: options.workspaceRoot,
      adminToken: options.adminToken,
      resolvedDirs: options.resolvedDirs,
      relayClient: options.relayClient,
      tunnelManager: options.tunnelManager,
      pluginHost: options.pluginHost,
      getTunnelUrl: options.getTunnelUrl,
      onWebSearchChange: options.onWebSearchChange,
      onBubbleThinkingChange: options.onBubbleThinkingChange,
    }),
  )
  if (options.pluginHost) {
    const pluginHost = options.pluginHost
    app.all('*', async (c, next) => {
      if (pluginHost.publicHttp.size === 0) {
        await next()
        return
      }
      const bindings = c.env as
        | {
            incoming?: { socket?: { remoteAddress?: string } }
            server?: { incoming?: { socket?: { remoteAddress?: string } } }
          }
        | undefined
      const remoteAddress =
        bindings?.incoming?.socket?.remoteAddress ??
        bindings?.server?.incoming?.socket?.remoteAddress
      const response = await pluginHost.publicHttp.dispatch(c.req.raw, {
        pathname: c.req.path,
        ...(remoteAddress ? { remoteAddress } : {}),
      })
      if (response) return response
      await next()
    })
  }
  mountStaticSpa(app, options.webDistDir)

  return app
}
