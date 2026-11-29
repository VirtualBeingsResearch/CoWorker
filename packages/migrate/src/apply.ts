import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { MigrationReport } from './preflight.js'

export interface MigrationApplyResult {
  backupDir: string
  stateFilePath: string
}

/**
 * Non-destructive migration executor:
 * 1. Backs up legacy files to `<dataDir>/.backup-pre-ts-<timestamp>/`
 * 2. Writes the `.migration-state.json` marker the preflight reports as `alreadyMigrated`
 */
export function applyMigration(report: MigrationReport): MigrationApplyResult {
  const dataDir = report.sourceDataDir
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = path.join(dataDir, `.backup-pre-ts-${stamp}`)
  mkdirSync(backupDir, { recursive: true })

  for (const rel of report.seamlessAssets) {
    const src = path.join(dataDir, rel)
    if (existsSync(src)) {
      const dst = path.join(backupDir, rel)
      mkdirSync(path.dirname(dst), { recursive: true })
      cpSync(src, dst, { recursive: true })
    }
  }
  if (report.chromaSqlitePath && existsSync(report.chromaSqlitePath)) {
    cpSync(report.chromaSqlitePath, path.join(backupDir, 'chroma.sqlite3'))
  }

  const stateFilePath = path.join(dataDir, '.migration-state.json')
  writeFileSync(
    stateFilePath,
    JSON.stringify(
      {
        version: 1,
        migrated_at: new Date().toISOString(),
        backup_dir: backupDir,
      },
      null,
      2,
    ),
    'utf8',
  )

  return {
    backupDir,
    stateFilePath,
  }
}
