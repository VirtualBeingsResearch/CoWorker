import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withLocale } from '@coworker/i18n'
import type { ToolCall, WireMessage } from '@coworker/contracts'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  AlarmStore,
  Brain,
  BUBBLE_INDEX_FILENAME,
  BUBBLE_INDEX_VERSION,
  BUBBLE_MAX_DEPTH,
  BubbleManager,
  BubbleMiniLoop,
  BubbleStore,
  buildMergeMessage,
  completedBubbleSummaries,
  configureLogging,
  createAlarmTools,
  createBubbleClientTool,
  createBubbleTools,
  createPersonaTools,
  createSystemTools,
  createTaskTools,
  createVisionTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  PersonStore,
  resetLogging,
  ShortTermMemory,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  ToolScopeRegistry,
  UsageStatsStore,
  bubbleToDict,
  loadCompletedBubbleIndex,
  readBubbleLogSummary,
  tr,
  type AgentState,
  type Bubble,
  type LLMCompleteRequest,
  type Tool,
} from '../src/index.js'
import {
  BrowserSessionStore,
  createBrowserScopeFactory,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
} from '../../../plugins/tool-browser/src/index.js'
import {
  CodeJobRunner,
  createCodeTools,
  createCodeExecScopeFactory,
} from '../../../plugins/tool-code-exec/src/index.js'
import { createWebTools } from '../../../plugins/tool-web-search/src/index.js'
import { trBrowser } from '../../../plugins/tool-browser/src/i18n.js'
import { trCodeExec } from '../../../plugins/tool-code-exec/src/i18n.js'
import { trWebSearch } from '../../../plugins/tool-web-search/src/i18n.js'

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
          // Longer than the quick wait below, so only `block` brings the result back here.
          toolCall('c1', 'execute_code', {
            code: "setTimeout(() => console.log('late output'), 600)",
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
    // The short quick wait keeps the proof cheap: a job that outlasts 200ms is
    // "late", without sitting out the production 2s quick wait in every run.
    const registry = new ToolRegistry()
    const root = os.tmpdir()
    for (const tool of createCodeTools(new CodeJobRunner(), root, { inbox, quickWaitMs: 200 })) {
      registry.register(tool)
    }
    // The bubble's own code tools arrive through its tool scope: a runner with
    // no inbox, so its jobs never announce on the main line's.
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createCodeExecScopeFactory())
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
      toolScopes,
      workspaceRoot: root,
    }).run()
    // The second job is killed as the bubble ends; let its process close and a late notice land.
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(bubble.status).toBe('done')
    // `block=true` waited past the quick wait and returned the output to the bubble itself.
    expect(JSON.parse(toolResults[0]!)).toMatchObject({ status: 'done', stdout: 'late output\n' })
    const runningId = /job_id=([0-9a-f]{8})/.exec(toolResults[1]!)?.[1]
    expect(toolResults[1]).toBe(
      trCodeExec('tool_result.code.running_no_notify', {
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
    // The spawned bubble's own code tools arrive through its tool scope.
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createCodeExecScopeFactory())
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
        toolScopes,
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
      `${trWebSearch('tool_result.web_search.header', { provider: 'Tavily' })}\n\n[1] Result 1\nhttps://example.com\nSnippet 1`,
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
    // The bubble's scope binding is what reclaims the sessions it opened.
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createBrowserScopeFactory(store).factory)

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
      toolScopes,
    }).run()

    expect(bubble.status).toBe('done')
    // The main thread's page was neither driven nor closed; the bubble worked on
    // its own, and its browser was reclaimed when the bubble ended.
    expect(navigated).toEqual([
      'https://example.com',
      'https://bubble.example',
      'https://bubble.example/next',
    ])
    expect(browsersClosed).toBe(1)
    expect(store.all().map((session) => [session.owner, session.url])).toEqual([
      ['main', 'https://example.com'],
    ])
    const refusal = trBrowser('tool_result.browser.foreign_session', { id: mainSession })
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
          error: trBrowser('tool_result.browser.foreign_session', { id: mainSession }),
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
    // A terminal bubble keeps the step it actually stopped on.
    expect([failed.activity, failed.last_activity]).toEqual(['idle', 'thinking'])
    expect([timedOut.activity, timedOut.last_activity]).toEqual(['idle', 'summarizing'])
    expect(buildMergeMessage(failed)).toContain(
      tr('bubble.merge_activity', { activity: 'thinking' }),
    )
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
      store: new InMemoryMemoryStore(),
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

/** A provider answer that calls no tool; used for requests that only need to end. */
function endTurn() {
  return {
    content: '',
    toolCalls: [],
    stopReason: 'end_turn' as const,
    model: 'm1',
    provider: 'mock',
    usage: { input_tokens: 1, output_tokens: 1 },
    reasoningContent: null,
  }
}

/**
 * A registry shaped like the main thread's: the bubble tools plus every tool a
 * bubble rebuilds for itself, so a forked bubble's schema can be compared with
 * the main thread's by value.
 */
function mainLikeRegistry(root: string) {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
  const inbox = new InboxWatcher()
  const shortTerm = new ShortTermMemory(':memory:')
  const store = new BubbleStore()
  const builder = new SystemPromptBuilder({ identity: new Identity(root) })
  const registry = new ToolRegistry()
  registry.registerMany([
    ...createAlarmTools(new AlarmStore(':memory:')),
    ...createPersonaTools(new PersonStore()),
    ...createSystemTools({ brain, shortTerm, state: mainState(), inbox }),
    ...createTaskTools(new TaskStore(':memory:')),
    ...createCodeTools(new CodeJobRunner(), root, { inbox }),
    ...createBubbleTools({
      store,
      shortTerm,
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: builder,
      inbox,
      logsDir: root,
      workspaceRoot: root,
    }),
  ])
  return { brain, inbox, shortTerm, store, builder, registry }
}

/** A `call_client_tool` stand-in recording what the bubble actually dispatches. */
function fakeClientTool(dispatched: Array<Record<string, unknown>>, batches: string[][]): Tool {
  return {
    definition: {
      name: 'call_client_tool',
      description: 'Test client tool dispatch.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    prepareBatch(calls) {
      batches.push(
        calls
          .filter((call) => call.name === 'call_client_tool')
          .map((call) => String(call.arguments?.['name'] ?? '')),
      )
    },
    async execute(args) {
      dispatched.push(args)
      return `client:${String(args['name'])}`
    },
  }
}

describe('bubble scope boundaries, cleanup, and accounting', () => {
  it('keeps a forked bubble byte-identical to the main thread and scopes the bubble tree', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-fork-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { brain, inbox, store, builder, registry } = mainLikeRegistry(root)
    const requests: LLMCompleteRequest[] = []
    const requestText = (req: LLMCompleteRequest): string =>
      req.messages
        .map((message) => (typeof message.content === 'string' ? message.content : ''))
        .join('\n')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        requests.push(req)
        const text = requestText(req)
        if (text.includes('nested child task')) {
          return toolResponse(
            // At the depth limit a child may not spawn a grandchild.
            toolCall('g1', 'bubble_spawn', { goal: 'a grandchild' }),
            toolCall('g2', 'bubble_done', { result: 'child done' }),
          )
        }
        if (text.includes('check the fork scope')) {
          return toolResponse(
            toolCall('c1', 'set_alarm', { message: 'wake me', delay_seconds: 60 }),
            toolCall('c2', 'persona', { action: 'list' }),
            // A first-level bubble may not cancel a non-descendant sibling.
            toolCall('c3', 'bubble_cancel', { bubble_id: 'bbl_other' }),
            // It may spawn a scoped child, which forks its own short-term memory.
            toolCall('c4', 'bubble_spawn', { goal: 'nested child task', wait: true }),
            toolCall('c5', 'bubble_done', { result: 'fork scope checked' }),
          )
        }
        return endTurn()
      }),
    )

    // What the main thread sends on its own first request.
    const systemPrompt = builder.build()
    await brain.think(
      [{ role: 'user', content: 'main turn', timestamp: new Date().toISOString() }],
      systemPrompt,
      undefined,
      registry.definitions({ modelHasVision: true }),
      'main',
    )

    const spawned = await registry.invoke('s1', 'bubble_spawn', { goal: 'check the fork scope' })
    expect(spawned.is_error).toBe(false)
    const parent = store.listAll().find((bubble) => bubble.goal === 'check the fork scope')!
    await parent.promise

    expect(parent.status).toBe('done')
    expect(parent.fresh_start).toBe(false)
    expect([parent.parent_id, parent.root_id, parent.depth]).toEqual([null, parent.id, 1])
    const mainRequest = requests[0]!
    const parentRequest = requests[1]!
    // The red line: a fork keeps the parent's prompt and tool schemas
    // byte-identical, so its first request reuses the parent's prefix cache.
    expect(parentRequest.systemPrompt).toBe(mainRequest.systemPrompt)
    expect(JSON.stringify(parentRequest.tools)).toBe(JSON.stringify(mainRequest.tools))

    // The nested replacements keep the original definitions, so the fork still
    // sees the same tools even though its behavior is now scoped.
    const toolNames = (parentRequest.tools ?? []).map((tool) => tool.name)
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'set_alarm',
        'cancel_alarm',
        'persona',
        'bubble_cancel',
        'bubble_spawn',
        'bubble_wait',
      ]),
    )
    expect(toolNames).toEqual(expect.arrayContaining(['bubble_done', 'bubble_control']))

    const results = new Map(
      parent.inner_messages
        .filter((message) => message.role === 'tool')
        .map((message) => [message.tool_call_id!, String(message.content)]),
    )
    expect([results.get('c1'), results.get('c2')]).toEqual([
      tr('bubble.intercept_set_alarm'),
      tr('bubble.intercept_persona'),
    ])
    // A sibling (non-descendant) cannot be cancelled by a first-level bubble.
    expect(results.get('c3')).toBe(
      tr('tools.framework.execution_error', {
        error: tr('tool_result.bubble.not_descendant', { id: 'bbl_other' }),
      }),
    )
    expect(results.get('c4')).toContain('nested child task')
    expect(results.get('c5')).toBe(tr('bubble.completed', { id: parent.id }))

    // The child is a real second-level bubble with its own tree coordinates.
    const child = store.listAll().find((bubble) => bubble.goal === 'nested child task')!
    expect([child.parent_id, child.root_id, child.depth]).toEqual([parent.id, parent.id, 2])
    expect(child.status).toBe('done')
    const childResults = new Map(
      child.inner_messages
        .filter((message) => message.role === 'tool')
        .map((message) => [message.tool_call_id!, String(message.content)]),
    )
    expect(childResults.get('g1')).toBe(tr('bubble.depth_limit_spawn', { max: BUBBLE_MAX_DEPTH }))
    expect(childResults.get('g2')).toBe(tr('bubble.completed', { id: child.id }))

    // The child's merge went to the parent's inbox, never to the main line.
    const mainMerges = inbox.getPending().filter((event) => event.source === 'bubble')
    expect(mainMerges).toHaveLength(1)
    expect(mainMerges[0]!.content).toContain(parent.id)
    expect(mainMerges[0]!.content).not.toContain(child.id)
    expect(store.listActive()).toHaveLength(0)
  })

  it('hides intercepted tools from a fresh bubble and keeps the bubble tools available', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-fresh-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { brain, store, registry } = mainLikeRegistry(root)
    const requests: LLMCompleteRequest[] = []
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        requests.push(req)
        return toolResponse(toolCall('c1', 'bubble_done', { result: 'fresh scope checked' }))
      }),
    )

    const spawned = await registry.invoke('s1', 'bubble_spawn', {
      goal: 'check the fresh scope',
      fresh_start: true,
    })
    expect(spawned.is_error).toBe(false)
    const bubble = store.listAll()[0]!
    await bubble.promise

    expect(bubble.fresh_start).toBe(true)
    const toolNames = (requests[0]!.tools ?? []).map((tool) => tool.name)
    for (const hidden of [
      'set_alarm',
      'cancel_alarm',
      'persona',
      'sleep',
      'restart_self',
      'clear_short_term_memory',
      'compress_memory',
    ]) {
      expect(toolNames).not.toContain(hidden)
    }
    // The first level may still spawn a scoped child, so its control tools stay.
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'bubble_spawn',
        'bubble_wait',
        'bubble_cancel',
        'bubble_done',
        'bubble_control',
        'bubble_check',
        'task_list',
        'execute_code',
        'manage_pinned_context',
        'get_context',
        'switch_model',
      ]),
    )
  })

  it('intercepts call_client_tool in an unbound bubble in both locales', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-client-unbound-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const run = async (goal: string) => {
      const { brain, store, registry } = mainLikeRegistry(root)
      const dispatched: Array<Record<string, unknown>> = []
      const batches: string[][] = []
      registry.register(fakeClientTool(dispatched, batches))
      brain.registerProvider(
        new MockLLMProvider('mock', 'm1', () =>
          toolResponse(
            toolCall('c1', 'call_client_tool', {
              participant_id: 'openai:api',
              conversation_id: 'c1',
              name: 'get_weather',
            }),
            toolCall('c2', 'bubble_done', { result: 'unbound scope checked' }),
          ),
        ),
      )
      const spawned = await registry.invoke('s1', 'bubble_spawn', { goal })
      expect(spawned.is_error).toBe(false)
      const bubble = store.listAll()[0]!
      await bubble.promise
      const result = bubble.inner_messages.find((message) => message.tool_call_id === 'c1')!
      return {
        dispatched,
        batches: batches.filter((batch) => batch.length > 0),
        result: String(result.content),
      }
    }

    const zh = await run('check the unbound client scope')
    expect(zh.dispatched).toEqual([])
    // An intercepted client call is not announced to any HTTP turn.
    expect(zh.batches).toEqual([])
    expect(zh.result).toBe(tr('bubble.intercept_client_tool'))

    const en = await withLocale('en', () => run('check the unbound client scope'))
    expect(en.dispatched).toEqual([])
    expect(en.result).toBe(withLocale('en', () => tr('bubble.intercept_client_tool')))
    expect(en.result).not.toBe(zh.result)
  })

  it("pins call_client_tool to the bubble's bound participant and conversation", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-client-bound-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { brain, store, registry } = mainLikeRegistry(root)
    const dispatched: Array<Record<string, unknown>> = []
    const batches: string[][] = []
    const base = fakeClientTool(dispatched, batches)
    registry.register(base)
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () =>
        toolResponse(
          // Another participant and another conversation must be refused.
          toolCall('c1', 'call_client_tool', {
            participant_id: 'openai:other',
            conversation_id: 'c1',
            name: 'get_weather',
          }),
          toolCall('c2', 'call_client_tool', {
            participant_id: 'openai:api',
            conversation_id: 'c2',
            name: 'get_weather',
          }),
          // The bound target is allowed, with or without its conversation id.
          toolCall('c3', 'call_client_tool', {
            participant_id: 'openai:api',
            conversation_id: 'c1',
            name: 'get_weather',
          }),
          toolCall('c4', 'call_client_tool', {
            participant_id: 'openai:api',
            name: 'get_time',
          }),
          toolCall('c5', 'bubble_done', { result: 'bound scope checked' }),
        ),
      ),
    )

    const spawned = await registry.invoke('s1', 'bubble_spawn', {
      goal: 'check the bound client scope',
      participant_id: 'openai:api',
      conversation_id: 'c1',
    })
    expect(spawned.is_error).toBe(false)
    const bubble = store.listAll()[0]!
    await bubble.promise

    const results = new Map(
      bubble.inner_messages
        .filter((message) => message.role === 'tool')
        .map((message) => [message.tool_call_id!, String(message.content)]),
    )
    const bindingError = (issues: string[]): string =>
      tr('tool_result.client_tool.bound_invalid', {
        issues: issues.map((issue) => `- ${issue}`).join('\n'),
        participant: 'openai:api',
        conversation: tr('tool_result.client_tool.bound_target_conversation', {
          conversation: 'c1',
        }),
      })
    expect(results.get('c1')).toBe(
      tr('tools.framework.execution_error', {
        error: bindingError([
          tr('tool_result.client_tool.bound_participant', { participant: 'openai:api' }),
        ]),
      }),
    )
    expect(results.get('c2')).toBe(
      tr('tools.framework.execution_error', {
        error: bindingError([
          tr('tool_result.client_tool.bound_conversation', { conversation: 'c1' }),
        ]),
      }),
    )
    expect([results.get('c3'), results.get('c4')]).toEqual([
      'client:get_weather',
      'client:get_time',
    ])
    // Only the two in-binding calls were dispatched; the omitted conversation
    // was filled in with the bubble's own binding.
    expect(dispatched.map((args) => [args['name'], args['conversation_id']])).toEqual([
      ['get_weather', 'c1'],
      ['get_time', 'c1'],
    ])
    // A refused call is not announced to the client's HTTP turn either.
    expect(batches.filter((batch) => batch.length > 0)).toEqual([['get_weather', 'get_time']])

    // The refusal is catalog text, so an English runtime words it in English.
    const english = await withLocale('en', async () => {
      try {
        await createBubbleClientTool(base, bubble).execute(
          { participant_id: 'openai:other', name: 'get_weather' },
          {},
        )
        return ''
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    })
    expect(english).toBe(
      withLocale('en', () =>
        tr('tool_result.client_tool.bound_invalid', {
          issues: `- ${tr('tool_result.client_tool.bound_participant', {
            participant: 'openai:api',
          })}`,
          participant: 'openai:api',
          conversation: tr('tool_result.client_tool.bound_target_conversation', {
            conversation: 'c1',
          }),
        }),
      ),
    )
  })

  it('closes the browser sessions of a bubble that ends done, errored, or cancelled', async () => {
    const shots = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-browser-cleanup-'))
    cleanups.push(() => rmSync(shots, { recursive: true, force: true }))
    let closed = 0
    const driver: BrowserDriver = {
      async launch() {
        let currentUrl = ''
        const page: BrowserPage = {
          get url() {
            return currentUrl
          },
          async goto(url) {
            currentUrl = url
          },
          async title() {
            return 'Example'
          },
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
            closed += 1
          },
        }
      },
    }
    const store = new BrowserSessionStore({ screenshotsDir: shots, driver })
    cleanups.push(() => store.stop())
    const registry = new ToolRegistry()
    for (const tool of createBrowserTools(store)) registry.register(tool)
    const toolScopes = new ToolScopeRegistry()
    toolScopes.registerFactory(createBrowserScopeFactory(store).factory)
    await registry.invoke('m0', 'browser_open', { url: 'https://main.example' })
    const mainSession = store.all()[0]!.session_id

    const run = async (
      goal: string,
      responder: (
        bubble: Bubble,
        bubbleStore: BubbleStore,
        turn: number,
      ) => ReturnType<typeof toolResponse>,
    ): Promise<Bubble> => {
      const bubbleStore = new BubbleStore()
      const created = bubbleStore.create({
        goal,
        forkedContext: forkedMessages(1),
        maxCycles: 3,
        provider: 'mock',
        model: 'm1',
      })
      if (typeof created === 'string') throw new Error(created)
      const bubble = created
      const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
      let turn = 0
      brain.registerProvider(
        new MockLLMProvider('mock', 'm1', () => {
          turn += 1
          return responder(bubble, bubbleStore, turn)
        }),
      )
      bubble.brain = brain.cloneForBubble()
      await new BubbleMiniLoop({
        bubble,
        brain: bubble.brain,
        toolRegistry: registry,
        systemPrompt: 'SYS',
        bubbleStore,
        inboxWatcher: new InboxWatcher(),
        logsDir: shots,
        toolScopes,
      }).run()
      return bubble
    }

    const opened = (bubble: Bubble, turn: number) => {
      if (turn === 1) {
        return toolResponse(toolCall('c1', 'browser_open', { url: `https://${bubble.id}.example` }))
      }
      return undefined
    }

    const done = await run('finish with a browser open', (bubble, _bubbleStore, turn) => {
      const first = opened(bubble, turn)
      if (first) return first
      return toolResponse(toolCall('c2', 'bubble_done', { result: 'browsed' }))
    })
    expect(done.status).toBe('done')
    expect(store.all().map((session) => session.owner)).toEqual(['main'])

    const failed = await run('fail with a browser open', (bubble, _bubbleStore, turn) => {
      const first = opened(bubble, turn)
      if (first) return first
      throw new Error('provider exploded')
    })
    expect(failed.status).toBe('error')
    expect(store.all().map((session) => session.owner)).toEqual(['main'])

    const cancelled = await run(
      'get cancelled with a browser open',
      (bubble, bubbleStore, turn) => {
        const first = opened(bubble, turn)
        if (first) return first
        // The cancellation lands while this model call is in flight; the tool
        // call it returned must not run once the bubble is cancelled.
        bubbleStore.cancel(bubble.id)
        return toolResponse(toolCall('c3', 'browser_list_sessions', {}))
      },
    )
    expect(cancelled.status).toBe('cancelled')
    expect(store.all().map((session) => session.owner)).toEqual(['main'])
    expect(store.get(mainSession)?.url).toBe('https://main.example')
    // Each of the three bubble browsers was closed; the main thread's was not.
    expect(closed).toBe(3)
  })

  it('accumulates token usage and surfaces live activity and usage everywhere', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-usage-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { brain, inbox, store, registry } = mainLikeRegistry(root)
    registry.register({
      definition: {
        name: 'probe',
        description: 'Records that it ran.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
      async execute() {
        return 'probed'
      },
    })
    let turn = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        turn += 1
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [toolCall('c1', 'probe', {})],
            stopReason: 'tool_use' as const,
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 5, cached_tokens: 3, reasoning_tokens: 2 },
            reasoningContent: null,
          }
        }
        return {
          content: '',
          toolCalls: [toolCall('c2', 'bubble_done', { result: 'usage checked' })],
          stopReason: 'tool_use' as const,
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 7, output_tokens: 4, cached_tokens: 1, reasoning_tokens: 1 },
          reasoningContent: null,
        }
      }),
    )

    await registry.invoke('s1', 'bubble_spawn', { goal: 'measure the bubble' })
    const bubble = store.listAll()[0]!
    await bubble.promise

    const usage = { input_tokens: 17, output_tokens: 9, cached_tokens: 4, reasoning_tokens: 3 }
    const usageParams = {
      input: usage.input_tokens,
      output: usage.output_tokens,
      cached: usage.cached_tokens,
      reasoning: usage.reasoning_tokens,
    }
    expect(bubble.token_usage).toEqual(usage)
    // The live step is reset, but the last step the bubble reached survives.
    expect(bubble.activity).toBe('idle')
    expect(bubble.last_activity).toBe('tool:bubble_done')

    // `bubble_check` shows the totals and the current activity.
    const check = await registry.invoke('x1', 'bubble_check', { bubble_id: bubble.id })
    expect(check.content.split('\n')).toEqual(
      expect.arrayContaining([
        tr('tool_result.bubble.check_usage', usageParams),
        tr('tool_result.bubble.check_activity', { activity: 'idle' }),
      ]),
    )
    const englishCheck = await withLocale('en', () =>
      registry.invoke('x1', 'bubble_check', { bubble_id: bubble.id }),
    )
    expect(englishCheck.content).toContain(
      withLocale('en', () => tr('tool_result.bubble.check_usage', usageParams)),
    )

    // The merge message carries the same totals and the last real activity.
    const merge = inbox.getPending().find((event) => event.source === 'bubble')!
    expect(merge.content).toContain(tr('bubble.merge_usage', usageParams))
    expect(merge.content).toContain(tr('bubble.merge_activity', { activity: 'tool:bubble_done' }))
    const englishMerge = withLocale('en', () => buildMergeMessage(bubble))
    expect(englishMerge).toContain(withLocale('en', () => tr('bubble.merge_usage', usageParams)))
    expect(englishMerge).not.toBe(merge.content)

    // The bubble log's `__meta__` and the completed-bubble index keep them too.
    const logLines = readFileSync(path.join(root, 'bubbles', `${bubble.id}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const meta = logLines.find((line) => line['__meta__'] === true)!
    expect(meta['token_usage']).toEqual(usage)
    expect(meta['activity']).toBe('idle')
    expect(meta['last_activity']).toBe('tool:bubble_done')
    const summary = completedBubbleSummaries(path.join(root, 'bubbles')).find(
      (item) => item.id === bubble.id,
    )!
    expect(summary.token_usage).toEqual(usage)
    expect(summary.activity).toBe('idle')
    expect(summary.last_activity).toBe('tool:bubble_done')

    // The admin API dictionary exposes them as well.
    expect(bubbleToDict(bubble)).toMatchObject({
      fresh_start: false,
      token_usage: usage,
      activity: 'idle',
      last_activity: 'tool:bubble_done',
    })
  })

  it('migrates a legacy v2 bubble index and fills its missing activity fields', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-index-legacy-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const base = {
      mode: '',
      goal: 'legacy goal',
      status: 'done',
      provider: 'mock',
      model: 'm1',
      cycles_used: 1,
      max_cycles: 3,
      participant_id: '',
      conversation_id: '',
      handoff_transparency: false,
      resume_count: 0,
      palaces: [],
      created_at: '2026-01-02T03:03:00.000Z',
      finished_at: '2026-01-02T03:04:00.000Z',
      elapsed_seconds: 60,
      result: '',
      error: '',
    }
    const records = {
      bbl_legacy: { ...base, id: 'bbl_legacy', log_id: 'bbl_legacy', activity: 'tool:write_file' },
      bbl_blank: { ...base, id: 'bbl_blank', log_id: 'bbl_blank' },
    }
    const indexPath = path.join(root, BUBBLE_INDEX_FILENAME)
    writeFileSync(indexPath, JSON.stringify({ version: 2, records }), 'utf8')

    const loaded = loadCompletedBubbleIndex(root)!
    expect(loaded).toHaveLength(2)
    expect(loaded.find((item) => item.log_id === 'bbl_legacy')).toMatchObject({
      token_usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
      activity: 'tool:write_file',
      last_activity: 'tool:write_file',
    })
    expect(loaded.find((item) => item.log_id === 'bbl_blank')).toMatchObject({
      token_usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
      activity: 'idle',
      last_activity: 'idle',
    })
    // Reading a legacy cache upgrades it in place, so the next read is current.
    const migrated = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      version: number
      records: Record<string, Record<string, unknown>>
    }
    expect(migrated.version).toBe(BUBBLE_INDEX_VERSION)
    expect(migrated.records['bbl_legacy']?.['activity']).toBe('tool:write_file')
    expect(migrated.records['bbl_legacy']?.['last_activity']).toBe('tool:write_file')
  })

  it('normalizes missing usage and activity when recovering a bubble log summary', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-bubble-log-legacy-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const logPath = path.join(root, 'bbl_log_legacy.jsonl')
    const lines = [
      { ts: '2026-01-02T03:03:00.000Z', type: 'message_in', content: 'hello' },
      {
        __meta__: true,
        ts: '2026-01-02T03:04:00.000Z',
        id: 'bbl_log_legacy',
        goal: 'legacy log',
        status: 'done',
        activity: 'tool:read_file',
      },
    ]
    writeFileSync(logPath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')

    expect(readBubbleLogSummary(logPath)).toMatchObject({
      token_usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
      activity: 'tool:read_file',
      last_activity: 'tool:read_file',
    })
  })
})
