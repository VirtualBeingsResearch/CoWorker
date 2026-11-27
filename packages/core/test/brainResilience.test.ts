import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Brain,
  FALLBACK_RECOVERY_MAX_DELAY_SECONDS,
  FALLBACK_RECOVERY_MIN_DELAY_SECONDS,
  MockLLMProvider,
  ModelCallInterruptedError,
  ModelCallSuspendedError,
  ModelNotSupportedError,
  ProviderNotFoundError,
  configureLocale,
  tr,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  configureLocale('zh-CN')
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function ok(content: string) {
  return {
    content,
    toolCalls: [],
    stopReason: 'end_turn' as const,
    model: 'm',
    provider: 'mock',
    usage: { input_tokens: 1, output_tokens: 1 },
    reasoningContent: null,
  }
}

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-brain-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A provider that only answers once `release()` is called, and rejects when aborted. */
function gatedProvider(name: string, model: string) {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const provider = new MockLLMProvider(name, model, async (req: LLMCompleteRequest) => {
    await Promise.race([
      gate,
      new Promise<never>((_, reject) => {
        req.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        )
      }),
    ])
    return ok(`from ${name}`)
  })
  return { provider, release: () => release() }
}

describe('per-candidate retries', () => {
  it('retries a transient failure with exponential backoff before giving up', async () => {
    vi.useFakeTimers()
    let calls = 0
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => {
        calls += 1
        if (calls < 3) throw new Error('rate limited')
        return ok('recovered')
      }),
    )

    const pending = brain.think([{ role: 'user', content: 'hi' }])
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(1999)
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toBe(3)

    await expect(pending).resolves.toMatchObject({ content: 'recovered' })
  })

  it('tries the active model three times and each fallback twice, then reports the last error', async () => {
    const counts = { primary: 0, backup: 0 }
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        counts.primary += 1
        throw new Error('HTTP 503 primary')
      }),
    )
    brain.registerProvider(
      new MockLLMProvider('backup', 'b1', () => {
        counts.backup += 1
        throw new Error('HTTP 429 backup')
      }),
    )
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })

    await expect(brain.think([{ role: 'user', content: 'hi' }])).rejects.toThrow('HTTP 429 backup')

    expect(counts).toEqual({ primary: 3, backup: 2 })
    expect(brain.currentProvider).toBe('primary')
  })

  it('does not retry a caller abort or an unregistered fallback', async () => {
    let calls = 0
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', async () => {
        calls += 1
        throw new Error('boom')
      }),
    )
    brain.configureFallbacks(['ghost/g1'])

    const controller = new AbortController()
    const pending = brain.think([{ role: 'user', content: 'hi' }], '', controller.signal)
    controller.abort(new Error('user cancelled'))
    await expect(pending).rejects.toThrow()

    expect(calls).toBe(1)
    expect(brain.modelConfigSnapshot().fallbacks).toEqual([])
  })

  it('adopts a fallback only after the active model is exhausted and records the cause', async () => {
    let backupCalls = 0
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        throw new Error('primary down')
      }),
    )
    brain.registerProvider(
      new MockLLMProvider('backup', 'b1', () => {
        backupCalls += 1
        if (backupCalls === 1) throw new Error('backup hiccup')
        return ok('from backup')
      }),
    )
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })

    const response = await brain.think([{ role: 'user', content: 'hi' }])

    expect(response.content).toBe('from backup')
    expect(brain.currentProvider).toBe('backup')
    expect(brain.currentModel).toBe('b1')
    expect(brain.getRecoveryTarget()).toEqual({ provider: 'primary', model: 'p1' })
    expect(brain.consumeSwitchCause()).toBe('fallback')
    expect(brain.consumeSwitchCause()).toBeNull()
  })
})

describe('fallback recovery probing', () => {
  function degraded(brain: Brain, primaryFails: () => boolean) {
    let primaryCalls = 0
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => {
        primaryCalls += 1
        if (primaryFails()) throw new Error('primary down')
        return ok('from primary')
      }),
    )
    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => ok('from backup')))
    brain.updateModelConfig({ fallbacks: ['backup/b1'] })
    return () => primaryCalls
  }

  it('waits at least 60 seconds before probing the primary again after a failed probe', async () => {
    let now = 1_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let primaryDown = true
    const brain = new Brain('primary', 'p1', { fallbackRecoverySeconds: 0, retryBackoffMs: 0 })
    const primaryCalls = degraded(brain, () => primaryDown)

    expect((await brain.think([{ role: 'user', content: '1' }])).content).toBe('from backup')
    expect(primaryCalls()).toBe(3)

    now += 1000
    expect((await brain.think([{ role: 'user', content: '2' }])).content).toBe('from backup')
    expect(primaryCalls()).toBe(4)
    expect(brain.getRecoveryTarget()).toEqual({ provider: 'primary', model: 'p1' })

    // The probe failed: the configured 0-second delay is raised to the minimum.
    now += FALLBACK_RECOVERY_MIN_DELAY_SECONDS * 1000 - 1
    expect((await brain.think([{ role: 'user', content: '3' }])).content).toBe('from backup')
    expect(primaryCalls()).toBe(4)
    now += 1
    expect((await brain.think([{ role: 'user', content: '4' }])).content).toBe('from backup')
    expect(primaryCalls()).toBe(5)
  })

  it('backs off exponentially and caps the probe interval at 30 minutes', async () => {
    let now = 1_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const brain = new Brain('primary', 'p1', {
      fallbackRecoverySeconds: 300,
      retryBackoffMs: 0,
    })
    const primaryCalls = degraded(brain, () => true)

    await brain.think([{ role: 'user', content: '1' }])
    expect(primaryCalls()).toBe(3)
    // First probe is due after the configured 300 seconds.
    now += 299_000
    await brain.think([{ role: 'user', content: '2' }])
    expect(primaryCalls()).toBe(3)

    // Every failed probe doubles the wait, capped at 30 minutes.
    const schedule: Array<[number, number]> = [
      [1, 4],
      [299, 4],
      [1, 5],
      [599, 5],
      [1, 6],
      [1199, 6],
      [1, 7],
      [1799, 7],
      [1, 8],
      [1799, 8],
      [1, 9],
    ]
    for (const [advanceSeconds, expectedCalls] of schedule) {
      now += advanceSeconds * 1000
      await brain.think([{ role: 'user', content: 'x' }])
      expect(primaryCalls()).toBe(expectedCalls)
    }
    expect(brain.getRecoveryTarget()).toEqual({ provider: 'primary', model: 'p1' })
  })

  it('switches back to the primary and reports a recovery once it answers again', async () => {
    let primaryDown = true
    const brain = new Brain('primary', 'p1', { fallbackRecoverySeconds: 0, retryBackoffMs: 0 })
    degraded(brain, () => primaryDown)

    await brain.think([{ role: 'user', content: '1' }])
    expect(brain.currentProvider).toBe('backup')

    primaryDown = false
    const response = await brain.think([{ role: 'user', content: '2' }])

    expect(response.content).toBe('from primary')
    expect(brain.currentProvider).toBe('primary')
    expect(brain.getRecoveryTarget()).toBeNull()
    expect(brain.consumeSwitchCause()).toBe('recovery')
  })
})

describe('model switch during an in-flight call', () => {
  it('retries the turn on the new model instead of failing it', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    const primary = gatedProvider('primary', 'p1')
    brain.registerProvider(primary.provider)
    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => ok('from backup')))

    const pending = brain.think([{ role: 'user', content: 'hi' }])
    await Promise.resolve()
    brain.switchModel('backup', 'b1')
    primary.release()

    await expect(pending).resolves.toMatchObject({ content: 'from backup' })
    expect(brain.currentProvider).toBe('backup')
    expect(brain.consumeSwitchCause()).toBeNull()
  })

  it('retries a summary that follows the main model on the new model', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    const primary = gatedProvider('primary', 'p1')
    brain.registerProvider(primary.provider)
    brain.registerProvider(new MockLLMProvider('backup', 'b1', () => ok('backup summary')))

    const pending = brain.summarize([{ role: 'user', content: 'hello' }])
    await Promise.resolve()
    brain.switchModel('backup', 'b1')
    primary.release()

    await expect(pending).resolves.toBe('backup summary')
  })

  it('does not abort a dedicated summary model', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('primary', 'p1', () => ok('main reply')))
    const dedicated = gatedProvider('backup', 'b-sum')
    brain.registerProvider(dedicated.provider)
    brain.updateModelConfig({ summary: { provider: 'backup', model: 'b-sum' } })

    const pending = brain.summarize([{ role: 'user', content: 'hello' }])
    await Promise.resolve()
    brain.switchModel('backup', 'b1')
    dedicated.release()

    // The summary model is unrelated to the switched main model.
    await expect(pending).resolves.toBe('from backup')
  })

  it('gives up after too many consecutive switches', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', async (req) => {
        await new Promise<never>((_, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          )
        })
        return ok('unreachable')
      }),
    )
    const pending = brain.think([{ role: 'user', content: 'hi' }])
    // Eight retries are allowed; the ninth interruption gives up.
    for (let i = 0; i < 9; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      brain.switchModel('primary', 'p1')
    }
    await expect(pending).rejects.toBeInstanceOf(ModelCallInterruptedError)
  })
})

describe('admin pause', () => {
  it('aborts the in-flight main call without retrying and keeps background calls running', async () => {
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    const gated = gatedProvider('primary', 'p1')
    brain.registerProvider(gated.provider)
    const pending = brain.think([{ role: 'user', content: 'hi' }])
    await Promise.resolve()

    expect(brain.suspendMainCalls()).toBe(1)
    await expect(pending).rejects.toBeInstanceOf(ModelCallSuspendedError)
    await expect(brain.think([{ role: 'user', content: 'again' }])).rejects.toBeInstanceOf(
      ModelCallSuspendedError,
    )
    gated.release()

    brain.resumeMainCalls()
    await expect(brain.think([{ role: 'user', content: 'resumed' }])).resolves.toMatchObject({
      content: 'from primary',
    })
  })
})

describe('model configuration validation', () => {
  function brainWithProviders() {
    const brain = new Brain('primary', 'p1')
    brain.registerProvider(
      new MockLLMProvider('primary', 'p1', () => ok('ok'), {
        supportsTools: (model) => model === 'p1',
        models: ['p1', 'p-text'],
      }),
    )
    brain.registerProvider(
      new MockLLMProvider('openrouter', 'or-1', () => ok('ok'), {
        models: ['or-1', 'anthropic/claude-3.5-sonnet'],
      }),
    )
    return brain
  }

  it('rejects a switch to an unknown provider or a model without tool use', () => {
    const brain = brainWithProviders()

    expect(() => brain.switchModel('ghost')).toThrow(ProviderNotFoundError)
    expect(() => brain.switchModel('primary', 'p-text')).toThrow(
      tr('brain.validation.model_tool_unsupported', { model: 'p-text', provider: 'primary' }),
    )
    expect(brain.modelConfigSnapshot()).toMatchObject({ provider: 'primary', model: 'p1' })

    brain.switchModel('primary')
    expect(brain.currentModel).toBe('p1')
    brain.switchModel('openrouter', 'anthropic/claude-3.5-sonnet')
    expect(brain.currentModel).toBe('anthropic/claude-3.5-sonnet')
  })

  it('throws on invalid fallbacks and leaves the whole configuration untouched', () => {
    const brain = brainWithProviders()
    const before = brain.modelConfigSnapshot()

    expect(() =>
      brain.updateModelConfig({ thinking_effort: 'high', fallbacks: ['ghost/g1'] }),
    ).toThrow(ProviderNotFoundError)
    expect(() => brain.updateModelConfig({ fallbacks: ['primary/'] })).toThrow(
      tr('brain.validation.fallback_invalid', { entry: 'primary/' }),
    )
    expect(() => brain.updateModelConfig({ fallbacks: ['   '] })).toThrow(
      tr('brain.validation.fallback_empty'),
    )
    expect(() => brain.updateModelConfig({ fallbacks: ['primary/p-text'] })).toThrow(
      ModelNotSupportedError,
    )
    expect(brain.modelConfigSnapshot()).toEqual(before)

    expect(
      brain.updateModelConfig({ fallbacks: ['openrouter/anthropic/claude-3.5-sonnet'] }).fallbacks,
    ).toEqual(['openrouter/anthropic/claude-3.5-sonnet'])
  })

  it('drops unresolvable fallbacks for startup configuration and runtime files', () => {
    const brain = brainWithProviders()
    expect(brain.configureFallbacks(['ghost/g1', 'primary/p1'])).toEqual(['primary/p1'])

    const tmp = makeTempDir('runtime')
    const file = path.join(tmp, 'model_runtime_config.json')
    writeFileSync(
      file,
      JSON.stringify({
        provider: 'openrouter',
        model: 'or-1',
        thinking_effort: 'low',
        fallbacks: ['ghost/g1', 'primary/p1'],
        summary: { provider: 'openrouter', model: 'or-1' },
      }),
      'utf8',
    )

    expect(brain.loadRuntimeModelConfigFile(file)).toBe(true)
    expect(brain.modelConfigSnapshot()).toMatchObject({
      provider: 'openrouter',
      model: 'or-1',
      thinking_effort: 'low',
      fallbacks: ['primary/p1'],
      summary: { provider: 'openrouter', model: 'or-1' },
    })

    writeFileSync(
      file,
      JSON.stringify({ provider: 'openrouter', model: 'or-1', fallbacks: ['primary/'] }),
      'utf8',
    )
    // A malformed entry is dropped too; the rest of the file still applies.
    expect(brain.loadRuntimeModelConfigFile(file)).toBe(true)
    expect(brain.modelConfigSnapshot()).toMatchObject({
      provider: 'openrouter',
      model: 'or-1',
      fallbacks: [],
    })
  })
})

describe('summary role', () => {
  it('uses the objective prompt with the context hint', async () => {
    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        requests.push(req)
        return ok('{"summary": "neutral text"}')
      }),
    )

    const summary = await brain.summarize([{ role: 'user', content: 'hello there' }], {
      contextHint: 'manual context',
    })

    expect(summary).toBe('neutral text')
    expect(requests[0]!.systemPrompt).toBe(
      tr('brain.summary.objective_prompt') +
        tr('brain.summary.objective_hint', { hint: 'manual context' }),
    )
    expect(String(requests[0]!.messages[0]!.content)).toContain('[user] hello there')
    expect(requests[0]!.thinkingEffort).toBe('none')
  })

  it('summarizes in first person when given the agent prompt and the spine', async () => {
    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        requests.push(req)
        return ok('I did it')
      }),
    )

    await brain.summarize([{ role: 'user', content: 'hello' }], {
      agentSystemPrompt: 'AGENT PROMPT',
      stmContext: [{ role: 'system', content: 'SPINE TEXT' }],
    })

    const request = requests[0]!
    expect(request.systemPrompt).toBe('AGENT PROMPT')
    expect(request.messages.map((m) => m.role)).toEqual(['system', 'system', 'user'])
    expect(String(request.messages[0]!.content)).toBe('SPINE TEXT')
    expect(String(request.messages[1]!.content)).toContain('[user] hello')
    expect(String(request.messages[2]!.content)).toContain(
      tr('brain.summary.subjective_instruction'),
    )
  })

  it('retries a dedicated summary model three times with thinking off by default', async () => {
    let calls = 0
    const brain = new Brain('primary', 'p1', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('primary', 'p1', () => ok('main')))
    const efforts: Array<string | null | undefined> = []
    brain.registerProvider(
      new MockLLMProvider('backup', 'b1', (req) => {
        efforts.push(req.thinkingEffort)
        calls += 1
        if (calls < 3) throw new Error('summary provider hiccup')
        return ok('dedicated summary')
      }),
    )
    brain.updateModelConfig({ summary: { provider: 'backup', model: 'b-sum' } })

    await expect(brain.summarize([{ role: 'user', content: 'hello' }])).resolves.toBe(
      'dedicated summary',
    )

    expect(calls).toBe(3)
    expect(efforts).toEqual(['none', 'none', 'none'])
    expect(brain.currentProvider).toBe('primary')
  })
})

describe('memory extraction prompts follow the catalog', () => {
  it('sends the localized fact-extraction and reconciliation prompts', async () => {
    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        requests.push(req)
        return '["fact"]'
      }),
    )

    configureLocale('en')
    await brain.extractFacts('User likes tea')
    expect(requests[0]!.systemPrompt).toBe(tr('memory.extract.facts_system'))
    expect(requests[0]!.systemPrompt).toContain('JSON array')

    configureLocale('zh-CN')
    await brain.extractFacts('User likes tea')
    expect(requests[1]!.systemPrompt).toBe(tr('memory.extract.facts_system'))
    expect(requests[1]!.systemPrompt).not.toContain('JSON array')
    expect(tr('memory.extract.reconcile_system')).toContain('"ADD", "UPDATE", "DELETE", "NONE"')
  })
})
