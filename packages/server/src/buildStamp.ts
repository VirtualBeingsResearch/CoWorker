import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from 'node:fs'
import path from 'node:path'

/**
 * Identity of a compiled workspace build.
 *
 * `pnpm run build` removes the previous stamp before the first `tsc` runs and
 * writes a new one only after every package was built, so a failed or
 * interrupted build leaves none. At start-up the runtime reads the stamp beside
 * its entry point and compares the recorded source fingerprint with the
 * workspace, which is what tells the agent whether the code it runs still
 * matches the sources.
 *
 * This module is also imported by `scripts/build-stamp.ts` before any `dist`
 * exists, so it must depend on Node built-ins only.
 */

export const BUILD_STAMP_VERSION = 1
export const BUILD_STAMP_FILENAME = '.coworker-build.json'

/** Package whose `dist` holds the runtime entry and, beside it, the stamp. */
const ENTRY_PACKAGE = 'server'
const ENTRY_FILE = 'cli.js'

/** Root-level files the build reads besides the packages themselves. */
const ROOT_INPUTS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
] as const

export interface BuildStamp {
  v: number
  /** SHA-256 over every build input, as `computeBuildHash` defines it. */
  hash: string
  /** Short hash of `HEAD` when the build ran; `null` when Git metadata was unavailable. */
  commit: string | null
  builtAt: string
}

/** What the process could learn about the build it was started from. */
export type RunningBuild =
  /** The entry point is not compiled output, so the sources are what runs. */
  | { kind: 'source' }
  /** Compiled output without a stamp this runtime can read. */
  | { kind: 'unknown' }
  | { kind: 'stamped'; commit: string | null; stale: boolean; builtAt: string }

function collectFiles(root: string, relDir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(path.join(root, relDir), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) collectFiles(root, rel, out)
    else if (entry.isFile()) out.push(rel)
  }
}

/** Workspace groups scanned for package sources and manifests. */
const PACKAGE_GROUPS = ['packages', 'plugins'] as const

/** `{ group, name }` per package directory; a missing group directory contributes none. */
function packageNames(root: string): Array<{ group: string; name: string }> {
  const names: Array<{ group: string; name: string }> = []
  for (const group of PACKAGE_GROUPS) {
    try {
      for (const entry of readdirSync(path.join(root, group), { withFileTypes: true })) {
        if (entry.isDirectory()) names.push({ group, name: entry.name })
      }
    } catch {
      // The group directory does not exist (yet); it holds no packages.
    }
  }
  return names
}

/**
 * Every file `pnpm run build` reads, as `/`-separated workspace-relative paths
 * in sorted order. Tests, docs, `apps/web/`, and the committed admin bundle under
 * `packages/server/public` are not build inputs.
 */
export function listBuildInputs(root: string): string[] {
  const files: string[] = []
  for (const { group, name } of packageNames(root)) {
    collectFiles(root, `${group}/${name}/src`, files)
    collectFiles(root, `${group}/${name}/locales`, files)
    for (const file of ['package.json', 'tsconfig.json', 'tsconfig.web.json']) {
      if (existsSync(path.join(root, group, name, file))) files.push(`${group}/${name}/${file}`)
    }
  }
  collectFiles(root, 'packages/i18n/catalogs', files)
  collectFiles(root, 'packages/i18n/scripts', files)
  for (const file of ROOT_INPUTS) {
    if (existsSync(path.join(root, file))) files.push(file)
  }
  return files.sort()
}

/** Fingerprint of the current build inputs; equal inputs give an equal hash. */
export function computeBuildHash(root: string): string {
  const hash = createHash('sha256')
  for (const rel of listBuildInputs(root)) {
    hash.update(rel).update('\0')
    hash.update(readFileSync(path.join(root, rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Short hash of `HEAD`, or `null` outside a Git checkout. */
export function headCommit(root: string): string | null {
  try {
    const output = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^[0-9a-f]{7,40}$/i.test(output) ? output : null
  } catch {
    return null
  }
}

export function buildStampPath(entryDir: string): string {
  return path.join(entryDir, BUILD_STAMP_FILENAME)
}

/** Writes the stamp beside a compiled entry point, replacing any previous one. */
export function writeBuildStamp(entryDir: string, stamp: BuildStamp): void {
  mkdirSync(entryDir, { recursive: true })
  const target = buildStampPath(entryDir)
  const tmp = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** The stamp beside a compiled entry point, or `null` when there is no readable one. */
export function readBuildStamp(entryDir: string): BuildStamp | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(buildStampPath(entryDir), 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const hash = record['hash']
  // A stamp written by another version cannot be interpreted; report it as absent.
  if (
    record['v'] !== BUILD_STAMP_VERSION ||
    typeof hash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(hash)
  ) {
    return null
  }
  const commit = record['commit']
  return {
    v: BUILD_STAMP_VERSION,
    hash,
    commit: typeof commit === 'string' && commit ? commit : null,
    builtAt: typeof record['builtAt'] === 'string' ? record['builtAt'] : '',
  }
}

/** Workspace root above `packages/<name>/dist`, when it has the workspace layout. */
function workspaceRootOf(entryDir: string): string | null {
  const root = path.resolve(entryDir, '..', '..', '..')
  if (!existsSync(path.join(root, 'package.json'))) return null
  if (!existsSync(path.join(root, 'packages', ENTRY_PACKAGE))) return null
  return root
}

/**
 * Describes the build the process was started from, judging `entryPath` the
 * way Node resolved it. The sources are compared with the stamp on every call,
 * so callers read the result once at start-up.
 */
export function resolveRunningBuild(entryPath: string): RunningBuild {
  const entryDir = path.dirname(entryPath)
  if (path.basename(entryDir) !== 'dist') return { kind: 'source' }
  const stamp = readBuildStamp(entryDir)
  const root = workspaceRootOf(entryDir)
  if (!stamp || !root) return { kind: 'unknown' }
  let stale: boolean
  try {
    stale = stamp.hash !== computeBuildHash(root)
  } catch {
    // Inputs that cannot be read cannot be confirmed either.
    stale = true
  }
  return { kind: 'stamped', commit: stamp.commit, stale, builtAt: stamp.builtAt }
}

/** Path of the compiled entry point a stamp is written for. */
export function compiledEntryPoint(root: string): string {
  return path.join(root, 'packages', ENTRY_PACKAGE, 'dist', ENTRY_FILE)
}
