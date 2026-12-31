import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { atomicWriteJsonSync, readJsonFileSync } from '../runtime/jsonPersistence.js'
import { getLogger } from '../logger.js'

const log = getLogger('core.bubbleWorkspace')

/**
 * How a bubble's file and code tools are rooted:
 * - `shared`: the parent workspace, exactly as before this option existed.
 * - `worktree`: a dedicated Git worktree and branch below the runtime logs.
 * - `tempdir`: a throwaway directory below the runtime logs.
 */
export const BUBBLE_WORKSPACE_MODES = ['shared', 'worktree', 'tempdir'] as const
export type BubbleWorkspaceMode = (typeof BUBBLE_WORKSPACE_MODES)[number]
export const DEFAULT_BUBBLE_WORKSPACE_MODE: BubbleWorkspaceMode = 'shared'
export const DEFAULT_BUBBLE_LOGS_DIR = path.join('data', 'logs')

/** One isolated workspace's identity, as recorded on the bubble and its snapshot. */
export interface BubbleWorkspaceInfo {
  mode: BubbleWorkspaceMode
  path: string
  /** Git branch of a worktree, empty for the other modes. */
  branch: string
  /** Commit the worktree was created from; empty for the other modes. */
  base: string
  /** Repository that owns the worktree; empty for the other modes. */
  repo: string
}

export interface PrepareBubbleWorkspaceOptions {
  bubbleId: string
  mode: BubbleWorkspaceMode
  workspaceRoot?: string
  logsDir?: string
}

export interface BubbleWorkspaceFinalizeOptions extends BubbleWorkspaceInfo {
  bubbleId: string
  cancelled: boolean
  /** Keep the workspace regardless of emptiness, e.g. when a bubble is promoted. */
  preserve?: boolean
  logsDir?: string
}

export interface BubbleWorkspaceFinalizeResult {
  diffStat: string
  hasChanges: boolean
  removed: boolean
}

export interface CleanupBubbleWorkspaceOptions {
  bubbleId: string
  mode: BubbleWorkspaceMode
  path?: string
  branch?: string
  base?: string
  repo?: string
  logsDir?: string
}

interface WorktreeMetadata {
  bubble_id: string
  mode: 'worktree'
  path: string
  branch: string
  base: string
  repo: string
  created_at: string
}

interface GitResult {
  ok: boolean
  stdout: string
  error: string
}

/** Whether a persisted/raw value names a supported workspace mode. */
export function isBubbleWorkspaceMode(value: unknown): value is BubbleWorkspaceMode {
  return typeof value === 'string' && (BUBBLE_WORKSPACE_MODES as readonly string[]).includes(value)
}

/** Snapshot-friendly normalization: unknown stored values fall back to `shared`. */
export function normalizeBubbleWorkspaceMode(value: unknown): BubbleWorkspaceMode {
  return isBubbleWorkspaceMode(value) ? value : DEFAULT_BUBBLE_WORKSPACE_MODE
}

export function resolveBubbleLogsDir(logsDir?: string): string {
  const raw = typeof logsDir === 'string' ? logsDir.trim() : ''
  return path.resolve(raw || DEFAULT_BUBBLE_LOGS_DIR)
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Runs git with an argument vector only; no shell is ever involved. */
function runGit(args: string[], cwd: string): GitResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim()
    return { ok: true, stdout, error: '' }
  } catch (err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr
    const detail =
      typeof stderr === 'string'
        ? stderr.trim()
        : Buffer.isBuffer(stderr)
          ? stderr.toString('utf8').trim()
          : ''
    return {
      ok: false,
      stdout: '',
      error: detail || (err instanceof Error ? err.message : String(err)),
    }
  }
}

function repositoryRoot(workspaceRoot: string): string | null {
  const res = runGit(['rev-parse', '--show-toplevel'], workspaceRoot)
  return res.ok && res.stdout ? path.resolve(res.stdout) : null
}

/** Repository owning a linked worktree, derived from its common git directory. */
function repositoryRootFromWorktree(worktreePath: string): string | null {
  const common = runGit(['rev-parse', '--git-common-dir'], worktreePath)
  if (!common.ok || !common.stdout) return null
  const resolved = path.isAbsolute(common.stdout)
    ? common.stdout
    : path.resolve(worktreePath, common.stdout)
  // The common dir is `<repo>/.git` for a normal repository; a bare repository
  // has no useful working tree to remove from, so it is left alone.
  return path.basename(resolved) === '.git' ? path.dirname(resolved) : null
}

function metadataPath(logsDir: string, bubbleId: string): string {
  return path.join(logsDir, 'bubbles', 'worktrees', `${bubbleId}.json`)
}

function writeWorktreeMetadata(logsDir: string, info: WorktreeMetadata): void {
  try {
    atomicWriteJsonSync(metadataPath(logsDir, info.bubble_id), info)
  } catch (err) {
    log.warn(`Failed to record bubble worktree metadata for ${info.bubble_id}:`, err)
  }
}

function readWorktreeMetadata(logsDir: string, bubbleId: string): WorktreeMetadata | null {
  const raw = readJsonFileSync<unknown>(metadataPath(logsDir, bubbleId))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec['mode'] !== 'worktree') return null
  return {
    bubble_id: snapshotText(rec['bubble_id']) || bubbleId,
    mode: 'worktree',
    path: snapshotText(rec['path']),
    branch: snapshotText(rec['branch']),
    base: snapshotText(rec['base']),
    repo: snapshotText(rec['repo']),
    created_at: snapshotText(rec['created_at']),
  }
}

function snapshotText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function removeWorktreeMetadata(logsDir: string, bubbleId: string): void {
  try {
    rmSync(metadataPath(logsDir, bubbleId), { force: true })
  } catch {
    // A stale metadata file is harmless; leave it for a later sweep.
  }
}

/**
 * Creates (or, when `shared`, simply resolves) the workspace a new bubble runs
 * in. A worktree creation failure is thrown with localized text so the spawning
 * thread can report why the bubble could not start.
 */
export function prepareBubbleWorkspace(
  options: PrepareBubbleWorkspaceOptions,
): BubbleWorkspaceInfo {
  const mode = normalizeBubbleWorkspaceMode(options.mode)
  const workspaceRoot = path.resolve(
    typeof options.workspaceRoot === 'string' && options.workspaceRoot.trim()
      ? options.workspaceRoot.trim()
      : process.cwd(),
  )
  if (mode === 'shared') {
    return { mode, path: workspaceRoot, branch: '', base: '', repo: '' }
  }

  const logsDir = resolveBubbleLogsDir(options.logsDir)
  if (mode === 'tempdir') {
    const tempPath = path.join(logsDir, 'bubbles', 'tmp', options.bubbleId)
    mkdirSync(tempPath, { recursive: true })
    return { mode, path: tempPath, branch: '', base: '', repo: '' }
  }

  const repo = repositoryRoot(workspaceRoot)
  if (!repo) {
    const probe = runGit(['rev-parse', '--show-toplevel'], workspaceRoot)
    throw new Error(
      tr('tool_result.bubble.workspace_not_git', {
        path: workspaceRoot,
        error: probe.error || tr('tool_result.bubble.workspace_not_git_reason'),
      }),
    )
  }
  const branch = `bubble/${options.bubbleId}`
  const worktreePath = path.join(logsDir, 'bubbles', 'worktrees', options.bubbleId)
  if (existsSync(worktreePath)) {
    const current = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)
    if (current.ok && current.stdout === branch) {
      // A crash between `git worktree add` and the snapshot write can leave a
      // valid worktree behind; reuse it instead of failing the resumed bubble.
      const metadata = readWorktreeMetadata(logsDir, options.bubbleId)
      const head = runGit(['rev-parse', 'HEAD'], worktreePath)
      return {
        mode,
        path: worktreePath,
        branch,
        base: metadata?.base || head.stdout,
        repo: metadata?.repo || repo,
      }
    }
    throw new Error(tr('tool_result.bubble.workspace_exists', { path: worktreePath }))
  }

  mkdirSync(path.dirname(worktreePath), { recursive: true })
  const added = runGit(['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], repo)
  if (!added.ok) {
    throw new Error(
      tr('tool_result.bubble.workspace_prepare_failed', {
        error: added.error || added.stdout,
      }),
    )
  }
  const head = runGit(['rev-parse', 'HEAD'], worktreePath)
  const base = head.stdout || runGit(['rev-parse', 'HEAD'], repo).stdout
  writeWorktreeMetadata(logsDir, {
    bubble_id: options.bubbleId,
    mode: 'worktree',
    path: worktreePath,
    branch,
    base,
    repo,
    created_at: new Date().toISOString(),
  })
  return { mode, path: worktreePath, branch, base, repo }
}

interface WorktreeDiffState {
  status: string
  diff: string
  commitCount: number
  committedDiff: string
  hasChanges: boolean
}

function readWorktreeDiffState(info: BubbleWorkspaceInfo): WorktreeDiffState {
  const status = runGit(['status', '--short'], info.path)
  const diff = runGit(['diff', '--stat', 'HEAD'], info.path)
  let commitCount = 0
  let committedDiff = ''
  if (info.base) {
    const count = runGit(['rev-list', '--count', `${info.base}..HEAD`], info.path)
    const parsed = Number.parseInt(count.stdout, 10)
    commitCount = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    if (commitCount > 0) {
      const committed = runGit(['diff', '--stat', `${info.base}..HEAD`], info.path)
      committedDiff = committed.ok ? committed.stdout : ''
    }
  }
  return {
    status: status.ok ? status.stdout : '',
    diff: diff.ok ? diff.stdout : '',
    commitCount,
    committedDiff,
    hasChanges:
      (status.ok && status.stdout.length > 0) ||
      (diff.ok && diff.stdout.length > 0) ||
      commitCount > 0,
  }
}

function formatWorktreeDiffState(state: WorktreeDiffState, base: string): string {
  const lines: string[] = []
  if (state.status) {
    lines.push(`${tr('tool_result.bubble.workspace_status_header')}\n${state.status}`)
  }
  if (state.diff) {
    lines.push(`${tr('tool_result.bubble.workspace_diff_header')}\n${state.diff}`)
  }
  if (state.commitCount > 0) {
    lines.push(tr('tool_result.bubble.workspace_commits', { count: state.commitCount }))
    if (state.committedDiff) {
      lines.push(
        `${tr('tool_result.bubble.workspace_committed_diff_header', {
          base: base.slice(0, 12),
        })}\n${state.committedDiff}`,
      )
    }
  }
  return lines.length > 0 ? lines.join('\n') : tr('tool_result.bubble.workspace_clean')
}

/** Human-readable change summary of one bubble workspace. */
export function collectBubbleWorkspaceDiff(info: BubbleWorkspaceInfo): {
  diffStat: string
  hasChanges: boolean
} {
  if (info.mode !== 'worktree') return { diffStat: '', hasChanges: false }
  if (!info.path || !existsSync(info.path)) {
    return { diffStat: tr('tool_result.bubble.workspace_clean'), hasChanges: false }
  }
  const state = readWorktreeDiffState(info)
  return { diffStat: formatWorktreeDiffState(state, info.base), hasChanges: state.hasChanges }
}

function directoryHasEntries(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).length > 0
  } catch {
    return false
  }
}

/**
 * Removes one bubble's isolated workspace and its empty branch. The path must
 * live under this runtime's `<logsDir>/bubbles/{worktrees,tmp}` tree, so a
 * tampered snapshot can never make the runtime delete an arbitrary directory.
 */
export function cleanupBubbleWorkspace(options: CleanupBubbleWorkspaceOptions): boolean {
  const mode = normalizeBubbleWorkspaceMode(options.mode)
  if (mode === 'shared') return false
  const logsDir = resolveBubbleLogsDir(options.logsDir)
  const rawPath = typeof options.path === 'string' ? options.path.trim() : ''
  if (!rawPath) return false
  const target = path.resolve(rawPath)
  const expectedRoot = path.join(logsDir, 'bubbles', mode === 'worktree' ? 'worktrees' : 'tmp')
  if (!isWithin(target, expectedRoot)) {
    log.warn(`Refusing to clean bubble workspace outside ${expectedRoot}: ${target}`)
    return false
  }

  if (mode === 'tempdir') {
    try {
      rmSync(target, { recursive: true, force: true })
      return true
    } catch (err) {
      log.warn(`Failed to remove bubble temp directory ${target}:`, err)
      return false
    }
  }

  const metadata = readWorktreeMetadata(logsDir, options.bubbleId)
  const branch = options.branch?.trim() || metadata?.branch || ''
  const base = options.base?.trim() || metadata?.base || ''
  const repo =
    options.repo?.trim() ||
    metadata?.repo ||
    (existsSync(target) ? repositoryRootFromWorktree(target) : null) ||
    ''

  let removed = false
  if (existsSync(target)) {
    if (repo) {
      const result = runGit(['worktree', 'remove', '--force', target], repo)
      removed = result.ok
      if (!result.ok) {
        log.warn(`git worktree remove failed for ${target}: ${result.error}`)
      }
    }
    if (!removed) {
      try {
        rmSync(target, { recursive: true, force: true })
        removed = true
      } catch (err) {
        log.warn(`Failed to remove bubble worktree ${target}:`, err)
      }
    }
  } else {
    removed = true
  }

  if (repo) {
    // A removed directory can leave worktree bookkeeping behind.
    runGit(['worktree', 'prune'], repo)
    if (branch.startsWith('bubble/')) {
      const ahead = base
        ? Number.parseInt(runGit(['rev-list', '--count', `${base}..${branch}`], repo).stdout, 10)
        : 0
      // Delete only an empty branch: commits are reviewable work and must stay.
      if (!Number.isFinite(ahead) || ahead === 0) {
        const deleted = runGit(['branch', '-D', branch], repo)
        if (!deleted.ok) {
          log.debug(`Bubble branch ${branch} was already removed or could not be deleted`)
        }
      }
    }
  }
  removeWorktreeMetadata(logsDir, options.bubbleId)
  return removed
}

/**
 * Settles one bubble workspace at the end of its run: records the diff summary
 * and removes the workspace when it produced nothing (or the bubble was
 * cancelled). A worktree with real work is kept for the parent to review.
 */
export function finalizeBubbleWorkspace(
  options: BubbleWorkspaceFinalizeOptions,
): BubbleWorkspaceFinalizeResult {
  if (options.mode === 'shared') {
    return { diffStat: '', hasChanges: false, removed: false }
  }
  if (options.mode === 'tempdir') {
    const hasChanges = directoryHasEntries(options.path)
    const removed =
      !options.preserve &&
      (options.cancelled || !hasChanges) &&
      cleanupBubbleWorkspace({
        bubbleId: options.bubbleId,
        mode: options.mode,
        path: options.path,
        logsDir: options.logsDir,
      })
    return {
      diffStat: hasChanges ? '' : tr('tool_result.bubble.workspace_clean'),
      hasChanges,
      removed,
    }
  }
  const { diffStat, hasChanges } = collectBubbleWorkspaceDiff(options)
  const removed =
    !options.preserve &&
    (options.cancelled || !hasChanges) &&
    cleanupBubbleWorkspace({
      bubbleId: options.bubbleId,
      mode: options.mode,
      path: options.path,
      branch: options.branch,
      base: options.base,
      repo: options.repo,
      logsDir: options.logsDir,
    })
  return { diffStat, hasChanges, removed }
}

/**
 * Startup sweep for isolated workspaces whose bubble snapshot was pruned or
 * lost. Only directories under this runtime's logs tree are considered.
 */
export function cleanupOrphanedBubbleWorkspaces(options: {
  logsDir?: string
  knownBubbleIds: ReadonlySet<string>
}): number {
  const logsDir = resolveBubbleLogsDir(options.logsDir)
  let removed = 0
  for (const [subdir, mode] of [
    ['worktrees', 'worktree'],
    ['tmp', 'tempdir'],
  ] as const) {
    const root = path.join(logsDir, 'bubbles', subdir)
    let names: string[]
    try {
      names = readdirSync(root)
    } catch {
      continue
    }
    for (const name of names) {
      if (mode === 'worktree' && name.endsWith('.json')) {
        const bubbleId = name.slice(0, -'.json'.length)
        const directory = path.join(root, bubbleId)
        if (!options.knownBubbleIds.has(bubbleId) && !existsSync(directory)) {
          removeWorktreeMetadata(logsDir, bubbleId)
        }
        continue
      }
      if (options.knownBubbleIds.has(name)) continue
      const metadata = mode === 'worktree' ? readWorktreeMetadata(logsDir, name) : null
      if (
        cleanupBubbleWorkspace({
          bubbleId: name,
          mode,
          path: path.join(root, name),
          branch: metadata?.branch,
          base: metadata?.base,
          repo: metadata?.repo,
          logsDir,
        })
      ) {
        removed += 1
      }
    }
  }
  if (removed > 0) {
    log.info(`Removed ${removed} orphaned bubble workspace(s)`)
  }
  return removed
}
