import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import {
  InMemoryMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  spriteMemoryOwner,
} from '@coworker/memory'
import {
  Brain,
  BubbleStore,
  createMemoryTools,
  Identity,
  InboxWatcher,
  MockLLMProvider,
  SubconsciousModeLoader,
  SubconsciousScheduler,
  SystemPromptBuilder,
  ToolRegistry,
  type LLMCompleteRequest,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function makeMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  cleanups.push(() => memory.close())
  return memory
}

describe('manage_memory soft archive and supersedes', () => {
  it('archives a deleted memory and reports it as archived', async () => {
    const memory = await makeMemory()
    const tools = new ToolRegistry()
    tools.register(createMemoryTools(memory)[1]!)
    const stored = await memory.write('User prefers green tea', { tags: ['drink'] })
    const id = stored.ids[0]!

    const deleted = await tools.invoke('c1', 'manage_memory', {
      action: 'delete',
      memory_id: id,
    })
    expect(deleted.is_error).toBe(false)
    expect(deleted.content).toBe(tr('memory.query.archived', { id }))
    expect(await memory.get(id)).toMatchObject({ status: 'archived' })
    expect(await memory.list()).toEqual([])

    expect(await memory.restore(id)).toMatchObject({ status: 'active' })
    expect((await memory.list()).map((record) => record.id)).toEqual([id])
  })

  it('writes a replacement and marks the older ids superseded', async () => {
    const memory = await makeMemory()
    const tools = new ToolRegistry()
    tools.register(createMemoryTools(memory)[1]!)
    const old = await memory.write('User drinks latte daily')
    const oldId = old.ids[0]!

    const result = await tools.invoke('c1', 'manage_memory', {
      action: 'write',
      content: 'User drinks espresso daily',
      supersedes: [oldId],
    })
    expect(result.is_error).toBe(false)
    const newRecord = (await memory.list()).find(
      (record) => record.content === 'User drinks espresso daily',
    )!
    expect(result.content).toContain(tr('memory.query.superseded', { ids: oldId }))
    expect(await memory.get(oldId)).toMatchObject({
      status: 'superseded',
      superseded_by: newRecord.id,
    })
  })

  it('does not let a sprite view supersede a main-line memory', async () => {
    const memory = await makeMemory()
    const main = await memory.write('Main line fact')
    const view = memory.createScopedView({ owner: spriteMemoryOwner('scout') })
    const tools = new ToolRegistry()
    tools.register(createMemoryTools(view)[1]!)

    const result = await tools.invoke('c1', 'manage_memory', {
      action: 'write',
      content: 'Sprite fact',
      supersedes: main.ids,
    })
    expect(result.is_error).toBe(false)
    expect(result.content).not.toContain(tr('memory.query.superseded', { ids: main.ids[0]! }))
    expect((await memory.get(main.ids[0]!))?.status).toBeUndefined()
  })
})

describe('SubconsciousScheduler incremental dedup garden', () => {
  it('spawns one fresh-start garden bubble for near-duplicate memories and persists its clock', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-subconscious-dedup-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const modesDir = path.join(tmp, 'subconscious')
    mkdirSync(path.join(modesDir, 'garden'), { recursive: true })
    writeFileSync(
      path.join(modesDir, 'garden', 'MODE.md'),
      `---\nname: garden\ntrigger: garden\ncontext_builder: garden\nenabled: true\nevery_seconds: 86400\nuse_threshold: 5\nmin_interval_seconds: 3600\nmax_cycles: 1\n---\nGarden {bubble_id}`,
      'utf8',
    )

    const memory = await makeMemory()
    const first = await memory.write('User prefers pour-over coffee in the morning', {
      tags: ['coffee'],
    })
    const second = await memory.write(
      'User prefers pour-over coffee in the morning with oat milk',
      { tags: ['coffee'] },
    )

    const requests: LLMCompleteRequest[] = []
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req: LLMCompleteRequest) => {
        requests.push(req)
        return {
          content: '',
          toolCalls: [{ id: 'g1', name: 'bubble_done', arguments: { result: 'deduped' } }],
          stopReason: 'tool_use',
          model: 'm1',
          provider: 'mock',
          usage: { input_tokens: 5, output_tokens: 3 },
          reasoningContent: null,
        }
      }),
    )
    const bubbles = new BubbleStore({ maxConcurrent: 5 })
    const statePath = path.join(tmp, 'subconscious_state.json')
    const modeLoader = new SubconsciousModeLoader(modesDir, 'zh-CN')
    modeLoader.loadAll()
    const scheduler = new SubconsciousScheduler({
      bubbleStore: bubbles,
      brain,
      toolRegistry: new ToolRegistry(),
      promptBuilder: new SystemPromptBuilder({
        identity: new Identity(path.join(tmp, 'identity')),
      }),
      inbox: new InboxWatcher(),
      logsDir: path.join(tmp, 'logs'),
      memory,
      modeLoader,
      statePath,
    })
    scheduler.saveState()

    await scheduler.notifyCycleComplete(1, [])
    const bubble = bubbles.listActive()[0] ?? bubbles.listHistory()[0]
    expect(bubble).toBeDefined()
    await bubble!.promise
    expect(bubble!.mode).toBe('garden')
    expect(bubble!.fresh_start).toBe(true)
    expect(bubble!.goal).toBe(tr('memory.dedup.goal'))
    expect(bubble!.forked_context[0]?.content).toContain(tr('memory.dedup.title', { count: 1 }))
    expect(bubble!.forked_context[0]?.content).toContain(`id=${first.ids[0]}`)
    expect(bubble!.forked_context[0]?.content).toContain(`id=${second.ids[0]}`)

    // The cooldown keeps a second cycle from spawning another one.
    await scheduler.notifyCycleComplete(2, [])
    expect(bubbles.listHistory()).toHaveLength(1)
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      last_global_garden_wall?: number
    }
    expect(typeof state.last_global_garden_wall).toBe('number')
    expect(requests.length).toBeGreaterThanOrEqual(1)
  })
})
