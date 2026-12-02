import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr, withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateAlarmsFileV1ToV2, migrateAllAlarmsV1ToV2 } from '../src/triggers/migration.js'
import { AlarmStore } from '../src/triggers/store.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'coworker-alarm-migration'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function alarmsFile(dir: string): string {
  return path.join(dir, 'alarms.json')
}

interface PersistedTrigger {
  id: string
  message?: string
  trigger: { kind: string; at?: string; repeat_seconds?: number | null }
  state: { status: string; next_fire_at?: string | null }
}

function readJson(file: string): { schema_version: number; triggers: PersistedTrigger[] } {
  return JSON.parse(readFileSync(file, 'utf8')) as {
    schema_version: number
    triggers: PersistedTrigger[]
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('migrateAlarmsFileV1ToV2', () => {
  it('migrates a v1 array atomically and keeps overdue alarms active for AlarmStore', () => {
    const dir = makeTempDir()
    const file = alarmsFile(dir)
    const overdue = new Date(Date.now() - 90_000).toISOString()
    const future = new Date(Date.now() + 3_600_000).toISOString()
    const repeating = new Date(Date.now() + 7_200_000).toISOString()
    writeFileSync(
      file,
      JSON.stringify([
        { alarm_id: 'overdue', next_trigger_at: overdue, message: 'take the pill' },
        { alarm_id: 'later', next_trigger_at: future, message: 'stand-up' },
        {
          alarm_id: 'repeat',
          next_trigger_at: repeating,
          message: 'stretch',
          repeat_seconds: 300,
        },
      ]),
      'utf8',
    )

    const result = migrateAlarmsFileV1ToV2(file)

    expect(result).toEqual({
      status: 'migrated',
      filePath: file,
      migratedCount: 3,
      droppedCount: 0,
    })
    // The atomic write leaves no temporary sibling behind.
    expect(readdirSync(dir)).toEqual(['alarms.json'])

    const migrated = readJson(file)
    expect(migrated.schema_version).toBe(2)
    expect(migrated.triggers.map((record) => record.id)).toEqual(['overdue', 'later', 'repeat'])
    expect(migrated.triggers.every((record) => record.state.status === 'active')).toBe(true)
    expect(migrated.triggers[0]!.trigger).toMatchObject({ kind: 'time', at: overdue })
    expect(migrated.triggers[0]!.state.next_fire_at).toBe(overdue)
    expect(migrated.triggers[2]!.trigger.repeat_seconds).toBe(300)

    // Loading right after the migration still knows how late the overdue alarm is.
    const store = new AlarmStore(file)
    const [fired] = store.claimDue()
    expect(fired?.id).toBe('overdue')
    expect(fired?.fired).toBe(true)
    expect(fired?.restored_late_seconds).toBeGreaterThanOrEqual(89)
    expect(fired?.restored_late_seconds).toBeLessThanOrEqual(120)

    // The migrated and claimed store is v2, with the future alarms still live.
    const persisted = readJson(file)
    expect(persisted.schema_version).toBe(2)
    expect(persisted.triggers.map((record) => record.id)).toEqual(['later', 'repeat'])
  })

  it('migrates an empty v1 array to an empty v2 wrapper', () => {
    const dir = makeTempDir()
    const file = alarmsFile(dir)
    writeFileSync(file, '[]', 'utf8')

    expect(migrateAlarmsFileV1ToV2(file)).toEqual({
      status: 'migrated',
      filePath: file,
      migratedCount: 0,
      droppedCount: 0,
    })
    expect(readJson(file)).toEqual({ schema_version: 2, triggers: [] })
  })

  it('drops unparseable items and terminal records without rewriting live ones', () => {
    const dir = makeTempDir()
    const file = alarmsFile(dir)
    const future = new Date(Date.now() + 3_600_000).toISOString()
    writeFileSync(
      file,
      JSON.stringify([
        { alarm_id: 'live', next_trigger_at: future, message: 'keep me' },
        { not_an_alarm: true },
        { alarm_id: 'already-fired', next_trigger_at: future, message: 'gone', fired: true },
      ]),
      'utf8',
    )

    expect(migrateAlarmsFileV1ToV2(file)).toEqual({
      status: 'migrated',
      filePath: file,
      migratedCount: 1,
      droppedCount: 1,
    })
    expect(readJson(file).triggers.map((record) => record.id)).toEqual(['live'])
  })

  it('leaves an already-v2 file byte-for-byte unchanged', () => {
    const dir = makeTempDir()
    const file = alarmsFile(dir)
    const raw = JSON.stringify({
      schema_version: 2,
      triggers: [
        {
          id: 'v2-alarm',
          message: 'already current',
          trigger: { kind: 'time', at: new Date(Date.now() + 3_600_000).toISOString() },
          state: { status: 'active', next_fire_at: new Date(Date.now() + 3_600_000).toISOString() },
        },
      ],
    })
    writeFileSync(file, raw, 'utf8')
    const before = statSync(file).mtimeMs

    expect(migrateAlarmsFileV1ToV2(file)).toEqual({ status: 'already_v2', filePath: file })
    expect(readFileSync(file, 'utf8')).toBe(raw)
    expect(statSync(file).mtimeMs).toBe(before)
  })

  it('returns missing for an absent file and leaves a whitespace-only file untouched', () => {
    const dir = makeTempDir()

    expect(migrateAlarmsFileV1ToV2(alarmsFile(dir))).toEqual({
      status: 'missing',
      filePath: alarmsFile(dir),
    })
    expect(existsSync(alarmsFile(dir))).toBe(false)
    expect(readdirSync(dir)).toEqual([])

    writeFileSync(alarmsFile(dir), ' \n\t', 'utf8')
    expect(migrateAlarmsFileV1ToV2(alarmsFile(dir))).toEqual({
      status: 'missing',
      filePath: alarmsFile(dir),
    })
    expect(readFileSync(alarmsFile(dir), 'utf8')).toBe(' \n\t')
    expect(readdirSync(dir)).toEqual(['alarms.json'])
  })

  it.each([
    ['invalid JSON', 'not json'],
    ['an unexpected object shape', '{"wrong": true}'],
    ['an unexpected scalar shape', '"hello"'],
    ['JSON null', 'null'],
  ])('quarantines %s, preserving the exact bytes', (_name, raw) => {
    const dir = makeTempDir()
    const file = alarmsFile(dir)
    writeFileSync(file, raw, 'utf8')

    const result = migrateAlarmsFileV1ToV2(file, {
      now: new Date('2026-12-02T18:30:00.000Z'),
    })

    const backupPath = `${file}.corrupt.20261202T183000Z`
    expect(result).toMatchObject({
      status: 'quarantined',
      filePath: file,
      backupPath,
    })
    expect(result.status === 'quarantined' ? result.error.length : 0).toBeGreaterThan(0)
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(backupPath, 'utf8')).toBe(raw)

    // A store writing afterwards creates a clean v2 file and never touches the backup.
    const store = new AlarmStore(file)
    store.set(new Date(Date.now() + 3_600_000), 'fresh')
    expect(readJson(file).schema_version).toBe(2)
    expect(readFileSync(backupPath, 'utf8')).toBe(raw)
  })

  it('adds a numeric suffix when the timestamped backup already exists', () => {
    const dir = makeTempDir()
    const file = alarmsFile(dir)
    const raw = 'not json'
    const baseBackup = `${file}.corrupt.20261202T183000Z`
    writeFileSync(file, raw, 'utf8')
    writeFileSync(baseBackup, 'older backup', 'utf8')

    const result = migrateAlarmsFileV1ToV2(file, {
      now: new Date('2026-12-02T18:30:00.000Z'),
    })

    expect(result).toEqual({
      status: 'quarantined',
      filePath: file,
      backupPath: `${baseBackup}.1`,
      error: expect.any(String),
    })
    expect(readFileSync(baseBackup, 'utf8')).toBe('older backup')
    expect(readFileSync(`${baseBackup}.1`, 'utf8')).toBe(raw)
    expect(existsSync(file)).toBe(false)
  })
})

describe('migrateAllAlarmsV1ToV2', () => {
  it('migrates the main file and every sprite file, archived sprites included', () => {
    const dataDir = makeTempDir('coworker-alarm-migration-all')
    const memoryDbPath = path.join(dataDir, 'memory')
    const spritesDir = path.join(dataDir, 'sprites')
    const future = new Date(Date.now() + 3_600_000).toISOString()
    mkdirSync(memoryDbPath, { recursive: true })
    for (const id of ['sprite_live', 'sprite_archived']) {
      mkdirSync(path.join(spritesDir, id), { recursive: true })
      writeFileSync(
        path.join(spritesDir, id, 'alarms.json'),
        JSON.stringify([{ alarm_id: id, next_trigger_at: future, message: id }]),
        'utf8',
      )
    }
    // An archived sprite keeps its directory and its alarm file.
    writeFileSync(
      path.join(spritesDir, 'sprite_archived', 'manifest.json'),
      JSON.stringify({ id: 'sprite_archived', status: 'archived' }),
      'utf8',
    )
    writeFileSync(
      path.join(memoryDbPath, 'alarms.json'),
      JSON.stringify([{ alarm_id: 'main', next_trigger_at: future, message: 'main' }]),
      'utf8',
    )

    const results = migrateAllAlarmsV1ToV2({ dataDir, memoryDbPath })

    expect(results).toHaveLength(3)
    expect(results.every((result) => result.status === 'migrated')).toBe(true)
    expect(results.map((result) => result.filePath)).toEqual([
      path.join(memoryDbPath, 'alarms.json'),
      path.join(spritesDir, 'sprite_archived', 'alarms.json'),
      path.join(spritesDir, 'sprite_live', 'alarms.json'),
    ])
    for (const result of results) {
      expect(readJson(result.filePath).schema_version).toBe(2)
    }
  })

  it('omits missing files and deduplicates normalized target paths', () => {
    const dataDir = makeTempDir('coworker-alarm-migration-dedupe')
    const spriteDir = path.join(dataDir, 'sprites', 'sprite_one')
    mkdirSync(spriteDir, { recursive: true })
    const future = new Date(Date.now() + 3_600_000).toISOString()
    writeFileSync(
      path.join(spriteDir, 'alarms.json'),
      JSON.stringify([{ alarm_id: 'one', next_trigger_at: future, message: 'one' }]),
      'utf8',
    )

    // The main line and one sprite resolve to the same normalized file.
    const results = migrateAllAlarmsV1ToV2({ dataDir, memoryDbPath: spriteDir })

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      status: 'migrated',
      filePath: path.join(spriteDir, 'alarms.json'),
      migratedCount: 1,
    })
  })
})

describe('startup alarm migration localization', () => {
  it('formats migration and quarantine notices in en and zh-CN', () => {
    const migratedFields = { count: 3, path: 'data/memory/alarms.json' }
    const quarantinedFields = {
      path: 'data/memory/alarms.json',
      backup: 'data/memory/alarms.json.corrupt.20261202T183000Z',
      error: 'Unexpected token',
    }

    const enMigrated = withLocale('en', () => tr('startup.alarms_migrated_v2', migratedFields))
    const zhMigrated = withLocale('zh-CN', () => tr('startup.alarms_migrated_v2', migratedFields))
    expect(enMigrated).toContain('3')
    expect(enMigrated).toContain(migratedFields.path)
    expect(zhMigrated).toContain('3')
    expect(zhMigrated).toContain(migratedFields.path)
    expect(enMigrated).not.toBe(zhMigrated)
    expect(enMigrated).not.toContain('{{')
    expect(zhMigrated).not.toContain('{{')

    const enQuarantined = withLocale('en', () =>
      tr('startup.alarms_quarantined', quarantinedFields),
    )
    const zhQuarantined = withLocale('zh-CN', () =>
      tr('startup.alarms_quarantined', quarantinedFields),
    )
    for (const message of [enQuarantined, zhQuarantined]) {
      expect(message).toContain(quarantinedFields.path)
      expect(message).toContain(quarantinedFields.backup)
      expect(message).toContain(quarantinedFields.error)
      expect(message).not.toContain('{{')
    }
    expect(enQuarantined).not.toBe(zhQuarantined)
  })
})
