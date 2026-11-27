import { existsSync } from 'node:fs'
import path from 'node:path'

import { tr } from '@coworker/i18n'

import { readChromaSqliteMemories } from './chromaReader.js'

export interface MigrationOption {
  id: string
  label: string
  description: string
  recommended?: boolean
}

export interface MigrationDecisionItem {
  id: 'memory_chroma_transition'
  severity: 'action_required' | 'warning' | 'info'
  title: string
  reason: string
  options: MigrationOption[]
  defaultOptionId: string
  details?: Record<string, unknown>
}

export interface MigrationReport {
  sourceDataDir: string
  alreadyMigrated: boolean
  seamlessAssets: string[]
  chromaSqlitePath: string | null
  chromaRecordCount: number
  decisionsRequired: MigrationDecisionItem[]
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
 * Never modifies files; surfaces only the behavioral differences that actually
 * affect this user so the CLI or the admin console can ask for explicit choices.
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

  const decisionsRequired: MigrationDecisionItem[] = []

  if (chromaSqlitePath !== null) {
    decisionsRequired.push({
      id: 'memory_chroma_transition',
      severity: 'info',
      title: tr('migrate.legacy_chroma_title', { count: chromaRecordCount }),
      reason: tr('migrate.legacy_chroma_reason'),
      defaultOptionId: 'keep_chroma',
      details: { chromaSqlitePath, chromaRecordCount },
      options: [
        {
          id: 'keep_chroma',
          label: tr('migrate.legacy_chroma_keep'),
          description: tr('migrate.legacy_chroma_keep_desc'),
          recommended: true,
        },
        {
          id: 'sqlite_import',
          label: tr('migrate.legacy_chroma_import'),
          description: tr('migrate.legacy_chroma_import_desc'),
        },
      ],
    })
  }

  return {
    sourceDataDir: dataDir,
    alreadyMigrated,
    seamlessAssets,
    chromaSqlitePath,
    chromaRecordCount,
    decisionsRequired,
  }
}
