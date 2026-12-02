import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runStartupAlarmMigration } from '../src/cli.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-startup-alarms-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('startup alarm migration', () => {
  it('does not migrate a v1 file for read-only preflight runs', () => {
    const dataDir = makeTempDir()
    const memoryDbPath = path.join(dataDir, 'memory')
    mkdirSync(memoryDbPath, { recursive: true })
    const file = path.join(memoryDbPath, 'alarms.json')
    const raw = JSON.stringify([
      {
        alarm_id: 'legacy',
        next_trigger_at: new Date(Date.now() + 3_600_000).toISOString(),
        message: 'legacy',
      },
    ])
    writeFileSync(file, raw, 'utf8')

    for (const args of [['--check'], ['--migrate-check'], ['--check', '--migrate-check']]) {
      expect(runStartupAlarmMigration({ dataDir, memoryDbPath, args })).toEqual([])
      expect(readFileSync(file, 'utf8')).toBe(raw)
      expect(readdirSync(memoryDbPath)).toEqual(['alarms.json'])
    }
  })

  it('does not quarantine a corrupt file for read-only preflight runs', () => {
    const dataDir = makeTempDir()
    const memoryDbPath = path.join(dataDir, 'memory')
    mkdirSync(memoryDbPath, { recursive: true })
    const file = path.join(memoryDbPath, 'alarms.json')
    writeFileSync(file, 'not json', 'utf8')

    expect(runStartupAlarmMigration({ dataDir, memoryDbPath, args: ['--check'] })).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe('not json')
    expect(readdirSync(memoryDbPath)).toEqual(['alarms.json'])
    expect(existsSync(`${file}.corrupt.20261202T183000Z`)).toBe(false)
  })

  it('runs migration and quarantine during a normal startup', () => {
    const dataDir = makeTempDir()
    const memoryDbPath = path.join(dataDir, 'memory')
    mkdirSync(memoryDbPath, { recursive: true })
    const file = path.join(memoryDbPath, 'alarms.json')
    writeFileSync(file, 'not json', 'utf8')

    const results = runStartupAlarmMigration({
      dataDir,
      memoryDbPath,
      args: [],
      now: new Date('2026-12-02T18:30:00.000Z'),
    })

    expect(results).toEqual([
      {
        status: 'quarantined',
        filePath: file,
        backupPath: `${file}.corrupt.20261202T183000Z`,
        error: expect.any(String),
      },
    ])
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(`${file}.corrupt.20261202T183000Z`, 'utf8')).toBe('not json')
  })
})
