import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import {
  canonicalEntityId,
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryEngine,
  NoopEmbedder,
} from '@coworker/memory'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentRuntime,
  Brain,
  createMemoryTools,
  MockLLMProvider,
  ToolRegistry,
} from '../src/index.js'
import type { Tool } from '../src/tools/registry.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-graph-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

async function newMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

function newestSnapshot(dir: string): string {
  const names = readdirSync(dir)
    .map((name) => ({ name, mtime: statSync(path.join(dir, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)
  const newest = names[0]
  if (!newest) throw new Error(`no snapshot in ${dir}`)
  return path.join(dir, newest.name)
}

function registryWith(memory: MemoryEngine, snapshotDir?: string): ToolRegistry {
  const registry = new ToolRegistry()
  registry.registerMany(
    createMemoryTools(memory, {
      snapshotDir: snapshotDir ?? path.join(tempDir(), 'qmem'),
    }),
  )
  return registry
}

async function groundedMemory(): Promise<{
  memory: MemoryEngine
  snapshotDir: string
  relationId: string
  evidenceId: string
}> {
  const memory = await newMemory()
  const snapshotDir = path.join(tempDir(), 'qmem')
  const registry = registryWith(memory, snapshotDir)
  const relation = await registry.invoke('w1', 'manage_memory', {
    action: 'write',
    content: '小王正在跟进支付重构项目，项目依赖 Redis 集群缓存。',
    category: 'knowledge',
    relations: ['小王 | 跟进 | 支付重构项目', '支付重构项目 | 依赖 | Redis 集群'],
  })
  const relationId = relation.recalled_memory_ids![0]!
  const evidence = await registry.invoke('w2', 'manage_memory', {
    action: 'write',
    content: 'cluster version 7.2 improves hit rate by 30 percent',
    category: 'knowledge',
    tags: ['cache'],
  })
  const evidenceId = evidence.recalled_memory_ids![0]!
  // The evidence memory records a relation of its own, so graph hydration must
  // fetch it through its id rather than through the ranked search.
  await registry.invoke('w3', 'manage_memory', {
    action: 'update',
    memory_id: evidenceId,
    content: 'cluster version 7.2 improves hit rate by 30 percent',
    relations: ['Redis 集群 | 缓存 | 支付重构项目'],
  })
  return { memory, snapshotDir, relationId, evidenceId }
}

describe('manage_memory relations and query_memory graph recall', () => {
  it('forwards relations, walks two hops, and hydrates evidence in both locales', async () => {
    const { memory, snapshotDir } = await groundedMemory()
    const registry = registryWith(memory, snapshotDir)
    const query = registry.get('query_memory') as Tool

    for (const locale of ['zh-CN', 'en'] as const) {
      const out = text(
        await withLocale(locale, () =>
          query.execute({ query: '小王跟进的项目是否受缓存影响' }, {}),
        ),
      )
      const graphTitle = withLocale(locale, () => tr('memory.query.graph_title'))
      expect(out, locale).toContain(withLocale(locale, () => tr('memory.query.long_title')))
      expect(out, locale).toContain(graphTitle)
      expect(out, locale).toContain('小王')
      expect(out, locale).toContain('支付重构项目')
      expect(out, locale).toContain('Redis 集群')
      // The evidence memory was not a ranked hit; the relation hydrated it.
      expect(out, locale).toContain('cluster version 7.2 improves hit rate by 30 percent')

      const snapshot = readFileSync(newestSnapshot(snapshotDir), 'utf8')
      expect(snapshot, locale).toContain(graphTitle)
      expect(snapshot, locale).toContain('cluster version 7.2 improves hit rate by 30 percent')
    }
  })
})

describe('automatic recall with entity relations', () => {
  function runtimeWith(memory: MemoryEngine): AgentRuntime {
    const brain = new Brain('mock', 'm1', { messageTimePrefix: false })
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const runtime = new AgentRuntime({ brain, memory })
    cleanups.push(() => runtime.close())
    return runtime
  }

  it('appends a one-hop active relation block even when no memory is ranked', async () => {
    const store = new InMemoryMemoryStore()
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())
    // The relation is recorded without a memory row, so the vector/lexical
    // search returns nothing and only the graph can recall it.
    await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
      { sourceMemoryId: 'archived-memory' },
    )

    const runtime = runtimeWith(memory)
    runtime.enqueue({
      sender_id: 'alice',
      content: '小王在做什么？',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()

    const recalled = runtime.shortTerm.all().filter((m) => m.source === 'auto_recall')
    expect(recalled).toHaveLength(1)
    expect(recalled[0]!.content).toContain(tr('loop.auto_recall_relations_title'))
    expect(recalled[0]!.content).toContain('小王')
    expect(recalled[0]!.content).toContain('支付重构项目')
    expect(recalled[0]!.content).not.toContain(tr('loop.auto_recall_title'))
  })

  it('stays disabled on the file backend but still writes the entity card', async () => {
    const root = tempDir()
    const store = new FileMemoryStore(path.join(root, 'long_term'))
    const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await memory.init()
    cleanups.push(() => memory.close())
    await memory.write('项目周报已归档', {
      relations: ['小王 | 跟进 | 支付重构项目'],
    })
    expect(memory.supportsSearch).toBe(false)
    expect(
      readFileSync(path.join(root, 'entities', 'main', `${canonicalEntityId('小王')}.md`), 'utf8'),
    ).toContain('支付重构项目')

    const runtime = runtimeWith(memory)
    runtime.enqueue({
      sender_id: 'alice',
      content: '小王在做什么？',
      conversation_id: null,
      source: 'rest',
    })
    await runtime.stepOnce()
    expect(runtime.shortTerm.all().filter((m) => m.source === 'auto_recall')).toEqual([])
  })
})

describe('prefix cache safety', () => {
  it('exposes an identical manage_memory schema to the main line and a full-mode bubble', async () => {
    const memory = await newMemory()
    const main = new ToolRegistry()
    main.registerMany(createMemoryTools(memory))
    // A full-context bubble shares the parent registry through a scoped view
    // with no hidden intercepted tools (bubbleLoop does the same).
    const fullBubble = main.scoped({ replacements: [] })
    const definition = (registry: ToolRegistry) =>
      registry.definitions().find((tool) => tool.name === 'manage_memory')!

    expect(JSON.stringify(definition(fullBubble))).toBe(JSON.stringify(definition(main)))
    const parameters = definition(main).parameters as {
      properties: Record<string, unknown>
      required: string[]
    }
    expect(parameters.properties['relations']).toEqual({
      type: 'array',
      items: { type: 'string' },
    })
    // One tiny static field, no new tool and no per-context variation.
    expect(Object.keys(parameters.properties)).toEqual([
      'action',
      'content',
      'memory_id',
      'category',
      'tags',
      'supersedes',
      'relations',
      'infer',
      'owner',
      'scope',
    ])
  })
})
