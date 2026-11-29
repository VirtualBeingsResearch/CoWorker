import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync } from '../jsonPersistence.js'
import { getLogger } from '../logger.js'
import type { Tool } from './registry.js'

const log = getLogger('core.tools.alarm')

export interface AlarmRecord {
  id: string
  trigger_at: string
  fire_at: string
  message: string
  repeat_seconds: number | null
  created_at: string
  fired: boolean
  /**
   * Seconds an alarm was already overdue when its file was loaded, because the
   * process that should have fired it was not running. Only the record
   * `claimDue` hands out for that first firing carries it; a later repeat of
   * the same alarm is on time again.
   */
  restored_late_seconds?: number
}

function normalizeRepeat(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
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
  /** Alarms that were already overdue when the file was loaded, and by how many seconds. */
  private readonly restoredLate = new Map<string, number>()

  constructor(filePath = ':memory:') {
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    if (this.filePath) {
      // Python `AlarmManager.restore`: an alarm whose time passed while the
      // process was down still fires, and says how late it is.
      // The file is read here, not through `readJsonFileSync`, so a failure can be reported.
      let parsed: unknown = null
      if (existsSync(this.filePath)) {
        try {
          const raw = readFileSync(this.filePath, 'utf8')
          if (raw.trim()) parsed = JSON.parse(raw)
        } catch (err) {
          log.warn(`Failed to read alarm state from ${this.filePath}:`, err)
        }
      }
      let restored = 0
      if (Array.isArray(parsed)) {
        const loadedAt = Date.now()
        for (const item of parsed) {
          const record = parseRawAlarm(item)
          if (record) {
            this.alarms.set(record.id, record)
            restored += 1
            const lateMs = loadedAt - Date.parse(record.fire_at)
            if (lateMs > 0) this.restoredLate.set(record.id, Math.trunc(lateMs / 1000))
          }
        }
      }
      if (restored > 0) {
        log.info(`Restored ${restored} alarm(s) from ${this.filePath}`)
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
    try {
      atomicWriteJsonSync(this.filePath, active)
    } catch (err) {
      // Python went on after this failure; here it still reaches the caller.
      log.warn('Failed to save alarm state:', err)
      throw err
    }
  }

  /**
   * Schedules an alarm. A caller-supplied `id` (for example from `set_alarm`'s
   * `alarm_id`) replaces any pending alarm with the same id.
   */
  set(
    fireAt: Date,
    message: string,
    repeatSeconds?: number | null,
    id?: string | null,
  ): AlarmRecord {
    const alarmId = id?.trim() || `alarm_${randomBytes(4).toString('hex')}`
    const iso = fireAt.toISOString()
    const record: AlarmRecord = {
      id: alarmId,
      trigger_at: iso,
      fire_at: iso,
      message,
      repeat_seconds: normalizeRepeat(repeatSeconds),
      created_at: new Date().toISOString(),
      fired: false,
    }
    this.restoredLate.delete(alarmId)
    this.alarms.set(alarmId, record)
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
    this.restoredLate.delete(id)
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
      const late = this.restoredLate.get(alarm.id)
      this.restoredLate.delete(alarm.id)
      claimed.push(
        late === undefined
          ? { ...alarm, fired: true }
          : { ...alarm, fired: true, restored_late_seconds: late },
      )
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
    for (const alarm of claimed) {
      log.info(`Alarm fired: [${alarm.id}] ${alarm.message}`)
    }
    return claimed
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }
}

/** `YYYY-MM-DD HH:MM:SS` in the runtime's local time, the format set_alarm takes. */
function formatAlarmTime(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`
}

function parseAlarmTime(raw: string): Date | null {
  const text = raw.trim()
  if (!text) return null
  // Accepts "YYYY-MM-DD HH:MM:SS" and ISO forms, including a trailing Z.
  const normalized = /z$/i.test(text) ? `${text.slice(0, -1)}+00:00` : text
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Alarm tools aligned with Python's `tools/alarm_tools.py`. A time in the past is
 * rejected instead of firing at once, cancelling an unknown id is an error, and
 * the results are localized confirmations rather than JSON records.
 */
export function createAlarmTools(store: AlarmStore): Tool[] {
  const setAlarm: Tool = {
    definition: {
      name: 'set_alarm',
      description:
        'Schedule a future reminder alarm by ISO timestamp (trigger_at), optionally repeating.',
      parameters: {
        type: 'object',
        properties: {
          trigger_at: { type: 'string' },
          message: { type: 'string' },
          alarm_id: { type: 'string' },
          repeat_seconds: { type: 'integer', minimum: 1 },
        },
        required: ['trigger_at', 'message'],
      },
    },
    async execute(args) {
      const message = String(args['message'] ?? '').trim()
      const rawTime =
        typeof args['trigger_at'] === 'string'
          ? args['trigger_at']
          : typeof args['fire_at'] === 'string'
            ? args['fire_at']
            : ''
      let fireAt = parseAlarmTime(rawTime)
      let shownTime = rawTime.trim()
      // `fire_at` and `delay_seconds` stay accepted for callers that used them before.
      if (!fireAt && typeof args['delay_seconds'] === 'number' && args['delay_seconds'] > 0) {
        fireAt = new Date(Date.now() + args['delay_seconds'] * 1000)
        shownTime = formatAlarmTime(fireAt.toISOString())
      }
      if (!fireAt) throw new Error(tr('tool_result.alarm.invalid_time'))
      const delaySeconds = (fireAt.getTime() - Date.now()) / 1000
      if (delaySeconds < 0) {
        throw new Error(tr('tool_result.alarm.past_time', { time: shownTime }))
      }
      const rawRepeat = args['repeat_seconds']
      const repeatSeconds =
        typeof rawRepeat === 'number' && Number.isFinite(rawRepeat) && rawRepeat > 0
          ? Math.trunc(rawRepeat)
          : null
      const requestedId = typeof args['alarm_id'] === 'string' ? args['alarm_id'].trim() : ''
      const record = store.set(fireAt, message, repeatSeconds, requestedId || null)
      const mode = repeatSeconds
        ? tr('tool_result.alarm.repeat_set', { seconds: repeatSeconds })
        : tr('tool_result.alarm.once')
      return tr('tool_result.alarm.set', {
        id: record.id,
        time: shownTime,
        delay: String(Math.round(delaySeconds)),
        mode,
      })
    },
  }

  const listAlarms: Tool = {
    definition: {
      name: 'list_alarms',
      description: 'List active scheduled alarms.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    async execute() {
      const alarms = store.list(false)
      if (alarms.length === 0) return tr('tool_result.alarm.none')
      const lines = [tr('tool_result.alarm.title')]
      for (const alarm of alarms) {
        const mode = alarm.repeat_seconds
          ? tr('tool_result.alarm.repeat_list', { seconds: alarm.repeat_seconds })
          : tr('tool_result.alarm.once')
        lines.push(
          `- [${alarm.id}] ${formatAlarmTime(alarm.trigger_at)} | ${mode} | ${alarm.message}`,
        )
      }
      return lines.join('\n')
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
      const id = String(args['alarm_id'] ?? '').trim()
      if (!store.cancel(id)) throw new Error(tr('tool_result.alarm.missing', { id }))
      return tr('tool_result.alarm.cancelled', { id })
    },
  }

  return [setAlarm, listAlarms, cancelAlarm]
}
