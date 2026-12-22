import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from './jsonPersistence.js'
import { getLogger } from '../logger.js'
import type { Tool } from '../tools/registry.js'

const log = getLogger('core.taskStore')

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

/** `deleted` is accepted by `task_update` only: it removes the task for good. */
export type TaskUpdateStatus = TaskStatus | 'deleted'

export type TaskDetailsMode = 'replace' | 'append' | 'patch'

export interface TaskRecord {
  id: string
  description: string
  details: string
  status: TaskStatus
  created_at: string
  updated_at: string
}

/**
 * Read-only notification of a task mutation, used by event-driven trigger
 * sources. `previousStatus` is `null` when the task was just created.
 */
export interface TaskChangeEvent {
  taskId: string
  status: TaskUpdateStatus
  previousStatus: TaskStatus | null
  description: string
}

/** What `TaskStore.update` returns for `status: 'deleted'`: the task as it was, now removed. */
export interface DeletedTaskRecord extends Omit<TaskRecord, 'status'> {
  status: 'deleted'
}

const VALID_STATUSES = new Set<string>([
  'pending',
  'in_progress',
  'completed',
  'cancelled',
  'deleted',
])
const VALID_DETAILS_MODES = new Set<string>(['replace', 'append', 'patch'])

/** Thrown when a `details_update_mode: 'patch'` diff cannot be applied; nothing is mutated. */
export class DetailsPatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DetailsPatchError'
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function parseRawTask(raw: unknown): TaskRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec['id'] ?? '').trim()
  if (!id) return null
  const rawStatus = String(rec['status'] ?? 'pending')
  const status: TaskStatus =
    rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'cancelled'
      ? rawStatus
      : 'pending'
  const now = nowIso()
  return {
    id,
    description: String(rec['description'] ?? '').trim(),
    details: String(rec['details'] ?? ''),
    status,
    created_at:
      typeof rec['created_at'] === 'string' && rec['created_at'] ? rec['created_at'] : now,
    updated_at:
      typeof rec['updated_at'] === 'string' && rec['updated_at'] ? rec['updated_at'] : now,
  }
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** Lines without terminators, plus whether the text ended with a newline. */
function splitTextLines(text: string): [lines: string[], trailingNewline: boolean] {
  const normalized = normalizeNewlines(text)
  if (normalized === '') return [[], false]
  const trailingNewline = normalized.endsWith('\n')
  const lines = normalized.split('\n')
  if (trailingNewline) lines.pop()
  return [lines, trailingNewline]
}

function joinTextLines(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return trailingNewline ? '\n' : ''
  return lines.join('\n') + (trailingNewline ? '\n' : '')
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const UNSUPPORTED_PATCH_PREFIXES = [
  'diff --git ',
  'Binary files ',
  'rename ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
]

function parseHunkHeader(line: string): [oldStart: number, oldCount: number, newCount: number] {
  const match = HUNK_HEADER_RE.exec(line)
  if (!match) {
    throw new DetailsPatchError(tr('tool_result.task_patch.invalid_header', { line }))
  }
  return [Number(match[1]), Number(match[2] ?? '1'), Number(match[4] ?? '1')]
}

/**
 * Applies a small, single-document unified diff to task details, mirroring
 * Python's `_apply_unified_diff`. Only ordinary text hunks are supported: the
 * task details stay a plain Markdown field, not a filesystem.
 */
export function applyUnifiedDiff(text: string, patch: string): string {
  const normalizedPatch = normalizeNewlines(patch)
  if (!normalizedPatch.trim()) {
    throw new DetailsPatchError(tr('tool_result.task_patch.empty'))
  }

  const [source, sourceTrailingNewline] = splitTextLines(text)
  const patchLines = normalizedPatch.split('\n')
  if (patchLines[patchLines.length - 1] === '') patchLines.pop()

  const out: string[] = []
  let sourcePos = 0
  let i = 0
  let seenFileHeader = false
  let seenHunk = false
  let resultTrailingNewline = sourceTrailingNewline

  while (i < patchLines.length) {
    const line = patchLines[i]!
    if (UNSUPPORTED_PATCH_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      throw new DetailsPatchError(tr('tool_result.task_patch.unsupported_metadata'))
    }
    if (line.startsWith('--- ')) {
      if (seenFileHeader || seenHunk) {
        throw new DetailsPatchError(tr('tool_result.task_patch.multi_file'))
      }
      if (i + 1 >= patchLines.length || !patchLines[i + 1]!.startsWith('+++ ')) {
        throw new DetailsPatchError(tr('tool_result.task_patch.missing_plus_header'))
      }
      seenFileHeader = true
      i += 2
      continue
    }
    if (line.startsWith('+++ ')) {
      throw new DetailsPatchError(tr('tool_result.task_patch.missing_minus_header'))
    }
    if (!line.startsWith('@@ ')) {
      throw new DetailsPatchError(tr('tool_result.task_patch.unexpected', { line }))
    }

    seenHunk = true
    const [oldStart, oldCount, newCount] = parseHunkHeader(line)
    i += 1

    const targetPos = oldStart === 0 && oldCount === 0 ? 0 : oldStart - 1
    if (targetPos < sourcePos || targetPos > source.length) {
      throw new DetailsPatchError(tr('tool_result.task_patch.out_of_bounds'))
    }
    out.push(...source.slice(sourcePos, targetPos))
    sourcePos = targetPos

    let oldSeen = 0
    let newSeen = 0
    while (i < patchLines.length && !patchLines[i]!.startsWith('@@ ')) {
      const hunkLine = patchLines[i]!
      if (hunkLine === '\\ No newline at end of file') {
        resultTrailingNewline = false
        i += 1
        continue
      }
      if (hunkLine.startsWith('--- ') || hunkLine.startsWith('+++ ')) {
        throw new DetailsPatchError(tr('tool_result.task_patch.multi_file'))
      }
      if (!hunkLine) {
        throw new DetailsPatchError(tr('tool_result.task_patch.missing_prefix'))
      }
      const op = hunkLine[0]!
      const value = hunkLine.slice(1)
      if (op === ' ') {
        if (sourcePos >= source.length || source[sourcePos] !== value) {
          throw new DetailsPatchError(tr('tool_result.task_patch.context_mismatch', { value }))
        }
        out.push(value)
        sourcePos += 1
        oldSeen += 1
        newSeen += 1
      } else if (op === '-') {
        if (sourcePos >= source.length || source[sourcePos] !== value) {
          throw new DetailsPatchError(tr('tool_result.task_patch.deletion_mismatch', { value }))
        }
        sourcePos += 1
        oldSeen += 1
      } else if (op === '+') {
        out.push(value)
        newSeen += 1
        resultTrailingNewline = true
      } else {
        throw new DetailsPatchError(tr('tool_result.task_patch.invalid_prefix', { op }))
      }
      i += 1
    }

    if (oldSeen !== oldCount || newSeen !== newCount) {
      throw new DetailsPatchError(
        tr('tool_result.task_patch.count_mismatch', {
          old_seen: oldSeen,
          old_count: oldCount,
          new_seen: newSeen,
          new_count: newCount,
        }),
      )
    }
  }

  if (!seenHunk) {
    throw new DetailsPatchError(tr('tool_result.task_patch.no_hunk'))
  }
  out.push(...source.slice(sourcePos))
  return joinTextLines(out, resultTrailingNewline)
}

function parseTaskTime(value: string): Date | null {
  if (!value) return null
  const parsed = new Date(value.replaceAll('Z', '+00:00'))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** Calendar days between two local dates, positive when `value` is in the past. */
function calendarDayDelta(now: Date, value: Date): number {
  const dayMs = 86_400_000
  const nowDay = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const valueDay = Date.UTC(value.getFullYear(), value.getMonth(), value.getDate())
  return Math.round((nowDay - valueDay) / dayMs)
}

function relativeTaskTime(value: Date, now: Date): string {
  let seconds = Math.trunc((now.getTime() - value.getTime()) / 1000)
  const future = seconds < 0
  seconds = Math.abs(seconds)
  if (seconds < 60) {
    return tr(future ? 'tool_result.task.soon' : 'tool_result.task.just_now')
  }
  if (seconds < 3600) {
    return tr(future ? 'tool_result.task.minutes_future' : 'tool_result.task.minutes_past', {
      count: Math.trunc(seconds / 60),
    })
  }
  if (seconds < 86400) {
    return tr(future ? 'tool_result.task.hours_future' : 'tool_result.task.hours_past', {
      count: Math.trunc(seconds / 3600),
    })
  }

  let dayDelta = calendarDayDelta(now, value)
  if (future) {
    dayDelta = -dayDelta
    if (dayDelta === 1) return tr('tool_result.task.tomorrow')
    if (dayDelta === 2) return tr('tool_result.task.day_after_tomorrow')
    if (dayDelta < 30) return tr('tool_result.task.days_future', { count: dayDelta })
    if (dayDelta < 365)
      return tr('tool_result.task.months_future', { count: Math.trunc(dayDelta / 30) })
    return tr('tool_result.task.years_future', { count: Math.trunc(dayDelta / 365) })
  }
  if (dayDelta === 0) return tr('tool_result.task.today')
  if (dayDelta === 1) return tr('tool_result.task.yesterday')
  if (dayDelta === 2) return tr('tool_result.task.day_before_yesterday')
  if (dayDelta < 30) return tr('tool_result.task.days_past', { count: dayDelta })
  if (dayDelta < 365)
    return tr('tool_result.task.months_past', { count: Math.trunc(dayDelta / 30) })
  return tr('tool_result.task.years_past', { count: Math.trunc(dayDelta / 365) })
}

function localDateStamp(value: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}

/** A task timestamp as a relative time, with the date added once it is 30+ days away. */
export function formatTaskTime(value: string, now: Date = new Date()): string {
  const parsed = parseTaskTime(value)
  if (!parsed) return value || tr('tool_result.task.unknown_time')
  const relative = relativeTaskTime(parsed, now)
  if (Math.abs(calendarDayDelta(now, parsed)) < 30) return relative
  return tr('tool_result.task.absolute', { relative, date: localDateStamp(parsed) })
}

export function formatTaskTimes(
  createdAt: string,
  updatedAt: string,
  now: Date = new Date(),
): string {
  return tr('tool_result.task.times', {
    created: formatTaskTime(createdAt, now),
    updated: formatTaskTime(updatedAt, now),
  })
}

function hasDetails(task: TaskRecord | DeletedTaskRecord): boolean {
  return task.details.trim().length > 0
}

/** The one-line summary shared by task_create and task_update. */
function taskLine(task: TaskRecord | DeletedTaskRecord, now: Date = new Date()): string {
  const detailsTag = hasDetails(task) ? '(has_details=true)' : ''
  return `[${task.id}]${detailsTag} [${task.status}] [${formatTaskTimes(task.created_at, task.updated_at, now)}] ${task.description}`
}

function timestampOf(task: TaskRecord): number {
  const parsed = Date.parse(task.created_at)
  return Number.isNaN(parsed) ? 0 : parsed
}

/**
 * Persistent JSON-backed TaskStore matching Python's `reasoning_tools.TaskStore`
 * (`data/tasks.json` -> `{ "tasks": [...] }`).
 */
export class TaskStore {
  private readonly filePath: string | null
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly changeListeners = new Set<(event: TaskChangeEvent) => void>()

  constructor(filePath = ':memory:') {
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    if (this.filePath) {
      const parsed = readJsonFileSync<unknown>(this.filePath)
      // The reader answers `null` for a missing file and for one it cannot parse alike.
      if (parsed === null && existsSync(this.filePath)) {
        log.warn(
          `Failed to load tasks from ${this.filePath}: the file is empty, unreadable or not valid JSON`,
        )
      }
      const listRaw = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { tasks?: unknown[] }).tasks)
          ? (parsed as { tasks: unknown[] }).tasks
          : []
      for (const item of listRaw) {
        const record = parseRawTask(item)
        if (record) {
          this.tasks.set(record.id, record)
        }
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return
    try {
      atomicWriteJsonSync(this.filePath, { tasks: this.list() })
    } catch (err) {
      // The tool call still fails with this error; the store says what could not be written.
      log.warn(`Failed to save tasks to ${this.filePath}:`, err)
      throw err
    }
  }

  /**
   * Follows task creations and updates. The listener runs after the mutation
   * has been persisted, and a listener fault can never break the task store.
   */
  onTaskChange(listener: (event: TaskChangeEvent) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  private notifyTaskChange(event: TaskChangeEvent): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener(event)
      } catch (err) {
        log.warn('Task change listener failed:', err)
      }
    }
  }

  create(description: string, details = '', status: TaskStatus = 'pending'): TaskRecord {
    // Callers may pass anything at runtime; `deleted` is not a state a new task can have.
    const statusKey: string = status
    if (statusKey === 'deleted' || !VALID_STATUSES.has(statusKey)) {
      throw new Error(tr('tool_result.task.invalid_status', { status: statusKey }))
    }
    const now = nowIso()
    const record: TaskRecord = {
      id: `task_${randomBytes(4).toString('hex')}`,
      description: description.trim(),
      details,
      status,
      created_at: now,
      updated_at: now,
    }
    this.tasks.set(record.id, record)
    this.persist()
    this.notifyTaskChange({
      taskId: record.id,
      status: record.status,
      previousStatus: null,
      description: record.description,
    })
    return { ...record }
  }

  get(id: string): TaskRecord | null {
    const found = this.tasks.get(id)
    return found ? { ...found } : null
  }

  list(status?: TaskStatus): TaskRecord[] {
    return [...this.tasks.values()]
      .filter((t) => !status || t.status === status)
      .sort((a, b) => timestampOf(a) - timestampOf(b))
      .map((t) => ({ ...t }))
  }

  /**
   * Updates a task. `status: 'deleted'` removes it for good and returns the
   * record as deleted. With `detailsMode: 'patch'`, `details` is a unified diff.
   * Throws for an unknown status or details mode, or when the diff does not
   * apply; in every failure case the stored task is left untouched.
   */
  update(
    id: string,
    patch: {
      description?: string
      details?: string
      detailsMode?: TaskDetailsMode
      status?: TaskUpdateStatus
    },
  ): TaskRecord | DeletedTaskRecord | null {
    const existing = this.tasks.get(id)
    if (!existing) return null
    if (patch.status !== undefined && !VALID_STATUSES.has(patch.status)) {
      throw new Error(tr('tool_result.task.invalid_status', { status: patch.status }))
    }

    if (patch.status === 'deleted') {
      const deleted: DeletedTaskRecord = { ...existing, status: 'deleted', updated_at: nowIso() }
      this.tasks.delete(id)
      this.persist()
      this.notifyTaskChange({
        taskId: id,
        status: 'deleted',
        previousStatus: existing.status,
        description: deleted.description,
      })
      return deleted
    }

    let nextDetails = existing.details
    if (patch.details !== undefined) {
      const mode = patch.detailsMode ?? 'replace'
      if (!VALID_DETAILS_MODES.has(mode)) {
        throw new Error(tr('tool_result.task.unknown_details_mode', { mode }))
      }
      if (mode === 'replace') {
        nextDetails = patch.details
      } else if (mode === 'append') {
        nextDetails = existing.details
        if (nextDetails && !nextDetails.endsWith('\n')) nextDetails += '\n'
        nextDetails += patch.details
      } else {
        nextDetails = applyUnifiedDiff(existing.details, patch.details)
      }
    }

    const updated: TaskRecord = {
      ...existing,
      status: patch.status ?? existing.status,
      description:
        patch.description !== undefined ? patch.description.trim() : existing.description,
      details: nextDetails,
      updated_at: nowIso(),
    }
    this.tasks.set(id, updated)
    this.persist()
    this.notifyTaskChange({
      taskId: id,
      status: updated.status,
      previousStatus: existing.status,
      description: updated.description,
    })
    return { ...updated }
  }

  purgeCompleted(): number {
    let removed = 0
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'completed' || task.status === 'cancelled') {
        this.tasks.delete(id)
        removed += 1
      }
    }
    if (removed > 0) {
      this.persist()
    }
    return removed
  }

  delete(id: string): boolean {
    const existing = this.tasks.get(id)
    if (!existing) return false
    this.tasks.delete(id)
    this.persist()
    this.notifyTaskChange({
      taskId: id,
      status: 'deleted',
      previousStatus: existing.status,
      description: existing.description,
    })
    return true
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
}

function strArg(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function createTaskTools(store: TaskStore): Tool[] {
  const taskCreate: Tool = {
    definition: {
      name: 'task_create',
      description: '创建一个新的跟踪任务。',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: '任务简述' },
          details: { type: 'string', description: '可选详细说明' },
          status: { type: 'string', enum: ['pending', 'in_progress'], default: 'pending' },
        },
        required: ['description'],
      },
    },
    async execute(args) {
      const desc = String(args['description'] ?? '').trim()
      if (!desc) throw new Error(tr('tool_result.task.description_required'))
      const details = strArg(args['details']) ?? ''
      const status: TaskStatus = args['status'] === 'in_progress' ? 'in_progress' : 'pending'
      return taskLine(store.create(desc, details, status))
    },
  }

  const taskGet: Tool = {
    definition: {
      name: 'task_get',
      description: '查看指定任务的完整详情。',
      parameters: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
      },
    },
    async execute(args) {
      const id = String(args['task_id'] ?? '').trim()
      const task = store.get(id)
      if (!task) throw new Error(tr('tool_result.task.missing', { id }))
      return [
        `id: ${task.id}`,
        `status: ${task.status}`,
        `time: ${formatTaskTimes(task.created_at, task.updated_at)}`,
        `created_at: ${task.created_at}`,
        `updated_at: ${task.updated_at}`,
        `description: ${task.description}`,
        `has_details: ${hasDetails(task)}`,
        `details:`,
        task.details,
      ].join('\n')
    },
  }

  const taskList: Tool = {
    definition: {
      name: 'task_list',
      description: '列出当前所有任务。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
        },
      },
    },
    async execute(args) {
      const status = strArg(args['status'])
      if (status !== undefined && !VALID_STATUSES.has(status)) {
        throw new Error(tr('tool_result.task.invalid_status', { status }))
      }
      const items = store.list(status as TaskStatus | undefined)
      if (items.length === 0) return tr('tool_result.task.empty')
      const lines = [tr('tool_result.task.list_title', { count: items.length })]
      for (const task of items) {
        const suffix = hasDetails(task) ? ' has_details=true' : ''
        lines.push(
          `- [${task.id}] [${task.status}] [${formatTaskTimes(task.created_at, task.updated_at)}] ${task.description}${suffix}`,
        )
      }
      return lines.join('\n')
    },
  }

  const taskUpdate: Tool = {
    definition: {
      name: 'task_update',
      description: '更新任务状态、描述或详情。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed', 'cancelled', 'deleted'],
          },
          description: { type: 'string' },
          details: { type: 'string' },
          details_update_mode: {
            type: 'string',
            enum: ['replace', 'append', 'patch'],
            default: 'replace',
          },
        },
        required: ['task_id'],
      },
    },
    async execute(args) {
      const id = String(args['task_id'] ?? '').trim()
      // `details_mode` is accepted as a shorter alias of `details_update_mode`.
      const mode = strArg(args['details_update_mode']) ?? strArg(args['details_mode']) ?? 'replace'
      if (!VALID_DETAILS_MODES.has(mode)) {
        throw new Error(tr('tool_result.task.unknown_details_mode', { mode }))
      }
      const details = strArg(args['details'])
      const updated = store.update(id, {
        status: strArg(args['status']) as TaskUpdateStatus | undefined,
        description: strArg(args['description']),
        ...(details !== undefined ? { details, detailsMode: mode as TaskDetailsMode } : {}),
      })
      if (!updated) throw new Error(tr('tool_result.task.missing', { id }))
      return taskLine(updated)
    },
  }

  return [taskCreate, taskGet, taskList, taskUpdate]
}
