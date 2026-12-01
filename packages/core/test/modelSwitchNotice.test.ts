import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WireMessage } from '@coworker/contracts'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import { AgentRuntime, Brain, MockLLMProvider, tr, type LLMCompleteRequest } from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

async function makeMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new SqliteMemoryStore(':memory:'),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

const switchNotices = (runtime: AgentRuntime): WireMessage[] =>
  runtime.shortTerm.all().filter((m) => m.source === 'model_switch')

function step(runtime: AgentRuntime): Promise<string | null> {
  runtime.enqueue({
    sender_id: 'u',
    content: `message ${runtime.state.cycle_count}`,
    conversation_id: null,
    source: 'rest',
  })
  return runtime.stepOnce()
}

describe('model switch notices', () => {
  it('announces a manual switch in the context of the next request', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0, messageTimePrefix: false })
    const requests: LLMCompleteRequest[] = []
    const capture = (req: LLMCompleteRequest) => {
      requests.push(req)
      return 'ok'
    }
    brain.registerProvider(new MockLLMProvider('primary', 'p1', capture))
    brain.registerProvider(new MockLLMProvider('backup', 'b1', capture))
    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      autoRecallEnabled: false,
    })
    cleanups.push(() => runtime.close())

    await step(runtime)
    expect(switchNotices(runtime)).toEqual([])

    brain.switchModel('backup', 'b1')
    await step(runtime)

    const notices = switchNotices(runtime)
    expect(notices).toHaveLength(1)
    expect(String(notices[0]!.content)).toBe(
      tr('loop.model_switched', { provider: 'backup', model: 'b1' }),
    )
    expect(runtime.state.current_provider).toBe('backup')
    expect(runtime.state.current_model).toBe('b1')
    // The model reads the notice in the request that follows the switch.
    const lastRequest = requests.at(-1)!
    expect(lastRequest.model).toBe('b1')
    expect(lastRequest.messages.some((m) => m.content === notices[0]!.content)).toBe(true)

    // One notice per switch, none for a cycle without a change.
    await step(runtime)
    expect(switchNotices(runtime)).toHaveLength(1)
  })

  it('words a failure fallback and the automatic switch-back differently', async () => {
    let now = 1_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let primaryDown = true
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0, fallbackRecoverySeconds: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        if (primaryDown) throw new Error('primary down')
        return 'from primary'
      }),
    )
    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => 'from backup'))
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })
    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      autoRecallEnabled: false,
    })
    cleanups.push(() => runtime.close())

    // The fallback is adopted while answering; nothing is announced yet.
    await step(runtime)
    expect(brain.currentProvider).toBe('backup')
    expect(switchNotices(runtime)).toEqual([])

    await step(runtime)
    expect(switchNotices(runtime).map((m) => String(m.content))).toEqual([
      tr('loop.model_fallback', { provider: 'backup', model: 'b1' }),
    ])

    // The primary answers again: the switch-back is adopted in this turn ...
    primaryDown = false
    // ... once the probe is due again (a failed probe backs off for a minute).
    now += 61_000
    expect(await step(runtime)).toBe('from primary')
    expect(brain.currentProvider).toBe('primary')
    expect(switchNotices(runtime)).toHaveLength(1)

    // ... and announced before the next request.
    await step(runtime)
    expect(switchNotices(runtime).map((m) => String(m.content))).toEqual([
      tr('loop.model_fallback', { provider: 'backup', model: 'b1' }),
      tr('loop.model_restored', { provider: 'primary', model: 'p1' }),
    ])
  })

  it('does not announce the model restored from a snapshot at startup', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('primary', 'p1', () => 'ok'))
    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => 'ok'))
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })
    const primed = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      autoRecallEnabled: false,
    })
    primed.close()
    brain.switchModel('backup', 'b1')
    brain.restoreFallbackState('primary', 'p1')
    const restarted = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      autoRecallEnabled: false,
      startupReason: 'restart',
    })
    cleanups.push(() => restarted.close())

    expect(restarted.brain.currentProvider).toBe('backup')

    await step(restarted)

    expect(switchNotices(restarted)).toEqual([])
  })
})

describe('consecutive-error waits', () => {
  function failingRuntime(): { runtime: AgentRuntime; calls: () => number } {
    let calls = 0
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        calls += 1
        throw new Error('provider down')
      }),
    )
    const runtime = new AgentRuntime({
      brain,
      memory: new MemoryEngine({
        store: new SqliteMemoryStore(':memory:'),
        embedder: new NoopEmbedder(),
      }),
    })
    cleanups.push(() => runtime.close())
    return { runtime, calls: () => calls }
  }

  const errorMessages = (runtime: AgentRuntime): WireMessage[] =>
    runtime.shortTerm.all().filter((m) => m.source === 'system_error')

  it('backs off exponentially without polluting shortTerm and cools down for 30 seconds after a reset', async () => {
    vi.useFakeTimers()
    const { runtime, calls } = failingRuntime()
    // One cycle is one think, three attempts of the single candidate.
    const perCycle = 3

    runtime.startLoop()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls()).toBe(perCycle)
    expect(errorMessages(runtime)).toHaveLength(0)
    expect(runtime.state.error_state).toMatchObject({
      category: 'unknown',
      consecutive_count: 1,
      recovery_action: 'retrying',
    })

    // 1s, 2s, 4s: each wait is twice the previous one and cannot be cut short
    // by an inbound message, which is only processed once the wait is over.
    runtime.enqueue({ sender_id: 'u', content: 'anyone?', conversation_id: null, source: 'rest' })
    for (const [index, waitSeconds] of [1, 2, 4].entries()) {
      await vi.advanceTimersByTimeAsync(waitSeconds * 1000 - 1)
      expect(calls()).toBe(perCycle * (index + 1))
      expect(runtime.inboxWatcher.size).toBe(index === 0 ? 1 : 0)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls()).toBe(perCycle * (index + 2))
    }
    expect(runtime.shortTerm.all().some((m) => String(m.content).includes('anyone?'))).toBe(true)
    expect(errorMessages(runtime)).toHaveLength(0)

    // The fourth wait is 8 seconds.
    await vi.advanceTimersByTimeAsync(7_999)
    expect(calls()).toBe(perCycle * 4)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls()).toBe(perCycle * 5)

    // The fifth consecutive failure reset the substantive context: only the
    // recovery notice is left, the queued message was consumed with it.
    expect(runtime.shortTerm.all().map((m) => m.source)).toEqual(['system_recovery'])
    expect(runtime.state.error_state).toMatchObject({
      category: 'unknown',
      recovery_action: 'context_reset',
      backoff_seconds: 30,
    })

    runtime.enqueue({
      sender_id: 'u',
      content: 'are you there?',
      conversation_id: null,
      source: 'rest',
    })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(calls()).toBe(perCycle * 5)
    expect(runtime.state.cycle_count).toBe(0)

    // ... until the full 30 seconds have passed.
    await vi.advanceTimersByTimeAsync(1)
    expect(calls()).toBe(perCycle * 6)
    // The counter restarted: the next wait is 1 second again.
    await vi.advanceTimersByTimeAsync(999)
    expect(calls()).toBe(perCycle * 6)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls()).toBe(perCycle * 7)

    await runtime.stopLoop()
    expect(runtime.state.is_running).toBe(false)
  })

  it('skips resetting empty contexts, enters long backoff, and lets stopLoop end a pending wait', async () => {
    vi.useFakeTimers()
    const { runtime, calls } = failingRuntime()
    const perCycle = 3

    runtime.startLoop()
    // Five failures on a tick-only context skip empty reset and enter 15s long backoff.
    for (const waitSeconds of [1, 2, 4, 8]) {
      await vi.advanceTimersByTimeAsync(waitSeconds * 1000)
    }
    expect(calls()).toBe(perCycle * 5)
    expect(errorMessages(runtime)).toHaveLength(0)
    expect(runtime.state.error_state).toMatchObject({
      category: 'unknown',
      recovery_action: 'long_backoff',
      backoff_seconds: 15,
    })

    // Stopping the loop does not wait for the pending back-off.
    const stopped = runtime.stopLoop()
    await vi.advanceTimersByTimeAsync(0)
    await expect(stopped).resolves.toBeUndefined()
    expect(runtime.state.is_running).toBe(false)
    const callsAtStop = calls()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls()).toBe(callsAtStop)
  })
})
