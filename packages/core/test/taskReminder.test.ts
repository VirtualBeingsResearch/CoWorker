import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  InteractionLogger,
  LLMRequestError,
  type LLMCompleteRequest,
  type LLMResponse,
  MockLLMProvider,
  TaskStore,
  createSystemTools,
  tr,
  withLocale,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-task-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function makeRuntime(
  options: {
    interval?: number
    seconds?: number
    passiveMode?: boolean
    interactionLog?: InteractionLogger
    responder?: (
      request: LLMCompleteRequest,
    ) => string | LLMResponse | Promise<string | LLMResponse>
  } = {},
) {
  const memory = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
  brain.registerProvider(
    new MockLLMProvider('mock', 'm1', options.responder ?? (() => 'working on it')),
  )
  const tasks = new TaskStore(':memory:')
  const runtime = new AgentRuntime({
    brain,
    memory,
    tasks,
    autoRecallEnabled: false,
    taskReminderIntervalCycles: options.interval ?? 10,
    taskReminderSeconds: options.seconds ?? 300,
    passiveMode: options.passiveMode ?? false,
    interactionLog: options.interactionLog,
  })
  cleanups.push(() => runtime.close())
  return { runtime, tasks }
}

const reminders = (runtime: AgentRuntime): WireMessage[] =>
  runtime.shortTerm.all().filter((m) => m.source === 'task_reminder')

async function step(runtime: AgentRuntime): Promise<void> {
  runtime.enqueue({
    sender_id: 'u',
    content: `message ${runtime.state.cycle_count}`,
    conversation_id: null,
    source: 'rest',
  })
  await runtime.stepOnce()
}

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('task reminders', () => {
  it('adds a reminder once enough cycles have passed since the previous one', async () => {
    const { runtime, tasks } = await makeRuntime({ interval: 5, seconds: 9999 })
    tasks.create('do the thing', 'the details')

    for (let i = 0; i < 5; i += 1) await step(runtime)
    expect(reminders(runtime)).toEqual([])

    await step(runtime)

    const messages = reminders(runtime)
    expect(messages).toHaveLength(1)
    expect(String(messages[0]!.content)).toBe(tr('loop.task_reminder', { count: 1 }))
    // The task board pin lists the tasks; the reminder stays short.
    expect(String(messages[0]!.content)).not.toContain('do the thing')

    for (let i = 0; i < 4; i += 1) await step(runtime)
    expect(reminders(runtime)).toHaveLength(1)
  })

  it('adds a reminder once enough time has passed since the previous one', async () => {
    let now = 1_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { runtime, tasks } = await makeRuntime({ interval: 9999, seconds: 300 })
    tasks.create('do the thing')

    await step(runtime)
    expect(reminders(runtime)).toEqual([])

    now += 300_000
    await step(runtime)

    expect(reminders(runtime)).toHaveLength(1)
  })

  it('puts a due reminder in front of the next request instead of after its reply', async () => {
    let now = 1_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let requestSawReminder = false
    const { runtime, tasks } = await makeRuntime({
      interval: 9999,
      seconds: 300,
      responder: (request) => {
        requestSawReminder = request.messages.some((message) => message.source === 'task_reminder')
        return 'working on it'
      },
    })
    tasks.create('do the thing')

    await step(runtime)
    expect(requestSawReminder).toBe(false)

    now += 300_000
    await step(runtime)

    // The reply ends the turn and the loop rests next; the reminder must
    // already have been visible to the request that produced that reply.
    expect(requestSawReminder).toBe(true)
    expect(reminders(runtime)).toHaveLength(1)
  })

  it('does not inject reminders on failed retries while the model is unavailable', async () => {
    vi.useFakeTimers()
    let unavailable = true
    let calls = 0
    const { runtime, tasks } = await makeRuntime({
      interval: 9999,
      seconds: 300,
      responder: () => {
        calls += 1
        if (unavailable) {
          throw new LLMRequestError('HTTP 402 insufficient_balance', {
            category: 'quota',
            statusCode: 402,
            provider: 'mock',
            model: 'm1',
          })
        }
        return 'working on it'
      },
    })
    tasks.create('do the thing')
    runtime.enqueue({
      sender_id: 'u',
      content: 'message',
      conversation_id: null,
      source: 'rest',
    })

    runtime.startLoop()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    expect(runtime.state.error_state).toMatchObject({
      category: 'quota',
      consecutive_count: 1,
    })

    // 15, 30, 60, 120, 240, then the 300 s cap. The last two retries land
    // after the 300 s reminder interval and must not append retry reminders.
    for (const seconds of [15, 30, 60, 120, 240, 300, 300]) {
      await vi.advanceTimersByTimeAsync(seconds * 1000)
    }
    expect(calls).toBe(8)
    expect(runtime.state.error_state?.consecutive_count).toBe(8)
    expect(reminders(runtime)).toEqual([])

    unavailable = false
    await vi.advanceTimersByTimeAsync(300_000)
    expect(calls).toBe(9)
    expect(runtime.state.error_state).toBeNull()
    expect(reminders(runtime)).toHaveLength(1)

    await runtime.stopLoop()
  })

  it('does not repeat a reminder that was already injected before a failed attempt', async () => {
    vi.useFakeTimers()
    let unavailable = true
    let calls = 0
    const { runtime, tasks } = await makeRuntime({
      interval: 9999,
      seconds: 300,
      responder: () => {
        calls += 1
        if (unavailable) {
          throw new LLMRequestError('HTTP 402 insufficient_balance', {
            category: 'quota',
            statusCode: 402,
            provider: 'mock',
            model: 'm1',
          })
        }
        return 'working on it'
      },
    })
    tasks.create('do the thing')
    await vi.advanceTimersByTimeAsync(300_000)
    runtime.enqueue({
      sender_id: 'u',
      content: 'message',
      conversation_id: null,
      source: 'rest',
    })

    runtime.startLoop()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    expect(runtime.state.error_state).toMatchObject({ category: 'quota', consecutive_count: 1 })
    // The reminder was due when the first request was about to go out, so it
    // was delivered then; the failed request must not add another one.
    expect(reminders(runtime)).toHaveLength(1)

    for (const seconds of [15, 30, 60, 120, 240, 300, 300]) {
      await vi.advanceTimersByTimeAsync(seconds * 1000)
    }
    expect(calls).toBe(8)
    expect(reminders(runtime)).toHaveLength(1)

    unavailable = false
    await vi.advanceTimersByTimeAsync(300_000)
    expect(calls).toBe(9)
    expect(runtime.state.error_state).toBeNull()
    expect(reminders(runtime)).toHaveLength(1)

    await runtime.stopLoop()
  })

  it('stays silent within the cooldown and without open tasks', async () => {
    const { runtime, tasks } = await makeRuntime({ interval: 9999, seconds: 9999 })

    await step(runtime)
    expect(reminders(runtime)).toEqual([])

    tasks.create('do the thing')
    await step(runtime)
    expect(reminders(runtime)).toEqual([])
  })

  it('purges finished tasks when the cooldown passes, and only then', async () => {
    const { runtime, tasks } = await makeRuntime({ interval: 0, seconds: 0.05 })
    const done = tasks.create('finished task')
    tasks.update(done.id, { status: 'completed' })
    const cancelled = tasks.create('cancelled task')
    tasks.update(cancelled.id, { status: 'cancelled' })

    vi.spyOn(Date, 'now').mockImplementation(() => 1_000_000_000)
    const cooled = new AgentRuntime({
      brain: runtime.brain,
      memory: runtime.memory,
      tasks,
      autoRecallEnabled: false,
      taskReminderIntervalCycles: 9999,
      taskReminderSeconds: 9999,
    })
    cleanups.push(() => cooled.close())
    await step(cooled)
    // Still inside the cooldown: nothing is removed and nothing is reminded.
    expect(tasks.get(done.id)).not.toBeNull()
    expect(reminders(cooled)).toEqual([])

    await step(runtime)

    expect(tasks.get(done.id)).toBeNull()
    expect(tasks.get(cancelled.id)).toBeNull()
    // Nothing is left to remind about.
    expect(reminders(runtime)).toEqual([])
  })

  it('writes the reminded tasks to the interaction log', async () => {
    const tmp = makeTempDir('log')
    const interactionLog = new InteractionLogger(path.join(tmp, 'interactions.jsonl'))
    const { runtime, tasks } = await makeRuntime({ interval: 0, seconds: 0.05, interactionLog })
    const task = tasks.create('do the thing', 'the details')

    await step(runtime)

    const entries = readFileSync(interactionLog.filePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const entry = entries.find((item) => item['type'] === 'task_reminder')
    expect(entry).toMatchObject({
      source: 'cycle',
      tasks: [
        {
          id: task.id,
          status: 'pending',
          description: 'do the thing',
          has_details: true,
          created_at: task.created_at,
          updated_at: task.updated_at,
        },
      ],
    })
  })
})

describe('task reminders and sleep', () => {
  it('leaves a resting agent asleep even with open tasks', async () => {
    const tmp = makeTempDir('rest')
    const interactionLog = new InteractionLogger(path.join(tmp, 'interactions.jsonl'))
    const { runtime, tasks } = await makeRuntime({
      seconds: 0.05,
      passiveMode: true,
      interactionLog,
    })
    tasks.create('do the thing')

    runtime.startLoop()
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(runtime.state.cycle_count).toBe(0)
    expect(runtime.state.is_sleeping).toBe(true)
    expect(runtime.inboxWatcher.size).toBe(0)
    expect(reminders(runtime)).toEqual([])
    const entries = existsSync(interactionLog.filePath)
      ? readFileSync(interactionLog.filePath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
    expect(
      entries.some(
        (item) => item['type'] === 'task_reminder' && item['source'] === 'sleep_interrupt',
      ),
    ).toBe(false)

    await runtime.stopLoop()
  })

  it('lets sleep(600) finish with open tasks and only reminds after it returns', async () => {
    vi.useFakeTimers()
    let calls = 0
    let sawReminderOnWake = false
    const { runtime, tasks } = await makeRuntime({
      seconds: 300,
      passiveMode: true,
      responder: (request) => {
        calls += 1
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'sleep-1', name: 'sleep', arguments: { state: 'idle', seconds: 600 } },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 5, output_tokens: 5 },
            reasoningContent: null,
          }
        }
        sawReminderOnWake = request.messages.some((message) => message.source === 'task_reminder')
        return 'awake again'
      },
    })
    for (const tool of createSystemTools({
      brain: runtime.brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
      passiveMode: true,
    })) {
      runtime.tools.register(tool)
    }
    tasks.create('do the thing')
    runtime.enqueue({
      sender_id: 'u',
      content: 'please rest',
      conversation_id: null,
      source: 'rest',
    })

    runtime.startLoop()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    expect(runtime.state.is_sleeping).toBe(true)

    // The old watcher ticked every 300s and interrupted here.
    await vi.advanceTimersByTimeAsync(300_000)
    expect(calls).toBe(1)
    expect(runtime.state.is_sleeping).toBe(true)
    expect(reminders(runtime)).toEqual([])

    await vi.advanceTimersByTimeAsync(300_000)
    expect(calls).toBe(2)
    // The reminder arrives only once the sleep is over and the next model
    // request is being prepared; it is not a sleep interruption.
    expect(sawReminderOnWake).toBe(true)

    await runtime.stopLoop()
  })

  it('wakes a sleeping agent when a task is added and names the task in both locales', async () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      await withLocale(locale, async () => {
        const { runtime, tasks } = await makeRuntime({ seconds: 300, passiveMode: true })
        runtime.startLoop()
        await until(() => runtime.state.is_sleeping)

        const task = tasks.create('new thing', 'the details')
        await until(() => runtime.state.cycle_count >= 1)

        const expected = withLocale(locale, () =>
          tr('loop.task_change_wakeup', {
            change: tr('loop.task_change_added'),
            id: task.id,
            status: 'pending',
            description: 'new thing',
          }),
        )
        expect(
          reminders(runtime).some((message) => String(message.content).includes(expected)),
        ).toBe(true)

        await runtime.stopLoop()
      })
    }
  })

  it('says which task changed and how when a sleeping agent sees an update', async () => {
    const { runtime, tasks } = await makeRuntime({ seconds: 300, passiveMode: true })
    const task = tasks.create('do the thing')
    runtime.startLoop()
    await until(() => runtime.state.is_sleeping)

    tasks.update(task.id, { status: 'completed' })
    await until(() => runtime.state.cycle_count >= 1)

    const expected = tr('loop.task_change_wakeup', {
      change: tr('loop.task_change_updated'),
      id: task.id,
      status: 'pending → completed',
      description: 'do the thing',
    })
    expect(reminders(runtime).some((message) => String(message.content).includes(expected))).toBe(
      true,
    )

    await runtime.stopLoop()
  })

  it('says which task was deleted when a sleeping agent sees a removal', async () => {
    const { runtime, tasks } = await makeRuntime({ seconds: 300, passiveMode: true })
    const task = tasks.create('do the thing')
    runtime.startLoop()
    await until(() => runtime.state.is_sleeping)

    expect(tasks.delete(task.id)).toBe(true)
    await until(() => runtime.state.cycle_count >= 1)

    const expected = tr('loop.task_change_wakeup', {
      change: tr('loop.task_change_deleted'),
      id: task.id,
      status: 'pending',
      description: 'do the thing',
    })
    expect(reminders(runtime).some((message) => String(message.content).includes(expected))).toBe(
      true,
    )

    await runtime.stopLoop()
  })

  it('leaves the agent asleep when nothing is open, and stops with the loop', async () => {
    const { runtime } = await makeRuntime({ seconds: 0.05, passiveMode: true })

    runtime.startLoop()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(runtime.state.cycle_count).toBe(0)
    expect(runtime.inboxWatcher.size).toBe(0)
    expect(runtime.state.is_sleeping).toBe(true)

    await runtime.stopLoop()
  })
})
