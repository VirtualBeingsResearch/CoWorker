import { existsSync } from 'node:fs'
import path from 'node:path'
import { readChromaSqliteMemories } from './chromaReader.js'

export interface MigrationOption {
  id: string
  label: string
  description: string
  recommended?: boolean
}

export interface MigrationDecisionItem {
  id:
    | 'web_search_ddgs_removed'
    | 'memory_chroma_transition'
    | 'code_execution_python'
    | 'browser_playwright'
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

const PAID_OR_SELFHOSTED_SEARCH_ENV_KEYS = [
  'WEB_SEARCH__TAVILY_API_KEY',
  'WEB_SEARCH__BOCHA_API_KEY',
  'WEB_SEARCH__ZHIPU_API_KEY',
  'WEB_SEARCH__ZHIPU_PRIME_API_KEY',
  'WEB_SEARCH__QIANFAN_API_KEY',
  'WEB_SEARCH__DEEPSEEK_API_KEY',
  'WEB_SEARCH__LINKAI_API_KEY',
  'WEB_SEARCH__ANYSEARCH_API_KEY',
  'WEB_SEARCH__SERPLY_API_KEY',
  'WEB_SEARCH__SEARXNG_BASE_URL',
  'WEB_SEARCH__KEENABLE_API_KEY',
]

function hasConfiguredSearchBackend(env: NodeJS.ProcessEnv): boolean {
  return PAID_OR_SELFHOSTED_SEARCH_ENV_KEYS.some((key) => Boolean(env[key]?.trim()))
}

const SEAMLESS_CANDIDATES = [
  'providers.json',
  'admin_overrides.json',
  'model_runtime_config.json',
  'identity',
  'persona',
  'palaces',
  'skills',
  'logs/usage_stats.json',
  'memory/short_term.json',
  'alarms.json',
]

/**
 * Read-only pre-flight audit of an existing Python CoWorker data directory.
 * Never modifies files; surfaces only the behavioral differences that actually
 * affect this user so CLI or Desktop/Web UI can ask for explicit choices.
 */
export function runMigrationPreflight(options: {
  dataDir: string
  env?: NodeJS.ProcessEnv
}): MigrationReport {
  const dataDir = path.resolve(options.dataDir)
  const env = options.env ?? process.env

  const alreadyMigrated = existsSync(path.join(dataDir, '.migration-state.json'))
  const seamlessAssets = SEAMLESS_CANDIDATES.filter((rel) => existsSync(path.join(dataDir, rel)))

  const chromaCandidates = [
    path.join(dataDir, 'memory', 'chroma.sqlite3'),
    path.join(dataDir, 'chroma.sqlite3'),
  ]
  const chromaSqlitePath = chromaCandidates.find((p) => existsSync(p)) ?? null
  const chromaRecordCount = chromaSqlitePath ? readChromaSqliteMemories(chromaSqlitePath).length : 0

  const decisionsRequired: MigrationDecisionItem[] = []

  if (!hasConfiguredSearchBackend(env)) {
    decisionsRequired.push({
      id: 'web_search_ddgs_removed',
      severity: 'action_required',
      title: 'Web search no longer includes built-in keyless DDGS',
      reason:
        'Python CoWorker fell back to free keyless DDGS when no search API key was set. TypeScript CoWorker requires an explicit search backend (e.g. Tavily, SearXNG, Bocha, Zhipu).',
      defaultOptionId: 'configure_provider',
      options: [
        {
          id: 'configure_provider',
          label: 'Configure a search backend now (Tavily / SearXNG / Bocha / Zhipu)',
          description: 'Keep web search working immediately after upgrading.',
          recommended: true,
        },
        {
          id: 'disable_search',
          label: 'Disable search_web for now',
          description: 'You can enable a search backend later in Admin settings.',
        },
      ],
    })
  }

  if (chromaSqlitePath !== null) {
    decisionsRequired.push({
      id: 'memory_chroma_transition',
      severity: 'action_required',
      title: `Migrate ${chromaRecordCount} legacy Chroma long-term memories`,
      reason:
        'TypeScript CoWorker uses embedded SQLite (FTS5 + vector) by default for zero-Python Desktop installs, or an external Chroma HTTP server for Server deployments.',
      defaultOptionId: 'sqlite_import',
      details: { chromaSqlitePath, chromaRecordCount },
      options: [
        {
          id: 'sqlite_import',
          label: 'Import into embedded SQLite (Recommended for Desktop)',
          description:
            'Directly imports all records from chroma.sqlite3 without Python; ready for FTS5 search immediately.',
          recommended: true,
        },
        {
          id: 'server_chroma',
          label: 'Keep Chroma directory for external Chroma server (Server profile)',
          description: 'Point COWORKER_CHROMA_URL at a running Chroma server on this directory.',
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
