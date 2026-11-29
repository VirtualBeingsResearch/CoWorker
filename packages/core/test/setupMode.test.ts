import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  MockLLMProvider,
  NoActiveModelError,
  ShortTermMemory,
  UsageStatsStore,
  tr,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-setup-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function makeMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new SqliteMemoryStore(':memory:'),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

const ok = (provider: string) => ({
  content: provider,
  toolCalls: [],
  stopReason: 'end_turn' as const,
  model: `${provider}-m1`,
  provider,
  usage: { input_tokens: 1, output_tokens: 1 },
  reasoningContent: null,
})

/** A brain like the CLI builds it: providers are registered, none is chosen. */
function unselectedBrain(): { brain: Brain; calls: string[] } {
  const calls: string[] = []
  const brain = new Brain('', '', {
    retryBackoffMs: 0,
    messageTimePrefix: false,
    autoActivateProvider: false,
  })
  for (const name of ['first', 'second']) {
    brain.registerProvider(
      new MockLLMProvider(name, `${name}-m1`, () => {
        calls.push(name)
        return ok(name)
      }),
    )
  }
  return { brain, calls }
}

function snapshotWithModel(
  dir: string,
  model: { activeProvider: string; activeModel: string; preferred?: [string, string] },
): string {
  const file = path.join(dir, 'short_term_snapshot.json')
  const seed = new ShortTermMemory(file)
  seed.append({ role: 'user', content: 'earlier message', source: 'rest' })
  seed.saveModelState({
    activeProvider: model.activeProvider,
    activeModel: model.activeModel,
    preferredProvider: model.preferred?.[0] ?? '',
    preferredModel: model.preferred?.[1] ?? '',
  })
  seed.close()
  return file
}

describe('a provider is only activated by an explicit choice', () => {
  it('registers every provider without picking one when no default was configured', () => {
    const { brain } = unselectedBrain()

    expect(brain.listProviders()).toEqual(['first', 'second'])
    expect(brain.currentProvider).toBe('')
    expect(brain.currentModel).toBe('')
    expect(brain.modelConfigSnapshot()).toMatchObject({ provider: '', model: '' })

    // Re-registering (the admin's hot reload) does not pick one either.
    brain.upsertProvider(new MockLLMProvider('third', 'third-m1', () => ok('third')))
    expect(brain.currentProvider).toBe('')
    expect(brain.listProviders()).toEqual(['first', 'second', 'third'])
  })

  it('keeps activating the first provider when nothing opts out', () => {
    const brain = new Brain('', '', { retryBackoffMs: 0 })
    brain.registerProvider(new MockLLMProvider('only', 'only-m1', () => ok('only')))

    expect(brain.currentProvider).toBe('only')
    expect(brain.currentModel).toBe('only-m1')
  })

  it('activates a provider when it is selected explicitly', async () => {
    const { brain, calls } = unselectedBrain()

    brain.switchModel('second', 'second-m1')
    const response = await brain.think([{ role: 'user', content: 'hi' }])

    expect(brain.currentProvider).toBe('second')
    expect(response.provider).toBe('second')
    expect(calls).toEqual(['second'])
  })

  it('says that no model is active instead of naming an empty provider', async () => {
    const { brain, calls } = unselectedBrain()
    const expected = tr('brain.validation.no_active_model')

    await expect(brain.think([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      NoActiveModelError,
    )
    await expect(brain.think([{ role: 'user', content: 'hi' }])).rejects.toThrow(expected)
    // Roles that follow the main model fail the same way, without any call.
    await expect(brain.summarize([{ role: 'user', content: 'hi' }])).rejects.toThrow(expected)
    await expect(brain.extractFacts('fact')).rejects.toThrow(expected)

    expect(calls).toEqual([])
    expect(expected).not.toBe('brain.validation.no_active_model')
  })

  it('gives a bubble the same rule as its parent', () => {
    const { brain } = unselectedBrain()

    const bubbleBrain = brain.cloneForBubble()

    expect(bubbleBrain.currentProvider).toBe('')
    bubbleBrain.registerProvider(new MockLLMProvider('late', 'late-m1', () => ok('late')))
    expect(bubbleBrain.currentProvider).toBe('')
  })
})

describe('the model recorded in the snapshot', () => {
  it('is restored whenever a snapshot is restored, not only after a requested restart', async () => {
    const dir = makeTempDir('manual-restart')
    const file = snapshotWithModel(dir, { activeProvider: 'second', activeModel: 'second-m1' })
    const { brain } = unselectedBrain()

    // A plain stop and start: nothing says "restart", and no default is configured.
    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      shortTermDbPath: file,
      setupMode: true,
    })
    cleanups.push(() => runtime.close())

    expect(runtime.startupReason).toBe('start')
    expect(runtime.snapshotRestored).toBe(true)
    expect(runtime.restoredSnapshotModel).toBe(true)
    expect(brain.currentProvider).toBe('second')
    expect(brain.currentModel).toBe('second-m1')
    // The agent has a model to run on, so it does not wait for a setup.
    expect(runtime.state.setup_mode).toBe(false)
  })

  it('keeps the agent in setup mode when that provider is no longer registered', async () => {
    const dir = makeTempDir('gone')
    const file = snapshotWithModel(dir, {
      activeProvider: 'retired',
      activeModel: 'retired-m1',
      preferred: ['first', 'first-m1'],
    })
    const { brain } = unselectedBrain()
    const usageStats = new UsageStatsStore(':memory:')
    cleanups.push(() => usageStats.close())
    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      shortTermDbPath: file,
      setupMode: true,
      usageStats,
    })
    cleanups.push(() => runtime.close())

    expect(runtime.restoredSnapshotModel).toBe(false)
    expect(brain.currentProvider).toBe('')
    expect(runtime.state.setup_mode).toBe(true)
    // The fallback state belongs to the restored model; it is not restored alone.
    expect(brain.getRecoveryTarget()).toBeNull()
    expect(runtime.scheduleTreeRebalance()).toBe(false)
  })

  it('restores the fallback state together with the model', async () => {
    const dir = makeTempDir('fallback')
    const file = snapshotWithModel(dir, {
      activeProvider: 'second',
      activeModel: 'second-m1',
      preferred: ['first', 'first-m1'],
    })
    const { brain } = unselectedBrain()

    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      shortTermDbPath: file,
    })
    cleanups.push(() => runtime.close())

    expect(brain.currentProvider).toBe('second')
    expect(brain.getRecoveryTarget()).toEqual({ provider: 'first', model: 'first-m1' })
    expect(runtime.restoredSnapshotModel).toBe(true)
  })

  it('is not looked for without a snapshot', async () => {
    const { brain } = unselectedBrain()
    const runtime = new AgentRuntime({
      brain,
      memory: await makeMemory(),
      setupMode: true,
    })
    cleanups.push(() => runtime.close())

    expect(runtime.snapshotRestored).toBe(false)
    expect(runtime.restoredSnapshotModel).toBe(false)
    expect(runtime.state.setup_mode).toBe(true)
  })
})
