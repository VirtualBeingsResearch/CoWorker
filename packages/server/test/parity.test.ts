import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChannelRegistry,
  createClientTool,
  OpenAIChannel,
  TelegramChannel,
  type TelegramBotLike,
} from '@coworker/channels'
import {
  AgentRuntime,
  AlarmStore,
  Brain,
  CommunicationTokenRegistry,
  createAlarmTools,
  createCommunicateTools,
  createFileTools,
  createPersonaTools,
  createSystemTools,
  createTaskTools,
  Identity,
  loadConfig,
  MarkdownAssetLoader,
  MockLLMProvider,
  OpenAICompatProvider,
  parseToolArguments,
  PersonStore,
  sanitizeMessagesForOpenAI,
  ShortTermMemory,
  splitProviderModel,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  UsageStatsStore,
} from '@coworker/core'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import { createApp } from '../src/app.js'
import { StreamHub } from '../src/streamHub.js'

describe('Python-TS Full Core Loop Parity (P0 + P1 + P2)', () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
    while (dirs.length > 0) {
      const d = dirs.pop()
      if (d) rmSync(d, { recursive: true, force: true })
    }
  })

  it('P0 #6: Brain strips internal fields, preserves reasoning_content & cached/reasoning tokens, flags __parse_error__, and splits multi-slash fallbacks', async () => {
    expect(splitProviderModel('openrouter/anthropic/claude-3.5-sonnet')).toEqual({
      provider: 'openrouter',
      model: 'anthropic/claude-3.5-sonnet',
    })
    expect(parseToolArguments('{broken json')).toMatchObject({
      __parse_error__: expect.any(String),
      __raw_arguments__: '{broken json',
    })

    const sanitized = sanitizeMessagesForOpenAI(
      [
        {
          role: 'user',
          content: 'hi',
          timestamp: '2026-11-25T10:00:00Z',
          source: 'telegram',
          recalled_memory_ids: ['m1'],
        },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'deep thought',
          usage: { input_tokens: 10 },
          stop_reason: 'tool_use',
          duration_ms: 120,
          tool_calls: [
            { id: 'tc1', type: 'function', function: { name: 'breathe', arguments: '{}' } },
          ],
        },
      ],
      'SYS',
    )
    expect(sanitized[0]).toEqual({ role: 'system', content: 'SYS' })
    expect(sanitized[1]).toEqual({ role: 'user', content: 'hi' })
    expect(sanitized[2]).toEqual({
      role: 'assistant',
      content: '',
      reasoning_content: 'deep thought',
      tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'breathe', arguments: '{}' } }],
    })

    let sentBody: Record<string, unknown> = {}
    const provider = new OpenAICompatProvider({
      name: 'deepseek',
      apiKey: 'sk-test',
      baseUrl: 'https://api.example.test/v1',
      defaultModel: 'deepseek-reasoner',
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            model: 'deepseek-reasoner',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: '',
                  reasoning_content: 'chain of thought',
                  tool_calls: [{ id: 'c1', function: { name: 'foo', arguments: '{bad' } }],
                },
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 50,
              prompt_tokens_details: { cached_tokens: 60 },
              completion_tokens_details: { reasoning_tokens: 30 },
            },
          }),
          { status: 200 },
        )
      },
    })

    const res = await provider.complete({
      messages: [
        { role: 'user', content: 'hello', source: 'rest', timestamp: '2026-11-25T00:00:00Z' },
      ],
      thinkingEffort: 'high',
    })
    expect(sentBody['reasoning_effort']).toBe('high')
    expect((sentBody['messages'] as Array<Record<string, unknown>>)[0]).toEqual({
      role: 'user',
      content: 'hello',
    })
    expect(res.reasoningContent).toBe('chain of thought')
    expect(res.usage).toEqual({
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 60,
      reasoning_tokens: 30,
    })
    expect(res.toolCalls[0]?.arguments).toHaveProperty('__parse_error__')
  })

  it('P0 #1 + #2 + #4: Continuous AgentLoop handles /v1/chat/completions via communicate (multi-chunk SSE, 409 busy, client tool) without leaking monologue', async () => {
    const store = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()

    const channels = new ChannelRegistry()
    const openaiChannel = new OpenAIChannel({ timeoutMs: 5_000 })
    channels.register(openaiChannel)

    const tools = new ToolRegistry()
    const brain = new Brain()
    let step = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        step += 1
        const allText = req.messages.map((m) => String(m.content)).join('\n')
        if (allText.includes('USE_CLIENT_TOOL') && step === 1) {
          return {
            content: 'calling client tool',
            toolCalls: [
              {
                id: 'tc-ct-1',
                name: 'call_client_tool',
                arguments: {
                  participant_id: 'openai:api',
                  name: 'get_weather',
                  arguments: { city: 'Beijing' },
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 20, output_tokens: 10 },
            reasoningContent: null,
          }
        }
        if (allText.includes('STREAM_TWO_CHUNKS') && req.messages.at(-1)?.role !== 'tool') {
          return {
            content: 'private thoughts',
            toolCalls: [
              {
                id: 'tc-s1',
                name: 'communicate',
                arguments: { participant_id: 'openai:api', message: 'part-1 ' },
              },
              {
                id: 'tc-s2',
                name: 'communicate',
                arguments: {
                  participant_id: 'openai:api',
                  message: 'part-2',
                  extra: { end_turn: true },
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 30, output_tokens: 15 },
            reasoningContent: null,
          }
        }
        return 'idle private monologue'
      }),
    )

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      idleSleepSeconds: 5,
      passiveMode: true,
    })
    for (const t of [
      ...createCommunicateTools({
        send: (req) => channels.dispatch(req),
        listConnections: () => channels.listConnections(),
      }),
      createClientTool(openaiChannel, () => new Set(tools.definitions().map((d) => d.name))),
    ]) {
      tools.register(t)
    }
    openaiChannel.setInboundHandler((msg) => {
      runtime.enqueue({
        sender_id: msg.participant_id,
        content: msg.content,
        conversation_id: msg.conversation_id,
        source: 'openai',
        attachments: msg.attachments,
      })
    })
    runtime.startLoop()
    cleanups.push(async () => {
      await runtime.stopLoop()
      runtime.close()
      await memory.close()
    })

    const tokens = new CommunicationTokenRegistry({ primaryToken: 'tok-parity-123' })
    const config = loadConfig({ COWORKER_PROFILE: 'desktop' })
    const app = createApp({ config, runtime, tokens, channels, openaiChannel })

    // 1. Client tool dispatch returns finish_reason="tool_calls"
    const ctRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-parity-123' },
      body: JSON.stringify({
        model: 'coworker',
        conversation_id: 'win-ct',
        messages: [{ role: 'user', content: 'USE_CLIENT_TOOL' }],
        tools: [
          { type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } },
        ],
      }),
    })
    expect(ctRes.status).toBe(200)
    const ctJson = (await ctRes.json()) as {
      choices: Array<{
        finish_reason: string
        message: { tool_calls: Array<{ function: { name: string } }> }
      }>
      usage: { prompt_tokens: number; completion_tokens: number }
    }
    expect(ctJson.choices[0]?.finish_reason).toBe('tool_calls')
    expect(ctJson.choices[0]?.message.tool_calls[0]?.function.name).toBe('get_weather')
    expect(ctJson.usage.prompt_tokens).toBeGreaterThan(0)

    // 2. Sending a new user message while awaiting tool results returns 409 conflict
    const busyRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-parity-123' },
      body: JSON.stringify({
        model: 'coworker',
        conversation_id: 'win-ct',
        messages: [{ role: 'user', content: 'overlapping turn' }],
      }),
    })
    expect(busyRes.status).toBe(409)

    // 3. Multi-chunk SSE streams each communicate() delta separately without leaking monologue
    const sseRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-parity-123' },
      body: JSON.stringify({
        model: 'coworker',
        conversation_id: 'win-sse',
        stream: true,
        messages: [{ role: 'user', content: 'STREAM_TWO_CHUNKS' }],
      }),
    })
    expect(sseRes.status).toBe(200)
    const sseText = await sseRes.text()
    expect(sseText).toContain('part-1 ')
    expect(sseText).toContain('part-2')
    expect(sseText).not.toContain('private thoughts')
    expect(sseText).toContain('data: [DONE]')
  })

  it('P0 #3 + #5 + P1 #7: ChannelRegistry filters unsupported capabilities, resolves shorthands, and provides localized channel instructions', async () => {
    const sent: Array<{ chatId: number | string; text: string }> = []
    let handler:
      | ((ctx: {
          chat: { id: number; type?: string }
          from?: { id: number }
          message: { text: string }
        }) => Promise<void> | void)
      | null = null
    const fakeBot: TelegramBotLike = {
      on(_filter, h) {
        handler = h
      },
      api: {
        async sendMessage(chatId, text) {
          sent.push({ chatId, text })
        },
      },
      start() {},
      stop() {},
    }
    const registry = new ChannelRegistry()
    const tg = new TelegramChannel({
      botToken: 'tok',
      instanceId: 'main',
      createBot: () => fakeBot,
    })
    registry.register(tg)
    await registry.startAll(() => {})
    cleanups.push(() => registry.stopAll())
    // Only a chat the Bot has heard from may be written to.
    await handler!({
      chat: { id: 555, type: 'private' },
      from: { id: 555 },
      message: { text: 'hi' },
    })

    // Dynamic localized channel instructions
    const instructions = registry.agentInstructions()
    expect(instructions.length).toBe(1)
    expect(instructions[0]).toContain('tg:')

    // Passing unsupported `extra` to Telegram omits it and appends localized notice
    const res = await registry.dispatch({
      participant_id: 'tg:main:555',
      message: 'hello',
      extra: { unsupported_flag: true },
    })
    expect(sent).toEqual([{ chatId: '555', text: 'hello' }])
    expect(res).toContain('extra')
  })

  it('P1 #9 + P2 #10/#11/#12: Admin /identity refreshes prompt, /usage persists in JSON, /pause pauses runtime, pins/cleanup/alarms/tasks/persona/file tools work', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-parity-'))
    dirs.push(tmp)

    // P2 #10: cleanupIncompleteToolCalls removes dangling assistant[tool_calls] on reload
    const stPath = path.join(tmp, 'short_term_snapshot.json')
    const st1 = new ShortTermMemory(stPath)
    st1.append({ role: 'user', content: 'hi' })
    st1.append({
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'dangling-1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
      ],
    })
    st1.close()

    const st2 = new ShortTermMemory(stPath)
    expect(st2.cleanupIncompleteToolCalls()).toBe(1)
    expect(st2.all()).toHaveLength(1)
    st2.close()

    // Setup full runtime with Identity, SystemPromptBuilder, UsageStatsStore, AlarmStore, TaskStore, PersonStore
    const config = loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: tmp })
    const memStore = new SqliteMemoryStore(':memory:')
    const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
    await memory.init()

    const identity = new Identity(path.join(tmp, 'identity'))
    identity.update({ name: 'Alpha', personality: 'Calm helper' })
    const skillsDir = path.join(tmp, '.coworker', 'skills', 'demo')
    mkdirSync(skillsDir, { recursive: true })
    writeFileSync(
      path.join(skillsDir, 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill\n---\nSkill body here',
      'utf8',
    )
    const skillsLoader = new MarkdownAssetLoader(path.join(tmp, '.coworker', 'skills'), 'SKILL.md')
    const promptBuilder = new SystemPromptBuilder({ identity, skills: skillsLoader })

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))

    const alarms = new AlarmStore(':memory:')
    const tasks = new TaskStore(':memory:')
    const persons = new PersonStore(path.join(tmp, 'persons.json'))
    const usageStats = new UsageStatsStore(path.join(tmp, 'usage_stats.json'))
    const tools = new ToolRegistry()

    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      systemPromptBuilder: promptBuilder,
      identityName: identity.name,
      alarms,
      tasks,
      persons,
      usageStats,
    })
    cleanups.push(async () => {
      alarms.close()
      tasks.close()
      usageStats.close()
      runtime.close()
      await memory.close()
    })

    for (const t of [
      ...createFileTools(tmp),
      ...createAlarmTools(alarms),
      ...createTaskTools(tasks),
      ...createPersonaTools(persons),
      ...createSystemTools({
        brain,
        shortTerm: runtime.shortTerm,
        state: runtime.state,
        inbox: runtime.inboxWatcher,
        skills: skillsLoader,
      }),
    ]) {
      tools.register(t)
    }

    // Persona card injection
    await tools.invoke('p1', 'persona', {
      action: 'bind',
      participant_id: 'tg:default:77',
      name: 'Alice',
      note: 'Prefers concise answers',
    })
    runtime.enqueue({
      sender_id: 'tg:default:77',
      content: 'hi',
      conversation_id: null,
      source: 'telegram',
    })
    await runtime.stepOnce()
    expect(
      runtime.shortTerm
        .all()
        .some((m) => m.source === 'persona' && String(m.content).includes('Alice')),
    ).toBe(true)

    // Task tools + pinned context + get_skill + breathe + find_files + grep_files
    const tc = await tools.invoke('t1', 'task_create', {
      description: 'Finish parity',
      details: 'All 12 items',
    })
    expect(tc.is_error).toBe(false)
    const tl = await tools.invoke('t2', 'task_list', {})
    expect(tl.content).toContain('Finish parity')

    const pinRes = await tools.invoke('pin1', 'manage_pinned_context', {
      action: 'pin',
      pin_id: 'note1',
      label: 'Key Fact',
      content: 'Always verify',
    })
    expect(pinRes.is_error).toBe(false)
    expect(runtime.shortTerm.reinjectMissingPins()).toHaveLength(1)

    const skillRes = await tools.invoke('sk1', 'get_skill', { name: 'demo' })
    expect(skillRes.content).toBe('Skill body here')

    const brRes = await tools.invoke('br1', 'breathe', {})
    expect(brRes.content).toBe(tr('tool_result.common.breathe'))

    const ffRes = await tools.invoke('ff1', 'find_files', { pattern: 'SKILL.md' })
    expect(ffRes.content).toContain('SKILL.md')
    const gfRes = await tools.invoke('gf1', 'grep_files', { pattern: 'Skill body' })
    expect(gfRes.content).toContain('Skill body here')

    // Due alarms push into inboxWatcher
    alarms.set(new Date(Date.now() - 1000), 'Wake up now')
    expect(runtime.checkDueAlarms()).toBe(1)
    expect(runtime.inboxWatcher.size).toBe(1)

    // Admin routes: /identity updates Identity + refreshes SystemPromptBuilder, /pause pauses runtime, /usage reads SQLite, /content/skills matches workspace
    const tokens = new CommunicationTokenRegistry()
    const app = createApp({
      config,
      runtime,
      tokens,
      streamHub: new StreamHub(),
      alarms,
      workspaceRoot: tmp,
      adminToken: 'parity-admin-token',
    })
    // The admin API requires the configured administrator token.
    const adminRequest = (p: string, init?: RequestInit) =>
      app.request(p, {
        ...init,
        headers: {
          'content-type': 'application/json',
          ...((init?.headers as Record<string, string> | undefined) ?? {}),
          authorization: 'Bearer parity-admin-token',
        },
      })

    const putId = await adminRequest('/api/admin/identity', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Beta', personality: 'Sharp engineer' }),
    })
    expect(putId.status).toBe(200)
    expect(runtime.identity.name).toBe('Beta')
    const promptRes = await adminRequest('/api/admin/system-prompt')
    const promptJson = (await promptRes.json()) as { rendered: string }
    expect(promptJson.rendered).toContain('Beta')
    expect(promptJson.rendered).toContain('Sharp engineer')

    const pauseRes = await adminRequest('/api/admin/pause', { method: 'POST' })
    expect(pauseRes.status).toBe(200)
    expect(runtime.state.paused).toBe(true)
    const resumeRes = await adminRequest('/api/admin/resume', { method: 'POST' })
    expect(resumeRes.status).toBe(200)
    expect(runtime.state.paused).toBe(false)

    const usageRes = await adminRequest('/api/admin/usage')
    const usageJson = (await usageRes.json()) as { today: { llm_calls: number } }
    expect(usageJson.today.llm_calls).toBeGreaterThanOrEqual(1)

    const contentRes = await adminRequest('/api/admin/content/skills')
    const contentJson = (await contentRes.json()) as { items: Array<{ name: string }> }
    expect(contentJson.items.map((i) => i.name)).toContain('demo')
  })
})
