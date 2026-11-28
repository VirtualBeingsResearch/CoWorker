import { existsSync } from 'node:fs'
import path from 'node:path'

import { tr } from '@coworker/i18n'

import { readChromaSqliteMemories } from './chromaReader.js'

export interface MigrationNotice {
  id: 'legacy_chroma'
  severity: 'warning' | 'info'
  title: string
  reason: string
}

export interface MigrationReport {
  sourceDataDir: string
  alreadyMigrated: boolean
  seamlessAssets: string[]
  chromaSqlitePath: string | null
  chromaRecordCount: number
  notices: MigrationNotice[]
}

/** Everything a Python instance owned that the TypeScript runtime reads in place. */
const SEAMLESS_CANDIDATES = [
  'providers.json',
  'admin_config.json',
  'admin_overrides.json',
  'model_runtime_config.json',
  'identity',
  'memory/persons.json',
  'memory/short_term_snapshot.json',
  'memory/alarms.json',
  'tasks.json',
  'palaces',
  'skills',
  'logs/usage_stats.json',
]

/**
 * Read-only pre-flight audit of an existing Python CoWorker data directory.
 * Never modifies files; explains only what happens to this user's data so the
 * CLI or the admin console can show it.
 */
export function runMigrationPreflight(options: { dataDir: string }): MigrationReport {
  const dataDir = path.resolve(options.dataDir)

  const alreadyMigrated = existsSync(path.join(dataDir, '.migration-state.json'))
  const seamlessAssets = SEAMLESS_CANDIDATES.filter((rel) => existsSync(path.join(dataDir, rel)))

  const chromaCandidates = [
    path.join(dataDir, 'memory', 'chroma.sqlite3'),
    path.join(dataDir, 'chroma.sqlite3'),
  ]
  const chromaSqlitePath = chromaCandidates.find((p) => existsSync(p)) ?? null
  const chromaRecordCount = chromaSqlitePath ? readChromaSqliteMemories(chromaSqlitePath).length : 0

  const notices: MigrationNotice[] = []

  if (chromaSqlitePath !== null) {
    notices.push({
      id: 'legacy_chroma',
      severity: 'info',
      title: tr('migrate.legacy_chroma_title', { count: chromaRecordCount }),
      reason: tr('migrate.legacy_chroma_reason'),
    })
  }

  return {
    sourceDataDir: dataDir,
    alreadyMigrated,
    seamlessAssets,
    chromaSqlitePath,
    chromaRecordCount,
    notices,
  }
}
