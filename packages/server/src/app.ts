import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import {
  MessagePayloadSchema,
  ModelConfigPatchPayloadSchema,
  SwitchModelPayloadSchema,
} from '@coworker/contracts'
import {
  DesktopDispatcher,
  DetailStore,
  WORKBENCH_PROTOCOL_VERSION,
  isDesktopProtocolParticipant,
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
  AnalyticsStore,
  AttentionControl,
  AttentionMode,
  AttentionRouter,
  AttentionRuleInput,
  CommunicationTokenRegistry,
  MailboxStore,
  RoomAnalyticsVisibility,
  RoomAttachmentStore,
  RoomBoardItemStatus,
  RoomChannelPostPolicy,
  RoomHistoryMode,
  RoomKind,
  RoomManager,
  RoomMemberInput,
  RoomMemberKind,
  RoomPostInput,
  RoomRecord,
  RoomSnapshot,
  EndpointAddressMapping,
  A2aAgentCard,
  NodeIdentity,
  PeerManager,
  PendingRoomInvite,
  SignedPeerEnvelope,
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
  ROOM_ATTACHMENT_CHUNK_SIZE,
  RoomMigratedError,
  RuntimeEventCollector,
  type RuntimeConfig,
  type SpriteManager,
  spriteParticipantId,
  type SubconsciousScheduler,
  type TriggerRuntimeConfig,
  type TunnelManager,
  type WebhookTriggerSource,
  type WebSearchProviderConfig,
  verifyPeerRequestSignature,
  COWORKER_A2A_PEER_EXTENSION_URI,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { runMigrationPreflight } from '@coworker/migrate'
import { defaultWorkbenchDetailDir } from './adminConfigSnapshot.js'
import { createAdminRouter } from './adminRoutes.js'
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
  isDesktopRegistrationKind,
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

const MIGRATION_PROBE_TIMEOUT_MS = 3_000

/**
 * Network-level reachability probe for a migration target. Any HTTP response
 * below 500 (including 401/404) proves the endpoint is on the network; a
 * connection error or the short timeout means it is unreachable.
 */
async function probeMigrationEndpoint(baseUrl: string): Promise<boolean> {
  let base: URL
  try {
    base = new URL(baseUrl)
  } catch {
    return false
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return false
  const signal = AbortSignal.timeout(MIGRATION_PROBE_TIMEOUT_MS)
  for (const probePath of ['/status', '/.well-known/agent-card.json']) {
    try {
      const response = await fetch(`${base.href.replace(/\/+$/, '')}${probePath}`, {
        method: 'GET',
        redirect: 'manual',
        signal,
      })
      await response.body?.cancel()
      if (response.status < 500) return true
    } catch {
      // Try the alternate well-known path before declaring the host offline.
    }
  }
  return false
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
  rooms?: RoomManager
  roomAttachments?: RoomAttachmentStore
  analytics?: AnalyticsStore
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
  bootstrapReconnectProof?: string
  nodeIdentity?: NodeIdentity
  peers?: PeerManager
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
  const desktopDispatcher =
    options.desktopDispatcher ??
    new DesktopDispatcher(new DetailStore(defaultWorkbenchDetailDir(config.dataDir)), {
      onCommandResult: (evt) =>
        streamHub.resolveCommandWaiter(evt.request_id, evt.participant_id, evt.rendered, evt.ok),
    })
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
          'X-Coworker-Node-Id',
          'X-Coworker-Timestamp',
          'X-Coworker-Signature',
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
          node_id: options.nodeIdentity?.node_id,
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
        node_id: options.nodeIdentity?.node_id,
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
      node_id: options.nodeIdentity?.node_id,
      setup_mode: s.setup_mode,
      error_state: s.error_state ?? null,
      ...(displayName ? { identity: { name: displayName } } : {}),
      providers: runtime.brain.listProviders(),
      model_config: modelConfigPayload(),
      ...(usageSnap ? { usage_stats: usageSnap } : {}),
    })
  })

  /**
   * Public Agent Card discovery is opt-in. It is 404 by default and, when
   * enabled, exposes only the privacy-minimal card: `skills: []`, no private
   * sprites, and no internal configuration.
   */
  const publicAgentCard = (c: Context) => {
    c.header('Cache-Control', 'no-store')
    if (!options.peers || !options.peers.getSettings().public_card_enabled) {
      return c.json({ detail: 'Not found' }, 404)
    }
    const origin = new URL(c.req.url).origin
    return c.json(options.peers.buildCard({ includeActors: false, baseUrl: origin }))
  }
  app.get('/.well-known/agent-card.json', publicAgentCard)
  app.get('/.well-known/agent.json', publicAgentCard)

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
      : isDesktopProtocolParticipant(senderId)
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
      isDesktopProtocolParticipant(message.sender_id) ||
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
      if (message.protocol_version !== WORKBENCH_PROTOCOL_VERSION) {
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
        return roomMutationError(c, err)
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
      return roomMutationError(c, err)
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
    if (tokens.isExplicit || isDesktopProtocolParticipant(participantId) || isRelayRequest(c)) {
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

  /**
   * Accept either a communication bearer token or a signed F2F peer request.
   * The peer headers are verified against the roster's Ed25519 key; a node
   * that is not explicitly paired can never reach a peer route.
   */
  function peerOrCommunicationAuth(
    c: Context,
    rawBody = '',
  ): { response: Response | null; nodeId: string | null } {
    const communication = requireCommunicationAuth(c.req.header('authorization'))
    const nodeId = c.req.header('x-coworker-node-id')?.trim() || ''
    const timestamp = c.req.header('x-coworker-timestamp')?.trim() || ''
    const signature = c.req.header('x-coworker-signature')?.trim() || ''
    if (nodeId && timestamp && signature) {
      const peer = options.peers?.getPeer(nodeId) ?? null
      if (!peer || !peer.enabled || peer.kind !== 'coworker' || !peer.public_key) {
        return {
          response: c.json({ detail: tr('peer.api.peer_auth_failed') }, 403),
          nodeId: null,
        }
      }
      const verified = verifyPeerRequestSignature({
        nodeId,
        timestamp,
        signature,
        body: rawBody,
        publicKeyB64: peer.public_key,
      })
      if (!verified) {
        return {
          response: c.json({ detail: tr('peer.api.peer_auth_failed') }, 401),
          nodeId: null,
        }
      }
      return { response: null, nodeId }
    }

    if (nodeId || timestamp || signature) {
      return { response: c.json({ detail: tr('peer.api.peer_auth_failed') }, 401), nodeId: null }
    }
    if (communication.ok) return { response: null, nodeId: null }
    return {
      response: c.json({ detail: communication.detail }, communication.status),
      nodeId: null,
    }
  }

  /** Room configuration fields shared by create and patch payloads. */
  const roomConfigPatch = (body: Record<string, unknown>) => {
    const patch: {
      kind?: RoomKind
      space_id?: string | null
      child_room_ids?: string[]
      channel_post_policy?: RoomChannelPostPolicy
      allow_comments?: boolean
      allow_member_dm?: boolean
      read_receipts_enabled?: boolean
      analytics_visibility?: RoomAnalyticsVisibility
      max_attachment_bytes?: number
      max_room_storage_bytes?: number
    } = {}
    if (body['kind'] !== undefined) patch.kind = String(body['kind']) as RoomKind
    if (body['space_id'] !== undefined) {
      patch.space_id =
        body['space_id'] === null || body['space_id'] === '' ? null : String(body['space_id'])
    }
    if (Array.isArray(body['child_room_ids'])) {
      patch.child_room_ids = body['child_room_ids'].map((item) => String(item))
    }
    if (body['channel_post_policy'] !== undefined) {
      patch.channel_post_policy = String(body['channel_post_policy']) as RoomChannelPostPolicy
    }
    for (const key of ['allow_comments', 'allow_member_dm', 'read_receipts_enabled'] as const) {
      if (body[key] !== undefined) patch[key] = Boolean(body[key])
    }
    if (body['analytics_visibility'] !== undefined) {
      patch.analytics_visibility = String(body['analytics_visibility']) as RoomAnalyticsVisibility
    }
    for (const key of ['max_attachment_bytes', 'max_room_storage_bytes'] as const) {
      if (body[key] !== undefined) patch[key] = Number(body[key])
    }
    return patch
  }

  /** Human-friendly caller fallback: an explicit caller or the human seat. */
  const roomCallerFromBody = (room: RoomRecord, body: Record<string, unknown>): string => {
    if (body['caller_id'] !== undefined)
      return typeof body['caller_id'] === 'string' ? body['caller_id'].trim() : ''
    return roomCallerFromQuery(room, undefined)
  }

  const roomCallerFromQuery = (room: RoomRecord, value: string | undefined): string => {
    if (value !== undefined) return value.trim()
    return (
      room.members.find((member) => member.kind === 'user' && member.status === 'active')?.id ||
      'user'
    )
  }

  /**
   * A migrated room is a tombstone: every mutation answers HTTP 410 with the
   * redirect payload so a late client can follow the new host immediately.
   */
  const roomMutationError = (c: Context, err: unknown): Response => {
    if (err instanceof RoomMigratedError) {
      return c.json({ detail: err.message, code: err.code, migrated_to: err.migratedTo }, 410)
    }
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
  }

  const roomMutationErrorForStatus = (c: Context, err: unknown, status: 400 | 404): Response => {
    if (err instanceof RoomMigratedError) return roomMutationError(c, err)
    return c.json({ detail: err instanceof Error ? err.message : String(err) }, status)
  }

  function requireRoomRole(
    c: Context,
    room: RoomRecord,
    caller: string,
    roles: readonly string[],
  ): Response | null {
    try {
      const actor = options.rooms!.resolveCaller(room, caller)
      if (roles.includes(actor.role)) return null
      return c.json(
        {
          detail: tr('room.role_forbidden', {
            room: room.name,
            role: actor.role,
            allowed: roles.join(', '),
          }),
        },
        403,
      )
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 403)
    }
  }

  /** Communicate-token auth, but a valid admin bearer token is also accepted. */
  const roomAdminOrCommunicationAuth = (c: Context): Response | null => {
    const auth = communicationEndpointAuth(c)
    if (!auth) return null
    return requireAdminAuth(c.req.header('authorization')).ok ? null : auth
  }

  // Authenticate before disclosing a tombstone; reject transcript mutations even
  // when their body is malformed or the requested subresource no longer exists.
  app.on(
    ['POST', 'PUT', 'PATCH', 'DELETE'],
    ['/api/rooms/:room_id', '/api/rooms/:room_id/*'],
    async (c, next) => {
      const path = c.req.path
      if (path === '/api/rooms/import' && c.req.method === 'POST') return next()
      if (/\/migrate\/(preflight|request-peer-trust)$/.test(path)) return next()
      const room = options.rooms?.getRoom(c.req.param('room_id') ?? '')
      if (!room?.migrated_to) return next()
      const auth = path.endsWith('/migrate/mark-migrated')
        ? roomAdminOrCommunicationAuth(c)
        : communicationEndpointAuth(c)
      return auth ?? roomMutationError(c, new RoomMigratedError(room.id, room.migrated_to))
    },
  )

  app.get('/api/rooms', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    return c.json({ rooms: options.rooms.listRooms() })
  })

  app.post('/api/rooms', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (body['members'] !== undefined && !Array.isArray(body['members'])) {
      return c.json({ detail: tr('room.api.invalid_members') }, 422)
    }
    if (body['child_room_ids'] !== undefined && !Array.isArray(body['child_room_ids'])) {
      return c.json({ detail: tr('room.child_rooms_invalid') }, 422)
    }
    try {
      const room = options.rooms.createRoom({
        name: typeof body['name'] === 'string' ? body['name'] : '',
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
        ...(Array.isArray(body['members'])
          ? { members: body['members'] as unknown as RoomMemberInput[] }
          : {}),
        ...(typeof body['default_unmentioned_policy'] === 'string'
          ? {
              default_unmentioned_policy: body['default_unmentioned_policy'] as
                'main_only' | 'member_modes',
            }
          : {}),
        ...(body['max_auto_hops'] !== undefined
          ? { max_auto_hops: Number(body['max_auto_hops']) }
          : {}),
        ...roomConfigPatch(body),
      })
      return c.json(room, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.get('/api/rooms/:room_id', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const room = options.rooms.getRoom(c.req.param('room_id') ?? '')
    if (!room) {
      return c.json({ detail: tr('room.missing', { id: c.req.param('room_id') ?? '' }) }, 404)
    }
    return c.json(room)
  })

  app.patch('/api/rooms/:room_id', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (body['members'] !== undefined && !Array.isArray(body['members'])) {
      return c.json({ detail: tr('room.api.invalid_members') }, 422)
    }
    if (body['child_room_ids'] !== undefined && !Array.isArray(body['child_room_ids'])) {
      return c.json({ detail: tr('room.child_rooms_invalid') }, 422)
    }
    const roomId = c.req.param('room_id') ?? ''
    const existing = options.rooms.getRoom(roomId)
    if (!existing) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const denied = requireRoomRole(
      c,
      existing,
      roomCallerFromBody(existing, body),
      body['members'] === undefined ? ['owner', 'admin'] : ['owner'],
    )
    if (denied) return denied
    try {
      const room = options.rooms.updateRoom(roomId, {
        ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
        ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
        ...(Array.isArray(body['members'])
          ? { members: body['members'] as unknown as RoomMemberInput[] }
          : {}),
        ...(typeof body['default_unmentioned_policy'] === 'string'
          ? {
              default_unmentioned_policy: body['default_unmentioned_policy'] as
                'main_only' | 'member_modes',
            }
          : {}),
        ...(body['max_auto_hops'] !== undefined
          ? { max_auto_hops: Number(body['max_auto_hops']) }
          : {}),
        ...roomConfigPatch(body),
      })
      return c.json(room)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.delete('/api/rooms/:room_id', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const existing = options.rooms.getRoom(roomId)
    if (!existing) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const denied = requireRoomRole(
      c,
      existing,
      roomCallerFromQuery(existing, c.req.query('caller_id')),
      ['owner'],
    )
    if (denied) return denied
    options.rooms.deleteRoom(roomId)
    return c.json({ deleted: true, id: roomId })
  })

  app.get('/api/rooms/:room_id/messages', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const parseCount = (raw: string | undefined, fallback: number): number | null => {
      if (raw === undefined || raw === '') return fallback
      if (!/^\d+$/.test(raw)) return null
      return Number(raw)
    }
    const afterSeq = parseCount(c.req.query('after_seq'), 0)
    const limit = parseCount(c.req.query('limit'), 100)
    // `tail=N` selects the newest N messages, the page a chat opens with;
    // without it the route keeps paging forward from `after_seq`.
    const tail = parseCount(c.req.query('tail'), 0)
    if (
      afterSeq === null ||
      limit === null ||
      tail === null ||
      limit < 1 ||
      limit > 500 ||
      tail > 500
    ) {
      return c.json({ detail: tr('room.api.window_limit_invalid') }, 422)
    }
    const window = tail > 0 ? { tail } : { afterSeq, limit }
    const threadRootRaw = c.req.query('thread_root_id')
    const includeThreadsRaw = c.req.query('include_threads')
    const includeThreads =
      includeThreadsRaw === undefined
        ? undefined
        : includeThreadsRaw !== 'false' && includeThreadsRaw !== '0'
    const viewerId = c.req.query('viewer_id')?.trim() ?? ''
    try {
      return c.json({
        room_id: room.id,
        messages: options.rooms.listMessages(room.id, {
          ...window,
          ...(threadRootRaw !== undefined ? { threadRootId: threadRootRaw } : {}),
          ...(includeThreads !== undefined ? { includeThreads } : {}),
          ...(viewerId ? { viewerOwnerId: viewerId } : {}),
        }),
      })
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/messages', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (typeof body['content'] !== 'string') {
      return c.json({ detail: tr('room.api.invalid_body') }, 422)
    }
    if (body['mentions'] !== undefined && !Array.isArray(body['mentions'])) {
      return c.json({ detail: tr('room.api.invalid_body') }, 422)
    }
    if (body['attachments'] !== undefined && !Array.isArray(body['attachments'])) {
      return c.json({ detail: tr('room.api.invalid_body') }, 422)
    }
    if (body['forwarded_items'] !== undefined && !Array.isArray(body['forwarded_items'])) {
      return c.json({ detail: tr('room.api.invalid_body') }, 422)
    }
    const defaultUser = room.members.find((member) => member.kind === 'user')
    const senderId =
      typeof body['sender_id'] === 'string' && body['sender_id'].trim()
        ? body['sender_id'].trim()
        : defaultUser?.id || 'api:user'
    const matchedMember = room.members.find(
      (member) => member.id === senderId || member.participant_id === senderId,
    )
    const speakerKind: RoomMemberKind =
      matchedMember?.kind ??
      (senderId === 'main' ? 'main' : senderId.startsWith('sprite:') ? 'sprite' : 'user')
    const senderName =
      typeof body['sender_name'] === 'string' && body['sender_name'].trim()
        ? body['sender_name'].trim()
        : matchedMember?.display_name || defaultUser?.display_name || senderId
    try {
      const sender = options.rooms.resolveCaller(room, senderId)
      if (
        body['caller_id'] !== undefined &&
        options.rooms.resolveCaller(room, roomCallerFromBody(room, body)).id !== sender.id
      ) {
        return c.json({ detail: tr('room.api.invalid_body') }, 403)
      }
      const result = await options.rooms.postMessage(roomId, {
        speaker_kind: speakerKind,
        speaker_id: senderId,
        speaker_name: senderName,
        content: body['content'],
        ...(Array.isArray(body['mentions'])
          ? { mentions: (body['mentions'] as unknown[]).map((item) => String(item)) }
          : {}),
        ...(Array.isArray(body['attachments'])
          ? { attachments: body['attachments'] as unknown[] }
          : {}),
        ...(typeof body['reply_to_id'] === 'string' ? { reply_to_id: body['reply_to_id'] } : {}),
        ...(typeof body['thread_root_id'] === 'string'
          ? { thread_root_id: body['thread_root_id'] }
          : {}),
        ...(Array.isArray(body['forwarded_items'])
          ? { forwarded_items: body['forwarded_items'] as RoomPostInput['forwarded_items'] }
          : {}),
      })
      return c.json(result, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  // ---------------------------------------------------------------------------
  // Room governance, threads, edits, reactions, search, receipts, and analytics.
  // ---------------------------------------------------------------------------

  app.post('/api/rooms/:room_id/members/invite', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const member = body['member']
    if (!member || typeof member !== 'object' || Array.isArray(member)) {
      return c.json({ detail: tr('room.api.invalid_members') }, 422)
    }
    try {
      const updated = options.rooms.inviteMember(room.id, roomCallerFromBody(room, body), {
        member: member as unknown as RoomMemberInput,
        ...(typeof body['history_mode'] === 'string'
          ? { history_mode: body['history_mode'] as RoomHistoryMode }
          : {}),
      })
      return c.json(updated, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/members/:member_id/kick', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    try {
      const updated = options.rooms.kickMember(
        room.id,
        roomCallerFromBody(room, payload),
        c.req.param('member_id') ?? '',
      )
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/leave', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    try {
      const updated = options.rooms.leaveRoom(room.id, roomCallerFromBody(room, payload))
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.patch('/api/rooms/:room_id/members/:member_id/role', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const role = body['role']
    if (role !== 'admin' && role !== 'member') {
      return c.json({ detail: tr('room.api.invalid_role') }, 422)
    }
    try {
      const updated = options.rooms.setMemberRole(
        room.id,
        roomCallerFromBody(room, body),
        c.req.param('member_id') ?? '',
        role as 'admin' | 'member',
      )
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/transfer-owner', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const target = typeof body['target_member_id'] === 'string' ? body['target_member_id'] : ''
    if (!target.trim()) return c.json({ detail: tr('room.api.target_required') }, 422)
    try {
      const updated = options.rooms.transferOwner(room.id, roomCallerFromBody(room, body), target)
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.put('/api/rooms/:room_id/announcement', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (body['content'] !== undefined && typeof body['content'] !== 'string') {
      return c.json({ detail: tr('room.api.content_required') }, 422)
    }
    try {
      const updated = await options.rooms.setAnnouncement(room.id, roomCallerFromBody(room, body), {
        content: typeof body['content'] === 'string' ? body['content'] : '',
        mention_all: body['mention_all'] === true,
      })
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.delete('/api/rooms/:room_id/announcement', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    try {
      const updated = options.rooms.clearAnnouncement(
        room.id,
        roomCallerFromQuery(room, c.req.query('caller_id')),
      )
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.get('/api/rooms/:room_id/board', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    return c.json({ room_id: room.id, board: room.board })
  })

  app.post('/api/rooms/:room_id/board', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (typeof body['title'] !== 'string') {
      return c.json({ detail: tr('room.board_title_required') }, 422)
    }
    try {
      const updated = options.rooms.upsertBoardItem(room.id, roomCallerFromBody(room, body), {
        title: body['title'],
        ...(typeof body['id'] === 'string' ? { id: body['id'] } : {}),
        ...(typeof body['content'] === 'string' ? { content: body['content'] } : {}),
        ...(body['status'] !== undefined ? { status: body['status'] as RoomBoardItemStatus } : {}),
        ...(typeof body['assignee_id'] === 'string' ? { assignee_id: body['assignee_id'] } : {}),
        ...(typeof body['pinned_message_id'] === 'string'
          ? { pinned_message_id: body['pinned_message_id'] }
          : {}),
      })
      return c.json(updated, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.delete('/api/rooms/:room_id/board/:item_id', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    try {
      const updated = options.rooms.deleteBoardItem(
        room.id,
        roomCallerFromQuery(room, c.req.query('caller_id')),
        c.req.param('item_id') ?? '',
      )
      return c.json(updated)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.patch('/api/rooms/:room_id/messages/:message_id', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (typeof body['content'] !== 'string') {
      return c.json({ detail: tr('room.api.content_required') }, 422)
    }
    try {
      const result = await options.rooms.editMessage(
        room.id,
        roomCallerFromBody(room, body),
        c.req.param('message_id') ?? '',
        body['content'],
      )
      return c.json(result)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/messages/:message_id/recall', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    try {
      const result = options.rooms.recallMessage(
        room.id,
        roomCallerFromBody(room, payload),
        c.req.param('message_id') ?? '',
      )
      return c.json(result)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/messages/:message_id/reactions', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const emoji = typeof body['emoji'] === 'string' ? body['emoji'] : ''
    if (!emoji.trim()) return c.json({ detail: tr('room.api.emoji_required') }, 422)
    const mode = body['mode'] === 'add' || body['mode'] === 'remove' ? body['mode'] : 'toggle'
    try {
      const result = options.rooms.toggleReaction(
        room.id,
        roomCallerFromBody(room, body),
        c.req.param('message_id') ?? '',
        emoji,
        mode,
      )
      return c.json(result)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/forward', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (typeof body['source_room_id'] !== 'string' || !Array.isArray(body['message_ids'])) {
      return c.json({ detail: tr('room.api.invalid_body') }, 422)
    }
    try {
      const result = await options.rooms.forwardMessages(room.id, roomCallerFromBody(room, body), {
        sourceRoomId: body['source_room_id'],
        messageIds: body['message_ids'].map((item) => String(item)),
        ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
      })
      return c.json(result, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.get('/api/rooms/:room_id/search', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const limitRaw = c.req.query('limit')
    const limit = limitRaw === undefined || limitRaw === '' ? 50 : Number(limitRaw)
    if (!Number.isFinite(limit) || limit < 1 || limit > 200) {
      return c.json({ detail: tr('room.api.window_limit_invalid') }, 422)
    }
    const hasAttachmentsRaw = c.req.query('has_attachments')
    const viewerId = c.req.query('viewer_id')?.trim() ?? ''
    try {
      const messages = options.rooms.searchMessages(room.id, {
        ...(c.req.query('q') !== undefined ? { q: c.req.query('q') } : {}),
        ...(c.req.query('speaker_id') !== undefined
          ? { speakerId: c.req.query('speaker_id') }
          : {}),
        ...(hasAttachmentsRaw !== undefined
          ? { hasAttachments: hasAttachmentsRaw === 'true' || hasAttachmentsRaw === '1' }
          : {}),
        limit,
        ...(viewerId ? { viewerOwnerId: viewerId } : {}),
      })
      return c.json({ room_id: room.id, messages })
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.get('/api/rooms/:room_id/read-receipts', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    try {
      const caller = c.req.query('caller_id')?.trim()
      return c.json(
        options.rooms.getReadReceipts(room.id, caller ? caller : roomCallerFromQuery(room, caller)),
      )
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/read', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const upToSeq = body['up_to_seq'] ?? options.rooms.latestSeq(room.id)
    if (typeof upToSeq !== 'number' || !Number.isSafeInteger(upToSeq) || upToSeq < 0) {
      return c.json({ detail: tr('room.api.window_limit_invalid') }, 422)
    }
    try {
      const receipt = options.rooms.markMemberRead(room.id, roomCallerFromBody(room, body), upToSeq)
      return c.json(receipt.enabled ? receipt : { enabled: false, cursor: null })
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/typing', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const payload = await jsonObjectBody(c)
    if (!payload) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    try {
      const caller = roomCallerFromBody(room, payload)
      const actor = options.rooms.resolveCaller(
        room,
        typeof payload['actor_id'] === 'string' ? payload['actor_id'] : caller,
      )
      if (
        payload['caller_id'] !== undefined &&
        options.rooms.resolveCaller(room, caller).id !== actor.id
      ) {
        return c.json({ detail: tr('room.api.invalid_body') }, 403)
      }
      const event = options.rooms.broadcastTyping(room.id, {
        actor_id: actor.id,
        actor_name: actor.display_name,
        active: payload['active'] !== false,
      })
      return c.json(event)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.get('/api/rooms/:room_id/operations', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    try {
      return c.json(
        options.rooms.describeOperations(
          room.id,
          roomCallerFromQuery(room, c.req.query('caller_id')),
        ),
      )
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  class AttachmentRequestError extends Error {
    constructor(
      readonly status: 400 | 403 | 404 | 413 | 422,
      message: string,
    ) {
      super(message)
    }
  }

  const attachmentEndpoint =
    (
      mutation: boolean,
      handle: (
        c: Context,
        store: RoomAttachmentStore,
        getRoom: () => RoomRecord,
      ) => Promise<Response> | Response,
    ) =>
    async (c: Context) => {
      const auth = communicationEndpointAuth(c)
      if (auth) return auth
      const store = options.roomAttachments
      if (!store) return c.json({ detail: tr('room.api.attachments_unavailable') }, 503)
      const rooms = options.rooms
      if (!rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
      const id = c.req.param('room_id') ?? ''
      const getRoom = () => {
        const room = rooms.getRoom(id)
        if (!room) throw new AttachmentRequestError(404, tr('room.missing', { id }))
        if (mutation && room.migrated_to) throw new RoomMigratedError(id, room.migrated_to)
        return room
      }
      try {
        getRoom()
        return await handle(c, store, getRoom)
      } catch (err) {
        if (err instanceof AttachmentRequestError)
          return c.json({ detail: err.message }, err.status)
        return roomMutationError(c, err)
      }
    }

  // Bound actual bytes, including requests without Content-Length. A growing buffer
  // also bounds allocation count for streams that deliver many tiny fragments.
  const readAttachmentBody = async (c: Context, limit: number): Promise<Buffer> => {
    const length = c.req.header('content-length')
    const oversized = () => new AttachmentRequestError(413, tr('room.api.invalid_upload'))
    if (length !== undefined && !/^\d+$/.test(length)) {
      throw new AttachmentRequestError(422, tr('room.api.invalid_upload'))
    }
    if (length !== undefined && Number(length) > limit) throw oversized()
    const reader = c.req.raw.body?.getReader()
    let buffer = Buffer.alloc(0)
    let used = 0
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          const next = used + value.byteLength
          if (next > limit) {
            void reader.cancel().catch(() => {})
            throw oversized()
          }
          if (next > buffer.length) {
            const grown = Buffer.allocUnsafe(
              Math.min(limit, Math.max(next, buffer.length * 2, 1024)),
            )
            buffer.copy(grown, 0, 0, used)
            buffer = grown
          }
          buffer.set(value, used)
          used = next
        }
      } finally {
        reader.releaseLock()
      }
    }
    if (length !== undefined && used !== Number(length)) {
      throw new AttachmentRequestError(422, tr('room.api.invalid_upload'))
    }
    return buffer.subarray(0, used)
  }

  const attachmentJson = async (c: Context, optional = false): Promise<Record<string, unknown>> => {
    const data = await readAttachmentBody(c, 64 * 1024)
    if (optional && !data.length) return {}
    try {
      const body: unknown = JSON.parse(data.toString('utf8'))
      if (body && typeof body === 'object' && !Array.isArray(body))
        return body as Record<string, unknown>
    } catch {
      /* Invalid metadata is never interpreted as an implicit caller. */
    }
    throw new AttachmentRequestError(422, tr('room.api.invalid_body'))
  }

  const attachmentMember = (room: RoomRecord, caller: unknown) => {
    if (typeof caller !== 'string' || !caller.trim()) {
      throw new AttachmentRequestError(422, tr('room.api.caller_required'))
    }
    try {
      return options.rooms!.resolveCaller(room, caller)
    } catch {
      throw new AttachmentRequestError(403, tr('room.caller_missing', { caller, room: room.name }))
    }
  }

  const attachmentCaller = (c: Context, room: RoomRecord, body: Record<string, unknown>) => {
    const query = c.req.query('caller_id')
    const member = attachmentMember(
      room,
      body['caller_id'] !== undefined
        ? body['caller_id']
        : (query ?? roomCallerFromBody(room, body)),
    )
    if (query !== undefined && attachmentMember(room, query).id !== member.id) {
      throw new AttachmentRequestError(422, tr('room.api.invalid_body'))
    }
    return member
  }

  const requireAttachmentAdmin = (room: RoomRecord, member: RoomRecord['members'][number]) => {
    if (member.role !== 'owner' && member.role !== 'admin') {
      throw new AttachmentRequestError(
        403,
        tr('room.role_forbidden', { role: member.role, room: room.name, allowed: 'owner, admin' }),
      )
    }
  }

  const authorizeUpload = (
    room: RoomRecord,
    upload: NonNullable<ReturnType<RoomAttachmentStore['getUpload']>>,
    ...callers: unknown[]
  ) => {
    const uploader = upload.uploader_id
    const owner = attachmentMember(room, uploader)
    if (
      upload.attachment_id !== null ||
      upload.message_seq !== null ||
      upload.target_created_at !== null
    ) {
      requireAttachmentAdmin(room, owner)
    }
    for (const caller of callers) {
      if (caller !== undefined && attachmentMember(room, caller).id !== owner.id) {
        throw new AttachmentRequestError(403, tr('room.api.upload_forbidden'))
      }
    }
    if (owner.id !== uploader)
      throw new AttachmentRequestError(403, tr('room.api.upload_forbidden'))
  }

  app.post(
    '/api/rooms/:room_id/attachments/init',
    attachmentEndpoint(true, async (c, store, getRoom) => {
      const body = await attachmentJson(c)
      const room = getRoom()
      const filename = body['filename']
      const size = body['expected_size']
      const seq = body['message_seq']
      if (
        typeof filename !== 'string' ||
        !filename.trim() ||
        !filename.isWellFormed() ||
        typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        (seq != null && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)) ||
        ['media_type', 'sha256', 'kind', 'attachment_id', 'created_at'].some(
          (key) => body[key] !== undefined && (typeof body[key] !== 'string' || !body[key].trim()),
        ) ||
        (typeof body['media_type'] === 'string' && !/^[\x20-\x7e]+$/.test(body['media_type']))
      ) {
        throw new AttachmentRequestError(422, tr('room.api.invalid_upload'))
      }
      const member = attachmentCaller(c, room, body)
      if (['attachment_id', 'message_seq', 'created_at'].some((key) => body[key] !== undefined)) {
        requireAttachmentAdmin(room, member)
      }
      const upload = store.initUpload({
        roomId: room.id,
        filename,
        expectedSize: size,
        uploaderId: member.id,
        maxFileBytes: room.max_attachment_bytes,
        maxRoomBytes: room.max_room_storage_bytes,
        ...(typeof body['media_type'] === 'string' ? { mediaType: body['media_type'] } : {}),
        ...(typeof body['sha256'] === 'string' ? { sha256: body['sha256'] } : {}),
        ...(typeof body['kind'] === 'string' ? { kind: body['kind'] } : {}),
        ...(typeof body['attachment_id'] === 'string'
          ? { attachmentId: body['attachment_id'] }
          : {}),
        ...(seq !== undefined ? { messageSeq: seq } : {}),
        ...(typeof body['created_at'] === 'string' ? { createdAt: body['created_at'] } : {}),
      })
      return c.json({ room_id: room.id, ...upload }, 201)
    }),
  )

  const roomUpload = (c: Context, store: RoomAttachmentStore, room: RoomRecord) => {
    const upload = store.getUpload(c.req.param('upload_id') ?? '')
    if (!upload || upload.room_id !== room.id) {
      throw new AttachmentRequestError(404, tr('room.api.attachment_missing'))
    }
    authorizeUpload(room, upload, c.req.query('caller_id'))
    return upload
  }

  app.put(
    '/api/rooms/:room_id/attachments/:upload_id/chunk',
    attachmentEndpoint(true, async (c, store, getRoom) => {
      const upload = roomUpload(c, store, getRoom())
      const header = c.req.header('x-upload-offset')
      const query = c.req.query('offset')
      const raw = header ?? query
      const offset = Number(raw)
      if (
        raw === undefined ||
        !/^\d+$/.test(raw) ||
        !Number.isSafeInteger(offset) ||
        (header !== undefined && query !== undefined && header !== query)
      ) {
        throw new AttachmentRequestError(422, tr('room.api.upload_offset_invalid'))
      }
      if (offset !== upload.uploaded_bytes) {
        throw new AttachmentRequestError(
          400,
          tr('room.attachment.offset_invalid', { offset, expected: upload.uploaded_bytes }),
        )
      }
      const data = await readAttachmentBody(
        c,
        Math.min(ROOM_ATTACHMENT_CHUNK_SIZE, upload.expected_size - offset),
      )
      roomUpload(c, store, getRoom())
      if (!data.byteLength) throw new AttachmentRequestError(422, tr('room.api.invalid_upload'))
      return c.json(store.appendChunk(upload.upload_id, offset, data))
    }),
  )

  app.post(
    '/api/rooms/:room_id/attachments/:upload_id/complete',
    attachmentEndpoint(true, async (c, store, getRoom) => {
      const upload = roomUpload(c, store, getRoom())
      const body = await attachmentJson(c, true)
      const beforeCommit = () =>
        authorizeUpload(getRoom(), upload, c.req.query('caller_id'), body['caller_id'])
      beforeCommit()
      return c.json(await store.completeUpload(upload.upload_id, beforeCommit), 201)
    }),
  )

  app.get(
    '/api/rooms/:room_id/attachments/:attachment_id',
    attachmentEndpoint(false, (c, store, getRoom) => {
      const room = getRoom()
      const viewer = c.req.query('viewer_id')
      const member = viewer === undefined ? undefined : attachmentMember(room, viewer)
      const id = c.req.param('attachment_id') ?? ''
      const record = store.getAttachment(room.id, id, false)
      if (!record)
        throw new AttachmentRequestError(
          404,
          tr('room.attachment.not_found', { id, room: room.name }),
        )
      if (
        member &&
        (record.message_seq === null
          ? record.uploader_id !== member.id
          : record.message_seq < member.history_visible_from_seq)
      ) {
        throw new AttachmentRequestError(403, tr('room.api.attachment_hidden'))
      }
      if (!existsSync(record.blobPath))
        throw new AttachmentRequestError(404, tr('room.api.attachment_file_missing'))
      const headers: Record<string, string> = {
        'Content-Type': /^[\x20-\x7e]+$/.test(record.media_type)
          ? record.media_type
          : 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(record.filename.toWellFormed()).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16))}`,
      }
      const range = c.req.header('range')
      let start = 0
      let end = record.size - 1
      if (range !== undefined) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
        if (match) {
          start = match[1] ? Number(match[1]) : Math.max(0, record.size - Number(match[2]))
          if (match[1] && match[2]) end = Math.min(end, Number(match[2]))
        }
        if (!match || start > end) {
          return c.json({ detail: tr('room.api.invalid_range') }, 416, {
            'Content-Range': `bytes */${record.size}`,
          })
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${record.size}`
      }
      headers['Content-Length'] = String(end - start + 1)
      const status = range === undefined ? 200 : 206
      if (c.req.method === 'HEAD') return c.body(null, status, headers)
      if (!room.migrated_to) store.getAttachment(room.id, id)
      const stream = createReadStream(record.blobPath, { start, end })
      return c.body(Readable.toWeb(stream) as unknown as ReadableStream, status, headers)
    }),
  )

  app.post(
    '/api/rooms/:room_id/attachments/prune',
    attachmentEndpoint(true, async (c, store, getRoom) => {
      const body = await attachmentJson(c)
      const room = getRoom()
      requireAttachmentAdmin(room, attachmentCaller(c, room, body))
      const maxBytes = body['max_bytes']
      const olderThan = body['older_than_iso']
      const excludeIds = body['exclude_ids']
      if (
        (maxBytes !== undefined &&
          (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0)) ||
        (olderThan !== undefined &&
          (typeof olderThan !== 'string' || !Number.isFinite(Date.parse(olderThan)))) ||
        (excludeIds !== undefined &&
          (!Array.isArray(excludeIds) ||
            !excludeIds.every((id) => typeof id === 'string' && id.trim())))
      ) {
        throw new AttachmentRequestError(422, tr('room.api.invalid_body'))
      }
      const result = store.pruneRoomAttachments(room.id, {
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(olderThan !== undefined ? { olderThanIso: new Date(olderThan).toISOString() } : {}),
        ...(excludeIds !== undefined ? { excludeIds: new Set<string>(excludeIds) } : {}),
      })
      return c.json({ room_id: room.id, ...result, storage: store.getRoomStorageStats(room.id) })
    }),
  )

  app.get('/api/rooms/:room_id/analytics', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.analytics) {
      return c.json({ detail: tr('room.api.analytics_unavailable') }, 503)
    }
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const rawDays = c.req.query('days')
    const days = rawDays === undefined || rawDays === '' ? 14 : Number(rawDays)
    if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
      return c.json({ detail: tr('room.api.invalid_days') }, 422)
    }
    let member: ReturnType<typeof options.rooms.resolveCaller>
    try {
      member = options.rooms.resolveCaller(
        room,
        roomCallerFromQuery(room, c.req.query('caller_id')),
      )
    } catch (err) {
      return roomMutationError(c, err)
    }
    const allowed =
      room.analytics_visibility === 'owner_only'
        ? member.role === 'owner'
        : member.role === 'owner' || member.role === 'admin'
    if (!allowed) return c.json({ detail: tr('room.api.analytics_forbidden') }, 403)
    const storageStats = options.roomAttachments?.getRoomStorageStats(room.id)
    return c.json(
      options.analytics.getRoomAnalytics(room.id, {
        days,
        ...(storageStats ? { storageStats } : {}),
      }),
    )
  })

  // ---------------------------------------------------------------------------
  // Room host migration: snapshot, preflight, tombstone, and peer consent.
  // ---------------------------------------------------------------------------

  app.get('/api/rooms/:room_id/snapshot', (c) => {
    const auth = roomAdminOrCommunicationAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const admin = requireAdminAuth(c.req.header('authorization')).ok
    const callerId = admin ? undefined : roomCallerFromQuery(room, c.req.query('caller_id'))
    try {
      return c.json(options.rooms.exportRoomSnapshot(room.id, callerId))
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/import', async (c) => {
    const auth = roomAdminOrCommunicationAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const rawSnapshot =
      body['snapshot'] && typeof body['snapshot'] === 'object' && !Array.isArray(body['snapshot'])
        ? body['snapshot']
        : body
    const rawOptions =
      body['options'] && typeof body['options'] === 'object' && !Array.isArray(body['options'])
        ? (body['options'] as Record<string, unknown>)
        : body
    const newRoomId =
      typeof rawOptions['new_room_id'] === 'string' ? rawOptions['new_room_id'] : undefined
    const newHostNodeId =
      typeof rawOptions['new_host_node_id'] === 'string'
        ? rawOptions['new_host_node_id']
        : undefined
    const addressMappings: EndpointAddressMapping[] | undefined = Array.isArray(
      rawOptions['address_mappings'],
    )
      ? (rawOptions['address_mappings'] as unknown[]).map((item) => {
          const record =
            item && typeof item === 'object' && !Array.isArray(item)
              ? (item as Record<string, unknown>)
              : {}
          return {
            from: typeof record['from'] === 'string' ? record['from'] : '',
            to: typeof record['to'] === 'string' ? record['to'] : '',
          }
        })
      : undefined
    try {
      const result = options.rooms.importRoomSnapshot(rawSnapshot as unknown as RoomSnapshot, {
        ...(newRoomId ? { newRoomId } : {}),
        ...(newHostNodeId ? { newHostNodeId } : {}),
        ...(addressMappings ? { addressMappings } : {}),
        ...(rawOptions['remap_members'] !== undefined
          ? { remapMembers: Boolean(rawOptions['remap_members']) }
          : {}),
      })
      return c.json(result, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/migrate/preflight', async (c) => {
    const auth = roomAdminOrCommunicationAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (!requireAdminAuth(c.req.header('authorization')).ok) {
      const denied = requireRoomRole(c, room, roomCallerFromBody(room, body), ['owner'])
      if (denied) return denied
    }
    const targetHostNodeId =
      typeof body['target_host_node_id'] === 'string' ? body['target_host_node_id'].trim() : ''
    if (!targetHostNodeId) {
      return c.json({ detail: tr('room.migration_target_required') }, 422)
    }
    const stringList = (key: string): string[] =>
      Array.isArray(body[key])
        ? (body[key] as unknown[])
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        : []
    const addressMappings: EndpointAddressMapping[] = Array.isArray(body['address_mappings'])
      ? (body['address_mappings'] as unknown[]).map((item) => {
          const record =
            item && typeof item === 'object' && !Array.isArray(item)
              ? (item as Record<string, unknown>)
              : {}
          return {
            from: typeof record['from'] === 'string' ? record['from'] : '',
            to: typeof record['to'] === 'string' ? record['to'] : '',
          }
        })
      : []
    const probeReachability = body['probe_reachability'] === true
    try {
      const report = await options.peers.preflightRoomMigration({
        room,
        target_host_node_id: targetHostNodeId,
        target_endpoints: stringList('target_endpoints'),
        target_peer_node_ids: stringList('target_peer_node_ids'),
        owned_node_ids: stringList('owned_node_ids'),
        nodes_trusting_target: stringList('nodes_trusting_target'),
        address_mappings: addressMappings,
        ...(probeReachability ? { probeEndpoint: probeMigrationEndpoint } : {}),
        ...(body['attachment_count'] !== undefined
          ? { attachment_count: Number(body['attachment_count']) }
          : {}),
        ...(body['attachment_bytes'] !== undefined
          ? { attachment_bytes: Number(body['attachment_bytes']) }
          : {}),
        ...(body['message_count'] !== undefined
          ? { message_count: Number(body['message_count']) }
          : {}),
      })
      return c.json(report)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/migrate/mark-migrated', async (c) => {
    const auth = roomAdminOrCommunicationAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const newHostNodeId =
      typeof body['new_host_node_id'] === 'string' ? body['new_host_node_id'].trim() : ''
    if (!newHostNodeId) {
      return c.json({ detail: tr('room.migration_target_required') }, 422)
    }
    const endpoints = Array.isArray(body['new_host_endpoints'])
      ? (body['new_host_endpoints'] as unknown[])
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      : []
    if (endpoints.length === 0) {
      return c.json({ detail: tr('room.migration_endpoints_required') }, 422)
    }
    const addressMappings: EndpointAddressMapping[] = Array.isArray(body['address_mappings'])
      ? (body['address_mappings'] as unknown[]).map((item) => {
          const record =
            item && typeof item === 'object' && !Array.isArray(item)
              ? (item as Record<string, unknown>)
              : {}
          return {
            from: typeof record['from'] === 'string' ? record['from'] : '',
            to: typeof record['to'] === 'string' ? record['to'] : '',
          }
        })
      : []
    const admin = requireAdminAuth(c.req.header('authorization')).ok
    const callerId = admin
      ? undefined
      : roomCallerFromQuery(
          room,
          typeof body['caller_id'] === 'string' ? body['caller_id'] : undefined,
        )
    try {
      const result = await options.rooms.markRoomMigrated(
        room.id,
        {
          new_host_node_id: newHostNodeId,
          ...(typeof body['new_host_name'] === 'string'
            ? { new_host_name: body['new_host_name'] }
            : {}),
          new_host_endpoints: endpoints,
          ...(typeof body['new_room_id'] === 'string' ? { new_room_id: body['new_room_id'] } : {}),
          ...(addressMappings.length > 0 ? { address_mappings: addressMappings } : {}),
          ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
          ...(typeof body['migrated_by'] === 'string' ? { migrated_by: body['migrated_by'] } : {}),
        },
        callerId,
      )
      return c.json(result)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/rooms/:room_id/migrate/request-peer-trust', async (c) => {
    const auth = roomAdminOrCommunicationAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    if (!requireAdminAuth(c.req.header('authorization')).ok) {
      const denied = requireRoomRole(c, room, roomCallerFromBody(room, body), ['owner'])
      if (denied) return denied
    }
    const targetPeerNodeId =
      typeof body['target_peer_node_id'] === 'string' ? body['target_peer_node_id'].trim() : ''
    const newHostNodeId =
      typeof body['new_host_node_id'] === 'string' ? body['new_host_node_id'].trim() : ''
    const newHostCardBundle =
      (typeof body['new_host_card_bundle'] === 'string'
        ? body['new_host_card_bundle']
        : typeof body['card_bundle'] === 'string'
          ? body['card_bundle']
          : '') || ''
    if (!targetPeerNodeId || !newHostNodeId || !newHostCardBundle.trim()) {
      return c.json({ detail: tr('room.api.invalid_body') }, 422)
    }
    const addressMappings: EndpointAddressMapping[] = Array.isArray(body['address_mappings'])
      ? (body['address_mappings'] as unknown[]).map((item) => {
          const record =
            item && typeof item === 'object' && !Array.isArray(item)
              ? (item as Record<string, unknown>)
              : {}
          return {
            from: typeof record['from'] === 'string' ? record['from'] : '',
            to: typeof record['to'] === 'string' ? record['to'] : '',
          }
        })
      : []
    try {
      const result = await options.peers.sendMigrationTrustRequest(targetPeerNodeId, {
        room_id: room.id,
        room_name: room.name,
        new_host_node_id: newHostNodeId,
        ...(typeof body['new_host_name'] === 'string'
          ? { new_host_name: body['new_host_name'] }
          : {}),
        new_host_card_bundle: newHostCardBundle,
        new_host_endpoints: Array.isArray(body['new_host_endpoints'])
          ? (body['new_host_endpoints'] as unknown[])
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean)
          : [],
        ...(addressMappings.length > 0 ? { address_mappings: addressMappings } : {}),
        ...(typeof body['requester_name'] === 'string'
          ? { requester_name: body['requester_name'] }
          : {}),
      })
      return c.json(result, 202)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.get('/api/peer/migration-requests', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    return c.json({ requests: options.peers.listMigrationRequests() })
  })

  const migrationRequestAction = (action: 'accept' | 'decline') => (c: Context) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const requestId = c.req.param('request_id') ?? ''
    try {
      if (action === 'accept') {
        return c.json(options.peers.acceptMigrationRequest(requestId))
      }
      return c.json({ request: options.peers.declineMigrationRequest(requestId) })
    } catch (err) {
      const missing =
        err instanceof Error &&
        err.message === tr('peer.migration_request_missing', { id: requestId })
      return roomMutationErrorForStatus(c, err, missing ? 404 : 400)
    }
  }
  app.post('/api/peer/migration-requests/:request_id/accept', migrationRequestAction('accept'))
  app.post('/api/peer/migration-requests/:request_id/decline', migrationRequestAction('decline'))

  app.get('/api/admin/analytics/summary', (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.analytics) {
      return c.json({ detail: tr('room.api.analytics_unavailable') }, 503)
    }
    const rawDays = c.req.query('days')
    const days = rawDays === undefined || rawDays === '' ? 14 : Number(rawDays)
    if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
      return c.json({ detail: tr('room.api.invalid_days') }, 422)
    }
    const summary = options.analytics.getNodeAnalyticsSummary({ days })
    const storage = {
      total_bytes: 0,
      file_count: 0,
      rooms: [] as Array<{ room_id: string; total_bytes: number; file_count: number }>,
    }
    for (const room of options.rooms?.listRooms() ?? []) {
      const stats = options.roomAttachments?.getRoomStorageStats(room.id)
      if (!stats) continue
      storage.total_bytes += stats.total_bytes
      storage.file_count += stats.file_count
      storage.rooms.push({
        room_id: room.id,
        total_bytes: stats.total_bytes,
        file_count: stats.file_count,
      })
    }
    return c.json({ ...summary, storage })
  })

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
      channels: getPublicUnreadSummaries(options.mailbox, owner, options.rooms),
    })
  })

  app.get('/api/attention/snapshot', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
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
      return roomMutationError(c, err)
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
      return roomMutationError(c, err)
    }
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
      return roomMutationError(c, err)
    }
  })

  app.post('/api/communicate/register', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const kind = typeof body?.['kind'] === 'string' ? body['kind'] : ''
    const clientId = typeof body?.['client_id'] === 'string' ? body['client_id'] : ''
    if (!kind || !clientId) {
      return c.json({ detail: 'kind and client_id are required' }, 422)
    }
    if (!isDesktopRegistrationKind(kind)) {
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
    if (!Array.isArray(versions) || !versions.includes(WORKBENCH_PROTOCOL_VERSION)) {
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
      return c.json({ ...result, negotiated_protocol_version: WORKBENCH_PROTOCOL_VERSION })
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
      return roomMutationError(c, err)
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

  // ---------------------------------------------------------------------------
  // F2F peer surface: private card, standard A2A JSON-RPC, SSE, and invites.
  // ---------------------------------------------------------------------------

  app.get('/api/peer/card', (c) => {
    const auth = peerOrCommunicationAuth(c)
    if (auth.response) return auth.response
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    c.header('Cache-Control', 'no-store')
    const origin = new URL(c.req.url).origin
    return c.json(
      options.peers.buildCard({
        includeActors: true,
        baseUrl: origin,
        ...(auth.nodeId ? { peerNodeId: auth.nodeId } : {}),
      }),
    )
  })

  app.post('/a2a', async (c) => {
    const raw = await c.req.text().catch(() => '')
    const auth = peerOrCommunicationAuth(c, raw)
    if (auth.response) return auth.response
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    let body: Record<string, unknown>
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ detail: tr('peer.api.a2a_invalid') }, 400)
      }
      body = parsed as Record<string, unknown>
    } catch {
      return c.json({ detail: tr('peer.api.a2a_invalid') }, 400)
    }
    const rpcId = body['id'] ?? null
    if (body['jsonrpc'] !== '2.0' || typeof body['method'] !== 'string') {
      return c.json(
        {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32600, message: tr('peer.api.a2a_invalid') },
        },
        400,
      )
    }
    const method = body['method']
    if (method !== 'message/send') {
      return c.json({
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code: -32601,
          message: tr('peer.a2a_method_unsupported', { method }),
        },
      })
    }
    const params = body['params']
    const message =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>)['message']
        : undefined
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return c.json(
        {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32602, message: tr('peer.api.a2a_message_required') },
        },
        400,
      )
    }
    const messageRecord = message as Record<string, unknown>
    const contextId =
      typeof messageRecord['contextId'] === 'string' ? messageRecord['contextId'].trim() : ''
    const messageId =
      typeof messageRecord['messageId'] === 'string'
        ? messageRecord['messageId'].trim()
        : `a2a_${randomBytes(8).toString('hex')}`
    const metadata =
      messageRecord['metadata'] &&
      typeof messageRecord['metadata'] === 'object' &&
      !Array.isArray(messageRecord['metadata'])
        ? (messageRecord['metadata'] as Record<string, unknown>)
        : {}
    const rawEnvelope = metadata[COWORKER_A2A_PEER_EXTENSION_URI]
    if (rawEnvelope !== undefined) {
      try {
        const envelope = rawEnvelope as SignedPeerEnvelope
        if (auth.nodeId && auth.nodeId !== envelope?.from_node_id) {
          return c.json({ detail: tr('peer.api.peer_auth_failed') }, 403)
        }
        await options.peers.handleInboundEnvelope(envelope)
        return c.json({
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            kind: 'task',
            id: envelope.event_id,
            contextId: contextId || `peer:${envelope.from_node_id}`,
            status: { state: 'completed' },
          },
        })
      } catch (err) {
        return c.json({ detail: err instanceof Error ? err.message : String(err) }, 403)
      }
    }
    const parts = Array.isArray(messageRecord['parts']) ? messageRecord['parts'] : []
    const text = parts
      .map((part) =>
        part && typeof part === 'object' && !Array.isArray(part)
          ? typeof (part as Record<string, unknown>)['text'] === 'string'
            ? String((part as Record<string, unknown>)['text'])
            : ''
          : '',
      )
      .filter(Boolean)
      .join('\n')
    if (!hasInboundContent(text)) {
      return c.json(
        {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32602, message: tr('peer.api.a2a_message_required') },
        },
        400,
      )
    }
    runtime.inboxWatcher.push(
      {
        participant_id: auth.nodeId ? `a2a:${auth.nodeId}` : 'a2a:external',
        content: text,
        conversation_id: contextId || null,
        source: 'a2a',
        raw: { jsonrpc_id: rpcId, message_id: messageId },
      },
      { wake: true },
    )
    return c.json({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        kind: 'task',
        id: messageId,
        contextId: contextId || `a2a:${messageId}`,
        status: { state: 'submitted' },
      },
    })
  })

  app.get('/api/peer/stream', (c) => {
    const auth = peerOrCommunicationAuth(c)
    if (auth.response) return auth.response
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const peers = options.peers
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
            // Already closed.
          }
        }
        unsubscribe = peers.subscribePeerStream(auth.nodeId, (event) => {
          safeEnqueue(formatSseData(JSON.stringify(event)))
        })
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

  app.get('/api/peer/invites', (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    return c.json({ invites: options.peers.listInvites() })
  })

  const inviteAction = (action: 'accept' | 'decline') => (c: Context) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const inviteId = c.req.param('invite_id') ?? ''
    try {
      const invite: PendingRoomInvite =
        action === 'accept'
          ? options.peers.acceptInvite(inviteId)
          : options.peers.declineInvite(inviteId)
      return c.json({ invite })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 404)
    }
  }
  app.post('/api/peer/invites/:invite_id/accept', inviteAction('accept'))
  app.post('/api/peer/invites/:invite_id/decline', inviteAction('decline'))

  app.post('/api/rooms/:room_id/member-dm', async (c) => {
    const auth = communicationEndpointAuth(c)
    if (auth) return auth
    if (!options.rooms) return c.json({ detail: tr('room.api.rooms_unavailable') }, 503)
    const roomId = c.req.param('room_id') ?? ''
    const room = options.rooms.getRoom(roomId)
    if (!room) return c.json({ detail: tr('room.missing', { id: roomId }) }, 404)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const targetId =
      (typeof body['member_id'] === 'string' ? body['member_id'] : '') ||
      (typeof body['target_member_id'] === 'string' ? body['target_member_id'] : '') ||
      (typeof body['to'] === 'string' ? body['to'] : '')
    if (!targetId.trim()) {
      return c.json({ detail: tr('peer.api.member_dm_target_required') }, 422)
    }
    const senderId =
      (typeof body['sender_id'] === 'string' ? body['sender_id'] : '') ||
      (typeof body['caller_id'] === 'string' ? body['caller_id'] : '')
    const caller = senderId.trim() || roomCallerFromBody(room, body)
    const content =
      typeof body['content'] === 'string'
        ? body['content']
        : typeof body['message'] === 'string'
          ? body['message']
          : ''
    try {
      if (
        body['caller_id'] !== undefined &&
        options.rooms.resolveCaller(room, roomCallerFromBody(room, body)).id !==
          options.rooms.resolveCaller(room, caller).id
      ) {
        return c.json({ detail: tr('room.api.invalid_body') }, 403)
      }
      return c.json(await options.rooms.relayMemberDm(room.id, caller, targetId, content), 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  // ---------------------------------------------------------------------------
  // Admin peer management. These routes stay unreachable through Relay E2EE.
  // ---------------------------------------------------------------------------

  app.get('/api/admin/peers', (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    return c.json({
      node_id: options.nodeIdentity?.node_id ?? options.peers.identity.node_id,
      settings: options.peers.getSettings(),
      peers: options.peers.listPeers(),
      invites: options.peers.listInvites(),
    })
  })

  app.get('/api/admin/peers/card', (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const origin = new URL(c.req.url).origin
    return c.json(options.peers.encodeCardBundle({ includeActors: true, baseUrl: origin }))
  })

  app.patch('/api/admin/peers/settings', async (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const patch: Partial<{
      public_card_enabled: boolean
      default_exposed_sprites: 'all' | 'none' | string[]
    }> = {}
    if (body['public_card_enabled'] !== undefined) {
      patch.public_card_enabled = Boolean(body['public_card_enabled'])
    }
    if (body['default_exposed_sprites'] !== undefined) {
      const raw = body['default_exposed_sprites']
      if (raw !== 'all' && raw !== 'none' && !Array.isArray(raw)) {
        return c.json({ detail: tr('peer.api.peer_settings_invalid') }, 422)
      }
      patch.default_exposed_sprites = raw as 'all' | 'none' | string[]
    }
    try {
      const settings = options.peers.updateSettings(patch)
      return c.json({ ...settings, settings })
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.post('/api/admin/peers', async (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const card = body['card']
    const bundle =
      typeof body['pairing_bundle'] === 'string'
        ? body['pairing_bundle']
        : typeof body['bundle'] === 'string'
          ? body['bundle']
          : typeof card === 'string'
            ? card
            : ''
    if (!bundle && (!card || typeof card !== 'object' || Array.isArray(card))) {
      return c.json({ detail: tr('peer.api.peer_card_required') }, 422)
    }
    try {
      const peer = options.peers.upsertPeerFromCard({
        cardOrBundle:
          typeof card === 'object' && card && !Array.isArray(card)
            ? (card as A2aAgentCard)
            : bundle,
        ...(typeof body['display_name'] === 'string' ? { displayName: body['display_name'] } : {}),
        ...(typeof body['auth_token'] === 'string' ? { authToken: body['auth_token'] } : {}),
        ...(body['exposed_sprites'] !== undefined
          ? { exposedSprites: body['exposed_sprites'] as 'all' | 'none' | string[] }
          : {}),
        ...(body['allow_auto_join_rooms'] !== undefined
          ? { allowAutoJoinRooms: Boolean(body['allow_auto_join_rooms']) }
          : {}),
      })
      return c.json(peer, 201)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.patch('/api/admin/peers/:node_id', async (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const body = await jsonObjectBody(c)
    if (!body) return c.json({ detail: tr('room.api.invalid_body') }, 422)
    const nodeId = c.req.param('node_id') ?? ''
    if (!options.peers.getPeer(nodeId)) {
      return c.json({ detail: tr('peer.api.peer_missing', { node_id: nodeId }) }, 404)
    }
    try {
      const peer = options.peers.updatePeer(nodeId, {
        ...(body['enabled'] !== undefined ? { enabled: Boolean(body['enabled']) } : {}),
        ...(typeof body['display_name'] === 'string' ? { display_name: body['display_name'] } : {}),
        ...(body['exposed_sprites'] !== undefined
          ? { exposed_sprites: body['exposed_sprites'] as 'all' | 'none' | string[] }
          : {}),
        ...(body['allow_auto_join_rooms'] !== undefined
          ? { allow_auto_join_rooms: Boolean(body['allow_auto_join_rooms']) }
          : {}),
        ...(typeof body['auth_token'] === 'string' || body['auth_token'] === null
          ? { auth_token: body['auth_token'] as string | null }
          : {}),
      })
      return c.json(peer)
    } catch (err) {
      return roomMutationError(c, err)
    }
  })

  app.delete('/api/admin/peers/:node_id', (c) => {
    const auth = requireAdminAuth(c.req.header('authorization'))
    if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    if (!options.peers) return c.json({ detail: tr('peer.api.peers_unavailable') }, 503)
    const nodeId = c.req.param('node_id') ?? ''
    if (!options.peers.removePeer(nodeId)) {
      return c.json({ detail: tr('peer.api.peer_missing', { node_id: nodeId }) }, 404)
    }
    return c.json({ deleted: true, node_id: nodeId })
  })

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
      getTunnelUrl: options.getTunnelUrl,
      onWebSearchChange: options.onWebSearchChange,
      onBubbleThinkingChange: options.onBubbleThinkingChange,
    }),
  )
  mountStaticSpa(app, options.webDistDir)

  return app
}
