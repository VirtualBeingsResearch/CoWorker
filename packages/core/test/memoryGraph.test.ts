import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import {
  canonicalEntityId,
  FileMemoryStore,
  InMemoryMemoryStore,
  MAIN_MEMORY_OWNER,
  MemoryEngine,
  NoopEmbedder,
  spriteMemoryOwner,
  type MemoryAccess,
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

function registryWith(memory: MemoryAccess, snapshotDir?: string): ToolRegistry {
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
    relations: [
      { subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' },
      { subject: '支付重构项目', predicate: '依赖', object: 'Redis 集群' },
    ],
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
    relations: [{ subject: 'Redis 集群', predicate: '缓存', object: '支付重构项目' }],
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

describe('standard relation objects', () => {
  it('accepts objects on write, update, and standalone relate', async () => {
    const memory = await newMemory()
    const registry = registryWith(memory)
    const write = await registry.invoke('w1', 'manage_memory', {
      action: 'write',
      content: '小王负责支付重构项目',
      relations: [{ subject: ' 小王 ', predicate: ' 负责 ', object: ' 支付重构项目 ' }],
    })
    expect(write.is_error).toBe(false)

    let graph = await memory.queryGraph({
      owners: [MAIN_MEMORY_OWNER],
      query: '小王负责支付重构项目',
    })
    expect(graph.edges).toMatchObject([
      { subject_name: '小王', predicate: '负责', object_name: '支付重构项目' },
    ])

    const memoryId = write.recalled_memory_ids![0]!
    const update = await registry.invoke('w2', 'manage_memory', {
      action: 'update',
      memory_id: memoryId,
      content: '小王负责支付重构项目，并跟进验收',
      relations: [{ subject: '小王', predicate: '跟进', object: '支付重构项目' }],
    })
    expect(update.is_error).toBe(false)

    const added = await registry.invoke('w3', 'manage_memory', {
      action: 'relate',
      relations: [{ subject: '支付重构项目', predicate: '依赖', object: 'Redis 集群' }],
    })
    expect(added.is_error).toBe(false)
    expect(added.content).toBe(tr('memory.query.related', { added: 1, invalidated: 0 }))

    const closed = await registry.invoke('w4', 'manage_memory', {
      action: 'relate',
      relations: [
        { subject: '支付重构项目', predicate: '依赖', object: 'Redis 集群', op: 'invalidate' },
      ],
    })
    expect(closed.is_error).toBe(false)
    expect(closed.content).toBe(tr('memory.query.related', { added: 0, invalidated: 1 }))

    graph = await memory.queryGraph({
      owners: [MAIN_MEMORY_OWNER],
      query: '支付重构项目依赖 Redis 集群',
    })
    expect(graph.edges.map((edge) => edge.object_name)).not.toContain('Redis 集群')

    const historical = await memory.queryGraph({
      owners: [MAIN_MEMORY_OWNER],
      query: '支付重构项目依赖 Redis 集群',
      start: '2000-01-01T00:00:00.000Z',
      end: '2100-01-01T00:00:00.000Z',
    })
    expect(historical.edges.map((edge) => edge.object_name)).toContain('Redis 集群')
  })

  it('verifies memory_id and links it as the relation source', async () => {
    const memory = await newMemory()
    const registry = registryWith(memory)
    const stored = await memory.write('source memory')
    const memoryId = stored.ids[0]!

    const related = await registry.invoke('r1', 'manage_memory', {
      action: 'relate',
      memory_id: memoryId,
      relations: [{ subject: 'Alpha', predicate: 'owns', object: 'Beta', op: 'add' }],
    })
    expect(related.is_error).toBe(false)

    const graph = await memory.queryGraph({
      owners: [MAIN_MEMORY_OWNER],
      query: 'Alpha owns Beta',
    })
    expect(graph.edges).toHaveLength(1)
    expect(graph.edges[0]!.source_memory_id).toBe(memoryId)

    const missing = await registry.invoke('r2', 'manage_memory', {
      action: 'relate',
      memory_id: 'missing-memory',
      relations: [{ subject: 'Alpha', predicate: 'owns', object: 'Beta' }],
    })
    expect(missing.is_error).toBe(true)
    expect(missing.content).toBe(tr('memory.manage.missing', { id: 'missing-memory' }))

    const empty = await registry.invoke('r3', 'manage_memory', {
      action: 'relate',
      relations: [
        { subject: 'Alpha', predicate: '  ', object: 'Beta' },
        { subject: '', predicate: 'owns', object: 'Beta' },
      ],
    })
    expect(empty.is_error).toBe(true)
    expect(empty.content).toBe(tr('memory.query.relate_needs_relations'))
  })

  it('keeps sprite relation writes inside the sprite owner or shared', async () => {
    const memory = await newMemory()
    const spriteOwner = spriteMemoryOwner('scout')
    const view = memory.createScopedView({ owner: spriteOwner })
    const tools = registryWith(view)
    const mainRecord = await memory.write('main line memory')
    const mainId = mainRecord.ids[0]!

    const related = await tools.invoke('s1', 'manage_memory', {
      action: 'relate',
      relations: [{ subject: 'Gamma', predicate: 'owns', object: 'Delta' }],
    })
    expect(related.is_error).toBe(false)

    const mainGraph = await memory.queryGraph({
      owners: [MAIN_MEMORY_OWNER],
      query: 'Gamma owns Delta',
    })
    expect(mainGraph.edges).toEqual([])
    const spriteGraph = await memory.queryGraph({
      owners: [spriteOwner],
      query: 'Gamma owns Delta',
    })
    expect(spriteGraph.edges).toHaveLength(1)

    // A requested userId never redirects the scoped view out of its owner.
    await view.applyRelations([{ subject: 'Scoped', predicate: 'keeps', object: 'Own' }], {
      userId: MAIN_MEMORY_OWNER,
    })
    expect(
      (
        await memory.queryGraph({
          owners: [MAIN_MEMORY_OWNER],
          query: 'Scoped keeps Own',
        })
      ).edges,
    ).toEqual([])
    expect(
      (
        await memory.queryGraph({
          owners: [spriteOwner],
          query: 'Scoped keeps Own',
        })
      ).edges,
    ).toHaveLength(1)

    // A main-line memory cannot be annotated through the sprite view.
    const foreign = await tools.invoke('s2', 'manage_memory', {
      action: 'relate',
      memory_id: mainId,
      relations: [{ subject: 'Gamma', predicate: 'borrows', object: 'Main' }],
    })
    expect(foreign.is_error).toBe(true)
    expect(foreign.content).toBe(tr('memory.manage.missing', { id: mainId }))

    const shared = await tools.invoke('s3', 'manage_memory', {
      action: 'relate',
      owner: 'shared',
      relations: [{ subject: 'Shared', predicate: 'spans', object: 'Partners' }],
    })
    expect(shared.is_error).toBe(false)
    expect(
      (
        await memory.queryGraph({
          owners: ['shared'],
          query: 'Shared spans Partners',
        })
      ).edges,
    ).toHaveLength(1)
  })

  it('keeps parsing legacy relation strings for programmatic callers', async () => {
    const memory = await newMemory()
    const registry = registryWith(memory)

    const write = await registry.invoke('l1', 'manage_memory', {
      action: 'write',
      content: 'legacy string relation',
      relations: ['小王 | 跟进 | 支付重构项目'],
    })
    expect(write.is_error).toBe(false)

    const add = await registry.invoke('l2', 'manage_memory', {
      action: 'relate',
      relations: ['支付重构项目 → 依赖 → Redis 集群'],
    })
    expect(add.content).toBe(tr('memory.query.related', { added: 1, invalidated: 0 }))

    const invalidate = await registry.invoke('l3', 'manage_memory', {
      action: 'relate',
      relations: ['!支付重构项目 | 依赖 | Redis 集群'],
    })
    expect(invalidate.content).toBe(tr('memory.query.related', { added: 0, invalidated: 1 }))

    const direct = await memory.applyRelations(['Alpha | owns | Beta'])
    expect(direct).toEqual({ added: 1, invalidated: 0 })
  })
})

describe('manage_memory tool_schema localization', () => {
  type SchemaNode = {
    description?: string
    enum?: string[]
    properties?: Record<string, SchemaNode>
    items?: SchemaNode
    required?: string[]
  }

  it('describes relations, its item fields, and supersedes in both locales', async () => {
    const memory = await newMemory()
    const registry = new ToolRegistry()
    registry.registerMany(createMemoryTools(memory))
    const definition = (locale: 'zh-CN' | 'en') => {
      const found = withLocale(locale, () =>
        registry.definitions().find((tool) => tool.name === 'manage_memory'),
      )
      if (!found) throw new Error('manage_memory not exposed')
      return found
    }

    const zh = definition('zh-CN')
    const en = definition('en')
    expect(zh.description).toBe(tr('tool_schema.description.manage_memory'))
    expect(en.description).toBe(withLocale('en', () => tr('tool_schema.description.manage_memory')))

    const parameters = zh.parameters as unknown as SchemaNode
    const enParameters = en.parameters as unknown as SchemaNode
    expect(parameters.properties?.['action']?.enum).toEqual([
      'write',
      'update',
      'associate',
      'delete',
      'relate',
    ])
    expect(parameters.properties?.['action']?.description).toBe(
      tr('tool_schema.parameter.manage_memory.action'),
    )
    expect(parameters.properties?.['supersedes']?.description).toBe(
      tr('tool_schema.parameter.manage_memory.supersedes'),
    )

    const relations = parameters.properties?.['relations']
    expect(relations?.description).toBe(tr('tool_schema.parameter.manage_memory.relations'))
    expect(relations?.items).toMatchObject({
      type: 'object',
      required: ['subject', 'predicate', 'object'],
      properties: {
        subject: { type: 'string' },
        predicate: { type: 'string' },
        object: { type: 'string' },
        op: { type: 'string', enum: ['add', 'invalidate'] },
      },
    })
    for (const field of ['subject', 'predicate', 'object', 'op'] as const) {
      expect(relations?.items?.properties?.[field]?.description, field).toBe(
        tr(`tool_schema.parameter.manage_memory.relations.item.${field}`),
      )
    }

    const enRelations = enParameters.properties?.['relations']
    expect(enRelations?.description).toBe(
      withLocale('en', () => tr('tool_schema.parameter.manage_memory.relations')),
    )
    for (const field of ['subject', 'predicate', 'object', 'op'] as const) {
      expect(enRelations?.items?.properties?.[field]?.description, field).toBe(
        withLocale('en', () => tr(`tool_schema.parameter.manage_memory.relations.item.${field}`)),
      )
    }

    const cjk = /[\u3400-\u9fff]/
    const enDescriptions = [
      en.description,
      enParameters.properties?.['action']?.description,
      enParameters.properties?.['supersedes']?.description,
      enRelations?.description,
      ...(['subject', 'predicate', 'object', 'op'] as const).map(
        (field) => enRelations?.items?.properties?.[field]?.description,
      ),
    ]
    for (const description of enDescriptions) {
      expect(description, description).toBeDefined()
      expect(description, description).not.toMatch(cjk)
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
      relations: [{ subject: '小王', predicate: '跟进', object: '支付重构项目' }],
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
    const parameters = (main.get('manage_memory') as Tool).definition.parameters as {
      properties: Record<string, unknown>
      required: string[]
    }
    expect(parameters.properties['action']).toMatchObject({
      enum: ['write', 'update', 'associate', 'delete', 'relate'],
    })
    expect(parameters.properties['relations']).toEqual({
      type: 'array',
      items: {
        type: 'object',
        properties: {
          subject: { type: 'string' },
          predicate: { type: 'string' },
          object: { type: 'string' },
          op: { type: 'string', enum: ['add', 'invalidate'] },
        },
        required: ['subject', 'predicate', 'object'],
      },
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
