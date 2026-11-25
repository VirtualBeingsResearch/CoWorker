import type { Server } from 'node:http'
import path from 'node:path'
import { serve } from '@hono/node-server'
import {
  AgentRuntime,
  Brain,
  CommunicationTokenRegistry,
  Identity,
  loadConfig,
  MarkdownAssetLoader,
  MockLLMProvider,
  OpenAICompatProvider,
  SystemPromptBuilder,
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

export async function createRuntimeFromConfig(config: RuntimeConfig): Promise<{
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  close: () => Promise<void>
}> {
  configureLocale(config.locale)

  const brain = new Brain(config.llm.defaultProvider, config.llm.defaultModel)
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

  const identity = new Identity(path.join(config.dataDir, 'identity'))
  identity.load()
  const systemPromptBuilder = new SystemPromptBuilder({
    identity,
    skills: new MarkdownAssetLoader(path.join(config.dataDir, 'skills'), 'SKILL.md'),
    palaces: new MarkdownAssetLoader(path.join(config.dataDir, 'palaces'), 'PALACE.md'),
    thinkingPath: path.join(config.dataDir, 'thinking.md'),
    locale: config.locale,
  })

  const runtime = new AgentRuntime({
    brain,
    memory,
    systemPromptBuilder,
    identityName: identity.name,
    setupMode: brain.listProviders().length === 0,
  })
  const tokens = new CommunicationTokenRegistry({
    primaryToken: config.api.communicationToken,
    explicit: config.api.communicationTokenExplicit,
    extraTokens: config.api.extraCommunicationTokens,
  })

  return {
    runtime,
    tokens,
    close: async () => {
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

  const { runtime, tokens, close } = await createRuntimeFromConfig(config)

  if (checkOnly) {
    console.log(
      `[check] OK profile=${config.profile} store=${runtime.memory.storeName} embedder=${runtime.memory.embedderName}`,
    )
    await close()
    return
  }

  const streamHub = new StreamHub()
  const app = createApp({ config, runtime, tokens, streamHub })
  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.api.host,
      port: config.api.port,
    },
    (info) => {
      const host = info.address === '0.0.0.0' ? '127.0.0.1' : info.address
      const url = `http://${host}:${info.port}`
      console.log(`COWORKER_READY url=${url} profile=${config.profile}`)
      // Electron utilityProcess.fork() handshake: notify parent process with ephemeral port.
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
    },
  })

  const shutdown = async () => {
    streamHub.closeAll()
    server.close()
    runtime.close()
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
