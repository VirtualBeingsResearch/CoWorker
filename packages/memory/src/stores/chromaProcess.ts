import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { projectVenvRoots, venvScriptsDir } from '../venv.js'

export interface ManagedChromaOptions {
  /** Directory where Chroma persists its SQLite + HNSW index files. */
  dataPath: string
  /** Optional fixed port; defaults to an automatically allocated ephemeral port. */
  port?: number
  /** Host to bind (default `127.0.0.1`). */
  host?: string
  /** Explicit executable override (defaults to `COWORKER_CHROMA_BIN` or `chroma` on PATH). */
  command?: string
  /** Extra args placed before `run` (for testing or custom wrappers like `uv run chroma`). */
  commandPrefixArgs?: string[]
  /** Max time to wait for heartbeat (default 15_000ms). */
  startupTimeoutMs?: number
  /** Reports server exits and restart attempts. */
  onStatus?: (status: ManagedChromaStatus) => void
}

export type ManagedChromaStatus =
  { state: 'restarting'; attempt: number; reason: string } | { state: 'stopped'; reason: string }

async function allocatePort(host: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, host, () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        reject(new Error('Failed to allocate ephemeral port for Chroma'))
        return
      }
      const { port } = addr
      srv.close(() => resolve(port))
    })
  })
}

function whichBinary(name: string): string | null {
  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which'
    const out = execFileSync(finder, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean)
    return first ?? null
  } catch {
    return null
  }
}

function killTree(pid: number | undefined): void {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {
      // already exited
    }
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // already exited
  }
}

/**
 * Locates the `chroma` executable without starting anything. Returns the
 * command, or the reason it cannot be found so callers can report it.
 *
 * The project's pinned CLI is preferred over whatever `chroma` the PATH holds:
 * the documented install is the workspace's `.venv`, and a global one may be a
 * different version. That venv is found from the workspace setting or the
 * checkout above the working directory, so a process started outside the
 * repository still uses it.
 */
export function resolveChromaCommand(
  options: Pick<ManagedChromaOptions, 'command'>,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  platform: NodeJS.Platform = process.platform,
): { command: string } | { error: string } {
  const explicitCmd = options.command ?? env['COWORKER_CHROMA_BIN']?.trim()
  if (explicitCmd) return { command: explicitCmd }
  const executable = platform === 'win32' ? 'chroma.exe' : 'chroma'
  const venvCmd =
    projectVenvRoots({ cwd, env })
      .map((root) => path.join(root, '.venv', venvScriptsDir(platform), executable))
      .find((candidate) => existsSync(candidate)) ?? null
  const containerCmd = existsSync('/opt/venv/bin/chroma') ? '/opt/venv/bin/chroma' : null
  const command = venvCmd || whichBinary('chroma') || containerCmd
  if (!command) {
    return {
      error:
        'Cannot auto-start Chroma: `chroma` CLI was not found on PATH (and COWORKER_CHROMA_BIN is unset).',
    }
  }
  return { command }
}

async function waitForChromaHeartbeat(
  baseUrl: string,
  proc: ChildProcess,
  outputTail: string[],
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Managed Chroma exited early (code=${proc.exitCode}):\n${outputTail.join('')}`,
      )
    }
    for (const endpoint of ['/api/v2/heartbeat', '/api/v1/heartbeat']) {
      try {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          signal: AbortSignal.timeout(1000),
        })
        if (res.ok) return
      } catch {
        // not listening yet
      }
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(
    `Timed out waiting for managed Chroma at ${baseUrl} after ${timeoutMs}ms:\n${outputTail.join('')}`,
  )
}

const MAX_RESTARTS = 3
const RESTART_BASE_DELAY_MS = 1_000
const OUTPUT_TAIL_CHARS = 8_192

/**
 * Supervises a local Chroma HTTP server child process spawned by the TS runtime
 * so users choosing the Chroma store without an external `COWORKER_CHROMA_URL`
 * get a single-command zero-orphan experience.
 *
 * The server keeps the port it was first started on, so a restart after an
 * unexpected exit is transparent to clients holding the earlier URL.
 */
export class ManagedChromaProcess {
  private proc: ChildProcess | null = null
  private boundUrl = ''
  private port: number | null = null
  private stopped = false
  private restarts = 0
  private outputTail = ''
  private exitHookInstalled = false

  constructor(private readonly options: ManagedChromaOptions) {}

  get url(): string {
    return this.boundUrl
  }

  get isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null
  }

  /** Read-only check used by `--check`; never spawns the server. */
  describeAvailability(): string | null {
    const resolved = resolveChromaCommand(this.options)
    return 'error' in resolved ? resolved.error : null
  }

  /**
   * Proves the resolved CLI can actually execute by asking it to describe the
   * command Coworker starts it with. A `chroma` on PATH can still be a broken
   * console script (missing interpreter or package), and only running it shows
   * that; the subcommand itself is never started. Returns the failure detail,
   * or null when the CLI runs.
   */
  async probeAvailability(): Promise<string | null> {
    const resolved = resolveChromaCommand(this.options)
    if ('error' in resolved) return resolved.error
    const args = [...(this.options.commandPrefixArgs ?? []), 'run', '--help']
    return await new Promise<string | null>((resolve) => {
      execFile(
        resolved.command,
        args,
        { timeout: 5_000, windowsHide: true, maxBuffer: 64 * 1024 },
        (err, _stdout, stderr) => {
          if (!err) {
            resolve(null)
            return
          }
          const detail =
            String(stderr ?? '')
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .at(-1) ?? err.message
          resolve(detail)
        },
      )
    })
  }

  async start(): Promise<string> {
    if (this.isRunning && this.boundUrl) return this.boundUrl

    const host = this.options.host ?? '127.0.0.1'
    this.port = this.options.port ?? this.port ?? (await allocatePort(host))
    const dataPath = path.resolve(this.options.dataPath)
    mkdirSync(dataPath, { recursive: true })

    const resolved = resolveChromaCommand(this.options)
    if ('error' in resolved) {
      throw new Error(
        `${resolved.error} When running locally with MEMORY__BACKEND=mem0, install chromadb (\`uv tool install chromadb\` or \`pip install chromadb\`), set COWORKER_CHROMA_URL to an external Chroma server, or set MEMORY__BACKEND=file.`,
      )
    }

    const args = [
      ...(this.options.commandPrefixArgs ?? []),
      'run',
      '--path',
      dataPath,
      '--host',
      host,
      '--port',
      String(this.port),
    ]

    this.stopped = false
    const proc = spawn(resolved.command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc = proc
    this.outputTail = ''

    // Both pipes are drained: an unread pipe would block the server once its
    // buffer fills. A bounded tail is kept for startup diagnostics.
    const startupOutput: string[] = []
    const collect = (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      startupOutput.push(text)
      this.outputTail = (this.outputTail + text).slice(-OUTPUT_TAIL_CHARS)
    }
    proc.stdout?.on('data', collect)
    proc.stderr?.on('data', collect)
    // A crash of this process must not leave the server behind as an orphan.
    if (!this.exitHookInstalled) {
      this.exitHookInstalled = true
      process.once('exit', this.killChild)
    }

    const baseUrl = `http://${host}:${this.port}`
    try {
      await waitForChromaHeartbeat(
        baseUrl,
        proc,
        startupOutput,
        this.options.startupTimeoutMs ?? 15_000,
      )
    } catch (err) {
      this.killChild()
      this.proc = null
      throw err
    }

    proc.on('exit', (code) => this.handleExit(code))
    this.boundUrl = baseUrl
    this.restarts = 0
    return baseUrl
  }

  private readonly killChild = (): void => {
    const proc = this.proc
    if (proc && proc.exitCode === null) killTree(proc.pid)
  }

  private handleExit(code: number | null): void {
    const proc = this.proc
    if (!proc) return
    const wasCurrent = true
    this.proc = null
    if (this.stopped || !wasCurrent) return
    const reason = `code=${code ?? 'signal'} ${this.lastOutputLine()}`.trim()
    if (this.restarts >= MAX_RESTARTS) {
      this.options.onStatus?.({ state: 'stopped', reason: `gave up after exit (${reason})` })
      return
    }
    const attempt = this.restarts + 1
    this.restarts = attempt
    this.options.onStatus?.({ state: 'restarting', attempt, reason })
    const delay = RESTART_BASE_DELAY_MS * 2 ** (attempt - 1)
    setTimeout(() => {
      if (this.stopped) return
      this.start().catch((err: unknown) => {
        this.options.onStatus?.({
          state: 'stopped',
          reason: err instanceof Error ? err.message : String(err),
        })
      })
    }, delay).unref?.()
  }

  private lastOutputLine(): string {
    return this.outputTail.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? ''
  }

  async stop(): Promise<void> {
    this.stopped = true
    const proc = this.proc
    this.proc = null
    this.boundUrl = ''
    if (this.exitHookInstalled) {
      this.exitHookInstalled = false
      process.removeListener('exit', this.killChild)
    }
    if (!proc || proc.exitCode !== null) return
    return await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 1000)
      t.unref()
      proc.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
      killTree(proc.pid)
    })
  }
}
