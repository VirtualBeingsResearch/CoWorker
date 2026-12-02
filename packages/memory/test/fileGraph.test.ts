import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  canonicalEntityId,
  FileMemoryStore,
  MemoryEngine,
  NoopEmbedder,
  spriteMemoryOwner,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-entity-graph-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

async function openStore(root?: string): Promise<{
  root: string
  longTerm: string
  store: FileMemoryStore
  memory: MemoryEngine
}> {
  const base = root ?? tempRoot()
  const longTerm = path.join(base, 'long_term')
  mkdirSync(longTerm, { recursive: true })
  const store = new FileMemoryStore(longTerm)
  const memory = new MemoryEngine({ store, embedder: new NoopEmbedder() })
  await memory.init()
  cleanups.push(() => memory.close())
  return { root: base, longTerm, store, memory }
}

function section(body: string, title: string): string {
  const start = body.indexOf(title)
  if (start < 0) return ''
  const next = body.indexOf('\n## ', start + title.length)
  return body.slice(start, next < 0 ? undefined : next)
}

describe('file backend Obsidian entity graph', () => {
  it('writes an active relation card with wikilinks and a relative source memory link', async () => {
    const { root, longTerm, memory } = await openStore()
    const result = await memory.write('小王负责支付重构项目，项目依赖 Redis 集群缓存。', {
      category: 'knowledge',
      relations: ['小王 | 跟进 | 支付重构项目', '支付重构项目 | 依赖 | Redis 集群'],
    })
    expect(result.ids).toHaveLength(1)

    const entityRoot = path.join(root, 'entities')
    const subjectFile = path.join(entityRoot, 'main', `${canonicalEntityId('小王')}.md`)
    const objectFile = path.join(entityRoot, 'main', `${canonicalEntityId('支付重构项目')}.md`)
    expect(existsSync(subjectFile)).toBe(true)
    // A minimal target card exists so the Obsidian wikilink resolves.
    expect(existsSync(objectFile)).toBe(true)
    expect(existsSync(path.join(entityRoot, 'main', `${canonicalEntityId('Redis 集群')}.md`))).toBe(
      true,
    )

    const text = readFileSync(subjectFile, 'utf8')
    expect(text.startsWith('---\n')).toBe(true)
    expect(text).toContain('id: "ent_')
    expect(text).toContain('name: "小王"')
    expect(text).toContain('owner: "agent"')
    expect(text).toMatch(/aliases: \[".+"\]/)
    expect(text).toMatch(/updated_at: "\d{4}-\d{2}-\d{2}T/)
    const current = section(text, '## Current Relations')
    expect(current).toContain(`- 跟进 → [[${canonicalEntityId('支付重构项目')}|支付重构项目]] (`)
    expect(current).toMatch(/\(\d{4}-\d{2}-\d{2}~\)/)

    const source = /source: `([^`]+)`/.exec(current)
    expect(source).not.toBeNull()
    expect(source![1]!.includes('long_term/main/')).toBe(true)
    expect(existsSync(path.resolve(path.dirname(subjectFile), source![1]!))).toBe(true)

    // The memory file itself stays under long_term, next to the entities tree.
    const memoryFiles = readdirSync(path.join(longTerm, 'main')).filter((name) =>
      name.endsWith('.md'),
    )
    expect(memoryFiles).toHaveLength(1)
    expect(path.dirname(entityRoot)).toBe(root)
  })

  it('is idempotent for an active relation and moves it to history on invalidation', async () => {
    const { root, store, memory } = await openStore()
    await memory.write('小王跟进支付重构项目。', {
      relations: ['小王 | 跟进 | 支付重构项目'],
    })
    const subjectFile = path.join(root, 'entities', 'main', `${canonicalEntityId('小王')}.md`)

    const duplicate = await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' }],
      { now: '2026-05-10T00:00:00.000Z' },
    )
    expect(duplicate).toEqual({ added: 0, invalidated: 0 })
    const activeBody = readFileSync(subjectFile, 'utf8')
    expect(section(activeBody, '## Current Relations').match(/- 跟进/g)).toHaveLength(1)

    const closed = await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'invalidate' }],
      { now: '2026-06-01T00:00:00.000Z' },
    )
    expect(closed).toEqual({ added: 0, invalidated: 1 })

    const body = readFileSync(subjectFile, 'utf8')
    expect(section(body, '## Current Relations').trim()).toBe('## Current Relations')
    const historical = section(body, '## Historical Relations')
    expect(historical).toContain(`- 跟进 → [[${canonicalEntityId('支付重构项目')}|支付重构项目]] (`)
    expect(historical).toMatch(/\(\d{4}-\d{2}-\d{2} ~ 2026-06-01\)/)
    // Historical lines carry no source link, as the memory may be archived.
    expect(historical).not.toContain('source:')

    // Asking to invalidate an already closed relation changes nothing.
    expect(
      await store.applyRelations(
        'agent',
        [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'invalidate' }],
        { now: '2026-06-02T00:00:00.000Z' },
      ),
    ).toEqual({ added: 0, invalidated: 0 })
  })

  it('isolates sprite entity directories from main and other sprites', async () => {
    const { root, store, memory } = await openStore()
    const mainWrite = await memory.write('main relation', {
      userId: 'agent',
      relations: ['Alice | owns | Main Project'],
    })
    expect(mainWrite.ids).toHaveLength(1)

    const owner = spriteMemoryOwner('scout')
    const view = memory.createScopedView({ owner })
    const spriteWrite = await view.write('sprite relation', {
      relations: ['Bob | owns | Sprite Project'],
    })
    expect(spriteWrite.ids).toHaveLength(1)

    const entityRoot = path.join(root, 'entities')
    expect(existsSync(path.join(entityRoot, 'main', `${canonicalEntityId('Alice')}.md`))).toBe(true)
    expect(
      existsSync(path.join(entityRoot, 'sprite_scout', `${canonicalEntityId('Bob')}.md`)),
    ).toBe(true)

    expect(memory.readableEntityDirs()).toEqual([
      path.join(entityRoot, 'main'),
      path.join(entityRoot, 'shared'),
    ])
    expect(memory.readableEntityDirs('agent')).toEqual([path.join(entityRoot, 'main')])
    expect(store.readableEntityDirs([spriteMemoryOwner('scout')])).toEqual([
      path.join(entityRoot, 'sprite_scout'),
    ])

    expect(view.readableEntityDirs()).toEqual([
      path.join(entityRoot, 'sprite_scout'),
      path.join(entityRoot, 'shared'),
    ])
    expect(view.readableEntityDirs('agent')).toEqual([])
    expect(view.readableEntityDirs(spriteMemoryOwner('other'))).toEqual([])
  })
})
