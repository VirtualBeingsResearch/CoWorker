import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Brain,
  InteractionLogger,
  InteractionLogStore,
  MemoryBlockTree,
  MockLLMProvider,
  ShortTermMemory,
  configureLogging,
  estimateContentTokens,
  estimateTextTokens,
  formatSpanLabel,
  resetLogging,
} from '../src/index.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = path.join(
    os.tmpdir(),
    `coworker-tree-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('tokenUtils & MemoryBlockTree', () => {
  it('estimates CJK, ASCII, numbers, and multimodal content tokens accurately', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens('你好世界')).toBe(4)
    expect(estimateTextTokens('Hello 12345')).toBe(2)
    expect(estimateTextTokens('Understanding 12345')).toBe(4)
    expect(
      estimateContentTokens([
        { type: 'text', text: '测试' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: '' } },
      ]),
    ).toBe(2 + 1000 + 2500)
  })

  it('performs Fibonacci carry merges, prunes descendants, and preserves t_start/t_end envelope', async () => {
    const tree = new MemoryBlockTree({ spineCapTokens: 4000, leafBudgetTokens: 400, reachDepth: 2 })
    // With 4000 cap and 400 leaf budget, mMax = floor(4000 / 412) = 9, levelCap K = 3 (Fib(6)-1 = 7 <= 9)
    // Level allowances for K=3: L0 <= Fib(4)=3, L1 <= Fib(3)=2, L2 <= Fib(2)=1, L3 <= Fib(1)=1
    const summarize = async (text: string) => ({
      content: `merged digest (${text.length} chars)`,
      contentOutputTokens: 120,
    })

    for (let i = 0; i < 5; i += 1) {
      await tree.promoteLeaf(
        {
          level: 0,
          t_start: `2026-11-26T0${i}:00:00.000Z`,
          t_end: `2026-11-26T0${i}:30:00.000Z`,
          msg_count: 10,
          summary: `leaf-${i} summary`,
          token_estimate: 50,
          token_count_source: 'exact',
          raw_available: true,
          children: [],
        },
        summarize,
      )
    }

    // 5 leaves with L0 allowance 3 -> oldest two merged into L1
    expect(tree.nodes.length).toBeLessThanOrEqual(4)
    expect(tree.nodes[0]?.level).toBe(1)
    expect(tree.nodes[0]?.t_start).toBe('2026-11-26T00:00:00.000Z')
    expect(tree.nodes[0]?.t_end).toBe('2026-11-26T01:30:00.000Z')
    expect(tree.nodes[0]?.msg_count).toBe(20)
    expect(tree.nodes[0]?.token_estimate).toBe(120)
    expect(tree.nodes[0]?.token_count_source).toBe('exact')
    expect(tree.nodes[0]?.children).toHaveLength(2)

    const rendered = tree.render()
    expect(rendered[0]?.role).toBe('system')
    expect(rendered[0]?.content).toContain(
      formatSpanLabel('2026-11-26T00:00:00.000Z', '2026-11-26T01:30:00.000Z'),
    )
  })

  it('warns when a summary is still over budget once the retries run out', async () => {
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const tree = new MemoryBlockTree({
      spineCapTokens: 4000,
      leafBudgetTokens: 400,
      summaryBudgetRetries: 1,
      summaryBudgetTolerance: 0,
    })
    // Every call answers with 401 exact tokens: one more than the budget allows.
    const oversize = async () => ({ content: 'x'.repeat(2401), contentOutputTokens: 401 })

    await tree.summarizeWithBudget('material', 'hint', 400, oversize)
    const leaf = await tree.summarizeMessagesWithBudget(
      [{ role: 'user', content: 'raw material' }],
      'context',
      400,
      oversize,
    )

    const overBudget = lines.filter((line) => line.includes('over budget after retries'))
    expect(overBudget).toEqual([
      expect.stringMatching(
        /^\d{2}:\d{2}:\d{2} \| WARNING\s+\| \[core\.memoryTree\] Memory tree summary remained over budget after retries: 401>400 tokens$/,
      ),
      expect.stringMatching(
        /^\d{2}:\d{2}:\d{2} \| WARNING\s+\| \[core\.memoryTree\] Memory tree leaf summary remained over budget after retries: 401>400 tokens$/,
      ),
    ])
    // A leaf that stays over budget is handed back unchanged for promoteLeaf to clamp.
    expect(leaf).toMatchObject({ tokenEstimate: 401, tokenCountSource: 'exact' })
  })

  it('loads Python-compatible short_term_snapshot.json and supports Fibonacci compress + reload', async () => {
    const tmp = makeTempDir('snapshot')
    const jsonPath = path.join(tmp, 'short_term_snapshot.json')

    // Seed a Python-compatible short_term_snapshot.json (including legacy node without token_estimate)
    writeFileSync(
      jsonPath,
      JSON.stringify({
        primary: [
          {
            role: 'user',
            content: 'legacy snap message',
            timestamp: '2026-11-26T12:55:00.000Z',
            source: 'weixin',
          },
        ],
        pinned_items: [],
        threads: {
          'weixin:user1': { thread_id: 'th_1', participant_id: 'weixin:user1' },
        },
        active_provider: 'mock',
        active_model: 'm1',
        tree: {
          nodes: [
            {
              id: 'node_legacy',
              level: 0,
              t_start: '2026-11-25T13:33:08.000Z',
              t_end: '2026-11-26T12:52:25.036Z',
              msg_count: 318,
              summary: '历史记忆摘要文本内容，包含中文与 ASCII summary。',
              raw_available: true,
              children: [],
            },
          ],
        },
      }),
      'utf8',
    )

    const stm = new ShortTermMemory(jsonPath, { maxTokens: 16_000, treeSpineCapFraction: 0.25 })
    cleanups.push(() => stm.close())
    expect(stm.all()).toHaveLength(1)
    expect(stm.getModelState()).toMatchObject({ activeProvider: 'mock', activeModel: 'm1' })
    const loaded = stm.listTreeNodes()
    expect(loaded).toHaveLength(1)
    expect(loaded[0]).toMatchObject({
      id: 'node_legacy',
      level: 0,
      t_start: '2026-11-25T13:33:08.000Z',
      t_end: '2026-11-26T12:52:25.036Z',
      msg_count: 318,
      token_count_source: 'estimated',
      raw_available: true,
      children: [],
    })
    expect(loaded[0]!.token_estimate).toBeGreaterThan(0)
    expect(Number.isFinite(loaded[0]!.token_estimate)).toBe(true)

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: 'New compressed node summary',
        toolCalls: [],
        stopReason: 'end_turn',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 100, output_tokens: 42, reasoning_tokens: 10 },
        reasoningContent: null,
      })),
    )

    stm.append({ role: 'user', content: 'hello new turn', timestamp: '2026-11-26T13:00:00.000Z' })
    stm.append({
      role: 'assistant',
      content: 'reply new turn',
      timestamp: '2026-11-26T13:01:00.000Z',
    })
    const compressed = await stm.compressMessages(brain, { trigger: 'admin' })
    expect(compressed).toBe(3)

    const reloaded = new ShortTermMemory(jsonPath, {
      maxTokens: 16_000,
      treeSpineCapFraction: 0.25,
    })
    cleanups.push(() => reloaded.close())
    expect(reloaded.listTreeNodes()).toHaveLength(2)
    expect(reloaded.listTreeNodes()[1]).toMatchObject({
      level: 0,
      t_start: '2026-11-26T12:55:00.000Z',
      t_end: '2026-11-26T13:01:00.000Z',
      msg_count: 3,
      token_estimate: 32,
      token_count_source: 'exact',
    })
    const diskJson = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
      threads: Record<string, unknown>
      tree: { nodes: unknown[] }
    }
    expect(diskJson.threads['weixin:user1']).toBeDefined()
    expect(diskJson.tree.nodes).toHaveLength(2)
  })

  it('backfills balanced tree from InteractionLogStore while preserving post-cutoff nodes', async () => {
    const tmp = makeTempDir('backfill')
    const logPath = path.join(tmp, 'interactions.jsonl')
    const logger = new InteractionLogger(logPath)
    for (let i = 0; i < 16; i += 1) {
      logger.logMessageIn({
        participant_id: 'u1',
        content: `message ${i}: ${'X'.repeat(600)}`,
        source: 'rest',
      })
    }
    const store = new InteractionLogStore(tmp)

    const stm = new ShortTermMemory(undefined, { maxTokens: 8000, treeSpineCapFraction: 0.3 })
    // Existing primary tail starts in the future relative to logged history
    stm.append({ role: 'user', content: 'future tail', timestamp: '2099-01-01T00:00:00.000Z' })
    // Existing tree node ending after cutoff should be kept
    stm.setTreeNodes([
      {
        id: 'post_node',
        level: 0,
        t_start: '2099-01-01T00:00:00.000Z',
        t_end: '2099-01-01T00:05:00.000Z',
        msg_count: 1,
        summary: 'post cutoff summary',
        token_estimate: 10,
        token_count_source: 'estimated',
        raw_available: true,
        children: [],
      },
    ])

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: 'Backfill digest summary',
        toolCalls: [],
        stopReason: 'end_turn',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 50, output_tokens: 25 },
        reasoningContent: null,
      })),
    )

    const built = await stm.backfillTreeOnline(brain, store, 3, 2)
    expect(built).toBeGreaterThanOrEqual(2)
    expect(stm.backfillProgress.running).toBe(false)
    expect(stm.listTreeNodes().some((n) => n.id === 'post_node')).toBe(true)
    expect(stm.listTreeNodes().every((n) => n.t_start.length > 0 && n.token_estimate > 0)).toBe(
      true,
    )
  })

  it('detects budget shrinkage with needsRebalance and rebalances + persists tree across restart', async () => {
    const tmp = makeTempDir('rebalance')
    const dbPath = path.join(tmp, 'short_term_snapshot.json')

    const stm = new ShortTermMemory(dbPath, { maxTokens: 3200, treeSpineCapFraction: 0.3 })
    cleanups.push(() => stm.close())
    stm.setTreeNodes([
      {
        id: 'n1',
        level: 0,
        t_start: '2026-11-26T00:00:00.000Z',
        t_end: '2026-11-26T01:00:00.000Z',
        msg_count: 10,
        summary: '长'.repeat(600),
        token_estimate: 600,
        token_count_source: 'estimated',
        raw_available: true,
        children: [],
      },
      {
        id: 'n2',
        level: 0,
        t_start: '2026-11-26T01:00:00.000Z',
        t_end: '2026-11-26T02:00:00.000Z',
        msg_count: 10,
        summary: 'second node summary',
        token_estimate: 40,
        token_count_source: 'estimated',
        raw_available: true,
        children: [],
      },
      {
        id: 'n3',
        level: 0,
        t_start: '2026-11-26T02:00:00.000Z',
        t_end: '2026-11-26T03:00:00.000Z',
        msg_count: 10,
        summary: 'third node summary',
        token_estimate: 40,
        token_count_source: 'estimated',
        raw_available: true,
        children: [],
      },
      {
        id: 'n4',
        level: 0,
        t_start: '2026-11-26T03:00:00.000Z',
        t_end: '2026-11-26T04:00:00.000Z',
        msg_count: 10,
        summary: 'fourth node summary',
        token_estimate: 40,
        token_count_source: 'estimated',
        raw_available: true,
        children: [],
      },
    ])
    expect(stm.tree.needsRebalance()).toBe(true)

    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', () => ({
        content: 'Compact rebalanced summary',
        toolCalls: [],
        stopReason: 'end_turn',
        model: 'm1',
        provider: 'mock',
        usage: { input_tokens: 40, output_tokens: 18 },
        reasoningContent: null,
      })),
    )

    const changed = await stm.rebalanceTreeIfNeeded(brain)
    expect(changed).toBe(true)
    expect(stm.listTreeNodes().length).toBeLessThan(4)
    expect(stm.tree.needsRebalance()).toBe(false)

    const reloaded = new ShortTermMemory(dbPath, { maxTokens: 3200, treeSpineCapFraction: 0.3 })
    cleanups.push(() => reloaded.close())
    expect(reloaded.listTreeNodes().length).toBe(stm.listTreeNodes().length)
    expect(reloaded.tree.needsRebalance()).toBe(false)
  })
})
