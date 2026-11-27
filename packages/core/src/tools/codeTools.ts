import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Tool } from './registry.js'

export type CodeJobStatus = 'running' | 'done' | 'killed' | 'timed_out'

export interface CodeJobSnapshot {
  job_id: string
  language: 'node' | 'shell' | 'python'
  status: CodeJobStatus
  exit_code: number | null
  stdout: string
  stderr: string
}

interface InternalJob {
  id: string
  language: 'node' | 'shell' | 'python'
  status: CodeJobStatus
  exitCode: number | null
  stdout: string
  stderr: string
  proc: ChildProcess
  donePromise: Promise<void>
  timer: NodeJS.Timeout | null
}

function killProcessTree(pid: number | undefined): void {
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

export class CodeJobRunner {
  private readonly jobs = new Map<string, InternalJob>()
  private _hardTimeoutMs: number

  constructor(options: { hardTimeoutMs?: number } = {}) {
    this._hardTimeoutMs =
      typeof options.hardTimeoutMs === 'number' &&
      Number.isFinite(options.hardTimeoutMs) &&
      options.hardTimeoutMs >= 1000
        ? Math.trunc(options.hardTimeoutMs)
        : 300_000
  }

  get hardTimeoutMs(): number {
    return this._hardTimeoutMs
  }

  setHardTimeoutMs(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 1000) {
      this._hardTimeoutMs = Math.trunc(ms)
    }
  }

  start(options: {
    language: 'node' | 'shell' | 'python'
    code: string
    cwd?: string
    timeoutMs?: number
  }): string {
    const id = randomBytes(4).toString('hex')
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30_000, 500), this._hardTimeoutMs)

    let proc: ChildProcess
    if (options.language === 'node') {
      proc = spawn(process.execPath, ['-e', options.code], {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } else if (options.language === 'python') {
      const py =
        process.env['PYTHON_EXECUTABLE'] || (process.platform === 'win32' ? 'python' : 'python3')
      proc = spawn(py, ['-c', options.code], {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } else {
      proc = spawn(options.code, {
        cwd: options.cwd,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    }

    let resolveDone!: () => void
    const donePromise = new Promise<void>((r) => {
      resolveDone = r
    })

    const job: InternalJob = {
      id,
      language: options.language,
      status: 'running',
      exitCode: null,
      stdout: '',
      stderr: '',
      proc,
      donePromise,
      timer: null,
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      job.stdout += chunk.toString('utf8')
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      job.stderr += chunk.toString('utf8')
    })
    proc.on('close', (code) => {
      if (job.timer) clearTimeout(job.timer)
      job.timer = null
      job.exitCode = code
      if (job.status === 'running') job.status = 'done'
      resolveDone()
    })
    proc.on('error', (err) => {
      if (job.timer) clearTimeout(job.timer)
      job.timer = null
      job.stderr += err.message
      if (job.status === 'running') job.status = 'done'
      resolveDone()
    })

    job.timer = setTimeout(() => {
      if (job.status === 'running') {
        job.status = 'timed_out'
        killProcessTree(proc.pid)
      }
    }, timeoutMs)
    job.timer.unref()

    this.jobs.set(id, job)
    return id
  }

  async waitFor(
    id: string,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<CodeJobSnapshot | null> {
    const job = this.jobs.get(id)
    if (!job) return null
    if (job.status === 'running' && maxWaitMs > 0) {
      await Promise.race([
        job.donePromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, maxWaitMs)
          t.unref()
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t)
              resolve()
            },
            { once: true },
          )
        }),
      ])
    }
    return this.snapshot(id)
  }

  snapshot(id: string): CodeJobSnapshot | null {
    const job = this.jobs.get(id)
    if (!job) return null
    return {
      job_id: job.id,
      language: job.language,
      status: job.status,
      exit_code: job.exitCode,
      stdout: job.stdout,
      stderr: job.stderr,
    }
  }

  kill(id: string): boolean {
    const job = this.jobs.get(id)
    if (!job) return false
    if (job.status === 'running') {
      job.status = 'killed'
      if (job.timer) clearTimeout(job.timer)
      job.timer = null
      killProcessTree(job.proc.pid)
    }
    return true
  }

  killAll(): void {
    for (const id of this.jobs.keys()) {
      this.kill(id)
    }
  }
}

export function createCodeTools(runner: CodeJobRunner, defaultCwd?: string): Tool[] {
  const executeCode: Tool = {
    definition: {
      name: 'execute_code',
      description: 'Execute a short command or script (node, shell, or python).',
      parameters: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: ['node', 'shell', 'python'], default: 'node' },
          code: { type: 'string' },
          timeout_seconds: { type: 'number', default: 30 },
        },
        required: ['code'],
      },
    },
    async execute(args, ctx) {
      const langRaw = String(args['language'] ?? 'node')
      const language = langRaw === 'shell' || langRaw === 'python' ? langRaw : 'node'
      const code = String(args['code'] ?? '')
      const timeoutMs =
        (typeof args['timeout_seconds'] === 'number' ? args['timeout_seconds'] : 30) * 1000
      const id = runner.start({ language, code, cwd: defaultCwd, timeoutMs })
      const snap = await runner.waitFor(id, 2_000, ctx.signal)
      return JSON.stringify(snap)
    },
  }

  const getCodeResult: Tool = {
    definition: {
      name: 'get_code_result',
      description: 'Inspect status and output of a background code job.',
      parameters: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
      },
    },
    async execute(args) {
      const snap = runner.snapshot(String(args['job_id'] ?? ''))
      if (!snap) throw new Error('Unknown job_id')
      return JSON.stringify(snap)
    },
  }

  const killCodeJob: Tool = {
    definition: {
      name: 'kill_code_job',
      description: 'Terminate a running background code job.',
      parameters: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
      },
    },
    async execute(args) {
      const ok = runner.kill(String(args['job_id'] ?? ''))
      return ok ? 'killed' : 'not_found'
    },
  }

  return [executeCode, getCodeResult, killCodeJob]
}
