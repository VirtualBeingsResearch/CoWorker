import { spawn, type ChildProcess } from 'node:child_process'
import { tr } from '@coworker/i18n'
import { resolvePython } from '@coworker/memory'
import type { InteractionLogger } from '../interactionLog.js'
import type { UsageStatsStore } from '../usageStats.js'
import { UTF8_ENV, killProcessTree } from './codeTools.js'
import { PAGE_CHAR_MAX } from './paginate.js'
import type { Tool, ToolContext, ToolOutputObject, ToolRegistry } from './registry.js'

/** Tools a script may never call, whatever a scoped registry would otherwise allow. */
export const TOOL_SCRIPT_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  // Recursion would nest one script inside another without a useful bound.
  'tool_script',
  // Lifecycle and state controls belong to the model's own turn, not a script.
  'restart_self',
  'sleep',
  'breathe',
  'switch_model',
  'clear_short_term_memory',
  'manage_pinned_context',
  'bubble_done',
  'bubble_wait_input',
  // External communication and wide fan-out orchestration.
  'communicate',
  'sprite',
  'call_client_tool',
  'bubble_spawn',
  'bubble_cancel',
  'bubble_control',
  // Nested code jobs would duplicate the script's own process boundary.
  'execute_code',
  'get_code_result',
  'kill_code_job',
  // These return image blocks the plain stdio bridge cannot carry.
  'view_image',
  'browser_view',
])

/**
 * Tools with a shared write side effect. A script may still call them, but each
 * counts against `maxWriteCalls` so a bulk script cannot rewrite the workspace
 * without a bound. `persona(action='card')` only reads and is exempt.
 */
export const TOOL_SCRIPT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'manage_memory',
  'task_create',
  'task_update',
  'set_alarm',
  'cancel_alarm',
  'persona',
])

export interface ToolScriptToolOptions {
  /** Resolved lazily so a bubble can bind the registry its loop creates later. */
  getRegistry: () => ToolRegistry
  /** Working directory of the script subprocess. */
  cwd: string
  /** Project root used to resolve the Python interpreter; `cwd` when omitted. */
  pythonCwd?: string
  /** Scope reported to `usageStats`; `main` when omitted. */
  scope?: string
  interactionLog?: InteractionLogger | null
  usageStats?: UsageStatsStore | null
  defaultTimeoutSeconds?: number
  maxTimeoutSeconds?: number
  maxCalls?: number
  maxWriteCalls?: number
  maxConcurrency?: number
  defaultOutputLimit?: number
  /** Explicit interpreter, ahead of `resolvePython`; tests inject a fake path. */
  pythonExecutable?: string
}

type ScriptLanguage = 'js' | 'python'
type ScriptStatus = 'ok' | 'error' | 'timed_out' | 'aborted'

interface ScriptRunState {
  language: ScriptLanguage
  status: ScriptStatus
  startedAt: number
  totalCalls: number
  writeCalls: number
  okCount: number
  errorCount: number
  toolCounts: Map<string, number>
  recalledMemoryIds: Set<string>
  seq: number
  maxCalls: number
  maxWriteCalls: number
  outputLimit: number
  parentCallId: string
  owner?: string
  semaphore: Semaphore
  abort: AbortController
}

interface CapturedOutput {
  stdout: string
  stderr: string
  hasResult: boolean
  result?: unknown
  error?: string
}

const OUTPUT_BUFFER_LIMIT = 256 * 1024
const DEFAULT_MAX_CALLS = 50
const DEFAULT_MAX_WRITE_CALLS = 20
const DEFAULT_MAX_CONCURRENCY = 6
const DEFAULT_OUTPUT_LIMIT = 8_000

class ScriptAbortError extends Error {
  constructor() {
    super('tool_script aborted')
    this.name = 'ScriptAbortError'
  }
}

/** A small FIFO semaphore whose queued waiters can be cancelled by an abort signal. */
class Semaphore {
  private active = 0
  private readonly waiters: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
    signal?: AbortSignal
    onAbort?: () => void
  }> = []

  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new ScriptAbortError())
    if (this.active < this.limit) {
      this.active += 1
      return Promise.resolve(this.releaseFunction())
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = { resolve, reject, signal }
      if (signal) {
        waiter.onAbort = () => {
          const index = this.waiters.indexOf(waiter)
          if (index === -1) return
          this.waiters.splice(index, 1)
          reject(new ScriptAbortError())
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }

  private releaseFunction(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.pump()
    }
  }

  private pump(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      if (waiter.signal?.aborted) {
        waiter.reject(new ScriptAbortError())
        continue
      }
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      this.active += 1
      waiter.resolve(this.releaseFunction())
    }
  }
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback
}

function positiveInt(value: number | undefined, fallback: number): number {
  const parsed = nonNegativeInt(value, fallback)
  return Math.max(1, parsed)
}

function intArg(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function valueType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function isWriteCall(name: string, args: Record<string, unknown>): boolean {
  if (!TOOL_SCRIPT_WRITE_TOOLS.has(name)) return false
  return !(name === 'persona' && args['action'] === 'card')
}

function resultText(result: unknown): string {
  if (typeof result === 'string') return result
  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

function capBuffer(value: string): string {
  return value.length <= OUTPUT_BUFFER_LIMIT ? value : value.slice(0, OUTPUT_BUFFER_LIMIT)
}

/**
 * Runs one JS or Python script as a Node.js standard subprocess and bridges its
 * tool calls over newline-delimited JSON on stdin/stdout. No TCP port is opened:
 * the bootstrap redirects the language's own console output into bounded buffers
 * before user code runs, so script output can never corrupt a protocol frame.
 */
export class ToolScriptBridge {
  private readonly options: ToolScriptToolOptions
  private readonly scope: string
  private readonly maxCalls: number
  private readonly maxWriteCalls: number
  private readonly maxConcurrency: number
  private readonly defaultTimeoutSeconds: number
  private readonly maxTimeoutSeconds: number
  private readonly defaultOutputLimit: number

  constructor(options: ToolScriptToolOptions) {
    this.options = options
    this.scope = options.scope ?? 'main'
    this.maxCalls = nonNegativeInt(options.maxCalls, DEFAULT_MAX_CALLS)
    this.maxWriteCalls = nonNegativeInt(options.maxWriteCalls, DEFAULT_MAX_WRITE_CALLS)
    this.maxConcurrency = positiveInt(options.maxConcurrency, DEFAULT_MAX_CONCURRENCY)
    this.maxTimeoutSeconds = Math.max(1, nonNegativeInt(options.maxTimeoutSeconds, 60))
    this.defaultTimeoutSeconds = Math.min(
      positiveInt(options.defaultTimeoutSeconds, 30),
      this.maxTimeoutSeconds,
    )
    this.defaultOutputLimit = Math.min(
      PAGE_CHAR_MAX,
      Math.max(1, nonNegativeInt(options.defaultOutputLimit, DEFAULT_OUTPUT_LIMIT)),
    )
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext = {}): Promise<ToolOutputObject> {
    const code = typeof args['code'] === 'string' ? args['code'] : ''
    if (code.trim() === '') {
      return { content: tr('tool_result.tool_script.code_required'), is_error: true }
    }

    const rawLanguage =
      args['language'] === undefined || args['language'] === null
        ? 'js'
        : String(args['language']).trim().toLowerCase()
    const normalizedLanguage = rawLanguage === '' ? 'js' : rawLanguage
    if (normalizedLanguage !== 'js' && normalizedLanguage !== 'python') {
      return {
        content: tr('tool_result.tool_script.unsupported_language', {
          language: String(args['language']),
        }),
        is_error: true,
      }
    }
    const language: ScriptLanguage = normalizedLanguage
    const requestedTimeout = intArg(
      args['timeout_seconds'] !== undefined ? args['timeout_seconds'] : args['timeout'],
    )
    const timeoutSeconds = Math.min(
      this.maxTimeoutSeconds,
      Math.max(1, requestedTimeout ?? this.defaultTimeoutSeconds),
    )
    const requestedLimit = intArg(args['output_limit'])
    const outputLimit = Math.min(
      PAGE_CHAR_MAX,
      Math.max(1, requestedLimit ?? this.defaultOutputLimit),
    )

    return this.run({
      code,
      language,
      timeoutSeconds,
      outputLimit,
      ctx,
      parentCallId: ctx.toolCallId ?? 'tool_script',
    })
  }

  private run(params: {
    code: string
    language: ScriptLanguage
    timeoutSeconds: number
    outputLimit: number
    ctx: ToolContext
    parentCallId: string
  }): Promise<ToolOutputObject> {
    const state: ScriptRunState = {
      language: params.language,
      status: 'ok',
      startedAt: Date.now(),
      totalCalls: 0,
      writeCalls: 0,
      okCount: 0,
      errorCount: 0,
      toolCounts: new Map(),
      recalledMemoryIds: new Set(),
      seq: 0,
      maxCalls: this.maxCalls,
      maxWriteCalls: this.maxWriteCalls,
      outputLimit: params.outputLimit,
      parentCallId: params.parentCallId,
      owner: params.ctx.owner,
      semaphore: new Semaphore(this.maxConcurrency),
      abort: new AbortController(),
    }
    const captured: CapturedOutput = { stdout: '', stderr: '', hasResult: false }

    if (params.ctx.signal?.aborted) {
      return Promise.resolve(
        this.buildResult(state, captured, 'aborted', tr('tool_result.tool_script.aborted')),
      )
    }

    return new Promise<ToolOutputObject>((resolve) => {
      let settled = false
      let child: ChildProcess | undefined
      const timers: { timeout?: NodeJS.Timeout; done?: NodeJS.Timeout } = {}
      let stdoutBuffer = ''
      let rawStderr = ''
      let doneStatus: ScriptStatus | null = null
      let doneError: string | null = null

      const settle = (
        status: ScriptStatus,
        errorText: string | null,
        options: { kill?: boolean } = {},
      ): void => {
        if (settled) return
        settled = true
        state.status = status
        if (errorText && !captured.error) captured.error = errorText
        if (timers.timeout) clearTimeout(timers.timeout)
        if (timers.done) clearTimeout(timers.done)
        params.ctx.signal?.removeEventListener('abort', onAbort)
        state.abort.abort()
        if (options.kill && child) killProcessTree(child.pid)
        resolve(this.buildResult(state, captured, status, captured.error ?? errorText))
      }

      const onAbort = (): void => {
        if (doneStatus !== null) {
          if (child) killProcessTree(child.pid)
          settle(doneStatus, doneError)
          return
        }
        settle('aborted', tr('tool_result.tool_script.aborted'), { kill: true })
      }

      const send = (frame: unknown): void => {
        if (!child?.stdin || child.stdin.destroyed || child.stdin.writableEnded) return
        try {
          child.stdin.write(`${JSON.stringify(frame)}\n`)
        } catch {
          // The child may already have exited; its close handler reports it.
        }
      }

      const handleLine = (line: string): void => {
        const trimmed = line.trim()
        if (!trimmed) return
        let message: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!isPlainRecord(parsed)) {
            rawStderr = capBuffer(`${rawStderr}${trimmed}\n`)
            return
          }
          message = parsed
        } catch {
          // A non-JSON line can only be stray output; keep it out of the protocol.
          rawStderr = capBuffer(`${rawStderr}${trimmed}\n`)
          return
        }

        const type = message['type']
        if (type === 'call') {
          void this.handleCall(state, child, send, message['id'], message['name'], message['args'])
          return
        }
        if (type === 'list') {
          send({ type: 'list_reply', id: message['id'], tools: this.allowedToolNames() })
          return
        }
        if (type === 'done') {
          const frameStdout = typeof message['stdout'] === 'string' ? message['stdout'] : ''
          const frameStderr = typeof message['stderr'] === 'string' ? message['stderr'] : ''
          captured.stdout = frameStdout
          captured.stderr = rawStderr ? rawStderr + frameStderr : frameStderr
          captured.hasResult = message['hasResult'] === true
          if (captured.hasResult) captured.result = message['result']
          const ok = message['ok'] === true
          if (!ok) {
            captured.error =
              typeof message['error'] === 'string'
                ? message['error']
                : tr('tool_result.tool_script.failed')
          }
          doneStatus = ok ? 'ok' : 'error'
          doneError = captured.error ?? null
          // No child call can belong to a finished script; cancel any that a
          // script left in flight, then wait for the bootstrap to exit so the
          // child cannot outlive this call and keep its working directory open.
          state.abort.abort()
          child?.stdin?.end()
          timers.done = setTimeout(() => {
            if (child) killProcessTree(child.pid)
            settle(doneStatus ?? 'error', doneError)
          }, 2_000)
          timers.done.unref?.()
        }
      }

      const command =
        params.language === 'python'
          ? resolvePython({
              explicit: this.options.pythonExecutable,
              cwd: this.options.pythonCwd ?? this.options.cwd,
            })
          : process.execPath
      const args = params.language === 'python' ? ['-c', PYTHON_BOOTSTRAP] : ['-e', JS_BOOTSTRAP]

      try {
        child = spawn(command, args, {
          cwd: this.options.cwd,
          env: params.language === 'python' ? { ...process.env, ...UTF8_ENV } : process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      } catch (error) {
        settle('error', this.startFailure(params.language, command, error))
        return
      }

      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuffer += chunk
        let newline = stdoutBuffer.indexOf('\n')
        while (newline !== -1) {
          const line = stdoutBuffer.slice(0, newline)
          stdoutBuffer = stdoutBuffer.slice(newline + 1)
          handleLine(line)
          newline = stdoutBuffer.indexOf('\n')
        }
      })
      child.stderr?.on('data', (chunk: string) => {
        rawStderr = capBuffer(rawStderr + chunk)
      })
      child.stdout?.on('error', () => {})
      child.stderr?.on('error', () => {})
      child.stdin?.on('error', () => {})

      child.on('error', (error) => {
        if (doneStatus !== null) {
          settle(doneStatus, doneError)
          return
        }
        const text = this.startFailure(params.language, command, error)
        if (!captured.stderr) captured.stderr = capBuffer(rawStderr)
        settle('error', text)
      })
      child.on('close', (exitCode) => {
        if (settled) return
        if (stdoutBuffer.trim()) {
          rawStderr = capBuffer(`${rawStderr}${stdoutBuffer}\n`)
          stdoutBuffer = ''
        }
        if (doneStatus !== null) {
          settle(doneStatus, doneError)
          return
        }
        if (!captured.stderr && rawStderr) captured.stderr = rawStderr
        const code = exitCode === null ? '?' : String(exitCode)
        settle('error', tr('tool_result.tool_script.exited', { code }))
      })

      timers.timeout = setTimeout(() => {
        settle(
          'timed_out',
          tr('tool_result.tool_script.timed_out', { seconds: params.timeoutSeconds }),
          {
            kill: true,
          },
        )
      }, params.timeoutSeconds * 1000)
      timers.timeout.unref?.()

      const init = {
        type: 'init',
        code: params.code,
        tools: this.allowedToolNames(),
        labels: {
          truncated: tr('tool_result.tool_script.output_truncated'),
          circular: tr('tool_result.tool_script.circular_reference'),
          args_not_object: tr('tool_result.tool_script.args_not_object'),
          invalid_parallel: tr('tool_result.tool_script.invalid_parallel'),
          no_init: tr('tool_result.tool_script.no_init'),
          serialization_failed: tr('tool_result.tool_script.serialization_failed'),
          aborted: tr('tool_result.tool_script.aborted'),
        },
      }
      send(init)

      if (params.ctx.signal?.aborted) {
        onAbort()
      } else {
        params.ctx.signal?.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  private startFailure(language: ScriptLanguage, command: string, error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error)
    if (language === 'python') {
      const missing =
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'ENOENT'
      if (missing) {
        return tr('tool_result.tool_script.python_unavailable', {
          python: command,
          error: detail,
        })
      }
    }
    return tr('tool_result.tool_script.start_failed', { error: detail })
  }

  private allowedToolNames(): string[] {
    const registry = this.options.getRegistry()
    return registry
      .names()
      .filter((name) => !registry.isIntercepted(name) && !TOOL_SCRIPT_FORBIDDEN_TOOLS.has(name))
  }

  private async handleCall(
    state: ScriptRunState,
    child: ChildProcess | undefined,
    send: (frame: unknown) => void,
    id: unknown,
    rawName: unknown,
    rawArgs: unknown,
  ): Promise<void> {
    const reply = (value: { ok: boolean; is_error: boolean; content: string }): void => {
      send({
        type: 'reply',
        id,
        ok: value.ok,
        is_error: value.is_error,
        content: value.content,
      })
    }
    const fail = (content: string): void => {
      reply({ ok: false, is_error: true, content })
    }

    if (typeof rawName !== 'string' || rawName.trim() === '') {
      fail(tr('tool_result.tool_script.invalid_name'))
      return
    }
    const name = rawName.trim()

    let args: Record<string, unknown>
    if (rawArgs === undefined || rawArgs === null) {
      args = {}
    } else if (isPlainRecord(rawArgs)) {
      args = rawArgs
    } else {
      fail(tr('tool_result.tool_script.invalid_args', { type: valueType(rawArgs) }))
      return
    }

    if (TOOL_SCRIPT_FORBIDDEN_TOOLS.has(name)) {
      fail(tr('tool_result.tool_script.tool_forbidden', { name }))
      return
    }

    const registry = this.options.getRegistry()
    if (registry.isIntercepted(name) || !registry.get(name)) {
      const rejectedId = `${state.parentCallId}:script:rejected:${state.seq + 1}`
      try {
        const rejected = await registry.invoke(rejectedId, name, args, {
          signal: state.abort.signal,
          owner: this.ownerOf(state),
          inline: true,
          toolCallId: rejectedId,
        })
        fail(rejected.content)
      } catch {
        fail(tr('tools.framework.unknown', { name }))
      }
      return
    }

    if (state.totalCalls >= state.maxCalls) {
      fail(tr('tool_result.tool_script.call_limit', { max: state.maxCalls }))
      return
    }
    const write = isWriteCall(name, args)
    if (write && state.writeCalls >= state.maxWriteCalls) {
      fail(tr('tool_result.tool_script.write_limit', { max: state.maxWriteCalls }))
      return
    }

    // Reserve both quotas synchronously: an await before the increments would let
    // two concurrent calls observe the same remaining slot.
    state.totalCalls += 1
    if (write) state.writeCalls += 1
    state.seq += 1
    const subCallId = `${state.parentCallId}:script:${state.seq}`

    let release: (() => void) | undefined
    try {
      release = await state.semaphore.acquire(state.abort.signal)
    } catch {
      fail(tr('tool_result.tool_script.aborted'))
      return
    }

    try {
      if (child?.stdin?.destroyed) {
        fail(tr('tool_result.tool_script.aborted'))
        return
      }
      this.options.interactionLog?.logToolCall(subCallId, name, args)
      const result = await registry.invoke(subCallId, name, args, {
        signal: state.abort.signal,
        owner: this.ownerOf(state),
        inline: true,
        toolCallId: subCallId,
      })
      this.options.interactionLog?.logToolResult(subCallId, name, result.content, result.is_error)
      this.options.usageStats?.recordToolCall({
        toolName: name,
        isError: result.is_error,
        scope: this.scope,
      })
      if (name === 'get_skill') {
        const skillName = String(args['name'] ?? args['skill_name'] ?? '').trim()
        if (skillName) {
          this.options.usageStats?.recordSkillLoad({
            skillName,
            mode: 'explicit',
            isError: result.is_error,
            scope: this.scope,
          })
        }
      }
      for (const memoryId of result.recalled_memory_ids ?? []) {
        state.recalledMemoryIds.add(memoryId)
      }
      state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1)
      if (result.is_error) state.errorCount += 1
      else state.okCount += 1
      reply({ ok: !result.is_error, is_error: result.is_error, content: result.content })
    } catch (error) {
      state.errorCount += 1
      state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1)
      fail(error instanceof Error ? error.message : String(error))
    } finally {
      release?.()
    }
  }

  private ownerOf(state: ScriptRunState): string | undefined {
    return state.owner
  }

  private buildResult(
    state: ScriptRunState,
    captured: CapturedOutput,
    status: ScriptStatus,
    errorText: string | null,
  ): ToolOutputObject {
    const parts: string[] = []
    if (captured.stdout) parts.push(captured.stdout)
    if (captured.hasResult) parts.push(resultText(captured.result))
    let body = parts.join('\n')
    if (captured.stderr) {
      body += body ? '\n\n[stderr]\n' : '[stderr]\n'
      body += captured.stderr
    }
    if (status !== 'ok') {
      const line = errorText || captured.error || tr('tool_result.tool_script.failed')
      body += body ? `\n${line}` : line
    }
    if (body.trim() === '') body = tr('tool_result.tool_script.no_output')

    const total = body.length
    if (total > state.outputLimit) {
      body =
        `${body.slice(0, state.outputLimit)}\n` +
        tr('tool_result.tool_script.truncated', { shown: state.outputLimit, total })
    }

    const duration = Math.max(0, (Date.now() - state.startedAt) / 1000).toFixed(1)
    const tools = [...state.toolCounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, count]) => `${name}:${count}`)
      .join(', ')
    const footer =
      `\n---\n[script_summary] language=${state.language} status=${status} ` +
      `duration=${duration}s calls=${state.totalCalls} ` +
      `(ok=${state.okCount}, error=${state.errorCount}) tools=${tools}`

    const recalled = [...state.recalledMemoryIds]
    return {
      content: body + footer,
      is_error: status !== 'ok',
      ...(recalled.length > 0 ? { recalled_memory_ids: recalled } : {}),
    }
  }
}

export function createToolScriptTool(options: ToolScriptToolOptions): Tool {
  const bridge = new ToolScriptBridge(options)
  const defaultOutputLimit = Math.min(
    PAGE_CHAR_MAX,
    Math.max(1, nonNegativeInt(options.defaultOutputLimit, DEFAULT_OUTPUT_LIMIT)),
  )
  return {
    definition: {
      name: 'tool_script',
      description: tr('tool_schema.description.tool_script'),
      parameters: {
        type: 'object',
        properties: {
          language: {
            type: 'string',
            enum: ['js', 'python'],
            default: 'js',
            description: tr('tool_schema.parameter.tool_script.language'),
          },
          code: {
            type: 'string',
            description: tr('tool_schema.parameter.tool_script.code'),
          },
          timeout_seconds: {
            type: 'number',
            description: tr('tool_schema.parameter.tool_script.timeout_seconds'),
          },
          output_limit: {
            type: 'integer',
            default: defaultOutputLimit,
            description: tr('tool_schema.parameter.tool_script.output_limit'),
          },
        },
        required: ['code'],
      },
    },
    async execute(args, ctx = {}) {
      return bridge.execute(args, ctx)
    },
  }
}

const JS_BOOTSTRAP = `
'use strict';
const { createRequire } = require('node:module');
const path = require('node:path');
const util = require('node:util');
const readline = require('node:readline');
const rawWrite = process.stdout.write.bind(process.stdout);
const LIMIT = ${OUTPUT_BUFFER_LIMIT};
const labels = { truncated: '', circular: '', no_init: '', serialization_failed: '', aborted: '' };
function makeCapture() {
  let text = '';
  let truncated = false;
  return {
    write(chunk) {
      let value;
      if (typeof chunk === 'string') value = chunk;
      else if (chunk instanceof Uint8Array) value = Buffer.from(chunk).toString('utf8');
      else value = String(chunk);
      if (text.length < LIMIT) {
        const room = LIMIT - text.length;
        text += value.slice(0, room);
        if (value.length > room) truncated = true;
      } else if (value.length > 0) {
        truncated = true;
      }
      return true;
    },
    get() {
      return text + (truncated ? '\\n' + labels.truncated : '');
    },
  };
}
const outCapture = makeCapture();
const errCapture = makeCapture();
function writeCapture(target, chunk, encoding, callback) {
  target.write(chunk);
  const cb = typeof encoding === 'function' ? encoding : callback;
  if (typeof cb === 'function') cb();
  return true;
}
process.stdout.write = (chunk, encoding, callback) =>
  writeCapture(outCapture, chunk, encoding, callback);
process.stderr.write = (chunk, encoding, callback) =>
  writeCapture(errCapture, chunk, encoding, callback);
const consoleOut = (...args) => {
  outCapture.write(util.format(...args) + '\\n');
};
const consoleErr = (...args) => {
  errCapture.write(util.format(...args) + '\\n');
};
console.log = consoleOut;
console.info = consoleOut;
console.warn = consoleErr;
console.error = consoleErr;
console.dir = (value, options) => {
  outCapture.write(util.inspect(value, options) + '\\n');
};
let nextId = 1;
const pending = new Map();
function writeLine(message) {
  try {
    rawWrite(JSON.stringify(message) + '\\n');
  } catch (_err) {
    // Nothing useful remains if a protocol frame cannot be encoded.
  }
}
function request(message) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    message.id = id;
    writeLine(message);
  });
}
function normalizeCall(reply) {
  return {
    ok: reply.ok === true,
    is_error: reply.is_error === true,
    content: reply.content === undefined ? '' : String(reply.content),
  };
}
function normalizeList(reply) {
  return Array.isArray(reply.tools) ? reply.tools.map(String) : [];
}
const tools = new Proxy({}, {
  get(_target, property) {
    if (typeof property === 'symbol') return undefined;
    if (property === 'then') return undefined;
    if (property === 'call') {
      return (name, args) =>
        request({
          type: 'call',
          name: String(name),
          args: args === undefined || args === null ? {} : args,
        }).then(normalizeCall);
    }
    if (property === 'list') return () => request({ type: 'list' }).then(normalizeList);
    return (args) =>
      request({
        type: 'call',
        name: property,
        args: args === undefined || args === null ? {} : args,
      }).then(normalizeCall);
  },
});
function serialize(value) {
  if (value === undefined) return { hasResult: false };
  if (typeof value === 'string') return { hasResult: true, result: value };
  try {
    const seen = new WeakSet();
    const text = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return labels.circular;
        seen.add(item);
      }
      return item;
    });
    if (text === undefined) return { hasResult: false };
    return { hasResult: true, result: JSON.parse(text) };
  } catch (_err) {
    return { hasResult: true, result: String(value) };
  }
}
let finished = false;
function sendDone(payload) {
  if (finished) return;
  finished = true;
  payload.stdout = outCapture.get();
  payload.stderr = errCapture.get();
  let line;
  try {
    line = JSON.stringify(payload) + '\\n';
  } catch (_err) {
    line =
      JSON.stringify({ type: 'done', ok: false, error: labels.serialization_failed }) + '\\n';
  }
  rawWrite(line, () => process.exit(0));
  const timer = setTimeout(() => process.exit(0), 250);
  if (timer.unref) timer.unref();
}
function fail(error) {
  const text = error && error.stack ? String(error.stack) : String(error);
  sendDone({ type: 'done', ok: false, error: text });
}
async function run(init) {
  if (init.labels) Object.assign(labels, init.labels);
  const requireForScript = createRequire(path.join(process.cwd(), '__tool_script__.cjs'));
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('tools', 'require', 'console', init.code);
    const value = await fn(tools, requireForScript, console);
    sendDone(Object.assign({ type: 'done', ok: true }, serialize(value)));
  } catch (error) {
    fail(error);
  }
}
process.on('unhandledRejection', (reason) => fail(reason));
process.on('uncaughtException', (error) => fail(error));
const reader = readline.createInterface({ input: process.stdin });
let started = false;
reader.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch (_err) {
    return;
  }
  if (message.type === 'init' && !started) {
    started = true;
    void run(message);
    return;
  }
  if (message.type === 'reply' || message.type === 'list_reply') {
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  }
});
reader.on('close', () => {
  for (const [id, resolve] of pending.entries()) {
    pending.delete(id);
    resolve({ ok: false, is_error: true, content: labels.aborted });
  }
  if (!started) fail(new Error(labels.no_init));
});
`

const PYTHON_BOOTSTRAP = `
import json
import os
import sys
import threading
import traceback

_raw_stdin = sys.stdin
_raw_stdout = sys.stdout
_write_lock = threading.Lock()
_labels = {
    "truncated": "",
    "circular": "",
    "args_not_object": "",
    "invalid_parallel": "",
    "no_init": "",
}
_LIMIT = ${OUTPUT_BUFFER_LIMIT}

class _Capture:
    def __init__(self):
        self._parts = []
        self._size = 0
        self._truncated = False
        self.encoding = "utf-8"

    def write(self, value):
        text = value if isinstance(value, str) else str(value)
        room = _LIMIT - self._size
        if room > 0:
            take = text[:room]
            self._parts.append(take)
            self._size += len(take)
            if len(text) > len(take):
                self._truncated = True
        elif text:
            self._truncated = True
        return len(text)

    def flush(self):
        pass

    def isatty(self):
        return False

    def getvalue(self):
        text = "".join(self._parts)
        if self._truncated:
            text += "\\n" + _labels["truncated"]
        return text

_capture_out = _Capture()
_capture_err = _Capture()
sys.stdout = _capture_out
sys.stderr = _capture_err

_pending = {}
_pending_lock = threading.Lock()
_id_lock = threading.Lock()
_next_id = [0]

def _write_line(message):
    line = json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\\n"
    with _write_lock:
        _raw_stdout.write(line)
        _raw_stdout.flush()

def _reader():
    try:
        for line in _raw_stdin:
            try:
                message = json.loads(line)
            except Exception:
                continue
            if message.get("type") in ("reply", "list_reply"):
                with _pending_lock:
                    item = _pending.get(message.get("id"))
                if item is not None:
                    item["reply"] = message
                    item["event"].set()
    finally:
        with _pending_lock:
            remaining = list(_pending.values())
        for item in remaining:
            item["event"].set()

def _start_request(message):
    with _id_lock:
        _next_id[0] += 1
        request_id = _next_id[0]
    item = {"event": threading.Event(), "reply": None}
    with _pending_lock:
        _pending[request_id] = item
    message["id"] = request_id
    _write_line(message)
    return request_id, item

def _wait_request(request_id, item):
    item["event"].wait()
    with _pending_lock:
        _pending.pop(request_id, None)
    return item["reply"] or {"ok": False, "is_error": True, "content": ""}

def _request(message):
    request_id, item = _start_request(message)
    return _wait_request(request_id, item)

def _call_reply(reply):
    return {
        "ok": bool(reply.get("ok")),
        "is_error": bool(reply.get("is_error")),
        "content": str(reply.get("content", "")),
    }

class _Tools:
    def call(self, name, args=None):
        payload = {} if args is None else args
        if not isinstance(payload, dict):
            raise TypeError(_labels["args_not_object"])
        reply = _request({"type": "call", "name": str(name), "args": payload})
        return _call_reply(reply)

    def list(self):
        reply = _request({"type": "list"})
        values = reply.get("tools")
        if isinstance(values, list):
            return [str(value) for value in values]
        return []

    def parallel(self, calls):
        started = []
        for call in calls:
            if isinstance(call, (list, tuple)) and len(call) >= 2:
                name = call[0]
                args = call[1]
            elif isinstance(call, dict):
                name = call.get("name")
                args = call.get("args")
            else:
                raise TypeError(_labels["invalid_parallel"])
            if args is None:
                args = {}
            if not isinstance(args, dict):
                raise TypeError(_labels["args_not_object"])
            started.append(
                _start_request({"type": "call", "name": str(name), "args": args})
            )
        return [_call_reply(_wait_request(request_id, item)) for request_id, item in started]

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)

        def invoke(args=None, **kwargs):
            merged = {}
            if args is not None:
                if not isinstance(args, dict):
                    raise TypeError(_labels["args_not_object"])
                merged.update(args)
            merged.update(kwargs)
            return self.call(name, merged)

        return invoke

tools = _Tools()

def _json_result(value):
    try:
        json.dumps(value, ensure_ascii=False, allow_nan=False)
        return value
    except Exception:
        return str(value)

def _main():
    global _labels
    line = _raw_stdin.readline()
    try:
        init = json.loads(line)
    except Exception:
        _write_line({"type": "done", "ok": False, "error": _labels["no_init"]})
        return
    labels = init.get("labels")
    if isinstance(labels, dict):
        _labels.update({key: str(value) for key, value in labels.items()})
    threading.Thread(target=_reader, daemon=True).start()
    namespace = {"__name__": "__main__", "__builtins__": __builtins__, "tools": tools}
    try:
        exec(compile(init.get("code", ""), "<tool_script>", "exec"), namespace)
        result = namespace.get("result", None)
        payload = {"type": "done", "ok": True}
        if result is not None:
            payload["hasResult"] = True
            payload["result"] = _json_result(result)
        else:
            payload["hasResult"] = False
        payload["stdout"] = _capture_out.getvalue()
        payload["stderr"] = _capture_err.getvalue()
        _write_line(payload)
    except BaseException:
        payload = {
            "type": "done",
            "ok": False,
            "error": traceback.format_exc(),
            "stdout": _capture_out.getvalue(),
            "stderr": _capture_err.getvalue(),
        }
        _write_line(payload)
    finally:
        try:
            _raw_stdout.flush()
        except Exception:
            pass
        os._exit(0)

_main()
`
