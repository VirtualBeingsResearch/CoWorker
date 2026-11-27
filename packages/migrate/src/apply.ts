import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { SqliteMemoryStore } from '@coworker/memory'
import { readChromaSqliteMemories } from './chromaReader.js'
import type { MigrationReport } from './preflight.js'

export interface MigrationApplyResult {
  backupDir: string
  importedMemoryCount: number
  targetSqlitePath: string | null
  stateFilePath: string
  decisions: Record<string, string>
}

/**
 * Non-destructive migration executor:
 * 1. Backs up legacy files to `<dataDir>/.backup-pre-ts-<timestamp>/`
 * 2. Executes user-confirmed transitions (e.g. direct chroma.sqlite3 -> coworker.sqlite)
 * 3. Writes `.migration-state.json` idempotency marker
 */
export async function applyMigration(
  report: MigrationReport,
  decisions: Record<string, string>,
): Promise<MigrationApplyResult> {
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

  let importedMemoryCount = 0
  let targetSqlitePath: string | null = null

  // Chroma keeps being the live store unless the operator explicitly asks
  // for a copy into embedded SQLite.
  const memoryChoice = decisions['memory_chroma_transition'] ?? 'keep_chroma'
  if (report.chromaSqlitePath && memoryChoice === 'sqlite_import') {
    const records = readChromaSqliteMemories(report.chromaSqlitePath)
    targetSqlitePath = path.join(dataDir, 'memory', 'coworker.sqlite')
    const store = new SqliteMemoryStore(targetSqlitePath)
    await store.init()
    try {
      for (const rec of records) {
        const existing = await store.findByHash(rec.user_id, rec.hash)
        if (!existing) {
          await store.upsert(rec, null)
          importedMemoryCount += 1
        }
      }
    } finally {
      await store.close()
    }
  }

  const stateFilePath = path.join(dataDir, '.migration-state.json')
  writeFileSync(
    stateFilePath,
    JSON.stringify(
      {
        version: 1,
        migrated_at: new Date().toISOString(),
        backup_dir: backupDir,
        imported_memory_count: importedMemoryCount,
        decisions,
      },
      null,
      2,
    ),
    'utf8',
  )

  return {
    backupDir,
    importedMemoryCount,
    targetSqlitePath,
    stateFilePath,
    decisions,
  }
}
