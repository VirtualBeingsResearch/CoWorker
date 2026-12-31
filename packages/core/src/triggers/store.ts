import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type {
  TriggerKind,
  TriggerPolicy,
  TriggerRecord,
  TriggerSpec,
  TriggerStatus,
} from '@coworker/contracts'
import { DEFAULT_TRIGGER_CONFIG, TriggerRecordSchema } from '@coworker/contracts'
import { atomicWriteJsonSync } from '../runtime/jsonPersistence.js'
import { getLogger } from '../logger.js'
import { normalizePolicy, projectLegacyAlarmFields } from './policy.js'
import type { AlarmRecord } from './types.js'
import { validateTriggerSpecForCreate } from './validation.js'

// Keep this name: existing log-format tests match "[core.tools.alarm]".
const log = getLogger('core.tools.alarm')

export interface TriggerUpsertInput {
  id?: string | null
  message: string
  trigger: TriggerSpec
  policy?: Partial<TriggerPolicy>
  tags?: string[]
  /** Overrides the store's guardrail for this creation. */
  maxActive?: number
  /** Overrides the store's workspace root for a `file` trigger. */
  workspaceRoot?: string
  /** Treat that root as an advisory base rather than a watch boundary. */
  allowOutsideWorkspace?: boolean
  /** Overrides the store's blocked watch paths for a `file` trigger. */
  blockedPaths?: readonly string[]
}

/** Workspace-boundary configuration for creation-time `file` trigger checks. */
export interface TriggerStoreOptions {
  maxActivePerRuntime?: number
  workspaceRoot?: string | null
  allowOutsideWorkspace?: boolean
  blockedPaths?: readonly string[]
  dataDir?: string | null
  logsDirs?: readonly string[]
}

export interface TriggerListFilter {
  /** `all` includes terminal records; omitted means every live record. */
  status?: 'active' | 'paused' | 'all' | TriggerStatus
  kind?: TriggerKind
}

export interface TriggerUpdatePatch {
  message?: string
  policy?: Partial<TriggerPolicy>
  tags?: string[]
  status?: 'active' | 'paused'
}

/** Raised when creating a trigger would exceed `TRIGGER__MAX_ACTIVE_PER_RUNTIME`. */
export class TriggerLimitError extends Error {
  readonly max: number

  constructor(max: number) {
    super(`Too many active triggers (limit ${max})`)
    this.name = 'TriggerLimitError'
    this.max = max
  }
}

function normalizeRepeat(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
}

function generateId(): string {
  return `alarm_${randomBytes(4).toString('hex')}`
}

function normalizeIso(value: string): string {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value
}

/** Normalizes the persistable parts of a spec that carry timestamps/intervals. */
function normalizeTriggerSpec(spec: TriggerSpec): TriggerSpec {
  if (spec.kind === 'time') {
    return {
      ...spec,
      at: normalizeIso(spec.at),
      repeat_seconds: normalizeRepeat(spec.repeat_seconds),
    }
  }
  if (spec.kind === 'no_reply') {
    return { ...spec, deadline_at: normalizeIso(spec.deadline_at) }
  }
  return spec
}

function initialNextFireAt(spec: TriggerSpec, validatedNextFireAt: string | null): string | null {
  if (spec.kind === 'time') return spec.at
  if (spec.kind === 'no_reply') return validatedNextFireAt ?? spec.deadline_at
  if (spec.kind === 'cron') return validatedNextFireAt
  return null
}

export function isLiveStatus(status: TriggerStatus): boolean {
  return status === 'active' || status === 'paused' || status === 'error'
}

export function nextFireKey(record: TriggerRecord): string {
  if (record.state.next_fire_at) return record.state.next_fire_at
  return record.trigger.kind === 'time' ? record.trigger.at : ''
}

function legacyProjection(record: TriggerRecord): AlarmRecord {
  const projected = projectLegacyAlarmFields(record)
  return {
    id: projected.id,
    trigger_at: projected.trigger_at ?? '',
    fire_at: projected.fire_at ?? '',
    message: projected.message,
    repeat_seconds: projected.repeat_seconds ?? null,
    created_at: projected.created_at,
    fired: projected.fired ?? false,
  }
}

/** Reads one record of the v1 Python-compatible bare array. */
export function parseLegacyAlarm(raw: unknown): TriggerRecord | null {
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
  const repeat = normalizeRepeat(rec['repeat_seconds'])
  const trigger: TriggerSpec = { kind: 'time', at: fireIso, repeat_seconds: repeat }
  return {
    id,
    message: String(rec['message'] ?? ''),
    trigger,
    policy: normalizePolicy(trigger, repeat === null ? { max_fires: 1 } : {}),
    state: {
      status: fired ? 'fired' : 'active',
      fire_count: fired ? 1 : 0,
      last_fired_at: null,
      next_fire_at: fireIso,
      cooldown_until: null,
      deferred_context: null,
    },
    created_at: createdAt,
    updated_at: createdAt,
    trigger_at: fireIso,
    fire_at: fireIso,
    repeat_seconds: repeat,
    fired,
  }
}

export function isV2File(value: unknown): value is { schema_version: 2; triggers: unknown[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { schema_version?: unknown }).schema_version === 2 &&
    Array.isArray((value as { triggers?: unknown }).triggers)
  )
}

/**
 * Persistent trigger store backed by `alarms.json`.
 *
 * Reads both the v1 bare-array alarm format (Python's `AlarmManager`) and the
 * v2 `{ schema_version: 2, triggers: [...] }` format, and always writes v2.
 * Non-terminal records (`active`, `paused`, `error`) survive a restart; the
 * legacy methods (`set`, `list`, `cancel`, `claimDue`) keep the old alarm
 * API working on top of the unified model.
 */
export class TriggerStore {
  private readonly filePath: string | null
  private readonly records = new Map<string, TriggerRecord>()
  /** Alarms that were already overdue when the file was loaded, and by how many seconds. */
  private readonly restoredLate = new Map<string, number>()
  private readonly listeners = new Set<() => void>()
  private readonly maxActivePerRuntime: number
  private readonly workspaceRoot: string | null
  private readonly allowOutsideWorkspace: boolean
  private readonly blockedPaths: readonly string[]
  private readonly dataDir: string | null
  private readonly logsDirs: readonly string[]

  constructor(filePath = ':memory:', options: TriggerStoreOptions = {}) {
    this.filePath = filePath && filePath !== ':memory:' ? filePath : null
    this.maxActivePerRuntime =
      options.maxActivePerRuntime && options.maxActivePerRuntime > 0
        ? Math.trunc(options.maxActivePerRuntime)
        : DEFAULT_TRIGGER_CONFIG.maxActivePerRuntime
    this.workspaceRoot = options.workspaceRoot?.trim() || null
    this.allowOutsideWorkspace = options.allowOutsideWorkspace ?? false
    this.blockedPaths = options.blockedPaths ?? []
    this.dataDir = options.dataDir?.trim() || null
    this.logsDirs = options.logsDirs ?? []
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
      const loadedAt = Date.now()
      let restored = 0
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const record = parseLegacyAlarm(item)
          if (!record) continue
          this.records.set(record.id, record)
          restored += 1
          this.trackRestoredLate(record, loadedAt)
        }
      } else if (isV2File(parsed)) {
        for (const item of parsed.triggers) {
          const result = TriggerRecordSchema.safeParse(item)
          if (!result.success) continue
          const record = result.data
          this.records.set(record.id, record)
          restored += 1
          this.trackRestoredLate(record, loadedAt)
        }
      }
      if (restored > 0) {
        log.info(`Restored ${restored} alarm(s) from ${this.filePath}`)
      }
    }
  }

  private trackRestoredLate(record: TriggerRecord, loadedAt: number): void {
    if (record.trigger.kind !== 'time' || record.state.status !== 'active') return
    const dueAt = Date.parse(record.state.next_fire_at ?? record.trigger.at)
    if (!Number.isFinite(dueAt)) return
    const lateMs = loadedAt - dueAt
    if (lateMs > 0) this.restoredLate.set(record.id, Math.trunc(lateMs / 1000))
  }

  private persist(): void {
    if (!this.filePath) return
    const active = [...this.records.values()]
      .filter((record) => isLiveStatus(record.state.status))
      .sort((a, b) => nextFireKey(a).localeCompare(nextFireKey(b)))
    try {
      atomicWriteJsonSync(this.filePath, { schema_version: 2, triggers: active })
    } catch (err) {
      // Python went on after this failure; here it still reaches the caller.
      log.warn('Failed to save alarm state:', err)
      throw err
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (err) {
        log.warn('Trigger change listener failed:', err)
      }
    }
  }

  private commit(): void {
    this.persist()
    this.notify()
  }

  private assertCapacity(maxActive?: number): void {
    const limit =
      maxActive !== undefined && maxActive > 0 ? Math.trunc(maxActive) : this.maxActivePerRuntime
    let live = 0
    for (const record of this.records.values()) {
      if (isLiveStatus(record.state.status)) live += 1
    }
    if (live >= limit) throw new TriggerLimitError(limit)
  }

  /**
   * Schedules a legacy time alarm. A caller-supplied `id` (for example from
   * `set_alarm`'s `alarm_id`) replaces any pending alarm with the same id.
   */
  set(
    fireAt: Date,
    message: string,
    repeatSeconds?: number | null,
    id?: string | null,
  ): AlarmRecord {
    const alarmId = id?.trim() || generateId()
    const existing = this.records.get(alarmId)
    if (!existing) this.assertCapacity()
    const iso = fireAt.toISOString()
    const repeat = normalizeRepeat(repeatSeconds)
    const now = new Date().toISOString()
    const trigger: TriggerSpec = { kind: 'time', at: iso, repeat_seconds: repeat }
    const record: TriggerRecord = {
      id: alarmId,
      message,
      trigger,
      policy: normalizePolicy(trigger, repeat === null ? { max_fires: 1 } : {}),
      state: {
        status: 'active',
        fire_count: 0,
        last_fired_at: null,
        next_fire_at: iso,
        cooldown_until: null,
        deferred_context: null,
      },
      created_at: now,
      updated_at: now,
    }
    this.restoredLate.delete(alarmId)
    this.records.set(alarmId, record)
    this.commit()
    return legacyProjection(record)
  }

  list(includeFired = false): AlarmRecord[] {
    return [...this.records.values()]
      .filter((record) => record.trigger.kind === 'time')
      .filter((record) => includeFired || isLiveStatus(record.state.status))
      .sort((a, b) => nextFireKey(a).localeCompare(nextFireKey(b)))
      .map((record) => legacyProjection(record))
  }

  cancel(id: string): boolean {
    this.restoredLate.delete(id)
    const deleted = this.records.delete(id)
    if (deleted) this.commit()
    return deleted
  }

  claimDue(now = new Date()): AlarmRecord[] {
    const iso = now.toISOString()
    const nowMs = now.getTime()
    const due = [...this.records.values()]
      .filter(
        (record) =>
          record.trigger.kind === 'time' &&
          record.state.status === 'active' &&
          (record.state.next_fire_at ?? record.trigger.at) <= iso,
      )
      .sort((a, b) => nextFireKey(a).localeCompare(nextFireKey(b)))
    if (due.length === 0) return []

    const claimed: AlarmRecord[] = []
    for (const record of due) {
      const late = this.restoredLate.get(record.id)
      this.restoredLate.delete(record.id)
      const alarm = legacyProjection(record)
      alarm.fired = true
      if (late !== undefined) alarm.restored_late_seconds = late
      claimed.push(alarm)

      const repeat = record.trigger.kind === 'time' ? (record.trigger.repeat_seconds ?? null) : null
      record.state.fire_count += 1
      record.state.last_fired_at = iso
      if (repeat !== null && repeat > 0) {
        const stepMs = repeat * 1000
        const parsedBase = Date.parse(
          record.state.next_fire_at ?? (record.trigger.kind === 'time' ? record.trigger.at : ''),
        )
        let nextMs = (Number.isFinite(parsedBase) ? parsedBase : nowMs) + stepMs
        while (nextMs <= nowMs) {
          nextMs += stepMs
        }
        record.state.next_fire_at = new Date(nextMs).toISOString()
      } else {
        record.state.status = 'fired'
        record.state.next_fire_at = null
      }
      record.updated_at = iso
    }
    this.commit()
    for (const alarm of claimed) {
      log.info(`Alarm fired: [${alarm.id}] ${alarm.message}`)
    }
    return claimed
  }

  close(): void {
    // No-op: JSON file writes are committed atomically per mutation.
  }

  /** Creates or atomically replaces a trigger record. */
  upsert(input: TriggerUpsertInput): TriggerRecord {
    const requestedId = typeof input.id === 'string' ? input.id.trim() : ''
    const id = requestedId || generateId()
    const existing = this.records.get(id)
    if (!existing) this.assertCapacity(input.maxActive)
    const now = new Date()
    const nowIso = now.toISOString()
    const trigger = normalizeTriggerSpec(input.trigger)
    // Every entry point (tools, admin API, direct callers) gets the same
    // localized validation and the same initial schedule.
    const validation = validateTriggerSpecForCreate(trigger, now, {
      workspaceRoot: input.workspaceRoot?.trim() || this.workspaceRoot || undefined,
      allowOutsideWorkspace: input.allowOutsideWorkspace ?? this.allowOutsideWorkspace,
      blockedPaths: input.blockedPaths ?? this.blockedPaths,
      dataDir: this.dataDir ?? undefined,
      logsDirs: this.logsDirs,
    })
    const tags = input.tags
      ? [...new Set(input.tags.map((tag) => tag.trim()).filter(Boolean))]
      : null
    const record: TriggerRecord = {
      id,
      message: input.message,
      ...(tags && tags.length > 0 ? { tags } : {}),
      trigger,
      policy: normalizePolicy(trigger, input.policy ?? {}),
      state: {
        status: 'active',
        fire_count: 0,
        last_fired_at: null,
        next_fire_at: initialNextFireAt(trigger, validation.nextFireAt),
        cooldown_until: null,
        deferred_context: null,
      },
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    }
    this.restoredLate.delete(id)
    this.records.set(id, record)
    this.commit()
    return projectLegacyAlarmFields(record)
  }

  get(id: string): TriggerRecord | null {
    const record = this.records.get(id)
    return record ? projectLegacyAlarmFields(record) : null
  }

  listRecords(filter: TriggerListFilter = {}): TriggerRecord[] {
    const wantAll = filter.status === 'all'
    const wantLive = filter.status === undefined
    return [...this.records.values()]
      .filter((record) => !filter.kind || record.trigger.kind === filter.kind)
      .filter((record) => {
        if (wantAll) return true
        if (wantLive) return isLiveStatus(record.state.status)
        return record.state.status === filter.status
      })
      .sort(
        (a, b) =>
          nextFireKey(a).localeCompare(nextFireKey(b)) || a.created_at.localeCompare(b.created_at),
      )
      .map((record) => projectLegacyAlarmFields(record))
  }

  pause(id: string): TriggerRecord | null {
    return this.applyStateMutation(id, (record) => {
      if (record.state.status !== 'active' && record.state.status !== 'error') return false
      record.state.status = 'paused'
      return true
    })
  }

  resume(id: string): TriggerRecord | null {
    return this.applyStateMutation(id, (record) => {
      if (record.state.status !== 'paused' && record.state.status !== 'error') return false
      record.state.status = 'active'
      if (record.state.probe) record.state.probe.consecutive_errors = 0
      return true
    })
  }

  update(id: string, patch: TriggerUpdatePatch): TriggerRecord | null {
    return this.applyStateMutation(id, (record) => {
      let changed = false
      if (typeof patch.message === 'string' && patch.message !== record.message) {
        record.message = patch.message
        changed = true
      }
      if (patch.tags) {
        record.tags = [...new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))]
        changed = true
      }
      if (patch.policy) {
        record.policy = normalizePolicy(record.trigger, { ...record.policy, ...patch.policy })
        changed = true
      }
      if (patch.status && patch.status !== record.state.status) {
        record.state.status = patch.status
        if (patch.status === 'active' && record.state.probe) {
          record.state.probe.consecutive_errors = 0
        }
        changed = true
      }
      return changed
    })
  }

  /**
   * Applies an engine-owned state change. The mutator gets the live record and
   * returns whether anything changed; a changed record is persisted and change
   * listeners are notified.
   */
  applyStateMutation(
    id: string,
    mutator: (record: TriggerRecord) => boolean,
  ): TriggerRecord | null {
    const record = this.records.get(id)
    if (!record) return null
    const changed = mutator(record)
    if (changed) {
      record.updated_at = new Date().toISOString()
      this.commit()
    }
    return projectLegacyAlarmFields(record)
  }

  /** Returns and clears the restored-late note of an overdue time alarm. */
  consumeRestoredLate(id: string): number | undefined {
    const late = this.restoredLate.get(id)
    if (late === undefined) return undefined
    this.restoredLate.delete(id)
    return late
  }

  /** Subscribes to every store mutation; the engine re-syncs sources from it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

/** Compatibility alias kept for callers that still use the alarm-era name. */
export { TriggerStore as AlarmStore }

/** Re-exported for convenience; the canonical declaration lives in `types.ts`. */
export type { AlarmRecord }
