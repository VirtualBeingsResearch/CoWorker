import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentRuntime,
  Brain,
  Identity,
  MockLLMProvider,
  SpriteManager,
  summarizeUsageReportForSubject,
  SystemPromptBuilder,
  ToolRegistry,
  UsageStatsStore,
} from '@coworker/core'
import { InMemoryMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'

describe('UsageStatsStore.merge', () => {
  it('sums raw counters across stores and recomputes ratios', () => {
    const main = new UsageStatsStore(':memory:')
    main.recordLlmCall({
      scope: 'main',
      provider: 'prov',
      model: 'm1',
      usage: { input_tokens: 200, output_tokens: 50, cached_tokens: 100, reasoning_tokens: 10 },
      durationMs: 2_000,
    })
    const sprite = new UsageStatsStore(':memory:')
    sprite.recordLlmCall({
      scope: 'main',
      provider: 'prov',
      model: 'm1',
      usage: { input_tokens: 300, output_tokens: 70, cached_tokens: 0, reasoning_tokens: 20 },
      durationMs: 6_000,
    })
    sprite.recordToolCall({ toolName: 'read_file', isError: false, scope: 'main' })

    const merged = UsageStatsStore.merge([main, sprite])
    const report = merged.report()

    expect(report.lifetime.llm_calls).toBe(2)
    expect(report.lifetime.input_tokens).toBe(500)
    expect(report.lifetime.output_tokens).toBe(120)
    // Ratios are computed from the merged raw counters, not averaged.
    expect(report.lifetime.cache_rate).toBeCloseTo(100 / 500, 5)
    expect(report.lifetime.avg_thinking_seconds).toBeCloseTo(4, 3)
    expect(report.lifetime.tool_calls).toBe(1)
    // Merged stores never write back to the sources.
    expect(main.report().lifetime.input_tokens).toBe(200)
    expect(sprite.report().lifetime.input_tokens).toBe(300)
  })

  it('merges per-scope buckets, daily buckets, and the earliest compression tracking date', () => {
    const left = new UsageStatsStore(':memory:')
    left.recordBubbleOutcome({ scope: 'bubble', status: 'done', cycles: 2, elapsedSeconds: 12 })
    left.recordCompression({ trigger: 'automatic', messagesCompressed: 4 })
    const right = new UsageStatsStore(':memory:')
    right.recordBubbleOutcome({
      scope: 'subconscious:explore',
      status: 'error',
      cycles: 1,
      elapsedSeconds: 3,
    })

    const merged = UsageStatsStore.merge([left, right])
    const report = merged.report()

    expect(report.lifetime.bubble_runs).toBe(2)
    expect(report.lifetime.by_scope['bubble']?.bubble_runs).toBe(1)
    // The historical per-mode key folds into the canonical `subconscious` bucket.
    expect(report.lifetime.by_scope['subconscious']?.bubble_runs).toBe(1)
    expect(report.lifetime.by_scope['subconscious:explore']).toBeUndefined()
    expect(report.lifetime.memory_compressions).toBe(1)
    expect(report.compression_tracking_since).toBeTruthy()
    expect(report.today.bubble_runs).toBe(2)
  })
})

describe('summarizeUsageReportForSubject', () => {
  it('extracts compact per-window metrics with non-empty scope entries', () => {
    const store = new UsageStatsStore(':memory:')
    store.recordLlmCall({
      scope: 'main',
      provider: 'prov',
      model: 'm1',
      usage: { input_tokens: 100, output_tokens: 20 },
    })
    store.recordBubbleOutcome({ scope: 'bubble', status: 'done', cycles: 1, elapsedSeconds: 5 })
    const report = store.report()

    const summary = summarizeUsageReportForSubject(
      { id: 'spr_demo', kind: 'sprite', sprite_id: 'spr_demo', name: 'Demo', status: 'active' },
      report,
    )

    expect(summary.id).toBe('spr_demo')
    expect(summary.lifetime.total_tokens).toBe(120)
    expect(summary.lifetime.bubble_runs).toBe(1)
    expect(summary.today.by_scope['main']?.total_tokens).toBe(120)
    expect(summary.today.by_scope['bubble']?.bubble_runs).toBe(1)
    // Empty scopes are omitted from the compact summary.
    expect(summary.today.by_scope['vision']).toBeUndefined()
  })
})

describe('sprite memory_extract usage attribution', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('records memory_extract LLM usage on the sprite that triggered the write instead of the main line', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-sprite-extract-'))
    dirs.push(tmp)

    const hostUsage = new UsageStatsStore(':memory:')
    const hostBrain = new Brain('mock', 'm1')
    hostBrain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: '["User prefers green tea"]',
        toolCalls: [],
        stopReason: 'end_turn' as const,
        usage: { input_tokens: 120, output_tokens: 30 },
        model: 'm1',
        provider: 'mock',
        reasoningContent: '',
      })),
    )
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
      extractor: hostBrain,
    })
    await memory.init()
    const identity = new Identity(path.join(tmp, 'identity'))
    const mainRuntime = new AgentRuntime({
      brain: hostBrain,
      memory,
      tools: new ToolRegistry(),
      systemPromptBuilder: new SystemPromptBuilder({ identity }),
      identityName: 'Main',
      usageStats: hostUsage,
      idleSleepSeconds: 0,
    })

    const sprites = new SpriteManager({
      dataDir: tmp,
      brain: hostBrain,
      memory,
      workspaceRoot: tmp,
      hostName: 'Main',
      startLoops: false,
    })
    try {
      const handle = sprites.create({
        id: 'spr_tea',
        name: 'Tea',
        role: 'Tracks tea preferences',
      })
      await handle.memory.write('Remember that the user prefers green tea.', { infer: true })

      const spriteReport = handle.usageStats!.report()
      const hostReport = hostUsage.report()

      expect(spriteReport.lifetime.by_scope['memory_extract']?.llm_calls).toBeGreaterThanOrEqual(1)
      expect(spriteReport.lifetime.by_scope['memory_extract']?.input_tokens).toBe(120)
      expect(spriteReport.lifetime.by_scope['memory_extract']?.output_tokens).toBe(30)
      expect(hostReport.lifetime.llm_calls).toBe(0)
      // `memory_extract` is a default scope now, so the host reports a zero
      // bucket instead of omitting the key.
      expect(hostReport.lifetime.by_scope['memory_extract']?.llm_calls).toBe(0)
    } finally {
      await sprites.stopAll()
      mainRuntime.close()
      await memory.close()
    }
  })
})
