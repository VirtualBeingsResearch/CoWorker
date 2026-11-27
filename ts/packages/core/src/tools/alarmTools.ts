import { randomBytes } from 'node:crypto'
import { atomicWriteJsonSync, readJsonFileSync } from '../jsonPersistence.js'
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

function normalizeRepeat(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null
}

function parseRawAlarm(raw: unknown): AlarmRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec['alarm_id'] ?? rec['id'] ?? '').trim()
  const rawFireAt = String(
    rec['next_trigger_at'] ?? rec['trigger_at'] ?? rec['fire_at'] ?? '',
  ).trim()
  if (!id || !rawFireAt) return null
  const parsedTime = Date.parse(rawFireAt)
  if (!Number.isFinite(parsedTime)) return null
  const fireIso = new Date(parsedTime).toISOString()
  const createdRaw = String(rec['created_at'] ?? '').trim()
  const createdAt =
    createdRaw && Number.isFinite(Date.parse(createdRaw))
      ? new Date(Date.parse(createdRaw)).toISOString()
      : fireIso
  const fired =
    typeof rec['fired'] === 'boolean'
      ? rec['fired']
      : typeof rec['fired'] === 'number'
        ? rec['fired'] !== 0
        : false
  return {
    id,
    trigger_at: fireIso,
    fire_at: fireIso,
    message: String(rec['message'] ?? ''),
    repeat_seconds: normalizeRepeat(rec['repeat_seconds']),
    created_at: createdAt,
    fired,
  }
}

/**
 * Persistent JSON-backed AlarmStore (`alarms.json`) compatible with Python's
 * `AlarmManager` schema (`alarm_id`, `next_trigger_at`, `message`, `repeat_seconds`).
 */
export class AlarmStore {
  private readonly filePath: string | null
  private readonly alarms = new Map<string, AlarmRecord>()

  constructor(filePath = ':memory:') {
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    if (this.filePath) {
      const parsed = readJsonFileSync<unknown>(this.filePath)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const record = parseRawAlarm(item)
          if (record) {
            this.alarms.set(record.id, record)
          }
        }
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return
    const active = [...this.alarms.values()]
      .filter((a) => !a.fired)
      .sort((a, b) => a.fire_at.localeCompare(b.fire_at))
      .map((a) => ({
        alarm_id: a.id,
        next_trigger_at: a.fire_at,
        message: a.message,
        repeat_seconds: a.repeat_seconds,
        created_at: a.created_at,
      }))
    atomicWriteJsonSync(this.filePath, active)
  }

  set(fireAt: Date, message: string, repeatSeconds?: number | null): AlarmRecord {
    const id = `alarm_${randomBytes(4).toString('hex')}`
    const iso = fireAt.toISOString()
    const record: AlarmRecord = {
      id,
      trigger_at: iso,
      fire_at: iso,
      message,
      repeat_seconds: normalizeRepeat(repeatSeconds),
      created_at: new Date().toISOString(),
      fired: false,
    }
    this.alarms.set(id, record)
    this.persist()
    return { ...record }
  }

  list(includeFired = false): AlarmRecord[] {
    return [...this.alarms.values()]
      .filter((a) => includeFired || !a.fired)
      .sort((a, b) => a.fire_at.localeCompare(b.fire_at))
      .map((a) => ({ ...a }))
  }

  cancel(id: string): boolean {
    const deleted = this.alarms.delete(id)
    if (deleted) {
      this.persist()
    }
    return deleted
  }

  claimDue(now = new Date()): AlarmRecord[] {
    const iso = now.toISOString()
    const nowMs = now.getTime()
    const due = [...this.alarms.values()]
      .filter((a) => !a.fired && a.fire_at <= iso)
      .sort((a, b) => a.fire_at.localeCompare(b.fire_at))
    if (due.length === 0) return []

    const claimed: AlarmRecord[] = []
    for (const alarm of due) {
      claimed.push({ ...alarm, fired: true })
      const repeat = alarm.repeat_seconds
      if (repeat !== null && repeat > 0) {
        const stepMs = repeat * 1000
        const parsedBase = Date.parse(alarm.fire_at)
        let nextMs = (Number.isFinite(parsedBase) ? parsedBase : nowMs) + stepMs
        while (nextMs <= nowMs) {
          nextMs += stepMs
        }
        const nextIso = new Date(nextMs).toISOString()
        alarm.fire_at = nextIso
        alarm.trigger_at = nextIso
        alarm.fired = false
      } else {
        alarm.fired = true
      }
    }
    this.persist()
    return claimed
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
}

export function createAlarmTools(store: AlarmStore): Tool[] {
  const setAlarm: Tool = {
    definition: {
      name: 'set_alarm',
      description:
        'Schedule a future reminder alarm by ISO timestamp (trigger_at) or delay_seconds, optionally repeating.',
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
