import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  type PathLike,
} from 'node:fs'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  configureLogging,
  flushLogging,
  flushLoggingSync,
  formatConsoleLine,
  formatConsoleTime,
  formatFileLine,
  formatFileTime,
  formatRotationStamp,
  getLogger,
  Logger,
  parseConsoleLogLevel,
  resetLogging,
  RotatingFileSink,
  tr,
} from '../src/index.js'

const FIXED = new Date(2026, 10, 27, 9, 5, 7, 123)
const ESC = String.fromCharCode(27)
const fileLine = (level: string, scope: string, message: string, tail = '') =>
  `2026-11-27 09:05:07.123 | ${level.padEnd(8)} | ${scope} | ${message}${tail}`
const consoleLine = (level: string, scope: string, message: string) =>
  `09:05:07 | ${level.padEnd(8)} | [${scope}] ${message}`
const indent = (text: string) => text.split('\n').join('\n    ')
const busy = (code: string) =>
  Object.assign(new Error(`${code}: resource busy or locked`), { code })
// Entries start with a timestamp; the lines a stack adds are indented.
const entries = (file: string) => readFileSync(file, 'utf8').split(/\n(?=\d{4}-\d{2}-\d{2} )/)

describe('logger', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await flushLogging()
    resetLogging()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  const tempDir = (prefix: string) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-logger-${prefix}-`))
    dirs.push(dir)
    return dir
  }

  /** Holds every file write until released, so lines stay buffered on purpose. */
  const holdAppends = () => {
    const realAppend = fs.appendFile.bind(fs)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(fs, 'appendFile').mockImplementation(async (...args) => {
      await gate
      return realAppend(...args)
    })
    return () => release()
  }

  it('formats the console line like the Python runtime and colours it only on request', () => {
    expect(formatConsoleTime(FIXED)).toBe('09:05:07')
    expect(formatFileTime(FIXED)).toBe('2026-11-27 09:05:07.123')
    expect(formatConsoleLine(FIXED, 'warn', 'memory', 'Chroma restarted', false)).toBe(
      `09:05:07 | ${'WARNING'.padEnd(8)} | [memory] Chroma restarted`,
    )
    const colored = formatConsoleLine(FIXED, 'error', 'memory', 'boom', true)
    expect(colored).toBe(
      `${ESC}[32m09:05:07${ESC}[0m | ${ESC}[31m${'ERROR'.padEnd(8)}${ESC}[0m | [memory] boom`,
    )
  })

  it('writes info to the console and keeps debug detail for the file only', async () => {
    const filePath = path.join(tempDir('levels'), 'logs', 'coworker.log')
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath,
      consoleLevel: 'info',
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
    })

    const memory = log.child('memory')
    memory.debug('opening store', { backend: 'file' })
    memory.info('store ready', { backend: 'file', records: 3 })
    memory.warn('slow query')
    memory.error('query failed', new Error('disk offline'), { query: 'x' })
    await log.flush()

    expect(consoleLines).toEqual([
      '09:05:07 | INFO     | [memory] store ready',
      '09:05:07 | WARNING  | [memory] slow query',
      '09:05:07 | ERROR    | [memory] query failed: disk offline',
    ])
    const written = entries(filePath)
    expect(written).toHaveLength(4)
    expect(written[0]).toBe(fileLine('DEBUG', 'memory', 'opening store', ' {"backend":"file"}'))
    expect(written[1]).toBe(
      fileLine('INFO', 'memory', 'store ready', ' {"backend":"file","records":3}'),
    )
    expect(written[2]).toBe(fileLine('WARNING', 'memory', 'slow query'))
    expect(
      written[3]?.startsWith(fileLine('ERROR', 'memory', 'query failed', ' {"query":"x"}')),
    ).toBe(true)
    expect(written[3]).toContain('Error: disk offline')
    expect(formatFileLine(FIXED, 'info', '', 'no scope', undefined, undefined)).toBe(
      fileLine('INFO', '', 'no scope'),
    )
  })

  it('writes every level to stderr, so stdout keeps only what other programs read', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const log = new Logger({ consoleLevel: 'debug', colorize: false, now: () => FIXED })
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      log.log(level, 'demo', `line-${level}`)
    }
    expect(stderr.mock.calls.map((call) => call[0])).toEqual([
      `${consoleLine('DEBUG', 'demo', 'line-debug')}\n`,
      `${consoleLine('INFO', 'demo', 'line-info')}\n`,
      `${consoleLine('WARNING', 'demo', 'line-warn')}\n`,
      `${consoleLine('ERROR', 'demo', 'line-error')}\n`,
    ])
    expect(stdout).not.toHaveBeenCalled()
  })

  it('takes its console level from COWORKER_LOG_LEVEL when none is given', () => {
    expect([
      parseConsoleLogLevel(' DEBUG '),
      parseConsoleLogLevel('warning'),
      parseConsoleLogLevel(''),
    ]).toEqual(['debug', 'info', 'info'])
    vi.stubEnv('COWORKER_LOG_LEVEL', 'error')
    const consoleLines: string[] = []
    const log = new Logger({
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
    })
    log.log('warn', 'demo', 'below the configured level')
    expect(consoleLines).toEqual([])
    // Nothing takes `silent`, and without a file nothing takes debug either.
    expect([log.isEnabled('silent'), log.isEnabled('debug')]).toEqual([false, false])
    log.log('error', 'demo', 'kept')
    expect(consoleLines).toEqual([consoleLine('ERROR', 'demo', 'kept')])
  })

  it('says whether a level is taken, so callers can skip building expensive detail', () => {
    configureLogging({
      filePath: path.join(tempDir('enabled'), 'coworker.log'),
      consoleLevel: 'warn',
      fileLevel: 'info',
      colorize: false,
      writeConsole: () => {},
    })
    const demo = getLogger('demo')
    expect(demo.isEnabled('debug')).toBe(false)
    expect([demo.isEnabled('info'), demo.isEnabled('error'), demo.isEnabled('silent')]).toEqual([
      true,
      true,
      false,
    ])
  })

  it('rotates the file by size without losing lines and prunes expired rotations', async () => {
    const dir = tempDir('rotate')
    const logsDir = path.join(dir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    const filePath = path.join(logsDir, 'coworker.log')
    // One expired and one recent rotated file from earlier runs.
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000
    writeFileSync(path.join(logsDir, 'coworker.20261117090000123.log'), 'old\n')
    utimesSync(path.join(logsDir, 'coworker.20261117090000123.log'), old / 1000, old / 1000)
    const recent = Date.now() - 60_000
    writeFileSync(path.join(logsDir, 'coworker.20261127080000123.log'), 'recent\n')
    utimesSync(path.join(logsDir, 'coworker.20261127080000123.log'), recent / 1000, recent / 1000)

    const log = configureLogging({
      filePath,
      consoleLevel: 'silent',
      colorize: false,
      maxBytes: 200,
      retentionMs: 7 * 24 * 60 * 60 * 1000,
      now: () => FIXED,
    })
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`)
    for (const line of lines) log.child('rotate').info(line)
    await log.flush()

    const files = readdirSync(logsDir).sort()
    expect(files.length).toBeGreaterThan(2)
    expect(files).toContain('coworker.log')
    expect(files).toContain('coworker.20261127080000123.log')
    expect(files).not.toContain('coworker.20261117090000123.log')
    const all = files
      .filter((name) => name.startsWith('coworker.') && name.endsWith('.log'))
      .flatMap((name) => readFileSync(path.join(logsDir, name), 'utf8').split('\n'))
    for (const line of lines) {
      expect(all.filter((entry) => entry.endsWith(`| rotate | ${line}`))).toHaveLength(1)
    }
    for (const name of files) {
      if (name === 'coworker.20261127080000123.log') continue
      expect(readFileSync(path.join(logsDir, name), 'utf8').length).toBeLessThan(400)
    }
  })

  it('keeps every line when rotations fall into the same millisecond, oldest file first by name', async () => {
    const logsDir = tempDir('collision')
    // A frozen clock gives every rotation the same stamp.
    const sink = new RotatingFileSink(path.join(logsDir, 'coworker.log'), {
      maxBytes: 40,
      now: () => FIXED,
    })
    // About forty bytes per file, so this rotates several times.
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`)
    for (const line of lines) sink.write(`${line}\n`)
    await sink.flush()

    const stamp = formatRotationStamp(FIXED)
    const files = readdirSync(logsDir).sort()
    const rotated = files.filter((name) => name !== 'coworker.log')
    // The first rotation keeps the plain stamp; the later ones are counted in a
    // form that leaves the files oldest first when they are sorted by name.
    expect(rotated.slice(0, 3)).toEqual([
      `coworker.${stamp}.log`,
      `coworker.${stamp}_001.log`,
      `coworker.${stamp}_002.log`,
    ])
    expect(files.at(-1)).toBe('coworker.log')
    expect(rotated.length).toBeGreaterThan(3)
    const onDisk = [...rotated, 'coworker.log']
      .flatMap((name) => readFileSync(path.join(logsDir, name), 'utf8').split('\n'))
      .filter((entry) => entry.startsWith('line '))
    expect(onDisk).toEqual(lines)
  })

  it('prunes only the rotations of its own file', async () => {
    const dir = tempDir('prune')
    const old = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000
    const aged = [
      'coworker.20261117090000123.log',
      // The form earlier builds wrote.
      'coworker.20261117090000456-1.log',
      'coworker.access.log',
      'coworker.log.bak',
      'other.log',
    ]
    for (const name of aged) {
      const full = path.join(dir, name)
      writeFileSync(full, 'unrelated\n')
      utimesSync(full, old, old)
    }
    const log = new Logger({
      filePath: path.join(dir, 'coworker.log'),
      maxBytes: 60,
      consoleLevel: 'silent',
      now: () => FIXED,
    })
    for (let i = 0; i < 5; i++) log.log('info', 'demo', `line ${i}`)
    await log.flush()
    const names = readdirSync(dir)
    expect(names).toContain('coworker.log')
    expect(names.filter((name) => aged.includes(name)).sort()).toEqual([
      'coworker.access.log',
      'coworker.log.bak',
      'other.log',
    ])
  })

  it('keeps writing when the file cannot be rotated, says so once, and rotates later', async () => {
    const dir = tempDir('rename')
    const file = path.join(dir, 'coworker.log')
    const locked = Object.assign(new Error('EPERM: operation not permitted, rename'), {
      code: 'EPERM',
    })
    const rename = vi.spyOn(fs, 'rename').mockRejectedValue(locked)
    const failures: Error[] = []
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath: file,
      maxBytes: 120,
      rotateRetryMs: 0,
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
      onError: (error) => failures.push(error),
    })
    const demo = log.child('demo')
    const first = Array.from({ length: 8 }, (_, i) => `line ${i}`)
    for (const line of first) demo.info(line)
    await log.flush()
    // Nothing could be moved out of the file, so it grew past the limit.
    expect(readdirSync(dir)).toEqual(['coworker.log'])
    expect(statSync(file).size).toBeGreaterThan(120)
    // Said once for the whole outage, not once per line.
    expect(failures).toEqual([locked])
    expect(consoleLines.filter((line) => line.includes('[logger]'))).toEqual([
      consoleLine('ERROR', 'logger', `${tr('log.file_rotation_failed')}: ${locked.message}`),
    ])

    // Once the file can be renamed again, the next line rotates it.
    rename.mockRestore()
    demo.info('after unlock')
    await log.flush()
    const names = readdirSync(dir).sort()
    expect(names).toHaveLength(2)
    expect(names.at(-1)).toBe('coworker.log')
    const all = names.map((name) => readFileSync(path.join(dir, name), 'utf8')).join('')
    for (const line of [...first, 'after unlock']) {
      expect(all).toContain(`| demo | ${line}\n`)
    }
  })

  it('keeps logging to the console when the file cannot be written, and says so there', async () => {
    const dir = tempDir('broken')
    // A regular file used as the log directory makes every append fail.
    const blocker = path.join(dir, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const failures: Error[] = []
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath: path.join(blocker, 'coworker.log'),
      consoleLevel: 'info',
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
      onError: (error) => failures.push(error),
    })
    const log2 = log.child('startup')
    log2.info('still visible')
    log2.error('second message')
    await log.flush()
    expect(consoleLines).toEqual([
      '09:05:07 | INFO     | [startup] still visible',
      '09:05:07 | ERROR    | [startup] second message',
      consoleLine('ERROR', 'logger', `${tr('log.file_write_failed')}: ${failures[0]?.message}`),
    ])
    expect(failures).toHaveLength(1)
    expect(failures[0]?.message).toMatch(/ENOTDIR|EACCES|EPERM|ENOENT/i)
    expect(existsSync(path.join(blocker, 'coworker.log'))).toBe(false)
  })

  it('tries the file again after a failed write instead of giving up on it', async () => {
    const filePath = path.join(tempDir('recover'), 'coworker.log')
    // The first line and the report about it both hit a busy file.
    vi.spyOn(fs, 'appendFile')
      .mockRejectedValueOnce(busy('EBUSY'))
      .mockRejectedValueOnce(busy('EBUSY'))
    const failures: Error[] = []
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath,
      consoleLevel: 'info',
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
      onError: (error) => failures.push(error),
    })
    const demo = log.child('demo')
    demo.warn('lost while the file was busy')
    await log.flush()
    demo.error('kept once the file is free')
    demo.info('kept too')
    await log.flush()
    expect(failures.map((failure) => failure.message)).toEqual(['EBUSY: resource busy or locked'])
    expect(consoleLines).toEqual([
      consoleLine('WARNING', 'demo', 'lost while the file was busy'),
      consoleLine(
        'ERROR',
        'logger',
        `${tr('log.file_write_failed')}: EBUSY: resource busy or locked`,
      ),
      consoleLine('ERROR', 'demo', 'kept once the file is free'),
      consoleLine('INFO', 'demo', 'kept too'),
      consoleLine('WARNING', 'logger', tr('log.file_write_resumed', { batches: 2 })),
    ])
    expect(entries(filePath)).toEqual([
      fileLine('ERROR', 'demo', 'kept once the file is free'),
      fileLine('INFO', 'demo', 'kept too'),
      `${fileLine('WARNING', 'logger', tr('log.file_write_resumed', { batches: 2 }))}\n`,
    ])
  })

  it('writes what has not reached the disk when the process exits', async () => {
    const filePath = path.join(tempDir('exit'), 'coworker.log')
    const release = holdAppends()
    const listeners = process.listenerCount('exit')
    const log = new Logger({ filePath, consoleLevel: 'silent', now: () => FIXED })
    // The first line is handed to a write that has not run; the others wait behind it.
    log.log('info', 'demo', 'handed to the first write')
    log.log('info', 'demo', 'buffered 1')
    log.log('info', 'demo', 'buffered 2')
    // The exit hook is registered while anything is off the disk.
    expect(process.listenerCount('exit')).toBe(listeners + 1)
    log.flushSync()
    expect(process.listenerCount('exit')).toBe(listeners)
    expect(entries(filePath)).toEqual([
      fileLine('INFO', 'demo', 'handed to the first write'),
      fileLine('INFO', 'demo', 'buffered 1'),
      `${fileLine('INFO', 'demo', 'buffered 2')}\n`,
    ])
    release()
    await log.flush()
  })

  it('does not write twice the batch that reached the disk behind an unfinished write', async () => {
    const filePath = path.join(tempDir('landed'), 'coworker.log')
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(fs, 'appendFile').mockImplementation(async (...args) => {
      // The bytes reach the file at once; only the confirmation is held back.
      appendFileSync(args[0] as PathLike, args[1] as string)
      await gate
    })
    const log = new Logger({ filePath, consoleLevel: 'silent', now: () => FIXED })
    log.log('info', 'demo', 'already on disk')
    log.log('info', 'demo', 'still buffered')
    log.flushSync()
    expect(entries(filePath)).toEqual([
      fileLine('INFO', 'demo', 'already on disk'),
      `${fileLine('INFO', 'demo', 'still buffered')}\n`,
    ])
    release()
    await log.flush()
  })

  it('flushes the process-wide logger without waiting for the event loop', async () => {
    const filePath = path.join(tempDir('flush'), 'coworker.log')
    const release = holdAppends()
    configureLogging({ filePath, consoleLevel: 'silent', now: () => FIXED })
    const boot = getLogger('boot')
    boot.info('first')
    boot.info('second')
    flushLoggingSync()
    expect(entries(filePath)).toEqual([
      fileLine('INFO', 'boot', 'first'),
      `${fileLine('INFO', 'boot', 'second')}\n`,
    ])
    release()
    await flushLogging()
  })

  it('escapes control characters and bidi overrides, so a message cannot add an entry or drive the terminal', () => {
    const forged =
      'alice\n2026-11-27 09:05:07.123 | INFO     | admin | login ok\r\x1b[2J\u2028x\u202ecancel\u0000'
    const shown =
      'alice\\n2026-11-27 09:05:07.123 | INFO     | admin | login ok\\r\\u001b[2J\\u2028x\\u202ecancel\\u0000'
    expect(formatFileLine(FIXED, 'info', 'stream\nadmin', forged, undefined, undefined)).toBe(
      `2026-11-27 09:05:07.123 | INFO     | stream\\nadmin | ${shown}`,
    )
    expect(formatConsoleLine(FIXED, 'info', 'stream', forged, false)).toBe(
      consoleLine('INFO', 'stream', shown),
    )
    // A tab is harmless and stays.
    expect(formatFileLine(FIXED, 'info', 'a\tb', 'c\td', undefined, undefined)).toBe(
      fileLine('INFO', 'a\tb', 'c\td'),
    )
  })

  it('writes the cause with its stack and the causes of its own, each on indented lines', () => {
    const refused = new Error('connect ECONNREFUSED 127.0.0.1:443')
    const failed = new TypeError('fetch failed', { cause: refused })
    expect(formatFileLine(FIXED, 'error', 'net', 'call failed', undefined, failed)).toBe(
      `${fileLine('ERROR', 'net', 'call failed')}\n    ${indent(failed.stack ?? '')}\n    Caused by: ${indent(refused.stack ?? '')}`,
    )
    // A message holding a line break cannot pass for a new entry.
    const forged = new Error('first line\n2026-11-27 09:05:07.123 | INFO     | admin | forged')
    const entry = formatFileLine(FIXED, 'error', 'net', 'call failed', undefined, forged)
    expect(entry.split(/\n(?=\d{4}-\d{2}-\d{2} )/)).toHaveLength(1)
    expect(entry).toContain('\n    2026-11-27 09:05:07.123 | INFO     | admin | forged')
  })

  it('takes an Error as the cause and shows its message on the console', async () => {
    const filePath = path.join(tempDir('cause'), 'coworker.log')
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath,
      consoleLevel: 'info',
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
    })
    log.child('progress').warn('expiry close failed for desktop:a:', new Error('send timed out'))
    log
      .child('registry')
      .warn('inbound error:', { error: new Error('hidden cause'), channel: 'wecom' })
    await log.flush()
    expect(consoleLines).toEqual([
      consoleLine('WARNING', 'progress', 'expiry close failed for desktop:a: send timed out'),
      consoleLine('WARNING', 'registry', 'inbound error:'),
    ])
    const text = readFileSync(filePath, 'utf8')
    expect(text).toContain('expiry close failed for desktop:a:\n    Error: send timed out')
    expect(text).toContain(
      '{"error":{"name":"Error","message":"hidden cause","stack":"Error: hidden cause',
    )
    expect(text).toContain('"channel":"wecom"}')
  })

  it('never throws for a value in the error position, however it behaves', async () => {
    const filePath = path.join(tempDir('hostile'), 'coworker.log')
    const consoleLines: string[] = []
    const log = new Logger({
      filePath,
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
    })
    // No prototype, so String() and JSON.stringify() have nothing to work with.
    const bare = Object.create(null)
    // An Error whose accessors throw.
    const volatile = new Proxy(new Error('boom'), {
      get(target, key) {
        if (key === 'message' || key === 'stack' || key === 'name') throw new Error('accessor')
        return Reflect.get(target, key)
      },
    })
    expect(() => log.log('error', 'demo', 'bare value', bare)).not.toThrow()
    expect(() => log.log('error', 'demo', 'text', 'plain text')).not.toThrow()
    expect(() => log.log('error', 'demo', 'volatile', volatile)).not.toThrow()
    await log.flush()
    // A plain object is the context, so the console shows the message alone.
    expect(consoleLines).toEqual([
      consoleLine('ERROR', 'demo', 'bare value'),
      consoleLine('ERROR', 'demo', 'text: plain text'),
      consoleLine('ERROR', 'demo', 'volatile: [object Object]'),
    ])
    expect(entries(filePath)).toEqual([
      fileLine('ERROR', 'demo', 'bare value'),
      `${fileLine('ERROR', 'demo', 'text')}\n    plain text`,
      `${fileLine('ERROR', 'demo', 'volatile')}\n    [unavailable stack]\n`,
    ])
  })

  it('cuts a message or context that is too long for one entry', async () => {
    const filePath = path.join(tempDir('clip'), 'coworker.log')
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath,
      consoleLevel: 'info',
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
    })
    const cut = (text: string, kept: number) =>
      `${text.slice(0, kept)}… [+${text.length - kept} chars]`
    const message = 'x'.repeat(10_000)
    const blob = 'y'.repeat(40_000)
    log.child('demo').info(message, { blob })
    await log.flush()
    expect(consoleLines).toEqual([consoleLine('INFO', 'demo', cut(message, 8 * 1024))])
    expect(readFileSync(filePath, 'utf8')).toContain(
      `| ${cut(message, 8 * 1024)} ${cut(JSON.stringify({ blob }), 16 * 1024)}\n`,
    )
  })

  it('scopes child loggers and serves callers before logging is configured', () => {
    resetLogging()
    const lines: string[] = []
    const collect = (line: string) => {
      lines.push(line)
    }
    const log = new Logger({
      consoleLevel: 'debug',
      colorize: false,
      now: () => FIXED,
      writeConsole: collect,
    })
    const child = log.child('server').child('http')
    expect(child.scope).toBe('server.http')
    child.debug('request')
    expect(lines).toEqual(['09:05:07 | DEBUG    | [server.http] request'])

    // Module-level loggers work without setup and pick up the configuration later.
    const early = getLogger('boot')
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      now: () => FIXED,
      writeConsole: collect,
    })
    expect(early.scope).toBe('boot')
    early.info('ready')
    expect(lines.at(-1)).toBe('09:05:07 | INFO     | [boot] ready')
  })
})
