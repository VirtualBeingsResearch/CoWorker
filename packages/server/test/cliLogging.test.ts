import type { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  configureLogging,
  flushLogging,
  getLogger,
  loadConfig,
  resetLogging,
  tr,
} from '@coworker/core'
import {
  configureRuntimeLogging,
  installCrashLogging,
  performInPlaceRestart,
  runTeardownStep,
} from '../src/index.js'

/**
 * How the command wires the logger: it is installed before anything reports,
 * it follows `COWORKER_LOG_LEVEL`, and what takes the process down is recorded
 * without changing how Node exits.
 */

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  // Let the logger finish writing before its temporary directory is removed;
  // on Windows a pending write would otherwise race the cleanup (ENOTEMPTY).
  await flushLogging()
  resetLogging()
  while (cleanups.length > 0) await cleanups.pop()?.()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

/**
 * Fires the monitor the way Node does before printing an uncaught exception.
 * The typings of `process.emit` do not list the event.
 */
function emitUncaughtMonitor(error: Error, origin: NodeJS.UncaughtExceptionOrigin): void {
  ;(process as unknown as NodeJS.EventEmitter).emit('uncaughtExceptionMonitor', error, origin)
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-cli-logging-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function configFor(dataDir: string): ReturnType<typeof loadConfig> {
  return loadConfig({
    ...process.env,
    COWORKER_DATA_DIR: dataDir,
    COWORKER_PROFILE: 'desktop',
    ADMIN__CONFIG_FILE: path.join(dataDir, 'admin_config.json'),
  })
}

/** A log file with the console lines collected next to it. */
function record(prefix: string, consoleLevel: 'info' | 'silent' = 'info') {
  const filePath = path.join(tempDir(prefix), 'coworker.log')
  const lines: string[] = []
  configureLogging({
    filePath,
    consoleLevel,
    colorize: false,
    writeConsole: (line) => lines.push(line),
  })
  return { filePath, lines, file: () => readFileSync(filePath, 'utf8') }
}

describe('logging as the command installs it', () => {
  it('installs the logger in the effective logs directory, under the data directory by default', async () => {
    const dir = tempDir('dir')
    const config = configFor(dir)
    expect(configureRuntimeLogging(config, {}, dir)).toBe(path.join(dir, 'logs'))
    getLogger('server.cli').info('Starting coworker')
    await flushLogging()
    expect(readFileSync(path.join(dir, 'logs', 'coworker.log'), 'utf8')).toContain(
      '| INFO     | server.cli | Starting coworker',
    )

    expect(configureRuntimeLogging(config, { logs_dir: 'elsewhere' }, dir)).toBe(
      path.join(dir, 'elsewhere'),
    )
    getLogger('server.cli').child('memory').info('pinned')
    await flushLogging()
    expect(readFileSync(path.join(dir, 'elsewhere', 'coworker.log'), 'utf8')).toContain(
      '| INFO     | server.cli.memory | pinned',
    )
  })

  it('follows COWORKER_LOG_LEVEL for the console', () => {
    vi.stubEnv('COWORKER_LOG_LEVEL', 'error')
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    configureRuntimeLogging(configFor(tempDir('level')), {}, undefined)
    getLogger('server.cli').info('below the level')
    getLogger('server.cli').error('kept')
    expect(stderr.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringContaining('| ERROR    | [server.cli] kept'),
    ])
  })
})

describe('what takes the process down', () => {
  function hooks(prefix: string) {
    const captured = record(prefix)
    // Node's own warning listener prints to stderr; the test output stays clean.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    cleanups.push(installCrashLogging())
    return captured
  }

  it('records an uncaught exception with its stack and leaves the exit to Node', async () => {
    const { file, lines } = hooks('uncaught')
    // Node calls the monitor before it prints the error and exits; here by hand.
    emitUncaughtMonitor(new Error('boom'), 'uncaughtException')
    await flushLogging()
    expect(lines).toEqual([
      expect.stringContaining(
        `| ERROR    | [server.cli.node] ${tr('log.uncaught_exception')}: boom`,
      ),
    ])
    expect(file()).toContain('Error: boom')
    expect(file()).toContain('"origin":"uncaughtException"')
  })

  it('records an unhandled rejection once and throws it again, so the process still fails', async () => {
    const { lines } = hooks('rejection')
    const boom = new Error('rejected')
    expect(() => process.emit('unhandledRejection', boom, Promise.resolve())).toThrow(boom)
    // Thrown again, it comes back as the uncaught exception it becomes.
    emitUncaughtMonitor(boom, 'uncaughtException')
    await flushLogging()
    expect(lines.filter((line) => line.includes(tr('log.unhandled_rejection')))).toHaveLength(1)
    expect(lines.some((line) => line.includes(tr('log.uncaught_exception')))).toBe(false)
  })

  it('records a Node.js warning with its name and code', async () => {
    const { file, lines } = hooks('warning')
    const warning = Object.assign(new Error('something is deprecated'), {
      name: 'DeprecationWarning',
      code: 'DEP0001',
    })
    process.emit('warning', warning)
    await flushLogging()
    expect(lines).toEqual([
      expect.stringContaining(
        `| WARNING  | [server.cli.node] ${tr('log.node_warning', { name: 'DeprecationWarning' })}: something is deprecated`,
      ),
    ])
    expect(file()).toContain('"code":"DEP0001"')
  })

  it('stops recording once its hooks are removed', async () => {
    const { lines } = hooks('removed')
    cleanups.pop()?.()
    emitUncaughtMonitor(new Error('boom'), 'uncaughtException')
    process.emit('warning', new Error('late'))
    await flushLogging()
    expect(lines).toEqual([])
  })
})

describe('restart and teardown lines', () => {
  it('puts the restart line on the disk before the process is replaced', () => {
    const { filePath } = record('restart', 'silent')
    let onDiskAtExecve = ''
    performInPlaceRestart({
      platform: 'linux',
      execPath: '/usr/bin/node',
      execArgv: [],
      argv: ['/usr/bin/node', '/app/cli.js'],
      env: {},
      execveFn: (() => {
        onDiskAtExecve = readFileSync(filePath, 'utf8')
        throw new Error('stopped right after reading the log')
      }) as unknown as (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => never,
      spawnFn: ((_file: string) => ({ unref() {} })) as unknown as typeof spawn,
    })
    expect(onDiskAtExecve).toContain(
      '| INFO     | server.cli.restart | Replacing process via process.execve...',
    )
  })

  it('reports a failed teardown step with its cause, under the teardown scope', async () => {
    const { lines } = record('teardown')
    expect(await runTeardownStep('demo', () => Promise.reject(new Error('step broke')))).toBe(false)
    expect(lines).toEqual([
      expect.stringContaining('| WARNING  | [server.cli.teardown] Step "demo" failed: step broke'),
    ])
  })
})
