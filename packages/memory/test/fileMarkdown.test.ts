import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryRecord } from '@coworker/contracts'
import {
  FileMemoryStore,
  LEGACY_JSON_BACKUP_DIR,
  MemoryEngine,
  NoopEmbedder,
  parseDocument,
  serializeDocument,
  type MemoryLogger,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-markdown-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function openStore(dir: string, logger?: MemoryLogger): Promise<FileMemoryStore> {
  const store = new FileMemoryStore(dir, logger ? { logger } : {})
  await store.init()
  cleanups.push(() => store.close())
  return store
}

function record(id: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id,
    user_id: 'agent',
    content: `content of ${id}`,
    category: 'general',
    tags: [],
    hash: `hash-${id}`,
    created_at: '2026-02-03T10:00:00.000Z',
    updated_at: '2026-02-03T10:00:00.000Z',
    metadata: {},
    ...extra,
  }
}

/** Keeps what the store reports through its `logger` option. */
class RecordingLogger implements MemoryLogger {
  readonly warnings: Array<{ message: string; error?: unknown }> = []
  debug(): void {}
  info(): void {}
  warn(message: string, error?: unknown): void {
    this.warnings.push(error === undefined ? { message } : { message, error })
  }
  error(): void {}
}

describe('FileMemoryStore Obsidian Markdown layout', () => {
  it('writes a readable .md file with YAML frontmatter and the raw Markdown body', async () => {
    const dir = tempDir()
    const store = await openStore(dir)
    const body = [
      '# Field notes',
      '',
      'A line with --- inside the body.',
      '- item one',
      '- item two',
      '',
      '用户喜欢手冲咖啡 ☕ "quoted" \\ backslash',
    ].join('\n')
    const stored = record('abcdef1234567890', {
      content: body,
      category: 'knowledge',
      tags: ['coffee', '手冲', 'a "quote"'],
      hash: 'hash-special',
      created_at: '2026-02-03T10:00:00.000Z',
      updated_at: '2026-02-03T11:00:00.000Z',
      metadata: {
        source: 'obsidian',
        nested: { note: 'line1\nline2', list: [1, 'two'] },
      },
    })

    await store.upsert(stored)

    const file = path.join(dir, 'main', '2026-02-03_knowledge_abcdef12.md')
    expect(existsSync(file)).toBe(true)
    expect(readdirSync(path.join(dir, 'main'))).toEqual(['2026-02-03_knowledge_abcdef12.md'])
    const text = readFileSync(file, 'utf8')
    expect(
      text.startsWith(
        [
          '---',
          'id: "abcdef1234567890"',
          'user_id: "agent"',
          'category: "knowledge"',
          'tags: ["coffee","手冲","a \\"quote\\""]',
          'hash: "hash-special"',
          'created_at: "2026-02-03T10:00:00.000Z"',
          'updated_at: "2026-02-03T11:00:00.000Z"',
          'metadata: {"source":"obsidian","nested":{"note":"line1\\nline2","list":[1,"two"]}}',
          'status: "active"',
          '---',
          '',
          '',
        ].join('\n'),
      ),
    ).toBe(true)
    expect(text.endsWith(body)).toBe(true)

    const parsed = parseDocument(text)
    expect(parsed?.body).toBe(body)
    expect(parsed?.frontmatter).toMatchObject({
      id: 'abcdef1234567890',
      user_id: 'agent',
      category: 'knowledge',
      tags: ['coffee', '手冲', 'a "quote"'],
      metadata: { source: 'obsidian', nested: { note: 'line1\nline2', list: [1, 'two'] } },
    })

    // A fresh store reads the very same record back from disk.
    const reopened = await openStore(dir)
    expect(await reopened.get('abcdef1234567890')).toMatchObject(stored)
    expect(reopened.supportsSearch).toBe(false)
    expect(await reopened.search({ query: '手冲' })).toEqual([])
  })

  it('replaces the file when the category changes and removes it on delete', async () => {
    const dir = tempDir()
    const store = await openStore(dir)
    const original = record('aaaa1111bbbb2222')
    await store.upsert(original)
    const generalFile = path.join(dir, 'main', '2026-02-03_general_aaaa1111.md')
    expect(existsSync(generalFile)).toBe(true)

    const updated = { ...original, category: 'task', content: 'moved to task', tags: ['later'] }
    await store.upsert(updated)

    expect(existsSync(generalFile)).toBe(false)
    const files = readdirSync(path.join(dir, 'main'))
    expect(files).toEqual(['2026-02-03_task_aaaa1111.md'])
    expect((await store.get(original.id))?.content).toBe('moved to task')
    expect((await store.list('agent')).map((memory) => memory.id)).toEqual([original.id])

    expect(await store.delete(original.id, { hard: true })).toBe(true)
    expect(await store.delete(original.id, { hard: true })).toBe(false)
    expect(await store.get(original.id)).toBeNull()
    expect(existsSync(path.join(dir, 'main', files[0]!))).toBe(false)
  })

  it('keeps one directory per owner namespace and never escapes the store root', async () => {
    const dir = tempDir()
    const store = await openStore(dir)
    await store.upsert(record('main-1', { user_id: 'agent' }))
    await store.upsert(record('legacy-main-1', { user_id: 'coworker' }))
    await store.upsert(record('shared-1', { user_id: 'shared' }))
    await store.upsert(record('sprite-1', { user_id: 'sprite:scout' }))
    await store.upsert(record('custom-1', { user_id: 'visitor' }))
    await store.upsert(record('escape-1', { user_id: '../../escape' }))

    expect(readdirSync(dir).sort()).toEqual([
      'main',
      'shared',
      'sprite_scout',
      'user_escape',
      'user_visitor',
    ])
    expect(readdirSync(path.join(dir, 'main')).sort()).toEqual([
      '2026-02-03_general_legacy-m.md',
      '2026-02-03_general_main-1.md',
    ])

    expect(
      store.readableStorageDirs(['agent', 'coworker', 'shared', 'sprite:scout', 'visitor']),
    ).toEqual([
      path.resolve(dir, 'main'),
      path.resolve(dir, 'shared'),
      path.resolve(dir, 'sprite_scout'),
      path.resolve(dir, 'user_visitor'),
    ])
    const escaped = store.readableStorageDirs(['../../escape'])[0]!
    expect(path.dirname(escaped)).toBe(path.resolve(dir))
  })

  it('loads owner archives as non-active records but never the top-level archive', async () => {
    const dir = tempDir()
    const store = await openStore(dir)
    await store.upsert(record('loaded-1'))
    mkdirSync(path.join(dir, 'main', 'archive'), { recursive: true })
    writeFileSync(
      path.join(dir, 'main', 'archive', 'archived.md'),
      serializeDocument(
        {
          id: 'archived-1',
          user_id: 'agent',
          category: 'fact',
          created_at: '2026-02-03T12:00:00.000Z',
          updated_at: '2026-02-03T12:00:00.000Z',
        },
        'archived body',
      ),
      'utf8',
    )
    for (const folder of ['archive', LEGACY_JSON_BACKUP_DIR]) {
      mkdirSync(path.join(dir, folder), { recursive: true })
      writeFileSync(
        path.join(dir, folder, 'ignored.md'),
        serializeDocument({ id: `ignored-${folder}`, user_id: 'agent' }, 'ignored body'),
        'utf8',
      )
    }

    const reopened = await openStore(dir)
    expect(await reopened.get('loaded-1')).toMatchObject({ content: 'content of loaded-1' })
    expect(await reopened.get('archived-1')).toMatchObject({
      content: 'archived body',
      status: 'archived',
    })
    expect((await reopened.list('agent')).map((memory) => memory.id)).toEqual(['loaded-1'])
    expect(
      (await reopened.list('agent', 10, { includeArchived: true })).map((memory) => memory.id),
    ).toEqual(['archived-1', 'loaded-1'])
    expect(await reopened.get('ignored-archive')).toBeNull()
    expect(await reopened.get(`ignored-${LEGACY_JSON_BACKUP_DIR}`)).toBeNull()
  })

  it('filters list by category and any tag, newest update first', async () => {
    const dir = tempDir()
    const store = await openStore(dir)
    await store.upsert(
      record('older', {
        category: 'fact',
        tags: ['a', 'b'],
        updated_at: '2026-02-01T00:00:00.000Z',
      }),
    )
    await store.upsert(
      record('newer', {
        category: 'fact',
        tags: ['c'],
        updated_at: '2026-02-05T00:00:00.000Z',
      }),
    )
    await store.upsert(record('other-cat', { category: 'task', tags: ['a'] }))

    expect((await store.list('agent')).map((memory) => memory.id)).toEqual([
      'newer',
      'other-cat',
      'older',
    ])
    expect(
      (await store.list('agent', 10, { category: 'fact' })).map((memory) => memory.id),
    ).toEqual(['newer', 'older'])
    expect(
      (await store.list('agent', 10, { tags: ['b', 'z'] })).map((memory) => memory.id),
    ).toEqual(['older'])
    expect(await store.list('agent', 10, { tags: [] })).toHaveLength(3)
  })

  it('writes inferred facts with hash dedup and skips reconciliation without search', async () => {
    const dir = tempDir()
    const reconcileFacts = vi.fn(async () => ({ ops: [] }))
    const extractFacts = vi.fn(async () => ({
      facts: [{ content: 'inferred reef fact' }, { content: 'inferred reef fact' }],
    }))
    const engine = new MemoryEngine({
      store: new FileMemoryStore(dir),
      embedder: new NoopEmbedder(),
      extractor: { extractFacts, reconcileFacts },
    })
    await engine.init()
    cleanups.push(() => engine.close())

    const first = await engine.write('conversation text', { infer: true })
    expect(first.status).toBe('stored')
    expect(extractFacts).toHaveBeenCalledTimes(1)
    // Without a search engine there are no reconciliation candidates to fetch.
    expect(reconcileFacts).not.toHaveBeenCalled()
    expect(await engine.list()).toHaveLength(1)
    expect(readdirSync(path.join(dir, 'main'))).toHaveLength(1)

    // A repeated fact is deduplicated by its MD5 hash.
    const again = await engine.write('conversation text', { infer: true })
    expect(again.status).toBe('duplicate')
    expect(await engine.list()).toHaveLength(1)
    expect(readdirSync(path.join(dir, 'main'))).toHaveLength(1)
  })
})

describe('FileMemoryStore legacy JSON migration', () => {
  it('migrates Python and TypeScript records losslessly and reloads idempotently', async () => {
    const dir = tempDir()
    const pythonBody = '第一行\n---\n第三行 "quoted"'
    writeFileSync(
      path.join(dir, 'python-named.json'),
      JSON.stringify({
        content: pythonBody,
        category: 'health',
        tags: ['allergy', '过敏'],
        timestamp: '2025-12-24T08:30:00.000Z',
        metadata: { source: 'python', nested: { note: 'line1\nline2' } },
      }),
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'python-id.json'),
      JSON.stringify({
        id: 'python-id',
        user_id: 'coworker',
        content: 'Python wrote this memory',
        category: 'fact',
        tags: ['legacy'],
        hash: 'python-hash',
        created_at: '2025-12-25T09:00:00.000Z',
        updated_at: '2025-12-26T10:00:00.000Z',
        metadata: { owner: 'coworker' },
      }),
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'sprite.json'),
      JSON.stringify({
        id: 'sprite-record',
        user_id: 'sprite:scout',
        content: 'Sprite legacy note',
        category: 'experience',
        tags: [],
        created_at: '2025-12-27T00:00:00.000Z',
      }),
      'utf8',
    )

    const store = await openStore(dir)
    expect(await store.get('python-named')).toMatchObject({
      content: pythonBody,
      category: 'health',
      tags: ['allergy', '过敏'],
      created_at: '2025-12-24T08:30:00.000Z',
      updated_at: '2025-12-24T08:30:00.000Z',
      metadata: { source: 'python', nested: { note: 'line1\nline2' } },
    })
    expect(await store.get('python-id')).toMatchObject({
      user_id: 'agent',
      content: 'Python wrote this memory',
      hash: 'python-hash',
      created_at: '2025-12-25T09:00:00.000Z',
      updated_at: '2025-12-26T10:00:00.000Z',
    })
    expect(await store.get('sprite-record')).toMatchObject({
      user_id: 'sprite:scout',
      content: 'Sprite legacy note',
      updated_at: '2025-12-27T00:00:00.000Z',
    })
    expect(await store.findByHash('coworker', 'python-hash')).toMatchObject({ id: 'python-id' })

    // Each memory now lives in its owner directory as Markdown.
    expect(readdirSync(path.join(dir, 'main')).sort()).toEqual([
      '2025-12-24_health_python-n.md',
      '2025-12-25_fact_python-i.md',
    ])
    expect(readdirSync(path.join(dir, 'sprite_scout'))).toEqual([
      '2025-12-27_experience_sprite-r.md',
    ])
    expect(readdirSync(dir).filter((name) => name.endsWith('.json'))).toEqual([])
    expect(readdirSync(path.join(dir, LEGACY_JSON_BACKUP_DIR)).sort()).toEqual([
      'python-id.json',
      'python-named.json',
      'sprite.json',
    ])

    // Every source JSON file remains byte-for-byte reachable in the backup.
    const backup = JSON.parse(
      readFileSync(path.join(dir, LEGACY_JSON_BACKUP_DIR, 'python-id.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(backup['hash']).toBe('python-hash')

    const snapshot = {
      main: readdirSync(path.join(dir, 'main')).sort(),
      sprite: readdirSync(path.join(dir, 'sprite_scout')).sort(),
      backup: readdirSync(path.join(dir, LEGACY_JSON_BACKUP_DIR)).sort(),
    }
    const reopened = await openStore(dir)
    expect((await reopened.list('agent')).map((memory) => memory.id).sort()).toEqual([
      'python-id',
      'python-named',
    ])
    expect((await reopened.list('sprite:scout')).map((memory) => memory.id)).toEqual([
      'sprite-record',
    ])
    expect({
      main: readdirSync(path.join(dir, 'main')).sort(),
      sprite: readdirSync(path.join(dir, 'sprite_scout')).sort(),
      backup: readdirSync(path.join(dir, LEGACY_JSON_BACKUP_DIR)).sort(),
    }).toEqual(snapshot)
    expect(reopened.supportsSearch).toBe(false)
  })

  it('leaves unreadable or invalid JSON untouched and reports it', async () => {
    const dir = tempDir()
    writeFileSync(path.join(dir, 'broken.json'), '{not json', 'utf8')
    writeFileSync(path.join(dir, 'no-content.json'), JSON.stringify({ category: 'fact' }), 'utf8')
    writeFileSync(
      path.join(dir, 'good.json'),
      JSON.stringify({ id: 'good', content: 'Readable memory' }),
      'utf8',
    )
    const logger = new RecordingLogger()
    const store = await openStore(dir, logger)

    expect(await store.get('good')).toMatchObject({ content: 'Readable memory' })
    expect(existsSync(path.join(dir, 'broken.json'))).toBe(true)
    expect(existsSync(path.join(dir, 'no-content.json'))).toBe(true)
    expect(existsSync(path.join(dir, 'good.json'))).toBe(false)
    expect(logger.warnings.map((warning) => warning.message)).toEqual([
      `Skipping unreadable memory file: ${path.join(dir, 'broken.json')}`,
      `Skipping unreadable memory file: ${path.join(dir, 'no-content.json')}`,
    ])
    // The unreadable files stay put, so a later release can still recover them.
    expect(readdirSync(path.join(dir, LEGACY_JSON_BACKUP_DIR))).toEqual(['good.json'])
  })

  it('keeps two colliding short ids in separate files', async () => {
    const dir = tempDir()
    writeFileSync(
      path.join(dir, 'one.json'),
      JSON.stringify({
        id: 'abcdef1234567890',
        content: 'first colliding id',
        created_at: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'two.json'),
      JSON.stringify({
        id: 'abcdef1234567891',
        content: 'second colliding id',
        created_at: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    )

    const store = await openStore(dir)
    const files = readdirSync(path.join(dir, 'main')).sort()
    expect(files).toHaveLength(2)
    expect(files).toEqual(['2026-01-01_general_abcdef12.md', '2026-01-01_general_abcdef123456.md'])
    expect((await store.get('abcdef1234567890'))?.content).toBe('first colliding id')
    expect((await store.get('abcdef1234567891'))?.content).toBe('second colliding id')
  })
})

describe('frontmatter serializer and parser', () => {
  it('round-trips bodies containing fence lines, blank edges and special characters', () => {
    const bodies = [
      '---',
      'plain',
      'line before\n---\nline after',
      '\nleading blank line',
      'trailing newline\n',
      '---\n---\n---',
      '',
      '用户内容 ☕ 🚀 "quotes" \\ backslash',
    ]
    for (const body of bodies) {
      const document = serializeDocument({ id: 'm1', tags: ['a"b'], metadata: { 'x:y': 1 } }, body)
      const parsed = parseDocument(document)
      expect(parsed?.body, JSON.stringify(body)).toBe(body)
      expect(parsed?.frontmatter['id']).toBe('m1')
      expect(parsed?.frontmatter['tags']).toEqual(['a"b'])
      expect(parsed?.frontmatter['metadata']).toEqual({ 'x:y': 1 })
    }
  })

  it('accepts hand-written YAML scalars, CRLF and a BOM', () => {
    const text = [
      '\uFEFF---',
      'id: manual-1',
      'tags: [coffee, morning]',
      'metadata: {source: obsidian, pinned: true}',
      '---',
      '',
      'Body --- text',
    ].join('\r\n')
    const parsed = parseDocument(text)
    expect(parsed?.frontmatter).toMatchObject({
      id: 'manual-1',
      tags: ['coffee', 'morning'],
      metadata: { source: 'obsidian', pinned: true },
    })
    expect(parsed?.body).toBe('Body --- text')
  })

  it('returns null without a complete fence', () => {
    expect(parseDocument('no frontmatter')).toBeNull()
    expect(parseDocument('---\nid: m1\nbody')).toBeNull()
  })
})
