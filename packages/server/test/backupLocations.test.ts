import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { flushLogging, loadConfig, MockLLMProvider, resetLogging } from '@coworker/core'
import { createRuntimeFromConfig } from '../src/cli.js'
import {
  listAllBackupEntries,
  locateBackupFile,
  memoryDbDirOf,
  resolveBackupSearchDirs,
} from '../src/backupHelpers.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }
const PYTHON_NAME = 'emergency_backup_20261126_120000.json'
const LEGACY_TS_NAME = 'emergency_backup_2026-11-27T10-00-00-000Z.json'

async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return condition()
}

describe('emergency backup locations', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    await flushLogging()
    while (cleanups.length > 0) await cleanups.pop()?.()
    await flushLogging()
    resetLogging()
  })

  it('resolves the snapshot directory and both search directories', () => {
    const config = loadConfig({
      COWORKER_PROFILE: 'desktop',
      COWORKER_DATA_DIR: path.join(os.tmpdir(), 'coworker-backup-dirs-unused'),
      MEMORY__DB_PATH: path.join(os.tmpdir(), 'coworker-backup-dirs-unused', 'memory'),
    })
    const memoryDbDir = memoryDbDirOf({ config })
    expect(path.resolve(memoryDbDir)).toBe(path.resolve(config.memory.chromaDataPath))
    expect(resolveBackupSearchDirs({ dataDir: config.dataDir, memoryDbDir })).toEqual([
      path.resolve(config.dataDir, 'memory'),
      path.resolve(config.dataDir, 'backups'),
    ])
    // The two locations collapse when they are the same directory.
    expect(
      resolveBackupSearchDirs({
        dataDir: config.dataDir,
        memoryDbDir: path.join(config.dataDir, 'backups'),
      }),
    ).toHaveLength(1)
  })

  it('lists, restores, and deletes backups from the snapshot directory and the legacy TypeScript directory', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    harness.identity.update({ name: 'Lumen' })
    const app = mountApp(harness)

    // A backup written by the Python runtime, next to the short-term snapshot.
    const snapshotDir = memoryDbDirOf({ config: harness.config })
    mkdirSync(snapshotDir, { recursive: true })
    writeFileSync(
      path.join(snapshotDir, PYTHON_NAME),
      JSON.stringify({ primary: [{ role: 'user', content: 'written by Python' }] }),
      'utf8',
    )
    // A backup written by an earlier TypeScript version.
    const legacyDir = path.join(harness.config.dataDir, 'backups')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(
      path.join(legacyDir, LEGACY_TS_NAME),
      JSON.stringify({ primary: [{ role: 'user', content: 'written by TypeScript' }] }),
      'utf8',
    )

    for (const pathname of ['/backups', '/api/admin/backups']) {
      const res = await app.request(pathname, { headers: ADMIN })
      expect(res.status, pathname).toBe(200)
      const listing = (await res.json()) as {
        backups: Array<{ filename: string; timestamp: string | null; message_count: number }>
      }
      // Newest first, whichever directory holds the file.
      expect(
        listing.backups.map((b) => b.filename),
        pathname,
      ).toEqual([LEGACY_TS_NAME, PYTHON_NAME])
      expect(
        listing.backups.map((b) => b.timestamp),
        pathname,
      ).toEqual(['2026-11-27T10:00:00Z', '2026-11-26T12:00:00'])
      expect(
        listing.backups.map((b) => b.message_count),
        pathname,
      ).toEqual([1, 1])
    }

    // The Python-written backup can be restored through either route.
    const adminRestore = await app.request('/api/admin/backups/restore', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ filename: PYTHON_NAME, mode: 'summarize' }),
    })
    expect(adminRestore.status).toBe(200)
    expect(await adminRestore.json()).toEqual({
      status: 'restored',
      mode: 'summarize',
      message_count: 1,
      summary: 'ok',
    })
    const publicRestore = await app.request('/backups/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: LEGACY_TS_NAME, mode: 'full' }),
    })
    expect(publicRestore.status).toBe(200)
    expect(await publicRestore.json()).toEqual({
      status: 'restored',
      mode: 'full',
      message_count: 1,
      removed_dangling: 0,
    })
    expect(harness.runtime.shortTerm.all().map((m) => m.content)).toEqual(['written by TypeScript'])

    // Deleting removes the file from the directory that actually holds it.
    const deleted = await app.request(`/api/admin/backups/${PYTHON_NAME}`, {
      method: 'DELETE',
      headers: ADMIN,
      body: JSON.stringify({ confirm_name: 'Lumen' }),
    })
    expect(deleted.status).toBe(200)
    expect(existsSync(path.join(snapshotDir, PYTHON_NAME))).toBe(false)
    expect(existsSync(path.join(legacyDir, LEGACY_TS_NAME))).toBe(true)

    const missing = await app.request('/api/admin/backups/emergency_backup_20990101_000000.json', {
      method: 'DELETE',
      headers: ADMIN,
      body: JSON.stringify({ confirm_name: 'Lumen' }),
    })
    expect(missing.status).toBe(404)
    expect(locateBackupFile([snapshotDir, legacyDir], '../emergency_backup_x.json')).toMatchObject({
      ok: false,
      status: 400,
    })
  })

  it('writes a new emergency backup next to the short-term snapshot', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-backup-write-'))
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    try {
      const cfg = loadConfig({
        COWORKER_DATA_DIR: tmp,
        COWORKER_PROFILE: 'desktop',
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
      })
      const booted = await createRuntimeFromConfig(cfg, {
        onRestartRequested: () => {},
        retryBackoffMs: 0,
      })
      try {
        const { runtime } = booted
        runtime.brain.upsertProvider(
          new MockLLMProvider('mock', 'mock-model', () => {
            throw new Error('model is down')
          }),
        )
        runtime.brain.switchModel('mock', 'mock-model')
        const recordedErrors = () => runtime.state.error_state?.consecutive_count ?? 0
        const recovered = () =>
          runtime.shortTerm.all().some((m) => m.role === 'user' && m.source === 'system_recovery')
        const trigger = (attempt: number) =>
          runtime.enqueue({
            sender_id: 'system',
            content: `trigger ${attempt}`,
            conversation_id: null,
            source: 'system',
          })
        runtime.startLoop()
        // The first four failed cycles track consecutive errors in state without
        // polluting shortTerm; the fifth writes the emergency backup, clears the
        // substantive context, and appends one `system_recovery` notice.
        for (let attempt = 0; attempt < 4; attempt += 1) {
          trigger(attempt)
          expect(
            await waitUntil(() => recordedErrors() > attempt, 15_000),
            `cycle ${attempt}`,
          ).toBe(true)
        }
        trigger(4)
        expect(await waitUntil(recovered, 15_000), 'recovery cycle').toBe(true)
        const backupsIn = (dir: string) =>
          existsSync(dir)
            ? readdirSync(dir).filter((name) => name.startsWith('emergency_backup_'))
            : []
        expect(await waitUntil(() => backupsIn(booted.memoryDbPath).length > 0, 10_000)).toBe(true)
        expect(backupsIn(path.join(cfg.dataDir, 'backups'))).toEqual([])
        const [written] = backupsIn(booted.memoryDbPath)
        // Named like Python's `%Y%m%d_%H%M%S` in local time, not an ISO stamp.
        expect(written).toMatch(/^emergency_backup_\d{8}_\d{6}\.json$/)
        expect(written!.slice(17, 25)).toBe(
          [new Date().getFullYear(), new Date().getMonth() + 1, new Date().getDate()]
            .map((n) => String(n).padStart(2, '0'))
            .join(''),
        )
        expect(
          (
            JSON.parse(readFileSync(path.join(booted.memoryDbPath, written!), 'utf8')) as {
              primary: unknown[]
            }
          ).primary.length,
        ).toBeGreaterThan(0)
        // The same file is visible to the listing used by the API.
        expect(
          (
            await listAllBackupEntries(
              resolveBackupSearchDirs({
                dataDir: cfg.dataDir,
                memoryDbDir: booted.memoryDbPath,
              }),
            )
          ).map((entry) => entry.filename),
        ).toContain(written)
      } finally {
        await booted.close()
      }
    } finally {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
    }
  })
})
