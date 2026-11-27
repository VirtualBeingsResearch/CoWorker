import { randomBytes } from 'node:crypto'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from './jsonPersistence.js'
import type { Tool } from './tools/registry.js'

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export interface TaskRecord {
  id: string
  description: string
  details: string
  status: TaskStatus
  created_at: string
  updated_at: string
}

const VALID_STATUSES = new Set<TaskStatus>(['pending', 'in_progress', 'completed', 'cancelled'])

function parseRawTask(raw: unknown): TaskRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec['id'] ?? '').trim()
  if (!id) return null
  const rawStatus = String(rec['status'] ?? 'pending') as TaskStatus
  const status: TaskStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'pending'
  const now = new Date().toISOString()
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

/**
 * Persistent JSON-backed TaskStore matching Python's `reasoning_tools.TaskStore`
 * (`data/tasks.json` -> `{ "tasks": [...] }`).
 */
export class TaskStore {
  private readonly filePath: string | null
  private readonly tasks = new Map<string, TaskRecord>()

  constructor(filePath = ':memory:') {
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    if (this.filePath) {
      const parsed = readJsonFileSync<unknown>(this.filePath)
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
    atomicWriteJsonSync(this.filePath, { tasks: this.list() })
  }

  create(description: string, details = '', status: TaskStatus = 'pending'): TaskRecord {
    const now = new Date().toISOString()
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
    return { ...record }
  }

  get(id: string): TaskRecord | null {
    const found = this.tasks.get(id)
    return found ? { ...found } : null
  }

  list(status?: TaskStatus): TaskRecord[] {
    return [...this.tasks.values()]
      .filter((t) => !status || t.status === status)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((t) => ({ ...t }))
  }

  update(
    id: string,
    patch: {
      description?: string
      details?: string
      detailsMode?: 'replace' | 'append'
      status?: TaskStatus
    },
  ): TaskRecord | null {
    const existing = this.tasks.get(id)
    if (!existing) return null
    const nextDescription =
      patch.description !== undefined ? patch.description.trim() : existing.description
    let nextDetails = existing.details
    if (patch.details !== undefined) {
      nextDetails =
        patch.detailsMode === 'append' && existing.details
          ? `${existing.details}\n${patch.details}`
          : patch.details
    }
    const nextStatus = patch.status ?? existing.status
    const updatedAt = new Date().toISOString()
    const updated: TaskRecord = {
      ...existing,
      description: nextDescription,
      details: nextDetails,
      status: nextStatus,
      updated_at: updatedAt,
    }
    this.tasks.set(id, updated)
    this.persist()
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
    const deleted = this.tasks.delete(id)
    if (deleted) {
      this.persist()
    }
    return deleted
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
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
      if (!desc) throw new Error('description is required')
      const details = typeof args['details'] === 'string' ? args['details'] : ''
      const status: TaskStatus = args['status'] === 'in_progress' ? 'in_progress' : 'pending'
      const task = store.create(desc, details, status)
      return JSON.stringify(task)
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
      return JSON.stringify(task, null, 2)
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
      const status = typeof args['status'] === 'string' ? (args['status'] as TaskStatus) : undefined
      const items = store.list(status)
      if (items.length === 0) return tr('tool_result.task.empty')
      const lines = [tr('tool_result.task.list_title', { count: items.length })]
      for (const t of items) {
        const suffix = t.details.trim() ? tr('loop.task_details_hint') : ''
        lines.push(`- [${t.id}] [${t.status}] ${t.description}${suffix}`)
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
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
          description: { type: 'string' },
          details: { type: 'string' },
          details_update_mode: { type: 'string', enum: ['replace', 'append'], default: 'replace' },
        },
        required: ['task_id'],
      },
    },
    async execute(args) {
      const id = String(args['task_id'] ?? '').trim()
      const mode =
        typeof args['details_update_mode'] === 'string' ? args['details_update_mode'] : 'replace'
      if (mode !== 'replace' && mode !== 'append') {
        throw new Error(tr('tool_result.task.unknown_details_mode', { mode }))
      }
      const updated = store.update(id, {
        status: typeof args['status'] === 'string' ? (args['status'] as TaskStatus) : undefined,
        description: typeof args['description'] === 'string' ? args['description'] : undefined,
        details: typeof args['details'] === 'string' ? args['details'] : undefined,
        detailsMode: mode,
      })
      if (!updated) throw new Error(tr('tool_result.task.missing', { id }))
      return JSON.stringify(updated)
    },
  }

  return [taskCreate, taskGet, taskList, taskUpdate]
}
