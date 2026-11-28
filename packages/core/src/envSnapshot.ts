import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@coworker/i18n'

/**
 * Environment of the running instance, kept in `env_snapshot.json`.
 *
 * The key names are the ones Python uses. Both runtimes share the data
 * directory across an upgrade or a downgrade, and the runtime version and
 * executable are exactly what differs then: under runtime-specific names each
 * side ignored the other's keys and the agent was never told that its runtime
 * had changed.
 */
export interface EnvSnapshot {
  /** Version of the runtime executable: the Node.js version under TypeScript. */
  python_version: string
  /** Path of the runtime executable. */
  python_executable: string
  os: string
  machine: string
  cwd: string
  git_commit?: string
  runtime_locale?: string
}

export interface EnvSnapshotDiffResult {
  previous: Record<string, unknown> | null
  current: EnvSnapshot
  envDiff: string | null
  localeDiff: string | null
  environmentFragment: string
}

const ENV_LABELS: Array<[keyof EnvSnapshot, labelKey: string]> = [
  ['python_version', 'startup.env_runtime_version'],
  ['python_executable', 'startup.env_runtime_executable'],
  ['os', 'startup.env_os'],
  ['machine', 'startup.env_machine'],
  ['cwd', 'startup.env_cwd'],
  ['git_commit', 'startup.env_git_commit'],
]

/** Key names earlier TypeScript versions wrote instead of the Python ones. */
const LEGACY_RUNTIME_KEYS: Partial<Record<keyof EnvSnapshot, string>> = {
  python_version: 'runtime_version',
  python_executable: 'runtime_executable',
}

export function collectEnvSnapshot(
  options: { runtimeLocale?: string; cwd?: string } = {},
): EnvSnapshot {
  const snapshot: EnvSnapshot = {
    python_version: process.version,
    python_executable: process.execPath,
    os: `${os.type()} ${os.release()}`,
    machine: os.arch(),
    cwd: options.cwd ?? process.cwd(),
  }
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: snapshot.cwd,
      timeout: 5_000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (commit) {
      snapshot.git_commit = commit
    }
  } catch {
    // Git metadata may be unavailable outside a repo
  }
  if (options.runtimeLocale) {
    snapshot.runtime_locale = options.runtimeLocale
  }
  return snapshot
}

/** Value of one environment item in a stored snapshot, under either key name. */
function storedValue(snapshot: Record<string, unknown>, key: keyof EnvSnapshot): unknown {
  const value = snapshot[key]
  if (value !== undefined && value !== null) return value
  const legacyKey = LEGACY_RUNTIME_KEYS[key]
  return legacyKey ? snapshot[legacyKey] : undefined
}

export function diffEnvSnapshot(
  oldSnap: Record<string, unknown>,
  newSnap: EnvSnapshot,
): string | null {
  const changes: string[] = []
  for (const [key, labelKey] of ENV_LABELS) {
    const ov = storedValue(oldSnap, key)
    const nv = newSnap[key]
    if (
      ov !== undefined &&
      ov !== null &&
      nv !== undefined &&
      nv !== null &&
      String(ov) !== String(nv)
    ) {
      changes.push(
        tr('startup.env_item', {
          label: tr(labelKey),
          old: String(ov),
          new: String(nv),
        }),
      )
    }
  }
  if (changes.length === 0) return null
  return tr('startup.env_changed', {
    changes: changes.join(tr('startup.env_separator')),
  })
}

export function diffRuntimeLocale(
  oldSnap: Record<string, unknown>,
  newSnap: EnvSnapshot,
): string | null {
  const oldLocale = typeof oldSnap['runtime_locale'] === 'string' ? oldSnap['runtime_locale'] : ''
  const newLocale = newSnap.runtime_locale ?? ''
  if (!oldLocale || !newLocale || oldLocale === newLocale) return null
  return tr('startup.locale_changed', { old: oldLocale, new: newLocale })
}

export function formatStartupEnvironmentFragment(
  envDiff: string | null,
  localeDiff: string | null,
): string {
  const parts: string[] = []
  for (const change of [envDiff, localeDiff]) {
    if (change) {
      parts.push(tr('startup.environment_fragment', { changes: change }))
    }
  }
  return parts.join('')
}

export function loadAndUpdateEnvSnapshot(
  snapshotPath: string,
  options: { runtimeLocale?: string; cwd?: string } = {},
): EnvSnapshotDiffResult {
  const current = collectEnvSnapshot(options)
  let previous: Record<string, unknown> | null = null
  if (existsSync(snapshotPath)) {
    try {
      const parsed = JSON.parse(readFileSync(snapshotPath, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        previous = parsed as Record<string, unknown>
      }
    } catch {
      previous = null
    }
  }
  const envDiff = previous ? diffEnvSnapshot(previous, current) : null
  const localeDiff = previous ? diffRuntimeLocale(previous, current) : null
  const environmentFragment = formatStartupEnvironmentFragment(envDiff, localeDiff)

  try {
    mkdirSync(path.dirname(path.resolve(snapshotPath)), { recursive: true })
    writeFileSync(snapshotPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  } catch {
    // Best-effort env snapshot persistence
  }

  return {
    previous,
    current,
    envDiff,
    localeDiff,
    environmentFragment,
  }
}
