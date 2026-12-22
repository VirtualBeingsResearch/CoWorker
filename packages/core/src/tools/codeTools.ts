import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { SupportedLocale } from '@coworker/contracts'
import { currentLocale, tr, withLocale } from '@coworker/i18n'
import { resolvePython } from '@coworker/memory'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { getLogger } from '../logger.js'
import { PAGE_CHAR_LIMIT, PAGE_CHAR_MAX, paginateText } from './paginate.js'
import type { Tool } from './registry.js'

const log = getLogger('core.tools.code')

export type CodeJobStatus = 'running' | 'done' | 'killed' | 'timed_out'

export interface CodeJobSnapshot {
  job_id: string
  language: 'node' | 'shell' | 'python'
  status: CodeJobStatus
  exit_code: number | null
  stdout: string
  stderr: string
}

/** Called once when a background job reaches `done`, `killed`, or `timed_out`. */
export type CodeJobFinishedListener = (snapshot: CodeJobSnapshot) => void

type CodeLanguage = CodeJobSnapshot['language']

interface InternalJob {
  id: string
  language: CodeLanguage
  status: CodeJobStatus
  exitCode: number | null
  stdout: string
  stderr: string
  /** Set when the process could not be started at all (for example python is missing). */
  spawnFailed: boolean
  proc: ChildProcess
  donePromise: Promise<void>
  timer: NodeJS.Timeout | null
  startedAt: number
  endedAt: number | null
  /** The terminal notification has been delivered to `onJobFinished` listeners. */
  notifiedFinished: boolean
}

export interface CodeJobRunnerOptions {
  hardTimeoutMs?: number
  /**
   * Project root whose virtual environment provides the Python interpreter, as
   * in `resolvePython`; the working directory when omitted.
   */
  pythonCwd?: string
  /** How long a finished job stays queryable (Python keeps them for 30 minutes). */
  jobTtlMs?: number
  /** How often finished jobs are swept for expiry. */
  cleanupIntervalMs?: number
}

const STDERR_SEPARATOR = '\n[stderr]\n'
const QUICK_WAIT_MS = 2_000

/**
 * Makes Python write UTF-8 on its pipes. Left alone it uses the system
 * encoding there, which is not UTF-8 on a Chinese Windows.
 */
export const UTF8_ENV = { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }

// The PowerShell parts below follow the `powershell` tool of the pi coding
// agent (MIT), https://github.com/earendil-works/pi.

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

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback
}

function intArg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return undefined
}

/** The job's output as one text, stderr kept apart from stdout like Python's `_run_job`. */
function jobOutput(snapshot: CodeJobSnapshot): string {
  return snapshot.stderr
    ? `${snapshot.stdout}${STDERR_SEPARATOR}${snapshot.stderr}`
    : snapshot.stdout
}

function displayOutput(snapshot: CodeJobSnapshot): string {
  return jobOutput(snapshot) || tr('tool_result.code.no_output')
}

/** The first `name` found in a directory of the PATH. */
function findOnPath(name: string): string | undefined {
  const directories = (process.env['PATH'] ?? '').split(path.delimiter)
  return directories
    .filter(Boolean)
    .map((directory) => path.join(directory, name))
    .find((file) => existsSync(file))
}

/** PowerShell 7 where it is installed, otherwise Windows PowerShell. */
function findPowerShell(): string {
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

/**
 * Starts a shell command as `shell: true` would, with Python writing UTF-8.
 * On Windows the shell is PowerShell. Shared with `CommandProbeTriggerSource`
 * so probes and `execute_code` agree on encoding and process behavior.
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

export class CodeJobRunner {
  private readonly jobs = new Map<string, InternalJob>()
  private readonly finishedListeners = new Set<CodeJobFinishedListener>()
  private sweepTimer: NodeJS.Timeout | null = null
  private _hardTimeoutMs: number
  private readonly jobTtlMs: number
  private readonly cleanupIntervalMs: number
  private readonly pythonCwd: string | undefined

  constructor(options: CodeJobRunnerOptions = {}) {
    this._hardTimeoutMs = nonNegativeInt(options.hardTimeoutMs, 300_000)
    this.jobTtlMs = nonNegativeInt(options.jobTtlMs, 1_800_000)
    this.cleanupIntervalMs = Math.max(1, nonNegativeInt(options.cleanupIntervalMs, 60_000))
    this.pythonCwd = options.pythonCwd
  }

  get hardTimeoutMs(): number {
    return this._hardTimeoutMs
  }

  /** Interpreter Python jobs run with, chosen as in `resolvePython`. */
  get python(): string {
    return resolvePython({ cwd: this.pythonCwd })
  }

  setHardTimeoutMs(ms: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 1000) {
      this._hardTimeoutMs = Math.trunc(ms)
    }
  }

  start(options: {
    language: CodeLanguage
    code: string
    cwd?: string
    timeoutMs?: number
  }): string {
    const id = randomBytes(4).toString('hex')
    // Without an explicit timeout the job may run until the hard timeout.
    const timeoutMs = Math.min(
      Math.max(options.timeoutMs ?? this._hardTimeoutMs, 500),
      this._hardTimeoutMs,
    )

    let proc: ChildProcess
    if (options.language === 'node') {
      proc = spawn(process.execPath, ['-e', options.code], {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } else if (options.language === 'python') {
      proc = spawn(this.python, ['-c', options.code], {
        cwd: options.cwd,
        env: { ...process.env, ...UTF8_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } else {
      proc = spawnShell(options.code, {
        cwd: options.cwd,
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
      spawnFailed: false,
      proc,
      donePromise,
      timer: null,
      startedAt: Date.now(),
      endedAt: null,
      notifiedFinished: false,
    }

    const finish = (): void => {
      if (job.timer) clearTimeout(job.timer)
      job.timer = null
      job.endedAt = Date.now()
      this.notifyJobFinished(job)
      resolveDone()
      this.ensureSweep()
    }

    // Decoding each chunk on its own would turn a character split between two
    // chunks into replacement characters.
    proc.stdout?.setEncoding('utf8')
    proc.stderr?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      job.stdout += chunk
    })
    proc.stderr?.on('data', (chunk: string) => {
      job.stderr += chunk
    })
    proc.on('close', (code) => {
      job.exitCode = code
      // A job that was killed or timed out keeps that status.
      if (job.status === 'running') job.status = 'done'
      finish()
    })
    proc.on('error', (err) => {
      job.stderr += err.message
      job.spawnFailed = true
      if (job.status === 'running') job.status = 'done'
      finish()
    })

    job.timer = setTimeout(() => {
      if (job.status === 'running') {
        job.status = 'timed_out'
        this.notifyJobFinished(job)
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

  /**
   * Resolves when the job has finished, immediately so when it already has; a
   * running job resolves early, as still running, when `signal` aborts.
   */
  whenDone(id: string, signal?: AbortSignal): Promise<CodeJobSnapshot | null> {
    const job = this.jobs.get(id)
    if (!job) return Promise.resolve(null)
    if (job.status !== 'running') return job.donePromise.then(() => this.snapshot(id))
    if (signal?.aborted) return Promise.resolve(this.snapshot(id))
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', finish)
        resolve(this.snapshot(id))
      }
      signal?.addEventListener('abort', finish, { once: true })
      void job.donePromise.then(finish)
    })
  }

  isFinished(id: string): boolean {
    const job = this.jobs.get(id)
    return job !== undefined && job.endedAt !== null
  }

  /** Seconds the job has run so far, or ran in total once it has finished. */
  elapsedSeconds(id: string, now = Date.now()): number {
    const job = this.jobs.get(id)
    if (!job) return 0
    return Math.max(0, ((job.endedAt ?? now) - job.startedAt) / 1000)
  }

  snapshot(id: string): CodeJobSnapshot | null {
    const job = this.jobs.get(id)
    if (!job) return null
    return this.snapshotOf(job)
  }

  private snapshotOf(job: InternalJob): CodeJobSnapshot {
    return {
      job_id: job.id,
      language: job.language,
      status: job.status,
      exit_code: job.exitCode,
      stdout: job.stdout,
      stderr: job.stderr,
    }
  }

  /**
   * Follows jobs reaching `done`, `killed`, or `timed_out`. The listener is
   * called exactly once per job and a listener fault never affects the job.
   */
  onJobFinished(listener: CodeJobFinishedListener): () => void {
    this.finishedListeners.add(listener)
    return () => {
      this.finishedListeners.delete(listener)
    }
  }

  private notifyJobFinished(job: InternalJob): void {
    if (job.notifiedFinished || job.status === 'running') return
    job.notifiedFinished = true
    const snapshot = this.snapshotOf(job)
    for (const listener of [...this.finishedListeners]) {
      try {
        listener(snapshot)
      } catch (err) {
        log.warn(`Code job finished listener failed for ${job.id}:`, err)
      }
    }
  }

  /** Whether the job's process could not be started, which makes its result an error. */
  hasSpawnFailed(id: string): boolean {
    return this.jobs.get(id)?.spawnFailed === true
  }

  /**
   * Drops finished jobs older than the TTL and returns how many finished jobs
   * are still kept.
   */
  purgeExpired(now = Date.now()): number {
    for (const [id, job] of this.jobs) {
      if (job.endedAt !== null && now - job.endedAt > this.jobTtlMs) {
        this.jobs.delete(id)
      }
    }
    let kept = 0
    for (const job of this.jobs.values()) {
      if (job.endedAt !== null) kept += 1
    }
    return kept
  }

  /** Runs the expiry sweep while finished jobs exist and stops it once none remain. */
  private ensureSweep(): void {
    if (this.sweepTimer) return
    const timer = setInterval(() => {
      if (this.purgeExpired() === 0) {
        clearInterval(timer)
        this.sweepTimer = null
      }
    }, this.cleanupIntervalMs)
    timer.unref?.()
    this.sweepTimer = timer
  }

  kill(id: string): boolean {
    const job = this.jobs.get(id)
    if (!job) return false
    if (job.status === 'running') {
      job.status = 'killed'
      this.notifyJobFinished(job)
      if (job.timer) clearTimeout(job.timer)
      job.timer = null
      killProcessTree(job.proc.pid)
    }
    return true
  }

  killAll(): void {
    for (const id of [...this.jobs.keys()]) {
      this.kill(id)
    }
  }
}

export interface CodeToolsOptions {
  /** Where long-running jobs report their completion as a `code_job` event. */
  inbox?: InboxWatcher | null
  /** How long `execute_code` waits for a quick job before handing back a job id. */
  quickWaitMs?: number
  /**
   * Lets `block=true` wait for the job to end instead. Offered to bubbles,
   * which have no inbox to report a late result; the main loop ignores `block`.
   */
  allowBlock?: boolean
}

function environmentTag(language: CodeLanguage, python: string): string {
  if (language === 'node') return `node=${process.execPath}`
  if (language === 'python') return `python=${python}`
  const shell = process.platform === 'win32' ? findPowerShell() : process.env['SHELL'] || 'sh'
  return `shell=${shell}`
}

/** Page size for directly returned output; an explicit `0` asks for the hard maximum. */
function outputPageLimit(value: unknown): number {
  const requested = intArg(value) ?? PAGE_CHAR_LIMIT
  return requested > 0 ? Math.min(requested, PAGE_CHAR_MAX) : PAGE_CHAR_MAX
}

/**
 * `execute_code`, `get_code_result` and `kill_code_job` aligned with Python's
 * `tools/code_tools.py`. The default language stays `node` (a deliberate
 * difference from Python's `python`).
 *
 * A job that finishes within the quick wait returns its snapshot as JSON, with
 * `stdout`/`stderr` cut to `output_limit` characters of combined output and a
 * `notice` telling how to read on. Longer jobs return a job id and, when an
 * `inbox` is wired in, report their completion as a `code_job` event. With
 * `allowBlock` a call passing `block=true` waits for the job instead, as Python's
 * bubble scope does: a bubble has no inbox, so a late result could only be
 * polled for.
 */
export function createCodeTools(
  runner: CodeJobRunner,
  defaultCwd?: string,
  options: CodeToolsOptions = {},
): Tool[] {
  const inbox = options.inbox ?? null
  const quickWaitMs = options.quickWaitMs ?? QUICK_WAIT_MS
  const allowBlock = options.allowBlock ?? false
  const baseCwd = path.resolve(defaultCwd ?? process.cwd())
  /** Jobs whose completion notice is waiting in the inbox, mapped to the event id. */
  const delivered = new Map<string, string>()
  /** Jobs that finished but should no longer be announced (result already read). */
  const muted = new Set<string>()

  const outputLimit = (args: Record<string, unknown>): number =>
    outputPageLimit(args['output_limit'])

  /** Splits a paginated page into its one-line notice and the text that follows. */
  const splitPage = (page: string): [notice: string, text: string] => {
    const lineBreak = page.indexOf('\n')
    return lineBreak === -1 ? [page, ''] : [page.slice(0, lineBreak), page.slice(lineBreak + 1)]
  }

  /** The shown part of a combined-output page, split back into stdout and stderr. */
  const shownStreams = (
    snapshot: CodeJobSnapshot,
    shown: string,
  ): { stdout: string; stderr: string } => {
    if (shown.length <= snapshot.stdout.length) return { stdout: shown, stderr: '' }
    return {
      stdout: snapshot.stdout,
      stderr: shown.slice(snapshot.stdout.length + STDERR_SEPARATOR.length),
    }
  }

  const announceCompletion = (id: string, outputLimitChars: number, locale: SupportedLocale) => {
    void runner.whenDone(id).then((snapshot) => {
      if (!snapshot || muted.has(id)) return
      // The notice is composed in the locale of the call that started the job.
      withLocale(locale, () => {
        const lines = [
          tr('tool_result.code.completed', {
            id,
            status: snapshot.status,
            elapsed: runner.elapsedSeconds(id).toFixed(1),
          }),
        ]
        const output = displayOutput(snapshot)
        let preview = output
        if (output.length > outputLimitChars) {
          const page = paginateText(
            output,
            0,
            outputLimitChars,
            tr('tool_result.code.more', { id, offset: '{offset}' }),
          )
          const [notice, text] = splitPage(page)
          lines.push(tr('tool_result.code.truncated', { notice }))
          preview = text
        }
        lines.push(preview)
        const eventId = inbox?.push({
          participant_id: 'code_job',
          content: lines.join('\n'),
          source: 'code_job',
        })
        if (eventId) delivered.set(id, eventId)
      })
    })
  }

  const executeCode: Tool = {
    definition: {
      name: 'execute_code',
      description: 'Execute a short command or script (node, shell, or python).',
      parameters: {
        type: 'object',
        properties: {
          language: { type: 'string', enum: ['node', 'shell', 'python'], default: 'node' },
          code: { type: 'string' },
          timeout_seconds: { type: 'number' },
          cwd: { type: 'string' },
          output_limit: { type: 'integer', default: PAGE_CHAR_LIMIT },
          block: {
            type: 'boolean',
            description:
              'Wait for the job to end instead of returning a job id after the quick wait. Only takes effect in a bubble; the main thread ignores it.',
          },
        },
        required: ['code'],
      },
    },
    async execute(args, ctx) {
      const langRaw = String(args['language'] ?? 'node')
      const language: CodeLanguage = langRaw === 'shell' || langRaw === 'python' ? langRaw : 'node'
      const code = String(args['code'] ?? '')
      const cwdArg = typeof args['cwd'] === 'string' ? args['cwd'].trim() : ''
      const cwd = cwdArg ? path.resolve(baseCwd, cwdArg) : baseCwd
      if (cwdArg && !existsSync(cwd)) {
        throw new Error(tr('tool_result.code.missing_cwd', { path: cwdArg }))
      }
      // `timeout` is accepted as an alias of `timeout_seconds`; omitted means the hard timeout.
      const timeoutSeconds = intArg(
        args['timeout_seconds'] !== undefined ? args['timeout_seconds'] : args['timeout'],
      )
      const timeoutMs =
        timeoutSeconds !== undefined && timeoutSeconds > 0 ? timeoutSeconds * 1000 : undefined
      const limit = outputLimit(args)

      const id = runner.start({ language, code, cwd, timeoutMs })
      // `block` waits for the job to end on its own; the job's timeout bounds the wait.
      const block = allowBlock && args['block'] === true
      const snapshot = block
        ? await runner.whenDone(id, ctx.signal)
        : await runner.waitFor(id, quickWaitMs, ctx.signal)
      if (!snapshot) throw new Error(tr('tool_result.code.missing', { id }))

      if (snapshot.status === 'running') {
        const effectiveTimeout = Math.floor(
          Math.min(timeoutMs ?? runner.hardTimeoutMs, runner.hardTimeoutMs) / 1000,
        )
        const fields = {
          id,
          timeout: effectiveTimeout,
          cwd,
          environment: environmentTag(language, runner.python),
        }
        if (inbox) announceCompletion(id, limit, currentLocale())
        return inbox
          ? tr('tool_result.code.running', fields)
          : tr('tool_result.code.running_no_notify', fields)
      }

      const isError = snapshot.status === 'timed_out' || runner.hasSpawnFailed(id)
      const output = displayOutput(snapshot)
      if (output.length <= limit) {
        if (!isError) return JSON.stringify(snapshot)
        return { content: JSON.stringify(snapshot), is_error: true }
      }

      // Too much to return in full: show the first page and say how to continue.
      const page = paginateText(
        output,
        0,
        limit,
        tr('tool_result.code.next', { id, offset: '{offset}' }),
      )
      const [notice, shown] = splitPage(page)
      const result = {
        job_id: snapshot.job_id,
        language: snapshot.language,
        status: snapshot.status,
        exit_code: snapshot.exit_code,
        ...shownStreams(snapshot, shown),
        truncated: true,
        notice,
      }
      return { content: JSON.stringify(result), is_error: isError }
    },
  }

  const getCodeResult: Tool = {
    definition: {
      name: 'get_code_result',
      description: 'Inspect status and output of a background code job.',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          offset: { type: 'integer', default: 0 },
          limit: { type: 'integer' },
        },
        required: ['job_id'],
      },
    },
    async execute(args) {
      const id = String(args['job_id'] ?? '').trim()
      const snapshot = runner.snapshot(id)
      if (!snapshot) {
        // The job expired or never existed; forget any bookkeeping about it.
        muted.delete(id)
        delivered.delete(id)
        return { content: tr('tool_result.code.missing', { id }), is_error: true }
      }

      // A finished job's result is read here, so its queued completion notice is redundant.
      // A running job keeps its notice: polling must not silence the announcement.
      if (snapshot.status !== 'running') {
        muted.add(id)
        const eventId = delivered.get(id)
        if (eventId) {
          delivered.delete(id)
          inbox?.cancel(eventId)
        }
      }

      const statusLine = `[${snapshot.status}] elapsed=${runner.elapsedSeconds(id).toFixed(1)}s  job_id=${id}\n`
      // Without an inbox no completion notice ever arrives, so polling is the only way.
      const pollHint =
        snapshot.status === 'running'
          ? `${tr(inbox ? 'tool_result.code.poll_hint' : 'tool_result.code.poll_hint_no_notify')}\n`
          : ''
      return (
        statusLine +
        pollHint +
        paginateText(displayOutput(snapshot), intArg(args['offset']) ?? 0, intArg(args['limit']))
      )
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
      const id = String(args['job_id'] ?? '').trim()
      const snapshot = runner.snapshot(id)
      if (!snapshot) return { content: tr('tool_result.code.missing', { id }), is_error: true }
      if (snapshot.status !== 'running') {
        return tr('tool_result.code.already', { id, status: snapshot.status })
      }
      const elapsed = runner.elapsedSeconds(id).toFixed(1)
      muted.add(id)
      runner.kill(id)
      return tr('tool_result.code.killed', { id, elapsed })
    },
  }

  return [executeCode, getCodeResult, killCodeJob]
}
