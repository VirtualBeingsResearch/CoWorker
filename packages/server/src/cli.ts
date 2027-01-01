import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import {
  ChannelAccessPolicy,
  ChannelActivityStore,
  channelActivityPath,
  ChannelProgressCoordinator,
  ChannelRegistry,
  ChannelTrafficStore,
  createChannelProvider,
  DesktopDispatcher,
  DesktopRegistry,
  type ChannelAccessRule,
  type ClosePlaceholdersReason,
} from '@coworker/channels'
import type { CommunicateDispatchRequest } from '@coworker/contracts'
import {
  AgentRuntime,
  AlarmStore,
  type AlarmFileMigrationResult,
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  Brain,
  BubbleHandoffMatcher,
  BubbleManager,
  bubbleParticipantId,
  CodeJobEventHub,
  CommunicationTokenRegistry,
  createAlarmTools,
  configureLogging,
  flushLogging,
  flushLoggingSync,
  createBubbleTools,
  createCommunicateTools,
  createCoreProvider,
  createFileTools,
  createLLMProvider,
  createMainCommunicateAdapter,
  createMemoryTools,
  createPersonaTools,
  createSpriteInboundRouter,
  createSpriteTools,
  createSystemTools,
  createTaskTools,
  createToolInvocationObserver,
  createVisionTools,
  DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES,
  DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS,
  effectiveAdminToken,
  effectiveCommunicationToken,
  getLogger,
  HeuristicAttentionScorer,
  Identity,
  InteractionLogger,
  InteractionLogStore,
  type LegacyModelMigrationPlan,
  loadAdminOverrides,
  loadAndUpdateEnvSnapshot,
  loadConfig,
  loadDotEnvFile,
  loadExternalProviders,
  defaultModelForType,
  MailboxStore,
  MarkdownAssetLoader,
  migrateAllAlarmsV1ToV2,
  migrateLegacyModelIds,
  migrateModelId,
  MockLLMProvider,
  parseModelCapabilities,
  parseModelPrices,
  parseConsoleLogLevel,
  PersonStore,
  type RestartCheckResult,
  type RunningBuildInfo,
  type RuntimeConfig,
  RuntimeEventCollector,
  SpriteManager,
  spriteParticipantId,
  SubconsciousModeLoader,
  SubconsciousScheduler,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  UsageStatsStore,
  ToolScopeRegistry,
  writeAdminOverrides,
} from '@coworker/core'
import { createToolBrowserPlugin } from '@coworker/plugin-tool-browser'
import { createToolCodeExecPlugin } from '@coworker/plugin-tool-code-exec'
import { createToolScriptPlugin } from '@coworker/plugin-tool-script'
import {
  createToolWebSearchPlugin,
  TOOL_WEB_SEARCH_PLUGIN_ID,
  type WebSearchProviderConfig,
} from '@coworker/plugin-tool-web-search'
import { configureLocale, createI18nProvider, tr } from '@coworker/i18n'
import { applyMigration, runMigrationPreflight } from '@coworker/migrate'
import { MemoryEngine } from '@coworker/memory'
import { CoworkerPluginHost, loadExternalPlugins } from '@coworker/plugin-host'
import type { ConfigApplyResult } from '@coworker/plugin-sdk'
import {
  createWeixinPlugin,
  WEIXIN_PLUGIN_ID,
  weixinConfigFromSection,
} from '@coworker/plugin-channel-weixin'
import {
  ServerPluginDispatchers,
  buildReleaseInfoFromEntry,
  createServerProvider,
  resolvePromptInstructions,
} from './plugins/index.js'
import { createImPlugin, IM_PLUGIN_ID } from '@coworker/plugin-im'
import { NET_RELAY_PLUGIN_ID, createNetRelayPlugin } from '@coworker/plugin-net-relay'
import { NET_TUNNEL_PLUGIN_ID, createNetTunnelPlugin } from '@coworker/plugin-net-tunnel'
import { createNetTailscalePlugin } from '@coworker/plugin-net-tailscale'
import { createServiceHostPlugin } from '@coworker/plugin-service-host'
import { TUNNEL_STATUS_SERVICE, type TunnelStatusService } from '@coworker/server-contracts'
import {
  TELEGRAM_PLUGIN_ID,
  createTelegramChannelPlugin,
  telegramConfigFromSection,
} from '@coworker/plugin-channel-telegram'
import {
  WECOM_PLUGIN_ID,
  createWeComChannelPlugin,
  wecomConfigFromSection,
} from '@coworker/plugin-channel-wecom'
import {
  OPENAI_COMPAT_PLUGIN_ID,
  createOpenAiCompatChannelPlugin,
  createRegistryExtraTokenStore,
  openaiCompatConfigFromApiSection,
} from '@coworker/plugin-channel-openai-compat'
import { createImRuntime, inspectPairingCode } from '@coworker/im-runtime'
import { resolveRunningBuild } from './buildStamp.js'
import {
  createEmbedder,
  createMemoryStore,
  describeMemorySetupIssue,
  MemoryIndexRepairJob,
  MemoryMigrationCoordinator,
  pinLegacyMemoryBackend,
  reportChromaWarning,
  reportMemoryIndexRepair,
  resolveEmbedderKind,
  resolveMemoryBackend,
  type ManagedChromaHolder,
} from './memorySetup.js'
import {
  buildEffectiveConfig,
  resolveDesktopRegistryDir,
  webSearchConfigFromSection,
} from './adminConfigSnapshot.js'
import {
  createLegacyConfigBridgeSet,
  weixinEnvRuntimeConfig,
} from './plugins/channelConfigBridges.js'
import { createStreamChannelPlugin } from './plugins/streamChannelPlugin.js'
import { AdminAuditStore } from './auditLog.js'
import {
  serializeMemoryMigrationProgress,
  serializeMemoryMigrationSnapshot,
} from './routes/admin/memoryMigration.js'
import { createApp } from './app.js'
import {
  clearStartupIntent,
  loadBootstrapStartupIntent,
  type BootstrapStartupIntent,
} from './startupIntent.js'
import { attentionUpdateMetadata, StreamChannelAdapter, StreamHub } from './streamHub.js'

const log = getLogger('server.cli')

function asRec(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {}
}

/** Keeps extra communication tokens the model issues through `openai:control` across restarts. */
export function persistExtraCommunicationTokens(
  config: RuntimeConfig,
  snapshot: Record<string, string>,
): void {
  const overrides = loadAdminOverrides(config.admin.configFile)
  writeAdminOverrides(config.admin.configFile, {
    ...overrides,
    api: { ...asRec(overrides['api']), communication_tokens: { ...snapshot } },
  })
}

/**
 * The default provider and model that were actually configured, through the
 * environment (`LLM__DEFAULT_PROVIDER`) or an admin override.
 *
 * The effective config fills both in with the first provider that has a key.
 * That fallback must not choose the model: an instance whose default provider
 * was not configured, or is not registered, stays in first-run setup mode as
 * in Python (`setup_required = brain.active_provider is None`).
 */
function explicitDefaultModel(
  config: RuntimeConfig,
  adminLlm: Record<string, unknown>,
): { provider: string; model: string } {
  const text = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.trim() ? value.trim() : fallback
  return {
    provider: text(adminLlm['default_provider'], config.llm.defaultProvider),
    model: text(adminLlm['default_model'], config.llm.defaultModel),
  }
}

const llmLog = log.child('llm')

/**
 * Reports a provider that could not be built. The failure still goes on to
 * stop the start, as it did before it was reported.
 */
function registerProviderReported<T>(name: string, register: () => T): T {
  try {
    return register()
  } catch (err) {
    // The catalog line ends where the cause begins.
    llmLog.error(tr('log.provider_skipped', { provider: name, error: '' }), err)
    throw err
  }
}

function createConfiguredBrain(
  modelMigration: LegacyModelMigrationPlan,
  effLlm: Record<string, unknown>,
  effMemory: Record<string, unknown>,
  effAgent: Record<string, unknown>,
  adminLlm: Record<string, unknown> = {},
  brainOptions: { retryBackoffMs?: number } = {},
): Brain {
  // `config` and `effLlm` already name the replacement of every legacy model ID.
  const config = modelMigration.config
  const messageTimePrefix =
    typeof effAgent['message_time_prefix'] === 'boolean'
      ? effAgent['message_time_prefix']
      : config.agent.messageTimePrefix
  const fallbackRecoverySeconds =
    typeof effLlm['fallback_recovery_seconds'] === 'number'
      ? effLlm['fallback_recovery_seconds']
      : config.llm.fallbackRecoverySeconds
  const explicitDefault = explicitDefaultModel(config, adminLlm)
  const brain = new Brain(explicitDefault.provider, explicitDefault.model, {
    messageTimePrefix,
    fallbackRecoverySeconds,
    // Registering a provider never makes it the active model by itself.
    autoActivateProvider: false,
    retryBackoffMs: brainOptions.retryBackoffMs,
  })
  brain.setMemoryExtractConfig({
    provider: String(effMemory['mem0_llm_provider'] || '').trim() || null,
    model: String(effMemory['mem0_llm_model'] || '').trim() || null,
    thinking:
      typeof effMemory['mem0_llm_thinking'] === 'boolean'
        ? effMemory['mem0_llm_thinking']
        : config.memory.mem0LlmThinking,
  })
  if (typeof effLlm['max_tokens'] === 'number' && effLlm['max_tokens'] > 0) {
    brain.setMaxTokens(effLlm['max_tokens'])
  }
  const effectiveThinking = String(effLlm['thinking_effort'] ?? '').trim()
  if (effectiveThinking) {
    brain.updateModelConfig({ thinking_effort: effectiveThinking })
  }
  brain.updateModelConfig({
    summary: {
      provider: String(effLlm['summary_provider'] || '').trim() || null,
      model: String(effLlm['summary_model'] || '').trim() || null,
      thinking: typeof effLlm['summary_thinking'] === 'boolean' ? effLlm['summary_thinking'] : null,
      thinking_effort: String(effLlm['summary_thinking_effort'] || '').trim() || null,
    },
    vision: {
      provider: String(effLlm['vision_provider'] || '').trim() || null,
      model: String(effLlm['vision_model'] || '').trim() || null,
      thinking: typeof effLlm['vision_thinking'] === 'boolean' ? effLlm['vision_thinking'] : null,
      thinking_effort: String(effLlm['vision_thinking_effort'] || '').trim() || null,
    },
  })

  // 1) Register external providers from .env flat keys, providers.json, and flat admin_config overrides
  const providersFile = String(effLlm['providers_file'] || config.llm.providersFile).trim()
  for (const ext of loadExternalProviders(process.env, providersFile)) {
    registerProviderReported(ext.name, () =>
      brain.registerProvider(
        createLLMProvider({
          name: ext.name,
          type: ext.type,
          apiKey: ext.apiKey,
          baseUrl: ext.baseUrl || undefined,
          // The catalog default of a provider may itself be a retired ID.
          defaultModel: migrateModelId(ext.type, ext.defaultModel),
          modelCapabilities: ext.modelCapabilities,
        }),
      ),
    )
  }

  const flatAdminProviders = [
    { name: 'openai', keyField: 'openai_api_key', urlField: 'openai_base_url' },
    { name: 'anthropic', keyField: 'anthropic_api_key', urlField: 'anthropic_base_url' },
    { name: 'deepseek', keyField: 'deepseek_api_key', urlField: 'deepseek_base_url' },
    { name: 'qwen', keyField: 'qwen_api_key', urlField: 'qwen_base_url' },
    { name: 'zhipu', keyField: 'zhipu_api_key', urlField: 'zhipu_base_url' },
    { name: 'minimax', keyField: 'minimax_api_key', urlField: 'minimax_base_url' },
    { name: 'opencode-go', keyField: 'opencode_go_api_key', urlField: 'opencode_go_base_url' },
  ] as const
  for (const spec of flatAdminProviders) {
    const apiKey = String(effLlm[spec.keyField] ?? '').trim()
    if (!apiKey) {
      // Most installs configure one or two keys, so this is no occasion for the console.
      llmLog.debug(`Skipping LLM provider '${spec.name}': API key is empty`)
      continue
    }
    const baseUrl = String(effLlm[spec.urlField] ?? '').trim() || undefined
    const defaultModel =
      (String(effLlm['default_provider'] ?? '').trim() === spec.name &&
        String(effLlm['default_model'] ?? '').trim()) ||
      defaultModelForType(spec.name)
    registerProviderReported(spec.name, () =>
      brain.upsertProvider(
        createLLMProvider({
          name: spec.name,
          type: spec.name,
          apiKey,
          baseUrl,
          defaultModel: migrateModelId(spec.name, defaultModel),
        }),
      ),
    )
  }

  // 2) Register/override with managed providers from admin_config.json (admin_config > .env > env)
  const managed = Array.isArray(effLlm['managed_providers']) ? effLlm['managed_providers'] : []
  for (const rawEntry of managed) {
    const entry = asRec(rawEntry)
    const name = String(entry['name'] || entry['type'] || '').trim()
    const type = String(entry['type'] || name).trim()
    const apiKey = String(entry['api_key'] || '').trim()
    const baseUrl = String(entry['base_url'] || '').trim() || undefined
    // The provider's own model, else the configured default model, else what
    // the catalog starts this type on; the admin console resolves it the same
    // way, so a provider does not change its default model after a restart.
    const defaultModel =
      String(entry['default_model'] || effLlm['default_model'] || '').trim() ||
      defaultModelForType(type)
    if (!name || !apiKey) {
      llmLog.debug(`Skipping managed provider '${name || type}': name or API key is empty`)
      continue
    }
    registerProviderReported(name, () =>
      brain.upsertProvider(
        createLLMProvider({
          name,
          type,
          apiKey,
          baseUrl,
          defaultModel: migrateModelId(type, defaultModel),
          modelCapabilities: parseModelCapabilities(entry['model_capabilities']),
        }),
      ),
    )
  }

  // Fallback entries are checked against the registered providers, so they
  // are configured only once every provider is (`_register_providers`
  // precedes `_validate_model_runtime_config` in application.py).
  if (Array.isArray(effLlm['fallbacks'])) {
    brain.updateModelConfig({
      fallbacks: effLlm['fallbacks'].map((v) => String(v)).filter(Boolean),
    })
  }

  // Only a configured default activates a provider, and only when it is
  // registered. A configured default whose key is missing leaves the instance
  // in setup mode instead of silently running on another provider.
  if (explicitDefault.provider && brain.listProviders().includes(explicitDefault.provider)) {
    brain.switchModel(explicitDefault.provider, explicitDefault.model)
  }

  // 3) Apply model_runtime_config.json (highest priority for runtime model switch/thinking)
  const runtimeModelConfigFile = String(
    effLlm['runtime_config_file'] || config.llm.runtimeConfigFile,
  ).trim()
  brain.loadRuntimeModelConfigFile(runtimeModelConfigFile, modelMigration)

  if (brain.listProviders().length === 0) {
    if (process.env['COWORKER_ENABLE_MOCK_PROVIDER'] === '1') {
      // The mock provider is an explicit opt-in for tests and development.
      brain.registerProvider(new MockLLMProvider('mock', 'mock-model'))
      brain.switchModel('mock', 'mock-model')
    }
  }

  return brain
}

/**
 * Strictly read-only preflight check matching Python `--check` (`application.py:_run_check`):
 * validates effective config, locale, providers/model selection, and optional identity
 * without opening mutable memory/short-term stores, writing `env_snapshot.json`, or consuming
 * pending `restart_self` / `sleep` tool recovery.
 */
export function runConfigCheck(config: RuntimeConfig): {
  profile: string
  storeName: string
  embedderName: string
  providers: string[]
} {
  const layers = buildEffectiveConfig(config, '', process.env, {
    pluginSectionBridges: createLegacyConfigBridgeSet().bridges,
  })
  // Read-only: the model-ID migration is applied in memory only.
  const modelMigration = migrateLegacyModelIds(config, layers.effective, {
    overrides: layers.overrides,
  })
  const overrides = modelMigration.overrides
  const effective = modelMigration.effective
  const effI18n = asRec(effective['i18n'])
  const effLlm = asRec(effective['llm'])
  const effMemory = asRec(effective['memory'])
  const effAgent = asRec(effective['agent'])

  const effectiveLocale =
    typeof effI18n['locale'] === 'string' && effI18n['locale'].trim()
      ? (effI18n['locale'].trim() as RuntimeConfig['locale'])
      : config.locale
  configureLocale(effectiveLocale)

  const brain = createConfiguredBrain(
    modelMigration,
    effLlm,
    effMemory,
    effAgent,
    asRec(overrides['llm']),
  )

  // Read-only: an instance upgraded from Python's default mem0 backend is
  // reported as mem0 here and pinned explicitly on the next real start.
  const memoryBackend = resolveMemoryBackend(config, overrides).backend
  const storeName = memoryBackend === 'file' ? 'file' : 'chroma'
  const embedderName = resolveEmbedderKind(config, memoryBackend)
  const setupIssue = describeMemorySetupIssue(config, {
    ...effMemory,
    backend: memoryBackend,
  })
  if (setupIssue) {
    throw new Error(tr('system.memory_chroma_unavailable', { error: setupIssue }))
  }

  const identityDir =
    String(effAgent['identity_dir'] || '').trim() || path.join(config.dataDir, 'identity')
  if (existsSync(identityDir)) {
    const identity = new Identity(identityDir)
    identity.load()
  }

  return {
    profile: config.profile,
    storeName,
    embedderName,
    providers: brain.listProviders(),
  }
}

/**
 * Migrates legacy v1 alarm files and quarantines corrupt ones during a real
 * startup. Read-only preflight runs (`--check` and `--migrate-check`) must
 * never mutate disk, so they skip the phase entirely.
 */
export function runStartupAlarmMigration(options: {
  dataDir: string
  memoryDbPath: string
  args?: readonly string[]
  now?: Date
}): AlarmFileMigrationResult[] {
  const args = options.args ?? process.argv.slice(2)
  if (args.includes('--check') || args.includes('--migrate-check')) return []
  return migrateAllAlarmsV1ToV2({
    dataDir: options.dataDir,
    memoryDbPath: options.memoryDbPath,
    now: options.now,
  })
}

export async function createRuntimeFromConfig(
  config: RuntimeConfig,
  cliOverrides: {
    cliHost?: string
    cliPort?: number
    startupReason?: 'start' | 'restart'
    validateBeforeRestart?: () => Promise<RestartCheckResult>
    onRestartRequested?: () => void
    /** Asks a public IP geolocation service for the current location at start-up. */
    detectLocation?: boolean
    /** Backoff base between retries of a failing model; tests shorten it. */
    retryBackoffMs?: number
    /** The compiled build the process runs from; omitted when running from source. */
    build?: RunningBuildInfo | null
    /** The process runs compiled output that carries no stamp this runtime can read. */
    buildUnknown?: boolean
  } = {},
): Promise<{
  runtime: AgentRuntime
  inheritedConfig: RuntimeConfig
  tokens: CommunicationTokenRegistry
  channels: ChannelRegistry
  progressCoordinator: ChannelProgressCoordinator
  streamHub: StreamHub
  desktopRegistry: DesktopRegistry
  desktopDispatcher: DesktopDispatcher
  alarms: AlarmStore
  bubbles: BubbleManager
  subconscious: SubconsciousScheduler
  spriteManager: SpriteManager
  mailbox: MailboxStore
  attentionFeedback: AttentionFeedbackScheduler
  attentionRouter: AttentionRouter
  attentionControl: AttentionControl
  pluginHost: CoworkerPluginHost
  pluginDispatchers: ServerPluginDispatchers
  getImPublicEndpoint: () => string | null
  setImPublicEndpoint: (endpoint: string | null) => void
  /** Directory holding short-term state; also where the bootstrap startup intent lives. */
  memoryDbPath: string
  /** Repair of memories Chroma's vector index lost; started by the entry point once the instance is up. */
  memoryIndexRepair: MemoryIndexRepairJob
  /** Online memory migration coordinator; runs only when the admin API or an explicit CLI flag starts it. */
  memoryMigration: MemoryMigrationCoordinator
  /** Present only on the first start after first-run setup completed. */
  startupIntent: BootstrapStartupIntent | null
  auditStore: AdminAuditStore
  trafficStore: ChannelTrafficStore
  interactionLogStore: InteractionLogStore
  eventCollector: RuntimeEventCollector
  workspaceRoot: string
  adminToken: string
  effectiveApi: { host: string; port: number; corsOrigins: string[] }
  resolvedDirs: {
    identityDir: string
    skillsDir: string
    palacesDir: string
    subconsciousDir: string
    logsDir: string
  }
  startChannels: () => Promise<void>
  updateWebSearchConfig: (
    next: WebSearchProviderConfig,
  ) => ConfigApplyResult | void | Promise<ConfigApplyResult | void>
  onBubbleThinkingChange: (thinking: boolean) => void
  /** Dispatch target the relay plugin forwards into; set once the app exists. */
  appFetchHandle: { fetch?: (request: Request) => Promise<Response> }
  close: (options?: { reason?: ClosePlaceholdersReason }) => Promise<void>
}> {
  const inheritedConfig = structuredClone(config)
  // Reported once logging is configured below, so that it reaches the log file.
  let pinnedBackendNotice: string | null = null
  pinLegacyMemoryBackend(config, process.env, (message) => {
    pinnedBackendNotice = message
  })
  const layers = buildEffectiveConfig(config, '', process.env, {
    pluginSectionBridges: createLegacyConfigBridgeSet().bridges,
  })
  const modelMigration = migrateLegacyModelIds(config, layers.effective, {
    overrides: layers.overrides,
  })
  const overrides = modelMigration.overrides
  const effective = modelMigration.effective
  const effI18n = asRec(effective['i18n'])
  const effLlm = asRec(effective['llm'])
  const effMemory = asRec(effective['memory'])
  const effAgent = asRec(effective['agent'])
  const effApi = asRec(effective['api'])
  const effWeixin = asRec(effective['weixin'])
  const effTelegram = asRec(effective['telegram'])
  const effDesktopUpdates = asRec(effective['desktop_updates'])
  const effAdmin = asRec(effective['admin'])
  const effChannelAccess = asRec(effective['channel_access'])
  const effRelay = asRec(effective['relay'])
  const effTunnel = asRec(effective['tunnel'])

  // From here on every report reaches the log file and follows `COWORKER_LOG_LEVEL`.
  const workspaceRoot = process.env['COWORKER_WORKSPACE_PATH']?.trim() || process.cwd()
  const logsDir = configureRuntimeLogging(config, effAgent, workspaceRoot)
  log.info('Starting coworker')
  if (pinnedBackendNotice) log.child('memory').info(pinnedBackendNotice)

  if (typeof effRelay['enabled'] === 'boolean') config.relay.enabled = effRelay['enabled']
  if (typeof effRelay['url'] === 'string')
    config.relay.url = effRelay['url'].trim().replace(/\/+$/, '')
  if (typeof effRelay['instance_id'] === 'string')
    config.relay.instanceId = effRelay['instance_id'].trim()
  if (typeof effRelay['instance_private_key'] === 'string') {
    config.relay.instancePrivateKey = effRelay['instance_private_key'].trim()
  }
  if (typeof effRelay['relay_public_key'] === 'string') {
    config.relay.relayPublicKey = effRelay['relay_public_key'].trim()
  }
  if (typeof effRelay['auth_epoch'] === 'number' && Number.isInteger(effRelay['auth_epoch'])) {
    config.relay.authEpoch = effRelay['auth_epoch']
  }

  const effTunnelMode = String(effTunnel['mode'] ?? '')
    .trim()
    .toLowerCase()
  if (effTunnelMode === 'off' || effTunnelMode === 'quick' || effTunnelMode === 'named') {
    config.tunnel.mode = effTunnelMode
  }
  if (typeof effTunnel['token'] === 'string') config.tunnel.token = effTunnel['token'].trim()
  if (typeof effTunnel['public_url'] === 'string') {
    config.tunnel.publicUrl = effTunnel['public_url'].trim().replace(/\/+$/, '')
  }
  const effTunnelProto = String(effTunnel['protocol'] ?? '')
    .trim()
    .toLowerCase()
  if (effTunnelProto === 'auto' || effTunnelProto === 'http2' || effTunnelProto === 'quic') {
    config.tunnel.protocol = effTunnelProto
  }
  if (typeof effTunnel['binary'] === 'string') config.tunnel.binary = effTunnel['binary'].trim()
  if (Array.isArray(effTunnel['quick_allowed_emails'])) {
    config.tunnel.quickAllowedEmails = effTunnel['quick_allowed_emails']
      .map((x) => String(x).trim())
      .filter(Boolean)
  }

  const effectiveLocale =
    typeof effI18n['locale'] === 'string' && effI18n['locale'].trim()
      ? (effI18n['locale'].trim() as RuntimeConfig['locale'])
      : config.locale
  configureLocale(effectiveLocale)

  for (const migration of modelMigration.changes) {
    llmLog.info(tr('startup.model_migrated', { ...migration }))
  }
  // Written back so a later start reads the replacement from the files.
  modelMigration.persist({ inherited: layers.inherited })

  const brain = createConfiguredBrain(
    modelMigration,
    effLlm,
    effMemory,
    effAgent,
    asRec(overrides['llm']),
    { retryBackoffMs: cliOverrides.retryBackoffMs },
  )

  // Short-term state, alarms, and subconscious state live beside long-term memory.
  const memoryDbPath = String(effMemory['db_path'] || '').trim() || config.memory.chromaDataPath

  // Legacy alarm files are upgraded before any store opens them: the main
  // line and every sprite (archived ones included). Files that cannot be read
  // are moved aside, so an unreadable file never gets silently overwritten.
  for (const result of runStartupAlarmMigration({
    dataDir: config.dataDir,
    memoryDbPath,
  })) {
    if (result.status === 'migrated') {
      log.info(
        tr('startup.alarms_migrated_v2', {
          count: result.migratedCount,
          path: result.filePath,
        }),
      )
    } else if (result.status === 'quarantined') {
      log.warn(
        tr('startup.alarms_quarantined', {
          path: result.filePath,
          backup: result.backupPath,
          error: result.error,
        }),
      )
    }
  }

  // A bootstrap startup intent marks the first start after first-run setup: the
  // reconnect proof is served once and the pre-setup short-term snapshot is
  // discarded so the new identity starts clean (Python `load_bootstrap_startup_intent`).
  const startupIntent = loadBootstrapStartupIntent(memoryDbPath, {
    provider: String(effLlm['default_provider'] || config.llm.defaultProvider || '').trim(),
    model: String(effLlm['default_model'] || config.llm.defaultModel || '').trim(),
    availableProviders: new Set(brain.listProviders()),
  })
  if (startupIntent) {
    rmSync(path.join(memoryDbPath, 'short_term_snapshot.json'), { force: true })
    log.child('memory').info('Discarded pre-bootstrap short-term snapshot')
  }

  const { store, managedChroma } = await createMemoryStore(config, effMemory, {
    onWarning: (warning) => reportChromaWarning(log.child('memory'), warning),
    onIndexRepair: (report) => reportMemoryIndexRepair(log.child('memory'), report),
  })
  // A hot swap may adopt the Chroma server it starts; teardown stops whichever
  // process the holder points at when the runtime closes.
  const managedChromaHolder: ManagedChromaHolder = { current: managedChroma }
  const embedder = createEmbedder(config, effMemory, {
    onEmbedderStatus: (status) => {
      if (status.state === 'unavailable') {
        log.child('memory').warn(tr('system.embedder_unavailable', { reason: status.reason }))
      } else if (status.state === 'ready') {
        log.child('memory').info(
          tr('system.embedder_ready', {
            model: config.memory.localEmbedModel,
            dimension: status.dimension,
          }),
        )
      }
    },
  })

  const memory = new MemoryEngine({
    store,
    embedder,
    extractor: brain,
    logger: getLogger('memory'),
  })
  await memory.init()
  log
    .child('memory')
    .info(
      `Long-term memory initialized at ${memoryDbPath}, store=${store.name}, embedder=${embedder.name}, relevance_threshold=${config.memory.autoRecallRelevanceThreshold}`,
    )
  // Chroma may have lost records its vector index never saw. Repairing them
  // reads every memory and may embed some, so the job is started by the entry
  // point once the instance is up instead of being awaited here.
  const memoryIndexRepair = new MemoryIndexRepairJob((signal) => memory.repairIndex(signal), {
    enabled: config.memory.chromaAutofix,
  })
  // Migration is explicit only: this coordinator is started by the admin
  // console or `--memory-migrate`, never while the instance is coming up.
  const memoryMigration = new MemoryMigrationCoordinator({
    memory,
    config,
    memoryDbPath,
    managedChromaHolder,
    effMemory,
    beforeStart: () => memoryIndexRepair.stop(),
    logger: log.child('memory'),
  })
  // Diagnostic only: tell the operator what the collections need without
  // starting any work.
  void memoryMigration
    .inspect({ probe: false })
    .then((status) => {
      if (status.needsReembed) {
        log.child('memory').warn(
          tr('system.chroma_reembed_needed', {
            fingerprint: status.currentEmbedder.fingerprint,
          }),
        )
      }
      if (status.backups.length > 0) {
        log
          .child('memory')
          .info(tr('system.chroma_reembed_backups_present', { count: status.backups.length }))
      }
    })
    .catch(() => {
      // A diagnostic must never keep the instance from starting.
    })

  const alarms = new AlarmStore(path.join(memoryDbPath, 'alarms.json'), {
    workspaceRoot,
    dataDir: config.dataDir,
    logsDirs: [logsDir],
  })
  const tasks = new TaskStore(path.join(config.dataDir, 'tasks.json'))
  const trafficStore = new ChannelTrafficStore(path.join(logsDir, 'channel_traffic.jsonl'))
  const accessPolicy = new ChannelAccessPolicy(
    effChannelAccess as Record<string, ChannelAccessRule>,
  )
  // One process-wide activity store, file-backed like Python's
  // `channel_activity.json`; every channel reads and writes through it.
  const channels = new ChannelRegistry(
    accessPolicy,
    trafficStore,
    new ChannelActivityStore(channelActivityPath(config.dataDir, memoryDbPath)),
  )
  // The descriptor-driven channel metadata surface: localized source labels,
  // participant channel inference, control addresses, and handoff defaults —
  // injected into every runtime that used to hard-code channel names.
  const channelMeta = channels.metadataQuery()
  const personaEnabled =
    typeof effMemory['persona_enabled'] === 'boolean'
      ? effMemory['persona_enabled']
      : config.memory.personaEnabled
  const personaStorePath =
    String(effMemory['persona_store_path'] || '').trim() || config.memory.personaStorePath
  const persons = personaEnabled ? new PersonStore(personaStorePath, channelMeta) : undefined
  const modelPrices = parseModelPrices(effLlm['model_prices'])
  const usageStats = new UsageStatsStore(path.join(logsDir, 'usage_stats.json'), {
    modelPrices: modelPrices.length > 0 ? modelPrices : config.llm.modelPrices,
  })
  const codeHardTimeoutSec =
    typeof effAgent['code_hard_timeout'] === 'number' && effAgent['code_hard_timeout'] >= 1
      ? effAgent['code_hard_timeout']
      : config.agent.codeHardTimeout
  const codeHardTimeoutMs = codeHardTimeoutSec * 1000
  // Tool plugins (code execution, browser sessions, web search) attach their
  // tools through this shared scope registry; the code-execution plugin
  // publishes this runtime's finished jobs into the lifecycle trigger source.
  const toolScopes = new ToolScopeRegistry()
  const codeJobs = new CodeJobEventHub()
  const bubbleMaxConcurrent =
    typeof effAgent['bubble_max_concurrent'] === 'number' && effAgent['bubble_max_concurrent'] >= 1
      ? effAgent['bubble_max_concurrent']
      : config.agent.bubbleMaxConcurrent
  const bubbleTimeoutResumeSeconds =
    typeof effAgent['bubble_timeout_resume_seconds'] === 'number' &&
    Number.isFinite(effAgent['bubble_timeout_resume_seconds'])
      ? effAgent['bubble_timeout_resume_seconds']
      : 300
  const bubbles = new BubbleManager({
    maxConcurrent: bubbleMaxConcurrent,
    timeoutResumeSeconds: bubbleTimeoutResumeSeconds,
    // Versioned snapshots live beside the bubble logs, not in the workspace.
    stateDir: path.join(logsDir, 'bubbles', 'state'),
    // Isolated workspaces live under the logs directory and are swept there.
    logsDir,
    workspaceRoot,
  })
  const streamHub = new StreamHub({
    registrationsPath: path.join(config.dataDir, 'communicate_registrations.json'),
  })

  const rotationBytes =
    typeof effAgent['interaction_log_rotation_bytes'] === 'number' &&
    effAgent['interaction_log_rotation_bytes'] >= 0
      ? effAgent['interaction_log_rotation_bytes']
      : 50 * 1024 * 1024
  const interactionLog = new InteractionLogger(
    path.join(logsDir, 'interactions.jsonl'),
    rotationBytes,
  )
  const interactionLogStore = new InteractionLogStore(logsDir)
  const eventCollector = new RuntimeEventCollector(interactionLogStore)
  interactionLog.addListener(eventCollector.onEntry)
  const auditStore = new AdminAuditStore(path.join(logsDir, 'admin_audit.jsonl'))

  // The stream/desktop/REST transports register through the
  // `builtin:channel-stream` plugin (descriptor + unified gate); the adapter
  // instance stays here because the desktop registry attaches after startup.
  const streamAdapter = new StreamChannelAdapter(streamHub, workspaceRoot, undefined, channels)

  const skillsDirRaw = String(effAgent['skills_dir'] || '.coworker/skills').trim()
  const palacesDirRaw = String(effAgent['palaces_dir'] || '.coworker/palaces').trim()
  const subconsciousDirRaw = String(effAgent['subconscious_dir'] || '.coworker/subconscious').trim()
  const resolvedSkillsDir = path.isAbsolute(skillsDirRaw)
    ? skillsDirRaw
    : path.join(workspaceRoot, skillsDirRaw)
  const resolvedPalacesDir = path.isAbsolute(palacesDirRaw)
    ? palacesDirRaw
    : path.join(workspaceRoot, palacesDirRaw)
  const resolvedSubconsciousDir = path.isAbsolute(subconsciousDirRaw)
    ? subconsciousDirRaw
    : path.join(workspaceRoot, subconsciousDirRaw)

  const skillsLoader = new MarkdownAssetLoader(resolvedSkillsDir, 'SKILL.md')
  const palacesLoader = new MarkdownAssetLoader(resolvedPalacesDir, 'PALACE.md')
  const subconsciousModeLoader = new SubconsciousModeLoader(
    resolvedSubconsciousDir,
    effectiveLocale,
  )
  subconsciousModeLoader.loadAll()

  const identityDir =
    String(effAgent['identity_dir'] || '').trim() || path.join(config.dataDir, 'identity')
  const identity = new Identity(identityDir)
  identity.load()
  if (cliOverrides.detectLocation) {
    // One request to a public IP geolocation service, as Python made at start.
    await identity.detectLocation({ locale: effectiveLocale })
  }
  const channelProgressEnabled =
    typeof effAgent['channel_progress_enabled'] === 'boolean'
      ? effAgent['channel_progress_enabled']
      : config.agent.channelProgressEnabled
  const channelProgressReplyReminderSeconds =
    typeof effAgent['channel_progress_reply_reminder_seconds'] === 'number'
      ? effAgent['channel_progress_reply_reminder_seconds']
      : config.agent.channelProgressReplyReminderSeconds
  const channelProgressTimeoutSeconds =
    typeof effAgent['channel_progress_timeout_seconds'] === 'number'
      ? effAgent['channel_progress_timeout_seconds']
      : config.agent.channelProgressTimeoutSeconds
  const systemPromptTemplate = String(
    effAgent['system_prompt_template'] ?? config.agent.systemPromptTemplate ?? '',
  )
  // Taken before the prompt is built: its environment section names the revision.
  // The snapshot lives with the memory database, like Python's `memory.db_path`.
  const envSnapshotPath = path.join(memoryDbPath, 'env_snapshot.json')
  const envSnapshot = loadAndUpdateEnvSnapshot(envSnapshotPath, {
    runtimeLocale: effectiveLocale,
    build: cliOverrides.build ?? null,
    buildUnknown: cliOverrides.buildUnknown,
  })
  if (envSnapshot.envDiff) {
    log.child('env').info(`Environment changed since last run: ${envSnapshot.envDiff}`)
  }
  let pluginHostRef: CoworkerPluginHost | null = null
  // Every channel contributes its [CHANNELS] instructions through the single
  // `core:prompt.instructions` rail; there is no per-adapter second track.
  const channelInstructions = () => (pluginHostRef ? resolvePromptInstructions(pluginHostRef) : [])
  const systemPromptBuilder = new SystemPromptBuilder({
    identity,
    skills: skillsLoader,
    palaces: palacesLoader,
    channelInstructions,
    thinkingPath: path.join(config.dataDir, 'thinking.md'),
    gitCommit: envSnapshot.current.git_commit ?? null,
    build: envSnapshot.runningBuild,
    template: systemPromptTemplate,
    locale: effectiveLocale,
    channelProgressEnabled,
  })

  const shortTermMaxTokens =
    typeof effMemory['short_term_max_tokens'] === 'number'
      ? effMemory['short_term_max_tokens']
      : config.memory.shortTermMaxTokens
  const shortTermCompressRatio =
    typeof effMemory['compress_ratio'] === 'number'
      ? effMemory['compress_ratio']
      : config.memory.compressRatio
  const shortTermTreeEnabled =
    typeof effMemory['tree_enabled'] === 'boolean'
      ? effMemory['tree_enabled']
      : config.memory.treeEnabled
  const shortTermTreeSpineCapFraction =
    typeof effMemory['tree_spine_cap_fraction'] === 'number'
      ? effMemory['tree_spine_cap_fraction']
      : config.memory.treeSpineCapFraction
  const shortTermTreeMergeReachDepth =
    typeof effMemory['tree_merge_reach_depth'] === 'number'
      ? effMemory['tree_merge_reach_depth']
      : config.memory.treeMergeReachDepth
  const shortTermSummaryBudgetRetries =
    typeof effMemory['summary_budget_retries'] === 'number'
      ? effMemory['summary_budget_retries']
      : config.memory.summaryBudgetRetries
  const shortTermSummaryBudgetTolerance =
    typeof effMemory['summary_budget_tolerance'] === 'number'
      ? effMemory['summary_budget_tolerance']
      : config.memory.summaryBudgetTolerance
  // Bubbles get an isolated ShortTermMemory but inherit the main thread's
  // budget, ratio, and memory-tree tuning so they compress the same way.
  const bubbleShortTermOptions = {
    maxTokens: shortTermMaxTokens,
    compressRatio: shortTermCompressRatio,
    treeEnabled: shortTermTreeEnabled,
    treeSpineCapFraction: shortTermTreeSpineCapFraction,
    treeMergeReachDepth: shortTermTreeMergeReachDepth,
    summaryBudgetRetries: shortTermSummaryBudgetRetries,
    summaryBudgetTolerance: shortTermSummaryBudgetTolerance,
  }

  const runtime = new AgentRuntime({
    brain,
    memory,
    tools: new ToolRegistry(),
    systemPromptBuilder,
    identityName: identity.name,
    // Descriptor-driven channel metadata for `[from …]` source labels.
    channelMeta,
    shortTermDbPath: path.join(memoryDbPath, 'short_term_snapshot.json'),
    shortTermMaxTokens,
    compressRatio: shortTermCompressRatio,
    treeEnabled: shortTermTreeEnabled,
    treeSpineCapFraction: shortTermTreeSpineCapFraction,
    treeMergeReachDepth: shortTermTreeMergeReachDepth,
    summaryBudgetRetries: shortTermSummaryBudgetRetries,
    summaryBudgetTolerance: shortTermSummaryBudgetTolerance,
    // Lets a restored memory tree repair nodes written by older versions.
    logStore: interactionLogStore,
    autoRecallEnabled:
      typeof effMemory['auto_recall_enabled'] === 'boolean'
        ? effMemory['auto_recall_enabled']
        : config.memory.autoRecallEnabled,
    autoRecallLimit:
      typeof effMemory['auto_recall_limit'] === 'number'
        ? effMemory['auto_recall_limit']
        : config.memory.autoRecallLimit,
    autoRecallRelevanceThreshold:
      typeof effMemory['auto_recall_relevance_threshold'] === 'number'
        ? effMemory['auto_recall_relevance_threshold']
        : config.memory.autoRecallRelevanceThreshold,
    contextBudgetWarnThreshold:
      typeof effMemory['context_budget_warn_threshold'] === 'number'
        ? effMemory['context_budget_warn_threshold']
        : config.memory.contextBudgetWarnThreshold,
    idleSleepSeconds:
      typeof effAgent['idle_sleep_seconds'] === 'number'
        ? effAgent['idle_sleep_seconds']
        : config.agent.idleSleepSeconds,
    inboxBatchMax:
      typeof effAgent['inbox_batch_max'] === 'number'
        ? effAgent['inbox_batch_max']
        : config.agent.inboxBatchMax,
    inbox: {
      // Files dropped into the inbox become inbound messages and attachments.
      inboxDir: (() => {
        const raw = String(effAgent['inbox_dir'] || '').trim() || path.join(config.dataDir, 'inbox')
        return path.isAbsolute(raw) ? raw : path.join(workspaceRoot, raw)
      })(),
      pollIntervalSeconds:
        typeof effAgent['inbox_poll_interval'] === 'number' && effAgent['inbox_poll_interval'] > 0
          ? effAgent['inbox_poll_interval']
          : undefined,
      dataDir: config.dataDir,
    },
    passiveMode:
      typeof effAgent['passive_mode'] === 'boolean'
        ? effAgent['passive_mode']
        : config.agent.passiveMode,
    paused: typeof effAgent['paused'] === 'boolean' ? effAgent['paused'] : config.agent.paused,
    tick: typeof effAgent['tick'] === 'boolean' ? effAgent['tick'] : config.agent.tick,
    // Keys alone do not select a model: without a configured default provider
    // the instance waits in setup mode, even when providers are registered.
    // A configured default whose own key is missing counts as absent too
    // (Python `setup_required = brain.active_provider is None`); the name
    // alone is not a usable model.
    setupMode: brain.getProvider(brain.currentProvider) === undefined,
    // The snapshot may still name a model ID its provider has retired.
    migrateModelReference: modelMigration.migrateModelReference,
    alarms,
    tasks,
    persons,
    usageStats,
    bubbles,
    interactionLog,
    // File triggers stay inside the main workspace and observe its code jobs.
    workspaceRoot,
    codeJobs,
    dataDir: config.dataDir,
    logsDirs: [logsDir],
    startupEnvironment: envSnapshot.environmentFragment,
    startupEnvironmentDiff: envSnapshot.envDiff,
    startupLocaleDiff: envSnapshot.localeDiff,
    // A bootstrap clean start has no snapshot to resume, so it is not reported as a restart.
    startupReason: startupIntent ? 'bootstrap' : cliOverrides.startupReason,
    concurrencyHint: {
      windowSeconds:
        typeof effAgent['concurrency_hint_window_seconds'] === 'number'
          ? effAgent['concurrency_hint_window_seconds']
          : config.agent.concurrencyHintWindowSeconds,
      threshold:
        typeof effAgent['concurrency_hint_threshold'] === 'number'
          ? effAgent['concurrency_hint_threshold']
          : config.agent.concurrencyHintThreshold,
      cooldownSeconds:
        typeof effAgent['concurrency_hint_cooldown_seconds'] === 'number'
          ? effAgent['concurrency_hint_cooldown_seconds']
          : config.agent.concurrencyHintCooldownSeconds,
    },
    // Emergency backups are written next to the short-term snapshot, as Python does.
    backupDir: memoryDbPath,
  })
  eventCollector.setLiveActivityProvider(() => ({
    isThinking: runtime.isThinking,
    activeToolCallId: runtime.activeToolCallId,
  }))
  runtime.setOnActivityInterrupted((evt) => eventCollector.notifyInterrupted(evt))
  // Tell the agent that it restarted or that its environment changed, write the
  // hand-over marker, and reshape a restored memory tree for the current budget.
  runtime.emitStartupNotice()
  // Turn bubbles left running by the previous process into `interrupted` and
  // tell the main line, so it can decide whether to resume them.
  runtime.recoverInterruptedBubbles()
  runtime.writeInstanceStatus(path.join(memoryDbPath, 'instance_status.json'), {
    startupReason: startupIntent ? 'bootstrap' : undefined,
  })
  runtime.scheduleTreeRebalance()

  const publishAttentionPolicy = (inspection: ReturnType<HeuristicAttentionScorer['inspect']>) => {
    streamHub.broadcast(attentionUpdateMetadata(inspection))
  }
  const mailbox = new MailboxStore({ dataDir: config.dataDir })
  const attentionFeedback = new AttentionFeedbackScheduler()
  const attentionRouter = new AttentionRouter({
    mailbox,
    feedbackScheduler: attentionFeedback,
  })
  const attentionControl = new AttentionControl({
    mailbox,
    router: attentionRouter,
    scheduler: attentionFeedback,
    // Oversized unread reads land here so the transcript keeps only a preview.
    dumpDir: path.join(config.dataDir, 'outbox'),
  })
  runtime.addCloseHook(() => {
    attentionRouter.shutdown()
    attentionFeedback.close()
    mailbox.close()
  })
  const mainAttentionScorer = new HeuristicAttentionScorer({
    ownerId: 'main',
    dataDir: config.dataDir,
    onPolicyChange: publishAttentionPolicy,
  })
  attentionRouter.registerOwner({
    ownerId: 'main',
    shortTerm: runtime.shortTerm,
    inbox: runtime.inboxWatcher,
    scorer: mainAttentionScorer,
    tasks,
    getIsSleeping: () => runtime.state.is_sleeping,
    getSleepState: () => runtime.state.sleep_state ?? null,
    onSleepStateChange: (listener) => runtime.onSleepStateChange(listener),
    onBeforeCycle: (listener) => runtime.onBeforeCycle(listener),
  })

  const registerSpriteAttention = (handle: {
    manifest: { id: string }
    runtime: AgentRuntime
    tasks: TaskStore
  }): void => {
    const ownerId = spriteParticipantId(handle.manifest.id)
    const scorer = new HeuristicAttentionScorer({
      ownerId,
      dataDir: config.dataDir,
      onPolicyChange: publishAttentionPolicy,
    })
    attentionRouter.registerOwner({
      ownerId,
      shortTerm: handle.runtime.shortTerm,
      inbox: handle.runtime.inboxWatcher,
      scorer,
      tasks: handle.tasks,
      getIsSleeping: () => handle.runtime.state.is_sleeping,
      getSleepState: () => handle.runtime.state.sleep_state ?? null,
      onSleepStateChange: (listener) => handle.runtime.onSleepStateChange(listener),
      onBeforeCycle: (listener) => handle.runtime.onBeforeCycle(listener),
    })
  }

  // The unified external dispatch: every external address that is not an
  // internal sprite/bubble/control address goes through `channels.dispatch`,
  // which enforces routing, `channel_access`, traffic, and activity itself.
  const externalDispatch = {
    send: async (request: CommunicateDispatchRequest) => {
      const result = await channels.dispatch(request)
      const { canonical } = channels.resolveParticipant(request.participant_id)
      runtime.markParticipantReplied(request.participant_id)
      if (canonical !== request.participant_id) {
        runtime.markParticipantReplied(canonical)
      }
      return result
    },
    spriteAuthorizationFor: (participantId: string) =>
      channels.spriteAuthorizationFor(participantId),
    listConnections: (actor: string) => channels.listConnections(actor),
  }

  // Folded Desktop prompts and actor snapshots live in the configured registry
  // directory (`AGENT__DESKTOP_REGISTRY_DIR` / `agent.desktop_registry_dir`).
  const desktopRegistry = new DesktopRegistry(
    runtime.shortTerm,
    resolveDesktopRegistryDir({
      configured: effAgent['desktop_registry_dir'],
      dataDir: config.dataDir,
      workspaceRoot,
    }),
  )
  const desktopDispatcher = new DesktopDispatcher(desktopRegistry)
  streamAdapter.setDesktopRegistry(desktopRegistry)
  streamHub.onConnectionsChange((ids) => desktopRegistry.updateConnections(ids))

  const progressCoordinator = new ChannelProgressCoordinator({
    registry: channels,
    config: {
      enabled: channelProgressEnabled,
      replyReminderSeconds: channelProgressReplyReminderSeconds,
      timeoutSeconds: channelProgressTimeoutSeconds,
    },
    isPaused: () => runtime.state.paused,
    isSetup: () => runtime.state.setup_mode,
    // Unanswered placeholders survive a restart, which still has to remind.
    statePath: path.join(config.dataDir, 'channel_progress.json'),
    onNotice: (notice) => {
      runtime.enqueue({
        sender_id: notice.participant_id,
        content: notice.content,
        conversation_id: notice.conversation_id ?? null,
        source: notice.channel,
      })
    },
  })
  channels.setProgressCoordinator(progressCoordinator)

  const initialWebSearchConfig = webSearchConfigFromSection(
    effective['web_search'],
    effective['llm'],
  )
  let liveBubbleThinking =
    typeof effAgent['bubble_thinking'] === 'boolean' ? effAgent['bubble_thinking'] : true
  const bubbleToolsEnabled = liveBubbleThinking

  const handoffMatches = Array.isArray(effAgent['bubble_handoff_transparency_participant_matches'])
    ? effAgent['bubble_handoff_transparency_participant_matches'].map((x) => String(x))
    : [...DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES]
  const handoffTransports = Array.isArray(effAgent['bubble_handoff_transparency_stream_transports'])
    ? effAgent['bubble_handoff_transparency_stream_transports'].map((x) => String(x))
    : [...DEFAULT_BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS]
  const explicitHandoffMatches =
    Boolean(process.env['AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES']?.trim()) ||
    Object.prototype.hasOwnProperty.call(
      asRec(overrides['agent']),
      'bubble_handoff_transparency_participant_matches',
    )
  const handoffMatcher = new BubbleHandoffMatcher({
    participantMatches: handoffMatches,
    streamTransports: handoffTransports,
    // Descriptors decide the transparency defaults unless the user explicitly
    // overrode `bubble_handoff_transparency_participant_matches`.
    channelMeta,
    useChannelDefaults: !explicitHandoffMatches,
  })
  // The sprite host is created after the runtime; the adapter resolves it on
  // every send, so `sprite:<id>` routing becomes live as soon as it exists.
  let spriteManager: SpriteManager | null = null
  const communicateAdapter = {
    send: async (req: {
      participant_id: string
      message: string
      conversation_id?: string | null
      attachments?: Array<Record<string, unknown>>
      extra?: Record<string, unknown>
      actor?: string
      actor_name?: string
    }) => {
      const result = await channels.dispatch(req)
      const { canonical } = channels.resolveParticipant(req.participant_id)
      runtime.markParticipantReplied(req.participant_id)
      if (canonical !== req.participant_id) {
        runtime.markParticipantReplied(canonical)
      }
      return result
    },
    supportsMessageExtra: (participantId: string) => {
      const { canonical, adapter } = channels.resolveParticipant(participantId)
      const target = adapter ?? channels.fallbackChannel
      return Boolean(target?.capabilitiesFor?.(canonical)?.extra)
    },
    listConnections: () => channels.listConnections(),
    // A handoff rewords a live "thinking" placeholder instead of sending a
    // separate takeover notice next to it.
    setProgressHandler: async (participantId: string, text: string | null) =>
      (await channels.progress?.setHandler(participantId, text)) ?? false,
  }
  const mainCommunicateAdapter = createMainCommunicateAdapter({
    fallback: communicateAdapter,
    workspaceRoot,
    getRegistry: () => spriteManager?.messagingRegistry() ?? null,
    // Resolved per send: the bubble store is created further down and the
    // adapter only needs it once a message names a `bubble:<id>` address.
    getBubbles: () => bubbles.store,
    getAttentionControl: () => attentionControl,
    getExternalDispatch: () => externalDispatch,
    // Routed replies used to leave the pending-reply tracking behind, so any
    // later cycle failure notified a conversation that had already been
    // answered. Clear it here, mirroring the fallback's bookkeeping above.
    onDelivered: (participantId) => runtime.markParticipantReplied(participantId),
    getMainDisplayName: () => identity.name,
    recordTraffic: (entry) =>
      trafficStore.record({
        ...entry,
        ...(entry.actor === 'main' && !entry.actor_name && identity.name
          ? { actor_name: identity.name }
          : {}),
      }),
  })
  // Error notices follow the same routing as ordinary replies: `peer:*` IM
  // conversations go over the IM network and internal addresses stay in
  // process; only real channel addresses reach `channels.dispatch`. Sending
  // them straight to the channel bus misroutes IM peers onto the stream
  // fallback, where every notice fails and spams the traffic audit.
  runtime.setOnUserErrorNotice(async (notice) => {
    await mainCommunicateAdapter.send({
      participant_id: notice.participant_id,
      conversation_id: notice.conversation_id,
      message: notice.message,
      actor: 'system',
    })
  })

  // Longest image edge sent to the model; `AGENT__IMAGE_MAX_DIMENSION` in Python.
  const imageMaxDimension =
    (typeof effAgent['image_max_dimension'] === 'number' && effAgent['image_max_dimension']) ||
    Number(process.env['AGENT__IMAGE_MAX_DIMENSION']) ||
    960
  // The main line's tool scope: business plugins attach their domain tools
  // here and unregister them atomically when they are disabled or unloaded.
  const mainToolScope = toolScopes.openScope(
    {
      kind: 'main',
      scopeId: 'main',
      toolObserver: createToolInvocationObserver({ interactionLog, usageStats, scope: 'main' }),
      workspaceRoot,
      dataDir: config.dataDir,
      inbox: runtime.inboxWatcher,
      imageMaxDimension,
      codeHardTimeoutMs,
      pythonCwd: workspaceRoot,
      codeJobDone: (snapshot) => codeJobs.publish(snapshot),
    },
    runtime.tools,
  )

  for (const t of [
    ...createCommunicateTools(mainCommunicateAdapter),
    // Screenshots, attachments, and memory snapshots live in the data
    // directory, so the file tools may read and write there as well.
    ...createFileTools(workspaceRoot, { extraRoots: [config.dataDir] }),
    ...createMemoryTools(memory, {
      shortTerm: runtime.shortTerm,
      brain,
      snapshotDir: path.join(config.dataDir, 'memory', 'query-memory'),
    }),
    ...createAlarmTools(alarms, {
      engine: runtime.triggerEngine ?? undefined,
      workspaceRoot,
    }),
    ...createTaskTools(tasks),
    ...(persons ? createPersonaTools(persons, channelMeta) : []),
    ...createSystemTools({
      brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
      skills: skillsLoader,
      validateBeforeRestart: cliOverrides.validateBeforeRestart,
      onRestartRequested: cliOverrides.onRestartRequested ?? (() => runtime.requestRestart()),
      onModelSwitched: () => runtime.syncModelState(),
      // Main line only: a sprite's own tools receive no such callback, so a
      // sprite that passes sprite_id to switch_model is refused.
      onSwitchSpriteModel: (spriteId, provider, modelId) => {
        if (!spriteManager) {
          throw new Error(
            tr('sprite.messaging.not_loaded', { sprite: spriteParticipantId(spriteId) }),
          )
        }
        const updated = spriteManager.updateModel(spriteId, { provider, model: modelId })
        return {
          spriteId: updated.manifest.id,
          name: updated.manifest.name,
          provider: updated.provider,
          model: updated.model,
        }
      },
      onPreCompress: (compressing, fullSnapshot) =>
        runtime.subconscious?.notifyPreCompress(compressing, fullSnapshot) ?? Promise.resolve(),
      onSleepEnter: (sleepState) => runtime.notifySleepEnter(sleepState, 'sleep_tool'),
      onSleepExit: (sleepState, outcome) =>
        runtime.notifySleepExit(sleepState, outcome, 'sleep_tool'),
    }),
    ...createVisionTools({
      brain,
      inbox: runtime.inboxWatcher,
      workspaceRoot,
      allowBlock: false,
      imageMaxDimension,
    }),
    // The bubble_* tools exist only while bubble thinking is on, as in
    // Python; the flag is read when the tools are registered, so turning it on
    // or off in the admin UI takes effect on tools after a restart.
    ...(bubbleToolsEnabled
      ? createBubbleTools({
          store: bubbles.store,
          shortTerm: runtime.shortTerm,
          parentBrain: brain,
          fullRegistry: runtime.tools,
          systemPromptBuilder,
          inbox: runtime.inboxWatcher,
          logsDir,
          palaces: palacesLoader,
          skills: skillsLoader,
          memory,
          communicateAdapter,
          channelMeta,
          resolveParticipantId: (rawId) => channels.resolveParticipant(rawId).canonical,
          // A conversation handed to a sprite belongs to it; a bubble cannot
          // be bound to it. The sprite host is created further down.
          findParticipantOwner: (participantId, conversationId) => {
            const owner = spriteManager?.findConversationOwner(participantId, conversationId)
            return owner ? spriteParticipantId(owner.id) : null
          },
          liveStreamTransport: (participantId) =>
            streamHub.connectedParticipants().includes(participantId) ? 'websocket' : null,
          handoffMatcher,
          maintainPlaceholders: () => progressCoordinator.maintain(),
          workspaceRoot,
          defaultThinking: () => liveBubbleThinking,
          usageStats,
          // A bubble's tool scope ends with the bubble; the browser plugin
          // closes the sessions it opened, and other bubbles' stay open.
          toolScopes,
          imageMaxDimension,
          // A bubble runs code jobs in a runner of its own, bound like the main thread's.
          codeHardTimeoutMs,
          shortTermOptions: bubbleShortTermOptions,
        })
      : []),
  ]) {
    runtime.tools.register(t)
  }

  const subconscious = new SubconsciousScheduler({
    bubbleStore: bubbles.store,
    brain,
    toolRegistry: runtime.tools,
    promptBuilder: systemPromptBuilder,
    inbox: runtime.inboxWatcher,
    logsDir,
    interactionLog,
    statePath: path.join(memoryDbPath, 'subconscious_state.json'),
    taskStore: tasks,
    palaces: palacesLoader,
    memory,
    modeLoader: subconsciousModeLoader,
    skillsDir: resolvedSkillsDir,
    thinking:
      typeof effAgent['subconscious_thinking'] === 'boolean'
        ? effAgent['subconscious_thinking']
        : true,
    summarizeBeforeCompress:
      typeof effAgent['subconscious_summarize_before_compress'] === 'boolean'
        ? effAgent['subconscious_summarize_before_compress']
        : true,
    maxCycles:
      typeof effAgent['subconscious_max_cycles'] === 'number' &&
      effAgent['subconscious_max_cycles'] >= 1
        ? effAgent['subconscious_max_cycles']
        : 5,
    workspaceRoot,
    usageStats,
    toolScopes,
    imageMaxDimension,
    codeHardTimeoutMs,
    shortTermOptions: bubbleShortTermOptions,
  })
  runtime.setSubconscious(subconscious)

  // In-process sprite host. With no `data/sprites/` directory this is a single
  // existence check; restored sprites start passively and make no model calls.
  const spriteHost = new SpriteManager({
    dataDir: config.dataDir,
    brain,
    memory,
    workspaceRoot,
    messaging: {
      mainInbox: runtime.inboxWatcher,
      external: {
        send: (request) => channels.dispatch(request),
        supportsMessageExtra: communicateAdapter.supportsMessageExtra,
        listConnections: () => channels.listConnections(),
      },
      setProgressHandler: async (participantId: string, text: string | null) =>
        (await channels.progress?.setHandler(participantId, text)) ?? false,
      recordTraffic: (entry) => trafficStore.record(entry),
    },
    // A conversation an active bubble owns cannot be handed to a sprite.
    bubbleStore: bubbles.store,
    handoffMatcher,
    channelMeta,
    getAttentionControl: () => attentionControl,
    getExternalDispatch: () => externalDispatch,
    onRuntimeRegistered: registerSpriteAttention,
    onRuntimeUnregistered: (spriteId) => {
      attentionRouter.unregisterOwner(spriteParticipantId(spriteId))
    },
    // The same channel rules the main line's prompt carries.
    channelInstructions,
    maxActiveSprites:
      typeof effAgent['max_active_sprites'] === 'number'
        ? effAgent['max_active_sprites']
        : config.agent.maxActiveSprites,
    hostName: identity.name,
    locale: effectiveLocale,
    persons,
    toolScopes,
    skills: skillsLoader,
    palaces: palacesLoader,
    skillsDir: resolvedSkillsDir,
    subconsciousModes: subconsciousModeLoader,
    gitCommit: envSnapshot.current.git_commit ?? null,
    build: envSnapshot.runningBuild,
    shortTermMaxTokens,
    compressRatio: shortTermCompressRatio,
    treeEnabled: shortTermTreeEnabled,
    treeSpineCapFraction: shortTermTreeSpineCapFraction,
    treeMergeReachDepth: shortTermTreeMergeReachDepth,
    summaryBudgetRetries: shortTermSummaryBudgetRetries,
    summaryBudgetTolerance: shortTermSummaryBudgetTolerance,
    autoRecallEnabled:
      typeof effMemory['auto_recall_enabled'] === 'boolean'
        ? effMemory['auto_recall_enabled']
        : config.memory.autoRecallEnabled,
    autoRecallLimit:
      typeof effMemory['auto_recall_limit'] === 'number'
        ? effMemory['auto_recall_limit']
        : config.memory.autoRecallLimit,
    autoRecallRelevanceThreshold:
      typeof effMemory['auto_recall_relevance_threshold'] === 'number'
        ? effMemory['auto_recall_relevance_threshold']
        : config.memory.autoRecallRelevanceThreshold,
    contextBudgetWarnThreshold:
      typeof effMemory['context_budget_warn_threshold'] === 'number'
        ? effMemory['context_budget_warn_threshold']
        : config.memory.contextBudgetWarnThreshold,
    bubbleMaxConcurrent,
    codeHardTimeoutMs,
    imageMaxDimension,
    interactionLogRotationBytes: rotationBytes,
  })
  spriteManager = spriteHost
  trafficStore.setDefaultOutboundActor(() => ({
    actor: 'main',
    ...(identity.name ? { actor_name: identity.name } : {}),
  }))
  trafficStore.setInboundActorResolver(({ participant_id, conversation_id }) => {
    const spriteOwner = spriteHost.findConversationOwner(participant_id, conversation_id)
    if (spriteOwner) {
      return {
        actor: spriteParticipantId(spriteOwner.id),
        actor_name: spriteOwner.name,
      }
    }
    const bubbleOwner = bubbles.store.findActiveForMessage(participant_id, conversation_id)
    if (bubbleOwner) {
      return { actor: bubbleParticipantId(bubbleOwner.id) }
    }
    return {
      actor: 'main',
      ...(identity.name ? { actor_name: identity.name } : {}),
    }
  })
  const restoredSprites = spriteHost.loadAll()
  if (restoredSprites.length > 0) {
    log.info(`Sprites restored: ${restoredSprites.map((sprite) => sprite.id).join(', ')}`)
  }
  // Messages of conversations handed to sprites reach their sprite. The
  // router sits ahead of the bubble router in the main line's inbox.
  runtime.setSpriteInboundRouter(createSpriteInboundRouter(() => spriteHost))
  // Sprite orchestration exists only on the main line. Bubble and sprite
  // registries intercept these names, and a sprite runtime filters them out.
  for (const tool of createSpriteTools({ manager: spriteHost, bubbles: bubbles.store })) {
    runtime.tools.register(tool)
  }

  let adminToken = effectiveAdminToken(
    String(effAdmin['token'] ?? ''),
    String(effDesktopUpdates['admin_token'] ?? ''),
  )
  const isMockRun = process.env['COWORKER_ENABLE_MOCK_PROVIDER'] === '1'
  const isCheckRun = process.argv.includes('--check') || process.argv.includes('--migrate-check')
  if (!adminToken && !isMockRun && !isCheckRun && !process.argv.includes('--no-admin-token')) {
    adminToken = randomBytes(24).toString('base64url')
    const updatedOverrides = {
      ...overrides,
      admin: {
        ...(isRecObject(overrides['admin']) ? (overrides['admin'] as Record<string, unknown>) : {}),
        token: adminToken,
      },
    }
    writeAdminOverrides(config.admin.configFile, updatedOverrides)
    // The token is a credential: it goes to the console only, never to the log file.
    process.stderr.write(
      `[admin] Generated first-run admin token (saved to ${config.admin.configFile}): ${adminToken}\n`,
    )
  }

  const rawApiCommToken = String(effApi['communication_token'] ?? '').trim()
  const primaryToken = effectiveCommunicationToken(
    rawApiCommToken,
    adminToken,
    String(effDesktopUpdates['admin_token'] ?? ''),
  )
  const extraTokens: Record<string, string> = {}
  const rawExtra = asRec(effApi['communication_tokens'])
  for (const [k, v] of Object.entries(rawExtra)) {
    if (typeof v === 'string' && v.trim()) extraTokens[k] = v.trim()
  }

  const tokens = new CommunicationTokenRegistry({
    primaryToken,
    explicit: rawApiCommToken.length > 0,
    extraTokens,
  })
  if (rawApiCommToken) {
    config.api.communicationToken = rawApiCommToken
  }

  const effectiveHost =
    cliOverrides.cliHost?.trim() ||
    (typeof effApi['host'] === 'string' && effApi['host'].trim()) ||
    config.api.host
  const rawEffPort = effApi['port']
  const effectivePort =
    cliOverrides.cliPort !== undefined
      ? cliOverrides.cliPort
      : typeof rawEffPort === 'number' &&
          Number.isInteger(rawEffPort) &&
          rawEffPort >= 0 &&
          rawEffPort <= 65535
        ? rawEffPort
        : config.api.port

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

  // The tunnel is owned by `builtin:net-tunnel`; its URL is read lazily via
  // the tunnel status service so network plugins can toggle independently.
  const activeTunnelUrl = (): string => {
    const snap = (
      pluginHostRef?.getService(TUNNEL_STATUS_SERVICE) as TunnelStatusService | undefined
    )?.snapshot()
    if (!snap) return ''
    if (snap.url) return snap.url
    if (snap.mode === 'named' && snap.phase === 'starting' && snap.public_url) {
      return snap.public_url
    }
    return ''
  }

  const effIm = asRec(overrides['im'])
  let imPublicEndpoint: string | null =
    typeof effIm['public_endpoint'] === 'string' && effIm['public_endpoint'].trim()
      ? (normalizeImA2aEndpoint(effIm['public_endpoint']) ?? effIm['public_endpoint'].trim())
      : null
  const getImPublicEndpoint = () => imPublicEndpoint
  const setImPublicEndpoint = (next: string | null) => {
    imPublicEndpoint = next?.trim() ? (normalizeImA2aEndpoint(next) ?? next.trim()) : null
    const overrides = loadAdminOverrides(config.admin.configFile)
    const nextIm = { ...asRec(overrides['im']) }
    if (imPublicEndpoint) nextIm['public_endpoint'] = imPublicEndpoint
    else delete nextIm['public_endpoint']
    writeAdminOverrides(config.admin.configFile, { ...overrides, im: nextIm })
  }

  const effPlugins = asRec(effective['plugins'])
  const disabledPlugins = Array.isArray(effPlugins['disabled'])
    ? effPlugins['disabled'].map((item) => String(item).trim()).filter(Boolean)
    : [...config.plugins.disabled]
  const enabledPlugins = Array.isArray(effPlugins['enabled'])
    ? effPlugins['enabled'].map((item) => String(item).trim()).filter(Boolean)
    : [...config.plugins.enabled]
  const externalPlugins = Array.isArray(effPlugins['external'])
    ? effPlugins['external'].map((item) => String(item).trim()).filter(Boolean)
    : [...config.plugins.external]
  const rawPluginConfigs = asRec(effPlugins['config'])
  const pluginConfigs: Record<string, Record<string, unknown>> = {}
  for (const [pluginId, cfg] of Object.entries(rawPluginConfigs)) {
    if (isRecObject(cfg)) {
      pluginConfigs[pluginId] = { ...cfg }
    }
  }
  // Bridge top-level `web_search.*` (and shared LLM search keys) into SDK v2
  // plugin configuration so `builtin:tool-web-search` consumes `ctx.config`.
  pluginConfigs[TOOL_WEB_SEARCH_PLUGIN_ID] = {
    ...(initialWebSearchConfig as Record<string, unknown>),
    ...(pluginConfigs[TOOL_WEB_SEARCH_PLUGIN_ID] ?? {}),
  }
  // Bridge the legacy top-level channel sections onto the channel plugins'
  // SDK v2 configuration; hot patches flow through `onPluginConfigChange`.
  pluginConfigs[TELEGRAM_PLUGIN_ID] = {
    ...telegramConfigFromSection(effTelegram),
    ...(pluginConfigs[TELEGRAM_PLUGIN_ID] ?? {}),
  }
  pluginConfigs[WECOM_PLUGIN_ID] = {
    ...wecomConfigFromSection(effective['wecom']),
    ...(pluginConfigs[WECOM_PLUGIN_ID] ?? {}),
  }
  // Bridge the legacy top-level `weixin.*` section onto the plugin's SDK v2
  // configuration; hot patches to `weixin.*` flow through
  // `hooks.onPluginConfigChange` -> `pluginHost.updateConfig` instead of a
  // bespoke manager hook.
  pluginConfigs[WEIXIN_PLUGIN_ID] = {
    ...weixinConfigFromSection(effWeixin, weixinEnvRuntimeConfig()),
    ...(pluginConfigs[WEIXIN_PLUGIN_ID] ?? {}),
  }
  pluginConfigs[OPENAI_COMPAT_PLUGIN_ID] = {
    ...openaiCompatConfigFromApiSection(effApi, {
      timeoutSeconds:
        typeof effApi['compat_timeout_seconds'] === 'number'
          ? effApi['compat_timeout_seconds']
          : config.api.compatTimeoutSeconds,
      toolResultFoldChars:
        typeof effApi['compat_tool_result_fold_chars'] === 'number'
          ? effApi['compat_tool_result_fold_chars']
          : config.api.compatToolResultFoldChars,
    }),
    ...(pluginConfigs[OPENAI_COMPAT_PLUGIN_ID] ?? {}),
  }

  // The `/v1/*` prefix is handed over to the OpenAI-compatible endpoint
  // plugin: only it may register routes under that reserved prefix.
  const pluginDispatchers = new ServerPluginDispatchers({
    getReservedPrimaryHosts: () => [
      config.api.host,
      'localhost',
      '127.0.0.1',
      ...(config.tunnel.publicUrl ? [new URL(config.tunnel.publicUrl).host] : []),
    ],
    publicReservedOwners: [
      { prefix: '/v1', ownerPluginId: OPENAI_COMPAT_PLUGIN_ID },
      // Reserved even while builtin:im is disabled, so no other plugin can
      // claim the A2A endpoint surface out from under it.
      { prefix: '/a2a', ownerPluginId: IM_PLUGIN_ID },
    ],
    adminReservedOwners: [
      { prefix: '/relay', ownerPluginId: NET_RELAY_PLUGIN_ID },
      { prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID },
      { prefix: '/im', ownerPluginId: IM_PLUGIN_ID },
      // The Weixin pairing management surface keeps its historic URLs.
      { prefix: '/channels/weixin', ownerPluginId: WEIXIN_PLUGIN_ID },
    ],
  })
  const pluginHost = new CoworkerPluginHost({
    disabledPlugins,
    enabledPlugins,
    pluginConfigs,
    onToggleStateChange: ({ disabled, enabled }) => {
      const latest = loadAdminOverrides(config.admin.configFile)
      const prevPlugins = asRec(latest['plugins'])
      const nextPlugins: Record<string, unknown> = {
        ...prevPlugins,
        disabled,
      }
      if (enabled.length > 0) {
        nextPlugins['enabled'] = enabled
      } else {
        delete nextPlugins['enabled']
      }
      writeAdminOverrides(config.admin.configFile, {
        ...latest,
        plugins: nextPlugins,
      })
    },
  })
  pluginHostRef = pluginHost

  // Register all Layer 3 critical providers before any Layer 4 business plugin
  // so soft dependencies (such as NODE_HOST_ENV_SERVICE in optionalRequires)
  // are already mounted before business plugins initialize.
  pluginHost.register(
    createCoreProvider({
      toolRegistry: runtime.tools,
      toolScopes,
      attention: {
        router: attentionRouter,
        mailbox,
        control: attentionControl,
        onRead: (listener) => attentionControl.onRead(listener),
        ownerExists: (owner) =>
          owner === 'main' ||
          (owner.startsWith('sprite:') &&
            Boolean(spriteManager?.get(owner.slice('sprite:'.length)))),
      },
    }),
  )
  pluginHost.register(
    createChannelProvider({
      registry: channels,
      // Storage locations every channel runtime context is built from.
      storage: { dataDir: config.dataDir, stateDir: memoryDbPath, workspaceRoot },
    }),
  )
  // The protected system channel for the WebSocket/SSE/Desktop/REST transports.
  pluginHost.register(createStreamChannelPlugin({ adapter: streamAdapter }))
  pluginHost.register(createI18nProvider())
  pluginHost.register(
    createServerProvider({
      dispatchers: pluginDispatchers,
      dataDir: config.dataDir,
      workspaceRoot,
      serverInfo: {
        identityName: () => identity.name,
        listActiveSpriteIds: () => spriteManager?.listActive().map(({ id }) => id) ?? [],
        isSetupMode: () => runtime.state.setup_mode,
        publicEndpoints: () => {
          const host =
            effectiveHost === '0.0.0.0' || effectiveHost === '::' ? '127.0.0.1' : effectiveHost
          const publicEndpoint = imPublicEndpoint ?? normalizeImA2aEndpoint(activeTunnelUrl())
          return [...(publicEndpoint ? [publicEndpoint] : []), `http://${host}:${effectivePort}`]
        },
      },
    }),
  )
  // Heavy, high-privilege tools live in their own plugin packages: disabling
  // one removes its tools from every domain and stops its backing resources.
  pluginHost.register(createToolBrowserPlugin())
  pluginHost.register(createToolCodeExecPlugin())
  pluginHost.register(createToolScriptPlugin())
  pluginHost.register(createToolWebSearchPlugin())

  pluginHost.register(
    createImPlugin({
      imDataDir: config.dataDir,
      getImPublicEndpoint,
      setImPublicEndpoint,
    }),
  )
  pluginHost.register(createTelegramChannelPlugin())
  pluginHost.register(createWeComChannelPlugin())
  pluginHost.register(
    createOpenAiCompatChannelPlugin({
      runtime,
      tokens,
      dataDir: config.dataDir,
      stateDir: memoryDbPath,
      getShortTerm: () => runtime.shortTerm,
      getPersonStore: () => persons ?? null,
      createExtraTokenStore: () =>
        createRegistryExtraTokenStore(tokens, {
          onChange: (snapshot) => persistExtraCommunicationTokens(config, snapshot),
        }),
    }),
  )
  pluginHost.register(
    createWeixinPlugin({
      dataDir: config.dataDir,
      stateDir: memoryDbPath,
      workspaceRoot,
    }),
  )
  // The relay client forwards requests into the Hono app, which is built after
  // the plugin host starts; hand it over through a holder the assembly fills in
  // as soon as `app` exists, so every (re)activation of the plugin forwards.
  const appFetchHandle: { fetch?: (request: Request) => Promise<Response> } = {}
  pluginHost.register(
    createNetRelayPlugin({
      config,
      tokens,
      dispatchRequest: (request) => {
        const fetch = appFetchHandle.fetch
        if (!fetch) {
          throw new Error('HTTP server is not ready to accept relay-forwarded requests yet')
        }
        return fetch(request)
      },
    }),
  )
  pluginHost.register(
    createNetTunnelPlugin({
      config,
      port: effectivePort,
      dataDir: config.dataDir,
      isCommunicationTokenExplicit: () => tokens.isExplicit,
      isSetupComplete: () => !runtime.state.setup_mode,
      getQrEndpoint: () => imPublicEndpoint,
    }),
  )
  pluginHost.register(createNetTailscalePlugin())
  pluginHost.register(
    createServiceHostPlugin({
      tokens,
      adminToken: () => adminToken,
      serverPort: effectivePort,
    }),
  )

  if (config.plugins.allowExternal && externalPlugins.length > 0) {
    const externalLoaded = await loadExternalPlugins({
      allowExternal: config.plugins.allowExternal,
      entries: externalPlugins,
    })
    for (const plugin of externalLoaded.loaded) {
      pluginHost.register(plugin)
    }
    for (const failure of externalLoaded.failed) {
      log.warn(`External plugin "${failure.specifier}" skipped: ${failure.message}`)
      pluginHost.recordLoadFailure(failure.specifier, failure.message)
    }
  }
  await pluginHost.start()

  const effectiveCorsOrigins = Array.isArray(effApi['cors_origins'])
    ? effApi['cors_origins'].map((x) => String(x).trim()).filter((s) => s && s !== '*')
    : config.api.corsOrigins

  return {
    runtime,
    inheritedConfig,
    tokens,
    channels,
    progressCoordinator,
    streamHub,
    desktopRegistry,
    desktopDispatcher,
    alarms,
    bubbles,
    subconscious,
    memoryDbPath,
    memoryIndexRepair,
    memoryMigration,
    startupIntent,
    mailbox,
    attentionFeedback,
    attentionRouter,
    attentionControl,
    pluginHost,
    pluginDispatchers,
    // Filled in by the HTTP entrypoint once the Hono app exists; relay-forwarded
    // requests dispatch through it (see the net-relay plugin wiring above).
    appFetchHandle,
    getImPublicEndpoint,
    setImPublicEndpoint,
    auditStore,
    spriteManager: spriteHost,
    trafficStore,
    interactionLogStore,
    eventCollector,
    workspaceRoot,
    adminToken,
    effectiveApi: {
      host: effectiveHost,
      port: effectivePort,
      corsOrigins: effectiveCorsOrigins,
    },
    resolvedDirs: {
      identityDir,
      skillsDir: resolvedSkillsDir,
      palacesDir: resolvedPalacesDir,
      subconsciousDir: resolvedSubconsciousDir,
      logsDir,
    },
    updateWebSearchConfig: async (next) =>
      pluginHost.updateConfig(TOOL_WEB_SEARCH_PLUGIN_ID, next as Record<string, unknown>),
    onBubbleThinkingChange: (thinking) => {
      liveBubbleThinking = thinking
    },
    startChannels: async () => {
      await channels.startAll(async (msg) => {
        log.child('channels').info(`inbound from=${msg.participant_id} via ${msg.channel}`)
        runtime.enqueue({
          sender_id: msg.participant_id,
          content: msg.content,
          conversation_id: msg.conversation_id,
          source: msg.source ?? msg.channel,
          attachments: msg.attachments,
        })
      })
    },
    close: async (closeOptions?: { reason?: ClosePlaceholdersReason }) => {
      const closeReason: ClosePlaceholdersReason =
        closeOptions?.reason ?? (runtime.state.restart_requested ? 'restart' : 'shutdown')
      progressCoordinator.stop()
      await runTeardownStep(
        'close_placeholders',
        () => progressCoordinator.closeAllPlaceholders({ reason: closeReason }),
        5_000,
      )
      await runTeardownStep('channels', () => channels.stopAll({ reason: closeReason }), 5_000)
      await runTeardownStep('sprites', () => spriteHost.stopAll(), 10_000)
      await runTeardownStep('agent_loop', () => runtime.stopLoop(), 10_000)
      runtime.syncModelState()
      bubbles.cancelAll()
      alarms.close()
      tasks.close()
      // Releasing the main tool scope first stops the main line's code jobs
      // and closes its browser sessions; the plugin shutdown then stops the
      // remaining bindings (sprites close their scopes with themselves).
      await runTeardownStep('main_tool_scope', () => mainToolScope.dispose(), 5_000)
      await runTeardownStep('plugins', () => pluginHost.shutdown(), 10_000)
      usageStats.close()
      runtime.close()
      log
        .child('teardown')
        .info(`Short-term memory snapshot saved (${runtime.shortTerm.all().length} messages)`)
      // Before the store and Chroma go away underneath work that is still running.
      await runTeardownStep('memory_migration', () => memoryMigration.stop(), 5_000)
      await runTeardownStep('memory_index_repair', () => memoryIndexRepair.stop(), 5_000)
      await runTeardownStep('memory', () => memory.close(), 5_000)
      // The holder may name the server a hot swap adopted, not the one created above.
      if (managedChromaHolder.current) {
        await runTeardownStep('chroma', () => managedChromaHolder.current!.stop(), 5_000)
      }
      log.child('teardown').info('Teardown complete')
      await flushLogging()
    },
  }
}

function isRecObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

const WORKER_ENV = 'COWORKER_INTERNAL_WORKER'
const STARTUP_REASON_ENV = 'COWORKER_STARTUP_REASON'
const CLI_ENTRY_PATH = fileURLToPath(import.meta.url)

export async function runTeardownStep(
  name: string,
  fn: () => Promise<unknown> | unknown,
  timeoutMs = 5_000,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    const task = Promise.resolve().then(() => fn())
    if (timeoutMs <= 0) {
      await task
      return true
    }
    const completed = await Promise.race([
      task.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref?.()
      }),
    ])
    if (!completed) {
      log
        .child('teardown')
        .warn(`Step "${name}" did not complete within ${timeoutMs}ms; continuing`)
    }
    return completed
  } catch (err) {
    log.child('teardown').warn(`Step "${name}" failed:`, err)
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type ProcessWithExecve = NodeJS.Process & {
  execve?: (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => never
  parentPort?: { postMessage(message: unknown): void }
}

export interface RestartStrategy {
  useSupervisor: boolean
  inPlaceStrategy: 'execve' | 'spawn'
}

export function resolveRestartStrategy(
  options: {
    platform?: NodeJS.Platform
    hasExecve?: boolean
    rawArgs?: readonly string[]
    workerEnv?: string | undefined
    hasParentPort?: boolean
  } = {},
): RestartStrategy {
  const proc = process as ProcessWithExecve
  const platform = options.platform ?? proc.platform
  const hasExecve = options.hasExecve ?? typeof proc.execve === 'function'
  const rawArgs = options.rawArgs ?? proc.argv.slice(2)
  const workerEnv = options.workerEnv !== undefined ? options.workerEnv : proc.env[WORKER_ENV]
  const hasParentPort = options.hasParentPort ?? Boolean(proc.parentPort)

  const canExecve = platform !== 'win32' && hasExecve
  const skipSupervisor =
    rawArgs[0] === 'im' ||
    rawArgs.includes('--check') ||
    rawArgs.includes('--migrate-check') ||
    rawArgs.includes('--memory-migrate-check') ||
    rawArgs.includes('--memory-migrate') ||
    rawArgs.includes('--no-supervisor') ||
    Boolean(workerEnv) ||
    hasParentPort ||
    canExecve

  return {
    useSupervisor: !skipSupervisor,
    inPlaceStrategy: canExecve ? 'execve' : 'spawn',
  }
}

export function performInPlaceRestart(
  options: {
    execPath?: string
    execArgv?: readonly string[]
    argv?: readonly string[]
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    execveFn?: (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => never
    spawnFn?: typeof spawn
  } = {},
): void {
  const proc = process as ProcessWithExecve
  const execPath = options.execPath ?? proc.execPath
  const execArgv = options.execArgv ?? proc.execArgv
  const argv = options.argv ?? proc.argv
  const platform = options.platform ?? proc.platform
  const execveFn = 'execveFn' in options ? options.execveFn : proc.execve
  const spawnFn = options.spawnFn ?? spawn

  const cleanEnv: NodeJS.ProcessEnv = { ...(options.env ?? proc.env) }
  delete cleanEnv[WORKER_ENV]
  cleanEnv[STARTUP_REASON_ENV] = 'restart'
  const restart = log.child('restart')

  if (platform !== 'win32' && typeof execveFn === 'function') {
    restart.info('Replacing process via process.execve...')
    // The new image inherits none of this process, pending log writes included.
    flushLoggingSync()
    try {
      execveFn(execPath, [execPath, ...execArgv, ...argv.slice(1)], cleanEnv)
      return
    } catch (err) {
      restart.warn('process.execve failed, falling back to detached spawn', err)
    }
  }

  restart.info('Replacing process via a detached spawn...')
  flushLoggingSync()
  const replacement = spawnFn(execPath, [...execArgv, ...argv.slice(1)], {
    stdio: 'inherit',
    detached: true,
    env: cleanEnv,
  })
  replacement.unref()
}

export async function runCliValidationCheck(
  entryPath = CLI_ENTRY_PATH,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<RestartCheckResult> {
  return await new Promise<RestartCheckResult>((resolve) => {
    execFile(
      process.execPath,
      [...process.execArgv, entryPath, '--check'],
      {
        env: { ...process.env, ...extraEnv, [WORKER_ENV]: 'descendant' },
        timeout: 30_000,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true })
          return
        }
        const execErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
        if (execErr.killed && execErr.signal === 'SIGTERM') {
          resolve({ ok: false, timedOut: true })
          return
        }
        const detail = (stderr || stdout || err.message || 'check failed').trim()
        resolve({ ok: false, error: detail })
      },
    )
  })
}

/**
 * Installs the process-wide logger from the effective `logs_dir`, with the two
 * sinks the Python runtime had: `info` and above on the console (stderr, and
 * `COWORKER_LOG_LEVEL` lowers it) and `debug` detail in `<logs>/coworker.log`,
 * rotated by size. Returns the log directory.
 */
export function configureRuntimeLogging(
  config: RuntimeConfig,
  effectiveAgent: Record<string, unknown>,
  workspaceRoot: string = process.env['COWORKER_WORKSPACE_PATH']?.trim() || process.cwd(),
): string {
  const logsDirRaw =
    String(effectiveAgent['logs_dir'] || '').trim() || path.join(config.dataDir, 'logs')
  const logsDir = path.isAbsolute(logsDirRaw) ? logsDirRaw : path.join(workspaceRoot, logsDirRaw)
  configureLogging({
    filePath: path.join(logsDir, 'coworker.log'),
    consoleLevel: parseConsoleLogLevel(process.env['COWORKER_LOG_LEVEL']),
  })
  return logsDir
}

/**
 * Records what takes the process down, in the log file as well as on the
 * console. Node still prints the error and exits exactly as it would without
 * this: a rejection nobody handled is thrown again once it is written. The
 * lines reach the file through the logger's exit hook. Returns what removes
 * the hooks.
 */
export function installCrashLogging(): () => void {
  const node = log.child('node')
  // A rejection is seen twice: here, then again as the exception it becomes.
  let rejection: unknown
  const onUncaught = (error: unknown, origin: NodeJS.UncaughtExceptionOrigin): void => {
    if (error !== rejection) node.error(tr('log.uncaught_exception'), error, { origin })
  }
  const onUnhandled = (error: unknown): void => {
    rejection = error
    node.error(tr('log.unhandled_rejection'), error)
    throw error
  }
  const onWarning = (warning: Error): void => {
    const { code } = warning as NodeJS.ErrnoException
    node.warn(
      tr('log.node_warning', { name: warning.name }),
      warning.message,
      code ? { code } : undefined,
    )
  }
  process.on('uncaughtExceptionMonitor', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  process.on('warning', onWarning)
  return () => {
    process.off('uncaughtExceptionMonitor', onUncaught)
    process.off('unhandledRejection', onUnhandled)
    process.off('warning', onWarning)
  }
}

async function runSupervisor(): Promise<void> {
  // The supervisor outlives every worker, so it sets up logging itself. A
  // worker then opens the same file for its own lines.
  loadDotEnvFile()
  const profileIdx = process.argv.indexOf('--profile')
  if (profileIdx >= 0 && process.argv[profileIdx + 1]) {
    process.env['COWORKER_PROFILE'] = process.argv[profileIdx + 1]
  }
  const config = loadConfig(process.env)
  configureRuntimeLogging(config, asRec(buildEffectiveConfig(config, '').effective['agent']))
  const supervisor = log.child('supervisor')

  const args = [...process.execArgv, ...process.argv.slice(1)]
  let stopping = false
  let activeChild: ReturnType<typeof spawn> | null = null

  const forwardSignal = (sig: NodeJS.Signals) => {
    stopping = true
    if (activeChild && !activeChild.killed) {
      try {
        activeChild.kill(sig)
      } catch {
        // ignore signal forwarding errors
      }
    }
  }
  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  let nextStartupReason: 'start' | 'restart' = 'start'
  while (!stopping) {
    let restartRequested = false
    const childEnv: NodeJS.ProcessEnv = { ...process.env, [WORKER_ENV]: '1' }
    if (nextStartupReason === 'restart') {
      childEnv[STARTUP_REASON_ENV] = 'restart'
    } else {
      delete childEnv[STARTUP_REASON_ENV]
    }
    const child = spawn(process.execPath, args, {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: childEnv,
    })
    activeChild = child
    child.on('message', (msg) => {
      if (
        msg &&
        typeof msg === 'object' &&
        (msg as Record<string, unknown>)['type'] === 'coworker:restart'
      ) {
        restartRequested = true
      }
    })
    const exitCode = await new Promise<number>((resolve) => {
      child.on('exit', (code) => resolve(code ?? 0))
      child.on('error', (err) => {
        supervisor.error('Worker spawn error', err)
        resolve(1)
      })
    })
    activeChild = null
    if (stopping || !restartRequested) {
      process.exit(exitCode)
    }
    nextStartupReason = 'restart'
    supervisor.info('Restarting CoWorker worker')
  }
}

/**
 * Explicit `--memory-migrate-check` / `--memory-migrate` run: builds the
 * configured memory stack, reports or migrates once, and tears the stack down.
 * It never runs during a normal server start.
 */
export async function runMemoryMigrationCli(
  config: RuntimeConfig,
  options: {
    check: boolean
    migrate: boolean
    targetBackend?: 'file' | 'mem0'
    cleanupBackups: boolean
  },
): Promise<void> {
  if (!options.check && !options.migrate) return
  const effMemory = asRec(buildEffectiveConfig(config, '').effective['memory'])
  const { store, managedChroma } = await createMemoryStore(config, effMemory, {
    onWarning: (warning) => reportChromaWarning(log.child('memory'), warning),
  })
  const managedChromaHolder: ManagedChromaHolder = { current: managedChroma }
  const embedder = createEmbedder(config, effMemory)
  const memory = new MemoryEngine({ store, embedder, logger: getLogger('memory') })
  const memoryDbPath = String(effMemory['db_path'] || '').trim() || config.memory.chromaDataPath
  const migration = new MemoryMigrationCoordinator({
    memory,
    config,
    memoryDbPath,
    managedChromaHolder,
    effMemory,
    logger: log.child('memory'),
  })
  try {
    await memory.init()
    if (options.check) {
      const status = await migration.inspect({ probe: true })
      process.stdout.write(`${JSON.stringify(serializeMemoryMigrationSnapshot(status), null, 2)}\n`)
      return
    }
    const started = migration.start(
      options.targetBackend ? { targetBackend: options.targetBackend } : {},
    )
    if (!started.started) {
      process.stdout.write(
        `${JSON.stringify(
          {
            started: false,
            reason: started.reason ?? 'unsupported',
            detail: started.detail ?? null,
            job: serializeMemoryMigrationProgress(started.job),
          },
          null,
          2,
        )}\n`,
      )
      process.exitCode = 1
      return
    }
    // The coordinator settles after the hot swap and its config bookkeeping.
    await migration.wait()
    // The coordinator also reports a preflight failure the engine never saw.
    const progress = migration.job
    const payload: Record<string, unknown> = {
      started: true,
      ...serializeMemoryMigrationProgress(progress),
    }
    // Backups are kept unless the operator explicitly asked for cleanup with
    // this run; a failed run never removes what the originals still rely on.
    if (options.cleanupBackups && progress.state === 'completed') {
      payload['cleanup'] = await migration.cleanupBackups({ includeStagingLeftovers: true })
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    if (progress.state !== 'completed') process.exitCode = 1
  } finally {
    await memory.close()
    await managedChromaHolder.current?.stop()
  }
}

async function main(): Promise<void> {
  const workerRole = process.env[WORKER_ENV]
  const isSupervisedWorker = workerRole === '1'
  if (workerRole) {
    process.env[WORKER_ENV] = 'descendant'
  }
  const envStartupReason: 'start' | 'restart' =
    process.env[STARTUP_REASON_ENV] === 'restart' ? 'restart' : 'start'
  delete process.env[STARTUP_REASON_ENV]
  // .env overrides existing OS env (matching Python _EnvSettings), CLI flags override both
  loadDotEnvFile()
  const args = process.argv.slice(2)
  const checkOnly = args.includes('--check')
  const migrateCheckOnly = args.includes('--migrate-check')
  // Backs up the files inherited from a Python instance.
  const migrateApply = args.includes('--migrate')
  const memoryMigrateCheckOnly = args.includes('--memory-migrate-check')
  const memoryMigrateApply = args.includes('--memory-migrate')
  const profileIdx = args.indexOf('--profile')
  if (profileIdx >= 0 && args[profileIdx + 1]) {
    process.env['COWORKER_PROFILE'] = args[profileIdx + 1]
  }
  const portIdx = args.indexOf('--port')
  let cliPort: number | undefined
  if (portIdx >= 0 && args[portIdx + 1]) {
    process.env['API__PORT'] = args[portIdx + 1]
    const parsedPort = Number(args[portIdx + 1])
    if (Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535) {
      cliPort = parsedPort
    }
  }
  const hostIdx = args.indexOf('--host')
  let cliHost: string | undefined
  if (hostIdx >= 0 && args[hostIdx + 1]) {
    process.env['API__HOST'] = args[hostIdx + 1]
    cliHost = args[hostIdx + 1]
  }

  const config = loadConfig(process.env)

  if (migrateCheckOnly || migrateApply) {
    const report = runMigrationPreflight({ dataDir: config.dataDir })
    if (migrateCheckOnly) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      return
    }
    const result = applyMigration(report)

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (args[0] === 'im') {
    const sub = args[1] ?? ''
    if (sub === 'inspect') {
      const code = args.slice(2).find((arg) => !arg.startsWith('-')) ?? ''
      const inspection = await inspectPairingCode(code)
      process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
      if (!inspection.valid) process.exitCode = 1
      return
    }
    if (sub === 'status' || sub === 'doctor') {
      const overrides = loadAdminOverrides(config.admin.configFile)
      const effectiveCfg = buildEffectiveConfig(config, '').effective
      const effApi = asRec(effectiveCfg['api'])
      const effTunnel = asRec(effectiveCfg['tunnel'])
      const effHost =
        (typeof effApi['host'] === 'string' && effApi['host'].trim()) || config.api.host
      const effPort =
        typeof effApi['port'] === 'number' && Number.isInteger(effApi['port'])
          ? effApi['port']
          : config.api.port
      const customPublic =
        typeof asRec(overrides['im'])['public_endpoint'] === 'string'
          ? String(asRec(overrides['im'])['public_endpoint']).trim()
          : ''
      const configuredTunnelUrl =
        effTunnel['mode'] === 'named' && typeof effTunnel['public_url'] === 'string'
          ? effTunnel['public_url'].trim().replace(/\/+$/u, '')
          : ''
      const autoTunnelEndpoint =
        !customPublic && configuredTunnelUrl.toLowerCase().startsWith('https://')
          ? `${configuredTunnelUrl}/a2a`
          : ''
      const publicEndpoint = customPublic || autoTunnelEndpoint
      const host = effHost === '0.0.0.0' || effHost === '::' ? '127.0.0.1' : effHost
      const imRuntime = await createImRuntime({
        dataDir: config.dataDir,
        endpoints: [...(publicEndpoint ? [publicEndpoint] : []), `http://${host}:${effPort}`],
      })
      try {
        const diagnosis = await imRuntime.diagnose({
          tunnelUrl: configuredTunnelUrl || null,
          relayConnected: false,
          relayUrl:
            config.relay.url && config.relay.instanceId
              ? `${config.relay.url}/i/${config.relay.instanceId}`
              : null,
        })
        const output =
          sub === 'status'
            ? { node: diagnosis.node, peer_count: diagnosis.peers.length }
            : diagnosis
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
      } finally {
        await imRuntime.close()
      }
      return
    }
    process.stderr.write('Usage: coworker im <inspect <code> | status | doctor> [--json]\n')
    process.exitCode = 2
    return
  }

  if (checkOnly) {
    const check = runConfigCheck(config)
    process.stdout.write(
      `[check] OK profile=${check.profile} store=${check.storeName} embedder=${check.embedderName} providers=${check.providers.join(',') || 'none'}\n`,
    )
    return
  }

  if (memoryMigrateCheckOnly || memoryMigrateApply) {
    // Keep human-readable logs on stderr; stdout carries only the JSON answer.
    configureRuntimeLogging(config, asRec(buildEffectiveConfig(config, '').effective['agent']))
    const toIndex = args.indexOf('--to')
    let targetBackend: 'file' | 'mem0' | undefined
    if (toIndex >= 0) {
      const value = (args[toIndex + 1] ?? '').trim()
      if (value !== 'file' && value !== 'mem0') {
        process.stdout.write(
          `${JSON.stringify(
            {
              started: false,
              reason: 'invalid_target',
              detail: `--to ${value || '<missing>'}`,
            },
            null,
            2,
          )}\n`,
        )
        process.exitCode = 1
        return
      }
      targetBackend = value
    }
    await runMemoryMigrationCli(config, {
      check: memoryMigrateCheckOnly,
      migrate: memoryMigrateApply && !memoryMigrateCheckOnly,
      ...(targetBackend ? { targetBackend } : {}),
      cleanupBackups: args.includes('--cleanup-backups'),
    })
    return
  }

  // Logs from here on reach the file, whatever happens while the runtime is built.
  configureRuntimeLogging(config, asRec(buildEffectiveConfig(config, '').effective['agent']))
  // Read once at start-up: the build does not change under a running process.
  const runningBuild = resolveRunningBuild(CLI_ENTRY_PATH)
  const {
    runtime,
    inheritedConfig,
    tokens,
    channels,
    progressCoordinator,
    streamHub,
    desktopRegistry,
    desktopDispatcher,
    alarms,
    bubbles,
    subconscious,
    spriteManager,
    mailbox,
    attentionRouter,
    attentionControl,
    pluginHost,
    pluginDispatchers,
    appFetchHandle,
    memoryDbPath,
    memoryIndexRepair,
    memoryMigration,
    startupIntent,
    auditStore,
    trafficStore,
    interactionLogStore,
    eventCollector,
    workspaceRoot,
    adminToken,
    effectiveApi,
    resolvedDirs,
    updateWebSearchConfig,
    onBubbleThinkingChange,
    startChannels,
    close,
  } = await createRuntimeFromConfig(config, {
    cliHost,
    cliPort,
    startupReason: envStartupReason,
    validateBeforeRestart: () => runCliValidationCheck(),
    detectLocation: true,
    build: runningBuild.kind === 'stamped' ? runningBuild : null,
    buildUnknown: runningBuild.kind === 'unknown',
  })

  // Legacy top-level admin-config sections stay the persisted surface; the
  // assembly-injected LegacyConfigBridge set maps them onto the channel/compat
  // plugins' SDK v2 configs so hot patches flow through the generic
  // plugin-config update path and report their per-plugin result in the PATCH
  // response. The same set feeds atomic map paths, legacy secret paths, and
  // the managed config groups the bootstrap reports.
  const legacyConfigBridges = createLegacyConfigBridgeSet()
  const pluginSectionBridges = legacyConfigBridges.bridges

  const app = createApp({
    config,
    inheritedConfig,
    runtime,
    tokens,
    streamHub,
    desktopRegistry,
    desktopDispatcher,
    channels,
    progressCoordinator,
    alarms,
    bubbles,
    subconscious,
    sprites: spriteManager,
    memoryMigration,
    mailbox,
    attentionRouter,
    attentionControl,
    pluginHost,
    pluginDispatchers,
    releaseInfo: buildReleaseInfoFromEntry(CLI_ENTRY_PATH),
    auditStore,
    trafficStore,
    interactionLogStore,
    eventCollector,
    workspaceRoot,
    adminToken,
    corsOrigins: effectiveApi.corsOrigins,
    // The webhook route uses the same guardrails as the runtime's trigger engine.
    triggerConfig: runtime.triggerEngine?.config,
    resolvedDirs,
    onWebSearchChange: updateWebSearchConfig,
    webSearchPluginId: TOOL_WEB_SEARCH_PLUGIN_ID,
    pluginSectionBridges,
    legacyManagedConfigGroups: legacyConfigBridges.managedGroups,
    // `node_id` keeps its public semantics exclusively for the IM owner.
    statusFieldReservedKeyOwners: { node_id: IM_PLUGIN_ID },
    onBubbleThinkingChange,
    // Served once by GET /api/bootstrap/reconnect so the console that finished
    // setup can prove itself across the restart that follows.
    bootstrapReconnectProof: startupIntent?.reconnectProof ?? '',
  })
  // The instance is up: the bootstrap marker has served its purpose.
  if (startupIntent) clearStartupIntent(memoryDbPath)
  // Relay/tunnel plugins start themselves on activation; the relay only needs
  // its dispatch target, which exists as soon as the app is built.
  appFetchHandle.fetch = (request) => Promise.resolve(app.fetch(request))
  // Channels start before the port opens: every WS/REST frame that arrives is
  // gated through the unified registry from the first connection on.
  await startChannels()
  const server = serve(
    {
      fetch: app.fetch,
      hostname: effectiveApi.host,
      port: effectiveApi.port,
    },
    (info) => {
      const host = info.address === '0.0.0.0' ? '127.0.0.1' : info.address
      const url = `http://${host}:${info.port}`
      process.stdout.write(
        `COWORKER_READY url=${url} profile=${config.profile} provider=${runtime.brain.currentProvider || 'none'}/${runtime.brain.currentModel || 'none'} channels=${
          channels
            .listStatus()
            .map((c) => c.name)
            .join(',') || 'none'
        }\n`,
      )
      const parentPort = (
        process as NodeJS.Process & {
          parentPort?: { postMessage(message: unknown): void }
        }
      ).parentPort
      parentPort?.postMessage({
        type: 'coworker:ready',
        url,
        port: info.port,
        profile: config.profile,
      })
    },
  )

  // WS/SSE frames go through the unified `ChannelRegistry` gate the stream
  // channel adapter wires at start (access control, empty-frame filtering,
  // traffic accounting, activity bookkeeping) before reaching the inbox.
  streamHub.attach(server as unknown as Server, {
    tokens,
    dataDir: config.dataDir,
    shouldDeferUpgrade: (pathname, req) =>
      Boolean(
        req &&
        pluginDispatchers.hostUpgrades.hasHandler(req, pluginDispatchers.getReservedPrimaryHosts()),
      ) || pluginDispatchers.upgrades.hasHandler(pathname),
  })
  ;(server as unknown as Server).on('upgrade', (req, socket, head) => {
    const reservedHosts = pluginDispatchers.getReservedPrimaryHosts()
    const hostMatch = pluginDispatchers.hostUpgrades.hasHandler(req, reservedHosts)
    const pathMatch = pluginDispatchers.upgrades.hasHandler(req.url)
    if (!hostMatch && !pathMatch) return
    if (hostMatch && runtime.state.setup_mode) {
      socket.destroy()
      return
    }
    void (async () => {
      const hostHandled = hostMatch
        ? await pluginDispatchers.hostUpgrades.dispatch(req, socket, head, reservedHosts)
        : false
      const handled =
        hostHandled || (pathMatch && (await pluginDispatchers.upgrades.dispatch(req, socket, head)))
      if (!handled && !socket.destroyed) socket.destroy()
    })().catch((err) => {
      log.warn('Plugin WebSocket upgrade failed:', err)
      if (!socket.destroyed) socket.destroy()
    })
  })

  runtime.startLoop()
  // Beside the running instance, never on the path that brings it up.
  memoryIndexRepair.start()
  log.info(`Instance ready (pid=${process.pid}, is_restart=${runtime.snapshotRestored})`)

  let terminating = false
  const terminate = async (opts: { restart: boolean; exitCode: number; reason: string }) => {
    if (terminating) return
    terminating = true
    log
      .child('teardown')
      .info(`Teardown begin (reason=${opts.reason}); stopping server + background tasks`)
    if (opts.restart) {
      runtime.state.restart_requested = true
      if (isSupervisedWorker && typeof process.send === 'function') {
        await new Promise<void>((resolve) => {
          try {
            process.send!({ type: 'coworker:restart' }, () => resolve())
          } catch {
            resolve()
          }
        })
      }
    }
    streamHub.closeAll()
    await Promise.race([
      new Promise<void>((resolve) => {
        try {
          server.close(() => resolve())
          ;(server as Server).closeAllConnections?.()
        } catch {
          resolve()
        }
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ])
    await close({ reason: opts.restart ? 'restart' : 'shutdown' })
    if (opts.restart && (!isSupervisedWorker || typeof process.send !== 'function')) {
      performInPlaceRestart()
    }
    process.exit(opts.exitCode)
  }

  runtime.setOnRestartRequested(() => {
    setImmediate(() => {
      void terminate({ restart: true, exitCode: 0, reason: 'restart' })
    })
  })

  process.on('SIGINT', () => void terminate({ restart: false, exitCode: 0, reason: 'SIGINT' }))
  process.on('SIGTERM', () => void terminate({ restart: false, exitCode: 0, reason: 'SIGTERM' }))
  if (isSupervisedWorker) {
    process.on('disconnect', () => {
      if (!terminating) {
        void terminate({ restart: false, exitCode: 0, reason: 'supervisor disconnected' })
      }
    })
  }
}

const isEntrypoint = process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('cli.js')
if (isEntrypoint) {
  installCrashLogging()
  const { useSupervisor } = resolveRestartStrategy()
  if (useSupervisor) {
    runSupervisor().catch(async (err) => {
      log.error('Supervisor failed', err)
      await flushLogging()
      process.exit(1)
    })
  } else {
    main().catch(async (err) => {
      log.error('CoWorker exited with an error', err)
      await flushLogging()
      process.exit(1)
    })
  }
}
