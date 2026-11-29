import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectTargets, runCleanup } from '../cleanup.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('scripts/cleanup.ts', () => {
  it('backs up, deletes, and restores data/ files without touching _backups/', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-cleanup-'))
    tempDirs.push(root)
    const dataDir = path.join(root, 'data')
    mkdirSync(path.join(dataDir, 'logs'), { recursive: true })
    mkdirSync(path.join(dataDir, 'memory'), { recursive: true })
    writeFileSync(path.join(dataDir, 'logs', 'interactions.jsonl'), '{"seq":1}\n', 'utf8')
    writeFileSync(path.join(dataDir, 'memory', 'alarms.json'), '[]', 'utf8')

    expect(collectTargets(dataDir)).toHaveLength(2)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(
        await runCleanup({ action: 'backup-delete', yes: true, dataDir, root, restoreGit: false }),
      ).toBe(0)
      expect(collectTargets(dataDir)).toEqual([])
      const backupsDir = path.join(dataDir, '_backups')
      expect(existsSync(backupsDir)).toBe(true)

      const backupFolders = (await import('node:fs')).readdirSync(backupsDir)
      expect(backupFolders).toHaveLength(1)

      expect(
        await runCleanup({
          action: 'restore',
          yes: true,
          backupName: backupFolders[0],
          dataDir,
          root,
          restoreGit: false,
        }),
      ).toBe(0)
      expect(readFileSync(path.join(dataDir, 'logs', 'interactions.jsonl'), 'utf8')).toBe(
        '{"seq":1}\n',
      )
      expect(readFileSync(path.join(dataDir, 'memory', 'alarms.json'), 'utf8')).toBe('[]')
    } finally {
      logSpy.mockRestore()
    }
  })
})
