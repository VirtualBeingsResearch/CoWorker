import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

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
}

async function allocatePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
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

async function waitForChromaHeartbeat(
  baseUrl: string,
  proc: ChildProcess,
  stderrChunks: string[],
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Managed Chroma exited early (code=${proc.exitCode}):\n${stderrChunks.join('')}`,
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
    `Timed out waiting for managed Chroma at ${baseUrl} after ${timeoutMs}ms:\n${stderrChunks.join('')}`,
  )
}

/**
 * Supervises a local Chroma HTTP server child process spawned by the TS runtime
 * so users choosing `MEMORY__STORE=chroma` without an external `COWORKER_CHROMA_URL`
 * get a single-command zero-orphan experience.
 */
export class ManagedChromaProcess {
  private proc: ChildProcess | null = null
  private boundUrl = ''

  constructor(private readonly options: ManagedChromaOptions) {}

  get url(): string {
    return this.boundUrl
  }

  get isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null
  }

  async start(): Promise<string> {
    if (this.isRunning && this.boundUrl) return this.boundUrl

    const host = this.options.host ?? '127.0.0.1'
    const port = this.options.port ?? (await allocatePort(host))
    const dataPath = path.resolve(this.options.dataPath)
    mkdirSync(dataPath, { recursive: true })

    const explicitCmd = this.options.command ?? process.env['COWORKER_CHROMA_BIN']?.trim()
    const venvChromaCandidates = [
      path.resolve('.venv/bin/chroma'),
      path.resolve('.venv/Scripts/chroma.exe'),
      '/opt/venv/bin/chroma',
    ]
    const venvCmd = venvChromaCandidates.find((candidate) => existsSync(candidate)) ?? null
    const command = explicitCmd || whichBinary('chroma') || venvCmd
    if (!command) {
      throw new Error(
        'Cannot auto-start Chroma: `chroma` CLI was not found on PATH (and COWORKER_CHROMA_BIN is unset). ' +
          'When running locally with MEMORY__BACKEND=mem0, install chromadb (`uv tool install chromadb` or `pip install chromadb`), ' +
          'set COWORKER_CHROMA_URL to an external Chroma server, or set MEMORY__BACKEND=file.',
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
      String(port),
    ]

    const proc = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc = proc

    const stderrChunks: string[] = []
    proc.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')))

    const baseUrl = `http://${host}:${port}`
    try {
      await waitForChromaHeartbeat(
        baseUrl,
        proc,
        stderrChunks,
        this.options.startupTimeoutMs ?? 15_000,
      )
    } catch (err) {
      killTree(proc.pid)
      this.proc = null
      throw err
    }

    this.boundUrl = baseUrl
    return baseUrl
  }

  async stop(): Promise<void> {
    const proc = this.proc
    this.proc = null
    this.boundUrl = ''
    if (!proc || proc.exitCode !== null) return
    killTree(proc.pid)
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 1000)
      t.unref()
      proc.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
    })
  }
}
