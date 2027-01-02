import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { tr as trCore } from '@coworker/i18n'
import { localizeToolScriptTool, trToolScript as tr } from './i18n.js'
import { resolvePython } from '@coworker/memory'
import {
  UTF8_ENV,
  killProcessTree,
  PAGE_CHAR_MAX,
  type Tool,
  type ToolContext,
  type ToolDefinition,
  type ToolOutputObject,
  type ScopedToolInvoker,
} from '@coworker/core'

/** Tools a script may never call, whatever a scoped registry would otherwise allow. */
export const TOOL_SCRIPT_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  // Recursion would nest one script inside another without a useful bound.
  'tool_script',
  // These change or end the runtime which owns this script's pending calls.
  'restart_self',
  'sleep',
  'breathe',
  'switch_model',
  'clear_short_term_memory',
  'bubble_done',
  'bubble_wait_input',
])

export interface ToolScriptToolOptions {
  /** Resolves the current scope’s governed tool invocation entry point. */
  getTools: () => ScopedToolInvoker
  /** Working directory of the script subprocess. */
  cwd: string
  /** Project root used to resolve the Python interpreter; `cwd` when omitted. */
  pythonCwd?: string
  defaultTimeoutSeconds?: number
  maxTimeoutSeconds?: number
  maxCalls?: number
  maxConcurrency?: number
  /** Maximum explicitly emitted native blocks per script; defaults to 8. */
  maxContentBlocks?: number
  /** Maximum UTF-8 JSON bytes of explicitly emitted blocks; defaults to 8 MiB. */
  maxContentBytes?: number
  defaultOutputLimit?: number
  /**
   * Directory for full output dumps; defaults to `<cwd>/.coworker/tool_script`
   * so the model can read a spilled file with the ordinary workspace tools.
   */
  spillDir?: string
  /** Spill files kept per directory; defaults to 50. */
  spillMaxFiles?: number
  /** Spill files older than this are removed; defaults to seven days. */
  spillTtlMs?: number
  /** Refused child calls allowed before the script is aborted; defaults to 100. */
  maxRefusedCalls?: number
  /** Explicit interpreter, ahead of `resolvePython`; tests inject a fake path. */
  pythonExecutable?: string
}

type ScriptLanguage = 'js' | 'python'
type ScriptStatus = 'ok' | 'error' | 'timed_out' | 'aborted'
type ScriptErrorMode = 'return' | 'throw'
type ScriptFailureReason = 'call_limit' | 'forbidden' | 'rejected' | 'invalid' | 'content_limit'

interface ScriptFailure {
  name: string
  reason: ScriptFailureReason
  message: string
}

interface ScriptRunState {
  language: ScriptLanguage
  status: ScriptStatus
  startedAt: number
  totalCalls: number
  okCount: number
  errorCount: number
  toolCounts: Map<string, number>
  contentBlocks: NonNullable<ToolOutputObject['content_blocks']>
  availableBlocks: Map<string, NonNullable<ToolOutputObject['content_blocks']>>
  emittedBlocks: Set<string>
  contentBytes: number
  recalledMemoryIds: Set<string>
  blocked: Map<ScriptFailureReason, number>
  failures: ScriptFailure[]
  refusedCalls: number
  maxRefusedCalls: number
  seq: number
  maxCalls: number
  outputLimit: number
  parentCallId: string
  owner?: string
  semaphore: Semaphore
  abort: AbortController
}

interface CapturedOutput {
  stdout: StreamCapture
  stderr: StreamCapture
  spool: SpoolArea
  hasResult: boolean
  result?: unknown
  error?: string
}

/** In-memory prefix kept for previews; larger streams are spooled to disk. */
const STREAM_HEAD_LIMIT = 64 * 1024
/** In-memory suffix kept so truncated error/stderr previews preserve the tail. */
const STREAM_TAIL_LIMIT = 8 * 1024
/** Minimum output_limit at which truncated previews reserve tail space for diagnostics/results. */
const TAIL_RESERVE_MIN_LIMIT = 120
/** Best-effort fallback when a spool file cannot be created. */
const STREAM_FALLBACK_LIMIT = 1024 * 1024
/** Blocked calls listed in `[script_errors]`; the summary always counts all of them. */
const MAX_REPORTED_FAILURES = 12
const DEFAULT_MAX_CALLS = 200
const DEFAULT_MAX_CONCURRENCY = 6
const DEFAULT_OUTPUT_LIMIT = 8_000
const DEFAULT_SPILL_MAX_FILES = 50
const DEFAULT_SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_REFUSED_CALLS = 100
/** Timestamped run-bundle directory names (`YYMMDD-HHMMSS-<6-hex>`). */
const SPILL_BUNDLE_NAME = /^\d{6}-\d{6}-[a-f0-9]{6}$/
/** Legacy single-file spills pruned alongside run bundles. */
const LEGACY_SPILL_FILE_NAME = /^(?:[a-f0-9]{12}|run-.+)\.log$/

interface SpillFileRecord {
  name: string
  format: 'json' | 'text'
  chars: number
  lines: number
  bytes: number
  outline?: string
}

interface SpillBundleFiles {
  stdout?: SpillFileRecord
  result?: SpillFileRecord
  stderr?: SpillFileRecord
  error?: SpillFileRecord
}

interface SpillBundle {
  dir: string
  files: SpillBundleFiles
}

class ScriptAbortError extends Error {
  constructor() {
    super('tool_script aborted')
    this.name = 'ScriptAbortError'
  }
}

/** Lazily created temporary directory holding the stdout/stderr spool files. */
class SpoolArea {
  private dir: string | null = null
  private closed = false

  pathFor(name: string): string | null {
    if (this.closed) return null
    try {
      if (!this.dir) {
        this.dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-tool-script-spool-'))
      }
      return path.join(this.dir, name)
    } catch {
      return null
    }
  }

  dispose(): void {
    this.closed = true
    if (this.dir) {
      try {
        rmSync(this.dir, { recursive: true, force: true })
      } catch {
        // A leftover spool directory is harmless runtime debris.
      }
      this.dir = null
    }
  }
}

function copyFileContents(sourceFd: number, targetFd: number): void {
  const buffer = Buffer.alloc(64 * 1024)
  for (;;) {
    const read = readSync(sourceFd, buffer, 0, buffer.length, null)
    if (read <= 0) return
    writeSync(targetFd, buffer, 0, read)
  }
}

/**
 * Captures one script stream. The first 64 KiB stay in memory for previews and
 * the last 8 KiB stay for diagnostic tails; larger streams are spooled to disk
 * so a spilled payload can be written in full without holding the whole stream
 * in memory.
 */
class StreamCapture {
  head = ''
  tail = ''
  total = 0
  bytes = 0
  private newlineCount = 0
  private endedWithNewline = false
  private fd: number | null = null
  private spoolPath: string | null = null
  private spoolFailed = false
  private disposed = false

  constructor(
    private readonly area: SpoolArea,
    private readonly name: string,
  ) {}

  append(chunk: string): void {
    if (this.disposed || chunk.length === 0) return
    this.total += chunk.length
    this.bytes += Buffer.byteLength(chunk, 'utf8')
    for (let i = 0; i < chunk.length; i++) {
      if (chunk.charCodeAt(i) === 10) this.newlineCount += 1
    }
    this.endedWithNewline = chunk.charCodeAt(chunk.length - 1) === 10
    if (chunk.length >= STREAM_TAIL_LIMIT) {
      this.tail = sliceSafeTail(chunk, STREAM_TAIL_LIMIT)
    } else if (this.tail.length + chunk.length <= STREAM_TAIL_LIMIT) {
      this.tail += chunk
    } else {
      this.tail = sliceSafeTail(this.tail + chunk, STREAM_TAIL_LIMIT)
    }
    if (this.fd !== null) {
      writeSync(this.fd, chunk)
      return
    }
    if (!this.spoolFailed && this.head.length + chunk.length <= STREAM_HEAD_LIMIT) {
      this.head += chunk
      return
    }
    const prefix = this.head
    if (!this.spoolFailed) this.openSpool()
    if (this.fd !== null) {
      // The spool starts with the prefix already held in memory; the head keeps
      // the first 64 KiB as the preview even when the very first chunk is huge.
      writeSync(this.fd, prefix)
      writeSync(this.fd, chunk)
      this.head = sliceSafeHead(prefix + chunk, STREAM_HEAD_LIMIT)
      return
    }
    // The OS rejected a spool file; keep a bounded prefix and mark the loss.
    this.spoolFailed = true
    const room = STREAM_FALLBACK_LIMIT - this.head.length
    if (room > 0) this.head += sliceSafeHead(chunk, room)
  }

  get lineCount(): number {
    return this.total === 0 ? 0 : this.newlineCount + (this.endedWithNewline ? 0 : 1)
  }

  get lost(): boolean {
    return this.spoolFailed
  }

  writeTo(targetFd: number): void {
    if (this.fd !== null && this.spoolPath) {
      const sourceFd = openSync(this.spoolPath, 'r')
      try {
        copyFileContents(sourceFd, targetFd)
      } finally {
        closeSync(sourceFd)
      }
      return
    }
    if (this.head) writeSync(targetFd, this.head)
  }

  dispose(): void {
    this.disposed = true
    if (this.fd !== null) {
      try {
        closeSync(this.fd)
      } catch {
        // Best effort.
      }
      this.fd = null
    }
  }

  private openSpool(): void {
    const target = this.area.pathFor(`${this.name}.log`)
    if (!target) {
      this.spoolFailed = true
      return
    }
    try {
      this.fd = openSync(target, 'w')
      this.spoolPath = target
    } catch {
      this.fd = null
      this.spoolFailed = true
    }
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

function sliceSafeHead(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  let end = max
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function sliceSafeTail(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  let start = text.length - max
  const firstCode = text.charCodeAt(start)
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) start += 1
  return text.slice(start)
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let newlines = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) newlines += 1
  }
  return newlines + (text.charCodeAt(text.length - 1) === 10 ? 0 : 1)
}

function formatSpillStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yy = String(date.getFullYear()).slice(-2)
  return (
    `${yy}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

function formatKeyLabel(key: string): string {
  const clean = key.replace(/\s+/g, ' ').trim()
  return clean.length <= 28 ? clean : `${sliceSafeHead(clean, 27)}…`
}

function summarizeObjectKeys(record: Record<string, unknown>, annotateValues: boolean): string {
  const keys = Object.keys(record)
  if (keys.length === 0) return '{}'
  const maxKeys = 8
  const shown: string[] = []
  for (const key of keys.slice(0, maxKeys)) {
    const label = formatKeyLabel(key)
    if (!annotateValues) {
      shown.push(label)
      continue
    }
    const value = record[key]
    if (Array.isArray(value)) {
      shown.push(`${label}[${value.length}]`)
    } else if (isPlainRecord(value)) {
      shown.push(`${label}{${Object.keys(value).length}}`)
    } else {
      shown.push(label)
    }
  }
  if (keys.length > maxKeys) {
    shown.push(`+${keys.length - maxKeys}`)
  }
  return `{${shown.join(', ')}}`
}

function summarizeJsonShape(value: unknown): string {
  let outline: string
  if (value === null) {
    outline = 'null'
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      outline = 'array[0]'
    } else {
      const first = value[0]
      if (isPlainRecord(first)) {
        outline = `array[${value.length}] of object ${summarizeObjectKeys(first, false)}`
      } else if (Array.isArray(first)) {
        outline = `array[${value.length}] of array`
      } else {
        outline = `array[${value.length}] of ${valueType(first)}`
      }
    }
  } else if (isPlainRecord(value)) {
    outline = `object ${summarizeObjectKeys(value, true)}`
  } else {
    outline = typeof value
  }
  return outline.length <= 160 ? outline : `${sliceSafeHead(outline, 159)}…`
}

function formatResult(result: unknown): { text: string; isJson: boolean } {
  if (typeof result === 'string') return { text: result, isJson: false }
  try {
    const text = JSON.stringify(result, null, 2)
    if (typeof text === 'string') return { text, isJson: true }
    return { text: String(result), isJson: false }
  } catch {
    return { text: String(result), isJson: false }
  }
}

function writePrivateTextFile(filePath: string, content: string): void {
  const fd = openSync(filePath, 'w', 0o600)
  try {
    if (content) writeSync(fd, content)
  } finally {
    closeSync(fd)
  }
}

function writePrivateStreamFile(filePath: string, stream: StreamCapture): void {
  const fd = openSync(filePath, 'w', 0o600)
  try {
    stream.writeTo(fd)
  } finally {
    closeSync(fd)
  }
}

function oneLine(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`
}

function recordFailure(
  state: ScriptRunState,
  name: string,
  reason: ScriptFailureReason,
  message: string,
): void {
  state.blocked.set(reason, (state.blocked.get(reason) ?? 0) + 1)
  if (state.failures.length < MAX_REPORTED_FAILURES) {
    state.failures.push({ name, reason, message })
  }
}

/**
 * Runs one JS or Python script as a Node.js standard subprocess and bridges its
 * tool calls over newline-delimited JSON on a private fd 3. fd 1/fd 2 stay the
 * script's real stdout/stderr, so native writes cannot corrupt a protocol frame.
 */
export class ToolScriptBridge {
  private readonly options: ToolScriptToolOptions
  private readonly maxCalls: number
  private readonly maxConcurrency: number
  private readonly maxContentBlocks: number
  private readonly maxContentBytes: number
  private readonly defaultTimeoutSeconds: number
  private readonly maxTimeoutSeconds: number
  private readonly defaultOutputLimit: number
  private readonly spillDir: string
  private readonly spillMaxFiles: number
  private readonly spillTtlMs: number
  private readonly maxRefusedCalls: number

  constructor(options: ToolScriptToolOptions) {
    this.options = options
    this.maxCalls = nonNegativeInt(options.maxCalls, DEFAULT_MAX_CALLS)
    this.maxConcurrency = positiveInt(options.maxConcurrency, DEFAULT_MAX_CONCURRENCY)
    this.maxContentBlocks = nonNegativeInt(options.maxContentBlocks, 8)
    this.maxContentBytes = nonNegativeInt(options.maxContentBytes, 8 * 1024 * 1024)
    this.maxTimeoutSeconds = Math.max(1, nonNegativeInt(options.maxTimeoutSeconds, 300))
    this.defaultTimeoutSeconds = Math.min(
      positiveInt(options.defaultTimeoutSeconds, 60),
      this.maxTimeoutSeconds,
    )
    this.defaultOutputLimit = Math.min(
      PAGE_CHAR_MAX,
      Math.max(1, nonNegativeInt(options.defaultOutputLimit, DEFAULT_OUTPUT_LIMIT)),
    )
    this.spillDir = path.resolve(
      options.cwd,
      options.spillDir ?? path.join('.coworker', 'tool_script'),
    )
    this.spillMaxFiles = nonNegativeInt(options.spillMaxFiles, DEFAULT_SPILL_MAX_FILES)
    this.spillTtlMs = nonNegativeInt(options.spillTtlMs, DEFAULT_SPILL_TTL_MS)
    this.maxRefusedCalls = nonNegativeInt(options.maxRefusedCalls, DEFAULT_MAX_REFUSED_CALLS)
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
    const rawOnError =
      args['on_error'] === undefined || args['on_error'] === null
        ? 'throw'
        : String(args['on_error']).trim().toLowerCase()
    if (rawOnError !== 'return' && rawOnError !== 'throw') {
      return {
        content: tr('tool_result.tool_script.unsupported_on_error', {
          value: String(args['on_error']),
        }),
        is_error: true,
      }
    }
    const onError: ScriptErrorMode = rawOnError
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
      onError,
      ctx,
      parentCallId: ctx.toolCallId ?? 'tool_script',
    })
  }

  private run(params: {
    code: string
    language: ScriptLanguage
    timeoutSeconds: number
    outputLimit: number
    onError: ScriptErrorMode
    ctx: ToolContext
    parentCallId: string
  }): Promise<ToolOutputObject> {
    const state: ScriptRunState = {
      language: params.language,
      status: 'ok',
      startedAt: Date.now(),
      totalCalls: 0,
      okCount: 0,
      errorCount: 0,
      toolCounts: new Map(),
      contentBlocks: [],
      availableBlocks: new Map(),
      emittedBlocks: new Set(),
      contentBytes: 0,
      recalledMemoryIds: new Set(),
      blocked: new Map(),
      failures: [],
      refusedCalls: 0,
      maxRefusedCalls: this.maxRefusedCalls,
      seq: 0,
      maxCalls: this.maxCalls,
      outputLimit: params.outputLimit,
      parentCallId: params.parentCallId,
      owner: params.ctx.owner,
      semaphore: new Semaphore(this.maxConcurrency),
      abort: new AbortController(),
    }
    const spool = new SpoolArea()
    const captured: CapturedOutput = {
      stdout: new StreamCapture(spool, 'stdout'),
      stderr: new StreamCapture(spool, 'stderr'),
      spool,
      hasResult: false,
    }

    if (params.ctx.signal?.aborted) {
      return Promise.resolve(
        this.buildResult(state, captured, 'aborted', tr('tool_result.tool_script.aborted')),
      )
    }

    return new Promise<ToolOutputObject>((resolve) => {
      let settled = false
      let child: ChildProcess | undefined
      const timers: { timeout?: NodeJS.Timeout; done?: NodeJS.Timeout } = {}
      let frameBuffer = ''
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
        if (settled || doneStatus !== null) return
        const trimmed = line.trim()
        if (!trimmed) return
        let message: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!isPlainRecord(parsed)) {
            captured.stderr.append(`${trimmed}\n`)
            return
          }
          message = parsed
        } catch {
          // Only the bootstrap writes fd 3; a stray line there is still kept as
          // output rather than allowed to corrupt the protocol.
          captured.stderr.append(`${trimmed}\n`)
          return
        }

        const type = message['type']
        if (type === 'call') {
          void this.handleCall(
            state,
            child,
            send,
            message['id'],
            message['name'],
            message['args'],
            () => {
              settle(
                'error',
                tr('tool_result.tool_script.refused_limit', { max: state.maxRefusedCalls }),
                { kill: true },
              )
            },
          )
          return
        }
        if (type === 'emit') {
          const result = this.emitBlocks(state, message['result_id'], message['indices'])
          send({ type: 'reply', id: message['id'], ...result })
          if (result.is_error && ++state.refusedCalls >= state.maxRefusedCalls) {
            settle(
              'error',
              tr('tool_result.tool_script.refused_limit', { max: state.maxRefusedCalls }),
              { kill: true },
            )
          }
          return
        }
        if (type === 'list') {
          send({ type: 'list_reply', id: message['id'], tools: this.allowedToolNames() })
          return
        }
        if (type === 'done') {
          // Output is collected from fd 1/fd 2 by the parent, so the done frame
          // carries only the result and status: user code that writes directly to
          // the OS stdout cannot spoof or corrupt this protocol on fd 3.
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
          env:
            params.language === 'python'
              ? { ...process.env, ...UTF8_ENV, PYTHONUNBUFFERED: '1' }
              : process.env,
          // fd 3 is the private JSON-line protocol channel. fd 1/fd 2 stay the
          // script's real stdout/stderr, so native writes and inherited child
          // processes cannot interleave with a protocol frame.
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      } catch (error) {
        settle('error', this.startFailure(params.language, command, error))
        return
      }

      const protocol = child.stdio[3] as Readable | null
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      protocol?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (!settled) captured.stdout.append(chunk)
      })
      child.stderr?.on('data', (chunk: string) => {
        if (!settled) captured.stderr.append(chunk)
      })
      protocol?.on('data', (chunk: string) => {
        if (settled) return
        frameBuffer += chunk
        let newline = frameBuffer.indexOf('\n')
        while (newline !== -1) {
          const line = frameBuffer.slice(0, newline)
          frameBuffer = frameBuffer.slice(newline + 1)
          handleLine(line)
          newline = frameBuffer.indexOf('\n')
        }
      })
      child.stdout?.on('error', () => {})
      child.stderr?.on('error', () => {})
      child.stdin?.on('error', () => {})
      protocol?.on('error', () => {})

      child.on('error', (error) => {
        if (doneStatus !== null) {
          settle(doneStatus, doneError)
          return
        }
        settle('error', this.startFailure(params.language, command, error))
      })
      child.on('close', (exitCode) => {
        if (settled) return
        if (frameBuffer.trim()) {
          captured.stderr.append(`${frameBuffer}\n`)
          frameBuffer = ''
        }
        if (doneStatus !== null) {
          settle(doneStatus, doneError)
          return
        }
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
        onError: params.onError,
        labels: {
          circular: tr('tool_result.tool_script.circular_reference'),
          // Left unrendered: each runtime fills {{name}}/{{type}} itself.
          invalid_args: tr('tool_result.tool_script.invalid_args'),
          invalid_parallel: tr('tool_result.tool_script.invalid_parallel'),
          no_init: tr('tool_result.tool_script.no_init'),
          serialization_failed: tr('tool_result.tool_script.serialization_failed'),
          aborted: tr('tool_result.tool_script.aborted'),
          tool_failed: tr('tool_result.tool_script.tool_failed'),
          unknown_tool: tr('tool_result.tool_script.unknown_tool'),
          args_serialization_failed: tr('tool_result.tool_script.args_serialization_failed'),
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
    const registry = this.options.getTools()
    return registry
      .names()
      .filter((name) => registry.isAvailable(name) && !TOOL_SCRIPT_FORBIDDEN_TOOLS.has(name))
  }

  private async handleCall(
    state: ScriptRunState,
    child: ChildProcess | undefined,
    send: (frame: unknown) => void,
    id: unknown,
    rawName: unknown,
    rawArgs: unknown,
    onRefusalLimit: () => void,
  ): Promise<void> {
    const reply = (value: {
      ok: boolean
      is_error: boolean
      content: string
      content_blocks?: ToolOutputObject['content_blocks']
      result_id?: string
    }): void => {
      send({
        type: 'reply',
        id,
        ...value,
      })
    }
    const fail = (content: string): void => {
      reply({ ok: false, is_error: true, content })
    }
    // A call that never reached the tool is tracked separately from a tool that
    // ran and returned an error, so quota/allowlist refusals stay visible in the
    // summary even when the script ignores the reply.
    const reject = (toolName: string, reason: ScriptFailureReason, content: string): void => {
      recordFailure(state, toolName, reason, content)
      fail(content)
      state.refusedCalls += 1
      if (state.refusedCalls >= state.maxRefusedCalls) onRefusalLimit()
    }

    if (typeof rawName !== 'string' || rawName.trim() === '') {
      reject('<unnamed>', 'invalid', tr('tool_result.tool_script.invalid_name'))
      return
    }
    const name = rawName.trim()

    let args: Record<string, unknown>
    if (rawArgs === undefined || rawArgs === null) {
      args = {}
    } else if (isPlainRecord(rawArgs)) {
      args = rawArgs
    } else {
      reject(
        name,
        'invalid',
        tr('tool_result.tool_script.invalid_args', { name, type: valueType(rawArgs) }),
      )
      return
    }

    if (TOOL_SCRIPT_FORBIDDEN_TOOLS.has(name)) {
      reject(name, 'forbidden', tr('tool_result.tool_script.tool_forbidden', { name }))
      return
    }

    const registry = this.options.getTools()
    if (!registry.isAvailable(name)) {
      const rejectedId = `${state.parentCallId}:script:rejected:${state.seq + 1}`
      try {
        const rejected = await registry.invoke(rejectedId, name, args, {
          signal: state.abort.signal,
          owner: this.ownerOf(state),
          inline: true,
          toolCallId: rejectedId,
        })
        reject(name, 'rejected', rejected.content)
      } catch {
        reject(name, 'rejected', trCore('tools.framework.unknown', { name }))
      }
      return
    }

    if (state.maxCalls > 0 && state.totalCalls >= state.maxCalls) {
      reject(name, 'call_limit', tr('tool_result.tool_script.call_limit', { max: state.maxCalls }))
      return
    }
    // Reserve the call budget before awaiting the concurrency semaphore.
    state.totalCalls += 1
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
      if (state.abort.signal.aborted || child?.stdin?.destroyed) {
        fail(tr('tool_result.tool_script.aborted'))
        return
      }
      const result = await registry.invoke(subCallId, name, args, {
        signal: state.abort.signal,
        owner: this.ownerOf(state),
        inline: true,
        toolCallId: subCallId,
      })
      const resultId = result.content_blocks ? randomBytes(12).toString('hex') : undefined
      if (resultId) state.availableBlocks.set(resultId, result.content_blocks!)
      for (const memoryId of result.recalled_memory_ids ?? []) {
        state.recalledMemoryIds.add(memoryId)
      }
      state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1)
      if (result.is_error) state.errorCount += 1
      else state.okCount += 1
      reply({
        ok: !result.is_error,
        is_error: result.is_error,
        content: result.content,
        ...(result.content_blocks
          ? { content_blocks: result.content_blocks, result_id: resultId }
          : {}),
      })
    } catch (error) {
      state.errorCount += 1
      state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1)
      fail(error instanceof Error ? error.message : String(error))
    } finally {
      release?.()
    }
  }

  private emitBlocks(state: ScriptRunState, rawId: unknown, rawIndices: unknown) {
    const reject = (reason: 'invalid' | 'content_limit', content: string) => {
      recordFailure(state, 'tools.emit', reason, content)
      return { ok: false, is_error: true, content }
    }
    const blocks = typeof rawId === 'string' ? state.availableBlocks.get(rawId) : undefined
    if (!blocks || state.abort.signal.aborted) {
      return reject('invalid', tr('tool_result.tool_script.emit_invalid'))
    }
    const indices = rawIndices === undefined ? blocks.map((_, index) => index) : rawIndices
    if (
      !Array.isArray(indices) ||
      indices.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= blocks.length)
    ) {
      return reject('invalid', tr('tool_result.tool_script.emit_invalid'))
    }
    const selected = [...new Set(indices as number[])].filter(
      (index) => !state.emittedBlocks.has(`${rawId}:${index}`),
    )
    const bytes = selected.reduce(
      (total, index) => total + Buffer.byteLength(JSON.stringify(blocks[index]), 'utf8'),
      0,
    )
    if (
      state.contentBlocks.length + selected.length > this.maxContentBlocks ||
      state.contentBytes + bytes > this.maxContentBytes
    ) {
      return reject(
        'content_limit',
        tr('tool_result.tool_script.emit_limit', {
          blocks: this.maxContentBlocks,
          bytes: this.maxContentBytes,
        }),
      )
    }
    for (const index of selected) {
      state.contentBlocks.push(blocks[index]!)
      state.emittedBlocks.add(`${rawId}:${index}`)
    }
    state.contentBytes += bytes
    return {
      ok: true,
      is_error: false,
      content: tr('tool_result.tool_script.emit_ok', { count: selected.length }),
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
    try {
      const stdoutLen = captured.stdout.total
      const stderrLen = captured.stderr.total
      const hasStdout = stdoutLen > 0
      const hasStderr = stderrLen > 0
      const formattedResult = captured.hasResult ? formatResult(captured.result) : null
      const resultValue = formattedResult ? formattedResult.text : ''
      const resultIsJson = formattedResult ? formattedResult.isJson : false
      const resultLen = captured.hasResult ? resultValue.length : 0
      const errorLine =
        status !== 'ok' ? errorText || captured.error || tr('tool_result.tool_script.failed') : ''
      const noOutput = tr('tool_result.tool_script.no_output')

      let bodyLen = 0
      if (hasStdout) bodyLen += stdoutLen
      if (captured.hasResult) {
        if (hasStdout) bodyLen += 1
        bodyLen += resultLen
      }
      const beforeStderr = bodyLen
      if (hasStderr) bodyLen += (bodyLen > 0 ? 2 : 0) + 9 + stderrLen // '\n\n[stderr]\n'
      const beforeError = bodyLen
      if (errorLine) bodyLen += (bodyLen > 0 ? 1 : 0) + errorLine.length
      const emptyBody = bodyLen === 0
      if (emptyBody) bodyLen = noOutput.length

      let preview = ''
      if (hasStdout) preview += captured.stdout.head
      if (captured.hasResult) {
        if (hasStdout) preview += '\n'
        preview += resultValue
      }
      if (hasStderr) {
        if (preview.length > 0) preview += '\n\n'
        preview += '[stderr]\n'
        preview += captured.stderr.head
      }
      if (errorLine) {
        if (preview.length > 0) preview += '\n'
        preview += errorLine
      }
      if (emptyBody) preview = noOutput

      const duration = Math.max(0, (Date.now() - state.startedAt) / 1000).toFixed(1)
      const sortedToolCounts = [...state.toolCounts.entries()].sort(([left], [right]) =>
        left.localeCompare(right),
      )
      const sortedBlocked = [...state.blocked.entries()].sort(([left], [right]) =>
        left.localeCompare(right),
      )
      const tools = sortedToolCounts.map(([name, count]) => `${name}:${count}`).join(', ')
      const blocked = sortedBlocked.map(([reason, count]) => `${reason}:${count}`).join(',')
      const footer =
        `\n---\n[script_summary] language=${state.language} status=${status} ` +
        `duration=${duration}s calls=${state.totalCalls} ` +
        `(ok=${state.okCount}, error=${state.errorCount})` +
        (blocked ? ` blocked=${blocked}` : '') +
        ` tools=${tools} blocks=${state.contentBlocks.length} block_bytes=${state.contentBytes}`

      // Refused calls (quota, allowlist, bad arguments) are reported after the
      // summary so the body before `---` stays parseable script output, and they
      // stay visible even when the script ignores the returned error.
      const failures = this.failureSection(state)
      let shown = preview
      if (bodyLen > state.outputLimit) {
        const previewText = this.buildTruncatedPreview({
          preview,
          outputLimit: state.outputLimit,
          stdoutLen,
          stderrLen,
          hasStdout,
          hasResult: captured.hasResult,
          hasStderr,
          resultValue,
          stderrTail: captured.stderr.tail,
          errorLine,
          beforeStderr,
          beforeError,
        })
        const saved =
          captured.stdout.lost || captured.stderr.lost
            ? undefined
            : this.writeSpill(state, captured, {
                status,
                duration,
                sortedToolCounts,
                sortedBlocked,
                hasStdout,
                hasStderr,
                hasResult: captured.hasResult,
                resultValue,
                resultIsJson,
                resultOutline: resultIsJson ? summarizeJsonShape(captured.result) : undefined,
                errorLine,
              })
        const notice = saved
          ? tr('tool_result.tool_script.truncated_saved', {
              shown: previewText.length,
              total: bodyLen,
              path: saved.dir,
              files: this.formatSpillFileLines(saved.files),
            })
          : tr('tool_result.tool_script.truncated', { shown: previewText.length, total: bodyLen })
        shown = `${previewText}\n${notice}`
      }

      const recalled = [...state.recalledMemoryIds]
      const content = shown + footer + (failures ? `\n${failures}` : '')
      return {
        content,
        is_error: status !== 'ok',
        ...(state.contentBlocks.length > 0
          ? { content_blocks: [{ type: 'text', text: content }, ...state.contentBlocks] }
          : {}),
        ...(recalled.length > 0 ? { recalled_memory_ids: recalled } : {}),
      }
    } finally {
      captured.stdout.dispose()
      captured.stderr.dispose()
      captured.spool.dispose()
    }
  }

  private failureSection(state: ScriptRunState): string {
    if (state.failures.length === 0) return ''
    const lines = state.failures.map(
      (failure) => `- ${failure.name}: ${failure.reason} - ${oneLine(failure.message)}`,
    )
    const total = [...state.blocked.values()].reduce((sum, count) => sum + count, 0)
    if (total > state.failures.length) {
      lines.push(
        `- ${tr('tool_result.tool_script.errors_more', { count: total - state.failures.length })}`,
      )
    }
    return `${tr('tool_result.tool_script.errors_header')}\n${lines.join('\n')}`
  }

  /**
   * Builds the inline preview for an over-limit run while keeping total length
   * within `outputLimit`. When `stdout` or `stderr` pushes errors, `stderr`
   * diagnostics, or a return value past `outputLimit`, reserves up to 35% of
   * the budget for a diagnostic/result tail so the model sees why a script
   * failed or what it returned without an extra turn.
   */
  private buildTruncatedPreview(params: {
    preview: string
    outputLimit: number
    stdoutLen: number
    stderrLen: number
    hasStdout: boolean
    hasResult: boolean
    hasStderr: boolean
    resultValue: string
    stderrTail: string
    errorLine: string
    beforeStderr: number
    beforeError: number
  }): string {
    const {
      preview,
      outputLimit,
      stdoutLen,
      stderrLen,
      hasStdout,
      hasResult,
      hasStderr,
      resultValue,
      stderrTail,
      errorLine,
      beforeStderr,
      beforeError,
    } = params
    const stderrEnd = hasStderr ? beforeStderr + (beforeStderr > 0 ? 2 : 0) + 9 + stderrLen : 0
    const errorEnd = errorLine ? beforeError + (beforeError > 0 ? 1 : 0) + errorLine.length : 0
    const stderrTruncated = hasStderr && stderrEnd > outputLimit
    const errorTruncated = errorLine.length > 0 && errorEnd > outputLimit
    const resultHiddenByStdout = hasStdout && hasResult && stdoutLen >= outputLimit

    if (
      outputLimit < TAIL_RESERVE_MIN_LIMIT ||
      (!stderrTruncated && !errorTruncated && !resultHiddenByStdout)
    ) {
      return sliceSafeHead(preview, outputLimit)
    }

    const separator = '\n...\n'
    const maxTailBudget = Math.max(40, Math.floor((outputLimit - separator.length) * 0.35))
    let remainingTail = maxTailBudget

    const headAlreadyStartsWithStderr = !hasStdout && !hasResult && hasStderr
    const stderrHeader = headAlreadyStartsWithStderr ? '' : '[stderr]\n'

    let errorChunk = ''
    let stderrChunk = ''
    if (errorTruncated && stderrTruncated) {
      // Share the tail budget fairly so a verbose stack trace cannot starve
      // stderr, while short stderr returns unused space to the error text.
      const sep = 1
      const usable = Math.max(0, remainingTail - sep)
      const stderrMaxNeeded = stderrHeader.length + stderrTail.length
      const errorShare = Math.max(
        Math.min(errorLine.length, Math.floor(usable * 0.55)),
        usable - stderrMaxNeeded,
      )
      const errorBudget = Math.min(errorLine.length, Math.max(0, errorShare))
      errorChunk = sliceSafeHead(errorLine, errorBudget)
      const stderrAvail = usable - errorChunk.length - stderrHeader.length
      if (stderrAvail > 0) {
        const tailText = sliceSafeTail(stderrTail, stderrAvail)
        if (tailText) stderrChunk = `${stderrHeader}${tailText}`
      }
      remainingTail -= errorChunk.length + (stderrChunk ? stderrChunk.length + sep : 0)
    } else if (errorTruncated && remainingTail > 0) {
      errorChunk = sliceSafeHead(errorLine, remainingTail)
      remainingTail -= errorChunk.length
    } else if (stderrTruncated && remainingTail > 0) {
      const avail = remainingTail - stderrHeader.length
      if (avail > 0) {
        const tailText = sliceSafeTail(stderrTail, avail)
        if (tailText) {
          stderrChunk = `${stderrHeader}${tailText}`
          remainingTail -= stderrChunk.length
        }
      }
    }

    let resultChunk = ''
    if (resultHiddenByStdout && resultValue.length > 0 && remainingTail > 0) {
      const nextSep = stderrChunk ? 2 : errorChunk ? 1 : 0
      const header = '[result]\n'
      const avail = remainingTail - nextSep - header.length
      if (avail > 0) {
        const snippet = sliceSafeHead(resultValue, avail)
        if (snippet) resultChunk = `${header}${snippet}`
      }
    }

    const tailParts: string[] = []
    if (resultChunk) tailParts.push(resultChunk)
    if (stderrChunk) tailParts.push(stderrChunk)
    let tail = tailParts.join('\n\n')
    if (errorChunk) {
      tail = tail ? `${tail}\n${errorChunk}` : errorChunk
    }
    if (!tail) return sliceSafeHead(preview, outputLimit)

    const headBudget = outputLimit - separator.length - tail.length
    if (headBudget <= 0) return sliceSafeHead(tail, outputLimit)
    return `${sliceSafeHead(preview, headBudget)}${separator}${tail}`
  }

  private formatSpillFileLines(files: SpillBundleFiles): string {
    const lines: string[] = []
    for (const entry of [files.stdout, files.result, files.stderr, files.error]) {
      if (!entry) continue
      if (entry.format === 'json' && entry.outline) {
        lines.push(
          tr('tool_result.tool_script.spill_file_entry_json', {
            name: entry.name,
            chars: entry.chars,
            lines: entry.lines,
            outline: entry.outline,
          }),
        )
      } else {
        lines.push(
          tr('tool_result.tool_script.spill_file_entry', {
            name: entry.name,
            chars: entry.chars,
            lines: entry.lines,
          }),
        )
      }
    }
    lines.push(tr('tool_result.tool_script.spill_meta_entry'))
    return lines.join('\n')
  }

  /**
   * Persists an over-limit run as a timestamped directory bundle split by
   * stream (`stdout.log`, `result.json`/`result.txt`, `stderr.log`,
   * `error.txt`, plus `meta.json`) so each stream stays cleanly parseable and
   * streams are copied from spool files without full-output RAM buffering.
   */
  private writeSpill(
    state: ScriptRunState,
    captured: CapturedOutput,
    meta: {
      status: ScriptStatus
      duration: string
      sortedToolCounts: Array<[string, number]>
      sortedBlocked: Array<[ScriptFailureReason, number]>
      hasStdout: boolean
      hasStderr: boolean
      hasResult: boolean
      resultValue: string
      resultIsJson: boolean
      resultOutline?: string
      errorLine: string
    },
  ): SpillBundle | undefined {
    let bundleDir: string | null = null
    try {
      mkdirSync(this.spillDir, { recursive: true })
      const stamp = formatSpillStamp(new Date(state.startedAt))
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = path.join(this.spillDir, `${stamp}-${randomBytes(3).toString('hex')}`)
        try {
          mkdirSync(candidate, { mode: 0o700 })
          bundleDir = candidate
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
      if (bundleDir === null) return undefined

      const files: SpillBundleFiles = {}
      if (meta.hasStdout) {
        writePrivateStreamFile(path.join(bundleDir, 'stdout.log'), captured.stdout)
        files.stdout = {
          name: 'stdout.log',
          format: 'text',
          chars: captured.stdout.total,
          lines: captured.stdout.lineCount,
          bytes: captured.stdout.bytes,
        }
      }
      if (meta.hasResult) {
        const name = meta.resultIsJson ? 'result.json' : 'result.txt'
        writePrivateTextFile(path.join(bundleDir, name), meta.resultValue)
        files.result = {
          name,
          format: meta.resultIsJson ? 'json' : 'text',
          chars: meta.resultValue.length,
          lines: countLines(meta.resultValue),
          bytes: Buffer.byteLength(meta.resultValue, 'utf8'),
          ...(meta.resultOutline ? { outline: meta.resultOutline } : {}),
        }
      }
      if (meta.hasStderr) {
        writePrivateStreamFile(path.join(bundleDir, 'stderr.log'), captured.stderr)
        files.stderr = {
          name: 'stderr.log',
          format: 'text',
          chars: captured.stderr.total,
          lines: captured.stderr.lineCount,
          bytes: captured.stderr.bytes,
        }
      }
      if (meta.errorLine) {
        writePrivateTextFile(path.join(bundleDir, 'error.txt'), meta.errorLine)
        files.error = {
          name: 'error.txt',
          format: 'text',
          chars: meta.errorLine.length,
          lines: countLines(meta.errorLine),
          bytes: Buffer.byteLength(meta.errorLine, 'utf8'),
        }
      }

      const manifest = {
        schema_version: 1,
        language: state.language,
        status: meta.status,
        started_at: new Date(state.startedAt).toISOString(),
        duration_seconds: Number(meta.duration),
        calls: {
          total: state.totalCalls,
          ok: state.okCount,
          error: state.errorCount,
          tools: Object.fromEntries(meta.sortedToolCounts),
          ...(meta.sortedBlocked.length > 0
            ? { blocked: Object.fromEntries(meta.sortedBlocked) }
            : {}),
        },
        emitted_blocks: {
          count: state.contentBlocks.length,
          bytes: state.contentBytes,
        },
        ...(meta.errorLine ? { error: meta.errorLine } : {}),
        ...(state.failures.length > 0
          ? {
              failures: state.failures.map((failure) => ({
                name: failure.name,
                reason: failure.reason,
                message: oneLine(failure.message),
              })),
            }
          : {}),
        files,
      }
      writePrivateTextFile(
        path.join(bundleDir, 'meta.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
      )
      this.pruneSpills(bundleDir)
      return { dir: bundleDir, files }
    } catch {
      if (bundleDir !== null) {
        try {
          rmSync(bundleDir, { recursive: true, force: true })
        } catch {
          // A partial bundle directory is harmless runtime debris.
        }
      }
      return undefined
    }
  }

  /** Keeps spill bundles (and legacy spill logs) bounded by count and age; best effort only. */
  private pruneSpills(keepPath: string): void {
    try {
      const now = Date.now()
      const entries = readdirSync(this.spillDir, { withFileTypes: true })
        .filter(
          (entry) =>
            (entry.isDirectory() && SPILL_BUNDLE_NAME.test(entry.name)) ||
            (entry.isFile() && LEGACY_SPILL_FILE_NAME.test(entry.name)),
        )
        .map((entry) => {
          const full = path.join(this.spillDir, entry.name)
          try {
            return { full, isDir: entry.isDirectory(), mtime: statSync(full).mtimeMs }
          } catch {
            return null
          }
        })
        .filter((entry): entry is { full: string; isDir: boolean; mtime: number } => entry !== null)
        .sort((left, right) => right.mtime - left.mtime)
      entries.forEach((entry, index) => {
        if (entry.full === keepPath) return
        const fresh = index < this.spillMaxFiles && now - entry.mtime < this.spillTtlMs
        if (fresh) return
        try {
          if (entry.isDir) {
            rmSync(entry.full, { recursive: true, force: true })
          } else {
            unlinkSync(entry.full)
          }
        } catch {
          // A model may be reading it; leaving one entry is harmless.
        }
      })
    } catch {
      // Missing/unreadable spill directory: nothing to prune.
    }
  }
}

export function buildToolScriptDefinition(rawDefaultOutputLimit?: number): ToolDefinition {
  const defaultOutputLimit = Math.min(
    PAGE_CHAR_MAX,
    Math.max(1, nonNegativeInt(rawDefaultOutputLimit, DEFAULT_OUTPUT_LIMIT)),
  )
  return {
    name: 'tool_script',
    activityKind: 'explore',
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
        on_error: {
          type: 'string',
          enum: ['throw', 'return'],
          default: 'throw',
          description: tr('tool_schema.parameter.tool_script.on_error'),
        },
      },
      required: ['code'],
    },
  }
}

export function describeToolScriptRuntimeState(options: {
  defaultOutputLimit?: number
  defaultTimeoutSeconds?: number
  maxTimeoutSeconds?: number
  maxCalls?: number
}): string {
  const defaultOutputLimit = Math.min(
    PAGE_CHAR_MAX,
    Math.max(1, nonNegativeInt(options.defaultOutputLimit, DEFAULT_OUTPUT_LIMIT)),
  )
  const maxTimeout = Math.max(1, nonNegativeInt(options.maxTimeoutSeconds, 300))
  const defaultTimeout = Math.min(positiveInt(options.defaultTimeoutSeconds, 60), maxTimeout)
  const maxCalls = nonNegativeInt(options.maxCalls, DEFAULT_MAX_CALLS)
  return tr('tool_state.tool_script.runtime', {
    default_output_limit: defaultOutputLimit,
    default_timeout_seconds: defaultTimeout,
    max_timeout_seconds: maxTimeout,
    max_calls: maxCalls === 0 ? tr('tool_state.tool_script.unlimited') : String(maxCalls),
  })
}

export function createToolScriptTool(options: ToolScriptToolOptions): Tool {
  const bridge = new ToolScriptBridge(options)
  return localizeToolScriptTool({
    definition: buildToolScriptDefinition(options.defaultOutputLimit),
    prefixHooks: {
      describeRuntimeState: () => describeToolScriptRuntimeState(options),
    },
    async execute(args, ctx = {}) {
      return bridge.execute(args, ctx)
    },
  })
}

const JS_BOOTSTRAP = `
'use strict';
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const readline = require('node:readline');
const labels = {
  circular: '',
  invalid_args: '',
  invalid_parallel: '',
  no_init: '',
  serialization_failed: '',
  aborted: '',
  tool_failed: '',
  unknown_tool: '',
  args_serialization_failed: '',
};
let allowed = new Set();
let throwOnError = false;
function label(key, values) {
  let text = labels[key] || '';
  for (const [name, value] of Object.entries(values)) {
    text = text.split('{{' + name + '}}').join(String(value));
  }
  return text;
}
function writeProtocol(text) {
  const data = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < data.length) {
    try {
      offset += fs.writeSync(3, data, offset, data.length - offset);
    } catch (error) {
      if (error && error.code === 'EAGAIN') continue;
      throw error;
    }
  }
}
let nextId = 1;
const pending = new Map();
function request(message) {
  const id = nextId++;
  message.id = id;
  let line;
  try {
    line = JSON.stringify(message) + '\\n';
  } catch (_err) {
    // Circular/BigInt args would otherwise leave this promise pending forever.
    return Promise.resolve({
      ok: false,
      is_error: true,
      content: labels.args_serialization_failed,
    });
  }
  return new Promise((resolve) => {
    pending.set(id, resolve);
    try {
      writeProtocol(line);
    } catch (_err) {
      pending.delete(id);
      resolve({ ok: false, is_error: true, content: labels.aborted });
    }
  });
}
function normalizeCall(reply) {
  return {
    ok: reply.ok === true,
    is_error: reply.is_error === true,
    content: reply.content === undefined ? '' : String(reply.content),
    ...(Array.isArray(reply.content_blocks) ? { content_blocks: reply.content_blocks, result_id: reply.result_id } : {}),
  };
}
function normalizeList(reply) {
  return Array.isArray(reply.tools) ? reply.tools.map(String) : [];
}
class ToolCallError extends Error {
  constructor(name, content) {
    super(label('tool_failed', { name, content }));
    this.name = 'ToolCallError';
    this.toolName = name;
  }
}
function invoke(name, args) {
  const toolName = String(name);
  return request({
    type: 'call',
    name: toolName,
    args: args === undefined || args === null ? {} : args,
  })
    .then(normalizeCall)
    .then((result) => {
      if (throwOnError && result.is_error) throw new ToolCallError(toolName, result.content);
      return result;
    });
}
function requireTool(name, args) {
  const toolName = String(name);
  return invoke(name, args).then((result) => {
    if (result.is_error) throw new ToolCallError(toolName, result.content);
    return result;
  });
}
function emit(result, indices) {
  return request({ type: 'emit', result_id: result && result.result_id, indices })
    .then(normalizeCall)
    .then(reply => {
      if (throwOnError && reply.is_error) throw new ToolCallError('tools.emit', reply.content);
      return reply;
    });
}
const helperNames = ['call', 'require', 'list', 'names', 'has', 'emit'];
const helpers = new Set(helperNames);
function isExposed(property) {
  return (
    typeof property === 'string' &&
    property !== 'then' &&
    (helpers.has(property) || allowed.has(property))
  );
}
// Only names in the init list exist as properties, so an unknown name reads as
// undefined and typeof tools.x === 'function' is truthful. tools.call('x') still
// reaches the parent for an authoritative unknown-tool error.
function lookup(property) {
  if (typeof property === 'symbol') return undefined;
  if (property === 'then') return undefined;
  if (property === 'call') return invoke;
  if (property === 'require') return requireTool;
  if (property === 'emit') return emit;
  if (property === 'list') return () => request({ type: 'list' }).then(normalizeList);
  if (property === 'names') return Object.freeze([...allowed]);
  if (property === 'has') return (name) => allowed.has(String(name));
  if (!allowed.has(property)) return undefined;
  return (args) => invoke(property, args);
}
const tools = new Proxy(
  {},
  {
    get(_target, property) {
      return lookup(property);
    },
    has(_target, property) {
      return isExposed(property);
    },
    ownKeys() {
      return [...new Set([...helperNames, ...allowed])].filter(isExposed);
    },
    getOwnPropertyDescriptor(_target, property) {
      if (!isExposed(property)) return undefined;
      return { configurable: true, enumerable: true, value: lookup(property) };
    },
  },
);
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
// stdout/stderr are real pipes, so flush their queued writes before exiting.
function exitAfterFlush() {
  let remaining = 2;
  let exited = false;
  const step = () => {
    if (exited || (remaining -= 1) > 0) return;
    exited = true;
    process.exit(0);
  };
  try {
    process.stdout.write('', step);
  } catch (_err) {
    step();
  }
  try {
    process.stderr.write('', step);
  } catch (_err) {
    step();
  }
  const timer = setTimeout(step, 250);
  if (timer.unref) timer.unref();
}
function sendDone(payload) {
  if (finished) return;
  finished = true;
  let line;
  try {
    line = JSON.stringify(payload) + '\\n';
  } catch (_err) {
    line =
      JSON.stringify({ type: 'done', ok: false, error: labels.serialization_failed }) + '\\n';
  }
  try {
    writeProtocol(line);
  } catch (_err) {
    // The parent is gone; exiting is the only remaining option.
  }
  exitAfterFlush();
}
function fail(error) {
  const text = error && error.stack ? String(error.stack) : String(error);
  sendDone({ type: 'done', ok: false, error: text });
}
async function run(init) {
  if (init.labels) Object.assign(labels, init.labels);
  if (Array.isArray(init.tools)) allowed = new Set(init.tools.map(String));
  throwOnError = init.onError === 'throw';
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
import errno
import json
import os
import sys
import threading
import traceback

_raw_stdin = sys.stdin
_write_lock = threading.Lock()
_labels = {
    "invalid_args": "",
    "invalid_parallel": "",
    "no_init": "",
    "aborted": "",
    "tool_failed": "",
    "unknown_tool": "",
    "args_serialization_failed": "",
}
_allowed = set()
_throw_on_error = False

class ToolCallError(RuntimeError):
    pass

def _label(key, **values):
    text = _labels.get(key, "")
    for name, value in values.items():
        text = text.replace("{{" + name + "}}", str(value))
    return text

def _write_all(fd, data):
    view = memoryview(data)
    while len(view) > 0:
        try:
            written = os.write(fd, view)
        except OSError as error:
            if error.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                continue
            raise
        if written <= 0:
            continue
        view = view[written:]

def _write_line(message):
    text = json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\\n"
    with _write_lock:
        _write_all(3, text.encode("utf-8"))

_pending = {}
_pending_lock = threading.Lock()
_id_lock = threading.Lock()
_next_id = [0]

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
    try:
        _write_line(message)
    except (TypeError, ValueError):
        # Circular or otherwise non-JSON arguments must not leave a hung request.
        with _pending_lock:
            _pending.pop(request_id, None)
        item["reply"] = {
            "ok": False,
            "is_error": True,
            "content": _labels["args_serialization_failed"],
        }
        item["event"].set()
    return request_id, item

def _wait_request(request_id, item):
    item["event"].wait()
    with _pending_lock:
        _pending.pop(request_id, None)
    return item["reply"] or {"ok": False, "is_error": True, "content": _labels["aborted"]}

def _request(message):
    request_id, item = _start_request(message)
    return _wait_request(request_id, item)

def _call_reply(reply):
    return {
        "ok": bool(reply.get("ok")),
        "is_error": bool(reply.get("is_error")),
        "content": str(reply.get("content", "")),
        **({"content_blocks": reply["content_blocks"], "result_id": reply.get("result_id")} if isinstance(reply.get("content_blocks"), list) else {}),
    }

class _Tools:
    def _merge(self, name, args, kwargs):
        if args is None:
            merged = {}
        elif isinstance(args, dict):
            merged = dict(args)
        else:
            raise TypeError(
                _label("invalid_args", name=str(name), type=type(args).__name__)
            )
        merged.update(kwargs)
        return merged

    def _invoke(self, name, args, kwargs, force):
        tool_name = str(name)
        merged = self._merge(tool_name, args, kwargs)
        reply = _request({"type": "call", "name": tool_name, "args": merged})
        result = _call_reply(reply)
        if result["is_error"] and (force or _throw_on_error):
            raise ToolCallError(
                _label("tool_failed", name=tool_name, content=result["content"])
            )
        return result

    def call(self, name, args=None, **kwargs):
        return self._invoke(name, args, kwargs, False)

    def require(self, name, args=None, **kwargs):
        return self._invoke(name, args, kwargs, True)

    def emit(self, result, indices=None):
        message = {"type": "emit", "result_id": result.get("result_id") if isinstance(result, dict) else None}
        if indices is not None:
            message["indices"] = indices
        reply = _call_reply(_request(message))
        if reply["is_error"] and _throw_on_error:
            raise ToolCallError(_label("tool_failed", name="tools.emit", content=reply["content"]))
        return reply

    def list(self):
        reply = _request({"type": "list"})
        values = reply.get("tools")
        if isinstance(values, list):
            return [str(value) for value in values]
        return []

    def has(self, name):
        return str(name) in _allowed

    @property
    def names(self):
        return list(_allowed)

    def __dir__(self):
        return sorted(set(super().__dir__()) | set(_allowed))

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
                raise TypeError(
                    _label("invalid_args", name=str(name), type=type(args).__name__)
                )
            started.append(
                (
                    str(name),
                    _start_request({"type": "call", "name": str(name), "args": args}),
                )
            )
        results = []
        for call_name, (request_id, item) in started:
            result = _call_reply(_wait_request(request_id, item))
            if result["is_error"] and _throw_on_error:
                raise ToolCallError(
                    _label("tool_failed", name=call_name, content=result["content"])
                )
            results.append(result)
        return results

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        if name in _allowed:
            def invoke(args=None, **kwargs):
                return self.call(name, args, **kwargs)
            return invoke
        raise AttributeError(_label("unknown_tool", name=name))

tools = _Tools()

def _json_result(value):
    try:
        json.dumps(value, ensure_ascii=False, allow_nan=False)
        return value
    except Exception:
        return str(value)

def _flush_std_streams():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:
            pass

def _main():
    global _allowed, _throw_on_error
    line = _raw_stdin.readline()
    try:
        init = json.loads(line)
    except Exception:
        _write_line({"type": "done", "ok": False, "error": _labels["no_init"]})
        return
    labels = init.get("labels")
    if isinstance(labels, dict):
        _labels.update({key: str(value) for key, value in labels.items()})
    tools_list = init.get("tools")
    if isinstance(tools_list, list):
        _allowed = set(str(item) for item in tools_list)
    _throw_on_error = init.get("onError") == "throw"
    threading.Thread(target=_reader, daemon=True).start()
    namespace = {"__name__": "__main__", "__builtins__": __builtins__, "tools": tools}
    try:
        exec(compile(init.get("code", ""), "<tool_script>", "exec"), namespace)
        value = namespace.get("result", None)
        payload = {"type": "done", "ok": True}
        if value is not None:
            payload["hasResult"] = True
            payload["result"] = _json_result(value)
        else:
            payload["hasResult"] = False
        _write_line(payload)
    except BaseException:
        payload = {"type": "done", "ok": False, "error": traceback.format_exc()}
        _write_line(payload)
    finally:
        _flush_std_streams()
        os._exit(0)

_main()
`
