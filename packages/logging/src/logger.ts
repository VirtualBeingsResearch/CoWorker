import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
/** `silent` disables a sink entirely. */
export type SinkLevel = LogLevel | 'silent'

/** Receives every formatted console line together with its level. */
export type ConsoleWriter = (line: string, level: LogLevel) => void

export interface LoggerOptions {
  /**
   * Lowest level written to the console (stderr). Default `COWORKER_LOG_LEVEL`
   * when it names a level, else `info`.
   */
  consoleLevel?: SinkLevel
  /** Lowest level written to the log file. Default `debug` when a file is configured. */
  fileLevel?: SinkLevel
  /** Log file. Omit to log to the console only. */
  filePath?: string
  /** The log file is rotated once it reaches this size. Default 10 MiB. */
  maxBytes?: number
  /** Rotated files older than this are deleted. Default 7 days. */
  retentionMs?: number
  /** How long to wait before a rotation that failed is tried again. Default 30 seconds. */
  rotateRetryMs?: number
  /** Force colours on or off; by default they follow whether stderr is a TTY. */
  colorize?: boolean
  /**
   * Also told when the log file cannot be written or rotated. The logger
   * reports both on the console by itself, and logging continues there.
   */
  onError?: (error: Error) => void
  /** Clock and output hooks for tests. */
  now?: () => Date
  writeConsole?: ConsoleWriter
}

/**
 * The loggers of one module. The console shows `info` and above by default,
 * so it carries what someone watching a terminal needs: lifecycle changes,
 * recoveries, model and provider changes, channel participants connecting and
 * disconnecting, and each inbound message. Anything that repeats per tool
 * call, per item, per poll, or on every turn once a condition holds is
 * `debug`, which only the file records.
 */
export interface ScopedLogger {
  readonly scope: string
  /**
   * `error` is the cause when it is an `Error` or text: the console shows its
   * message after `message`, and the file keeps its stack. Any other value in
   * that position is the `context`, which only the file records.
   */
  debug(message: string, error?: unknown, context?: LogContext): void
  info(message: string, error?: unknown, context?: LogContext): void
  warn(message: string, error?: unknown, context?: LogContext): void
  /** Logs `message` and, when `error` is given, its message and stack in the file. */
  error(message: string, error?: unknown, context?: LogContext): void
  /** Whether a sink takes lines of `level` right now. */
  isEnabled(level: SinkLevel): boolean
  child(scope: string): ScopedLogger
}

export type LogContext = Record<string, unknown>

const LEVEL_PRIORITY: Record<SinkLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: Number.MAX_SAFE_INTEGER,
}
const LEVEL_LABEL: Record<LogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
}

const ESC = String.fromCharCode(27)
const RESET = `${ESC}[0m`
const LEVEL_COLOR: Record<LogLevel, string> = {
  debug: `${ESC}[36m`,
  info: `${ESC}[32m`,
  warn: `${ESC}[33m`,
  error: `${ESC}[31m`,
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** A rotation that could not rename the log file is retried after this pause. */
const DEFAULT_ROTATE_RETRY_MS = 30_000
/** An entry is cut beyond these lengths, with the loss marked in the text. */
const MAX_MESSAGE_CHARS = 8 * 1024
const MAX_CONTEXT_CHARS = 16 * 1024
const MAX_ERROR_CHARS = 32 * 1024
/** How far a chain of `cause` errors is followed. */
const MAX_CAUSE_DEPTH = 5
/** How long a write in flight is given to land before its lines are written again. */
const FLIGHT_GRACE_MS = 200
/** Lets the wait for that write sleep in steps instead of spinning. */
const SLEEPER = new Int32Array(new SharedArrayBuffer(4))
/**
 * What sits between `<base>.` and `<ext>` in a rotated file name: a
 * millisecond stamp, then a counter when rotations share one. The `-N` form
 * is what earlier builds wrote. Sorted by name, the files are oldest first.
 */
const ROTATED_NAME = /^\d{17}(?:_\d{1,3}|-\d+)?$/

/**
 * Characters that could add a log entry, drive the terminal, or reorder what
 * it displays: the control characters, the line and paragraph separators, and
 * the bidi overrides. A tab is left alone.
 */
const UNSAFE_CHARS = /(?!\t)[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

/** `HH:mm:ss`, matching the console sink of the Python runtime. */
export function formatConsoleTime(date: Date): string {
  return `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}`
}

/** `YYYY-MM-DD HH:mm:ss.SSS`, local time like the Python runtime. */
export function formatFileTime(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)} ${formatConsoleTime(date)}.${pad(date.getMilliseconds(), 3)}`
}

/** Stamp used in rotated file names; sortable and free of path separators. */
export function formatRotationStamp(date: Date): string {
  return `${formatFileTime(date).replace(/[-: ]/g, '').replace('.', '')}`
}

/** `COWORKER_LOG_LEVEL` as a console level; `info` when unset or not a level. */
export function parseConsoleLogLevel(raw: string | undefined): LogLevel {
  const value = raw?.trim().toLowerCase()
  return value === 'debug' || value === 'warn' || value === 'error' ? value : 'info'
}

function paint(text: string, color: string, colorize: boolean): string {
  return colorize ? `${color}${text}${RESET}` : text
}

function escapeUnsafe(text: string): string {
  return text.replace(UNSAFE_CHARS, escaped)
}

function escaped(char: string): string {
  if (char === '\n') return '\\n'
  if (char === '\r') return '\\r'
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [+${text.length - max} chars]`
}

/** `String(value)` that cannot throw, for values without a usable prototype. */
function safeString(value: unknown): string {
  try {
    return String(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}

/** `true` when a value given as the error is the cause rather than the context. */
function isCause(value: unknown): boolean {
  return value instanceof Error || typeof value !== 'object' || value === null
}

function causeMessage(error: unknown): string {
  if (error === undefined || error === null) return ''
  try {
    return error instanceof Error ? error.message : safeString(error)
  } catch {
    return Object.prototype.toString.call(error)
  }
}

/** An `Error`'s stack, even when one of its accessors does not cooperate. */
function safeStack(error: Error): string {
  try {
    return error.stack || `${error.name}: ${error.message}`
  } catch {
    return '[unavailable stack]'
  }
}

/**
 * `message` followed by its cause. A message that already ends in a colon,
 * ASCII or full-width, needs no separator.
 */
function withCause(message: string, cause: string): string {
  if (!cause) return message
  return /[:：]\s*$/.test(message) ? `${message} ${cause}` : `${message}: ${cause}`
}

function renderContext(context: LogContext | undefined): string {
  if (!context) return ''
  try {
    // An Error has no enumerable properties, so it is written out by name.
    const text = JSON.stringify(context, (_key: string, value: unknown) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value,
    )
    return text && text !== '{}' ? ` ${clip(text, MAX_CONTEXT_CHARS)}` : ''
  } catch {
    return ' [unserializable context]'
  }
}

function indentLines(text: string): string {
  return text.split('\n').join('\n    ')
}

/**
 * The cause's stack, with the causes of its own. Every line after the first
 * is indented, so a message holding a line break cannot pass for a new entry.
 */
function describeError(error: unknown, depth = 0): string {
  if (error === undefined || error === null) return ''
  const lead = depth === 0 ? '\n    ' : '\n    Caused by: '
  if (!(error instanceof Error)) return `${lead}${indentLines(safeString(error))}`
  return `${lead}${indentLines(safeStack(error))}${causedBy(error, depth)}`
}

function causedBy(error: Error, depth: number): string {
  if (depth >= MAX_CAUSE_DEPTH) return ''
  let cause: unknown
  try {
    cause = (error as { cause?: unknown }).cause
  } catch {
    return ''
  }
  return cause === undefined ? '' : describeError(cause, depth + 1)
}

export function formatConsoleLine(
  date: Date,
  level: LogLevel,
  scope: string,
  message: string,
  colorize: boolean,
): string {
  const label = paint(LEVEL_LABEL[level].padEnd(8), LEVEL_COLOR[level], colorize)
  const head = `${paint(formatConsoleTime(date), `${ESC}[32m`, colorize)} | ${label} | `
  const safeScope = escapeUnsafe(scope)
  return `${head}${safeScope ? `[${safeScope}] ` : ''}${clip(escapeUnsafe(message), MAX_MESSAGE_CHARS)}`
}

export function formatFileLine(
  date: Date,
  level: LogLevel,
  scope: string,
  message: string,
  context: LogContext | undefined,
  error: unknown,
): string {
  const safeScope = escapeUnsafe(scope)
  return `${formatFileTime(date)} | ${LEVEL_LABEL[level].padEnd(8)} | ${safeScope} | ${clip(escapeUnsafe(message), MAX_MESSAGE_CHARS)}${renderContext(context)}${clip(describeError(error), MAX_ERROR_CHARS)}`
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(safeString(value))
}

function isMissingFile(value: unknown): boolean {
  return (value as { code?: unknown } | null)?.code === 'ENOENT'
}

/** Appends lines to one file and rotates it by size, keeping rotated files for a while. */
export class RotatingFileSink {
  private buffer: string[] = []
  private bytes: number
  private pending: Promise<void> | null = null
  /** Set from the first failed write until one succeeds again. */
  private failing = false
  private droppedBatches = 0
  /** Set while the file cannot be renamed, until a rotation succeeds. */
  private rotationFailing = false
  private nextRotateAttempt = 0
  /** Whether `onExit` is registered; `process.on('exit')` does not drop repeats. */
  private exitHooked = false
  /** Set once `dispose()` detaches this sink so queued or late errors stay silent. */
  private disposed = false
  /**
   * The batch handed to the write in progress. Once the process is leaving
   * nothing waits for that write, and only the file's size tells whether it
   * reached the disk.
   */
  private inFlight: {
    text: string
    bytes: number
    sizeBefore: number
    /** Written by `flushSync()`, which did not wait for the write. */
    written: boolean
  } | null = null
  private readonly onExit = () => this.flushSync()
  private readonly filePath: string
  private readonly maxBytes: number
  private readonly retentionMs: number
  private readonly rotateRetryMs: number
  private readonly now: () => Date
  private readonly onWriteError: (error: Error) => void
  private readonly onWriteRecovered: (droppedBatches: number) => void
  private readonly onRotateError: (error: Error) => void

  constructor(
    filePath: string,
    options: {
      maxBytes?: number
      retentionMs?: number
      /** How long to wait before a rotation that failed is tried again. Default 30 seconds. */
      rotateRetryMs?: number
      /** Says why the file could not be written, once per failing streak. */
      onWriteError?: (error: Error) => void
      /** Says how many batches a failing streak dropped, once writes succeed again. */
      onWriteRecovered?: (droppedBatches: number) => void
      /** Says why the file could not be rotated, until a rotation succeeds. */
      onRotateError?: (error: Error) => void
      /** Clock the rotated file names are stamped with; the wall clock by default. */
      now?: () => Date
    } = {},
  ) {
    this.filePath = path.resolve(filePath)
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
    this.rotateRetryMs = options.rotateRetryMs ?? DEFAULT_ROTATE_RETRY_MS
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true })
      this.bytes = statSync(this.filePath).size
    } catch {
      this.bytes = 0
    }
    this.now = options.now ?? (() => new Date())
    this.onWriteError = options.onWriteError ?? (() => {})
    this.onWriteRecovered = options.onWriteRecovered ?? (() => {})
    this.onRotateError = options.onRotateError ?? (() => {})
  }

  /** True while writes are failing; false again once one succeeds. */
  get isFailing(): boolean {
    return this.failing
  }

  write(line: string): void {
    if (this.disposed) return
    this.buffer.push(line)
    // Lines still buffered when the process exits are written from the exit hook.
    this.hookExit()
    if (!this.pending) this.start()
  }

  /** Stops future buffered writes and detaches the process exit hook. */
  dispose(): void {
    this.disposed = true
    this.buffer = []
    this.unhookExit()
  }

  private hookExit(): void {
    if (this.exitHooked) return
    this.exitHooked = true
    process.on('exit', this.onExit)
  }

  private unhookExit(): void {
    if (!this.exitHooked) return
    this.exitHooked = false
    process.removeListener('exit', this.onExit)
  }

  private start(): void {
    this.pending = this.drain()
      .catch(() => undefined)
      .finally(() => {
        this.pending = null
        // Lines may have arrived while the previous drain was finishing.
        if (this.buffer.length > 0) this.start()
      })
  }

  private async drain(): Promise<void> {
    try {
      while (this.buffer.length > 0) {
        if (this.bytes >= this.maxBytes && Date.now() >= this.nextRotateAttempt) {
          await this.rotate()
        }
        // Never hand a single write more than one file's worth of text, so a
        // burst of log lines cannot produce an oversized file.
        const chunk: string[] = []
        let chunkBytes = 0
        while (this.buffer.length > 0) {
          const next = this.buffer[0]!
          const nextBytes = Buffer.byteLength(next, 'utf8')
          if (chunk.length > 0 && this.bytes + chunkBytes + nextBytes > this.maxBytes) break
          chunk.push(this.buffer.shift()!)
          chunkBytes += nextBytes
        }
        const flight = {
          text: chunk.join(''),
          bytes: chunkBytes,
          sizeBefore: this.sizeOnDisk(),
          written: false,
        }
        this.inFlight = flight
        try {
          await fs.appendFile(this.filePath, flight.text, 'utf8')
          this.inFlight = null
          this.bytes = flight.written ? this.sizeOnDisk() : this.bytes + flight.bytes
          this.recovered()
        } catch (err) {
          this.inFlight = null
          if (this.disposed) return
          this.failed(err)
          return
        }
      }
    } finally {
      if (this.buffer.length === 0) this.unhookExit()
    }
  }

  private sizeOnDisk(): number {
    try {
      return statSync(this.filePath).size
    } catch {
      return 0
    }
  }

  private failed(err: unknown): void {
    // Lines that cannot be written are dropped rather than kept in memory. The
    // next line tries again, so a busy disk or a held file only costs a streak.
    this.buffer = []
    this.droppedBatches += 1
    if (this.failing) return
    this.failing = true
    try {
      this.onWriteError(asError(err))
    } catch {
      // A reporter must not break logging.
    }
  }

  private recovered(): void {
    if (!this.failing) return
    this.failing = false
    const dropped = this.droppedBatches
    this.droppedBatches = 0
    try {
      this.onWriteRecovered(dropped)
    } catch {
      // A reporter must not break logging.
    }
  }

  private async rotate(): Promise<void> {
    const dir = path.dirname(this.filePath)
    const ext = path.extname(this.filePath)
    const base = path.basename(this.filePath, ext)
    // Rotations can land in the same millisecond. A rename onto an existing
    // file would replace it and drop the lines it holds, so the later
    // rotations of an instant are counted.
    const stamp = formatRotationStamp(this.now())
    let rotated = path.join(dir, `${base}.${stamp}${ext}`)
    for (let copy = 1; existsSync(rotated); copy += 1) {
      rotated = path.join(dir, `${base}.${stamp}_${pad(copy, 3)}${ext}`)
    }
    try {
      await fs.rename(this.filePath, rotated)
    } catch (err) {
      if (!isMissingFile(err)) {
        // Another process may be holding the file. Lines keep going to it, and
        // the rotation is tried again after a pause.
        this.nextRotateAttempt = Date.now() + this.rotateRetryMs
        if (!this.rotationFailing) {
          this.rotationFailing = true
          try {
            this.onRotateError(asError(err))
          } catch {
            // A reporter must not break logging.
          }
        }
        return
      }
      // Nothing to rotate when the file does not exist yet.
    }
    this.rotationFailing = false
    this.bytes = 0
    await this.prune(dir, base, ext)
  }

  private async prune(dir: string, base: string, ext: string): Promise<void> {
    const cutoff = Date.now() - this.retentionMs
    const prefix = `${base}.`
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith(ext)) continue
      if (!ROTATED_NAME.test(entry.slice(prefix.length, entry.length - ext.length))) continue
      const full = path.join(dir, entry)
      try {
        if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true })
      } catch {
        // Ignore files that disappear or cannot be inspected.
      }
    }
  }

  /** Resolves once every line handed to the sink so far is on disk. */
  async flush(): Promise<void> {
    while (this.pending) await this.pending
  }

  /**
   * Writes what has not reached the disk without waiting for the event loop.
   * It runs when the process exits, including after an uncaught exception, and
   * right before the process replaces itself. The write in flight is given a
   * moment to land first, so that its lines are neither lost nor written
   * twice; only a congested thread pool can still cost that moment.
   */
  flushSync(): void {
    const buffered = this.buffer.join('')
    this.buffer = []
    this.unhookExit()
    let text = buffered
    const flight = this.inFlight
    if (flight && !flight.written && !this.landed(flight)) {
      text = flight.text + text
      flight.written = true
    }
    if (!text) return
    try {
      appendFileSync(this.filePath, text, 'utf8')
      this.bytes = this.sizeOnDisk()
    } catch {
      // Nothing can be reported once the process is leaving.
    }
  }

  /** Waits a moment for a write in flight to reach the disk; `false` if it did not. */
  private landed(flight: { bytes: number; sizeBefore: number }): boolean {
    const deadline = Date.now() + FLIGHT_GRACE_MS
    while (this.sizeOnDisk() < flight.sizeBefore + flight.bytes) {
      const left = deadline - Date.now()
      if (left <= 0) return false
      Atomics.wait(SLEEPER, 0, 0, Math.min(left, 1))
    }
    return true
  }
}

type Write = (
  scope: string,
  level: LogLevel,
  message: string,
  error?: unknown,
  context?: LogContext,
) => void

/** Binds `scope` to `write`; a child is bound the same way under the combined scope. */
function bindScope(
  scope: string,
  write: Write,
  enabled: (level: SinkLevel) => boolean,
): ScopedLogger {
  const at =
    (level: LogLevel) =>
    (message: string, error?: unknown, context?: LogContext): void =>
      write(scope, level, message, error, context)
  return {
    scope,
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    isEnabled: enabled,
    child: (childScope) => bindScope(scope ? `${scope}.${childScope}` : childScope, write, enabled),
  }
}

/**
 * Structured logger with the two sinks the Python runtime had: a levelled
 * console sink and a size-rotated file that keeps debug detail for a week.
 */
export class Logger {
  private readonly consoleLevel: SinkLevel
  private readonly fileLevel: SinkLevel
  private readonly file: RotatingFileSink | null
  private readonly colorize: boolean
  private readonly now: () => Date
  private readonly writeConsole: ConsoleWriter

  constructor(options: LoggerOptions = {}) {
    this.consoleLevel =
      options.consoleLevel ?? parseConsoleLogLevel(process.env['COWORKER_LOG_LEVEL'])
    this.fileLevel = options.fileLevel ?? (options.filePath ? 'debug' : 'silent')
    this.colorize = options.colorize ?? Boolean(process.stderr.isTTY)
    this.now = options.now ?? (() => new Date())
    // Everything goes to stderr, so stdout holds only the lines other
    // programs read, such as `COWORKER_READY`.
    this.writeConsole = options.writeConsole ?? ((line) => process.stderr.write(`${line}\n`))
    const report = (key: string, error: Error) => {
      try {
        options.onError?.(error)
      } catch {
        // A reporter must not break logging.
      }
      this.log('error', 'logger', tr(key), error)
    }
    this.file = options.filePath
      ? new RotatingFileSink(options.filePath, {
          maxBytes: options.maxBytes,
          retentionMs: options.retentionMs,
          rotateRetryMs: options.rotateRetryMs,
          now: this.now,
          onWriteError: (error) => report('log.file_write_failed', error),
          onWriteRecovered: (dropped) =>
            this.log('warn', 'logger', tr('log.file_write_resumed', { batches: dropped })),
          onRotateError: (error) => report('log.file_rotation_failed', error),
        })
      : null
  }

  child(scope: string): ScopedLogger {
    return bindScope(
      scope,
      (at, level, message, error, context) => this.log(level, at, message, error, context),
      (level) => this.isEnabled(level),
    )
  }

  /** Whether the console or the file takes lines of `level`. */
  isEnabled(level: SinkLevel): boolean {
    return this.takes(level, 'console') || this.takes(level, 'file')
  }

  private takes(level: SinkLevel, sink: 'console' | 'file'): boolean {
    if (level === 'silent') return false
    const threshold = sink === 'console' ? this.consoleLevel : this.file ? this.fileLevel : 'silent'
    return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[threshold]
  }

  log(
    level: LogLevel,
    scope: string,
    message: string,
    error?: unknown,
    context?: LogContext,
  ): void {
    // A plain object given as the error is the context, wherever the caller put it.
    if (context === undefined && !isCause(error)) {
      context = error as LogContext | undefined
      error = undefined
    }
    const date = this.now()
    if (this.takes(level, 'console')) {
      try {
        // The console shows the cause on the same line; the file keeps the stack.
        this.writeConsole(
          formatConsoleLine(
            date,
            level,
            scope,
            withCause(message, causeMessage(error)),
            this.colorize,
          ),
          level,
        )
      } catch {
        // A closed console must never break logging.
      }
    }
    if (this.file && this.takes(level, 'file')) {
      try {
        this.file.write(`${formatFileLine(date, level, scope, message, context, error)}\n`)
      } catch {
        this.file.write(
          `${formatFileTime(date)} | ${LEVEL_LABEL[level].padEnd(8)} | ${scope} | [unformattable entry]\n`,
        )
      }
    }
  }

  /** Resolves once everything logged so far has reached the log file. */
  async flush(): Promise<void> {
    await this.file?.flush()
  }

  /** `flush()` for the moment the process leaves or replaces itself. */
  flushSync(): void {
    this.file?.flushSync()
  }

  /** Stops future buffered file writes and detaches process exit hooks. */
  dispose(): void {
    this.file?.dispose()
  }
}

let root: Logger | null = null

function currentRoot(): Logger {
  root ??= new Logger()
  return root
}

/** Installs the process-wide logger and returns it. Call once at startup. */
export function configureLogging(options: LoggerOptions = {}): Logger {
  root?.dispose()
  root = new Logger(options)
  return root
}

/**
 * Returns a logger bound to `scope`. Module-level loggers may be created before
 * `configureLogging` runs: they write to a console-only default until then and
 * follow the installed configuration afterwards.
 */
export function getLogger(scope: string): ScopedLogger {
  return bindScope(
    scope,
    (at, level, message, error, context) => currentRoot().log(level, at, message, error, context),
    (level) => currentRoot().isEnabled(level),
  )
}

/** Resolves once everything logged so far has reached the configured log file. */
export async function flushLogging(): Promise<void> {
  await root?.flush()
}

/** `flushLogging()` without waiting for the event loop; for process exit and `execve`. */
export function flushLoggingSync(): void {
  root?.flushSync()
}

/** Drops the process-wide logger; for tests. */
export function resetLogging(): void {
  root?.dispose()
  root = null
}
