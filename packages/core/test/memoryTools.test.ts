import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import {
  FileMemoryStore,
  MAIN_MEMORY_OWNER,
  MemoryEngine,
  NoopEmbedder,
  SHARED_MEMORY_OWNER,
  InMemoryMemoryStore,
  spriteMemoryOwner,
} from '@coworker/memory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Brain,
  configureLogging,
  createMemoryTools,
  MockLLMProvider,
  resetLogging,
  ShortTermMemory,
  ToolRegistry,
} from '../src/index.js'
import type { Tool, ToolExecuteOutput } from '../src/tools/registry.js'

const dirs: string[] = []
const WINDOW = { start: '2026-06-01T09:00:00', end: '2026-06-01T10:00:00' }

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-memory-tools-'))
  dirs.push(dir)
  return dir
}

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function isError(out: unknown): boolean {
  return typeof out === 'string' ? false : (out as { is_error?: boolean }).is_error === true
}

/** The most recently written snapshot of a directory. */
function newestSnapshot(dir: string): string {
  const newest = readdirSync(dir)
    .map((name) => ({ path: path.join(dir, name), mtime: statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0]
  if (!newest) throw new Error(`no snapshot in ${dir}`)
  return newest.path
}

async function newMemory(): Promise<MemoryEngine> {
  const memory = new MemoryEngine({
    store: new InMemoryMemoryStore(),
    embedder: new NoopEmbedder(),
  })
  await memory.init()
  return memory
}

function brainAnswering(summary: string): Brain {
  const brain = new Brain('mock', 'm1')
  brain.registerProvider(new MockLLMProvider('mock', 'm1', () => summary))
  return brain
}

/** Short-term memory whose tree holds a parent summary with one child inside WINDOW. */
function shortTermWithTree(): ShortTermMemory {
  const shortTerm = new ShortTermMemory()
  const leaf = (summary: string, tStart: string, tEnd: string, count: number) => ({
    level: 0,
    summary,
    t_start: tStart,
    t_end: tEnd,
    msg_count: count,
    token_estimate: 10,
    token_count_source: 'estimated',
    raw_available: true,
    children: [],
  })
  shortTerm.tree.load({
    nodes: [
      {
        level: 1,
        summary: '父摘要',
        t_start: '2026-06-01T08:00:00',
        t_end: '2026-06-01T12:00:00',
        msg_count: 80,
        token_estimate: 20,
        token_count_source: 'estimated',
        raw_available: true,
        children: [
          leaf('子摘要', '2026-06-01T09:10:00', '2026-06-01T09:40:00', 20),
          leaf('窗口外的子摘要', '2026-06-02T09:10:00', '2026-06-02T09:40:00', 20),
        ],
      },
    ],
  })
  return shortTerm
}

afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('query_memory takes a query, a time window or both (T6)', () => {
  it('exposes the simplified Python schema with no required parameter', () => {
    // Only the schema is read, so a placeholder engine is enough.
    const [query] = createMemoryTools({} as unknown as MemoryEngine)
    const parameters = query!.definition.parameters
    expect(Object.keys(parameters['properties'] as object)).toEqual([
      'query',
      'category',
      'tags',
      'limit',
      'start',
      'end',
      'owner',
      'scope',
    ])
    expect(parameters['required']).toEqual([])
    const limit = (parameters['properties'] as Record<string, Record<string, unknown>>)['limit']
    expect(limit).toMatchObject({ default: 5, minimum: 1, maximum: 10 })
  })

  it('returns long-term hits compactly with a pointer to a complete snapshot', async () => {
    const memory = await newMemory()
    const espresso = await memory.write('User drinks espresso daily', {
      category: 'knowledge',
      tags: ['coffee', 'morning'],
    })
    await memory.write('明天开会', { category: 'task' })
    const snapshotDir = path.join(tempDir(), 'qmem')
    const [query] = createMemoryTools(memory, { snapshotDir })
    const tool = query as Tool

    const out = text(await tool.execute({ query: 'espresso coffee' }, {}))
    const id = espresso.ids[0]!
    // The backend's own relevance score is appended when it reports one.
    const score = (await memory.search({ query: 'espresso coffee', top_k: 5 }))[0]!.score
    const scoreTag = typeof score === 'number' ? ` score=${score.toFixed(2)}` : ''
    expect(out).toContain(tr('memory.query.long_title'))
    expect(out).toContain(
      `L1. id=${id} [knowledge] #coffee #morning${scoreTag} User drinks espresso daily`,
    )
    const snapshotPath = path.join(snapshotDir, readdirSync(snapshotDir)[0]!)
    expect(existsSync(snapshotPath)).toBe(true)
    expect(
      out.startsWith(
        tr('memory.query.snapshot_pointer', {
          path: snapshotPath,
          arguments: JSON.stringify(snapshotPath),
          ranges: tr('memory.query.line_range', { name: 'L1', start: 1, end: 3 }),
        }),
      ),
    ).toBe(true)
    // The snapshot keeps the full record, not the compacted one-line form.
    const snapshot = readFileSync(snapshotPath, 'utf8')
    expect(snapshot).toContain(tr('memory.query.long_snapshot_title', { id: 'L1' }))
    expect(snapshot).toContain(`id=${id} [knowledge] #coffee #morning`)
    expect(snapshot).toContain('User drinks espresso daily')

    // `top_k` still works as the old spelling of `limit`, and the cap is 10.
    const limited = text(await tool.execute({ query: 'User', top_k: 99 }, {}))
    expect(limited.match(/L\d+\. id=/g)).toHaveLength(1)
  })

  it('reports an empty result, a failing backend and a relevance score in words', async () => {
    const memory = await newMemory()
    const [query] = createMemoryTools(memory, { snapshotDir: path.join(tempDir(), 'qmem') })
    const tool = query as Tool

    expect(text(await tool.execute({ query: 'quantum crochet' }, {}))).toBe(
      tr('memory.query.combined_none'),
    )
    expect(isError(await tool.execute({ query: 'quantum crochet' }, {}))).toBe(false)

    const search = vi.spyOn(memory, 'search')
    search.mockRejectedValueOnce(new Error('db error'))
    const warned = text(await tool.execute({ query: 'espresso' }, {}))
    expect(warned).toContain(tr('memory.query.query_failed', { source: 'long', error: 'db error' }))
    expect(warned).toContain(tr('memory.query.combined_none'))
    search.mockRestore()

    // A backend relevance score is shown so the model can judge the hit itself.
    const scored = await memory.write('低相关记忆', { category: 'knowledge' })
    const plainSearch = memory.search.bind(memory)
    vi.spyOn(memory, 'search').mockImplementation(async (input, signal) => {
      const hits = await plainSearch(input, signal)
      return hits.map((hit) => (hit.id === scored.ids[0] ? { ...hit, score: 0.31 } : hit))
    })
    expect(text(await tool.execute({ query: '相关' }, {}))).toContain('score=0.31')
  })

  it('rejects unusable arguments with the matching localized error', async () => {
    const memory = await newMemory()
    const [query] = createMemoryTools(memory, {
      shortTerm: shortTermWithTree(),
      snapshotDir: path.join(tempDir(), 'qmem'),
    })
    const tool = query as Tool

    // An empty call is an error, not a gentle hint (T15).
    const empty = await tool.execute({}, {})
    expect(isError(empty)).toBe(true)
    expect(text(empty)).toBe(tr('memory.query.needs_input'))

    const cases: Array<[args: Record<string, unknown>, content: string]> = [
      [{ query: '   ' }, tr('memory.query.needs_input')],
      [{ start: WINDOW.start }, tr('memory.query.needs_range')],
      [{ end: WINDOW.end }, tr('memory.query.needs_range')],
      [{ category: 'task' }, tr('memory.query.filter_needs_query')],
      [{ tags: ['coffee'] }, tr('memory.query.filter_needs_query')],
      [
        { start: 'soon', end: WINDOW.end },
        tr('memory.query.time_parse_failed', { error: "Invalid isoformat string: 'soon'" }),
      ],
      [{ start: WINDOW.start, end: '' }, tr('memory.query.needs_range')],
      [{ query: 'x', node: 'n1' }, tr('memory.query.legacy_args', { arguments: 'node' })],
      [
        { in_tree: true, offset: 3 },
        tr('memory.query.legacy_args', { arguments: 'in_tree, offset' }),
      ],
    ]
    for (const [args, content] of cases) {
      const out = await tool.execute(args, {})
      expect(isError(out), JSON.stringify(args)).toBe(true)
      expect(text(out), JSON.stringify(args)).toBe(content)
    }
  })
})

describe('query_memory recalls a time window (T6)', () => {
  it('needs both bounds and short-term memory to recall', async () => {
    const memory = await newMemory()
    const [query] = createMemoryTools(memory, { snapshotDir: path.join(tempDir(), 'qmem') })
    const tool = query as Tool

    const unconfigured = await tool.execute({ start: WINDOW.start, end: WINDOW.end }, {})
    expect(isError(unconfigured)).toBe(true)
    expect(text(unconfigured)).toBe(tr('memory.query.recall_unconfigured'))
  })

  it('returns the tree summaries overlapping the window, children indented', async () => {
    const memory = await newMemory()
    const [query] = createMemoryTools(memory, {
      shortTerm: shortTermWithTree(),
      snapshotDir: path.join(tempDir(), 'qmem'),
    })
    const tool = query as Tool

    const out = text(await tool.execute({ start: WINDOW.start, end: WINDOW.end }, {}))
    const label = tr('memory.query.range', { start: WINDOW.start, end: WINDOW.end })
    expect(out).toBe(
      [
        tr('memory.query.summary_header', { range: label }),
        `- L1 2026-06-01T08:00:00 – 2026-06-01T12:00:00 · ${tr('memory.query.summary_line', { count: 80, summary: '父摘要' })}`,
        `  - L0 2026-06-01T09:10:00 – 2026-06-01T09:40:00 · ${tr('memory.query.summary_line', { count: 20, summary: '子摘要' })}`,
      ].join('\n'),
    )
    expect(out).not.toContain('窗口外的子摘要')

    // A reversed window is normalized instead of rejected.
    const reversed = text(await tool.execute({ start: WINDOW.end, end: WINDOW.start }, {}))
    expect(reversed).toContain('子摘要')

    // A window nothing overlaps has neither a summary nor a raw-log fallback here.
    expect(
      text(await tool.execute({ start: '2025-01-01T09:00:00', end: '2025-01-01T10:00:00' }, {})),
    ).toBe(
      tr('memory.query.summary_missing', {
        range: tr('memory.query.range', {
          start: '2025-01-01T09:00:00',
          end: '2025-01-01T10:00:00',
        }),
      }),
    )
  })

  it('combines the window-filtered long-term hits with an LLM summary focused on the query', async () => {
    const memory = await newMemory()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-06-01T09:30:00'))
      await memory.write('提到了方案 A', { category: 'task' })
      vi.setSystemTime(new Date('2026-06-02T09:30:00'))
      await memory.write('窗口外的方案 B', { category: 'task' })
    } finally {
      vi.useRealTimers()
    }
    const search = vi.spyOn(memory, 'search')
    const brain = brainAnswering('{"summary":"时间窗聚焦摘要"}')
    const summarize = vi.spyOn(brain, 'summarize')
    const snapshotDir = path.join(tempDir(), 'qmem')
    const [query] = createMemoryTools(memory, {
      shortTerm: shortTermWithTree(),
      brain,
      snapshotDir,
    })
    const tool = query as Tool

    const out = text(await tool.execute({ query: '方案', ...WINDOW }, {}))
    const label = tr('memory.query.range', { start: WINDOW.start, end: WINDOW.end })
    const [pointer, body] = out.split('\n\n')
    const [focusTitle, focusLine, longTitle, longLine] = (body ?? '').split('\n')
    expect(pointer).toContain(path.join(snapshotDir, ''))
    expect(focusTitle).toBe(tr('memory.query.focus_title'))
    expect(focusLine).toBe(`T1. ${label}: 时间窗聚焦摘要`)
    expect(longTitle).toBe(tr('memory.query.long_title'))
    expect(longLine).toMatch(/^L1\. id=\S+ \[task\]( score=\d+\.\d+)? 提到了方案 A$/)
    // Long-term hits are restricted to the window.
    expect(search).toHaveBeenCalledTimes(1)
    expect(search.mock.calls[0]![0]).toMatchObject({
      query: '方案',
      top_k: 5,
      start: new Date(WINDOW.start).toISOString(),
      end: new Date(WINDOW.end).toISOString(),
    })
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(summarize.mock.calls[0]![1]?.contextHint).toBe(
      tr('memory.query.focus_hint', { query: '方案', range: label }),
    )
    // The complete focus text, not its compact form, is frozen into the snapshot.
    const snapshot = readFileSync(path.join(snapshotDir, readdirSync(snapshotDir)[0]!), 'utf8')
    expect(snapshot).toContain(`${tr('memory.query.focus_title')}\n${label}: 时间窗聚焦摘要`)
    expect(snapshot).toContain(tr('memory.query.long_snapshot_title', { id: 'L1' }))
  })

  it('falls back to the raw summaries when the focus summary fails or no brain is given', async () => {
    const memory = await newMemory()
    const snapshotDir = path.join(tempDir(), 'qmem')
    const failing = brainAnswering('unused')
    vi.spyOn(failing, 'summarize').mockRejectedValue(new Error('summary down'))
    const [withFailingBrain] = createMemoryTools(memory, {
      shortTerm: shortTermWithTree(),
      brain: failing,
      snapshotDir,
    })

    const out = text(await (withFailingBrain as Tool).execute({ query: '方案', ...WINDOW }, {}))
    // The failure is stated and the raw summaries stand in for the focused one.
    expect(out).toContain(tr('memory.query.focus_failed', { error: 'summary down' }))
    expect(out).toContain(tr('memory.query.focus_title'))
    expect(out).toContain('子摘要')
    expect(out).not.toContain(tr('memory.query.combined_none'))

    const [withoutBrain] = createMemoryTools(memory, {
      shortTerm: shortTermWithTree(),
      snapshotDir,
    })
    const raw = text(await (withoutBrain as Tool).execute({ query: '方案', ...WINDOW }, {}))
    // The compact line flattens the summaries' line breaks ...
    expect(raw).toContain(tr('memory.query.focus_title'))
    expect(raw).toContain('- L1')
    // ... while the snapshot keeps the indented original.
    expect(readFileSync(newestSnapshot(snapshotDir), 'utf8')).toContain('\n  - L0')
  })
})

describe('query_memory keeps its output short (T6)', () => {
  it('caps the inline result at 3000 characters and leaves the rest in the snapshot', async () => {
    const memory = await newMemory()
    for (let index = 0; index < 10; index += 1) {
      await memory.write(`${'细节'.repeat(400)} 第${index}条`, { category: 'knowledge' })
    }
    const snapshotDir = path.join(tempDir(), 'qmem')
    const [query] = createMemoryTools(memory, { snapshotDir })
    const tool = query as Tool

    // Ten compact lines of about 380 characters cannot fit into one inline page.
    const out = text(await tool.execute({ query: '细节', limit: 10 }, {}))
    expect(out.length).toBeLessThanOrEqual(3_000)
    const snapshotPath = newestSnapshot(snapshotDir)
    expect(out).toContain(tr('memory.query.compact_truncated', { path: snapshotPath }))
    expect(readFileSync(snapshotPath, 'utf8')).toContain('第9条')
    expect(out).not.toContain('第9条')

    // A window whose summaries do not fit is folded the same way.
    const long = new ShortTermMemory()
    long.tree.load({
      nodes: [
        {
          level: 0,
          summary: '很长'.repeat(3_000),
          t_start: WINDOW.start,
          t_end: WINDOW.end,
          msg_count: 10,
          token_estimate: 10,
          token_count_source: 'estimated',
          raw_available: true,
          children: [],
        },
      ],
    })
    const before = new Set(readdirSync(snapshotDir))
    const [folding] = createMemoryTools(memory, { shortTerm: long, snapshotDir })
    const folded = text(
      await (folding as Tool).execute({ start: WINDOW.start, end: WINDOW.end }, {}),
    )
    expect(folded.length).toBeLessThanOrEqual(3_000)
    // Only the pointer and a short preview stay inline; the complete text is in a new snapshot.
    const foldedFile = readdirSync(snapshotDir).find((name) => !before.has(name))!
    const foldedPath = path.join(snapshotDir, foldedFile)
    expect(
      folded.startsWith(
        tr('memory.query.snapshot_pointer', {
          path: foldedPath,
          arguments: JSON.stringify(foldedPath),
          ranges: tr('memory.query.line_range', {
            name: tr('memory.query.complete_result'),
            start: 1,
            end: 14,
          }),
        }),
      ),
    ).toBe(true)
    expect(folded).toContain(
      tr('memory.query.summary_header', {
        range: tr('memory.query.range', { start: WINDOW.start, end: WINDOW.end }),
      }),
    )
    expect(folded).not.toContain(tr('memory.query.compact_truncated', { path: foldedPath }))
    const foldedSnapshot = readFileSync(foldedPath, 'utf8')
    // The whole summary is kept, only cut into pieces of at most 500 characters per line.
    expect(foldedSnapshot.replace(/\n/g, '')).toContain('很长'.repeat(3_000))
    const longestLine = Math.max(...foldedSnapshot.split('\n').map((line) => line.length))
    expect(longestLine).toBeLessThanOrEqual(500)
  })

  it('prunes snapshots that are too old', async () => {
    const memory = await newMemory()
    await memory.write('User lives in Guangzhou', { category: 'knowledge' })
    const snapshotDir = path.join(tempDir(), 'qmem')
    const [query] = createMemoryTools(memory, { snapshotDir })
    const tool = query as Tool

    await tool.execute({ query: 'Guangzhou' }, {})
    const first = path.join(snapshotDir, readdirSync(snapshotDir)[0]!)
    const stale = new Date(Date.now() - 31 * 60_000)
    utimesSync(first, stale, stale)

    await tool.execute({ query: 'Guangzhou' }, {})
    const remaining = readdirSync(snapshotDir)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]).not.toBe(path.basename(first))
    expect(statSync(path.join(snapshotDir, remaining[0]!)).mtimeMs).toBeGreaterThan(stale.getTime())
  })
})

describe('query_memory on the file backend', () => {
  async function fileMemory(): Promise<{ memory: MemoryEngine; dir: string }> {
    const dir = path.join(tempDir(), 'long_term')
    const memory = new MemoryEngine({
      store: new FileMemoryStore(dir),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    return { memory, dir }
  }

  function directoryListing(dirs: string[]): string {
    return dirs.map((dir) => `- ${dir}`).join('\n')
  }

  async function guidanceFor(
    dir: string,
    locale: 'zh-CN' | 'en',
    owners: string[] = ['main', 'shared'],
  ): Promise<string> {
    const memoryDirs = owners.map((owner) => path.resolve(dir, owner))
    const entityDirs = owners.map((owner) => path.resolve(dir, '..', 'entities', owner))
    return withLocale(locale, () =>
      tr('memory.query.file_backend_guidance', {
        directories: directoryListing(memoryDirs),
        entity_directories: directoryListing(entityDirs),
      }),
    )
  }

  it('points the model at the readable Markdown directories in both locales', async () => {
    const { memory, dir } = await fileMemory()
    await memory.write('main archive note')
    const snapshotDir = path.join(tempDir(), 'qmem')
    const [query] = createMemoryTools(memory, { snapshotDir })
    const tool = query as Tool

    for (const locale of ['zh-CN', 'en'] as const) {
      const expected = await guidanceFor(dir, locale)
      const out = text(await withLocale(locale, () => tool.execute({ query: 'archive' }, {})))
      expect(out, locale).toBe(expected)
    }

    // The backend has no search engine, so the tool never calls it, and the
    // guidance alone needs no result snapshot.
    const search = vi.spyOn(memory, 'search')
    await tool.execute({ query: 'archive' }, {})
    expect(search).not.toHaveBeenCalled()
    expect(existsSync(snapshotDir)).toBe(false)
  })

  it('never reveals the main or another sprite directory to a sprite view', async () => {
    const { memory, dir } = await fileMemory()
    const owner = spriteMemoryOwner('scout')
    await memory.write('main archive secret', { userId: MAIN_MEMORY_OWNER })
    await memory.write('sprite archive secret', { userId: owner })
    await memory.write('shared archive glossary', { userId: SHARED_MEMORY_OWNER })
    const view = memory.createScopedView({ owner })
    const [query] = createMemoryTools(view, { snapshotDir: path.join(tempDir(), 'qmem') })
    const tool = query as Tool

    const out = text(await tool.execute({ query: 'archive' }, {}))
    expect(out).toContain(path.resolve(dir, 'sprite_scout'))
    expect(out).toContain(path.resolve(dir, 'shared'))
    expect(out).toContain(path.resolve(dir, '..', 'entities', 'sprite_scout'))
    expect(out).toContain(path.resolve(dir, '..', 'entities', 'shared'))
    expect(out).not.toContain(path.resolve(dir, 'main'))
    expect(out).not.toContain(path.resolve(dir, '..', 'entities', 'main'))

    // An explicitly requested owner is honored only when the scope may read it.
    const deniedMain = text(await tool.execute({ query: 'archive', owner: MAIN_MEMORY_OWNER }, {}))
    expect(deniedMain).toContain(tr('memory.query.file_backend_no_dirs'))
    expect(deniedMain).toContain(tr('memory.query.file_backend_no_entity_dirs'))
    expect(deniedMain).not.toContain(path.resolve(dir, 'main'))

    const deniedSprite = text(
      await tool.execute({ query: 'archive', owner: spriteMemoryOwner('other') }, {}),
    )
    expect(deniedSprite).toContain(tr('memory.query.file_backend_no_dirs'))
    expect(deniedSprite).not.toContain(path.resolve(dir, 'sprite_other'))
  })

  it('keeps the T1 time-window focus and appends the file guidance when both are given', async () => {
    const { memory, dir } = await fileMemory()
    await memory.write('stored but not searchable', { category: 'knowledge' })
    const snapshotDir = path.join(tempDir(), 'qmem')
    const [query] = createMemoryTools(memory, {
      shortTerm: shortTermWithTree(),
      snapshotDir,
    })
    const tool = query as Tool
    const englishGuidance = await guidanceFor(dir, 'en')
    const search = vi.spyOn(memory, 'search')

    const out = text(await withLocale('en', () => tool.execute({ query: '方案', ...WINDOW }, {})))
    expect(out).toContain(withLocale('en', () => tr('memory.query.focus_title')))
    expect(out).toContain('T1.')
    expect(out).toContain('父摘要')
    expect(out).toContain(englishGuidance)
    expect(search).not.toHaveBeenCalled()

    // The snapshot keeps both the focused window and the file guidance.
    const snapshot = readFileSync(newestSnapshot(snapshotDir), 'utf8')
    expect(snapshot).toContain('T1')
    expect(snapshot).toContain('父摘要')
    expect(snapshot).toContain(englishGuidance)

    // A time-window-only recall is unchanged and never mentions long-term files.
    const recall = text(await tool.execute({ start: WINDOW.start, end: WINDOW.end }, {}))
    expect(recall).toContain('父摘要')
    expect(recall).not.toContain('supportsSearch')
  })
})

describe('manage_memory write reports what it stored (T15)', () => {
  it('returns the localized confirmation and the stored ids', async () => {
    const memory = await newMemory()
    const registry = new ToolRegistry()
    registry.register(createMemoryTools(memory)[1]!)

    const result = await registry.invoke('m1', 'manage_memory', {
      action: 'write',
      content: 'User drinks espresso daily',
      category: 'knowledge',
      tags: ['coffee'],
    })
    expect(result.is_error).toBe(false)
    const stored = (await memory.list()).find(
      (record) => record.content === 'User drinks espresso daily',
    )!
    expect(result.content).toBe(tr('memory.query.remembered', { id: stored.id }))
    expect(result.recalled_memory_ids).toEqual([stored.id])

    // Storing the very same text again points at the memory that already holds it.
    const again = await registry.invoke('m2', 'manage_memory', {
      action: 'write',
      content: 'User drinks espresso daily',
    })
    expect(again.is_error).toBe(false)
    expect(again.content).toBe(tr('memory.query.remembered', { id: stored.id }))
    expect(again.recalled_memory_ids).toEqual([stored.id])

    const invalid: Array<[args: Record<string, unknown>, content: string]> = [
      [{ action: 'write', content: '   ' }, tr('memory.query.write_needs_content')],
      [{ action: 'update' }, tr('memory.query.update_needs_id')],
      [{ action: 'update', memory_id: 'x' }, tr('memory.query.update_needs_content')],
      [{ action: 'associate', memory_id: 'x' }, tr('memory.query.associate_needs_tags')],
      [{ action: 'delete' }, tr('memory.query.delete_needs_id')],
      [{ action: 'explode' }, tr('tool_result.common.unknown_action', { action: 'explode' })],
    ]
    for (const [args, content] of invalid) {
      const out: ToolExecuteOutput = await (createMemoryTools(memory)[1] as Tool).execute(args, {})
      expect(isError(out), JSON.stringify(args)).toBe(true)
      expect(text(out), JSON.stringify(args)).toBe(content)
    }
  })

  it('reports a failing action as an error naming the action, and still raises', async () => {
    const memory = await newMemory()
    vi.spyOn(memory, 'update').mockRejectedValue(new Error('database locked'))
    const manage = createMemoryTools(memory)[1] as Tool
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })

    try {
      await expect(
        manage.execute({ action: 'update', memory_id: 'm9', content: 'x' }, {}),
      ).rejects.toThrow('database locked')
    } finally {
      resetLogging()
    }
    expect(lines).toEqual([
      expect.stringMatching(
        /ERROR +\| \[core\.tools\.memory\] manage_memory failed \(action='update', memory_id='m9'\): database locked$/,
      ),
    ])
  })
})
