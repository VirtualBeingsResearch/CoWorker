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
  /** Commit of the build that is running, when it can be named. */
  build_commit?: string
  runtime_locale?: string
}

export interface EnvSnapshotDiffResult {
  previous: Record<string, unknown> | null
  current: EnvSnapshot
  envDiff: string | null
  localeDiff: string | null
  environmentFragment: string
  /** How the running build relates to the workspace sources. */
  runningBuild: RunningBuildDescription
}

/** What is known about the compiled build the process was started from. */
export interface RunningBuildInfo {
  /** Commit the build was made from; `null` when the build could not resolve it. */
  commit: string | null
  /** Whether the workspace sources differ from what the build was made from. */
  stale: boolean
}

/**
 * - `source`: the entry point is not compiled output, so the sources are what runs.
 * - `unknown`: compiled output without a stamp this runtime can read.
 * - `fresh`: the build matches the workspace sources.
 * - `stale`: the workspace sources changed since the build.
 * - `stale_unversioned`: as `stale`, and the build did not record its commit.
 */
export type RunningBuildStatus = 'source' | 'unknown' | 'fresh' | 'stale' | 'stale_unversioned'

export interface RunningBuildDescription {
  /** The commit to name as the running code version; `null` when it cannot be named. */
  runningVersion: string | null
  status: RunningBuildStatus
}

export interface EnvSnapshotOptions {
  runtimeLocale?: string
  cwd?: string
  /** The compiled build the process runs from; omitted when running from source. */
  build?: RunningBuildInfo | null
  /** The process runs compiled output that carries no stamp this runtime can read. */
  buildUnknown?: boolean
}

/**
 * The single place that turns a build stamp and the workspace `HEAD` into what
 * the agent is told, so the system prompt and the environment snapshot cannot
 * disagree.
 */
export function describeRunningBuild(options: {
  build?: RunningBuildInfo | null
  /** The process runs compiled output that carries no stamp this runtime can read. */
  buildUnknown?: boolean
  head: string | null
}): RunningBuildDescription {
  const build = options.build ?? null
  if (!build) {
    return { runningVersion: null, status: options.buildUnknown ? 'unknown' : 'source' }
  }
  if (!build.stale) {
    // The running build was made from exactly these sources, so it carries their version.
    return { runningVersion: build.commit ?? options.head, status: 'fresh' }
  }
  return build.commit
    ? { runningVersion: build.commit, status: 'stale' }
    : { runningVersion: null, status: 'stale_unversioned' }
}

const ENV_LABELS: Array<[keyof EnvSnapshot, labelKey: string]> = [
  ['python_version', 'startup.env_runtime_version'],
  ['python_executable', 'startup.env_runtime_executable'],
  ['os', 'startup.env_os'],
  ['machine', 'startup.env_machine'],
  ['cwd', 'startup.env_cwd'],
  ['git_commit', 'startup.env_git_commit'],
  ['build_commit', 'startup.env_build_commit'],
]

/** Key names earlier TypeScript versions wrote instead of the Python ones. */
const LEGACY_RUNTIME_KEYS: Partial<Record<keyof EnvSnapshot, string>> = {
  python_version: 'runtime_version',
  python_executable: 'runtime_executable',
}

function snapshotWithBuild(options: EnvSnapshotOptions): {
  snapshot: EnvSnapshot
  runningBuild: RunningBuildDescription
} {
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
  const runningBuild = describeRunningBuild({
    build: options.build,
    buildUnknown: options.buildUnknown,
    head: snapshot.git_commit ?? null,
  })
  if (runningBuild.runningVersion) snapshot.build_commit = runningBuild.runningVersion
  if (options.runtimeLocale) {
    snapshot.runtime_locale = options.runtimeLocale
  }
  return { snapshot, runningBuild }
}

export function collectEnvSnapshot(options: EnvSnapshotOptions = {}): EnvSnapshot {
  return snapshotWithBuild(options).snapshot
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
  options: EnvSnapshotOptions = {},
): EnvSnapshotDiffResult {
  const { snapshot: current, runningBuild } = snapshotWithBuild(options)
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
    runningBuild,
  }
}
