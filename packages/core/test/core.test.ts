import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import {
  FileMemoryStore,
  LEGACY_JSON_BACKUP_DIR,
  MemoryEngine,
  NoopEmbedder,
  InMemoryMemoryStore,
} from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BubbleManager,
  CommunicationTokenRegistry,
  configureLogging,
  createCommunicateTools,
  createFileTools,
  createMemoryTools,
  createSystemTools,
  DEFAULT_PROVIDER_MODELS,
  defaultModelForType,
  InteractionLogger,
  InteractionLogStore,
  loadConfig,
  loadDotEnvFile,
  loadExternalProviders,
  listSupportedProviderTypes,
  mergeConfigLayers,
  MockLLMProvider,
  parseDotEnv,
  RuntimeEventCollector,
  resetLogging,
  ShortTermMemory,
  sparseAdminOverrides,
  TaskStore,
  ToolRegistry,
  UsageStatsStore,
  type CommunicateDispatchRequest,
} from '../src/index.js'

describe('@coworker/core', () => {
  it('loads distinct defaults for desktop vs server deployment profiles', () => {
    const desktop = loadConfig({ COWORKER_PROFILE: 'desktop' })
    expect(desktop.profile).toBe('desktop')
    expect(desktop.api.host).toBe('127.0.0.1')
    expect(desktop.memory.backend).toBe('file')
    expect(desktop.memory.embedder).toBe('noop')

    const containerChroma = loadConfig({
      COWORKER_PROFILE: 'desktop',
      MEMORY_DEFAULT_BACKEND: 'mem0',
    })
    expect(containerChroma.memory.backend).toBe('mem0')
    // The Chroma backend embeds through the bundled sentence-transformers runtime,
    // while file-backed memory needs no embedder at all.
    expect(containerChroma.memory.embedder).toBe('local')
    expect(containerChroma.memory.localEmbedModel).toBe(
      'sentence-transformers/paraphrase-multilingual-mpnet-base-v2',
    )
    expect(loadConfig({ MEMORY__EMBEDDER: 'local_onnx' }).memory.embedder).toBe('local')
    expect(loadConfig({}).memory.embedder).toBe('noop')
    expect(loadConfig({ MEMORY__BACKEND: 'mem0', MEMORY__EMBEDDER: 'noop' }).memory.embedder).toBe(
      'noop',
    )

    const server = loadConfig({
      COWORKER_PROFILE: 'server',
      MEMORY__CHROMA_URL: 'http://chroma:8001',
      MEMORY__EMBED_BASE_URL: 'http://tei:8080/v1',
    })
    expect(server.profile).toBe('server')
    // Both profiles bind to loopback unless API__HOST says otherwise.
    expect(server.api.host).toBe('127.0.0.1')
    expect(loadConfig({ COWORKER_PROFILE: 'server', API__HOST: '0.0.0.0' }).api.host).toBe(
      '0.0.0.0',
    )
    expect(server.memory.backend).toBe('mem0')
    expect(server.memory.chromaUrl).toBe('http://chroma:8001')
    expect(server.memory.embedder).toBe('openai_compat')

    const withAlias = loadConfig({ MEMORY__CHROMA_URL: 'http://chroma-alias:8002' })
    expect(withAlias.memory.chromaUrl).toBe('http://chroma-alias:8002')
  })

  it('repairs the Chroma vector index at each start unless MEMORY__CHROMA_AUTOFIX says otherwise', () => {
    expect(loadConfig({ MEMORY__BACKEND: 'mem0' }).memory.chromaAutofix).toBe(true)
    expect(loadConfig({ MEMORY__CHROMA_AUTOFIX: 'false' }).memory.chromaAutofix).toBe(false)
    expect(loadConfig({ MEMORY__CHROMA_AUTOFIX: '0' }).memory.chromaAutofix).toBe(false)
    expect(loadConfig({ MEMORY__CHROMA_AUTOFIX: 'maybe' }).memory.chromaAutofix).toBe(true)
  })

  it('keeps communication token listeners synchronized on primary token rotation', () => {
    const registry = new CommunicationTokenRegistry({ primaryToken: 'initial-token' })
    const seen: string[] = []
    registry.onPrimaryChange((token) => seen.push(token))

    expect(registry.matches('Bearer initial-token')).toBe(true)
    registry.setPrimary('rotated-token')
    expect(seen).toEqual(['rotated-token'])
    expect(registry.matches('Bearer initial-token')).toBe(false)
    expect(registry.matches('Bearer rotated-token')).toBe(true)
  })

  it('runs a full AgentRuntime step with SQLite memory recall (as user message, preserving system prompt cache) and MockLLMProvider', async () => {
    const store = new InMemoryMemoryStore()
    const brain = new Brain()
    let capturedSystemPrompt = ''
    brain.registerProvider(
      new MockLLMProvider('mock', 'mock-1', (req) => {
        capturedSystemPrompt = req.systemPrompt ?? ''
        return `recalled: ${req.messages.map((m) => String(m.content)).join('\n')}`
      }),
    )
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder(), extractor: brain })
    await memory.init()
    await memory.write('User lives in Guangzhou')

    const runtime = new AgentRuntime({ brain, memory })
    runtime.enqueue({
      sender_id: 'alice',
      content: 'Where do I live? Guangzhou?',
      conversation_id: 'c1',
      source: 'rest',
    })
    const reply = await runtime.stepOnce()
    expect(reply).toContain('Guangzhou')
    expect(capturedSystemPrompt).not.toContain('Guangzhou')
    expect(runtime.shortTerm.all().some((m) => m.source === 'auto_recall')).toBe(true)
    expect(runtime.state.cycle_count).toBe(1)
    await memory.close()
  })

  it('executes multi-round tool calls and persists short-term history in JSON', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-core-s2-'))
    try {
      const stDb = path.join(tmp, 'short_term_snapshot.json')
      const memStore = new InMemoryMemoryStore()
      const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
      await memory.init()

      const tools = new ToolRegistry()
      for (const t of [...createFileTools(tmp), ...createMemoryTools(memory)]) {
        tools.register(t)
      }

      // Path traversal must be rejected safely
      const escaped = await tools.invoke('tc-bad', 'read_file', { path: '../outside.txt' })
      expect(escaped.is_error).toBe(true)

      let calls = 0
      const brain = new Brain()
      brain.registerProvider(
        new MockLLMProvider('mock', 'mock-tool', (req) => {
          calls += 1
          if (calls === 1) {
            return {
              content: '',
              toolCalls: [
                {
                  id: 'tc-1',
                  name: 'write_file',
                  arguments: { path: 'hello.txt', content: 'from-ts-tool' },
                },
              ],
              stopReason: 'tool_use',
              model: 'mock-tool',
              provider: 'mock',
              usage: { input_tokens: 5, output_tokens: 5 },
              reasoningContent: null,
            }
          }
          const lastToolMsg = req.messages.at(-1)
          return `done: ${String(lastToolMsg?.content ?? '')}`
        }),
      )

      const runtime = new AgentRuntime({ brain, memory, tools, shortTermDbPath: stDb })
      runtime.enqueue({
        sender_id: 'alice',
        content: 'write hello.txt',
        conversation_id: 'c2',
        source: 'rest',
      })
      const reply = await runtime.stepOnce()
      // write_file reports the target through the localized `tool_result.file.written` text.
      expect(reply).toContain(tr('tool_result.file.written', { path: 'hello.txt' }))
      runtime.close()

      // Reload ShortTermMemory from disk and confirm messages survived restart
      const reloaded = new ShortTermMemory(stDb)
      expect(reloaded.all().length).toBe(4) // user, assistant(tool_use), tool, assistant(final)
      expect(reloaded.earliestTimestamp).not.toBeNull()
      reloaded.close()
      await memory.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces the communicate paradigm: plain text stays internal monologue and only communicate() sends externally', async () => {
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const sent: CommunicateDispatchRequest[] = []
    const tools = new ToolRegistry()
    for (const t of createCommunicateTools({
      async send(req) {
        sent.push(req)
        return `Message sent to ${req.participant_id}.`
      },
      listConnections() {
        return [{ participant_id: 'telegram:42', channel: 'telegram', active: true }]
      },
    })) {
      tools.register(t)
    }

    // Missing participant_id must fail cleanly
    const badCall = await tools.invoke('tc-bad', 'communicate', { message: 'oops' })
    expect(badCall.is_error).toBe(true)

    // Turn 1: model only outputs plain text -> internal monologue, 0 external messages sent
    let callIdx = 0
    const seenUserContents: string[] = []
    const brain = new Brain()
    brain.registerProvider(
      new MockLLMProvider('mock', 'mock-comm', (req) => {
        callIdx += 1
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
        if (lastUser) seenUserContents.push(String(lastUser.content))
        if (callIdx === 1) {
          return '内心独白：先观察一下，不主动发消息。'
        }
        if (callIdx === 2) {
          return {
            content: '我准备通过 communicate 回复对方。',
            toolCalls: [
              {
                id: 'tc-comm-1',
                name: 'communicate',
                arguments: {
                  participant_id: 'telegram:42',
                  conversation_id: 'chat-42',
                  message: '你好，这是通过 communicate 发出的正式回复！',
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'mock-comm',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 10 },
            reasoningContent: null,
          }
        }
        return '内心独白：已经通过 communicate 回复完成。'
      }),
    )

    const runtime = new AgentRuntime({ brain, memory, tools })

    runtime.enqueue({
      sender_id: 'tg:default:42',
      content: '在吗？',
      conversation_id: 'chat-42',
      source: 'telegram',
    })
    await runtime.stepOnce()
    expect(sent).toHaveLength(0)
    expect(seenUserContents[0]).toMatch(
      /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} .+\] \[来自Telegram\]\[tg:default:42\]\[conversation:chat-42\]的消息:\n在吗？$/,
    )
    // No tool call -> loop.tool_required system_reminder injected
    expect(runtime.shortTerm.all().some((m) => m.source === 'system_reminder')).toBe(true)

    // Turn 2: model calls communicate -> exactly 1 external message sent, monologue not leaked
    runtime.enqueue({
      sender_id: 'tg:default:42',
      content: '请回复我',
      conversation_id: 'chat-42',
      source: 'telegram',
    })
    await runtime.stepOnce()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      participant_id: 'telegram:42',
      conversation_id: 'chat-42',
      message: '你好，这是通过 communicate 发出的正式回复！',
    })

    const listRes = await tools.invoke('tc-list', 'list_connections', {})
    expect(listRes.is_error).toBe(false)
    expect(listRes.content).toContain('telegram:')
    expect(listRes.content).toContain('telegram:42')

    runtime.close()
    await memory.close()
  })

  it('loads .env files, honors COWORKER_IGNORE_DOTENV, I18N__LOCALE, JSON CORS origins, and flat LLM providers', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-env-'))
    try {
      const envPath = path.join(tmpDir, '.env')
      writeFileSync(
        envPath,
        [
          '# comment',
          'I18N__LOCALE=en',
          'API__CORS_ORIGINS=["http://localhost:8000","http://127.0.0.1:8000"]',
          'LLM__DEEPSEEK_API_KEY=sk-ds-1234',
          'LLM__DEFAULT_PROVIDER=deepseek',
          'LLM__DEFAULT_MODEL=deepseek-chat',
          'MEMORY__SHORT_TERM_MAX_TOKENS=64000',
          'AGENT__IDLE_SLEEP_SECONDS=45',
        ].join('\n'),
        'utf8',
      )

      const parsed = parseDotEnv('export FOO="bar\\nbaz"\nJSON_ARR=["a","b"]\nPLAIN=123 # inline')
      expect(parsed['FOO']).toBe('bar\nbaz')
      expect(parsed['JSON_ARR']).toBe('["a","b"]')
      expect(parsed['PLAIN']).toBe('123')

      const ignoredEnv: NodeJS.ProcessEnv = { COWORKER_IGNORE_DOTENV: 'true' }
      expect(loadDotEnvFile(envPath, ignoredEnv)).toBe(false)
      expect(ignoredEnv['I18N__LOCALE']).toBeUndefined()

      // Python-aligned precedence: .env overrides existing OS env vars
      const loadedEnv: NodeJS.ProcessEnv = {
        LLM__DEFAULT_MODEL: 'stale-os-env-model',
        SHELL_ONLY_VAR: 'keep-me',
      }
      expect(loadDotEnvFile(envPath, loadedEnv)).toBe(true)
      expect(loadedEnv['LLM__DEFAULT_MODEL']).toBe('deepseek-chat')
      expect(loadedEnv['SHELL_ONLY_VAR']).toBe('keep-me')

      const cfg = loadConfig(loadedEnv)
      expect(cfg.locale).toBe('en')
      expect(cfg.api.corsOrigins).toEqual(['http://localhost:8000', 'http://127.0.0.1:8000'])
      expect(cfg.memory.shortTermMaxTokens).toBe(64000)
      expect(cfg.agent.idleSleepSeconds).toBe(45)
      expect(cfg.memory.compressRatio).toBe(0.3)
      expect(cfg.memory.contextBudgetWarnThreshold).toBe(0.19)
      expect(cfg.llm.visionThinking).toBe(true)

      const providers = loadExternalProviders(
        loadedEnv,
        path.join(tmpDir, 'missing-providers.json'),
      )
      expect(providers).toHaveLength(1)
      expect(providers[0]).toMatchObject({
        name: 'deepseek',
        type: 'deepseek',
        apiKey: 'sk-ds-1234',
        defaultModel: 'deepseek-chat',
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('starts a provider on its current default model when the configuration names none', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-default-models-'))
    try {
      const providers = loadExternalProviders(
        {
          LLM__OPENAI_API_KEY: 'k-openai',
          LLM__ANTHROPIC_API_KEY: 'k-anthropic',
          LLM__DEEPSEEK_API_KEY: 'k-deepseek',
          LLM__QWEN_API_KEY: 'k-qwen',
          LLM__ZHIPU_API_KEY: 'k-zhipu',
          LLM__MINIMAX_API_KEY: 'k-minimax',
          LLM__OPENCODE_GO_API_KEY: 'k-opencode',
        },
        path.join(tmpDir, 'missing-providers.json'),
      )
      expect(Object.fromEntries(providers.map((p) => [p.name, p.defaultModel]))).toEqual({
        ...DEFAULT_PROVIDER_MODELS,
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('takes every default model from the provider catalog', () => {
    // The model a key-only configuration starts on is the one the console
    // pre-fills when that provider is added.
    const catalog = new Map(
      listSupportedProviderTypes().map((type) => [type.type, type.default_model]),
    )
    for (const [type, model] of Object.entries(DEFAULT_PROVIDER_MODELS)) {
      expect(catalog.get(type), type).toBe(model)
    }
  })

  it('gives a type the catalog has no default for the OpenAI default, and no other', () => {
    const catalog = listSupportedProviderTypes({ includeModels: false })
    const catalogDefault = (type: string) =>
      catalog.find((entry) => entry.type === type)?.default_model
    // A type with a catalog default keeps it, whether or not the table lists it.
    expect(defaultModelForType('zhipu')).toBe('glm-5.3')
    expect(defaultModelForType(' google ')).toBe(catalogDefault('google'))
    expect(defaultModelForType('google')).not.toBe(DEFAULT_PROVIDER_MODELS.openai)
    // A compatible endpoint, an unknown name, or nothing at all.
    for (const type of ['openai_compatible', 'anthropic_compatible', 'my-gateway', '  ']) {
      expect(defaultModelForType(type), JSON.stringify(type)).toBe(DEFAULT_PROVIDER_MODELS.openai)
    }
  })

  it('starts a generic endpoint configured through the environment on a catalog default', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-generic-provider-'))
    try {
      const load = (env: NodeJS.ProcessEnv) =>
        loadExternalProviders(env, path.join(tmpDir, 'missing-providers.json'))[0]
      const gateway = {
        LLM__DEFAULT_PROVIDER: 'my-gateway',
        LLM__API_KEY: 'k-gateway',
        LLM__BASE_URL: 'https://gateway.invalid/v1',
      }
      // A name the catalog does not know is an OpenAI-compatible endpoint.
      expect(load(gateway)).toMatchObject({
        name: 'my-gateway',
        type: 'my-gateway',
        apiKey: 'k-gateway',
        defaultModel: DEFAULT_PROVIDER_MODELS.openai,
      })
      // A model of its own always wins.
      expect(load({ ...gateway, LLM__DEFAULT_MODEL: 'some-model' })).toMatchObject({
        defaultModel: 'some-model',
      })
      // Named after a provider type, it starts on that type's default.
      expect(load({ ...gateway, LLM__DEFAULT_PROVIDER: 'zhipu' })).toMatchObject({
        type: 'zhipu',
        defaultModel: 'glm-5.3',
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('reconciles configured legacy layers, sparsifies admin overrides, and loads runtime model config', async () => {
    // The WeCom reconciler and the channel map paths live with the assembly's
    // legacy config bridges now; core runs any reconciler it is given and
    // keeps the whole-map tables it is told are atomic.
    const LEGACY_WECOM_FLAT_FIELDS = ['enabled', 'bot_id', 'secret', 'ws_url'] as const
    const isJsonObject = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v)
    const reconcileWecomLayers = (
      mergedSection: Record<string, unknown>,
      overridesSection: Record<string, unknown>,
    ): Record<string, unknown> => {
      const mergedBots = mergedSection['bots']
      const overrideBots = overridesSection['bots']
      if (!isJsonObject(mergedBots) || !isJsonObject(overrideBots)) return mergedSection
      const flat: Record<string, unknown> = {}
      for (const key of LEGACY_WECOM_FLAT_FIELDS) {
        if (key in mergedSection) {
          flat[key] = mergedSection[key]
          delete mergedSection[key]
        }
      }
      if (!('default' in overrideBots)) {
        delete mergedBots['default']
      } else if (Object.keys(flat).length > 0 && isJsonObject(mergedBots['default'])) {
        const target = mergedBots['default']
        for (const [k, v] of Object.entries(flat)) {
          if (v === '' || v === null || v === undefined) continue
          target[k] = v
        }
      }
      return mergedSection
    }

    const merged = mergeConfigLayers(
      {
        wecom: { enabled: true, bot_id: 'bot-1', secret: 'sec-1', ws_url: '', bots: {} },
        agent: { idle_sleep_seconds: 30, passive_mode: false },
      },
      {
        wecom: {
          bots: {
            default: { enabled: true, bot_id: 'bot-1', secret: '' },
            corp2: { enabled: true, bot_id: 'bot-2', secret: 'sec-2' },
          },
        },
        agent: { idle_sleep_seconds: 30, passive_mode: true },
      },
      {
        reconcilers: [{ section: 'wecom', reconcile: reconcileWecomLayers }],
      },
    )
    const bots = (merged['wecom'] as Record<string, unknown>)['bots'] as Record<
      string,
      Record<string, unknown>
    >
    expect(bots['default']?.['secret']).toBe('sec-1')
    expect(bots['corp2']?.['bot_id']).toBe('bot-2')

    const sparse = sparseAdminOverrides(
      {
        agent: { idle_sleep_seconds: 30, passive_mode: true },
        telegram: {
          bots: {
            default: { enabled: true, bot_token: 'tok-1' },
            extra: { enabled: true, bot_token: 'tok-2' },
          },
        },
      },
      {
        agent: { idle_sleep_seconds: 30, passive_mode: false },
        telegram: { bots: { default: { enabled: true, bot_token: 'tok-1' } } },
      },
      new Set(['api.communication_tokens', 'channel_access', 'telegram.bots']),
    )
    expect(sparse['agent']).toEqual({ passive_mode: true })
    // Atomic bot map must keep equal siblings (default) alongside changed ones (extra)
    expect(sparse['telegram']).toEqual({
      bots: {
        default: { enabled: true, bot_token: 'tok-1' },
        extra: { enabled: true, bot_token: 'tok-2' },
      },
    })

    const provider = new MockLLMProvider('claude', 'claude-sonnet-4-6')

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-brain-cfg-'))
    try {
      const runtimeCfg = path.join(tmp, 'model_runtime_config.json')
      writeFileSync(
        runtimeCfg,
        JSON.stringify({ provider: 'claude', model: 'claude-opus-4-7', thinking_effort: 'medium' }),
        'utf8',
      )
      const brain = new Brain()
      brain.registerProvider(provider)
      brain.setMaxTokens(16384)
      expect(brain.getMaxTokens()).toBe(16384)
      expect(brain.loadRuntimeModelConfigFile(runtimeCfg)).toBe(true)
      expect(brain.currentModel).toBe('claude-opus-4-7')
      expect(brain.modelConfigSnapshot().thinking_effort).toBe('medium')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('routes summary/vision/memory_extract scopes, performs sticky fallback with timed recovery, and prices usage accurately', async () => {
    const calls: Array<{ provider: string; model?: string; effort?: string | null }> = []
    let primaryShouldFail = false
    const primary = new MockLLMProvider('primary', 'p-main', (req) => {
      calls.push({ provider: 'primary', model: req.model, effort: req.thinkingEffort })
      if (primaryShouldFail) throw new Error('primary down')
      return '["fact-1"]'
    })
    const backup = new MockLLMProvider('backup', 'b-main', (req) => {
      calls.push({ provider: 'backup', model: req.model, effort: req.thinkingEffort })
      return 'from backup'
    })
    const brain = new Brain('primary', 'p-main', { fallbackRecoverySeconds: 0 })
    brain.registerProvider(primary)
    brain.registerProvider(backup)
    brain.updateModelConfig({
      thinking_effort: 'high',
      fallbacks: ['backup/b-alt'],
      summary: { provider: 'backup', model: 'b-sum', thinking: false },
      vision: { provider: 'backup', model: 'b-vis', thinking: true, thinking_effort: 'low' },
    })
    brain.setMemoryExtractConfig({ provider: 'primary', model: 'p-mem', thinking: false })

    await brain.think([{ role: 'user', content: 'sum' }], '', undefined, undefined, 'summary')
    await brain.think([{ role: 'user', content: 'vis' }], '', undefined, undefined, 'vision')
    await brain.extractFacts('extract me')
    expect(calls).toEqual([
      { provider: 'backup', model: 'b-sum', effort: 'none' },
      { provider: 'backup', model: 'b-vis', effort: 'low' },
      { provider: 'primary', model: 'p-mem', effort: 'none' },
    ])

    // Sticky fallback on main + immediate recovery when cooldown elapsed (0s)
    primaryShouldFail = true
    const fbRes = await brain.think(
      [{ role: 'user', content: 'hi' }],
      '',
      undefined,
      undefined,
      'main',
    )
    expect(fbRes.provider).toBe('backup')
    expect(brain.currentProvider).toBe('backup')
    expect(brain.currentModel).toBe('b-alt')

    primaryShouldFail = false
    const recRes = await brain.think(
      [{ role: 'user', content: 'hi2' }],
      '',
      undefined,
      undefined,
      'main',
    )
    expect(recRes.provider).toBe('primary')
    expect(brain.currentProvider).toBe('primary')
    expect(brain.currentModel).toBe('p-main')

    // Usage pricing
    const usage = new UsageStatsStore(':memory:', {
      modelPrices: [
        {
          provider: 'primary',
          model: 'p-main',
          currency: 'USD',
          input_per_million: 2,
          output_per_million: 10,
          cached_input_per_million: 0.5,
        },
      ],
    })
    usage.recordLlmCall({
      provider: 'primary',
      model: 'p-main',
      usage: { input_tokens: 1_000_000, cached_tokens: 400_000, output_tokens: 500_000 },
    })
    const snap = usage.snapshot() as {
      today: {
        estimated_costs: Record<string, number>
        priced_tokens: number
        unpriced_tokens: number
        pricing_coverage: number
      }
    }
    expect(snap.today.priced_tokens).toBe(1_500_000)
    expect(snap.today.unpriced_tokens).toBe(0)
    expect(snap.today.pricing_coverage).toBe(1)
    // 600k uncached * $2/1M ($1.2) + 400k cached * $0.5/1M ($0.2) + 500k output * $10/1M ($5.0) = $6.4
    expect(snap.today.estimated_costs['USD']).toBeCloseTo(6.4, 6)
    usage.close()
  })

  it('reports the lifetime average thinking seconds of a scope, most specific first', () => {
    const usage = new UsageStatsStore(':memory:')
    expect(usage.averageThinkingSeconds('bubble', 'mock', 'm1')).toBeNull()
    const call = (scope: string, provider: string, model: string, durationMs: number) =>
      usage.recordLlmCall({
        scope,
        provider,
        model,
        usage: { input_tokens: 10, output_tokens: 1 },
        durationMs,
      })
    call('bubble', 'mock', 'm1', 4_000)
    call('bubble', 'mock', 'm1', 8_000)
    call('bubble', 'other', 'm1', 20_000)
    call('main', 'mock', 'm1', 60_000)

    // mock/m1 in the bubble scope: (4 + 8) / 2.
    expect(usage.averageThinkingSeconds('bubble', 'mock', 'm1')).toBe(6)
    // No timed sample for the provider: the model, then the whole scope.
    expect(usage.averageThinkingSeconds('bubble', 'other', 'm1')).toBe(20)
    expect(usage.averageThinkingSeconds('bubble', 'other', 'm9')).toBeCloseTo(32 / 3, 9)
    // Another scope is never consulted.
    expect(usage.averageThinkingSeconds('subconscious:x', 'mock', 'm1')).toBeNull()
    usage.close()
  })

  it('triggers automatic short-term compression, concurrency hints, and live passive_mode sleep updates', async () => {
    const memStore = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
    await memory.init()

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: 'summary digest',
        toolCalls: [],
        stopReason: 'end_turn',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 2000, output_tokens: 50 },
        reasoningContent: null,
      })),
    )

    const bubbles = new BubbleManager({ maxConcurrent: 4 })
    const tools = new ToolRegistry()
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      bubbles,
      shortTermMaxTokens: 1500,
      compressRatio: 0.5,
      treeEnabled: false,
      passiveMode: false,
      concurrencyHint: { windowSeconds: 60, threshold: 2, cooldownSeconds: 600 },
    })
    for (const t of createSystemTools({
      brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
    })) {
      tools.register(t)
    }

    // sleep(0) blocked when passive_mode=false, allowed when runtime.state.passive_mode flips to true
    const blockedSleep = await tools.invoke('s1', 'sleep', { state: 'idle', seconds: 0 })
    expect(blockedSleep.content).toContain('sleep(0)')
    expect(blockedSleep.content).toContain('不会进入等待')
    runtime.state.passive_mode = true
    runtime.enqueue({
      sender_id: 'tg:default:1',
      content: 'wake1',
      conversation_id: 'c1',
      source: 'telegram',
    })
    const wokenSleep = await tools.invoke('s2', 'sleep', { state: 'idle', seconds: 0 })
    expect(wokenSleep.content).not.toContain('不会进入等待')

    // Enqueue 2nd distinct conversation to cross concurrency_hint_threshold=2
    runtime.enqueue({
      sender_id: 'tg:default:2',
      content: 'wake2',
      conversation_id: 'c2',
      source: 'telegram',
    })
    await runtime.stepOnce()

    // Concurrency hint injected + auto-compression triggered with treeEnabled=false
    expect(runtime.shortTerm.all().some((m) => m.source === 'concurrency_hint')).toBe(true)
    expect(runtime.shortTerm.compressGeneration).toBeGreaterThanOrEqual(1)
    expect(runtime.shortTerm.listTreeNodes()).toHaveLength(0)

    runtime.close()
    await memory.close()
  })

  it('supports FileMemoryStore and InteractionLogger/InteractionLogStore/RuntimeEventCollector', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-file-log-'))
    try {
      const fileDir = path.join(tmp, 'long_term')
      mkdirSync(fileDir, { recursive: true })
      const fileStore = new FileMemoryStore(fileDir)
      // Pre-seed a Python FileBackend format JSON file (uses timestamp instead of created_at)
      writeFileSync(
        path.join(fileDir, 'py123.json'),
        JSON.stringify({
          id: 'py123',
          content: '用户对花生过敏，请勿推荐含花生食品',
          category: 'health',
          tags: ['allergy'],
          timestamp: '2026-11-26T00:00:00.000Z',
        }),
        'utf8',
      )
      const engine = new MemoryEngine({ store: fileStore, embedder: new NoopEmbedder() })
      await engine.init()
      expect(engine.storeName).toBe('file')
      expect(engine.supportsSearch).toBe(false)

      // The legacy JSON became an Obsidian Markdown file under the main owner
      // and its source was kept in the backup folder.
      const mainFiles = readdirSync(path.join(fileDir, 'main'))
      expect(mainFiles).toHaveLength(1)
      expect(mainFiles[0]).toMatch(/^2026-11-26_health_py123\.md$/)
      const markdown = readFileSync(path.join(fileDir, 'main', mainFiles[0]!), 'utf8')
      expect(markdown).toContain('id: "py123"')
      expect(markdown).toContain('tags: ["allergy"]')
      expect(markdown.endsWith('用户对花生过敏，请勿推荐含花生食品')).toBe(true)
      expect(readdirSync(path.join(fileDir, LEGACY_JSON_BACKUP_DIR))).toEqual(['py123.json'])
      expect(await engine.get('py123')).toMatchObject({
        content: '用户对花生过敏，请勿推荐含花生食品',
        category: 'health',
        tags: ['allergy'],
        created_at: '2026-11-26T00:00:00.000Z',
      })

      const writeRes = await engine.write('Prefers dark roast coffee every morning', {
        category: 'preference',
        tags: ['coffee'],
      })
      expect(writeRes.status).toBe('stored')

      // The file backend has no search engine: query_memory points the model at
      // the Markdown files instead, and `list` still reads every record.
      expect(await engine.search({ query: '过敏', top_k: 5, threshold: 0.1 })).toEqual([])
      expect(await engine.search({ query: 'roasting prefer', top_k: 5, threshold: 0.1 })).toEqual(
        [],
      )
      expect((await engine.list()).map((memory) => memory.id)).toContain(writeRes.ids[0] as string)

      expect(await engine.delete('py123')).toBe(true)
      expect(await engine.list('coworker', 10)).toHaveLength(1)
      // The archived record moved into main/archive/ and left the live folder.
      expect(
        readdirSync(path.join(fileDir, 'main')).filter((name) => name.endsWith('.md')),
      ).toHaveLength(1)
      expect(readdirSync(path.join(fileDir, 'main', 'archive'))).toEqual([mainFiles[0]!])
      await engine.close()

      // InteractionLogger + InteractionLogStore + RuntimeEventCollector
      const logsDir = path.join(tmp, 'logs')
      const logger = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'), 450)
      const store = new InteractionLogStore(logsDir)
      const collector = new RuntimeEventCollector(store)
      const pushed: Array<Record<string, unknown>> = []
      collector.subscribe((ev) => pushed.push(ev))
      logger.addListener(collector.onEntry)

      logger.logSystemPrompt('SYS_PROMPT')
      logger.logSystemPrompt('SYS_PROMPT') // deduplicated by md5
      logger.logMessageIn({
        participant_id: 'tg:default:1',
        content: 'hello world',
        source: 'telegram',
      })
      logger.logThinkingStart(0, true, 'medium')
      logger.logToolCall(
        'tc_1',
        'read_file',
        { path: '/tmp/secret.txt', extra_ignored: 'x' },
        'explore',
      )
      logger.logToolResult('tc_1', 'read_file', 'file body', false)
      logger.logLlmResponse({
        reasoning_content: 'thinking',
        content: 'done!',
        tool_calls: [],
        stop_reason: 'end_turn',
        model: 'm1',
        usage: { input_tokens: 10, output_tokens: 5 },
      })

      // system_prompt filtered from live feed; other 5 mapped
      expect(pushed).toHaveLength(5)
      expect(pushed.find((e) => e['type'] === 'tool_call')?.['arguments']).toEqual({
        path: '/tmp/secret.txt',
      })
      expect(pushed.find((e) => e['type'] === 'tool_call')?.['activity_kind']).toBe('explore')

      // Re-instantiate logger to verify seq persistence across restarts
      const logger2 = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'), 450)
      expect(logger2.lastSeq()).toBe(logger.lastSeq())
      logger2.logMessageIn({
        participant_id: 'tg:default:2',
        content: 'second',
        source: 'telegram',
      })

      const seqSummary = store.sequenceSummary()
      expect(seqSummary).toEqual({ first: 0, latest: 6, total: 7 })
      expect(store.manifest().length).toBeGreaterThanOrEqual(2)

      // Newest-first pagination
      const page1 = store.readHistoryPage({ limit: 3 })
      expect(page1.entries.map((e) => e.seq)).toEqual([6, 5, 4])
      expect(page1.hasMore).toBe(true)
      const page2 = store.readHistoryPage({ limit: 3, cursor: page1.nextCursor })
      expect(page2.entries.map((e) => e.seq)).toEqual([3, 2, 1])
      const page3 = store.readHistoryPage({ limit: 3, cursor: page2.nextCursor })
      expect(page3.entries.map((e) => e.seq)).toEqual([0])
      expect(page3.hasMore).toBe(false)

      expect(store.readBySeq(4)?.['name']).toBe('read_file')
      expect(collector.recent(3).map((e) => e['seq'])).toEqual([4, 5, 6])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('persists TaskStore in Python tasks.json format and merges Python schema_version 11 usage_stats.json', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-json-stores-'))
    try {
      const tasksPath = path.join(tmp, 'tasks.json')
      writeFileSync(
        tasksPath,
        JSON.stringify({
          tasks: [
            {
              id: 'task_py_1',
              description: 'python seeded task',
              details: 'initial details',
              status: 'in_progress',
              created_at: '2026-10-29T10:00:00.000Z',
              updated_at: '2026-10-29T10:00:00.000Z',
            },
          ],
        }),
        'utf8',
      )
      const tasks = new TaskStore(tasksPath)
      expect(tasks.list()).toHaveLength(1)
      const created = tasks.create('ts created task', 'details', 'pending')
      tasks.update('task_py_1', { status: 'completed', details: 'appended', detailsMode: 'append' })
      tasks.close()

      const tasksReloaded = new TaskStore(tasksPath)
      expect(tasksReloaded.list()).toHaveLength(2)
      expect(tasksReloaded.get('task_py_1')?.details).toBe('initial details\nappended')
      expect(tasksReloaded.get(created.id)?.status).toBe('pending')
      const rawTasksJson = JSON.parse(readFileSync(tasksPath, 'utf8')) as { tasks: unknown[] }
      expect(Array.isArray(rawTasksJson.tasks)).toBe(true)
      expect(rawTasksJson.tasks).toHaveLength(2)

      const usagePath = path.join(tmp, 'usage_stats.json')
      writeFileSync(
        usagePath,
        JSON.stringify({
          schema_version: 11,
          updated_at: '2026-10-29T16:00:00.000Z',
          checkpoint: { seq: 42 },
          checkpoints: { main: { seq: 42 } },
          pending_thinking_starts: {},
          pending_tool_calls: {},
          compression_tracking_since: '2026-10-14',
          bubble_history: { scanned: true },
          lifetime: {
            llm_calls: 3,
            tracked_calls: 3,
            input_tokens: 300,
            output_tokens: 60,
            cached_tokens: 100,
            reasoning_tokens: 15,
            by_model: {
              'py-model': {
                llm_calls: 3,
                tracked_calls: 3,
                input_tokens: 300,
                output_tokens: 60,
                cached_tokens: 100,
                reasoning_tokens: 15,
              },
            },
            by_provider_model: {
              'py-prov/py-model': {
                provider: 'py-prov',
                model: 'py-model',
                llm_calls: 3,
                tracked_calls: 3,
                input_tokens: 300,
                output_tokens: 60,
                cached_tokens: 100,
                reasoning_tokens: 15,
              },
            },
          },
          days: {
            '2026-10-29': {
              llm_calls: 3,
              tracked_calls: 3,
              input_tokens: 300,
              output_tokens: 60,
              cached_tokens: 100,
              reasoning_tokens: 15,
              by_model: {
                'py-model': {
                  llm_calls: 3,
                  tracked_calls: 3,
                  input_tokens: 300,
                  output_tokens: 60,
                },
              },
            },
          },
          hours: {},
          hours_by_scope: {},
          lifetime_by_scope: {
            main: { llm_calls: 3, tracked_calls: 3, input_tokens: 300, output_tokens: 60 },
          },
          days_by_scope: {
            '2026-10-29': {
              main: { llm_calls: 3, tracked_calls: 3, input_tokens: 300, output_tokens: 60 },
            },
          },
        }),
        'utf8',
      )

      const usage = new UsageStatsStore(usagePath)
      const todayIso = new Date().toISOString()
      usage.recordLlmCall({
        scope: 'main',
        provider: 'ts-prov',
        model: 'ts-model',
        usage: { input_tokens: 50, output_tokens: 10 },
        durationMs: 250,
        timestamp: todayIso,
      })
      usage.close()

      const usageReloaded = new UsageStatsStore(usagePath)
      const rep = usageReloaded.report({ startDate: '2026-10-29', endDate: '2026-10-29' })
      expect(rep.lifetime.llm_calls).toBe(4)
      expect(rep.lifetime.input_tokens).toBe(350)
      expect(rep.tracking_since).toBe('2026-10-29')
      expect(rep.compression_tracking_since).toBe('2026-10-14')
      expect(rep.selected_range?.stats.llm_calls).toBe(3)
      expect(rep.lifetime.by_scope['subconscious']).toBeDefined()
      const savedUsage = JSON.parse(readFileSync(usagePath, 'utf8')) as {
        schema_version: number
        checkpoint: { seq: number }
      }
      expect(savedUsage.schema_version).toBe(11)
      expect(savedUsage.checkpoint.seq).toBe(42)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('folds legacy subconscious:<mode>, long_term, and mem0 scope keys into canonical buckets without double counting', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-usage-legacy-'))
    try {
      const usagePath = path.join(tmp, 'usage_stats.json')
      const legacyBucket = {
        llm_calls: 2,
        tracked_calls: 2,
        input_tokens: 20,
        output_tokens: 4,
        tool_calls: 1,
        tool_successes: 1,
        skill_load_attempts: 1,
        skill_load_successes: 1,
        bubble_runs: 1,
        bubble_done: 1,
        thinking_calls: 1,
        thinking_seconds: 3,
      }
      writeFileSync(
        usagePath,
        JSON.stringify({
          schema_version: 11,
          updated_at: '2026-10-29T16:00:00.000Z',
          checkpoint: { seq: 0 },
          checkpoints: {},
          pending_thinking_starts: {},
          pending_tool_calls: {},
          compression_tracking_since: null,
          bubble_history: { scanned: false },
          lifetime: { llm_calls: 2, tracked_calls: 2, input_tokens: 20, output_tokens: 4 },
          days: {
            '2026-10-29': { llm_calls: 2, tracked_calls: 2, input_tokens: 20, output_tokens: 4 },
          },
          hours: {
            '2026-10-29T15:00:00': {
              llm_calls: 2,
              tracked_calls: 2,
              input_tokens: 20,
              output_tokens: 4,
            },
          },
          lifetime_by_scope: {
            'subconscious:explore': legacyBucket,
            'subconscious:audit': legacyBucket,
            long_term: legacyBucket,
            mem0: legacyBucket,
          },
          days_by_scope: {
            '2026-10-29': {
              'subconscious:explore': legacyBucket,
              long_term: legacyBucket,
            },
          },
          hours_by_scope: {
            '2026-10-29T15:00:00': {
              'subconscious:audit': legacyBucket,
              mem0: legacyBucket,
            },
          },
        }),
        'utf8',
      )

      const usage = new UsageStatsStore(usagePath)
      const rep = usage.report()

      // All legacy per-mode subconscious counts fold into one bucket, zero loss.
      const sub = rep.lifetime.by_scope['subconscious']!
      expect(sub.llm_calls).toBe(4)
      expect(sub.input_tokens).toBe(40)
      expect(sub.output_tokens).toBe(8)
      expect(sub.tool_calls).toBe(2)
      expect(sub.skill_load_attempts).toBe(2)
      expect(sub.bubble_runs).toBe(2)
      // Both retired memory scopes fold into `memory_extract`.
      const extract = rep.lifetime.by_scope['memory_extract']!
      expect(extract.llm_calls).toBe(4)
      expect(extract.input_tokens).toBe(40)
      // The schema-version-11 file keeps no legacy keys after the fold.
      for (const key of Object.keys(rep.lifetime.by_scope)) {
        expect(key.startsWith('subconscious:')).toBe(false)
        expect(['long_term', 'mem0']).not.toContain(key)
      }
      // Top-level totals stay untouched, so nothing counts twice.
      expect(rep.lifetime.llm_calls).toBe(2)
      expect(rep.lifetime.input_tokens).toBe(20)
      // The same fold applies to the day and hour windows of the legacy data.
      const range = usage.report({ startDate: '2026-10-29', endDate: '2026-10-29' }).selected_range!
      expect(range.stats.llm_calls).toBe(2)
      expect(range.stats.by_scope['subconscious']?.llm_calls).toBe(2)
      expect(range.stats.by_scope['memory_extract']?.llm_calls).toBe(2)
      expect(range.daily[0]?.by_scope['subconscious']?.llm_calls).toBe(2)
      // Exactly one intraday hour carries the folded legacy scope counts
      // (`start_time` is UTC, the persisted hour key is local — compare by
      // content, not by wall clock).
      const hoursWithSub = (range.intraday ?? []).filter(
        (item) => (item.by_scope['subconscious']?.llm_calls ?? 0) > 0,
      )
      expect(hoursWithSub).toHaveLength(1)
      expect(hoursWithSub[0]!.by_scope['subconscious']?.llm_calls).toBe(2)
      expect(hoursWithSub[0]!.by_scope['memory_extract']?.llm_calls).toBe(2)
      // Querying through a legacy key resolves the canonical bucket.
      expect(usage.averageThinkingSeconds('subconscious:explore', 'prov', 'm')).toBe(3)

      // New writes through legacy keys land in the canonical buckets too.
      usage.recordLlmCall({
        scope: 'subconscious:explore',
        provider: 'prov',
        model: 'm',
        usage: { input_tokens: 5, output_tokens: 1 },
      })
      usage.recordToolCall({ toolName: 'lookup', isError: false, scope: 'long_term' })
      usage.recordSkillLoad({ skillName: 'digest', mode: 'automatic', scope: 'mem0' })
      usage.recordBubbleOutcome({ scope: 'subconscious:audit', status: 'done', cycles: 1 })
      usage.close()

      const saved = JSON.parse(readFileSync(usagePath, 'utf8')) as {
        lifetime_by_scope: Record<string, unknown>
        days_by_scope: Record<string, Record<string, unknown>>
      }
      for (const key of Object.keys(saved.lifetime_by_scope)) {
        expect(key.startsWith('subconscious:')).toBe(false)
        expect(['long_term', 'mem0']).not.toContain(key)
      }
      const reloaded = new UsageStatsStore(usagePath)
      const rep2 = reloaded.report()
      expect(rep2.lifetime.by_scope['subconscious']?.llm_calls).toBe(5)
      expect(rep2.lifetime.by_scope['subconscious']?.tool_calls).toBe(2)
      expect(rep2.lifetime.by_scope['subconscious']?.bubble_runs).toBe(3)
      expect(rep2.lifetime.by_scope['memory_extract']?.llm_calls).toBe(4)
      expect(rep2.lifetime.by_scope['memory_extract']?.tool_calls).toBe(3)
      expect(rep2.lifetime.by_scope['memory_extract']?.automatic_skill_loads).toBe(1)
      reloaded.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('warns when the usage stats state cannot be read or persisted, and still raises on a failed write', () => {
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-usage-logging-'))
    try {
      // A missing state file is a first run and is not reported.
      new UsageStatsStore(path.join(tmp, 'missing.json'))

      // One that exists but is not JSON is reported, then ignored.
      const corruptPath = path.join(tmp, 'corrupt.json')
      writeFileSync(corruptPath, 'not json', 'utf8')
      const corrupt = new UsageStatsStore(corruptPath)
      expect(corrupt.report().lifetime.llm_calls).toBe(0)

      // A state file below a path that is a plain file cannot be written: the
      // failure is reported and, as before, still reaches the caller.
      const statePath = path.join(tmp, 'blocker', 'usage_stats.json')
      writeFileSync(path.join(tmp, 'blocker'), 'not a directory', 'utf8')
      const blocked = new UsageStatsStore(statePath)
      expect(() =>
        blocked.recordToolCall({ toolName: 'lookup', isError: false, scope: 'main' }),
      ).toThrow('EEXIST')

      // The error text follows the Node version, so it is cut.
      const reported = lines.map((line) =>
        line
          .replace(/^\d\d:\d\d:\d\d \| (\w+)\s+\| \[core\.usageStats\] /, '$1 ')
          .replace(/((?:corrupt|usage_stats)\.json): .*$/, '$1'),
      )
      expect(reported).toEqual([
        `WARNING Failed to read usage stats state ${corruptPath}`,
        `WARNING Failed to persist usage stats state ${statePath}`,
      ])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
      resetLogging()
    }
  })
})
