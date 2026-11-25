import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { ChannelRegistry, TelegramChannel } from '@coworker/channels'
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
  createWebTools,
  Identity,
  loadAdminOverrides,
  loadConfig,
  MarkdownAssetLoader,
  MockLLMProvider,
  OpenAICompatProvider,
  SystemPromptBuilder,
  ToolRegistry,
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
import { StreamHub } from './streamHub.js'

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
  return {
    adminToken: String(admin['token'] || '').trim(),
    commToken: String(api['communication_token'] || '').trim(),
    telegramBotToken: String(telegram['bot_token'] || '').trim(),
  }
}

export async function createRuntimeFromConfig(config: RuntimeConfig): Promise<{
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  channels: ChannelRegistry
  streamHub: StreamHub
  alarms: AlarmStore
  bubbles: BubbleManager
  adminToken: string
  startChannels: () => Promise<void>
  close: () => Promise<void>
}> {
  configureLocale(config.locale)

  const brain = new Brain(config.llm.defaultProvider, config.llm.defaultModel)
  const fromOverrides = registerManagedProvidersFromOverrides(brain, config.dataDir)

  if (brain.listProviders().length === 0) {
    if (config.llm.apiKey && config.llm.baseUrl && config.llm.defaultProvider) {
      brain.registerProvider(
        new OpenAICompatProvider({
          name: config.llm.defaultProvider,
          apiKey: config.llm.apiKey,
          baseUrl: config.llm.baseUrl,
          defaultModel: config.llm.defaultModel || 'gpt-4o-mini',
        }),
      )
    } else if (process.env['COWORKER_ENABLE_MOCK_PROVIDER'] === '1') {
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
  const codeRunner = new CodeJobRunner()
  const bubbles = new BubbleManager()
  const streamHub = new StreamHub()
  const channels = new ChannelRegistry()
  const recentParticipants = new Map<string, string>()

  const tgToken = process.env['TELEGRAM__BOT_TOKEN']?.trim() || fromOverrides.telegramBotToken
  if (tgToken) {
    channels.register(new TelegramChannel({ botToken: tgToken }))
  }

  const tools = new ToolRegistry()
  for (const t of [
    ...createCommunicateTools({
      async send(req) {
        const pid = req.participant_id
        if (pid.startsWith('telegram:')) {
          await channels.send('telegram', {
            participant_id: pid,
            conversation_id: req.conversation_id,
            content: req.message,
          })
          console.log(`[communicate:telegram] sent to=${pid} len=${req.message.length}`)
          return `Message sent to ${pid} via telegram.`
        }
        if (pid.startsWith('wecom:')) {
          await channels.send('wecom', {
            participant_id: pid,
            conversation_id: req.conversation_id,
            content: req.message,
          })
          return `Message sent to ${pid} via wecom.`
        }
        if (pid.startsWith('weixin:')) {
          await channels.send('weixin', {
            participant_id: pid,
            conversation_id: req.conversation_id,
            content: req.message,
          })
          return `Message sent to ${pid} via weixin.`
        }
        if (streamHub.send(pid, { type: 'chat.reply', content: req.message })) {
          return `Message sent to ${pid} via stream.`
        }
        throw new Error(`No active channel transport found for participant_id="${pid}"`)
      },
      listConnections() {
        const out = streamHub.connectedParticipants().map((pid) => ({
          participant_id: pid,
          channel: 'stream',
          active: true,
        }))
        for (const [pid, ch] of recentParticipants.entries()) {
          out.push({ participant_id: pid, channel: ch, active: true })
        }
        return out
      },
    }),
    ...createFileTools(workspaceRoot),
    ...createMemoryTools(memory),
    ...createAlarmTools(alarms),
    ...createCodeTools(codeRunner, workspaceRoot),
    ...createWebTools({
      tavilyApiKey: process.env['WEB_SEARCH__TAVILY_API_KEY'],
      searxngBaseUrl: process.env['WEB_SEARCH__SEARXNG_BASE_URL'],
      bochaApiKey: process.env['WEB_SEARCH__BOCHA_API_KEY'],
      zhipuApiKey: process.env['WEB_SEARCH__ZHIPU_API_KEY'],
    }),
  ]) {
    tools.register(t)
  }

  const identity = new Identity(path.join(config.dataDir, 'identity'))
  identity.load()
  const systemPromptBuilder = new SystemPromptBuilder({
    identity,
    skills: new MarkdownAssetLoader(path.join(workspaceRoot, '.coworker', 'skills'), 'SKILL.md'),
    palaces: new MarkdownAssetLoader(path.join(workspaceRoot, '.coworker', 'palaces'), 'PALACE.md'),
    channelInstructions: [
      '与外界对话必须调用 `communicate(participant_id, message, conversation_id)` 工具。你的普通回复文本仅作为内心思考记录，不会直接发送给用户。',
    ],
    thinkingPath: path.join(config.dataDir, 'thinking.md'),
    locale: config.locale,
  })

  const runtime = new AgentRuntime({
    brain,
    memory,
    tools,
    systemPromptBuilder,
    identityName: identity.name,
    shortTermDbPath: path.join(config.dataDir, 'memory', 'short_term.sqlite'),
    setupMode: brain.listProviders().length === 0,
  })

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
    streamHub,
    alarms,
    bubbles,
    adminToken,
    startChannels: async () => {
      if (channels.listStatus().length === 0) return
      await channels.startAll(async (msg) => {
        recentParticipants.set(msg.participant_id, msg.channel)
        console.log(`[channel:${msg.channel}] inbound from=${msg.participant_id}`)
        runtime.enqueue({
          sender_id: msg.participant_id,
          content: msg.content,
          conversation_id: msg.conversation_id,
          source: 'rest',
        })
        try {
          // CoWorker replies externally ONLY via the `communicate` tool;
          // plain assistant text stays as internal monologue.
          await runtime.stepOnce()
        } catch (err) {
          console.error(`[channel:${msg.channel}] stepOnce failed:`, err)
        }
      })
    },
    close: async () => {
      await channels.stopAll()
      codeRunner.killAll()
      bubbles.cancelAll()
      alarms.close()
      runtime.close()
      await memory.close()
      await managedChroma?.stop()
    },
  }
}

async function main(): Promise<void> {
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

  const { runtime, tokens, channels, streamHub, alarms, bubbles, adminToken, startChannels, close } =
    await createRuntimeFromConfig(config)

  if (checkOnly) {
    console.log(
      `[check] OK profile=${config.profile} store=${runtime.memory.storeName} embedder=${runtime.memory.embedderName} providers=${runtime.brain.listProviders().join(',') || 'none'}`,
    )
    await close()
    return
  }

  const app = createApp({ config, runtime, tokens, streamHub, channels, alarms, bubbles, adminToken })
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
        source: 'desktop',
      })
      void runtime.stepOnce()
    },
  })

  await startChannels()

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
