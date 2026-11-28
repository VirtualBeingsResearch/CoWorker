import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
/** `silent` disables a sink entirely. */
export type SinkLevel = LogLevel | 'silent'

/** Receives every formatted console line together with its level. */
export type ConsoleWriter = (line: string, level: LogLevel) => void

export interface LoggerOptions {
  /** Lowest level written to the console (stderr). Default `info`. */
  consoleLevel?: SinkLevel
  /** Lowest level written to the log file. Default `debug` when a file is configured. */
  fileLevel?: SinkLevel
  /** Log file. Omit to log to the console only. */
  filePath?: string
  /** The log file is rotated once it reaches this size. Default 10 MiB. */
  maxBytes?: number
  /** Rotated files older than this are deleted. Default 7 days. */
  retentionMs?: number
  /** Force colours on or off; by default they follow whether stderr is a TTY. */
  colorize?: boolean
  /** Reports a log file that could not be written; logging then continues on the console. */
  onError?: (error: Error) => void
  /** Clock and output hooks for tests. */
  now?: () => Date
  writeConsole?: ConsoleWriter
}

export interface ScopedLogger {
  readonly scope: string
  debug(message: string, context?: LogContext): void
  info(message: string, context?: LogContext): void
  warn(message: string, context?: LogContext): void
  /** Logs `message` and, when `error` is given, its message and stack in the file. */
  error(message: string, error?: unknown, context?: LogContext): void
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

function renderContext(context: LogContext | undefined): string {
  if (!context) return ''
  try {
    const text = JSON.stringify(context)
    return text && text !== '{}' ? ` ${text}` : ''
  } catch {
    return ' [unserializable context]'
  }
}

function describeError(error: unknown): string {
  if (error === undefined || error === null) return ''
  if (error instanceof Error) {
    return error.stack ? `\n${error.stack}` : `\n${error.name}: ${error.message}`
  }
  return `\n${String(error)}`
}

function paint(text: string, color: string, colorize: boolean): string {
  return colorize ? `${color}${text}${RESET}` : text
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
  return `${head}${scope ? `[${scope}] ` : ''}${message}`
}

export function formatFileLine(
  date: Date,
  level: LogLevel,
  scope: string,
  message: string,
  context: LogContext | undefined,
  error: unknown,
): string {
  return `${formatFileTime(date)} | ${LEVEL_LABEL[level].padEnd(8)} | ${scope} | ${message}${renderContext(context)}${describeError(error)}`
}

/** Appends lines to one file and rotates it by size, keeping rotated files for a while. */
export class RotatingFileSink {
  private buffer: string[] = []
  private bytes: number
  private pending: Promise<void> | null = null
  private broken = false
  private readonly filePath: string
  private readonly maxBytes: number
  private readonly retentionMs: number
  private readonly report: (error: Error) => void
  private readonly now: () => Date

  constructor(
    filePath: string,
    options: {
      maxBytes?: number
      retentionMs?: number
      onError?: (error: Error) => void
      /** Clock the rotated file names are stamped with; the wall clock by default. */
      now?: () => Date
    } = {},
  ) {
    this.filePath = path.resolve(filePath)
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true })
      this.bytes = statSync(this.filePath).size
    } catch {
      this.bytes = 0
    }
    this.report = options.onError ?? (() => {})
    this.now = options.now ?? (() => new Date())
  }

  get isBroken(): boolean {
    return this.broken
  }

  write(line: string): void {
    if (this.broken) return
    this.buffer.push(line)
    if (!this.pending) this.start()
  }

  private start(): void {
    this.pending = this.drain()
      .catch(() => undefined)
      .finally(() => {
        this.pending = null
        // Lines may have arrived while the previous drain was finishing.
        if (this.buffer.length > 0 && !this.broken) this.start()
      })
  }

  private async drain(): Promise<void> {
    while (this.buffer.length > 0 && !this.broken) {
      if (this.bytes >= this.maxBytes) await this.rotate()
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
      try {
        await fs.appendFile(this.filePath, chunk.join(''), 'utf8')
        this.bytes += chunkBytes
      } catch (err) {
        this.broken = true
        this.buffer = []
        this.report(err instanceof Error ? err : new Error(String(err)))
        return
      }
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
      rotated = path.join(dir, `${base}.${stamp}-${copy}${ext}`)
    }
    try {
      await fs.rename(this.filePath, rotated)
    } catch {
      // Nothing to rotate when the file does not exist yet.
    }
    this.bytes = 0
    await this.prune(dir, base, ext)
  }

  private async prune(dir: string, base: string, ext: string): Promise<void> {
    const cutoff = Date.now() - this.retentionMs
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.startsWith(`${base}.`) || !entry.endsWith(ext)) continue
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
}

/**
 * Structured logger with the two sinks the Python runtime had: a levelled
 * console sink and a size-rotated file that keeps debug detail for a week.
 */
export class Logger {
  private consoleLevel: SinkLevel
  private fileLevel: SinkLevel
  private file: RotatingFileSink | null
  private colorize: boolean
  private readonly now: () => Date
  private readonly writeConsole: (line: string, level: LogLevel) => void

  constructor(options: LoggerOptions = {}) {
    this.consoleLevel = options.consoleLevel ?? 'info'
    this.fileLevel = options.fileLevel ?? (options.filePath ? 'debug' : 'silent')
    this.colorize = options.colorize ?? Boolean(process.stderr.isTTY)
    this.now = options.now ?? (() => new Date())
    // Each level uses its console method, so process managers and test spies
    // see runtime output where console output is expected.
    this.writeConsole =
      options.writeConsole ??
      ((line, level) => {
        if (level === 'error') console.error(line)
        else if (level === 'warn') console.warn(line)
        else if (level === 'info') console.info(line)
        else console.debug(line)
      })
    this.file = options.filePath
      ? new RotatingFileSink(options.filePath, {
          maxBytes: options.maxBytes,
          retentionMs: options.retentionMs,
          onError: options.onError,
          now: this.now,
        })
      : null
  }

  child(scope: string): ScopedLogger {
    const emit = (level: LogLevel, message: string, context?: LogContext, error?: unknown) =>
      this.log(level, scope, message, context, error)
    return {
      scope,
      debug: (message, context) => emit('debug', message, context),
      info: (message, context) => emit('info', message, context),
      warn: (message, context) => emit('warn', message, context),
      error: (message, error, context) => emit('error', message, context, error),
      child: (childScope) => this.child(scope ? `${scope}.${childScope}` : childScope),
    }
  }

  log(
    level: LogLevel,
    scope: string,
    message: string,
    context?: LogContext,
    error?: unknown,
  ): void {
    const date = this.now()
    if (LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[this.consoleLevel]) {
      try {
        // The console shows the cause on the same line; the file keeps the stack.
        const consoleMessage =
          error === undefined
            ? message
            : `${message}: ${error instanceof Error ? error.message : String(error)}`
        this.writeConsole(
          formatConsoleLine(date, level, scope, consoleMessage, this.colorize),
          level,
        )
      } catch {
        // A closed console must never break logging.
      }
    }
    if (this.file && LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[this.fileLevel]) {
      this.file.write(`${formatFileLine(date, level, scope, message, context, error)}\n`)
    }
  }

  /** Resolves once everything logged so far has reached the log file. */
  async flush(): Promise<void> {
    await this.file?.flush()
  }
}

let root: Logger | null = null

function currentRoot(): Logger {
  root ??= new Logger()
  return root
}

function bindScope(
  scope: string,
  emit: (level: LogLevel, message: string, context?: LogContext, error?: unknown) => void,
): ScopedLogger {
  return {
    scope,
    debug: (message, context) => emit('debug', message, context),
    info: (message, context) => emit('info', message, context),
    warn: (message, context) => emit('warn', message, context),
    error: (message, error, context) => emit('error', message, context, error),
    child: (childScope) => bindScope(scope ? `${scope}.${childScope}` : childScope, emit),
  }
}

/** Installs the process-wide logger and returns it. Call once at startup. */
export function configureLogging(options: LoggerOptions = {}): Logger {
  root = new Logger(options)
  return root
}

/**
 * Returns a logger bound to `scope`. Module-level loggers may be created before
 * `configureLogging` runs: they write to a console-only default until then and
 * follow the installed configuration afterwards.
 */
export function getLogger(scope: string): ScopedLogger {
  return bindScope(scope, (level, message, context, error) =>
    currentRoot().log(level, scope, message, context, error),
  )
}

/** Resolves once everything logged so far has reached the configured log file. */
export async function flushLogging(): Promise<void> {
  await root?.flush()
}

/** Drops the process-wide logger; for tests. */
export function resetLogging(): void {
  root = null
}
