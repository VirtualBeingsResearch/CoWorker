import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, resetLogging } from '../src/logger.js'
import {
  applyUnifiedDiff,
  createTaskTools,
  DetailsPatchError,
  TaskStore,
  formatTaskTime,
  formatTaskTimes,
  type TaskUpdateStatus,
} from '../src/runtime/taskStore.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-task-tools-'))
  dirs.push(dir)
  return dir
}

function text(out: unknown): string {
  return typeof out === 'string' ? out : String((out as { content: string }).content)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Matches a catalog template whatever fills its placeholders. */
function templateMatcher(key: string): RegExp {
  const parts = withLocale('zh-CN', () => tr(key, {}))
    .split(/\{\{\w+\}\}/)
    .map(escapeRegExp)
  return new RegExp(`^${parts.join('.+')}$`)
}

/** A local-time timestamp, so expectations do not depend on the machine's zone. */
function local(year: number, month: number, day: number, hours: number, minutes = 0): string {
  return new Date(year, month - 1, day, hours, minutes).toISOString()
}

function tools(store: TaskStore) {
  const [create, get, list, update] = createTaskTools(store)
  return { create: create!, get: get!, list: list!, update: update! }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('task details unified diff (T7)', () => {
  it('replaces, inserts and applies several hunks like Python', () => {
    expect(
      applyUnifiedDiff(
        '## Goal\nold\n## Next\none\n',
        '--- details\n+++ details\n@@ -1,4 +1,4 @@\n ## Goal\n-old\n+new\n ## Next\n one\n',
      ),
    ).toBe('## Goal\nnew\n## Next\none\n')

    expect(
      applyUnifiedDiff('a\nb\nc\nd\n', '@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -4,1 +4,2 @@\n d\n+e\n'),
    ).toBe('a\nB\nc\nd\ne\n')

    // Into an empty document.
    expect(applyUnifiedDiff('', '@@ -0,0 +1,2 @@\n+first\n+second\n')).toBe('first\nsecond\n')

    // A last line without trailing newline keeps that property.
    expect(
      applyUnifiedDiff('a\nb', '@@ -2,1 +2,2 @@\n b\n+c\n\\ No newline at end of file\n'),
    ).toBe('a\nb\nc')

    // CRLF input and patch are normalized.
    expect(applyUnifiedDiff('a\r\nb\r\n', '@@ -2,1 +2,1 @@\r\n-b\r\n+B\r\n')).toBe('a\nB\n')
  })

  it('rejects malformed or unsupported patches with the matching reason', () => {
    const cases: Array<[patch: string, key: string]> = [
      ['   ', 'tool_result.task_patch.empty'],
      ['not a hunk', 'tool_result.task_patch.unexpected'],
      ['@@ -1,1 +1,3 @@\n-a\n+b\n+c', 'tool_result.task_patch.count_mismatch'],
      ['@@ -1,1 +1,1 @@\n-wrong\n+b', 'tool_result.task_patch.deletion_mismatch'],
      ['@@ -1,2 +1,2 @@\n wrong\n-a\n+b', 'tool_result.task_patch.context_mismatch'],
      ['@@ -9,1 +9,1 @@\n-a\n+b', 'tool_result.task_patch.out_of_bounds'],
      ['@@ -2,1 +2,1 @@\n-b\n+B\n@@ -1,1 +1,1 @@\n-a\n+A', 'tool_result.task_patch.out_of_bounds'],
      [
        '--- details\n+++ details\n@@ -1,1 +1,1 @@\n-a\n+b\n--- other\n+++ other\n@@ -1,1 +1,1 @@\n-x\n+y',
        'tool_result.task_patch.multi_file',
      ],
      ['--- details\n', 'tool_result.task_patch.missing_plus_header'],
      ['+++ details\n', 'tool_result.task_patch.missing_minus_header'],
      ['diff --git a b\n@@ -1,1 +1,1 @@\n-a\n+b', 'tool_result.task_patch.unsupported_metadata'],
      ['@@ -1,1 +1,1 @@\n-a\n+b\n@@ bogus', 'tool_result.task_patch.invalid_header'],
      ['@@ -1,1 +1,1 @@\n-a\n\n+b', 'tool_result.task_patch.missing_prefix'],
      ['@@ -1,1 +1,1 @@\n-a\n*b', 'tool_result.task_patch.invalid_prefix'],
      // A header without the `+` side is malformed rather than a count mismatch.
      ['@@ -1,1 @@\n-a', 'tool_result.task_patch.invalid_header'],
      ['--- details\n+++ details\n', 'tool_result.task_patch.no_hunk'],
    ]
    for (const [patch, key] of cases) {
      let error: unknown
      try {
        applyUnifiedDiff('a\nb\n', patch)
      } catch (err) {
        error = err
      }
      expect(error, JSON.stringify(patch)).toBeInstanceOf(DetailsPatchError)
      expect((error as DetailsPatchError).message, JSON.stringify(patch)).toMatch(
        templateMatcher(key),
      )
    }
  })
})

describe('TaskStore patch mode, deletion and validation (T7)', () => {
  it('applies a details patch and persists it', () => {
    const file = path.join(tempDir(), 'tasks.json')
    const store = new TaskStore(file)
    const task = store.create('ship it', 'a\nb\nc\n')
    store.update(task.id, { details: '@@ -2,1 +2,1 @@\n-b\n+B', detailsMode: 'patch' })
    expect(store.get(task.id)?.details).toBe('a\nB\nc\n')
    expect(new TaskStore(file).get(task.id)?.details).toBe('a\nB\nc\n')
  })

  it('keeps the task untouched when the patch, status or mode is invalid', () => {
    const store = new TaskStore(':memory:')
    const task = store.create('old description', 'a\nb\n')

    expect(() =>
      store.update(task.id, {
        status: 'in_progress',
        description: 'new description',
        details: '@@ -1,2 +1,2 @@\n a\n-missing\n+new',
        detailsMode: 'patch',
      }),
    ).toThrow(DetailsPatchError)
    expect(store.get(task.id)).toMatchObject({
      status: 'pending',
      description: 'old description',
      details: 'a\nb\n',
    })

    expect(() => store.update(task.id, { status: 'finished' as TaskUpdateStatus })).toThrow(
      tr('tool_result.task.invalid_status', { status: 'finished' }),
    )
    expect(() => store.update(task.id, { details: 'x', detailsMode: 'merge' as 'patch' })).toThrow(
      tr('tool_result.task.unknown_details_mode', { mode: 'merge' }),
    )
    expect(() => store.create('', 'details', 'deleted' as 'pending')).toThrow(
      tr('tool_result.task.invalid_status', { status: 'deleted' }),
    )
    expect(store.get(task.id)).toMatchObject({ status: 'pending', details: 'a\nb\n' })
  })

  it('appends on a fresh line and removes the task for status deleted', () => {
    const store = new TaskStore(':memory:')
    const task = store.create('append', 'first line')
    store.update(task.id, { details: 'second', detailsMode: 'append' })
    expect(store.get(task.id)?.details).toBe('first line\nsecond')
    // An existing trailing newline is not doubled.
    store.update(task.id, { details: 'third\n', detailsMode: 'append' })
    store.update(task.id, { details: 'fourth', detailsMode: 'append' })
    expect(store.get(task.id)?.details).toBe('first line\nsecond\nthird\nfourth')

    const deleted = store.update(task.id, { status: 'deleted' })
    expect(deleted).toMatchObject({ id: task.id, status: 'deleted' })
    expect(store.get(task.id)).toBeNull()
    expect(store.list()).toEqual([])
    expect(store.update('missing', { status: 'completed' })).toBeNull()
  })
})

describe('task tools return localized one-line summaries instead of JSON (T7)', () => {
  it('creates, lists, gets and updates tasks with readable text', async () => {
    const store = new TaskStore(':memory:')
    const { create, get, list, update } = tools(store)

    const created = text(
      await create.execute({ description: 'Finish parity', details: 'All 12 items' }, {}),
    )
    const id = /\[(task_[0-9a-f]+)\]/.exec(created)?.[1] ?? ''
    expect(id).toMatch(/^task_[0-9a-f]{8}$/)
    expect(created).toBe(
      `[${id}](has_details=true) [pending] [${tr('tool_result.task.times', {
        created: tr('tool_result.task.just_now'),
        updated: tr('tool_result.task.just_now'),
      })}] Finish parity`,
    )

    const bare = text(await create.execute({ description: 'No details' }, {}))
    expect(bare).toMatch(
      new RegExp(
        `^\\[task_[0-9a-f]{8}\\] \\[pending\\] \\[${escapeRegExp(
          tr('tool_result.task.times', {
            created: tr('tool_result.task.just_now'),
            updated: tr('tool_result.task.just_now'),
          }),
        )}\\] No details$`,
      ),
    )

    const listed = text(await list.execute({}, {})).split('\n')
    expect(listed).toHaveLength(3)
    expect(listed[0]).toBe(tr('tool_result.task.list_title', { count: 2 }))
    expect(listed[1]).toBe(`- ${created.replace('](has_details=true)', ']')} has_details=true`)
    expect(listed[2]).toBe(`- ${bare}`)

    const fetched = text(await get.execute({ task_id: id }, {}))
    expect(fetched).toBe(
      [
        `id: ${id}`,
        'status: pending',
        `time: ${tr('tool_result.task.times', {
          created: tr('tool_result.task.just_now'),
          updated: tr('tool_result.task.just_now'),
        })}`,
        `created_at: ${store.get(id)?.created_at}`,
        `updated_at: ${store.get(id)?.updated_at}`,
        'description: Finish parity',
        'has_details: true',
        'details:',
        'All 12 items',
      ].join('\n'),
    )

    const updated = text(
      await update.execute(
        {
          task_id: id,
          status: 'in_progress',
          details: '@@ -1,1 +1,2 @@\n All 12 items\n+- [ ] first',
          details_update_mode: 'patch',
        },
        {},
      ),
    )
    expect(updated).toMatch(
      new RegExp(
        `^\\[${id}\\]\\(has_details=true\\) \\[in_progress\\] \\[${escapeRegExp(
          tr('tool_result.task.times', {
            created: tr('tool_result.task.just_now'),
            updated: tr('tool_result.task.just_now'),
          }),
        )}\\] Finish parity$`,
      ),
    )
    // Adding a line gives the details a trailing newline, as in Python.
    expect(store.get(id)!.details).toBe('All 12 items\n- [ ] first\n')

    // `details_mode` works as the shorter alias of `details_update_mode`.
    await update.execute({ task_id: id, details: 'replaced', details_mode: 'replace' }, {})
    expect(store.get(id)!.details).toBe('replaced')
  })

  it('deletes through status=deleted and reports invalid input as errors', async () => {
    const store = new TaskStore(':memory:')
    const { create, list, update } = tools(store)
    const id = store.create('gone soon', 'x').id

    const deleted = text(await update.execute({ task_id: id, status: 'deleted' }, {}))
    expect(deleted).toMatch(
      new RegExp(`^\\[${id}\\]\\(has_details=true\\) \\[deleted\\] \\[.*\\] gone soon$`),
    )
    expect(store.get(id)).toBeNull()
    expect(text(await list.execute({}, {}))).toBe(tr('tool_result.task.empty'))

    await expect(update.execute({ task_id: id, status: 'completed' }, {})).rejects.toThrow(
      tr('tool_result.task.missing', { id }),
    )
    const other = store.create('keep').id
    await expect(update.execute({ task_id: other, status: 'done' }, {})).rejects.toThrow(
      tr('tool_result.task.invalid_status', { status: 'done' }),
    )
    await expect(
      update.execute({ task_id: other, details: 'x', details_update_mode: 'merge' }, {}),
    ).rejects.toThrow(tr('tool_result.task.unknown_details_mode', { mode: 'merge' }))
    await expect(
      update.execute(
        {
          task_id: other,
          details: '@@ -1,1 +1,1 @@\n-a\n+b',
          details_update_mode: 'patch',
        },
        {},
      ),
    ).rejects.toThrow(DetailsPatchError)
    // Without the patch mode the same text simply replaces the details.
    await update.execute({ task_id: other, details: '@@ -1,1 +1,1 @@\n-a\n+b' }, {})
    expect(store.get(other)?.details).toBe('@@ -1,1 +1,1 @@\n-a\n+b')
    await expect(create.execute({ description: '   ' }, {})).rejects.toThrow(
      tr('tool_result.task.description_required'),
    )
    expect(store.get(other)?.status).toBe('pending')
  })

  it('formats task times as relative text, adding the date once it is 30+ days away', () => {
    const now = new Date(2026, 6, 7, 10, 30)
    const absoluteTimes = (): string =>
      formatTaskTimes(local(2026, 5, 10, 9), local(2026, 7, 7, 8, 30), now)
    withLocale('zh-CN', () => {
      expect(absoluteTimes()).toBe('创建于 1 个月前（2026-05-10） / 修改于 2 小时前')
      expect(formatTaskTimes(local(2026, 6, 8, 9), local(2026, 6, 7, 9), now)).toBe(
        '创建于 29 天前 / 修改于 1 个月前（2026-06-07）',
      )
    })
    withLocale('en', () => {
      expect(absoluteTimes()).toBe('created 1 months ago (2026-05-10) / updated 2 hours ago')
    })

    const base = new Date(2026, 6, 7, 10, 30, 0)
    const secondsFromBase = (offset: number): string =>
      new Date(base.getTime() + offset * 1000).toISOString()
    const cases: Array<[value: string, key: string, count: number]> = [
      [secondsFromBase(-20), 'tool_result.task.just_now', 0],
      [secondsFromBase(20), 'tool_result.task.soon', 0],
      [secondsFromBase(-5 * 60), 'tool_result.task.minutes_past', 5],
      [secondsFromBase(3 * 60), 'tool_result.task.minutes_future', 3],
      [secondsFromBase(-3 * 3600), 'tool_result.task.hours_past', 3],
      [secondsFromBase(2 * 3600), 'tool_result.task.hours_future', 2],
      // Whole-day labels need more than 24 hours; closer times stay in hours.
      [local(2026, 7, 6, 8), 'tool_result.task.yesterday', 0],
      [local(2026, 7, 5, 8), 'tool_result.task.day_before_yesterday', 0],
      [local(2026, 7, 8, 12), 'tool_result.task.tomorrow', 0],
      [local(2026, 7, 9, 12), 'tool_result.task.day_after_tomorrow', 0],
      [local(2026, 6, 20, 10), 'tool_result.task.days_past', 17],
      [local(2026, 7, 25, 10), 'tool_result.task.days_future', 18],
      [local(2025, 7, 7, 10), 'tool_result.task.years_past', 1],
    ]
    for (const [value, key, count] of cases) {
      expect(formatTaskTime(value, base), key).toContain(tr(key, { count }))
    }
    expect(formatTaskTime('', base)).toBe(tr('tool_result.task.unknown_time'))
    expect(formatTaskTime('not a date', base)).toBe('not a date')
  })
})

describe('task tools keep their schema contract (T7)', () => {
  it('exposes patch and deleted in task_update', () => {
    const update = createTaskTools(new TaskStore(':memory:'))[3]!
    const properties = update.definition.parameters['properties'] as Record<
      string,
      Record<string, unknown>
    >
    expect(properties['details_update_mode']?.['enum']).toEqual(['replace', 'append', 'patch'])
    expect(properties['status']?.['enum']).toContain('deleted')
  })
})

describe('task store file failures', () => {
  it('warns about a task file it cannot read and about one it cannot write', () => {
    const dir = tempDir()
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    try {
      // A task file that is not JSON loads as nothing, and the next save replaces it.
      const corrupt = path.join(dir, 'tasks.json')
      writeFileSync(corrupt, '{ not json', 'utf8')

      // A file where the task directory should be makes every write fail.
      const blocker = path.join(dir, 'not-a-directory')
      writeFileSync(blocker, '', 'utf8')
      const blocked = new TaskStore(path.join(blocker, 'tasks.json'))

      expect(new TaskStore(corrupt).list()).toEqual([])
      // The mutation still fails; the store only says what could not be written.
      expect(() => blocked.create('doomed')).toThrow()

      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatch(
        /\| WARNING\s+\| \[core\.taskStore\] Failed to load tasks from .*tasks\.json: the file is empty, unreadable or not valid JSON$/,
      )
      expect(lines[1]).toMatch(
        /\| WARNING\s+\| \[core\.taskStore\] Failed to save tasks to .*tasks\.json: \S/,
      )
    } finally {
      resetLogging()
    }
  })
})
