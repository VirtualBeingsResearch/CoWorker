import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

// The PowerShell parts below follow the `powershell` tool of the pi coding
// agent (MIT), https://github.com/earendil-works/pi.

/**
 * Makes Python write UTF-8 on its pipes. Left alone it uses the system
 * encoding there, which is not UTF-8 on a Chinese Windows.
 */
export const UTF8_ENV = { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }

/** Goes before every Windows shell command, so that PowerShell writes UTF-8. */
const POWERSHELL_UTF8_PREFIX =
  'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n'

const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']

/**
 * Goes after every command that Windows PowerShell 5.1 runs. It turns the
 * redirected stderr of a native command into an error record, which fails a
 * command that succeeded; PowerShell 7 does not.
 */
const WINDOWS_POWERSHELL_EXIT_SUFFIX =
  '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1'

/** The first `name` found in a directory of the PATH. */
function findOnPath(name: string): string | undefined {
  const directories = (process.env['PATH'] ?? '').split(path.delimiter)
  return directories
    .filter(Boolean)
    .map((directory) => path.join(directory, name))
    .find((file) => existsSync(file))
}

/** PowerShell 7 where it is installed, otherwise Windows PowerShell. */
export function findPowerShell(): string {
  const seven = path.join(
    process.env['ProgramFiles'] ?? 'C:\\Program Files',
    'PowerShell',
    '7',
    'pwsh.exe',
  )
  return (
    findOnPath('pwsh.exe') ??
    (existsSync(seven) ? seven : undefined) ??
    findOnPath('powershell.exe') ??
    path.join(
      process.env['SystemRoot'] ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    )
  )
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      // process may already have exited
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already exited
    }
  }
}

/**
 * Starts a shell command as `shell: true` would, with Python writing UTF-8.
 * On Windows the shell is PowerShell. Shared with `CommandProbeTriggerSource`
 * so probes and code-execution jobs agree on encoding and process behavior.
 */
export function spawnShell(command: string, options: SpawnOptions): ChildProcess {
  const env = { ...process.env, ...UTF8_ENV }
  if (process.platform !== 'win32') {
    return spawn(command, { ...options, shell: true, env })
  }
  const shell = findPowerShell()
  // A final backtick would continue the last line of the command into the suffix.
  const suffix =
    path.basename(shell).toLowerCase() === 'powershell.exe' && !command.endsWith('`')
      ? WINDOWS_POWERSHELL_EXIT_SUFFIX
      : ''
  return spawn(shell, [...POWERSHELL_ARGS, POWERSHELL_UTF8_PREFIX + command + suffix], {
    ...options,
    env,
  })
}
