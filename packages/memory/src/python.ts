import { existsSync } from 'node:fs'
import path from 'node:path'

export interface ResolvePythonOptions {
  /** Interpreter the caller chooses itself, ahead of everything below. */
  explicit?: string
  /** Environment the settings are read from; the process environment by default. */
  env?: NodeJS.ProcessEnv
  /** Project root whose `.venv` is preferred; the working directory by default. */
  cwd?: string
  /** Platform whose venv layout is used; the current one by default. */
  platform?: NodeJS.Platform
}

function findProjectPython(cwd: string, platform: NodeJS.Platform): string | null {
  const venv = platform === 'win32' ? ['.venv/Scripts/python.exe'] : ['.venv/bin/python']
  const candidates = [...venv.map((rel) => path.join(cwd, rel)), '/opt/venv/bin/python']
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/**
 * The interpreter Coworker runs Python with: the caller's own choice,
 * `COWORKER_PYTHON`, a virtual environment (the project's, then the container
 * image's), or whatever `python` is on the PATH.
 */
export function resolvePython(options: ResolvePythonOptions = {}): string {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const configured = options.explicit?.trim() || env['COWORKER_PYTHON']?.trim()
  if (configured) return configured
  const projectPython = findProjectPython(options.cwd ?? process.cwd(), platform)
  if (projectPython) return projectPython
  return platform === 'win32' ? 'python' : 'python3'
}
