import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { CommandProbeTriggerSpec, TriggerProbeState, TriggerRecord } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { resolvePython } from '@coworker/memory'
import { getLogger } from '../logger.js'
import { killProcessTree, spawnShell, UTF8_ENV } from '../runtime/processExec.js'
import { truncateTriggerContext } from './policy.js'
import type { TriggerStore } from './store.js'
import type {
  TriggerCandidateSink,
  TriggerRecordOf,
  TriggerRuntimeConfig,
  TriggerSource,
} from './types.js'
import { loadTriggerRuntimeConfig } from './types.js'

const log = getLogger('core.triggers.commandProbe')

type CommandProbeRecord = TriggerRecordOf<'command_probe'>

/** Hard cap applied separately to captured stdout and stderr. */
export const COMMAND_PROBE_OUTPUT_LIMIT_BYTES = 64 * 1024

export interface CommandProbeExecution {
  exitCode: number | null
  stdout: string
  stderr: string
  /** The process was killed after `probeTimeoutSeconds`. */
  timedOut?: boolean
  /** The process could not be started at all. */
  spawnError?: string
}

export interface CommandProbeRunOptions {
  cwd: string
  timeoutMs: number
  maxOutputBytes: number
}

/** Injectable command execution, overridden by fast unit tests. */
export type CommandProbeRunner = (
  spec: CommandProbeTriggerSpec,
  options: CommandProbeRunOptions,
) => Promise<CommandProbeExecution>

export interface CommandProbeTriggerSourceOptions {
  store: TriggerStore
  sink: TriggerCandidateSink
  /** Working directory of the probe process; the runtime workspace. */
  workspaceRoot: string
  config?: Partial<TriggerRuntimeConfig>
  runProbe?: CommandProbeRunner
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function appendCapped(current: string, chunk: string, maxBytes: number): string {
  if (Buffer.byteLength(current, 'utf8') >= maxBytes) return current
  const next = current + chunk
  if (Buffer.byteLength(next, 'utf8') <= maxBytes) return next
  // Keep the largest prefix that fits; `Buffer.from` never splits a code point
  // when slicing by bytes through the string buffer's prefix.
  const buffer = Buffer.from(next, 'utf8').subarray(0, maxBytes)
  return buffer.toString('utf8')
}

/**
 * Default probe runner. It mirrors the code-execution plugin's UTF-8 setup, spawns the
 * interpreter directly instead of through a shell string, enforces a hard
 * timeout, and kills the whole process tree so a grandchild cannot survive.
 */
export const runCommandProbe: CommandProbeRunner = (spec, options) =>
  new Promise<CommandProbeExecution>((resolve) => {
    const baseOptions = {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    }

    let proc: ReturnType<typeof spawn>
    try {
      if (spec.language === 'node') {
        proc = spawn(process.execPath, ['-e', spec.command], baseOptions)
      } else if (spec.language === 'python') {
        proc = spawn(resolvePython({ cwd: options.cwd }), ['-c', spec.command], {
          ...baseOptions,
          env: { ...process.env, ...UTF8_ENV },
        })
      } else {
        proc = spawnShell(spec.command, baseOptions)
      }
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        spawnError: err instanceof Error ? err.message : String(err),
      })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const timeoutMs = Math.max(1, options.timeoutMs)
    const finish = (result: CommandProbeExecution): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(proc.pid)
      finish({ exitCode: null, stdout, stderr, timedOut: true })
    }, timeoutMs)
    timer.unref?.()

    proc.stdout?.setEncoding('utf8')
    proc.stderr?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      stdout = appendCapped(stdout, chunk, options.maxOutputBytes)
    })
    proc.stderr?.on('data', (chunk: string) => {
      stderr = appendCapped(stderr, chunk, options.maxOutputBytes)
    })
    proc.on('error', (err) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        ...(timedOut ? { timedOut: true } : { spawnError: err.message }),
      })
    })
    proc.on('close', (code) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        ...(timedOut ? { timedOut: true } : {}),
      })
    })
  })

/**
 * Runs deterministic `command_probe` triggers on their interval schedule.
 *
 * Probe execution is injected for unit tests; the default runner uses the same
 * shell/Python/Node interpreters as `execute_code`. Probe output is untrusted
 * external data and is truncated again by the engine before it reaches a
 * wake-up reminder.
 */
export class CommandProbeTriggerSource implements TriggerSource<'command_probe'> {
  readonly kind = 'command_probe' as const

  private readonly store: TriggerStore
  private readonly sink: TriggerCandidateSink
  private readonly workspaceRoot: string
  readonly config: TriggerRuntimeConfig
  private readonly runProbe: CommandProbeRunner
  private readonly inFlight = new Set<string>()
  private records: CommandProbeRecord[] = []
  private started = false
  private adjusting = false

  constructor(options: CommandProbeTriggerSourceOptions) {
    this.store = options.store
    this.sink = options.sink
    this.workspaceRoot = options.workspaceRoot
    this.config = { ...loadTriggerRuntimeConfig(), ...options.config }
    this.runProbe = options.runProbe ?? runCommandProbe
  }

  get isEnabled(): boolean {
    return this.config.enableCommandProbe
  }

  get timeoutMs(): number {
    return Math.max(1, this.config.probeTimeoutSeconds) * 1000
  }

  sync(records: readonly TriggerRecord[]): void {
    this.records = records.filter(
      (record): record is CommandProbeRecord => record.trigger.kind === 'command_probe',
    )
    if (!this.started || !this.config.enableCommandProbe) return
    this.ensureSchedule()
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.sync(this.records)
  }

  stop(): void {
    this.started = false
  }

  tick(now: Date): void {
    if (!this.started || !this.config.enableCommandProbe) return
    const nowMs = now.getTime()
    for (const record of [...this.records]) {
      if (record.state.status !== 'active') continue
      if (this.inFlight.has(record.id)) continue
      const scheduled = record.state.next_fire_at
      const dueMs = scheduled ? Date.parse(scheduled) : Number.NaN
      if (Number.isFinite(dueMs) && dueMs > nowMs) continue
      this.scheduleNext(record.id, nowMs)
      this.beginProbe(record.id, now)
    }
  }

  /** Runs one probe immediately; exposed for deterministic tests. */
  async pollNow(recordId: string, now: Date = new Date()): Promise<boolean> {
    if (!this.config.enableCommandProbe || this.inFlight.has(recordId)) return false
    const record = this.store.get(recordId)
    if (!record || record.trigger.kind !== 'command_probe' || record.state.status !== 'active') {
      return false
    }
    this.inFlight.add(recordId)
    try {
      await this.executeProbe(record as CommandProbeRecord, now)
    } finally {
      this.inFlight.delete(recordId)
    }
    return true
  }

  private ensureSchedule(): void {
    if (this.adjusting) return
    this.adjusting = true
    try {
      const now = new Date()
      for (const record of [...this.records]) {
        if (record.state.status !== 'active') continue
        if (record.state.next_fire_at) continue
        this.store.applyStateMutation(record.id, (live) => {
          if (live.trigger.kind !== 'command_probe' || live.state.status !== 'active') {
            return false
          }
          if (live.state.next_fire_at) return false
          live.state.next_fire_at = now.toISOString()
          return true
        })
      }
    } finally {
      this.adjusting = false
    }
  }

  private scheduleNext(recordId: string, nowMs: number): void {
    const record = this.store.get(recordId)
    if (!record || record.trigger.kind !== 'command_probe') return
    const intervalMs = Math.max(1, Math.trunc(record.trigger.interval_seconds)) * 1000
    this.store.applyStateMutation(recordId, (live) => {
      if (live.trigger.kind !== 'command_probe' || live.state.status !== 'active') return false
      live.state.next_fire_at = new Date(nowMs + intervalMs).toISOString()
      return true
    })
  }

  private beginProbe(recordId: string, now: Date): void {
    const record = this.store.get(recordId)
    if (!record || record.trigger.kind !== 'command_probe' || record.state.status !== 'active') {
      return
    }
    this.inFlight.add(recordId)
    void this.executeProbe(record as CommandProbeRecord, now)
      .catch((err) => {
        log.warn(`command_probe execution failed for ${recordId}:`, err)
      })
      .finally(() => {
        this.inFlight.delete(recordId)
      })
  }

  private async executeProbe(record: CommandProbeRecord, now: Date): Promise<void> {
    let result: CommandProbeExecution
    try {
      result = await this.runProbe(record.trigger, {
        cwd: this.workspaceRoot,
        timeoutMs: this.timeoutMs,
        maxOutputBytes: COMMAND_PROBE_OUTPUT_LIMIT_BYTES,
      })
    } catch (err) {
      this.reportError(record, err instanceof Error ? err.message : String(err), now)
      return
    }

    if (result.timedOut) {
      this.reportError(
        record,
        tr('tool_result.trigger_probe.command_timeout', {
          seconds: this.config.probeTimeoutSeconds,
        }),
        now,
      )
      return
    }
    if (result.spawnError !== undefined) {
      this.reportError(
        record,
        tr('tool_result.trigger_probe.command_spawn_failed', { error: result.spawnError }),
        now,
      )
      return
    }

    switch (record.trigger.mode) {
      case 'stdout_diff':
        this.applyStdoutDiff(record, result, now)
        return
      case 'stdout_match':
        this.applyStdoutMatch(record, result, now)
        return
      case 'exit_code':
      default:
        this.applyExitCode(record, result, now)
    }
  }

  private applyExitCode(
    record: CommandProbeRecord,
    result: CommandProbeExecution,
    now: Date,
  ): void {
    const expected = record.trigger.expect_exit_code ?? 0
    const matched = result.exitCode === expected
    this.applyMatchDecision(record, matched, result, now, {
      language: record.trigger.language,
      exit_code: result.exitCode,
      expected_exit_code: expected,
      stdout_excerpt: this.excerpt(result.stdout),
      stderr_excerpt: this.excerpt(result.stderr),
    })
  }

  private applyStdoutMatch(
    record: CommandProbeRecord,
    result: CommandProbeExecution,
    now: Date,
  ): void {
    const pattern = record.trigger.expect_pattern ?? ''
    const matched = result.stdout.includes(pattern)
    this.applyMatchDecision(record, matched, result, now, {
      language: record.trigger.language,
      exit_code: result.exitCode,
      pattern,
      stdout_excerpt: this.excerpt(result.stdout),
      stderr_excerpt: this.excerpt(result.stderr),
    })
  }

  private applyStdoutDiff(
    record: CommandProbeRecord,
    result: CommandProbeExecution,
    now: Date,
  ): void {
    const stdout = result.stdout.trim()
    const hash = hashText(stdout)
    const excerpt = this.excerpt(stdout)
    const checkedAt = now.toISOString()
    const probe = record.state.probe

    if (probe?.last_hash === undefined) {
      this.observe(record.id, {
        last_hash: hash,
        last_excerpt: excerpt,
        last_checked_at: checkedAt,
        consecutive_errors: 0,
      })
      return
    }

    if (hash !== probe.last_hash) {
      this.sink.handleCandidate({
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context: {
          language: record.trigger.language,
          exit_code: result.exitCode,
          previous_excerpt: probe.last_excerpt ?? '',
          current_excerpt: excerpt,
        },
        probePatch: {
          last_hash: hash,
          last_excerpt: excerpt,
          last_checked_at: checkedAt,
          consecutive_errors: 0,
        },
      })
      return
    }

    this.observe(record.id, { last_checked_at: checkedAt, consecutive_errors: 0 })
  }

  /** Shared edge/level decision for `exit_code` and `stdout_match`. */
  private applyMatchDecision(
    record: CommandProbeRecord,
    matched: boolean,
    result: CommandProbeExecution,
    now: Date,
    context: Record<string, unknown>,
  ): void {
    const edgeTriggered = record.trigger.edge_triggered ?? true
    const wasMatched = record.state.probe?.last_matched === true
    const shouldFire = matched && (!edgeTriggered || !wasMatched)
    const checkedAt = now.toISOString()
    const patch: Partial<TriggerProbeState> = {
      last_matched: matched,
      last_excerpt: this.excerpt(result.stdout),
      last_checked_at: checkedAt,
      consecutive_errors: 0,
    }
    if (shouldFire) {
      this.sink.handleCandidate({
        recordId: record.id,
        reason: 'matched',
        matchedAt: now,
        context,
        probePatch: patch,
      })
      return
    }
    this.observe(record.id, patch)
  }

  private reportError(record: CommandProbeRecord, message: string, now: Date): void {
    log.warn(`command_probe trigger ${record.id} failed: ${message}`)
    this.sink.handleCandidate({
      recordId: record.id,
      reason: 'error',
      matchedAt: now,
      context: { error: message },
      probePatch: { last_checked_at: now.toISOString(), last_error: message },
    })
  }

  private excerpt(text: string): string {
    return truncateTriggerContext(text.trim(), this.config.contextMaxChars)
  }

  private observe(recordId: string, patch: Partial<TriggerProbeState>): void {
    if (this.sink.recordProbeObservation) {
      this.sink.recordProbeObservation(recordId, patch)
      return
    }
    this.store.applyStateMutation(recordId, (live) => {
      live.state.probe = {
        ...live.state.probe,
        ...patch,
        last_checked_at: patch.last_checked_at ?? new Date().toISOString(),
      }
      return true
    })
  }
}
