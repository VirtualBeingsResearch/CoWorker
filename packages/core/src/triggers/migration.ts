import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import type { TriggerRecord } from '@coworker/contracts'
import { atomicWriteJsonSync } from '../runtime/jsonPersistence.js'
import { isLiveStatus, isV2File, nextFireKey, parseLegacyAlarm } from './store.js'

export type AlarmFileMigrationResult =
  | { status: 'missing'; filePath: string }
  | { status: 'already_v2'; filePath: string }
  | {
      status: 'migrated'
      filePath: string
      migratedCount: number
      droppedCount: number
    }
  | { status: 'quarantined'; filePath: string; backupPath: string; error: string }

/** `2026-12-02T18:30:00.000Z` -> `20261202T183000Z` */
function timestampStamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
}

/**
 * Moves an unreadable or unexpected `alarms.json` next to itself, keeping every
 * byte. An existing backup of the same second gets a `.1`, `.2`, ... suffix.
 */
function quarantine(filePath: string, now: Date, error: unknown): AlarmFileMigrationResult {
  const stamp = timestampStamp(now)
  const base = `${filePath}.corrupt.${stamp}`
  let backupPath = base
  let suffix = 1
  while (existsSync(backupPath)) {
    backupPath = `${base}.${suffix}`
    suffix += 1
  }
  renameSync(filePath, backupPath)
  return {
    status: 'quarantined',
    filePath,
    backupPath,
    error: error instanceof Error ? error.message : String(error),
  }
}

function unexpectedShapeError(value: unknown): Error {
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  return new Error(`Unrecognized alarms.json shape (${kind}): expected a v1 array or a v2 object`)
}

/**
 * Migrates one legacy v1 `alarms.json` (a bare array) to the v2
 * `{ schema_version: 2, triggers: [...] }` wrapper, and quarantines a file that
 * cannot be parsed or does not carry either supported shape.
 *
 * An already-v2 file and an empty or missing file are left completely alone,
 * so running this on every start never rewrites a healthy store.
 */
export function migrateAlarmsFileV1ToV2(
  filePath: string,
  options: { now?: Date } = {},
): AlarmFileMigrationResult {
  if (!existsSync(filePath)) return { status: 'missing', filePath }

  const raw = readFileSync(filePath, 'utf8')
  if (raw.trim() === '') return { status: 'missing', filePath }

  const now = options.now ?? new Date()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return quarantine(filePath, now, err)
  }

  if (isV2File(parsed)) return { status: 'already_v2', filePath }

  if (!Array.isArray(parsed)) {
    return quarantine(filePath, now, unexpectedShapeError(parsed))
  }

  const records: TriggerRecord[] = []
  let droppedCount = 0
  for (const item of parsed) {
    const record = parseLegacyAlarm(item)
    if (record) {
      records.push(record)
    } else {
      droppedCount += 1
    }
  }

  // Match `TriggerStore.persist()`: keep only records the store would keep and
  // order them by their next fire time.
  const triggers = records
    .filter((record) => isLiveStatus(record.state.status))
    .sort((a, b) => nextFireKey(a).localeCompare(nextFireKey(b)))

  atomicWriteJsonSync(filePath, { schema_version: 2, triggers })

  return {
    status: 'migrated',
    filePath,
    migratedCount: triggers.length,
    droppedCount,
  }
}

/**
 * Migrates the main line's `alarms.json` and every sprite's file, archived
 * sprites included. Targets that do not exist are omitted from the result;
 * every returned entry therefore has something worth reporting.
 */
export function migrateAllAlarmsV1ToV2(options: {
  dataDir: string
  memoryDbPath: string
  now?: Date
}): AlarmFileMigrationResult[] {
  const targets: string[] = [path.join(options.memoryDbPath, 'alarms.json')]
  const spritesDir = path.join(options.dataDir, 'sprites')
  if (existsSync(spritesDir)) {
    const entries = readdirSync(spritesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      targets.push(path.join(spritesDir, entry.name, 'alarms.json'))
    }
  }

  const seen = new Set<string>()
  const results: AlarmFileMigrationResult[] = []
  // One timestamp for the whole pass, so every file quarantined at startup
  // during the same second shares a stable stamp.
  const now = options.now ?? new Date()
  for (const target of targets) {
    const normalized = path.resolve(target)
    // Windows paths compare case-insensitively, so a differently cased target
    // must not migrate the same file twice.
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
    if (seen.has(key)) continue
    seen.add(key)
    const result = migrateAlarmsFileV1ToV2(normalized, { now })
    if (result.status !== 'missing') results.push(result)
  }
  return results
}
