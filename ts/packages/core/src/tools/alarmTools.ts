import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Tool } from './registry.js'

export interface AlarmRecord {
  id: string
  trigger_at: string
  fire_at: string
  message: string
  repeat_seconds: number | null
  created_at: string
  fired: boolean
}

interface AlarmRow {
  id: string
  fire_at: string
  message: string
  repeat_seconds: number | null
  created_at: string
  fired: number
}

function rowToAlarmRecord(row: AlarmRow, firedOverride?: boolean): AlarmRecord {
  const repeat =
    typeof row.repeat_seconds === 'number' &&
    Number.isFinite(row.repeat_seconds) &&
    row.repeat_seconds > 0
      ? Math.trunc(row.repeat_seconds)
      : null
  return {
    id: row.id,
    trigger_at: row.fire_at,
    fire_at: row.fire_at,
    message: row.message,
    repeat_seconds: repeat,
    created_at: row.created_at,
    fired: firedOverride !== undefined ? firedOverride : row.fired !== 0,
  }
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
        repeat_seconds INTEGER,
        created_at TEXT NOT NULL,
        fired INTEGER NOT NULL DEFAULT 0
      );
    `)
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(alarms)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    )
    if (!cols.has('repeat_seconds')) {
      this.db.exec('ALTER TABLE alarms ADD COLUMN repeat_seconds INTEGER')
    }
  }

  set(fireAt: Date, message: string, repeatSeconds?: number | null): AlarmRecord {
    const id = `alarm_${randomBytes(4).toString('hex')}`
    const iso = fireAt.toISOString()
    const repeat =
      typeof repeatSeconds === 'number' && Number.isFinite(repeatSeconds) && repeatSeconds > 0
        ? Math.trunc(repeatSeconds)
        : null
    const record: AlarmRecord = {
      id,
      trigger_at: iso,
      fire_at: iso,
      message,
      repeat_seconds: repeat,
      created_at: new Date().toISOString(),
      fired: false,
    }
    this.db
      .prepare(
        'INSERT INTO alarms (id, fire_at, message, repeat_seconds, created_at, fired) VALUES (?, ?, ?, ?, ?, 0)',
      )
      .run(record.id, record.fire_at, record.message, record.repeat_seconds, record.created_at)
    return record
  }

  list(includeFired = false): AlarmRecord[] {
    const rows = (
      includeFired
        ? this.db.prepare('SELECT * FROM alarms ORDER BY fire_at ASC').all()
        : this.db.prepare('SELECT * FROM alarms WHERE fired = 0 ORDER BY fire_at ASC').all()
    ) as unknown as AlarmRow[]
    return rows.map((r) => rowToAlarmRecord(r))
  }

  cancel(id: string): boolean {
    const res = this.db.prepare('DELETE FROM alarms WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  claimDue(now = new Date()): AlarmRecord[] {
    const iso = now.toISOString()
    const nowMs = now.getTime()
    const rows = this.db
      .prepare('SELECT * FROM alarms WHERE fired = 0 AND fire_at <= ? ORDER BY fire_at ASC')
      .all(iso) as unknown as AlarmRow[]
    for (const row of rows) {
      const repeat =
        typeof row.repeat_seconds === 'number' &&
        Number.isFinite(row.repeat_seconds) &&
        row.repeat_seconds > 0
          ? Math.trunc(row.repeat_seconds)
          : null
      if (repeat !== null) {
        const stepMs = repeat * 1000
        const parsedBase = Date.parse(row.fire_at)
        let nextMs = (Number.isFinite(parsedBase) ? parsedBase : nowMs) + stepMs
        while (nextMs <= nowMs) {
          nextMs += stepMs
        }
        this.db
          .prepare('UPDATE alarms SET fire_at = ?, fired = 0 WHERE id = ?')
          .run(new Date(nextMs).toISOString(), row.id)
      } else {
        this.db.prepare('UPDATE alarms SET fired = 1 WHERE id = ?').run(row.id)
      }
    }
    return rows.map((r) => rowToAlarmRecord(r, true))
  }

  close(): void {
    this.db.close()
  }
}

export function createAlarmTools(store: AlarmStore): Tool[] {
  const setAlarm: Tool = {
    definition: {
      name: 'set_alarm',
      description: 'Schedule a future reminder alarm by ISO timestamp (trigger_at) or delay_seconds, optionally repeating.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          trigger_at: { type: 'string' },
          fire_at: { type: 'string' },
          delay_seconds: { type: 'number' },
          repeat_seconds: { type: 'integer', minimum: 1 },
        },
        required: ['message'],
      },
    },
    async execute(args) {
      const message = String(args['message'] ?? '').trim()
      const rawTime =
        typeof args['trigger_at'] === 'string' && args['trigger_at'].trim()
          ? args['trigger_at']
          : typeof args['fire_at'] === 'string' && args['fire_at'].trim()
            ? args['fire_at']
            : ''
      let fireAt: Date
      if (rawTime) {
        fireAt = new Date(rawTime)
        if (Number.isNaN(fireAt.getTime())) throw new Error('Invalid trigger_at timestamp')
      } else if (typeof args['delay_seconds'] === 'number' && args['delay_seconds'] > 0) {
        fireAt = new Date(Date.now() + args['delay_seconds'] * 1000)
      } else {
        throw new Error('Either trigger_at or positive delay_seconds is required')
      }
      const repeatSeconds =
        typeof args['repeat_seconds'] === 'number' && Number.isFinite(args['repeat_seconds'])
          ? Math.trunc(args['repeat_seconds'])
          : null
      return JSON.stringify(store.set(fireAt, message, repeatSeconds))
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
