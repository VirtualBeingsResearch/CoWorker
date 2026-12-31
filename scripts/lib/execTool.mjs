import { spawn } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/** The repository root, derived from this file's location rather than the cwd. */
export const repoRoot = path.resolve(here, '..', '..')

/**
 * Resolve a path through symlinks/junctions and fold case on Windows, so two
 * spellings of the same file compare equal. Falls back to path.resolve when the
 * target does not exist.
 *
 * @param {string} filePath
 * @param {NodeJS.Platform} [platform]
 */
export function canonicalPath(filePath, platform = process.platform) {
  let resolved = path.resolve(filePath)
  try {
    resolved = realpathSync(resolved)
  } catch {
    // Not an existing path: compare the resolved spelling as given.
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** @param {string} left @param {string} right @param {NodeJS.Platform} [platform] */
export function isSamePath(left, right, platform = process.platform) {
  return canonicalPath(left, platform) === canonicalPath(right, platform)
}

/**
 * Whether the module behind `moduleUrl` (normally `import.meta.url`) is the
 * process entry point. Resolves symlinks/junctions and folds Windows case, so a
 * script launched through a differently-cased or linked path still runs its
 * CLI instead of silently exiting with code 0.
 *
 * @param {string | URL} moduleUrl
 * @param {readonly string[]} [argv]
 * @param {NodeJS.Platform} [platform]
 */
export function isMainModule(moduleUrl, argv = process.argv, platform = process.platform) {
  const entry = argv[1]
  if (!entry) return false
  try {
    const self =
      moduleUrl instanceof URL || String(moduleUrl).startsWith('file:')
        ? fileURLToPath(moduleUrl)
        : String(moduleUrl)
    return isSamePath(path.resolve(entry), path.resolve(self), platform)
  } catch {
    return false
  }
}

/**
 * Characters cmd.exe still interprets inside a double-quoted argument, plus
 * control characters. Arguments that carry them are rejected before a Windows
 * `.cmd`/`.bat` tool is invoked; ordinary executables never need the shell.
 */
export const CMD_UNSAFE = /[\r\n%!"&|<>^]/

/** @param {readonly string[]} args */
export function assertCmdSafeArgs(args) {
  for (const arg of args) {
    if (typeof arg !== 'string') throw new TypeError('Command arguments must be strings')
    if (CMD_UNSAFE.test(arg)) {
      throw new Error(
        `Refusing to pass a cmd.exe metacharacter to a .cmd/.bat tool: ${JSON.stringify(arg)}`,
      )
    }
    if (arg.endsWith('\\')) {
      throw new Error(
        `Refusing to pass a cmd.exe argument ending in a backslash: ${JSON.stringify(arg)}`,
      )
    }
  }
}

/** @param {string} arg */
export function quoteCmdArg(arg) {
  if (arg.length === 0) throw new Error('cmd.exe calls cannot pass an empty argument')
  if (arg.endsWith('\\')) {
    throw new Error(`cmd.exe arguments cannot end in a backslash: ${JSON.stringify(arg)}`)
  }
  return `"${arg}"`
}

/**
 * The invocation cmd.exe needs for a batch file. `/d /s /c` with an extra
 * outer pair of quotes makes cmd.exe strip exactly those outer quotes and keep
 * the quoted paths (including paths with spaces) intact.
 *
 * @param {string} executable
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
export function windowsCmdInvocation(executable, args, env = process.env) {
  assertCmdSafeArgs([executable, ...args])
  const commandLine = [executable, ...args].map(quoteCmdArg).join(' ')
  return {
    command: env.ComSpec || env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    spawnOptions: { windowsVerbatimArguments: true },
  }
}

/**
 * Find an executable on PATH. On Windows PATHEXT is honoured so `dsh` can
 * resolve to `dsh.cmd`; POSIX commands are returned as found.
 *
 * @param {string} command
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string | undefined}
 */
export function findOnPath(command, env = process.env, platform = process.platform) {
  const rawPath = env.PATH ?? env.Path ?? ''
  if (!rawPath) return undefined
  const delimiter = platform === 'win32' ? ';' : ':'
  const extensions =
    platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  const lower = command.toLowerCase()
  const hasExtension =
    platform !== 'win32' || extensions.some((ext) => lower.endsWith(ext.toLowerCase()))
  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    const candidates = hasExtension ? [command] : extensions.map((ext) => `${command}${ext}`)
    for (const candidate of candidates) {
      const full = path.join(dir, candidate)
      try {
        if (existsSync(full) && statSync(full).isFile()) return full
      } catch {
        // An unreadable PATH entry cannot hold the tool we are looking for.
      }
    }
  }
  return undefined
}

/**
 * Resolve a command name (bare or a path) to a concrete file, or undefined.
 *
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string | undefined}
 */
export function resolveCommand(name, env = process.env, platform = process.platform) {
  if (name.includes('/') || name.includes('\\') || path.isAbsolute(name)) {
    const candidate = path.resolve(name)
    return existsSync(candidate) && statSync(candidate).isFile() ? candidate : undefined
  }
  return findOnPath(name, env, platform)
}

/** @param {string} file @param {NodeJS.Platform} [platform] */
export function isWindowsBatch(file, platform = process.platform) {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(file)
}

/**
 * Turn a resolved executable into the way it has to be spawned: batch files go
 * through cmd.exe with strict argument validation, everything else is spawned
 * directly without a shell.
 *
 * @param {string} executable
 * @param {readonly string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [options]
 */
export function invocationFor(executable, args, options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  if (isWindowsBatch(executable, platform)) return windowsCmdInvocation(executable, args, env)
  return { command: executable, args: [...args], spawnOptions: {} }
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean, spawnOptions?: { windowsVerbatimArguments?: boolean } }} [options]
 */
export function runProcess(command, args, options = {}) {
  const { cwd = repoRoot, env = process.env, capture = false, spawnOptions = {} } = options
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        ...spawnOptions,
      })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    if (capture) {
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr?.on('data', (chunk) => {
        stderr += chunk
      })
    }
    child.once('error', reject)
    child.once('close', (code, signal) => {
      resolve({ code: code ?? 1, signal: signal ?? null, stdout, stderr })
    })
  })
}

/**
 * Whether `npm_execpath` names pnpm's own JavaScript CLI entry, which can be run
 * through Node. Under `npm run` the same variable names npm-cli.js, and a
 * standalone pnpm may be a native binary; neither is a pnpm JavaScript entry.
 *
 * @param {string | undefined} execPath
 */
export function isPnpmJsEntry(execPath) {
  if (typeof execPath !== 'string' || !path.isAbsolute(execPath)) return false
  if (!/\.(?:c|m)?js$/i.test(execPath)) return false
  try {
    if (!existsSync(execPath) || !statSync(execPath).isFile()) return false
  } catch {
    return false
  }
  const name = path.basename(execPath).toLowerCase()
  return /^pnpm(?:-cli)?\.(?:c|m)?js$/.test(name)
}

/**
 * How to launch pnpm. Under `pnpm run` npm_execpath points at pnpm's own JS
 * entry; when a script is started directly with `node`, through `npm run`, or
 * with a standalone pnpm executable, fall back to PATH and the Windows `.cmd`
 * wrapper.
 *
 * @param {readonly string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [options]
 */
export function pnpmInvocation(args, options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const execPath = env.npm_execpath
  if (isPnpmJsEntry(execPath)) {
    return { command: process.execPath, args: [execPath, ...args], spawnOptions: {} }
  }
  const pnpm = findOnPath('pnpm', env, platform)
  if (!pnpm) {
    throw new Error('pnpm executable not found; run this script through pnpm or add pnpm to PATH')
  }
  return invocationFor(pnpm, args, { env, platform })
}

/**
 * How to launch the workspace's vitest binary through Node, bypassing the
 * `.cmd` shim on Windows.
 *
 * @param {readonly string[]} args
 */
export function vitestInvocation(args) {
  const require = createRequire(import.meta.url)
  const manifest = require('vitest/package.json')
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.vitest
  if (!bin) throw new Error('vitest/package.json does not declare its vitest binary')
  const entry = path.resolve(path.dirname(require.resolve('vitest/package.json')), bin)
  return { command: process.execPath, args: [entry, ...args], spawnOptions: {} }
}

/**
 * How to launch the dsh CLI. An explicit `--dsh-bin` may be an absolute path
 * with spaces; a Windows `.cmd`/`.bat` shim is invoked through cmd.exe.
 *
 * @param {readonly string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, dshBin?: string }} [options]
 */
export function dshInvocation(args, options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  let executable
  if (options.dshBin) {
    executable = path.resolve(options.dshBin)
    if (!existsSync(executable) || !statSync(executable).isFile()) {
      throw new Error(`dsh executable not found: ${executable}`)
    }
  } else {
    executable = findOnPath('dsh', env, platform)
    if (!executable) {
      throw new Error('dsh executable not found on PATH; install DSH or pass --dsh-bin <path>')
    }
  }
  return invocationFor(executable, args, { env, platform })
}

/** @param {{ command: string, args: string[], spawnOptions?: { windowsVerbatimArguments?: boolean } }} invocation @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean }} [options] */
function runInvocation(invocation, options = {}) {
  return runProcess(invocation.command, invocation.args, {
    ...options,
    spawnOptions: invocation.spawnOptions,
  })
}

/** @param {readonly string[]} args @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean }} [options] */
export async function runPnpm(args, options = {}) {
  return runInvocation(pnpmInvocation(args, options), options)
}

/** @param {readonly string[]} args @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean }} [options] */
export async function runVitest(args, options = {}) {
  return runInvocation(vitestInvocation(args), options)
}

/** @param {readonly string[]} args @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean, dshBin?: string }} [options] */
export async function runDsh(args, options = {}) {
  return runInvocation(dshInvocation(args, options), options)
}
