import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  configureLogging,
  formatConsoleLine,
  formatConsoleTime,
  formatFileLine,
  formatFileTime,
  formatRotationStamp,
  getLogger,
  Logger,
  resetLogging,
  RotatingFileSink,
} from '../src/index.js'

const FIXED = new Date(2026, 10, 27, 9, 5, 7, 123)
const ESC = String.fromCharCode(27)

describe('logger', () => {
  const dirs: string[] = []

  afterEach(async () => {
    resetLogging()
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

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
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-logger-'))
    dirs.push(dir)
    const filePath = path.join(dir, 'logs', 'coworker.log')
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath,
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
    const fileLine = (level: string, scope: string, message: string, tail = '') =>
      `2026-11-27 09:05:07.123 | ${level.padEnd(8)} | ${scope} | ${message}${tail}`
    // Stack traces span several physical lines; entries start with a timestamp.
    const entries = readFileSync(filePath, 'utf8').split(/\n(?=\d{4}-\d{2}-\d{2} )/)
    expect(entries).toHaveLength(4)
    expect(entries[0]).toBe(fileLine('DEBUG', 'memory', 'opening store', ' {"backend":"file"}'))
    expect(entries[1]).toBe(
      fileLine('INFO', 'memory', 'store ready', ' {"backend":"file","records":3}'),
    )
    expect(entries[2]).toBe(fileLine('WARNING', 'memory', 'slow query'))
    expect(
      entries[3]?.startsWith(fileLine('ERROR', 'memory', 'query failed', ' {"query":"x"}')),
    ).toBe(true)
    expect(entries[3]).toContain('Error: disk offline')
    expect(formatFileLine(FIXED, 'info', '', 'no scope', undefined, undefined)).toBe(
      fileLine('INFO', '', 'no scope'),
    )
  })

  it('rotates the file by size without losing lines and prunes expired rotations', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-logger-rotate-'))
    dirs.push(dir)
    const logsDir = path.join(dir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    const filePath = path.join(logsDir, 'coworker.log')
    // One expired and one recent rotated file from earlier runs.
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000
    writeFileSync(path.join(logsDir, 'coworker.20261117090000.log'), 'old\n')
    utimesSync(path.join(logsDir, 'coworker.20261117090000.log'), old / 1000, old / 1000)
    const recent = Date.now() - 60_000
    writeFileSync(path.join(logsDir, 'coworker.20261127080000.log'), 'recent\n')
    utimesSync(path.join(logsDir, 'coworker.20261127080000.log'), recent / 1000, recent / 1000)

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
    expect(files).toContain('coworker.20261127080000.log')
    expect(files).not.toContain('coworker.20261117090000.log')
    const all = files
      .filter((name) => name.startsWith('coworker.') && name.endsWith('.log'))
      .flatMap((name) => readFileSync(path.join(logsDir, name), 'utf8').split('\n'))
    for (const line of lines) {
      expect(all.filter((entry) => entry.endsWith(`| rotate | ${line}`))).toHaveLength(1)
    }
    for (const name of files) {
      if (name === 'coworker.20261127080000.log') continue
      expect(readFileSync(path.join(logsDir, name), 'utf8').length).toBeLessThan(400)
    }
  })

  it('keeps every line when rotations fall into the same millisecond', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-logger-collision-'))
    dirs.push(dir)
    const logsDir = path.join(dir, 'logs')
    mkdirSync(logsDir, { recursive: true })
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
    // The first rotation keeps the plain stamp; the later ones are counted.
    expect(files).toContain(`coworker.${stamp}.log`)
    expect(files).toContain(`coworker.${stamp}-1.log`)
    expect(files).toContain(`coworker.${stamp}-2.log`)
    expect(files.at(-1)).toBe('coworker.log')
    expect(files.length).toBeGreaterThan(4)
    const onDisk = files.flatMap((name) =>
      readFileSync(path.join(logsDir, name), 'utf8').split('\n'),
    )
    for (const line of lines) {
      expect(onDisk.filter((entry) => entry === line)).toHaveLength(1)
    }
  })

  it('keeps logging to the console when the file cannot be written', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-logger-broken-'))
    dirs.push(dir)
    // A regular file used as the log directory makes every append fail.
    const blocker = path.join(dir, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const failures: Error[] = []
    const consoleLines: string[] = []
    const log = configureLogging({
      filePath: path.join(blocker, 'coworker.log'),
      colorize: false,
      now: () => FIXED,
      writeConsole: (line) => consoleLines.push(line),
      onError: (error) => failures.push(error),
    })
    const log2 = log.child('startup')
    log2.info('still visible')
    log2.error('second message')
    await log.flush()
    await new Promise((r) => setTimeout(r, 50))
    expect(consoleLines).toEqual([
      '09:05:07 | INFO     | [startup] still visible',
      '09:05:07 | ERROR    | [startup] second message',
    ])
    expect(failures).toHaveLength(1)
    expect(failures[0]?.message).toMatch(/ENOTDIR|EACCES|EPERM|ENOENT/i)
    expect(existsSync(path.join(blocker, 'coworker.log'))).toBe(false)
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
    configureLogging({ colorize: false, now: () => FIXED, writeConsole: collect })
    expect(early.scope).toBe('boot')
    early.info('ready')
    expect(lines.at(-1)).toBe('09:05:07 | INFO     | [boot] ready')
  })
})
