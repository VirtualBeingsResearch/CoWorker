import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Tool } from './registry.js'

export interface AlarmRecord {
  id: string
  fire_at: string
  message: string
  created_at: string
  fired: boolean
}

interface AlarmRow {
  id: string
  fire_at: string
  message: string
  created_at: string
  fired: number
}

/**
 * Persistent SQLite-backed AlarmStore (node:sqlite) surviving restarts.
 */
export class AlarmStore {
  private db: DatabaseSync

  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS alarms (
        id TEXT PRIMARY KEY,
        fire_at TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        fired INTEGER NOT NULL DEFAULT 0
      );
    `)
  }

  set(fireAt: Date, message: string): AlarmRecord {
    const id = `alarm_${randomBytes(4).toString('hex')}`
    const record: AlarmRecord = {
      id,
      fire_at: fireAt.toISOString(),
      message,
      created_at: new Date().toISOString(),
      fired: false,
    }
    this.db
      .prepare('INSERT INTO alarms (id, fire_at, message, created_at, fired) VALUES (?, ?, ?, ?, 0)')
      .run(record.id, record.fire_at, record.message, record.created_at)
    return record
  }

  list(includeFired = false): AlarmRecord[] {
    const rows = (
      includeFired
        ? this.db.prepare('SELECT * FROM alarms ORDER BY fire_at ASC').all()
        : this.db.prepare('SELECT * FROM alarms WHERE fired = 0 ORDER BY fire_at ASC').all()
    ) as unknown as AlarmRow[]
    return rows.map((r) => ({ ...r, fired: r.fired !== 0 }))
  }

  cancel(id: string): boolean {
    const res = this.db.prepare('DELETE FROM alarms WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  claimDue(now = new Date()): AlarmRecord[] {
    const iso = now.toISOString()
    const rows = this.db
      .prepare('SELECT * FROM alarms WHERE fired = 0 AND fire_at <= ? ORDER BY fire_at ASC')
      .all(iso) as unknown as AlarmRow[]
    for (const row of rows) {
      this.db.prepare('UPDATE alarms SET fired = 1 WHERE id = ?').run(row.id)
    }
    return rows.map((r) => ({ ...r, fired: true }))
  }

  close(): void {
    this.db.close()
  }
}

export function createAlarmTools(store: AlarmStore): Tool[] {
  const setAlarm: Tool = {
    definition: {
      name: 'set_alarm',
      description: 'Schedule a future reminder alarm by ISO timestamp or delay_seconds.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          fire_at: { type: 'string' },
          delay_seconds: { type: 'number' },
        },
        required: ['message'],
      },
    },
    async execute(args) {
      const message = String(args['message'] ?? '').trim()
      let fireAt: Date
      if (typeof args['fire_at'] === 'string' && args['fire_at'].trim()) {
        fireAt = new Date(args['fire_at'])
        if (Number.isNaN(fireAt.getTime())) throw new Error('Invalid fire_at timestamp')
      } else if (typeof args['delay_seconds'] === 'number' && args['delay_seconds'] > 0) {
        fireAt = new Date(Date.now() + args['delay_seconds'] * 1000)
      } else {
        throw new Error('Either fire_at or positive delay_seconds is required')
      }
      return JSON.stringify(store.set(fireAt, message))
    },
  }

  const listAlarms: Tool = {
    definition: {
      name: 'list_alarms',
      description: 'List active scheduled alarms.',
      parameters: { type: 'object', properties: {} },
    },
    async execute() {
      return JSON.stringify(store.list(false))
    },
  }

  const cancelAlarm: Tool = {
    definition: {
      name: 'cancel_alarm',
      description: 'Cancel a scheduled alarm by id.',
      parameters: {
        type: 'object',
        properties: { alarm_id: { type: 'string' } },
        required: ['alarm_id'],
      },
    },
    async execute(args) {
      return store.cancel(String(args['alarm_id'] ?? '')) ? 'cancelled' : 'not_found'
    },
  }

  return [setAlarm, listAlarms, cancelAlarm]
}
