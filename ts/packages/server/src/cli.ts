import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import path from 'node:path'
import { serve } from '@hono/node-server'
import {
  ChannelRegistry,
  createClientTool,
  OpenAIChannel,
  TelegramChannel,
  WeixinChannelManager,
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
  createMemoryTools,
  createPersonaTools,
  createSystemTools,
  createTaskTools,
  createWebTools,
  Identity,
  loadAdminOverrides,
  loadConfig,
  loadDotEnvFile,
  loadExternalProviders,
  MarkdownAssetLoader,
  MockLLMProvider,
  OpenAICompatProvider,
  PersonStore,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  UsageStatsStore,
  type RuntimeConfig,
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
import { createApp } from './app.js'
import { StreamChannelAdapter, StreamHub } from './streamHub.js'

const DEFAULT_PROVIDER_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
}

interface ManagedProviderEntry {
  name?: string
  type?: string
  api_key?: string
  base_url?: string
  default_model?: string
}

function registerManagedProvidersFromOverrides(brain: Brain, dataDir: string): {
  adminToken: string
  commToken: string
  telegramBotToken: string
  telegramBots: Array<{ instanceId: string; botToken: string }>
  passiveMode: boolean
  weixinEnabled: boolean
} {
  const overrides = loadAdminOverrides(dataDir)
  const llm = (overrides['llm'] ?? {}) as Record<string, unknown>
  const managed = Array.isArray(llm['managed_providers'])
    ? (llm['managed_providers'] as ManagedProviderEntry[])
    : []

  for (const entry of managed) {
    const name = String(entry.name || entry.type || '').trim()
    const type = String(entry.type || name).trim()
    const apiKey = String(entry.api_key || '').trim()
    const baseUrl = String(entry.base_url || DEFAULT_PROVIDER_URLS[type] || '').trim()
    const defaultModel = String(entry.default_model || llm['default_model'] || '').trim()
    if (!name || !apiKey || !baseUrl || !defaultModel) continue
    const headers: Record<string, string> =
      type === 'opencode-go'
        ? {
            'User-Agent': 'Coworker/0.4.9',
            'x-opencode-session': `coworker:${randomUUID()}`,
          }
        : {}
    brain.registerProvider(
      new OpenAICompatProvider({
        name,
        apiKey,
        baseUrl,
        defaultModel,
        defaultHeaders: headers,
      }),
    )
  }

  const preferredProvider = String(llm['default_provider'] || '').trim()
  const preferredModel = String(llm['default_model'] || '').trim()
  if (preferredProvider && brain.listProviders().includes(preferredProvider)) {
    brain.switchModel(preferredProvider, preferredModel)
  }

  const admin = (overrides['admin'] ?? {}) as Record<string, unknown>
  const api = (overrides['api'] ?? {}) as Record<string, unknown>
  const telegram = (overrides['telegram'] ?? {}) as Record<string, unknown>
  const agent = (overrides['agent'] ?? {}) as Record<string, unknown>
  const weixin = (overrides['weixin'] ?? {}) as Record<string, unknown>
  const envPassive = process.env['AGENT__PASSIVE_MODE']?.trim().toLowerCase()
  const passiveMode =
    envPassive === 'true' || envPassive === '1'
      ? true
      : envPassive === 'false' || envPassive === '0'
        ? false
        : Boolean(agent['passive_mode'])
  const envWeixin = process.env['WEIXIN__ENABLED']?.trim().toLowerCase()
  const weixinEnabled =
    envWeixin === 'true' || envWeixin === '1'
      ? true
      : envWeixin === 'false' || envWeixin === '0'
        ? false
        : Boolean(weixin['enabled'])
  const telegramBots: Array<{ instanceId: string; botToken: string }> = []
  const rawTgBots = telegram['bots']
  if (rawTgBots && typeof rawTgBots === 'object' && !Array.isArray(rawTgBots)) {
    for (const [instanceId, entry] of Object.entries(rawTgBots as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue
      const rec = entry as Record<string, unknown>
      const tok = String(rec['bot_token'] || '').trim()
      if (rec['enabled'] !== false && tok) {
        telegramBots.push({ instanceId, botToken: tok })
      }
    }
  }
  return {
    adminToken: String(admin['token'] || '').trim(),
    commToken: String(api['communication_token'] || '').trim(),
    telegramBotToken: String(telegram['bot_token'] || '').trim(),
    telegramBots,
    passiveMode,
    weixinEnabled,
  }
}

export async function createRuntimeFromConfig(config: RuntimeConfig): Promise<{
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  channels: ChannelRegistry
  openaiChannel: OpenAIChannel
  weixinManager: WeixinChannelManager
  streamHub: StreamHub
  alarms: AlarmStore
  bubbles: BubbleManager
  workspaceRoot: string
  adminToken: string
  startChannels: () => Promise<void>
  close: () => Promise<void>
}> {
  configureLocale(config.locale)

  const brain = new Brain(config.llm.defaultProvider, config.llm.defaultModel)
  if (config.llm.thinkingEffort) {
    brain.updateModelConfig({ thinking_effort: config.llm.thinkingEffort })
  }

  // 1) Register external providers from .env flat keys and providers.json
  for (const ext of loadExternalProviders(process.env, config.llm.providersFile)) {
    const headers: Record<string, string> =
      ext.type === 'opencode-go'
        ? {
            'User-Agent': 'Coworker/0.4.9',
            'x-opencode-session': `coworker:${randomUUID()}`,
          }
        : {}
    brain.registerProvider(
      new OpenAICompatProvider({
        name: ext.name,
        apiKey: ext.apiKey,
        baseUrl: ext.baseUrl,
        defaultModel: ext.defaultModel,
        defaultHeaders: headers,
      }),
    )
  }

  // 2) Register/override with managed providers from admin_config.json
  const fromOverrides = registerManagedProvidersFromOverrides(brain, config.dataDir)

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
  const persons = new PersonStore(path.join(config.dataDir, 'memory', 'persons.json'))
  const usageStats = new UsageStatsStore(path.join(config.dataDir, 'memory', 'usage_stats.sqlite'))
  const codeRunner = new CodeJobRunner()
  const bubbles = new BubbleManager()
  const streamHub = new StreamHub()
  const channels = new ChannelRegistry()
  const openaiChannel = new OpenAIChannel()
  const weixinManager = new WeixinChannelManager({
    dataDir: config.dataDir,
    enabled: fromOverrides.weixinEnabled,
  })

  channels.register(new StreamChannelAdapter(streamHub))
  channels.register(openaiChannel)
  channels.register(weixinManager)

  const tgToken = process.env['TELEGRAM__BOT_TOKEN']?.trim() || fromOverrides.telegramBotToken
  const firstManagedTg = fromOverrides.telegramBots[0]
  if (firstManagedTg) {
    channels.register(
      new TelegramChannel({
        botToken: firstManagedTg.botToken,
        instanceId: firstManagedTg.instanceId,
      }),
    )
  } else if (tgToken) {
    channels.register(new TelegramChannel({ botToken: tgToken }))
  }

  const skillsLoader = new MarkdownAssetLoader(
    path.join(workspaceRoot, '.coworker', 'skills'),
    'SKILL.md',
  )
  const palacesLoader = new MarkdownAssetLoader(
    path.join(workspaceRoot, '.coworker', 'palaces'),
    'PALACE.md',
  )

  const identity = new Identity(path.join(config.dataDir, 'identity'))
  identity.load()
  const systemPromptBuilder = new SystemPromptBuilder({
    identity,
    skills: skillsLoader,
    palaces: palacesLoader,
    channelInstructions: channels.agentInstructions(),
    thinkingPath: path.join(config.dataDir, 'thinking.md'),
    locale: config.locale,
  })

  const tools = new ToolRegistry()
  const runtime = new AgentRuntime({
    brain,
    memory,
    tools,
    systemPromptBuilder,
    identityName: identity.name,
    shortTermDbPath: path.join(config.dataDir, 'memory', 'short_term.sqlite'),
    shortTermMaxTokens: config.memory.shortTermMaxTokens,
    autoRecallEnabled: config.memory.autoRecallEnabled,
    idleSleepSeconds: config.agent.idleSleepSeconds,
    setupMode: brain.listProviders().length === 0,
    passiveMode: fromOverrides.passiveMode,
    alarms,
    tasks,
    persons,
    usageStats,
    backupDir: path.join(config.dataDir, 'backups'),
  })

  for (const t of [
    ...createCommunicateTools({
      send: (req) => channels.dispatch(req),
      listConnections: () => channels.listConnections(),
    }),
    createClientTool(openaiChannel, () => new Set(tools.definitions().map((d) => d.name))),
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
    ...createWebTools({
      tavilyApiKey: process.env['WEB_SEARCH__TAVILY_API_KEY'],
      searxngBaseUrl:
        process.env['WEB_SEARCH__SEARXNG_URL'] || process.env['WEB_SEARCH__SEARXNG_BASE_URL'],
      bochaApiKey: process.env['WEB_SEARCH__BOCHA_API_KEY'],
      zhipuApiKey: process.env['WEB_SEARCH__ZHIPU_API_KEY'],
    }),
  ]) {
    tools.register(t)
  }

  const primaryToken = config.api.communicationToken || fromOverrides.commToken
  const tokens = new CommunicationTokenRegistry({
    primaryToken,
    explicit: config.api.communicationTokenExplicit || Boolean(fromOverrides.commToken),
    extraTokens: config.api.extraCommunicationTokens,
  })

  const adminToken = process.env['ADMIN__TOKEN']?.trim() || fromOverrides.adminToken

  return {
    runtime,
    tokens,
    channels,
    openaiChannel,
    weixinManager,
    streamHub,
    alarms,
    bubbles,
    workspaceRoot,
    adminToken,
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

async function main(): Promise<void> {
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
    weixinManager,
    streamHub,
    alarms,
    bubbles,
    workspaceRoot,
    adminToken,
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
    weixinManager,
    alarms,
    bubbles,
    workspaceRoot,
    adminToken,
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
