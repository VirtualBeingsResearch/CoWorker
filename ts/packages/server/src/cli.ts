import { randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import path from 'node:path'
import { serve } from '@hono/node-server'
import WebSocket from 'ws'
import {
  ChannelAccessPolicy,
  ChannelRegistry,
  createClientTool,
  OpenAIChannel,
  TelegramChannelManager,
  WeComChannelManager,
  WeixinChannelManager,
  type ChannelAccessRule,
  type TelegramBotEntry,
  type WeComBotEntry,
  type WeComWebSocketLike,
} from '@coworker/channels'
import {
  AgentRuntime,
  AlarmStore,
  Brain,
  BubbleManager,
  CodeJobRunner,
  CommunicationTokenRegistry,
  createAlarmTools,
  createCodeTools,
  createCommunicateTools,
  createFileTools,
  createLLMProvider,
  createMemoryTools,
  createPersonaTools,
  createSystemTools,
  createTaskTools,
  createWebTools,
  effectiveAdminToken,
  effectiveCommunicationToken,
  foldLegacyWeComConfig,
  Identity,
  loadConfig,
  loadDotEnvFile,
  loadExternalProviders,
  MarkdownAssetLoader,
  MockLLMProvider,
  PersonStore,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  UsageStatsStore,
  writeAdminOverrides,
  type RuntimeConfig,
  type WebSearchProviderConfig,
} from '@coworker/core'
import { configureLocale } from '@coworker/i18n'
import { runMigrationPreflight } from '@coworker/migrate'
import {
  ChromaHttpMemoryStore,
  ManagedChromaProcess,
  MemoryEngine,
  NoopEmbedder,
  OpenAICompatEmbedder,
  SqliteMemoryStore,
  type Embedder,
  type MemoryStore,
} from '@coworker/memory'
import { buildEffectiveConfig, webSearchConfigFromSection } from './adminConfigSnapshot.js'
import { createApp } from './app.js'
import { StreamChannelAdapter, StreamHub } from './streamHub.js'

function asRec(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {}
}

export async function createRuntimeFromConfig(config: RuntimeConfig): Promise<{
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  channels: ChannelRegistry
  openaiChannel: OpenAIChannel
  telegramManager: TelegramChannelManager
  wecomManager: WeComChannelManager
  weixinManager: WeixinChannelManager
  streamHub: StreamHub
  alarms: AlarmStore
  bubbles: BubbleManager
  workspaceRoot: string
  adminToken: string
  startChannels: () => Promise<void>
  updateWebSearchConfig: (next: WebSearchProviderConfig) => void
  close: () => Promise<void>
}> {
  const { overrides, effective } = buildEffectiveConfig(config, '')
  const effI18n = asRec(effective['i18n'])
  const effLlm = asRec(effective['llm'])
  const effMemory = asRec(effective['memory'])
  const effAgent = asRec(effective['agent'])
  const effApi = asRec(effective['api'])
  const effWeCom = foldLegacyWeComConfig(asRec(effective['wecom']))
  const effWeixin = asRec(effective['weixin'])
  const effTelegram = asRec(effective['telegram'])
  const effDesktopUpdates = asRec(effective['desktop_updates'])
  const effAdmin = asRec(effective['admin'])
  const effChannelAccess = asRec(effective['channel_access'])

  const effectiveLocale =
    typeof effI18n['locale'] === 'string' && effI18n['locale'].trim()
      ? (effI18n['locale'].trim() as RuntimeConfig['locale'])
      : config.locale
  configureLocale(effectiveLocale)

  const messageTimePrefix =
    typeof effAgent['message_time_prefix'] === 'boolean'
      ? effAgent['message_time_prefix']
      : config.agent.messageTimePrefix
  const brain = new Brain(
    String(effLlm['default_provider'] || config.llm.defaultProvider || '').trim(),
    String(effLlm['default_model'] || config.llm.defaultModel || '').trim(),
    { messageTimePrefix },
  )
  if (typeof effLlm['max_tokens'] === 'number' && effLlm['max_tokens'] > 0) {
    brain.setMaxTokens(effLlm['max_tokens'])
  }
  const effectiveThinking = String(effLlm['thinking_effort'] ?? '').trim()
  if (effectiveThinking) {
    brain.updateModelConfig({ thinking_effort: effectiveThinking })
  }
  if (Array.isArray(effLlm['fallbacks'])) {
    brain.updateModelConfig({ fallbacks: effLlm['fallbacks'].map((v) => String(v)).filter(Boolean) })
  }
  brain.updateModelConfig({
    summary: {
      provider: String(effLlm['summary_provider'] || '').trim() || null,
      model: String(effLlm['summary_model'] || '').trim() || null,
      thinking:
        typeof effLlm['summary_thinking'] === 'boolean' ? effLlm['summary_thinking'] : null,
      thinking_effort: String(effLlm['summary_thinking_effort'] || '').trim() || null,
    },
    vision: {
      provider: String(effLlm['vision_provider'] || '').trim() || null,
      model: String(effLlm['vision_model'] || '').trim() || null,
      thinking: typeof effLlm['vision_thinking'] === 'boolean' ? effLlm['vision_thinking'] : null,
      thinking_effort: String(effLlm['vision_thinking_effort'] || '').trim() || null,
    },
  })

  // 1) Register external providers from .env flat keys and providers.json
  const providersFile = String(effLlm['providers_file'] || config.llm.providersFile).trim()
  for (const ext of loadExternalProviders(process.env, providersFile)) {
    brain.registerProvider(
      createLLMProvider({
        name: ext.name,
        type: ext.type,
        apiKey: ext.apiKey,
        baseUrl: ext.baseUrl,
        defaultModel: ext.defaultModel,
      }),
    )
  }

  // 2) Register/override with managed providers from admin_config.json (admin_config > .env > env)
  const managed = Array.isArray(effLlm['managed_providers']) ? effLlm['managed_providers'] : []
  for (const rawEntry of managed) {
    const entry = asRec(rawEntry)
    const name = String(entry['name'] || entry['type'] || '').trim()
    const type = String(entry['type'] || name).trim()
    const apiKey = String(entry['api_key'] || '').trim()
    const baseUrl = String(entry['base_url'] || '').trim()
    const defaultModel = String(entry['default_model'] || effLlm['default_model'] || '').trim()
    if (!name || !apiKey || !defaultModel) continue
    brain.upsertProvider(createLLMProvider({ name, type, apiKey, baseUrl, defaultModel }))
  }

  const preferredProvider = String(effLlm['default_provider'] || '').trim()
  const preferredModel = String(effLlm['default_model'] || '').trim()
  if (preferredProvider && brain.listProviders().includes(preferredProvider)) {
    brain.switchModel(preferredProvider, preferredModel)
  }

  // 3) Apply model_runtime_config.json (highest priority for runtime model switch/thinking)
  const runtimeModelConfigFile = String(
    effLlm['runtime_config_file'] || config.llm.runtimeConfigFile,
  ).trim()
  brain.loadRuntimeModelConfigFile(runtimeModelConfigFile)

  if (brain.listProviders().length === 0) {
    if (process.env['COWORKER_ENABLE_MOCK_PROVIDER'] === '1') {
      brain.registerProvider(new MockLLMProvider('mock', 'mock-model'))
    }
  }

  let store: MemoryStore
  let managedChroma: ManagedChromaProcess | null = null
  if (config.memory.store === 'chroma') {
    let chromaUrl = config.memory.chromaUrl
    if (!chromaUrl) {
      managedChroma = new ManagedChromaProcess({ dataPath: config.memory.chromaDataPath })
      chromaUrl = await managedChroma.start()
    }
    store = new ChromaHttpMemoryStore({ baseUrl: chromaUrl })
  } else {
    store = new SqliteMemoryStore(config.memory.sqlitePath)
  }

  let embedder: Embedder
  if (config.memory.embedder === 'openai_compat' && config.memory.embedBaseUrl) {
    embedder = new OpenAICompatEmbedder({
      baseUrl: config.memory.embedBaseUrl,
      apiKey: config.memory.embedApiKey,
      model: config.memory.embedModel,
    })
  } else {
    embedder = new NoopEmbedder()
  }

  const memory = new MemoryEngine({ store, embedder, extractor: brain })
  await memory.init()

  const workspaceRoot = process.env['COWORKER_WORKSPACE_PATH']?.trim() || process.cwd()
  const alarms = new AlarmStore(path.join(config.dataDir, 'memory', 'alarms.sqlite'))
  const tasks = new TaskStore(path.join(config.dataDir, 'memory', 'tasks.sqlite'))
  const personaStorePath =
    String(effMemory['persona_store_path'] || '').trim() || config.memory.personaStorePath
  const persons = new PersonStore(personaStorePath)
  const usageStats = new UsageStatsStore(path.join(config.dataDir, 'memory', 'usage_stats.sqlite'))
  const codeRunner = new CodeJobRunner()
  const bubbles = new BubbleManager()
  const streamHub = new StreamHub()

  const accessPolicy = new ChannelAccessPolicy(effChannelAccess as Record<string, ChannelAccessRule>)
  const channels = new ChannelRegistry(accessPolicy)

  const compatTimeoutSec =
    typeof effApi['compat_timeout_seconds'] === 'number'
      ? effApi['compat_timeout_seconds']
      : config.api.compatTimeoutSeconds
  const openaiChannel = new OpenAIChannel({ timeoutMs: Math.max(1, compatTimeoutSec) * 1000 })

  const weixinEnabled =
    typeof effWeixin['enabled'] === 'boolean' ? effWeixin['enabled'] : config.weixin.enabled
  const weixinManager = new WeixinChannelManager({
    dataDir: config.dataDir,
    enabled: weixinEnabled,
  })

  const telegramBots = asRec(effTelegram['bots']) as Record<string, TelegramBotEntry>
  const telegramManager = new TelegramChannelManager({ bots: telegramBots })

  const wecomBots = asRec(effWeCom['bots']) as Record<string, WeComBotEntry>
  const wecomManager = new WeComChannelManager({
    dataDir: config.dataDir,
    bots: wecomBots,
    createWebSocket: (url): WeComWebSocketLike => {
      const socket = new WebSocket(url)
      return {
        get readyState() {
          return socket.readyState
        },
        send(data) {
          socket.send(data)
        },
        close(code, reason) {
          socket.close(code, reason)
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (evt: any) => void) {
          if (type === 'open') {
            socket.on('open', () => listener(undefined))
          } else if (type === 'message') {
            socket.on('message', (data) =>
              listener({ data: Buffer.isBuffer(data) ? data.toString('utf8') : String(data) }),
            )
          } else if (type === 'close') {
            socket.on('close', (code, reason) =>
              listener({
                code,
                reason: Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? ''),
              }),
            )
          } else if (type === 'error') {
            socket.on('error', (err) => listener(err))
          }
        },
      }
    },
  })

  channels.register(new StreamChannelAdapter(streamHub))
  channels.register(openaiChannel)
  channels.register(weixinManager)
  channels.register(telegramManager)
  channels.register(wecomManager)

  const skillsDir = String(effAgent['skills_dir'] || '.coworker/skills').trim()
  const palacesDir = String(effAgent['palaces_dir'] || '.coworker/palaces').trim()
  const skillsLoader = new MarkdownAssetLoader(
    path.isAbsolute(skillsDir) ? skillsDir : path.join(workspaceRoot, skillsDir),
    'SKILL.md',
  )
  const palacesLoader = new MarkdownAssetLoader(
    path.isAbsolute(palacesDir) ? palacesDir : path.join(workspaceRoot, palacesDir),
    'PALACE.md',
  )

  const identityDir =
    String(effAgent['identity_dir'] || '').trim() || path.join(config.dataDir, 'identity')
  const identity = new Identity(identityDir)
  identity.load()
  const systemPromptBuilder = new SystemPromptBuilder({
    identity,
    skills: skillsLoader,
    palaces: palacesLoader,
    channelInstructions: channels.agentInstructions(),
    thinkingPath: path.join(config.dataDir, 'thinking.md'),
    locale: effectiveLocale,
  })

  const runtime = new AgentRuntime({
    brain,
    memory,
    tools: new ToolRegistry(),
    systemPromptBuilder,
    identityName: identity.name,
    shortTermDbPath: path.join(config.dataDir, 'memory', 'short_term.sqlite'),
    shortTermMaxTokens:
      typeof effMemory['short_term_max_tokens'] === 'number'
        ? effMemory['short_term_max_tokens']
        : config.memory.shortTermMaxTokens,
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
    idleSleepSeconds:
      typeof effAgent['idle_sleep_seconds'] === 'number'
        ? effAgent['idle_sleep_seconds']
        : config.agent.idleSleepSeconds,
    inboxBatchMax:
      typeof effAgent['inbox_batch_max'] === 'number'
        ? effAgent['inbox_batch_max']
        : config.agent.inboxBatchMax,
    passiveMode:
      typeof effAgent['passive_mode'] === 'boolean'
        ? effAgent['passive_mode']
        : config.agent.passiveMode,
    paused: typeof effAgent['paused'] === 'boolean' ? effAgent['paused'] : config.agent.paused,
    tick: typeof effAgent['tick'] === 'boolean' ? effAgent['tick'] : config.agent.tick,
    setupMode: brain.listProviders().length === 0,
    alarms,
    tasks,
    persons,
    usageStats,
    backupDir: path.join(config.dataDir, 'backups'),
  })

  let liveWebSearchConfig = webSearchConfigFromSection(effective['web_search'])

  for (const t of [
    ...createCommunicateTools({
      send: (req) => channels.dispatch(req),
      listConnections: () => channels.listConnections(),
    }),
    createClientTool(openaiChannel, () => new Set(runtime.tools.definitions().map((d) => d.name))),
    ...createFileTools(workspaceRoot),
    ...createMemoryTools(memory),
    ...createAlarmTools(alarms),
    ...createTaskTools(tasks),
    ...createPersonaTools(persons),
    ...createSystemTools({
      brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
      skills: skillsLoader,
      passiveMode: runtime.state.passive_mode,
    }),
    ...createCodeTools(codeRunner, workspaceRoot),
    ...createWebTools(() => liveWebSearchConfig),
  ]) {
    runtime.tools.register(t)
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
    console.log(`[admin] Generated first-run admin token (saved to ${config.admin.configFile}): ${adminToken}`)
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

  return {
    runtime,
    tokens,
    channels,
    openaiChannel,
    telegramManager,
    wecomManager,
    weixinManager,
    streamHub,
    alarms,
    bubbles,
    workspaceRoot,
    adminToken,
    updateWebSearchConfig: (next) => {
      liveWebSearchConfig = next
    },
    startChannels: async () => {
      await channels.startAll(async (msg) => {
        console.log(`[channel:${msg.channel}] inbound from=${msg.participant_id}`)
        runtime.enqueue({
          sender_id: msg.participant_id,
          content: msg.content,
          conversation_id: msg.conversation_id,
          source: msg.channel,
          attachments: msg.attachments,
        })
      })
    },
    close: async () => {
      await runtime.stopLoop()
      await channels.stopAll()
      codeRunner.killAll()
      bubbles.cancelAll()
      alarms.close()
      tasks.close()
      usageStats.close()
      runtime.close()
      await memory.close()
      await managedChroma?.stop()
    },
  }
}

function isRecObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

async function main(): Promise<void> {
  // .env overrides existing OS env (matching Python _EnvSettings), CLI flags override both
  loadDotEnvFile()
  const args = process.argv.slice(2)
  const checkOnly = args.includes('--check')
  const migrateCheckOnly = args.includes('--migrate-check')
  const profileIdx = args.indexOf('--profile')
  if (profileIdx >= 0 && args[profileIdx + 1]) {
    process.env['COWORKER_PROFILE'] = args[profileIdx + 1]
  }
  const portIdx = args.indexOf('--port')
  if (portIdx >= 0 && args[portIdx + 1]) {
    process.env['API__PORT'] = args[portIdx + 1]
  }
  const hostIdx = args.indexOf('--host')
  if (hostIdx >= 0 && args[hostIdx + 1]) {
    process.env['API__HOST'] = args[hostIdx + 1]
  }

  const config = loadConfig(process.env)

  if (migrateCheckOnly) {
    const report = runMigrationPreflight({ dataDir: config.dataDir })
    console.log(JSON.stringify(report, null, 2))
    return
  }

  const {
    runtime,
    tokens,
    channels,
    openaiChannel,
    telegramManager,
    wecomManager,
    weixinManager,
    streamHub,
    alarms,
    bubbles,
    workspaceRoot,
    adminToken,
    updateWebSearchConfig,
    startChannels,
    close,
  } = await createRuntimeFromConfig(config)

  if (checkOnly) {
    console.log(
      `[check] OK profile=${config.profile} store=${runtime.memory.storeName} embedder=${runtime.memory.embedderName} providers=${runtime.brain.listProviders().join(',') || 'none'}`,
    )
    await close()
    return
  }

  const app = createApp({
    config,
    runtime,
    tokens,
    streamHub,
    channels,
    openaiChannel,
    telegramManager,
    wecomManager,
    weixinManager,
    alarms,
    bubbles,
    workspaceRoot,
    adminToken,
    onWebSearchChange: updateWebSearchConfig,
  })
  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.api.host,
      port: config.api.port,
    },
    (info) => {
      const host = info.address === '0.0.0.0' ? '127.0.0.1' : info.address
      const url = `http://${host}:${info.port}`
      console.log(
        `COWORKER_READY url=${url} profile=${config.profile} provider=${runtime.brain.currentProvider || 'none'}/${runtime.brain.currentModel || 'none'} channels=${channels.listStatus().map((c) => c.name).join(',') || 'none'}`,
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

  streamHub.attach(server as unknown as Server, {
    tokens,
    onInbound(participantId, raw) {
      runtime.enqueue({
        sender_id: participantId,
        content: raw,
        conversation_id: null,
        source: participantId.startsWith('coworker-desktop:') ? 'coworker_desktop' : 'websocket',
      })
    },
  })

  await startChannels()
  runtime.startLoop()

  const shutdown = async () => {
    streamHub.closeAll()
    server.close()
    await close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

const isEntrypoint =
  process.argv[1]?.endsWith('cli.ts') || process.argv[1]?.endsWith('cli.js')
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
