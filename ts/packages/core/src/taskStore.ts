import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tr } from '@coworker/i18n'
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

/**
 * Persistent SQLite-backed TaskStore matching Python's `reasoning_tools.TaskStore`.
 */
export class TaskStore {
  private db: DatabaseSync

  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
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
    this.db
      .prepare(
        'INSERT INTO tasks (id, description, details, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(record.id, record.description, record.details, record.status, record.created_at, record.updated_at)
    return record
  }

  get(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRecord | undefined
    return row ?? null
  }

  list(status?: TaskStatus): TaskRecord[] {
    const rows = (
      status
        ? this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC').all(status)
        : this.db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all()
    ) as unknown as TaskRecord[]
    return rows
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
    const existing = this.get(id)
    if (!existing) return null
    const nextDescription = patch.description !== undefined ? patch.description.trim() : existing.description
    let nextDetails = existing.details
    if (patch.details !== undefined) {
      nextDetails =
        patch.detailsMode === 'append' && existing.details
          ? `${existing.details}\n${patch.details}`
          : patch.details
    }
    const nextStatus = patch.status ?? existing.status
    const updatedAt = new Date().toISOString()
    this.db
      .prepare('UPDATE tasks SET description = ?, details = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(nextDescription, nextDetails, nextStatus, updatedAt, id)
    return {
      ...existing,
      description: nextDescription,
      details: nextDetails,
      status: nextStatus,
      updated_at: updatedAt,
    }
  }

  purgeCompleted(): number {
    const res = this.db
      .prepare("DELETE FROM tasks WHERE status IN ('completed', 'cancelled')")
      .run()
    return Number(res.changes)
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  close(): void {
    this.db.close()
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
      const mode = typeof args['details_update_mode'] === 'string' ? args['details_update_mode'] : 'replace'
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
