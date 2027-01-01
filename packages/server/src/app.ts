import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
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
  ChannelAccessDeniedError,
  type ChannelProgressCoordinator,
  type ChannelRegistry,
  type ChannelTrafficStore,
} from '@coworker/channels'
import type {
  AgentRuntime,
  AttentionControl,
  AttentionMode,
  AttentionRouter,
  AttentionRuleInput,
  CommunicationTokenRegistry,
  MailboxStore,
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
  getPublicUnreadSummaries,
  RuntimeEventCollector,
  type RuntimeConfig,
  type SpriteManager,
  spriteParticipantId,
  type SubconsciousScheduler,
  type TriggerRuntimeConfig,
  type WebhookTriggerSource,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { PluginHostError } from '@coworker/plugin-sdk'
import { runMigrationPreflight } from '@coworker/migrate'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import { resolveDesktopRegistryDir } from './adminConfigSnapshot.js'
import { createAdminRouter } from './adminRoutes.js'
import {
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  STATUS_FIELDS_EXTENSION_POINT,
  type StatusVisibility,
} from '@coworker/server-contracts'
import type { ServerPluginDispatchers } from './plugins/serverRuntimeDispatchers.js'
import {
  buildReleaseInfoFromEntry,
  WebUiRegistry,
  type WebReleaseInfo,
} from './plugins/webUiRegistry.js'
import { adminTokenMatches } from './routes/admin/helpers.js'
import type { AdminAuditStore } from './auditLog.js'
import type { PluginSectionBridge } from './adminConfigSnapshot.js'
import { createLegacyConfigBridgeSet } from './plugins/channelConfigBridges.js'
import {
  listAllBackupEntries,
  memoryDbDirOf,
  resolveBackupSearchDirs,
  restoreEmergencyBackup,
} from './backupHelpers.js'
import {
  buildRuntimeDiagnostics,
  mergeRuntimeDiagnosticContributions,
} from './runtimeDiagnostics.js'
import type { MemoryMigrationCoordinator } from './memorySetup.js'
import { createSpaIndexResponder, isSpaHtmlFallbackEligible, mountStaticSpa } from './staticSpa.js'
import {
  formatSseData,
  RegistrationActiveError,
  RegistrationNotFoundError,
  streamConnectionRejectedMessage,
  StreamHub,
} from './streamHub.js'

const log = getLogger('server.app')

function internalErrorPageHtml(language: 'zh' | 'en'): string {
  const english = language === 'en'
  const lang = english ? 'en' : 'zh-CN'
  const title = english ? 'Service temporarily unavailable' : '服务暂时不可用'
  const message = english
    ? 'The server ran into an unexpected error. Refresh the page to try again. Your local data and background runtime are unaffected.'
    : '服务器遇到了一个意外错误，请稍后刷新页面重试。你的本地数据与后台运行未受影响。'
  const refresh = english ? 'Refresh page' : '刷新页面'
  const home = english ? 'Back to home' : '返回首页'
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>500 · Internal Server Error</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f9fafb; color: #0f1115; font-family: system-ui, sans-serif; }
main { width: min(440px, calc(100vw - 32px)); padding: 32px; border: 1px solid #e5e7eb; border-radius: 16px; background: #fff; box-sizing: border-box; }
h1 { margin: 0 0 10px; font-size: 22px; font-weight: 600; }
p { margin: 0 0 22px; color: #606774; font-size: 14px; line-height: 1.6; }
nav { display: flex; gap: 10px; flex-wrap: wrap; }
a { display: inline-flex; align-items: center; justify-content: center; min-height: 40px; padding: 0 16px; border: 1px solid #e5e7eb; border-radius: 10px; color: #0f1115; text-decoration: none; font-size: 14px; font-weight: 500; }
a:first-child { border-color: #0f1115; background: #0f1115; color: #fff; }
@media (prefers-color-scheme: dark) {
  body { background: #1a1b1e; color: #f9fafb; }
  main { border-color: #3a3a3d; background: #232324; }
  p { color: #a5a5ab; }
  a { border-color: #3a3a3d; color: #f9fafb; }
  a:first-child { border-color: #f9fafb; background: #f9fafb; color: #151517; }
}
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${message}</p>
<nav>
<a href="">${refresh}</a>
<a href="/">${home}</a>
</nav>
</main>
</body>
</html>`
}

function errorPageLanguage(acceptLanguage: string | undefined): 'zh' | 'en' {
  if (!acceptLanguage) return 'zh'
  const ranges = acceptLanguage
    .split(',')
    .map((entry, index) => {
      const [tagPart = '', ...params] = entry.split(';')
      let quality = 1
      for (const param of params) {
        const [name, value] = param.split('=')
        if (name?.trim().toLowerCase() !== 'q') continue
        const parsed = Number(value?.trim())
        quality = Number.isFinite(parsed) ? parsed : 0
      }
      return { tag: tagPart.trim().toLowerCase(), quality, index }
    })
    .filter((range) => range.quality > 0)
    .sort((left, right) => right.quality - left.quality || left.index - right.index)
  for (const range of ranges) {
    if (range.tag === 'en' || range.tag.startsWith('en-')) return 'en'
    if (range.tag === 'zh' || range.tag.startsWith('zh-')) return 'zh'
  }
  return 'zh'
}

const DESKTOP_DEDUP_LIMIT = 4096
/** How long a model-authored `/profile` readme stays fresh (Python `_PROFILE_README_INTERVAL`). */
const PROFILE_README_INTERVAL_DAYS = 14
const PROFILE_README_INTERVAL_MS = PROFILE_README_INTERVAL_DAYS * 24 * 60 * 60 * 1000
const PROFILE_README_MAX_CHARS = 200
/** `/logs/stream` history replay bounds, as declared by the Python API (`Query(..., ge, le)`). */
const LOG_HISTORY_LIMIT_RANGE = { fallback: 40, min: 0, max: 200 }
const LOG_HISTORY_DAYS_RANGE = { fallback: 1, min: 1, max: 30 }
const LOG_HISTORY_LINES_RANGE = { fallback: 2000, min: 0, max: 20_000 }

/** Keys the `/status` route owns itself; plugin contributions may never shadow them. */
const RESERVED_STATUS_KEYS = new Set<string>([
  'status',
  'node_id',
  'is_running',
  'is_sleeping',
  'provider',
  'model',
  'cycle_count',
  'setup_mode',
  'error_state',
  'communication_token_configured',
  'authenticated',
  'identity',
  'providers',
  'model_config',
  'usage_stats',
])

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
  alarms?: AlarmStore
  bubbles?: BubbleManager
  subconscious?: SubconsciousScheduler
  sprites?: SpriteManager
  /** Online memory migration coordinator; one backed by `runtime.memory` is created when omitted. */
  memoryMigration?: MemoryMigrationCoordinator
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
  bootstrapReconnectProof?: string
  pluginHost?: CoworkerPluginHost
  pluginDispatchers?: ServerPluginDispatchers
  webUiRegistry?: WebUiRegistry
  releaseInfo?: WebReleaseInfo
  /** Legacy section -> plugin config bridges applied on hot patches. */
  pluginSectionBridges?: readonly PluginSectionBridge[]
  /**
   * Reserved `/status` extension-point keys and the sole plugin allowed to
   * contribute each (assembly-injected; e.g. `{ node_id: IM_PLUGIN_ID }`).
   */
  statusFieldReservedKeyOwners?: Record<string, string>
  /** Top-level config groups the legacy bridges manage (bootstrap payload). */
  legacyManagedConfigGroups?: readonly string[]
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

function setupRequestAllowed(
  method: string,
  pathname: string,
  allowLegacyImRoutes = true,
): boolean {
  if (
    allowLegacyImRoutes &&
    ((method === 'POST' && pathname === '/a2a') ||
      (method === 'GET' && pathname === '/a2a/stream') ||
      (method === 'POST' && pathname === '/a2a/ack'))
  ) {
    return true
  }
  if (
    (method === 'GET' || method === 'HEAD') &&
    (pathname === '/admin' ||
      pathname === '/admin/' ||
      pathname.startsWith('/admin/') ||
      pathname === '/api/admin/plugins/ui-manifest' ||
      pathname === '/api/admin/events' ||
      pathname.startsWith('/api/plugin-assets/') ||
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
  const bridgeDefaults =
    options.pluginSectionBridges === undefined || options.legacyManagedConfigGroups === undefined
      ? createLegacyConfigBridgeSet()
      : undefined
  const pluginSectionBridges = options.pluginSectionBridges ?? bridgeDefaults?.bridges
  const legacyManagedConfigGroups =
    options.legacyManagedConfigGroups ?? bridgeDefaults?.managedGroups ?? []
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
  // Public plugin routes (`allowBeforeSetup`) answer for themselves: the
  // OpenAI-compatible endpoint returns a `503 setup_required` JSON error from
  // its own handler via `SERVER_RUNTIME_INFO_SERVICE.isSetupMode()`.
  app.use('*', async (c, next) => {
    if (
      !runtime.state.setup_mode ||
      setupRequestAllowed(c.req.method, c.req.path, !options.pluginHost) ||
      Boolean(options.pluginDispatchers?.publicHttp.isAllowedBeforeSetup(c.req.method, c.req.path))
    ) {
      await next()
      return
    }
    c.header('Cache-Control', 'no-store')
    return c.redirect('/admin', 303)
  })

  app.use('*', async (c, next) => {
    const dispatchers = options.pluginDispatchers
    if (!dispatchers || runtime.state.setup_mode || dispatchers.hostHttp.size === 0) {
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
      bindings?.incoming?.socket?.remoteAddress ?? bindings?.server?.incoming?.socket?.remoteAddress
    const response = await dispatchers.hostHttp.dispatch(
      c.req.raw,
      dispatchers.getReservedPrimaryHosts(),
      remoteAddress,
    )
    if (response) return response
    await next()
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
    // Extension-point-driven status fields. Every builtin-trusted contributor
    // may publish fields per visibility branch; core-owned keys are reserved
    // and claims on them are ignored, so a plugin can never override the
    // lifecycle/safety fields below. Duplicate keys resolve first-wins.
    const statusFieldEntries = options.pluginHost
      ? options.pluginHost.extensionPoints.listEntries(STATUS_FIELDS_EXTENSION_POINT)
      : []
    const isBuiltinContributor = (pluginId: string): boolean =>
      options.pluginHost?.getStatus(pluginId)?.trustTier === 'builtin'
    // Reserved keys have exactly one assembly-named owner (e.g. `node_id` for
    // the IM owner); other plugins cannot claim or shadow them because they
    // are in `RESERVED_STATUS_KEYS`.
    const reservedKeyOwner = (key: string): string | null =>
      options.statusFieldReservedKeyOwners?.[key] ?? null
    const resolveReservedNode = (visibility: StatusVisibility): unknown => {
      const owner = reservedKeyOwner('node_id')
      if (!owner) return undefined
      for (const entry of statusFieldEntries) {
        if (entry.pluginId !== owner) continue
        const contribution = entry.contribution
        if (contribution.key !== 'node_id' || !contribution.visibility.includes(visibility)) {
          continue
        }
        if (!isBuiltinContributor(entry.pluginId)) continue
        try {
          return contribution.resolve()
        } catch {
          return undefined
        }
      }
      return undefined
    }
    const extensionStatusFields = (visibility: StatusVisibility): Record<string, unknown> => {
      const out: Record<string, unknown> = {}
      for (const entry of statusFieldEntries) {
        const contribution = entry.contribution
        if (!contribution.visibility.includes(visibility)) continue
        if (!isBuiltinContributor(entry.pluginId)) continue
        if (RESERVED_STATUS_KEYS.has(contribution.key)) continue
        if (contribution.key in out) continue
        try {
          out[contribution.key] = contribution.resolve()
        } catch {
          // A failing contribution stays absent rather than failing /status.
        }
      }
      return out
    }
    const nodeId = (visibility: StatusVisibility) => resolveReservedNode(visibility)

    if (tokens.isExplicit) {
      const authenticated = tokens.matches(c.req.header('authorization'))
      if (!authenticated) {
        return c.json({
          status: lifecycle,
          node_id: nodeId('public_unauthenticated'),
          is_running: s.is_running,
          is_sleeping: s.is_sleeping,
          setup_mode: s.setup_mode,
          communication_token_configured: true,
          authenticated: false,
          ...extensionStatusFields('public_unauthenticated'),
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
        node_id: nodeId('public_authenticated'),
        setup_mode: s.setup_mode,
        error_state: s.error_state ?? null,
        communication_token_configured: true,
        authenticated: true,
        ...(displayName ? { identity: { name: displayName } } : {}),
        providers: runtime.brain.listProviders(),
        model_config: modelConfigPayload(),
        ...(usageSnap ? { usage_stats: usageSnap } : {}),
        ...extensionStatusFields('public_authenticated'),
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
      node_id: nodeId('no_token'),
      setup_mode: s.setup_mode,
      error_state: s.error_state ?? null,
      ...(displayName ? { identity: { name: displayName } } : {}),
      providers: runtime.brain.listProviders(),
      model_config: modelConfigPayload(),
      ...(usageSnap ? { usage_stats: usageSnap } : {}),
      ...extensionStatusFields('no_token'),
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
    const accessDenied = (channel: string, participant: string) =>
      c.json(
        {
          detail: tr('api.message.channel_access_denied', { channel, participant }),
        },
        403,
      )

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
      if (options.channels) {
        // One gate for every REST inbound: the registry records the denied
        // traffic row itself before the typed error surfaces here.
        try {
          options.channels.checkInboundAccess(senderId, { source: 'rest' })
        } catch (err) {
          if (err instanceof ChannelAccessDeniedError) {
            return accessDenied(err.channel, senderId)
          }
          throw err
        }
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
      if (options.channels) {
        // The registry gate resolves the Desktop policy namespace
        // (`descriptor.accessChannelFor`) instead of the duplicated
        // desktop/coworker_desktop pair this handler used to check.
        try {
          options.channels.checkInboundAccess(message.sender_id, { source: 'coworker_desktop' })
        } catch (err) {
          if (err instanceof ChannelAccessDeniedError) {
            return accessDenied(err.channel, message.sender_id)
          }
          throw err
        }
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
      if (options.channels) {
        try {
          options.channels.checkInboundAccess(message.sender_id, { source: 'rest' })
        } catch (err) {
          if (err instanceof ChannelAccessDeniedError) {
            return accessDenied(err.channel, message.sender_id)
          }
          throw err
        }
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
    if (options.channels) {
      // Unified submission through the channel registry: access was
      // pre-checked above; the gate owns the empty-frame filter, the traffic
      // row, and the activity bookkeeping for every inbound transport.
      let result: Awaited<ReturnType<ChannelRegistry['submitInbound']>>
      try {
        result = await options.channels.submitInbound({
          participant_id: message.sender_id,
          conversation_id: message.conversation_id ?? null,
          content: effectiveContent,
          source: inboundChannel,
          ...(savedAttachments.length > 0 ? { attachments: savedAttachments } : {}),
        })
      } catch (err) {
        // Requests racing the channel startup answer 503 instead of 500.
        if (err instanceof PluginHostError && err.code === 'channels_not_started') {
          return c.json({ detail: tr('api.message.channels_not_started') }, 503)
        }
        throw err
      }
      if (result.status === 'denied') {
        return accessDenied(result.accessChannel, message.sender_id)
      }
      if (result.status === 'empty') {
        log.debug(`Dropped empty inbound message from ${message.sender_id} via ${inboundChannel}`)
      }
    } else {
      // No registry wired (embedded harnesses): the legacy inline delivery.
      // A message that carries neither text nor an attachment is not a message.
      // The caller is acknowledged as usual, so an integration that posts an
      // empty body keeps working, but nothing reaches the model as an empty turn.
      const deliverable = hasInboundContent(effectiveContent, savedAttachments)
      trafficStore?.record({
        direction: 'inbound',
        channel: isDesktop ? 'coworker_desktop' : 'stream',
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

  app.get('/api/debug/tasks', async (c) => {
    const result = buildRuntimeDiagnostics({
      runtime,
      channels: options.channels,
      progressCoordinator: options.progressCoordinator ?? options.channels?.progress ?? undefined,
      bubbles: options.bubbles,
      currentRequestName: 'api-debug-tasks',
    })
    const entries = options.pluginHost?.extensionPoints.listEntries(
      RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
    )
    return c.json(await mergeRuntimeDiagnosticContributions(result, entries ?? []))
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

  const webUiRegistry =
    options.webUiRegistry ??
    (options.pluginHost
      ? new WebUiRegistry({
          pluginHost: options.pluginHost,
          ...(options.releaseInfo ? { releaseInfo: options.releaseInfo } : {}),
        })
      : undefined)
  // Live channel health rides the admin event stream as throttled
  // `channel.status_changed` events, so the console workbench shows real
  // run states without polling.
  if (webUiRegistry && options.channels) {
    const throttleMs = 500
    const lastSentAt = new Map<string, number>()
    const trailing = new Map<string, NodeJS.Timeout>()
    const pendingReports = new Map<
      string,
      Parameters<typeof webUiRegistry.emitChannelStatusChanged>[1]
    >()
    options.channels.onHealthChange((channelId, report) => {
      const now = Date.now()
      const last = lastSentAt.get(channelId) ?? 0
      if (now - last >= throttleMs) {
        const existingTimer = trailing.get(channelId)
        if (existingTimer) {
          clearTimeout(existingTimer)
          trailing.delete(channelId)
        }
        pendingReports.delete(channelId)
        lastSentAt.set(channelId, now)
        webUiRegistry!.emitChannelStatusChanged(channelId, report)
        return
      }
      // Keep the latest report within the throttle window so rapid transitions
      // (e.g. degraded -> error -> healthy) emit the newest state, never stale data.
      pendingReports.set(channelId, report)
      if (trailing.has(channelId)) return
      const timer = setTimeout(
        () => {
          trailing.delete(channelId)
          const latest = pendingReports.get(channelId) ?? report
          pendingReports.delete(channelId)
          lastSentAt.set(channelId, Date.now())
          webUiRegistry!.emitChannelStatusChanged(channelId, latest)
        },
        throttleMs - (now - last),
      )
      timer.unref?.()
      trailing.set(channelId, timer)
    })
  }
  const releaseInfo = options.releaseInfo ?? webUiRegistry?.release ?? buildReleaseInfoFromEntry()
  const resolvedAdminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()

  app.get('/api/public/plugins/ui-manifest', (c) => {
    const principal =
      tokens.isExplicit && tokens.matches(c.req.header('authorization'))
        ? 'authenticated'
        : 'anonymous'
    c.header('Cache-Control', 'no-store')
    if (!webUiRegistry) {
      return c.json({
        webApiVersion: 1,
        surface: 'public',
        principal,
        release: releaseInfo,
        plugins: [],
      })
    }
    return c.json(webUiRegistry.buildManifest({ surface: 'public', principal }))
  })

  app.get('/api/plugin-assets/:token/*', (c) => {
    if (!webUiRegistry) return c.text('Not Found', 404)
    const token = c.req.param('token') ?? ''
    if (!token) return c.text('Not Found', 404)
    // Inspect the raw request URL pathname before framework normalization so
    // dot-segment traversals (`/../`) are rejected explicitly.
    let rawPathname: string
    try {
      rawPathname = new URL(c.req.raw.url).pathname
    } catch {
      return c.text('Not Found', 404)
    }
    const prefix = `/api/plugin-assets/${token}/`
    const prefixIndex = rawPathname.indexOf(prefix)
    const relPath =
      prefixIndex >= 0
        ? rawPathname.slice(prefixIndex + prefix.length)
        : c.req.path.replace(/^\/api\/plugin-assets\/[^/]+\/?/, '')
    return webUiRegistry.serveAsset(token, relPath)
  })

  const handleStandalonePage = async (c: Context, next: () => Promise<void>) => {
    if (!webUiRegistry) return c.text('Not Found', 404)
    const slug = c.req.param('slug') ?? ''
    const auth = c.req.header('authorization')
    const principal =
      resolvedAdminToken &&
      auth?.startsWith('Bearer ') &&
      adminTokenMatches(auth.slice('Bearer '.length), resolvedAdminToken)
        ? 'admin'
        : tokens.isExplicit && tokens.matches(auth)
          ? 'authenticated'
          : 'anonymous'
    let rawPathname: string
    try {
      rawPathname = new URL(c.req.raw.url).pathname
    } catch {
      return c.text('Not Found', 404)
    }
    const basePrefix = `/p/${slug}`
    const relPath =
      rawPathname.length > basePrefix.length && rawPathname.startsWith(`${basePrefix}/`)
        ? rawPathname.slice(basePrefix.length + 1)
        : ''
    const response = webUiRegistry.serveStandalonePage(slug, relPath, principal)
    if (response) return response
    if (!path.extname(relPath) && webUiRegistry.hasPublicClientBundle(principal)) {
      await next()
      return
    }
    return c.text('Not Found', 404)
  }

  app.get('/p/:slug', handleStandalonePage)
  app.get('/p/:slug/*', handleStandalonePage)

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
      pluginHost: options.pluginHost,
      pluginDispatchers: options.pluginDispatchers,
      webUiRegistry,
      releaseInfo,
      pluginSectionBridges,
      legacyManagedConfigGroups,
      onBubbleThinkingChange: options.onBubbleThinkingChange,
    }),
  )
  mountStaticSpa(app, options.webDistDir)
  if (options.pluginDispatchers) {
    const publicHttp = options.pluginDispatchers.publicHttp
    app.all('*', async (c, next) => {
      if (publicHttp.size === 0) {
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
      const response = await publicHttp.dispatch(c.req.raw, {
        pathname: c.req.path,
        ...(remoteAddress ? { remoteAddress } : {}),
      })
      if (response) return response
      await next()
    })
  }

  const spaIndexResponder = createSpaIndexResponder(options.webDistDir)

  app.notFound(async (c) => {
    if (
      spaIndexResponder &&
      isSpaHtmlFallbackEligible(c.req.method, c.req.path, c.req.header('accept'))
    ) {
      return spaIndexResponder({
        status: 404,
        headOnly: c.req.method.toUpperCase() === 'HEAD',
        varyAccept: true,
      })
    }
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    return c.text('404 Not Found', 404)
  })

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse()
    log.error('Unhandled HTTP error', { method: c.req.method, path: c.req.path, err })
    if (isSpaHtmlFallbackEligible(c.req.method, c.req.path, c.req.header('accept'))) {
      const headOnly = c.req.method.toUpperCase() === 'HEAD'
      const language = errorPageLanguage(c.req.header('accept-language'))
      return new Response(headOnly ? null : internalErrorPageHtml(language), {
        status: 500,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          vary: 'Accept, Accept-Language',
        },
      })
    }
    return c.json({ detail: 'Internal Server Error' }, 500)
  })

  return app
}
