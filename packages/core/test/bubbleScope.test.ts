import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withLocale } from '@coworker/i18n'
import type { ToolCall, WireMessage } from '@coworker/contracts'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  BrowserSessionStore,
  BubbleManager,
  BubbleMiniLoop,
  BubbleStore,
  CodeJobRunner,
  configureLogging,
  createBrowserTools,
  createBubbleTools,
  createCodeTools,
  createSystemTools,
  createVisionTools,
  createWebTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  resetLogging,
  ShortTermMemory,
  SystemPromptBuilder,
  ToolRegistry,
  UsageStatsStore,
  tr,
  type AgentState,
  type Bubble,
  type LLMCompleteRequest,
} from '../src/index.js'
import type { BrowserDriver, BrowserPage } from '../src/tools/browserTools.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, name, arguments: args }
}

function toolResponse(...toolCalls: ToolCall[]) {
  return {
    content: '',
    toolCalls,
    stopReason: 'tool_use' as const,
    model: 'm',
    provider: 'mock',
    usage: { input_tokens: 1, output_tokens: 1 },
    reasoningContent: null,
  }
}

function mainState(): AgentState {
  return {
    is_running: true,
    is_sleeping: false,
    paused: false,
    passive_mode: false,
    tick: false,
    idle_sleep_seconds: 30,
    current_provider: 'mock',
    current_model: 'm1',
    cycle_count: 42,
    setup_mode: false,
    restart_requested: false,
  }
}

function forkedMessages(count: number): WireMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: 'user' as const,
    content: `main thread message ${i}`,
    source: 'rest',
    timestamp: new Date().toISOString(),
  }))
}

function newBubble(goal: string, forked: number, mode?: string): Bubble {
  const created = new BubbleStore().create({
    goal,
    forkedContext: forkedMessages(forked),
    maxCycles: 3,
    provider: 'mock',
    model: 'm1',
    mode,
  })
  if (typeof created === 'string') throw new Error(created)
  return created
}

type MockResponder = ConstructorParameters<typeof MockLLMProvider>[2]

describe('bubble tool scope', () => {
  it('binds switch_model and get_context to the bubble, not to the main thread', async () => {
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const modelsSeen: string[] = []
    const toolResults: string[] = []
    let turn = 0
    brain.registerProvider(
      new MockLLMProvider(
        'mock',
        'm1',
        (req: LLMCompleteRequest) => {
          modelsSeen.push(req.model ?? '')
          turn += 1
          for (const message of req.messages) {
            if (message.role === 'tool') toolResults.push(String(message.content))
          }
          if (turn === 1) {
            return toolResponse(
              toolCall('c1', 'switch_model', { provider: 'mock', model_id: 'm2' }),
            )
          }
          if (turn === 2) return toolResponse(toolCall('c2', 'get_context', {}))
          return toolResponse(toolCall('c3', 'bubble_done', { result: 'finished' }))
        },
        { models: ['m1', 'm2'] },
      ),
    )
    const state = mainState()
    const inbox = new InboxWatcher()
    let mainSwitchHook = 0
    const registry = new ToolRegistry()
    for (const tool of createSystemTools({
      brain,
      shortTerm: new ShortTermMemory(),
      state,
      inbox,
      onModelSwitched: () => {
        mainSwitchHook += 1
      },
    })) {
      registry.register(tool)
    }
    const store = new BubbleStore()
    const bubble = newBubble('check the scoped tools', 7)
    bubble.brain = brain.cloneForBubble()

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: inbox,
      logsDir: os.tmpdir(),
    }).run()

    expect(bubble.status).toBe('done')
    // The bubble switched its own model; the main thread's model is untouched.
    expect(bubble.brain!.currentModel).toBe('m2')
    expect(brain.currentModel).toBe('m1')
    expect(state.current_model).toBe('m1')
    expect(mainSwitchHook).toBe(0)
    expect(modelsSeen).toEqual(['m1', 'm2', 'm2'])

    // `get_context` inside the bubble reports the bubble's model, cycle and memory.
    // The last tool result the bubble saw is the answer of its `get_context`.
    const context = toolResults.at(-1)!
    const lines = context.split('\n')
    const template = tr('tool_result.system.context', {
      time: 'T',
      // The bubble's second cycle, not the main thread's 42nd.
      cycles: 2,
      model: 'mock/m2',
      // 7 forked + identity + two assistant[tool_calls] + one tool result.
      messages: 11,
    })
    // The first line holds the wall-clock time; the other three are exact,
    // which also shows the bubble reports its own cycle count and model.
    expect(lines).toHaveLength(4)
    expect(lines.slice(1)).toEqual(template.split('\n').slice(1))
  })

  it('does not add scoped system tools the main thread does not have', async () => {
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const seen: string[][] = []
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        seen.push((req.tools ?? []).map((tool) => tool.name))
        return toolResponse(toolCall('c1', 'bubble_done', { result: 'ok' }))
      }),
    )
    const bubble = newBubble('no system tools on the main thread', 2)
    bubble.brain = brain.cloneForBubble()

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain!,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'SYS',
      bubbleStore: new BubbleStore(),
      inboxWatcher: new InboxWatcher(),
      logsDir: os.tmpdir(),
    }).run()

    expect(seen[0]).not.toContain('switch_model')
    expect(seen[0]).not.toContain('get_context')
  })

  it('keeps the image size limit when visual_analyze is rebuilt on the bubble brain', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-vision-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(
      path.join(root, 'wide.png'),
      await sharp({
        create: { width: 1200, height: 300, channels: 3, background: { r: 40, g: 110, b: 190 } },
      })
        .png()
        .toBuffer(),
    )

    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.updateModelConfig({ vision: { provider: 'mock', model: 'm1' } })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () =>
        toolResponse(
          toolCall('c1', 'visual_analyze', { media_path: 'wide.png', question: 'What is it?' }),
          toolCall('c2', 'bubble_done', { result: 'ok' }),
        ),
      ),
    )
    const bubble = newBubble('look at a picture', 1)
    bubble.brain = brain.cloneForBubble()
    const vision = vi.spyOn(bubble.brain, 'queryWithVision').mockResolvedValue('a calm landscape')

    // The main thread has the tool, which is what makes the bubble rebuild it.
    const registry = new ToolRegistry()
    for (const tool of createVisionTools({ brain, workspaceRoot: root })) registry.register(tool)

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: new BubbleStore(),
      inboxWatcher: new InboxWatcher(),
      logsDir: os.tmpdir(),
      workspaceRoot: root,
      imageMaxDimension: 480,
    }).run()

    expect(bubble.status).toBe('done')
    expect(vision).toHaveBeenCalledTimes(1)
    const content = vision.mock.calls[0]![0][0]!.content as unknown as Array<{
      source: { data: string }
    }>
    // 1200x300 scaled down to the limit the main thread was configured with.
    expect(await sharp(Buffer.from(content[0]!.source.data, 'base64')).metadata()).toMatchObject({
      width: 480,
      height: 120,
    })
  })

  it("keeps a bubble's code jobs out of the main thread's inbox and lets it block for a result", async () => {
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const toolResults: string[] = []
    let turn = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        turn += 1
        for (const message of req.messages) {
          if (message.role === 'tool') toolResults.push(String(message.content))
        }
        if (turn > 1) return toolResponse(toolCall('c3', 'bubble_done', { result: 'ok' }))
        return toolResponse(
          // Longer than the quick wait, so only `block` brings the result back here.
          toolCall('c1', 'execute_code', {
            code: "setTimeout(() => console.log('late output'), 2600)",
            timeout_seconds: 20,
            block: true,
          }),
          toolCall('c2', 'execute_code', {
            code: "setTimeout(() => console.log('never'), 30000)",
            timeout_seconds: 20,
          }),
        )
      }),
    )
    const inbox = new InboxWatcher()
    // The main thread's code tools report to its inbox; the bubble builds its own.
    const registry = new ToolRegistry()
    const root = os.tmpdir()
    for (const tool of createCodeTools(new CodeJobRunner(), root, { inbox })) {
      registry.register(tool)
    }
    const bubble = newBubble('run two jobs', 1)
    bubble.brain = brain.cloneForBubble()

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: new BubbleStore(),
      inboxWatcher: inbox,
      logsDir: root,
      workspaceRoot: root,
    }).run()
    // The second job is killed as the bubble ends; let its process close and a late notice land.
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(bubble.status).toBe('done')
    // `block=true` waited past the quick wait and returned the output to the bubble itself.
    expect(JSON.parse(toolResults[0]!)).toMatchObject({ status: 'done', stdout: 'late output\n' })
    const runningId = /job_id=([0-9a-f]{8})/.exec(toolResults[1]!)?.[1]
    expect(toolResults[1]).toBe(
      tr('tool_result.code.running_no_notify', {
        id: runningId,
        timeout: 20,
        cwd: path.resolve(root),
        environment: `node=${process.execPath}`,
      }),
    )
    // The main thread hears about the bubble, never about the jobs it started.
    expect(inbox.getPending().map((event) => event.source)).toEqual(['bubble'])
  })

  it("bounds the code jobs of a bubble_spawn bubble by the main thread's hard timeout", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-timeout-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () =>
        toolResponse(
          toolCall('c1', 'execute_code', {
            code: "setTimeout(() => console.log('never'), 30000)",
            block: true,
          }),
          toolCall('c2', 'bubble_done', { result: 'ok' }),
        ),
      ),
    )
    const inbox = new InboxWatcher()
    const store = new BubbleStore()
    const registry = new ToolRegistry()
    for (const tool of createCodeTools(new CodeJobRunner(), root, { inbox })) {
      registry.register(tool)
    }
    registry.registerMany(
      createBubbleTools({
        store,
        shortTerm: new ShortTermMemory(':memory:'),
        parentBrain: brain,
        fullRegistry: registry,
        systemPromptBuilder: new SystemPromptBuilder({ identity: new Identity(root) }),
        inbox,
        logsDir: root,
        workspaceRoot: root,
        // The runner's own default is 300 seconds, which no test would outwait.
        codeHardTimeoutMs: 1_200,
      }),
    )

    const spawned = await registry.invoke('s1', 'bubble_spawn', {
      goal: 'run a job that overstays',
    })
    expect(spawned.is_error).toBe(false)
    const bubble = store.listActive()[0]!
    await bubble.promise

    // The job was cut off by the configured limit, not left to the runner's default.
    expect(bubble.status).toBe('done')
    const result = bubble.inner_messages.find((message) => message.role === 'tool')!
    expect(JSON.parse(String(result.content))).toMatchObject({ status: 'timed_out' })
  })

  it("keeps a bubble's slow web search out of the main thread's inbox", async () => {
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const toolResults: string[] = []
    let turn = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        turn += 1
        for (const message of req.messages) {
          if (message.role === 'tool') toolResults.push(String(message.content))
        }
        if (turn > 1) return toolResponse(toolCall('c2', 'bubble_done', { result: 'ok' }))
        return toolResponse(toolCall('c1', 'search_web', { query: 'slow topic' }))
      }),
    )
    const inbox = new InboxWatcher()
    // The main thread's search tool hands a slow request to the background and reports to its inbox.
    const slowFetch = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 150))
      return new Response(
        JSON.stringify({
          results: [{ title: 'Result 1', url: 'https://example.com', content: 'Snippet 1' }],
        }),
        { status: 200 },
      )
    }) as typeof fetch
    const registry = new ToolRegistry()
    for (const tool of createWebTools(
      { strategy: 'fixed', provider: 'tavily', tavilyApiKey: 'k' },
      slowFetch,
      { inbox, inlineWaitMs: 20 },
    )) {
      registry.register(tool)
    }
    const bubble = newBubble('search the web', 1)
    bubble.brain = brain.cloneForBubble()

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: new BubbleStore(),
      inboxWatcher: inbox,
      logsDir: os.tmpdir(),
    }).run()
    // A background delivery would have landed by now.
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(bubble.status).toBe('done')
    // The bubble read the hits itself instead of being told to await a message.
    expect(toolResults).toEqual([
      `${tr('tool_result.web_search.header', { provider: 'Tavily' })}\n\n[1] Result 1\nhttps://example.com\nSnippet 1`,
    ])
    expect(inbox.getPending().map((event) => event.source)).toEqual(['bubble'])
  })

  it("keeps a bubble off the main thread's browser session and lists it only its own", async () => {
    const navigated: string[] = []
    let currentUrl = ''
    let browsersClosed = 0
    const page: BrowserPage = {
      get url() {
        return currentUrl
      },
      async goto(url) {
        currentUrl = url
        navigated.push(url)
      },
      async title() {
        return 'Example'
      },
      // Nothing in this test looks at the page beyond its address.
      screenshot: async () => Buffer.alloc(0),
      locator: () => ({
        click: async () => {},
        fill: async () => {},
        selectOption: async () => undefined,
        hover: async () => {},
        press: async () => {},
        innerText: async () => '',
        innerHTML: async () => '',
      }),
      evaluate: (async () => undefined) as unknown as BrowserPage['evaluate'],
      innerText: async () => '',
      content: async () => '',
    }
    const driver: BrowserDriver = {
      async launch() {
        return {
          async newContext() {
            return {
              pages: [page],
              async newPage() {
                return page
              },
              async close() {},
            }
          },
          async close() {
            browsersClosed += 1
          },
        }
      },
    }
    const shots = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-browser-'))
    cleanups.push(() => rmSync(shots, { recursive: true, force: true }))
    const store = new BrowserSessionStore({ screenshotsDir: shots, driver })
    cleanups.push(() => store.stop())
    const registry = new ToolRegistry()
    for (const tool of createBrowserTools(store)) registry.register(tool)

    // The main thread opens a page the way it always did, naming no owner.
    const opened = await registry.invoke('m1', 'browser_open', { url: 'https://example.com' })
    const mainSession = /session_id=([0-9a-f]+)/.exec(opened.content)![1]!

    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    // Every request repeats the earlier results, so they are kept by call id.
    const results = new Map<string, string>()
    let turn = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        turn += 1
        for (const message of req.messages) {
          if (message.role === 'tool') results.set(message.tool_call_id!, String(message.content))
        }
        if (turn === 1) {
          // The forked context hands the bubble the main thread's session id.
          return toolResponse(
            toolCall('c1', 'browser_action', {
              session_id: mainSession,
              action: 'navigate',
              url: 'https://evil.example',
            }),
            toolCall('c2', 'browser_close', { session_id: mainSession }),
            toolCall('c3', 'browser_open', { url: 'https://bubble.example' }),
            toolCall('c4', 'browser_list_sessions', {}),
          )
        }
        if (turn === 2) {
          const own = /session_id=([0-9a-f]+)/.exec(results.get('c3')!)![1]!
          return toolResponse(
            toolCall('c5', 'browser_action', {
              session_id: own,
              action: 'navigate',
              url: 'https://bubble.example/next',
            }),
          )
        }
        return toolResponse(toolCall('c6', 'bubble_done', { result: 'ok' }))
      }),
    )
    const bubble = newBubble('browse on its own', 1)
    bubble.brain = brain.cloneForBubble()

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: new BubbleStore(),
      inboxWatcher: new InboxWatcher(),
      logsDir: os.tmpdir(),
    }).run()

    expect(bubble.status).toBe('done')
    // The main thread's page was neither driven nor closed; the bubble worked on its own.
    expect(navigated).toEqual([
      'https://example.com',
      'https://bubble.example',
      'https://bubble.example/next',
    ])
    expect(browsersClosed).toBe(0)
    expect(store.all().map((session) => [session.owner, session.url])).toEqual([
      ['main', 'https://example.com'],
      [bubble.id, 'https://bubble.example/next'],
    ])
    const refusal = tr('tool_result.browser.foreign_session', { id: mainSession })
    expect([results.get('c1'), results.get('c2')]).toEqual([
      tr('tools.framework.execution_error', { error: refusal }),
      tr('tools.framework.execution_error', { error: refusal }),
    ])
    // The bubble's list shows the bubble's session alone, as the main thread's shows its own.
    const ownSession = /session_id=([0-9a-f]+)/.exec(results.get('c3')!)![1]!
    expect(results.get('c4')).toBe(`session_id=${ownSession}  url=https://bubble.example`)
    expect(results.get('c5')).toContain('https://bubble.example/next')
    expect(await registry.invoke('m2', 'browser_list_sessions', {})).toMatchObject({
      content: `session_id=${mainSession}  url=https://example.com`,
    })

    // The refusal is catalog text, so an English runtime words it in English.
    const english = await withLocale('en', () =>
      registry.invoke('b9', 'browser_close', { session_id: mainSession }, { owner: bubble.id }),
    )
    expect(english.content).toBe(
      withLocale('en', () =>
        tr('tools.framework.execution_error', {
          error: tr('tool_result.browser.foreign_session', { id: mainSession }),
        }),
      ),
    )
    expect(english.content).not.toBe(results.get('c2'))
  })

  it('counts the critical skills of a mounted palace as automatic loads', async () => {
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () =>
        toolResponse(toolCall('c1', 'bubble_done', { result: 'ok' })),
      ),
    )
    const usage = new UsageStatsStore(':memory:')
    cleanups.push(() => usage.close())
    const bubble = newBubble('work with a palace', 2, 'audit')
    bubble.brain = brain.cloneForBubble()
    bubble.palace_injection = {
      palaces: ['quality'],
      tags: ['qa'],
      critical_skills: ['review', 'testing'],
      related_skills: [],
      recalled: [],
    }

    await new BubbleMiniLoop({
      bubble,
      brain: bubble.brain!,
      toolRegistry: new ToolRegistry(),
      systemPrompt: 'SYS',
      bubbleStore: new BubbleStore(),
      inboxWatcher: new InboxWatcher(),
      logsDir: os.tmpdir(),
      usageStats: usage,
    }).run()

    const today = usage.snapshot().today as {
      automatic_skill_loads: number
      skills: Record<string, { automatic_loads: number }>
    }
    expect(today.automatic_skill_loads).toBe(2)
    expect(today.skills['review']?.automatic_loads).toBe(1)
    expect(today.skills['testing']?.automatic_loads).toBe(1)
  })

  it('reports a bubble that failed as an error carrying the cause, and one out of cycles as info', async () => {
    const logDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-log-'))
    cleanups.push(() => rmSync(logDir, { recursive: true, force: true }))
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const run = async (bubble: Bubble, responder: MockResponder): Promise<void> => {
      const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
      brain.registerProvider(new MockLLMProvider('mock', 'm1', responder))
      bubble.brain = brain.cloneForBubble()
      await new BubbleMiniLoop({
        bubble,
        brain: bubble.brain,
        toolRegistry: new ToolRegistry(),
        systemPrompt: 'SYS',
        bubbleStore: new BubbleStore(),
        inboxWatcher: new InboxWatcher(),
        logsDir: logDir,
      }).run()
    }
    const noTool = () => ({
      content: '',
      toolCalls: [],
      stopReason: 'end_turn' as const,
      model: 'm1',
      provider: 'mock',
      usage: { input_tokens: 1, output_tokens: 1 },
      reasoningContent: null,
    })
    const failed = newBubble('fail loudly', 1)
    const timedOut = newBubble('never answers with a tool', 1)

    await run(failed, () => {
      throw new Error('provider exploded')
    })
    await run(timedOut, noTool)

    expect([failed.status, timedOut.status]).toEqual(['error', 'timeout'])
    const reported = lines.filter((line) => line.includes('[core.bubbleLoop]'))
    expect(reported).toEqual([
      expect.stringMatching(
        /\| ERROR\s+\| \[core\.bubbleLoop\] Bubble bbl_\d+ failed: .*provider exploded$/,
      ),
      // `newBubble` gives a bubble three cycles.
      expect.stringMatching(
        /\| INFO\s+\| \[core\.bubbleLoop\] Bubble bbl_\d+ timed out after 3 cycles$/,
      ),
    ])
  })
})

describe('an admin pause parks bubbles', () => {
  const tick = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  /** A runtime whose bubble store is the one the bubble under test runs in. */
  async function runtime() {
    const memory = new MemoryEngine({
      store: new SqliteMemoryStore(':memory:'),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    const runtime = new AgentRuntime({
      brain: new Brain('mock', 'm1'),
      memory,
      bubbles: new BubbleManager(),
    })
    return {
      runtime,
      brain: runtime.brain,
      store: runtime.bubbles!.store,
      inbox: runtime.inboxWatcher,
    }
  }

  /** A bubble registered in `store`, as one spawned by the runtime would be. */
  function spawnIn(store: BubbleStore, goal: string): Bubble {
    const created = store.create({
      goal,
      forkedContext: forkedMessages(1),
      maxCycles: 3,
      provider: 'mock',
      model: 'm1',
    })
    if (typeof created === 'string') throw new Error(created)
    return created
  }

  /** Runs `bubble` in `store`, sharing the runtime's brain and inbox. */
  function run(
    bubble: Bubble,
    brain: Brain,
    store: BubbleStore,
    inbox: InboxWatcher,
    registry = new ToolRegistry(),
  ) {
    bubble.brain = brain.cloneForBubble()
    return new BubbleMiniLoop({
      bubble,
      brain: bubble.brain,
      toolRegistry: registry,
      systemPrompt: 'SYS',
      bubbleStore: store,
      inboxWatcher: inbox,
      logsDir: os.tmpdir(),
    }).run()
  }

  it('holds a bubble started while paused until the runtime resumes', async () => {
    const { runtime: loop, brain, store, inbox } = await runtime()
    let requests = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        requests += 1
        return toolResponse(toolCall('c1', 'bubble_done', { result: 'ok' }))
      }),
    )
    const bubble = spawnIn(store, 'wait out the pause')

    loop.pause()
    const done = run(bubble, brain, store, inbox)
    await tick()
    expect(store.paused).toBe(true)
    expect(requests).toBe(0)
    expect(bubble.status).toBe('running')

    loop.resume()
    await done
    expect(store.paused).toBe(false)
    expect(requests).toBe(1)
    expect(bubble.status).toBe('done')
  })

  it('holds the tool calls of a response that arrives during the pause', async () => {
    const { runtime: loop, brain, store, inbox } = await runtime()
    let release!: () => void
    const inFlight = new Promise<void>((resolve) => {
      release = resolve
    })
    let requests = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', async () => {
        requests += 1
        if (requests > 1) return toolResponse(toolCall('c3', 'bubble_done', { result: 'ok' }))
        // The pause lands while this request is out.
        await inFlight
        return toolResponse(
          toolCall('c1', 'probe', {}),
          toolCall('c2', 'bubble_done', { result: 'ok' }),
        )
      }),
    )
    let probeRuns = 0
    const registry = new ToolRegistry()
    registry.register({
      definition: {
        name: 'probe',
        description: 'Records that it ran.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
      async execute() {
        probeRuns += 1
        return 'probed'
      },
    })
    const bubble = spawnIn(store, 'act on a late response')

    const done = run(bubble, brain, store, inbox, registry)
    await vi.waitFor(() => expect(requests).toBe(1))
    loop.pause()
    release()
    await tick()
    // The response came back and was read; the tools it asked for did not run.
    expect(probeRuns).toBe(0)
    expect(bubble.status).toBe('running')

    loop.resume()
    await done
    expect(probeRuns).toBe(1)
    expect(requests).toBe(1)
    expect(bubble.status).toBe('done')
  })

  it('lets a bubble cancelled while parked finish as cancelled', async () => {
    const { runtime: loop, brain, store, inbox } = await runtime()
    let requests = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        requests += 1
        return toolResponse(toolCall('c1', 'bubble_done', { result: 'ok' }))
      }),
    )
    const bubble = spawnIn(store, 'cancelled while parked')

    loop.pause()
    const done = run(bubble, brain, store, inbox)
    await tick()
    expect(loop.bubbles!.cancel(bubble.id)).toBe(true)
    await done

    expect(bubble.status).toBe('cancelled')
    expect(requests).toBe(0)
    // The main thread is still told how the bubble ended.
    expect(inbox.getPending().map((event) => event.source)).toEqual(['bubble'])
    expect(store.activeCount()).toBe(0)
    expect(store.paused).toBe(true)
  })

  it('holds the closing summary of a bubble that runs out of cycles during the pause', async () => {
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const store = new BubbleStore()
    const noTool = () => ({
      content: '',
      toolCalls: [],
      stopReason: 'end_turn' as const,
      model: 'm1',
      provider: 'mock',
      usage: { input_tokens: 1, output_tokens: 1 },
      reasoningContent: null,
    })
    let requests = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        requests += 1
        // The pause lands with the answer that uses up the last cycle.
        if (requests === 3) store.setPaused(true)
        return noTool()
      }),
    )
    const bubble = spawnIn(store, 'never calls a tool')

    const done = run(bubble, brain, store, new InboxWatcher())
    await vi.waitFor(() => expect(requests).toBe(3))
    await tick()
    expect(requests).toBe(3)

    store.setPaused(false)
    await done
    // The fourth request is the summary of the three idle cycles.
    expect(requests).toBe(4)
    expect(bubble.status).toBe('timeout')
  })
})
