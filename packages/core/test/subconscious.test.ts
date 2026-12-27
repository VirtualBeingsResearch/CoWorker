import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, FileMemoryStore, InMemoryMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BubbleHandoffMatcher,
  BubbleMiniLoop,
  BubbleStore,
  configureLogging,
  createBubbleMessageRouter,
  createBubbleTools,
  createSystemTools,
  flushLogging,
  InboxWatcher,
  InteractionLogger,
  MarkdownAssetLoader,
  MockLLMProvider,
  readBubbleLog,
  resetLogging,
  ShortTermMemory,
  SubconsciousMode,
  SubconsciousModeLoader,
  SubconsciousScheduler,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  Identity,
  UsageStatsStore,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-subconscious-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('BubbleStore, BubbleMiniLoop, and bubble_* tools', () => {
  it('enforces maxConcurrent, unambiguous participant routing, and timeout resume window', async () => {
    const store = new BubbleStore({ maxConcurrent: 2, timeoutResumeSeconds: 120 })
    const b1 = store.create({ goal: 'g1', forkedContext: [], maxCycles: 5 })
    const b2 = store.create({ goal: 'g2', forkedContext: [], maxCycles: 5 })
    expect(typeof b1).not.toBe('string')
    expect(typeof b2).not.toBe('string')
    if (typeof b1 === 'string' || typeof b2 === 'string') return

    const overflow = store.create({ goal: 'g3', forkedContext: [], maxCycles: 5 })
    expect(typeof overflow).toBe('string')

    b1.participant_id = 'tg:alice'
    b2.participant_id = 'tg:alice'
    b2.conversation_id = 'chat-9'
    expect(store.findActiveForMessage('tg:alice', 'chat-9')?.id).toBe(b2.id)
    expect(store.findActiveForMessage('tg:alice', null)?.id).toBe(b1.id)

    b1.conversation_id = 'chat-9'
    expect(store.findActiveForMessage('tg:alice', 'chat-9')).toBeNull()

    // BubbleMessageRouter routes matching inbound events and skips internal sources
    const inbox = new InboxWatcher()
    inbox.addInterceptor(createBubbleMessageRouter(store))
    inbox.push({ participant_id: 'tg:alice', content: 'from alarm', source: 'alarm' })
    expect(inbox.size).toBe(1)

    b1.conversation_id = 'chat-1'
    inbox.push({
      participant_id: 'tg:alice',
      conversation_id: 'chat-1',
      content: 'hi bubble',
      source: 'telegram',
    })
    expect(inbox.size).toBe(1)
    expect(b1.inbox).toHaveLength(1)

    // Timeout + resume
    b1.status = 'timeout'
    b1.cycles_used = 5
    store.markDone(b1)
    const resumed = store.resume(b1.id, { additionalCycles: 4, maxCyclesCap: 50 })
    expect(typeof resumed).not.toBe('string')
    if (typeof resumed !== 'string') {
      expect(resumed.status).toBe('running')
      expect(resumed.max_cycles).toBe(9)
      expect(resumed.resume_count).toBe(1)
    }

    // Expired resume window rejects
    store.setTimeoutResumeSeconds(0)
    b2.status = 'timeout'
    store.markDone(b2)
    expect(typeof store.resume(b2.id, { additionalCycles: 3, maxCyclesCap: 50 })).toBe('string')
  })

  it('executes bubble_spawn with palaces injection, checkpoint extension, final merge, and log persistence', async () => {
    const tmp = makeTempDir('bubble-tools')
    const palacesDir = path.join(tmp, 'palaces')
    const skillsDir = path.join(tmp, 'skills')
    const logsDir = path.join(tmp, 'logs')
    mkdirSync(path.join(palacesDir, 'ops'), { recursive: true })
    mkdirSync(path.join(skillsDir, 'deploy'), { recursive: true })
    writeFileSync(
      path.join(skillsDir, 'deploy', 'SKILL.md'),
      `---\nname: deploy\ndescription: deploy app\n---\nAlways check healthcheck first.`,
      'utf8',
    )
    writeFileSync(
      path.join(palacesDir, 'ops', 'PALACE.md'),
      `---\nname: ops\ndescription: ops palace\nwhen_to_attach: deployment tasks\ncritical_skills: [deploy]\nmemory_tags: [ops_tag]\n---\nOps runbook notes.`,
      'utf8',
    )

    const memStore = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())
    await memory.write('staging deploy port is 8080', { category: 'fact', tags: ['ops_tag'] })

    let bubbleCallCount = 0
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        bubbleCallCount += 1
        // A fresh bubble has no prompt prefix to reuse, so intercepted tools are
        // hidden from its schema; the bubble tools it does need stay visible.
        expect(req.tools?.some((t) => t.name === 'sleep')).toBe(false)
        expect(req.tools?.some((t) => t.name === 'bubble_done')).toBe(true)
        if (bubbleCallCount === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'c1',
                name: 'bubble_done',
                arguments: { result: 'phase 1 ok', checkpoint: true },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 20, output_tokens: 10 },
            reasoningContent: null,
          }
        }
        return {
          content: '',
          toolCalls: [
            { id: 'c2', name: 'bubble_done', arguments: { result: 'final ops summary' } },
          ],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 30, output_tokens: 15 },
          reasoningContent: null,
        }
      }),
    )

    const shortTerm = new ShortTermMemory(undefined, { maxTokens: 32000 })
    const inbox = new InboxWatcher()
    const store = new BubbleStore({ maxConcurrent: 5, timeoutResumeSeconds: 300 })
    const palacesLoader = new MarkdownAssetLoader(palacesDir, 'PALACE.md')
    const skillsLoader = new MarkdownAssetLoader(skillsDir, 'SKILL.md')
    const identity = new Identity(path.join(tmp, 'identity'))
    const promptBuilder = new SystemPromptBuilder({
      identity,
      skills: skillsLoader,
      palaces: palacesLoader,
      locale: 'zh-CN',
    })
    const state = {
      is_running: true,
      is_sleeping: false,
      paused: false,
      passive_mode: false,
      tick: true,
      idle_sleep_seconds: 30,
      current_provider: 'mock',
      current_model: 'm1',
      cycle_count: 0,
      setup_mode: false,
      restart_requested: false,
    }
    const registry = new ToolRegistry()
    for (const t of [
      ...createSystemTools({ brain, shortTerm, state, inbox, skills: skillsLoader }),
      ...createBubbleTools({
        store,
        shortTerm,
        parentBrain: brain,
        fullRegistry: registry,
        systemPromptBuilder: promptBuilder,
        inbox,
        logsDir,
        palaces: palacesLoader,
        skills: skillsLoader,
        memory,
        handoffMatcher: new BubbleHandoffMatcher(),
      }),
    ]) {
      registry.register(t)
    }

    const spawnOut = await registry.invoke('s1', 'bubble_spawn', {
      goal: 'check deploy ops',
      fresh_start: true,
      palaces: ['ops'],
      max_cycles: 3,
      thinking: false,
    })
    expect(spawnOut.is_error).toBe(false)
    expect(spawnOut.content).toContain('bbl_')

    const bubble = store.listActive()[0] ?? store.listHistory()[0]
    expect(bubble).toBeDefined()
    await bubble!.promise

    expect(bubble!.status).toBe('done')
    expect(bubble!.checkpoint_count).toBe(1)
    expect(bubble!.max_cycles).toBe(6)
    expect(bubble!.result).toBe('final ops summary')

    // Pending inbox has checkpoint + final merge message
    const pending = inbox.getPending()
    expect(pending.some((e) => e.content.includes('phase 1 ok'))).toBe(true)
    expect(pending.some((e) => e.content.includes('final ops summary'))).toBe(true)

    // Log file & palace write-back persisted
    const logFile = path.join(logsDir, 'bubbles', `${bubble!.id}.jsonl`)
    expect(existsSync(logFile)).toBe(true)
    const events = readBubbleLog(logFile)
    expect(events.some((e) => e['type'] === 'palace_injection')).toBe(true)
    expect(events.some((e) => e['__meta__'] === true && e['status'] === 'done')).toBe(true)

    const afterMemories = await memory.list('coworker', 20)
    expect(
      afterMemories.some((m) => m.category === 'experience' && m.content === 'final ops summary'),
    ).toBe(true)
  })

  it('mounts tagged file-backed memories into a palace bubble without search', async () => {
    const tmp = makeTempDir('file-palace')
    const palacesDir = path.join(tmp, 'palaces')
    mkdirSync(path.join(palacesDir, 'ops'), { recursive: true })
    writeFileSync(
      path.join(palacesDir, 'ops', 'PALACE.md'),
      `---\nname: ops\ndescription: ops palace\nwhen_to_attach: deployment tasks\nmemory_tags: [ops_tag]\n---\nOps runbook notes.`,
      'utf8',
    )
    const memory = new MemoryEngine({
      store: new FileMemoryStore(path.join(tmp, 'long_term')),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    await memory.write('staging deploy port is 8080', { category: 'fact', tags: ['ops_tag'] })
    expect(memory.supportsSearch).toBe(false)

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: '',
        toolCalls: [{ id: 'c1', name: 'bubble_done', arguments: { result: 'palace checked' } }],
        stopReason: 'tool_use',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 10, output_tokens: 5 },
        reasoningContent: null,
      })),
    )
    const palaces = new MarkdownAssetLoader(palacesDir, 'PALACE.md')
    const store = new BubbleStore({ maxConcurrent: 5, timeoutResumeSeconds: 300 })
    const registry = new ToolRegistry()
    for (const tool of createBubbleTools({
      store,
      shortTerm: new ShortTermMemory(undefined, { maxTokens: 32000 }),
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'identity')),
        palaces,
        locale: 'zh-CN',
      }),
      inbox: new InboxWatcher(),
      logsDir: path.join(tmp, 'logs'),
      palaces,
      memory,
      handoffMatcher: new BubbleHandoffMatcher(),
    })) {
      registry.register(tool)
    }

    const out = await registry.invoke('p1', 'bubble_spawn', {
      goal: 'check deploy ops',
      fresh_start: true,
      palaces: ['ops'],
      max_cycles: 1,
      thinking: false,
    })
    expect(out.is_error).toBe(false)
    const bubble = store.listActive()[0] ?? store.listHistory()[0]
    expect(bubble).toBeDefined()
    await bubble!.promise
    expect(bubble!.status).toBe('done')

    // The palace mount lists by tag on the file backend, so the tagged memory
    // still reaches the bubble even though there is no search engine.
    expect(
      bubble!.forked_context.some(
        (message) =>
          typeof message.content === 'string' &&
          message.content.includes('staging deploy port is 8080'),
      ),
    ).toBe(true)
    expect(bubble!.palace_injection?.recalled.map((item) => item.content)).toContain(
      'staging deploy port is 8080',
    )
  })
})

describe('SubconsciousModeLoader, SubconsciousScheduler, and background pre_compress', () => {
  it('loads real .coworker/subconscious modes and respects archived exclusion & .en.md localization', () => {
    const repoSubconscious = fileURLToPath(
      new URL('../../../.coworker/subconscious', import.meta.url),
    )
    const loader = new SubconsciousModeLoader(repoSubconscious, 'zh-CN')
    loader.loadAll()
    const names = loader.listNames()
    expect(names).toEqual(
      expect.arrayContaining(['audit', 'explore', 'garden', 'introspect', 'meta', 'summarize']),
    )
    expect(loader.get('summarize')?.pre_compress).toBe(true)
    expect(loader.get('garden')?.trigger).toBe('garden')

    const tmpModes = makeTempDir('modes')
    mkdirSync(path.join(tmpModes, 'custom'), { recursive: true })
    mkdirSync(path.join(tmpModes, 'archived', 'old'), { recursive: true })
    writeFileSync(
      path.join(tmpModes, 'archived', 'old', 'MODE.md'),
      `---\nname: old\ntrigger: periodic\n---\nignored`,
      'utf8',
    )
    writeFileSync(
      path.join(tmpModes, 'custom', 'MODE.md'),
      `---\nname: custom\ntrigger: periodic\nevery_n_cycles: 2\ngoal: 中文目标\n---\n中文身份 {bubble_id}`,
      'utf8',
    )
    writeFileSync(
      path.join(tmpModes, 'custom', 'MODE.en.md'),
      `---\ngoal: English goal\n---\nEnglish identity {bubble_id}`,
      'utf8',
    )
    const customLoader = new SubconsciousModeLoader(tmpModes, 'en')
    customLoader.loadAll()
    expect(customLoader.get('old')).toBeUndefined()
    expect(customLoader.get('custom')?.goal).toBe('English goal')
    expect(customLoader.get('custom')?.body).toContain('English identity')

    // `allow_communicate` keeps only openable targets (the owning runtime
    // line and vetted internal service addresses); anything else is dropped so
    // the wall stays sealed.
    mkdirSync(path.join(tmpModes, 'tuner'), { recursive: true })
    writeFileSync(
      path.join(tmpModes, 'tuner', 'MODE.md'),
      `---\nname: tuner\ntrigger: manual\nallow_communicate:\n  - main\n  - attention:control\n  - weixin:boss\n---\nbody`,
      'utf8',
    )
    customLoader.loadAll()
    expect(customLoader.get('tuner')?.allow_communicate).toEqual(['main', 'attention:control'])
  })

  it('reports a problem in a MODE file once, and again once it changes', () => {
    const tmp = makeTempDir('mode-warning')
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const file = path.join(tmp, 'odd', 'MODE.md')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '---\nname: odd\ntrigger: sometimes\n---\nbody', 'utf8')

    const loader = new SubconsciousModeLoader(tmp)
    loader.loadAll()
    // The loader runs every minute: a problem that stays is not written again.
    loader.loadAll()
    expect(lines).toEqual([
      expect.stringContaining(
        `WARNING  | [core.subconsciousMode] ${tr('log.mode_invalid_trigger', { path: file, value: 'sometimes' })}`,
      ),
    ])
    expect(loader.get('odd')?.trigger).toBe('periodic')

    lines.length = 0
    writeFileSync(file, 'no frontmatter this time', 'utf8')
    loader.loadAll()
    expect(lines).toEqual([
      expect.stringContaining(
        `WARNING  | [core.subconsciousMode] ${tr('assets.asset_frontmatter_missing', { kind: 'MODE', path: file })}`,
      ),
    ])
    expect(loader.get('odd')).toBeUndefined()
  })

  it('opens only the declared vetted service target for a mode bubble and keeps main sealed', async () => {
    const tmp = makeTempDir('subconscious-allow-service')
    const logsDir = path.join(tmp, 'logs')
    const modesDir = path.join(tmp, 'modes')
    mkdirSync(path.join(modesDir, 'tuner'), { recursive: true })
    writeFileSync(
      path.join(modesDir, 'tuner', 'MODE.md'),
      `---\nname: tuner\ntrigger: manual\nmax_cycles: 4\nallow_communicate:\n  - attention:control\n---\nTuner {bubble_id}`,
      'utf8',
    )
    const modeLoader = new SubconsciousModeLoader(modesDir, 'zh-CN')
    modeLoader.loadAll()

    const bubbleStore = new BubbleStore({ maxConcurrent: 5 })
    const ilog = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    const inbox = new InboxWatcher()
    const identity = new Identity(path.join(tmp, 'identity'))
    const promptBuilder = new SystemPromptBuilder({ identity })
    const tools = new ToolRegistry()
    const dispatched: Array<Record<string, unknown>> = []
    tools.register({
      definition: {
        name: 'communicate',
        description: 'communicate',
        parameters: { type: 'object', properties: {} },
      },
      async execute(args) {
        dispatched.push(args)
        return `dispatch:${String(args['participant_id'])}`
      },
    })
    tools.register({
      definition: {
        name: 'bubble_done',
        description: 'done',
        parameters: { type: 'object', properties: { result: { type: 'string' } } },
      },
      async execute() {
        return 'done'
      },
    })

    // The mode bubble may address the opened service; the mainline answers
    // with the wall text naming the opened target and never reaches the
    // inherited communicate tool.
    const wall = tr('subconscious.intercept_communicate_opened', {
      targets: 'attention:control',
    })
    let sawMainRefusal = false
    let sawDispatch = false
    const brain = new Brain('mock', 'm1')
    let callIdx = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        callIdx += 1
        if (!req.tools?.some((t) => t.name === 'bubble_done')) return 'main reply'
        const inMode = req.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes('Tuner '),
        )
        if (!inMode) return 'main ok'
        sawMainRefusal ||= req.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes(wall),
        )
        sawDispatch ||= req.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes('dispatch:attention:control'),
        )
        if (callIdx === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'c_main',
                name: 'communicate',
                arguments: { participant_id: 'main', message: 'may I?' },
              },
              {
                id: 'c_attn',
                name: 'communicate',
                arguments: {
                  participant_id: 'attention:control',
                  extra: { action: 'inspect' },
                },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 8 },
            reasoningContent: null,
          }
        }
        expect(sawMainRefusal).toBe(true)
        expect(sawDispatch).toBe(true)
        return {
          content: '',
          toolCalls: [{ id: 'c_done', name: 'bubble_done', arguments: { result: 'tuned' } }],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 10, output_tokens: 8 },
          reasoningContent: null,
        }
      }),
    )

    const scheduler = new SubconsciousScheduler({
      bubbleStore,
      brain,
      toolRegistry: tools,
      promptBuilder,
      inbox,
      logsDir,
      interactionLog: ilog,
      modeLoader,
    })
    const mode = modeLoader.get('tuner')
    expect(mode?.allow_communicate).toEqual(['attention:control'])
    expect(await scheduler.spawn(mode!, [])).toBe(true)
    const bubbleId = scheduler.getActiveByMode()['tuner']
    expect(bubbleId).toBeTruthy()
    await bubbleStore.get(bubbleId!)!.promise

    expect(dispatched.map((d) => d['participant_id'])).toEqual(['attention:control'])
    expect(sawMainRefusal).toBe(true)
    expect(sawDispatch).toBe(true)
  })

  it('opens only the declared main target for a mode bubble and seals the rest', async () => {
    const tmp = makeTempDir('subconscious-allow-main')
    const logsDir = path.join(tmp, 'logs')
    const modesDir = path.join(tmp, 'modes')
    mkdirSync(path.join(modesDir, 'relay'), { recursive: true })
    writeFileSync(
      path.join(modesDir, 'relay', 'MODE.md'),
      `---\nname: relay\ntrigger: manual\nmax_cycles: 4\nallow_communicate:\n  - main\n---\nRelay {bubble_id}`,
      'utf8',
    )
    const modeLoader = new SubconsciousModeLoader(modesDir, 'zh-CN')
    modeLoader.loadAll()

    const bubbleStore = new BubbleStore({ maxConcurrent: 5 })
    const ilog = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    const inbox = new InboxWatcher()
    const observed: Array<{ participant_id: string; content: string }> = []
    inbox.addObserver((event) => {
      observed.push({ participant_id: event.participant_id, content: String(event.content) })
    })
    const identity = new Identity(path.join(tmp, 'identity'))
    const promptBuilder = new SystemPromptBuilder({ identity })
    const tools = new ToolRegistry()
    const dispatched: Array<Record<string, unknown>> = []
    tools.register({
      definition: {
        name: 'communicate',
        description: 'communicate',
        parameters: { type: 'object', properties: {} },
      },
      async execute(args) {
        dispatched.push(args)
        return `dispatch:${String(args['participant_id'])}`
      },
    })
    tools.register({
      definition: {
        name: 'bubble_done',
        description: 'done',
        parameters: { type: 'object', properties: { result: { type: 'string' } } },
      },
      async execute() {
        return 'done'
      },
    })

    // The mode may report to its owning runtime; the external channel stays
    // sealed and answers with the wall text naming the opened target. Neither
    // call may reach the inherited communicate tool, which owns external
    // dispatch.
    const wall = tr('subconscious.intercept_communicate_opened', { targets: 'main' })
    const reportText = tr('bubble.sent_main', { owner: 'main' })
    let sawWall = false
    let sawReport = false
    const brain = new Brain('mock', 'm1')
    let callIdx = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        callIdx += 1
        if (!req.tools?.some((t) => t.name === 'bubble_done')) return 'main reply'
        const inMode = req.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes('Relay '),
        )
        if (!inMode) return 'main ok'
        sawWall ||= req.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes(wall),
        )
        sawReport ||= req.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes(reportText),
        )
        if (callIdx === 1) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'c_main',
                name: 'communicate',
                arguments: { participant_id: 'main', message: 'mid-run status' },
              },
              {
                id: 'c_ext',
                name: 'communicate',
                arguments: { participant_id: 'weixin:boss', message: 'nope' },
              },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 8 },
            reasoningContent: null,
          }
        }
        expect(sawWall).toBe(true)
        expect(sawReport).toBe(true)
        return {
          content: '',
          toolCalls: [{ id: 'c_done', name: 'bubble_done', arguments: { result: 'reported' } }],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 10, output_tokens: 8 },
          reasoningContent: null,
        }
      }),
    )

    const scheduler = new SubconsciousScheduler({
      bubbleStore,
      brain,
      toolRegistry: tools,
      promptBuilder,
      inbox,
      logsDir,
      interactionLog: ilog,
      modeLoader,
    })
    const mode = modeLoader.get('relay')
    expect(mode?.allow_communicate).toEqual(['main'])
    expect(await scheduler.spawn(mode!, [])).toBe(true)
    const bubbleId = scheduler.getActiveByMode()['relay']
    expect(bubbleId).toBeTruthy()
    await bubbleStore.get(bubbleId!)!.promise

    // The opened owner line reached the runtime inbox; the external target
    // was refused with the wall text and never reached the inherited tool.
    expect(dispatched).toEqual([])
    expect(sawWall).toBe(true)
    expect(sawReport).toBe(true)
    expect(
      observed.some((event) => event.participant_id.startsWith('bubble:') && event.content),
    ).toBe(true)
  })

  it('triggers pre_compress + periodic subconscious silently and saves/loads state', async () => {
    const tmp = makeTempDir('scheduler')
    const logFile = path.join(tmp, 'runtime.log')
    const lines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const logsDir = path.join(tmp, 'logs')
    const modesDir = path.join(tmp, 'subconscious')
    const skillsDir = path.join(tmp, 'skills')
    const statePath = path.join(tmp, 'subconscious_state.json')
    mkdirSync(path.join(modesDir, 'summarize'), { recursive: true })
    mkdirSync(path.join(modesDir, 'meta'), { recursive: true })
    mkdirSync(skillsDir, { recursive: true })
    writeFileSync(path.join(skillsDir, 'dangling.md'), 'stray file', 'utf8')

    writeFileSync(
      path.join(modesDir, 'summarize', 'MODE.md'),
      `---\nname: summarize\ntrigger: manual\npre_compress: true\nevery_n_compressions: 1\npre_compress_context: slice\nmax_cycles: 3\n---\nSummarize {bubble_id}: {goal}`,
      'utf8',
    )
    writeFileSync(
      path.join(modesDir, 'meta', 'MODE.md'),
      `---\nname: meta\ntrigger: periodic\nevery_n_cycles: 1\ninject_telemetry: true\ninject_skill_anomalies: true\nmax_cycles: 3\n---\nMeta {bubble_id}`,
      'utf8',
    )

    const memStore = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())

    const brain = new Brain('mock', 'm1')
    let callIdx = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        callIdx += 1
        // Main loop returns plain reply; subconscious calls bubble_done (and skips intercepted write_file)
        if (
          req.systemPrompt?.includes('主线') ||
          !req.tools?.some((t) => t.name === 'bubble_done')
        ) {
          return 'main reply'
        }
        const inMode = req.messages.some(
          (m) =>
            typeof m.content === 'string' &&
            (m.content.includes('Summarize ') || m.content.includes('Meta ')),
        )
        if (inMode) {
          // Intercepts act on execution only (Python parity): write_file stays visible here.
          expect(req.tools.some((t) => t.name === 'write_file')).toBe(true)
          return {
            content: '',
            toolCalls: [
              { id: `d_${callIdx}`, name: 'bubble_done', arguments: { result: 'silent insight' } },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 8 },
            reasoningContent: null,
          }
        }
        return 'main ok'
      }),
    )

    const modeLoader = new SubconsciousModeLoader(modesDir, 'zh-CN')
    modeLoader.loadAll()
    const bubbleStore = new BubbleStore({ maxConcurrent: 5 })
    const ilog = new InteractionLogger(path.join(logsDir, 'interactions.jsonl'))
    const inbox = new InboxWatcher()
    const identity = new Identity(path.join(tmp, 'identity'))
    const promptBuilder = new SystemPromptBuilder({ identity })
    const tools = new ToolRegistry()
    const taskStore = new TaskStore(':memory:')
    cleanups.push(() => taskStore.close())
    tools.register({
      definition: {
        name: 'write_file',
        description: 'write',
        parameters: { type: 'object', properties: {} },
      },
      async execute() {
        return 'wrote'
      },
    })
    tools.register({
      definition: {
        name: 'bubble_done',
        description: 'done',
        parameters: { type: 'object', properties: { result: { type: 'string' } } },
      },
      async execute() {
        return 'done'
      },
    })

    const scheduler = new SubconsciousScheduler({
      bubbleStore,
      brain,
      toolRegistry: tools,
      promptBuilder,
      inbox,
      logsDir,
      interactionLog: ilog,
      statePath,
      taskStore,
      memory,
      modeLoader,
      skillsDir,
    })

    // Trigger pre_compress + periodic via AgentRuntime
    const runtime = new AgentRuntime({
      brain,
      memory,
      tools,
      systemPromptBuilder: promptBuilder,
      shortTermMaxTokens: 1, // force budget reached after first cycle
      compressRatio: 0.5,
      interactionLog: ilog,
      subconscious: scheduler,
    })
    cleanups.push(() => runtime.close())

    runtime.shortTerm.append({ role: 'user', content: 'older message 1' })
    runtime.shortTerm.append({ role: 'assistant', content: 'older answer 1' })
    runtime.enqueue({ sender_id: 'u1', content: 'hello', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()

    // Wait for background compression & spawned subconscious bubbles
    await new Promise((r) => setTimeout(r, 80))
    for (const b of bubbleStore.listActive()) {
      await b.promise
    }
    await new Promise((r) => setTimeout(r, 30))

    // Subconscious merges silently — does NOT push merge cards into main inbox
    expect(inbox.size).toBe(0)

    const allInteractions = JSON.parse(
      `[${readFileSync(path.join(logsDir, 'interactions.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .join(',')}]`,
    ) as Array<{ type: string; mode?: string }>
    expect(
      allInteractions.some((e) => e.type === 'subconscious_spawned' && e.mode === 'summarize'),
    ).toBe(true)
    expect(
      allInteractions.some((e) => e.type === 'subconscious_spawned' && e.mode === 'meta'),
    ).toBe(true)
    expect(allInteractions.some((e) => e.type === 'subconscious_done')).toBe(true)

    const subBubbleLogDir = path.join(logsDir, 'subconscious', 'bubbles')
    expect(existsSync(subBubbleLogDir)).toBe(true)
    expect(existsSync(statePath)).toBe(true)
    const savedState = JSON.parse(readFileSync(statePath, 'utf8')) as { compression_count: number }
    expect(savedState.compression_count).toBeGreaterThanOrEqual(1)

    // Reloading state restores counters
    const reloaded = new SubconsciousScheduler({
      bubbleStore,
      brain,
      toolRegistry: tools,
      promptBuilder,
      inbox,
      logsDir,
      statePath,
      modeLoader,
    })
    expect(reloaded.getActiveByMode()).toHaveProperty('meta', null)

    // A mode that ran is on the console; why one was skipped is detail for the file.
    await flushLogging()
    resetLogging()
    const onConsole = lines.filter((line) => line.includes('| [core.subconsciousScheduler] '))
    expect(onConsole.some((line) => /Subconscious meta spawned: \S+$/.test(line))).toBe(true)
    expect(onConsole.some((line) => /Subconscious meta done: \S+, status=\w+$/.test(line))).toBe(
      true,
    )
    expect(onConsole.some((line) => line.includes('skipped'))).toBe(false)
    const file = readFileSync(logFile, 'utf8')
    expect(file).toContain(
      'DEBUG    | core.subconsciousScheduler | Subconscious scheduling state restored',
    )

    void BubbleMiniLoop
  })

  it('gives the garden bubble its palace-tagged file memories without search', async () => {
    const tmp = makeTempDir('file-garden')
    const palacesDir = path.join(tmp, 'palaces')
    const modesDir = path.join(tmp, 'subconscious')
    mkdirSync(path.join(palacesDir, 'reef'), { recursive: true })
    mkdirSync(path.join(modesDir, 'garden'), { recursive: true })
    writeFileSync(
      path.join(palacesDir, 'reef', 'PALACE.md'),
      `---\nname: reef\ndescription: reef palace\nwhen_to_attach: reef tasks\nmemory_tags: [reef]\n---\nReef notes.`,
      'utf8',
    )
    writeFileSync(
      path.join(modesDir, 'garden', 'MODE.md'),
      `---\nname: garden\ntrigger: garden\ncontext_builder: garden\nevery_seconds: 1\nuse_threshold: 0\nmin_interval_seconds: 0\nmax_cycles: 1\n---\nGarden {bubble_id}`,
      'utf8',
    )

    const memory = new MemoryEngine({
      store: new FileMemoryStore(path.join(tmp, 'long_term')),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    await memory.write('reef memory: tide tables updated', { category: 'fact', tags: ['reef'] })
    expect(memory.supportsSearch).toBe(false)

    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        requests.push(req)
        return {
          content: '',
          toolCalls: [{ id: 'g1', name: 'bubble_done', arguments: { result: 'gardened' } }],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 5, output_tokens: 3 },
          reasoningContent: null,
        }
      }),
    )
    const store = new BubbleStore({ maxConcurrent: 5 })
    const modeLoader = new SubconsciousModeLoader(modesDir, 'zh-CN')
    modeLoader.loadAll()
    const scheduler = new SubconsciousScheduler({
      bubbleStore: store,
      brain,
      toolRegistry: new ToolRegistry(),
      promptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'identity')),
      }),
      inbox: new InboxWatcher(),
      logsDir: path.join(tmp, 'logs'),
      memory,
      palaces: new MarkdownAssetLoader(palacesDir, 'PALACE.md'),
      modeLoader,
    })

    await scheduler.notifyCycleComplete(1, [])
    const bubble = store.listActive()[0] ?? store.listHistory()[0]
    expect(bubble).toBeDefined()
    await bubble!.promise
    expect(bubble!.mode).toBe('garden')
    expect(requests.length).toBeGreaterThanOrEqual(1)
    expect(
      bubble!.forked_context.some(
        (message) =>
          typeof message.content === 'string' &&
          message.content.includes('reef memory: tide tables updated'),
      ),
    ).toBe(true)
  })

  it('hides intercepted tools for a subconscious mode marked fresh_start', async () => {
    const tmp = makeTempDir('fresh-start')
    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        requests.push(req)
        return {
          content: '',
          toolCalls: [{ id: 'c1', name: 'bubble_done', arguments: { result: 'fresh done' } }],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 3, output_tokens: 2 },
          reasoningContent: null,
        }
      }),
    )
    const tools = new ToolRegistry()
    tools.register({
      definition: {
        name: 'write_file',
        description: 'write',
        parameters: { type: 'object', properties: {} },
      },
      async execute() {
        return 'wrote'
      },
    })
    tools.register({
      definition: {
        name: 'bubble_done',
        description: 'done',
        parameters: { type: 'object', properties: { result: { type: 'string' } } },
      },
      async execute() {
        return 'done'
      },
    })
    const store = new BubbleStore()
    const scheduler = new SubconsciousScheduler({
      bubbleStore: store,
      brain,
      toolRegistry: tools,
      promptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'identity')),
      }),
      inbox: new InboxWatcher(),
      logsDir: path.join(tmp, 'logs'),
      modeLoader: new SubconsciousModeLoader(path.join(tmp, 'missing-modes')),
    })
    const mode = new SubconsciousMode({
      name: 'fresh',
      body: 'Fresh mode {bubble_id}',
      freshStart: true,
      maxCycles: 1,
    })

    expect(await scheduler.spawn(mode, [])).toBe(true)
    const bubble = store.listActive()[0] ?? store.listHistory()[0]
    expect(bubble).toBeDefined()
    expect(bubble!.fresh_start).toBe(true)
    await bubble!.promise

    expect(bubble!.status).toBe('done')
    expect(requests).toHaveLength(1)
    const names = (requests[0]!.tools ?? []).map((tool) => tool.name)
    expect(names).not.toContain('write_file')
    expect(names).toContain('bubble_done')
  })

  it('attributes a real subconscious run to the canonical subconscious scope, not bubble or subconscious:<mode>', async () => {
    const tmp = makeTempDir('usage-scope')
    const logsDir = path.join(tmp, 'logs')
    const skillsDir = path.join(tmp, 'skills')
    mkdirSync(skillsDir, { recursive: true })

    const memStore = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store: memStore, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())

    let modeCalls = 0
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        if (
          !req.messages.some(
            (m) => typeof m.content === 'string' && m.content.includes('Usage Probe'),
          )
        ) {
          return 'main reply'
        }
        modeCalls += 1
        // First cycle runs one ordinary tool, the second ends the bubble.
        if (modeCalls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 't_probe', name: 'probe_tool', arguments: {} }],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 8 },
            reasoningContent: null,
          }
        }
        return {
          content: '',
          toolCalls: [{ id: 't_done', name: 'bubble_done', arguments: { result: 'insight' } }],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 12, output_tokens: 6 },
          reasoningContent: null,
        }
      }),
    )

    const bubbleStore = new BubbleStore({ maxConcurrent: 5 })
    const inbox = new InboxWatcher()
    const identity = new Identity(path.join(tmp, 'identity'))
    const promptBuilder = new SystemPromptBuilder({ identity })
    const tools = new ToolRegistry()
    const usageStats = new UsageStatsStore(':memory:')
    tools.register({
      definition: {
        name: 'probe_tool',
        description: 'probe',
        parameters: { type: 'object', properties: {} },
      },
      async execute() {
        return 'probed'
      },
    })
    tools.register({
      definition: {
        name: 'bubble_done',
        description: 'done',
        parameters: { type: 'object', properties: { result: { type: 'string' } } },
      },
      async execute() {
        return 'done'
      },
    })

    const scheduler = new SubconsciousScheduler({
      bubbleStore,
      brain,
      toolRegistry: tools,
      promptBuilder,
      inbox,
      logsDir,
      statePath: path.join(tmp, 'subconscious_state.json'),
      memory,
      skillsDir,
      usageStats,
    })
    // AgentRuntime owns this subscription in production (`brain.onUsage` →
    // `recordLlmCall`); mirror it so the run's tokens reach the store through
    // the same clone-forwarded events.
    brain.onUsage((evt) => {
      usageStats.recordLlmCall({
        scope: evt.scope,
        provider: evt.provider,
        model: evt.model,
        usage: evt.usage,
        durationMs: evt.durationMs,
      })
    })

    const mode = new SubconsciousMode({
      name: 'usage_probe',
      body: 'Usage Probe {bubble_id}',
      maxCycles: 3,
    })
    expect(await scheduler.spawn(mode, [])).toBe(true)
    for (const bubble of bubbleStore.listActive()) {
      await bubble.promise
    }

    const report = usageStats.report()
    const sub = report.lifetime.by_scope['subconscious']!
    expect(sub.llm_calls).toBeGreaterThanOrEqual(2)
    expect(sub.total_tokens).toBeGreaterThanOrEqual(36)
    expect(sub.tool_calls).toBeGreaterThanOrEqual(1)
    expect(sub.bubble_runs).toBe(1)
    expect(sub.bubble_done).toBe(1)
    // Nothing leaks into the plain bubble scope: the legacy hard-coded route.
    const bubbleScope = report.lifetime.by_scope['bubble']!
    expect(bubbleScope.llm_calls).toBe(0)
    expect(bubbleScope.tool_calls).toBe(0)
    expect(bubbleScope.bubble_runs).toBe(0)
    // No per-mode keys are produced anymore.
    for (const key of Object.keys(report.lifetime.by_scope)) {
      expect(key.startsWith('subconscious:')).toBe(false)
    }
    usageStats.close()
  })
})
