import { existsSync } from 'node:fs'
import path from 'node:path'

/** A directory only a project checkout holds; an ancestor without it is just a parent. */
const PROJECT_MARKER = 'pyproject.toml'

/**
 * Directories whose `.venv` may hold the tooling Coworker runs: the configured
 * workspace, the working directory, and the ancestors of the working directory
 * that are project roots.
 *
 * The documented location is the project's `.venv`, but nothing guarantees the
 * process starts in the checkout: the Desktop app, a service manager, or a test
 * may run elsewhere. Searching upward keeps that documented behaviour, while
 * requiring `pyproject.toml` stops an unrelated virtual environment several
 * levels above from being adopted.
 */
export function projectVenvRoots(
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const env = options.env ?? process.env
  const roots: string[] = []
  const workspace = env['COWORKER_WORKSPACE_PATH']?.trim()
  if (workspace) roots.push(path.resolve(workspace))
  const start = path.resolve(options.cwd ?? process.cwd())
  let dir = start
  for (;;) {
    // The working directory itself is always a candidate; above it, only a
    // directory that looks like a project root.
    if (dir === start || existsSync(path.join(dir, PROJECT_MARKER))) roots.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return [...new Set(roots)]
}

/** Where this platform's package manager puts console scripts inside a venv. */
export function venvScriptsDir(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'Scripts' : 'bin'
}
