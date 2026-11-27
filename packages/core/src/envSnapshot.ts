import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@coworker/i18n'

export interface EnvSnapshot {
  runtime_version: string
  runtime_executable: string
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

const ENV_LABELS: Array<[key: keyof EnvSnapshot, labelKey: string]> = [
  ['runtime_version', 'startup.env_python_version'],
  ['runtime_executable', 'startup.env_python_executable'],
  ['os', 'startup.env_os'],
  ['machine', 'startup.env_machine'],
  ['cwd', 'startup.env_cwd'],
  ['git_commit', 'startup.env_git_commit'],
]

export function collectEnvSnapshot(
  options: { runtimeLocale?: string; cwd?: string } = {},
): EnvSnapshot {
  const snapshot: EnvSnapshot = {
    runtime_version: process.version,
    runtime_executable: process.execPath,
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

export function diffEnvSnapshot(
  oldSnap: Record<string, unknown>,
  newSnap: EnvSnapshot,
): string | null {
  const changes: string[] = []
  for (const [key, labelKey] of ENV_LABELS) {
    const ov = oldSnap[key]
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
