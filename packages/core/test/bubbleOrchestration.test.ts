import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { withLocale } from '@coworker/i18n'
import {
  Brain,
  BubbleManager,
  BubbleMiniLoop,
  BubbleStore,
  createBubbleMessageRouter,
  createBubbleTools,
  createMainCommunicateAdapter,
  createSystemTools,
  createTaskTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  ShortTermMemory,
  SystemPromptBuilder,
  TaskStore,
  ToolRegistry,
  tr,
  type AgentState,
  type LLMCompleteRequest,
  type Tool,
} from '../src/index.js'
import { CodeJobRunner, createCodeTools } from '../../../plugins/tool-code-exec/src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
  vi.restoreAllMocks()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-bubble-orchestration-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function usage(input: number, output: number): Record<string, number> {
  return { input_tokens: input, output_tokens: output }
}

function reply(
  content: string,
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
  responseUsage: Record<string, number> = usage(1, 1),
) {
  return {
    content,
    toolCalls,
    stopReason: toolCalls.length > 0 ? ('tool_use' as const) : ('end_turn' as const),
    model: 'm1',
    provider: 'mock',
    usage: responseUsage,
    reasoningContent: null,
  }
}

function toolResponse(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
  responseUsage = usage(1, 1),
) {
  return reply('', [{ id, name, arguments: args }], responseUsage)
}

function done(result: string) {
  return toolResponse(`done_${Math.random().toString(16).slice(2)}`, 'bubble_done', { result })
}

function probeTool(result = 'probe result'): Tool {
  return {
    definition: {
      name: 'probe',
      description: 'Returns a fixed probe result.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      return result
    },
  }
}

function makeBrain(
  responder: ConstructorParameters<typeof MockLLMProvider>[2],
  models: string[] = ['m1'],
): Brain {
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0, messageTimePrefix: false })
  brain.registerProvider(new MockLLMProvider('mock', 'm1', responder, { models }))
  return brain
}

/** Hangs until the caller's signal aborts, like a model call cut off by a hard timeout. */
function hangUntilAbort(request: LLMCompleteRequest): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (request.signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    request.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
}

function forkedMessages(count: number): WireMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: 'user' as const,
    content: `main thread message ${index}`,
    source: 'rest',
    timestamp: new Date().toISOString(),
  }))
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
    cycle_count: 1,
    setup_mode: false,
    restart_requested: false,
  }
}

interface Harness {
  registry: ToolRegistry
  store: BubbleStore
  inbox: InboxWatcher
  builder: SystemPromptBuilder
  shortTerm: ShortTermMemory
  root: string
}

/** A registry shaped like the main thread's, including the bubble tools. */
function harness(
  root: string,
  brain: Brain,
  options: { store?: BubbleStore; includeSystem?: boolean } = {},
): Harness {
  const store = options.store ?? new BubbleStore()
  const inbox = new InboxWatcher()
  const shortTerm = new ShortTermMemory(':memory:')
  const registry = new ToolRegistry()
  registry.register(probeTool())
  if (options.includeSystem) {
    // These are the tools the bubble loop replaces with its own scoped copies;
    // keeping them in the parent registry makes the prefix-cache comparison
    // meaningful.
    registry.registerMany([
      ...createTaskTools(new TaskStore(':memory:')),
      ...createCodeTools(new CodeJobRunner(), root),
      ...createSystemTools({ brain, shortTerm, state: mainState(), inbox }),
    ])
  }
  const builder = new SystemPromptBuilder({ identity: new Identity(root) })
  registry.registerMany(
    createBubbleTools({
      store,
      shortTerm,
      parentBrain: brain,
      fullRegistry: registry,
      systemPromptBuilder: builder,
      inbox,
      logsDir: root,
      workspaceRoot: root,
    }),
  )
  return { registry, store, inbox, builder, shortTerm, root }
}

function createBubble(
  store: BubbleStore,
  brain: Brain,
  options: {
    goal?: string
    maxCycles?: number
    participantId?: string
    timeoutSeconds?: number
    maxInputTokens?: number
    thinkingEffort?: string
  } = {},
) {
  const created = store.create({
    goal: options.goal ?? 'test bubble',
    forkedContext: [],
    maxCycles: options.maxCycles ?? 5,
    provider: 'mock',
    model: 'm1',
    thinking: false,
    thinkingEffort: options.thinkingEffort,
    timeoutSeconds: options.timeoutSeconds,
    maxInputTokens: options.maxInputTokens,
  })
  if (typeof created === 'string') throw new Error(created)
  if (options.participantId) created.participant_id = options.participantId
  created.brain = brain.cloneForBubble({
    thinking: false,
    thinkingEffort: options.thinkingEffort,
  })
  return created
}

function runBubble(
  bubble: ReturnType<typeof createBubble>,
  brain: Brain,
  harnessed: Harness,
  inbox = harnessed.inbox,
  systemPrompt = 'SYS',
): Promise<void> {
  return new BubbleMiniLoop({
    bubble,
    brain,
    toolRegistry: harnessed.registry,
    systemPrompt,
    bubbleStore: harnessed.store,
    inboxWatcher: inbox,
    logsDir: harnessed.root,
  }).run()
}

function finishedBubble(
  store: BubbleStore,
  goal: string,
  status: 'done' | 'error' | 'timeout' = 'done',
  result = '',
) {
  const created = store.create({
    goal,
    forkedContext: [],
    maxCycles: 2,
    provider: 'mock',
    model: 'm1',
    thinking: false,
  })
  if (typeof created === 'string') throw new Error(created)
  created.status = status
  created.result = result
  created.finished_at = new Date()
  return created
}

describe('bubble_wait orchestration primitive', () => {
  it('returns immediately when mode=all is already satisfied', async () => {
    const root = tempDir('wait-all-terminal')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const first = finishedBubble(harnessed.store, 'goal alpha', 'done', 'alpha result')
    const second = finishedBubble(harnessed.store, 'goal beta', 'error')
    second.error = 'beta failure'

    const wait = harnessed.registry.get('bubble_wait')!
    const output = await wait.execute(
      { bubble_ids: [first.id, second.id], mode: 'all', timeout_seconds: 5 },
      {},
    )
    expect(output).toContain(tr('tool_result.bubble.wait_result_completed'))
    expect(output).toContain(first.id)
    expect(output).toContain('alpha result')
    expect(output).toContain(second.id)
    expect(output).toContain('beta failure')
    expect(output).not.toContain(tr('tool_result.bubble.wait_result_timeout'))
  })

  it('returns immediately in mode=any as soon as one bubble is terminal', async () => {
    const root = tempDir('wait-any-terminal')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const finished = finishedBubble(harnessed.store, 'goal any', 'done', 'one result')
    const running = createBubble(harnessed.store, brain, { goal: 'still running' })
    running.promise = new Promise<void>(() => {})

    const output = await harnessed.registry
      .get('bubble_wait')!
      .execute({ bubble_ids: [finished.id, running.id], mode: 'any', timeout_seconds: 5 }, {})
    expect(output).toContain(tr('tool_result.bubble.wait_result_completed'))
    expect(output).toContain(finished.id)
    expect(output).toContain(running.id)
    expect(output).toContain(running.status)
  })

  it('waits for every promise in mode=all without polling', async () => {
    const root = tempDir('wait-all-promises')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const first = createBubble(harnessed.store, brain, { goal: 'first' })
    const second = createBubble(harnessed.store, brain, { goal: 'second' })
    const resolveLater = (bubble: ReturnType<typeof createBubble>, delay: number) => {
      bubble.promise = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          bubble.status = 'done'
          bubble.result = `result of ${bubble.goal}`
          bubble.finished_at = new Date()
          resolve()
        }, delay)
        timer.unref?.()
      })
    }
    resolveLater(first, 10)
    resolveLater(second, 30)

    const startedAt = Date.now()
    const output = await harnessed.registry
      .get('bubble_wait')!
      .execute({ bubble_ids: [first.id, second.id], mode: 'all', timeout_seconds: 5 }, {})
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(output).toContain(tr('tool_result.bubble.wait_result_completed'))
    expect(output).toContain('result of first')
    expect(output).toContain('result of second')
  })

  it('reports a timeout and the still-running bubble IDs', async () => {
    const root = tempDir('wait-timeout')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const running = createBubble(harnessed.store, brain, { goal: 'never finishes' })
    running.promise = new Promise<void>(() => {})
    const finished = finishedBubble(harnessed.store, 'goal finished', 'done', 'already done')

    const output = await harnessed.registry
      .get('bubble_wait')!
      .execute({ bubble_ids: [running.id, finished.id], mode: 'all', timeout_seconds: 1 }, {})
    expect(output).toContain(tr('tool_result.bubble.wait_result_timeout'))
    expect(output).toContain(tr('tool_result.bubble.wait_still_running', { ids: running.id }))
    expect(output).toContain(finished.id)
  })

  it('rejects an unknown bubble ID and an empty list, and honors caller aborts', async () => {
    const root = tempDir('wait-invalid')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const wait = harnessed.registry.get('bubble_wait')!

    await expect(wait.execute({ bubble_ids: ['bbl_missing'] }, {})).rejects.toThrow(
      tr('tool_result.bubble.missing', { id: 'bbl_missing' }),
    )
    await expect(wait.execute({ bubble_ids: [] }, {})).rejects.toThrow(
      tr('tool_result.bubble.wait_empty'),
    )

    const running = createBubble(harnessed.store, brain, { goal: 'aborted wait' })
    running.promise = new Promise<void>(() => {})
    const controller = new AbortController()
    const pending = wait.execute(
      { bubble_ids: [running.id], timeout_seconds: 5 },
      {
        signal: controller.signal,
      },
    )
    controller.abort()
    const output = await pending
    expect(output).toContain(tr('tool_result.bubble.wait_result_aborted'))
    expect(output).toContain(tr('tool_result.bubble.wait_aborted_note'))
  })

  it('waits synchronously for bubble_spawn(wait=true) and returns status plus conclusion', async () => {
    const root = tempDir('spawn-wait-done')
    const brain = makeBrain((request) =>
      (request.tools ?? []).length > 0 ? done('synchronous result') : reply('summary'),
    )
    const harnessed = harness(root, brain)

    const output = await harnessed.registry
      .get('bubble_spawn')!
      .execute({ goal: 'finish synchronously', wait: true, wait_timeout_seconds: 5 }, {})
    const bubble = harnessed.store.listAll()[0]!
    expect(output).toContain(bubble.id)
    expect(output).toContain('finish synchronously')
    expect(output).toContain(
      tr('tool_result.bubble.spawn_wait_completed', {
        id: bubble.id,
        status: 'done',
        used: bubble.cycles_used,
        max: bubble.max_cycles,
        seconds: bubble.elapsedSeconds().toFixed(1),
        result: 'synchronous result',
      }),
    )
    expect(bubble.status).toBe('done')
  })

  it('degrades bubble_spawn(wait=true) to a running notice on timeout', async () => {
    const root = tempDir('spawn-wait-timeout')
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('summary')
      return hangUntilAbort(request)
    })
    const harnessed = harness(root, brain)

    const output = await harnessed.registry
      .get('bubble_spawn')!
      .execute({ goal: 'miss the wait deadline', wait: true, wait_timeout_seconds: 1 }, {})
    const bubble = harnessed.store.listAll()[0]!
    expect(output).toContain(
      tr('tool_result.bubble.spawn_wait_timeout', { id: bubble.id, seconds: 1 }),
    )
    expect(bubble.isTerminal()).toBe(false)
    harnessed.store.cancel(bubble.id)
    await bubble.promise
    expect(bubble.status).toBe('cancelled')
  })
})

describe('zero-cycle waiting state (bubble_wait_input)', () => {
  it('wakes instantly from a communicate instruction without spending a cycle', async () => {
    const root = tempDir('wait-input-send')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('summary')
      requests.push(request)
      if (requests.length === 1) {
        return toolResponse('w1', 'bubble_wait_input', {
          reason: 'need the payload',
          timeout_seconds: 300,
        })
      }
      return done('woke from the instruction')
    })
    const harnessed = harness(root, brain)
    const communicate = createMainCommunicateAdapter({
      fallback: { send: async () => 'fallback', listConnections: () => [] },
      getRegistry: () => null,
      getBubbles: () => harnessed.store,
    })
    const bubble = createBubble(harnessed.store, brain, { goal: 'wait for a message' })
    const running = runBubble(bubble, brain, harnessed)

    await vi.waitFor(() => expect(bubble.status).toBe('waiting'))
    expect(bubble.isTerminal()).toBe(false)
    expect(bubble.cycles_used).toBe(1)
    expect(bubble.activity).toBe('waiting')
    expect(harnessed.store.activeCount()).toBe(1)
    // Without an id, bubble_check lists the active bubbles at their addresses.
    const listed = (await harnessed.registry.get('bubble_check')!.execute({}, {})) as string
    expect(listed).toContain(`bubble:${bubble.id}`)
    expect(listed).toContain('waiting')
    expect(
      (await communicate.listConnections()).map((connection) => connection.participant_id),
    ).toContain(`bubble:${bubble.id}`)

    const sent = await communicate.send({
      participant_id: `bubble:${bubble.id}`,
      message: 'payload from main',
    })
    expect(sent).toBe(tr('bubble.messaging.delivered_to_bubble', { target: `bubble:${bubble.id}` }))
    await running

    expect(bubble.status).toBe('done')
    expect(bubble.result).toBe('woke from the instruction')
    expect(bubble.cycles_used).toBe(2)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]!.messages)).toContain('payload from main')
    // Post-spawn communication is an ordinary message from its sender, not a
    // standing-instructions pin.
    expect(JSON.stringify(requests[1]!.messages)).toContain(
      tr('bubble.from_bubble', { sender: 'main', message: 'payload from main' }),
    )
  })

  it('wakes instantly from a bound participant inbound message', async () => {
    const root = tempDir('wait-input-participant')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('summary')
      requests.push(request)
      if (requests.length === 1) {
        return toolResponse('w1', 'bubble_wait_input', { reason: 'await participant' })
      }
      return done('woke from participant')
    })
    const harnessed = harness(root, brain)
    const inbox = new InboxWatcher()
    inbox.addInterceptor(createBubbleMessageRouter(harnessed.store))
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'wait for the participant',
      participantId: 'alice',
    })
    const running = runBubble(bubble, brain, harnessed, inbox)

    await vi.waitFor(() => expect(bubble.status).toBe('waiting'))
    expect(harnessed.store.findActiveForMessage('alice')?.id).toBe(bubble.id)

    inbox.push({ participant_id: 'alice', content: 'inbound payload', source: 'rest' })
    await running

    expect(bubble.status).toBe('done')
    expect(bubble.result).toBe('woke from participant')
    expect(bubble.cycles_used).toBe(2)
    expect(JSON.stringify(requests[1]!.messages)).toContain('inbound payload')
  })

  it('resumes running after the wait timeout with a localized notice', async () => {
    const root = tempDir('wait-input-timeout')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('summary')
      requests.push(request)
      if (requests.length === 1) {
        return toolResponse('w1', 'bubble_wait_input', {
          reason: 'nothing arrives',
          timeout_seconds: 1,
        })
      }
      return done('continued after wait timeout')
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, { goal: 'time out while waiting' })
    const startedAt = Date.now()
    await runBubble(bubble, brain, harnessed)

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900)
    expect(bubble.status).toBe('done')
    expect(bubble.cycles_used).toBe(2)
    expect(
      bubble.inner_messages.some((message) =>
        String(message.content).includes(tr('bubble.wait_input_timeout', { seconds: 1 })),
      ),
    ).toBe(true)
  })

  it('exits as a wall-clock timeout when the hard budget expires while waiting', async () => {
    const root = tempDir('wait-input-wall-clock')
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('WAIT-WALL-SUMMARY')
      return toolResponse('w1', 'bubble_wait_input', {
        reason: 'the wall clock is about to fire',
        timeout_seconds: 300,
      })
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'time out while waiting',
      timeoutSeconds: 0.2,
    })

    await runBubble(bubble, brain, harnessed)

    expect(bubble.status).toBe('timeout')
    expect(bubble.stop_reason).toBe('wall_clock')
    expect(bubble.result).toContain('WAIT-WALL-SUMMARY')
    expect(bubble.error).not.toBe(tr('bubble.cancelled'))
    expect(bubble.cycles_used).toBe(1)
  })

  it('cancels cleanly while waiting', async () => {
    const root = tempDir('wait-input-cancel')
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('summary')
      requests.push(request)
      return toolResponse('w1', 'bubble_wait_input', { timeout_seconds: 300 })
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, { goal: 'cancel while waiting' })
    const running = runBubble(bubble, brain, harnessed)

    await vi.waitFor(() => expect(bubble.status).toBe('waiting'))
    expect(harnessed.store.cancel(bubble.id)).toBe(true)
    await running

    expect(bubble.status).toBe('cancelled')
    expect(bubble.error).toBe(tr('bubble.cancelled'))
    expect(harnessed.store.activeCount()).toBe(0)
    expect(requests).toHaveLength(1)
  })

  it('treats a waiting snapshot as live state but recovers it as interrupted after a restart', () => {
    const root = tempDir('wait-input-recover')
    const stateDir = path.join(root, 'state')
    const store = new BubbleStore({ stateDir })
    const bubble = createBubble(
      store,
      makeBrain(() => reply('ok')),
      { goal: 'restart while waiting' },
    )
    bubble.status = 'waiting'
    bubble.setActivity('waiting')
    bubble.cycles_used = 1
    expect(bubble.isTerminal()).toBe(false)
    store.saveSnapshot(bubble)

    const recovered = new BubbleStore({ stateDir })
    const interrupted = recovered.recoverInterruptedOnStartup()
    expect(interrupted.map((item) => item.id)).toEqual([bubble.id])
    expect(interrupted[0]!.status).toBe('interrupted')
    expect(interrupted[0]!.isTerminal()).toBe(true)
    const snapshot = JSON.parse(
      readFileSync(path.join(stateDir, `${bubble.id}.state.json`), 'utf8'),
    ) as Record<string, unknown>
    expect(snapshot['status']).toBe('interrupted')
  })

  it('wakes waitForInbox immediately for queued input, times out, and honors aborts', async () => {
    const store = new BubbleStore()
    const bubble = createBubble(
      store,
      makeBrain(() => reply('ok')),
    )
    bubble.enqueueInbox({ kind: 'bubble_message', sender_id: 'main', message: 'queued' })
    await expect(bubble.waitForInbox(1000)).resolves.toBe('message')

    const empty = createBubble(
      store,
      makeBrain(() => reply('ok')),
    )
    await expect(empty.waitForInbox(10)).resolves.toBe('timeout')

    const controller = new AbortController()
    const pending = empty.waitForInbox(5000, controller.signal)
    controller.abort()
    await expect(pending).resolves.toBe('aborted')
  })

  it('maps waiting to the active running status through BubbleManager', () => {
    const manager = new BubbleManager()
    const created = manager.store.create({
      goal: 'manager view',
      forkedContext: [],
      maxCycles: 2,
    })
    if (typeof created === 'string') throw new Error(created)
    created.status = 'waiting'
    expect(manager.get(created.id)?.status).toBe('running')
  })
})

describe('multi-dimensional budgets and error rescue', () => {
  it('turns a wall-clock timeout into status=timeout with a summary, never cancelled', async () => {
    const root = tempDir('wall-clock')
    let toolRequests = 0
    let summarySignalAborted = true
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) {
        summarySignalAborted = request.signal?.aborted === true
        return reply('WALL-CLOCK-SUMMARY')
      }
      toolRequests += 1
      if (toolRequests === 1) return toolResponse('p1', 'probe')
      return hangUntilAbort(request)
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'hit the wall clock',
      maxCycles: 5,
      timeoutSeconds: 0.2,
    })

    await runBubble(bubble, brain, harnessed)

    expect(bubble.status).toBe('timeout')
    expect(bubble.stop_reason).toBe('wall_clock')
    expect(bubble.error).toContain(
      tr('bubble.wall_clock_timeout', { seconds: bubble.timeout_seconds }),
    )
    expect(bubble.error).not.toBe(tr('bubble.cancelled'))
    expect(bubble.result).toContain(tr('bubble.summary_reason_wall_clock', { seconds: 0.2 }))
    expect(bubble.result).toContain('WALL-CLOCK-SUMMARY')
    expect(summarySignalAborted).toBe(false)
    expect(bubble.cycles_used).toBeGreaterThanOrEqual(1)
  })

  it('stops gracefully when max_input_tokens is reached and summarizes', async () => {
    const root = tempDir('input-budget')
    let toolRequests = 0
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('INPUT-BUDGET-SUMMARY')
      toolRequests += 1
      return toolResponse('p1', 'probe', {}, usage(20, 2))
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'exhaust the input budget',
      maxCycles: 5,
      maxInputTokens: 10,
    })

    await runBubble(bubble, brain, harnessed)

    expect(toolRequests).toBe(1)
    expect(bubble.status).toBe('timeout')
    expect(bubble.stop_reason).toBe('max_input_tokens')
    expect(bubble.cycles_used).toBe(1)
    expect(bubble.token_usage.input_tokens).toBeGreaterThanOrEqual(20)
    expect(bubble.result).toContain(
      tr('bubble.summary_reason_max_input_tokens', { input: 20, max: 10 }),
    )
    expect(bubble.result).toContain('INPUT-BUDGET-SUMMARY')
  })

  it('passes thinking_effort through cloneForBubble and restores it from snapshots', async () => {
    const root = tempDir('thinking-effort')
    const brain = makeBrain((request) =>
      (request.tools ?? []).length > 0 ? done('effort done') : reply('summary'),
    )
    brain.updateModelConfig({ thinking_effort: 'medium' })
    expect(brain.cloneForBubble().modelConfigSnapshot().thinking_effort).toBe('medium')
    expect(
      brain.cloneForBubble({ thinkingEffort: 'high' }).modelConfigSnapshot().thinking_effort,
    ).toBe('high')
    expect(
      brain.cloneForBubble({ thinking: false, thinkingEffort: 'high' }).modelConfigSnapshot()
        .thinking_effort,
    ).toBe('none')

    const stateDir = path.join(root, 'state')
    const writer = new BubbleStore({ stateDir })
    const created = writer.create({
      goal: 'restore effort',
      forkedContext: [],
      maxCycles: 2,
      provider: 'mock',
      model: 'm1',
      thinking: true,
      thinkingEffort: 'high',
      timeoutSeconds: 12,
      maxInputTokens: 345,
    })
    if (typeof created === 'string') throw new Error(created)
    created.avg_cycle_ms = 24_500
    const snapshot = JSON.parse(
      readFileSync(path.join(stateDir, `${created.id}.state.json`), 'utf8'),
    ) as Record<string, unknown>
    writer.saveSnapshot(created)
    const withTiming = JSON.parse(
      readFileSync(path.join(stateDir, `${created.id}.state.json`), 'utf8'),
    ) as Record<string, unknown>
    expect(snapshot).toMatchObject({
      thinking_effort: 'high',
      timeout_seconds: 12,
      max_input_tokens: 345,
      avg_cycle_ms: null,
    })
    expect(withTiming['avg_cycle_ms']).toBe(24_500)
    created.status = 'done'
    created.result = 'finished before restart'
    writer.markDone(created)

    const reader = new BubbleStore({ stateDir })
    const hydrated = reader.get(created.id)!
    expect(hydrated.brain).toBeNull()
    expect(hydrated.thinking_effort).toBe('high')
    expect(hydrated.timeout_seconds).toBe(12)
    expect(hydrated.max_input_tokens).toBe(345)
    // The cycle estimate survives the restart, so the time reminders of a
    // resumed run do not start from the default.
    expect(hydrated.avg_cycle_ms).toBe(24_500)

    const harnessed = harness(root, brain, { store: reader })
    const output = await harnessed.registry.get('bubble_spawn')!.execute(
      {
        bubble_id: hydrated.id,
        goal: 'continue',
        max_cycles: 2,
        wait: true,
        wait_timeout_seconds: 5,
      },
      {},
    )
    expect(output).toContain(
      tr('tool_result.bubble.spawn_wait_completed', {
        id: hydrated.id,
        status: 'done',
        used: hydrated.cycles_used,
        max: hydrated.max_cycles,
        seconds: hydrated.elapsedSeconds().toFixed(1),
        result: 'effort done',
      }),
    )
    expect(hydrated.cycles_used).toBe(1)
    expect(hydrated.max_cycles).toBe(4)
    expect(hydrated.brain?.modelConfigSnapshot().thinking_effort).toBe('high')
  })

  it('rejects invalid budget and effort arguments', async () => {
    const root = tempDir('invalid-budgets')
    const harnessed = harness(
      root,
      makeBrain(() => reply('ok')),
    )
    const spawn = harnessed.registry.get('bubble_spawn')!

    await expect(spawn.execute({ goal: 'bad timeout', timeout_seconds: 0 }, {})).rejects.toThrow(
      tr('tool_result.bubble.timeout_seconds_invalid'),
    )
    await expect(spawn.execute({ goal: 'bad budget', max_input_tokens: 1.5 }, {})).rejects.toThrow(
      tr('tool_result.bubble.max_input_tokens_invalid'),
    )
    await expect(
      spawn.execute({ goal: 'bad effort', thinking_effort: 'ultra' }, {}),
    ).rejects.toThrow(
      tr('tool_result.bubble.thinking_effort_invalid', {
        value: 'ultra',
        levels: 'none, auto, minimal, low, medium, high, xhigh, max',
      }),
    )
  })

  it('rescues committed progress with a summary while keeping the original error', async () => {
    const root = tempDir('rescue-summary')
    let toolRequests = 0
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('RESCUED-SUMMARY')
      toolRequests += 1
      if (toolRequests === 1) {
        return toolResponse('c1', 'bubble_done', {
          result: 'checkpoint before failure',
          checkpoint: true,
        })
      }
      throw new Error('provider exploded')
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, { goal: 'fail after progress' })

    await runBubble(bubble, brain, harnessed)

    expect(bubble.status).toBe('error')
    expect(bubble.error).toBe('provider exploded')
    expect(bubble.partial_results).toEqual(['checkpoint before failure'])
    expect(bubble.result).toBe('RESCUED-SUMMARY')
    const resumed = harnessed.store.resume(bubble.id, {
      additionalCycles: 1,
      maxCyclesCap: 50,
    })
    expect(typeof resumed).toBe('object')
    expect((resumed as { status: string }).status).toBe('running')
  })

  it('falls back to partial_results when the rescue summary also fails', async () => {
    const root = tempDir('rescue-fallback')
    let toolRequests = 0
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length > 0) {
        toolRequests += 1
        if (toolRequests === 1) {
          return toolResponse('c1', 'bubble_done', {
            result: 'fallback checkpoint',
            checkpoint: true,
          })
        }
        throw new Error('fatal provider failure')
      }
      throw new Error('summary backend down')
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, { goal: 'fail twice' })

    await runBubble(bubble, brain, harnessed)

    expect(bubble.status).toBe('error')
    expect(bubble.error).toBe('fatal provider failure')
    expect(bubble.partial_results).toEqual(['fallback checkpoint'])
    expect(bubble.result).toBe('fallback checkpoint')
  })
})

describe('prefix cache and locale regressions', () => {
  it('keeps fresh_start=false first-request tools and system prompt identical to the main line', async () => {
    const root = tempDir('prefix-cache')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    const requests: LLMCompleteRequest[] = []
    let calls = 0
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (request) => {
        requests.push(request)
        calls += 1
        if (calls === 1) return reply('main response')
        return done('forked bubble done')
      }),
    )
    const harnessed = harness(root, brain, { includeSystem: true })
    const systemPrompt = harnessed.builder.build()
    const mainDefinitions = harnessed.registry.definitions({ modelHasVision: true })
    await brain.think(
      [{ role: 'user', content: 'main turn', timestamp: new Date().toISOString() }],
      systemPrompt,
      undefined,
      mainDefinitions,
      'main',
    )

    const bubble = createBubble(harnessed.store, brain, {
      goal: 'preserve the prefix',
      maxCycles: 2,
    })
    bubble.fresh_start = false
    bubble.forked_context = forkedMessages(2)
    await runBubble(bubble, brain, harnessed, harnessed.inbox, systemPrompt)

    const mainRequest = requests[0]!
    const firstBubbleRequest = requests[1]!
    expect(firstBubbleRequest.systemPrompt).toBe(mainRequest.systemPrompt)
    expect(JSON.stringify(firstBubbleRequest.tools)).toBe(JSON.stringify(mainRequest.tools))
    const toolNames = (firstBubbleRequest.tools ?? []).map((tool) => tool.name)
    expect(toolNames).toContain('bubble_wait')
    expect(toolNames).toContain('bubble_wait_input')
  })

  it('localizes bubble_wait and bubble_wait_input output in both locales', async () => {
    const root = tempDir('locale')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const finished = finishedBubble(harnessed.store, 'goal locale', 'done', 'localized result')
    const wait = harnessed.registry.get('bubble_wait')!
    const waitInput = harnessed.registry.get('bubble_wait_input')!

    const en = await withLocale('en', async () => ({
      summary: await wait.execute({ bubble_ids: [finished.id], mode: 'all' }, {}),
      wrongContext: await waitInput.execute({}, {}).catch((error: unknown) => String(error)),
      completed: tr('tool_result.bubble.wait_result_completed'),
    }))
    const zh = await withLocale('zh-CN', async () => ({
      summary: await wait.execute({ bubble_ids: [finished.id], mode: 'all' }, {}),
      wrongContext: await waitInput.execute({}, {}).catch((error: unknown) => String(error)),
      completed: tr('tool_result.bubble.wait_result_completed'),
    }))

    expect(en.summary).toContain(en.completed)
    expect(en.summary).toContain('mode=all')
    expect(en.wrongContext).toContain('bubble_wait_input can be called only in bubble mode.')
    expect(zh.summary).toContain(zh.completed)
    expect(en.summary).not.toBe(zh.summary)
    expect(en.wrongContext).not.toBe(zh.wrongContext)
  })
})

describe('wall-clock reminders and live budget control', () => {
  const START_MS = 1_700_000_000_000

  /** Runs a bubble on a clock the mock advances, so no test has to wait. */
  function runTimedBubble(
    bubble: ReturnType<typeof createBubble>,
    brain: Brain,
    harnessed: Harness,
    now: () => number,
  ): Promise<void> {
    return new BubbleMiniLoop({
      bubble,
      brain,
      toolRegistry: harnessed.registry,
      systemPrompt: 'SYS',
      bubbleStore: harnessed.store,
      inboxWatcher: harnessed.inbox,
      logsDir: harnessed.root,
      clock: now,
    }).run()
  }

  function tickTool(execute: () => Promise<string>): Tool {
    return {
      definition: {
        name: 'tick',
        description: 'Runs the test hook of the turn.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
      execute,
    }
  }

  /** The reminder each request newly received; earlier ones stay in its context. */
  function remindersOf(requests: LLMCompleteRequest[]): string[] {
    const soon = tr('bubble.wall_clock_warning_soon', { seconds: 60 })
    const last = tr('bubble.wall_clock_warning_last', { seconds: 30 })
    let seenSoon = false
    let seenLast = false
    return requests.map((request) => {
      const text = request.messages.map((message) => String(message.content)).join('\n')
      const hasSoon = text.includes(soon)
      const hasLast = text.includes(last)
      const injected = hasSoon && !seenSoon ? 'soon' : hasLast && !seenLast ? 'last' : ''
      seenSoon ||= hasSoon
      seenLast ||= hasLast
      return injected
    })
  }

  it('reminds once when two cycles are left and once when only the last one is', async () => {
    const root = tempDir('wall-clock-reminders')
    const clock = { now: START_MS }
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('SUMMARY')
      requests.push(request)
      // Every think takes thirty seconds of the bubble's time.
      clock.now += 30_000
      return requests.length < 12
        ? toolResponse(`p${requests.length}`, 'probe')
        : done('finished in time')
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'work against the clock',
      maxCycles: 12,
      timeoutSeconds: 300,
    })

    await runTimedBubble(bubble, brain, harnessed, () => clock.now)

    expect(bubble.status).toBe('done')
    expect(bubble.avg_cycle_ms).toBe(30_000)
    // Ten thirty-second cycles fit into 300 seconds: the ninth and the tenth
    // request open the last two, and nothing repeats afterwards.
    expect(remindersOf(requests)).toEqual(['', '', '', '', '', '', '', '', 'soon', 'last', '', ''])
    expect(bubble.wall_clock_reminders).toBe(2)
  })

  it('plans the reminders again after bubble_control extends the time budget', async () => {
    const root = tempDir('wall-clock-extend')
    const clock = { now: START_MS }
    const requests: LLMCompleteRequest[] = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('SUMMARY')
      requests.push(request)
      clock.now += 30_000
      return requests.length < 12
        ? toolResponse(`p${requests.length}`, 'tick')
        : done('finished after the extension')
    })
    const harnessed = harness(root, brain)
    const control = harnessed.registry.get('bubble_control')!
    let bubbleId = ''
    let controlResult = ''
    harnessed.registry.register(
      tickTool(async () => {
        // The first reminder came with the ninth request; the budget doubles now.
        if (requests.length === 9) {
          controlResult = (await control.execute(
            { bubble_id: bubbleId, timeout_seconds: 600 },
            {},
          )) as string
        }
        return 'tick'
      }),
    )
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'get more time',
      maxCycles: 12,
      timeoutSeconds: 300,
    })
    bubbleId = bubble.id

    await runTimedBubble(bubble, brain, harnessed, () => clock.now)

    expect(bubble.status).toBe('done')
    expect(bubble.timeout_seconds).toBe(600)
    expect(controlResult).toBe(
      tr('tool_result.bubble.control_applied', { id: bubble.id, timeout: '600', used: 9, max: 12 }),
    )
    expect(remindersOf(requests)).toEqual(['', '', '', '', '', '', '', '', 'soon', '', '', ''])
    expect(bubble.wall_clock_reminders).toBe(0)
  })

  it('does not count an admin pause against the wall clock', async () => {
    const root = tempDir('wall-clock-pause')
    const clock = { now: START_MS }
    let thinks = 0
    const remaining: Array<number | null> = []
    let checkAtThirdCycle = ''
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('SUMMARY')
      thinks += 1
      clock.now += 30_000
      return thinks < 5 ? toolResponse(`p${thinks}`, 'tick') : done('resumed after the pause')
    })
    const harnessed = harness(root, brain)
    let bubble: ReturnType<typeof createBubble> | null = null
    harnessed.registry.register(
      tickTool(async () => {
        remaining.push(bubble!.loop_control!.remainingSeconds())
        if (remaining.length === 2) {
          // Ten minutes of maintenance begin right after this tool.
          harnessed.store.setPaused(true)
          setTimeout(() => {
            clock.now += 600_000
            harnessed.store.setPaused(false)
          }, 20)
        }
        if (remaining.length === 3) {
          checkAtThirdCycle = (await harnessed.registry
            .get('bubble_check')!
            .execute({ bubble_id: bubble!.id }, {})) as string
        }
        return 'tick'
      }),
    )
    bubble = createBubble(harnessed.store, brain, {
      goal: 'pause freezes the clock',
      maxCycles: 5,
      timeoutSeconds: 120,
    })

    await runTimedBubble(bubble, brain, harnessed, () => clock.now)

    expect(bubble.status).toBe('done')
    // 120 seconds: 90 left after the first cycle, 60 after the second, and
    // still 30 after the third because the pause was not counted. The third
    // cycle opened with 60 seconds left, which is the two-cycle reminder.
    expect(remaining.slice(0, 3)).toEqual([90, 60, 30])
    expect(bubble.avg_cycle_ms).toBe(30_000)
    expect(checkAtThirdCycle).toContain(
      tr('tool_result.bubble.check_timing', { remaining: 30, cycle: 30, reminders: 1 }),
    )
  })

  it('keeps the last two cycles out of a bubble_wait_input wait', async () => {
    const root = tempDir('wall-clock-wait')
    const clock = { now: START_MS }
    let thinks = 0
    const waits: Array<Record<string, unknown>> = []
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('SUMMARY')
      thinks += 1
      clock.now += 30_000
      // The second cycle knows the first one took thirty seconds.
      if (thinks === 1) return toolResponse('p1', 'probe')
      if (thinks === 2) {
        return toolResponse('w1', 'bubble_wait_input', {
          reason: 'need input',
          timeout_seconds: 300,
        })
      }
      return done('got the input')
    })
    const harnessed = harness(root, brain)
    const unsubscribe = harnessed.store.subscribe((event) => {
      if (event.kind === 'waiting') waits.push(event.detail ?? {})
    })
    cleanups.push(unsubscribe)
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'wait without eating the last cycles',
      maxCycles: 5,
      timeoutSeconds: 180,
    })
    // The input arrives right after the wait started.
    setTimeout(() => {
      bubble.enqueueInbox({
        kind: 'bubble_message',
        sender_id: 'main thread',
        message: 'here is the input',
        owner: true,
      })
    }, 30)

    await runTimedBubble(bubble, brain, harnessed, () => clock.now)

    expect(bubble.status).toBe('done')
    // 120 seconds are left and 60 are kept for the last two cycles.
    expect(waits).toHaveLength(1)
    expect(waits[0]!['timeout_seconds']).toBe(60)
  })

  it('settles as wall_clock without starting another cycle when the deadline passes before the hard timer fires', async () => {
    const root = tempDir('wall-clock-wait-race')
    const clock = { now: 1_000_000 }
    const brain = makeBrain((request) => {
      if ((request.tools ?? []).length === 0) return reply('WAIT-DEADLINE-SUMMARY')
      return toolResponse('w1', 'bubble_wait_input', {
        reason: 'waiting near the wall clock',
        timeout_seconds: 0.05,
      })
    })
    const harnessed = harness(root, brain)
    const bubble = createBubble(harnessed.store, brain, {
      goal: 'do not spend a second cycle once the wall clock passed during wait',
      maxCycles: 5,
      timeoutSeconds: 10,
    })
    const unsubscribe = harnessed.store.subscribe((event) => {
      if (event.kind === 'waiting') {
        // Advance past the wall-clock deadline before the real 10s timer fires
        // so the 50ms wait resolves first, matching a same-tick timer race.
        clock.now += 15_000
      }
    })
    cleanups.push(unsubscribe)

    await runTimedBubble(bubble, brain, harnessed, () => clock.now)

    expect(bubble.status).toBe('timeout')
    expect(bubble.stop_reason).toBe('wall_clock')
    expect(bubble.result).toContain('WAIT-DEADLINE-SUMMARY')
    expect(bubble.cycles_used).toBe(1)
  })

  it('validates bubble_control and applies it to a bubble that is not running', async () => {
    const root = tempDir('wall-clock-control')
    const brain = makeBrain(() => reply('ok'))
    const harnessed = harness(root, brain)
    const control = harnessed.registry.get('bubble_control')!
    const finished = finishedBubble(harnessed.store, 'already done', 'done', 'result')
    const idle = createBubble(harnessed.store, brain, { goal: 'not started yet' })

    await expect(control.execute({ bubble_id: finished.id, max_cycles: 5 }, {})).rejects.toThrow(
      tr('tool_result.bubble.control_terminal', { id: finished.id, status: 'done' }),
    )
    await expect(control.execute({ bubble_id: idle.id }, {})).rejects.toThrow(
      tr('tool_result.bubble.control_no_change'),
    )
    await expect(control.execute({ bubble_id: idle.id, max_cycles: 99 }, {})).rejects.toThrow(
      tr('tool_result.bubble.control_cycles_invalid', { max: 50 }),
    )
    await expect(control.execute({ bubble_id: idle.id, timeout_seconds: -1 }, {})).rejects.toThrow(
      tr('tool_result.bubble.control_timeout_invalid'),
    )

    // Without a live loop the new budgets are stored for the run that follows.
    const applied = await control.execute(
      { bubble_id: idle.id, timeout_seconds: 0, max_cycles: 20 },
      {},
    )
    expect(applied).toBe(
      tr('tool_result.bubble.control_applied', {
        id: idle.id,
        timeout: tr('tool_result.bubble.control_no_timeout'),
        used: 0,
        max: 20,
      }),
    )
    expect([idle.timeout_seconds, idle.max_cycles]).toEqual([null, 20])
  })
})
