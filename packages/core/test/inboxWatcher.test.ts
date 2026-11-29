import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine, NoopEmbedder, SqliteMemoryStore } from '@coworker/memory'
import {
  AgentRuntime,
  Brain,
  InboxWatcher,
  configureLogging,
  extractInboxSender,
  flushLogging,
  resetLogging,
  type InboxWatcherOptions,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-inbox-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeInbox(
  prefix: string,
  options: Pick<InboxWatcherOptions, 'pollIntervalSeconds' | 'dataDir' | 'onPollError'> = {},
) {
  const dataDir = makeTempDir(prefix)
  const inboxDir = path.join(dataDir, 'inbox')
  mkdirSync(inboxDir, { recursive: true })
  const watcher = new InboxWatcher({ inboxDir, ...options })
  cleanups.push(() => watcher.stop())
  return { dataDir, inboxDir, watcher }
}

describe('InboxWatcher drop-directory polling', () => {
  it('stays a pure memory queue without an inbox directory', async () => {
    const inbox = new InboxWatcher()
    inbox.start()
    expect(inbox.isPolling).toBe(false)
    expect(inbox.pollingDirectory).toBeNull()
    expect(inbox.poll()).toBe(0)

    await inbox.push({ participant_id: 'alice', content: 'hello', source: 'rest' })
    const events = inbox.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ participant_id: 'alice', content: 'hello' })
    expect(events[0]!.event_id).toBeTruthy()
  })

  it.each([
    ['20240101_120000_alice', 'alice'],
    ['20240101_120000_bob_smith', 'bob_smith'],
    ['nodatetime', 'unknown'],
    ['ts_alice', 'unknown'],
  ])('reads the sender from the file name %s', (stem, expected) => {
    expect(extractInboxSender(stem)).toBe(expected)
  })

  it('turns a dropped markdown file into an inbound message and moves it to processed/', () => {
    const { inboxDir, watcher } = makeInbox('md')
    const file = path.join(inboxDir, '20240101_120000_alice.md')
    writeFileSync(file, '  hello from file\n', 'utf8')

    expect(watcher.poll()).toBe(1)

    const events = watcher.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      participant_id: 'alice',
      content: 'hello from file',
      source: 'file',
    })
    expect(events[0]!.attachments).toBeUndefined()
    expect(existsSync(file)).toBe(false)
    expect(readFileSync(path.join(inboxDir, 'processed', '20240101_120000_alice.md'), 'utf8')).toBe(
      '  hello from file\n',
    )
    // Nothing left to do on the next poll.
    expect(watcher.poll()).toBe(0)
  })

  it('deletes an empty markdown file without producing an event', () => {
    const { inboxDir, watcher } = makeInbox('empty')
    const file = path.join(inboxDir, '20240101_120000_alice.md')
    writeFileSync(file, '   \n  ', 'utf8')

    expect(watcher.poll()).toBe(0)

    expect(existsSync(file)).toBe(false)
    expect(watcher.getPending()).toEqual([])
  })

  it('turns an image into an attachment with its bytes and a saved copy', () => {
    const { dataDir, inboxDir, watcher } = makeInbox('png')
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1])
    const file = path.join(inboxDir, '20240101_120000_alice.png')
    writeFileSync(file, bytes)

    expect(watcher.poll()).toBe(1)

    const [event] = watcher.getPending()
    expect(event).toMatchObject({ participant_id: 'alice', content: '', source: 'file' })
    const attachment = event!.attachments![0]!
    expect(attachment.filename).toBe('20240101_120000_alice.png')
    expect(attachment.media_type).toBe('image/png')
    expect(attachment.data).toBe(bytes.toString('base64'))
    expect(path.basename(attachment.saved_path)).toMatch(
      /^[A-Za-z0-9_-]{12}_20240101_120000_alice\.png$/,
    )
    // Python layout: attachments live next to the inbox directory.
    expect(path.dirname(attachment.saved_path)).toBe(path.join(dataDir, 'attachments'))
    expect(readFileSync(attachment.saved_path).equals(bytes)).toBe(true)
    expect(existsSync(file)).toBe(false)
  })

  it('turns any other file into an attachment without content', () => {
    const { inboxDir, watcher } = makeInbox('zip')
    const file = path.join(inboxDir, '20240101_120000_bob.zip')
    writeFileSync(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]))

    expect(watcher.poll()).toBe(1)

    const attachment = watcher.getPending()[0]!.attachments![0]!
    expect(attachment).toMatchObject({
      filename: '20240101_120000_bob.zip',
      media_type: 'application/octet-stream',
      data: null,
    })
    expect(existsSync(attachment.saved_path)).toBe(true)
  })

  it('routes text through interceptors but always delivers attachments to the main loop', () => {
    const { inboxDir, watcher } = makeInbox('intercept')
    const seen: string[] = []
    watcher.setInterceptor((event) => {
      seen.push(event.attachments ? 'attachment' : 'text')
      return true
    })
    writeFileSync(path.join(inboxDir, '20240101_120000_alice.md'), 'hi', 'utf8')
    writeFileSync(path.join(inboxDir, '20240101_120000_bob.pdf'), '%PDF-1.4', 'utf8')

    expect(watcher.poll()).toBe(2)

    expect(seen).toEqual(['text'])
    const events = watcher.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]!.attachments?.[0]?.media_type).toBe('application/pdf')
  })

  it('leaves a file in place and reports it when it cannot be processed', () => {
    const errors: Array<{ message: string; filePath: string }> = []
    const { inboxDir, watcher } = makeInbox('failure', {
      onPollError: (error, filePath) => {
        errors.push({ message: error instanceof Error ? error.message : String(error), filePath })
      },
    })
    const name = '20240101_120000_alice.md'
    const file = path.join(inboxDir, name)
    writeFileSync(file, 'hello', 'utf8')
    // A directory in the way makes the move into processed/ fail.
    mkdirSync(path.join(inboxDir, 'processed', name), { recursive: true })

    expect(watcher.poll()).toBe(0)

    expect(errors).toHaveLength(1)
    expect(errors[0]!.filePath).toBe(file)
    expect(watcher.getPending()).toEqual([])
    expect(existsSync(file)).toBe(true)
  })

  it('ignores the processed directory, subdirectories and .gitkeep', () => {
    const { inboxDir, watcher } = makeInbox('skip')
    mkdirSync(path.join(inboxDir, 'notes'))
    writeFileSync(path.join(inboxDir, 'notes', 'x.md'), 'nested', 'utf8')
    writeFileSync(path.join(inboxDir, '.gitkeep'), '', 'utf8')

    expect(watcher.poll()).toBe(0)
    expect(watcher.getPending()).toEqual([])
    expect(existsSync(path.join(inboxDir, '.gitkeep'))).toBe(true)
  })

  it('polls on an interval once started and stops on stop()', () => {
    vi.useFakeTimers()
    const { inboxDir, watcher } = makeInbox('interval', { pollIntervalSeconds: 2 })
    writeFileSync(path.join(inboxDir, '20240101_120000_alice.md'), 'before start', 'utf8')

    watcher.start()
    expect(watcher.isPolling).toBe(true)
    // The first poll runs immediately.
    expect(watcher.getPending().map((e) => e.content)).toEqual(['before start'])

    writeFileSync(path.join(inboxDir, '20240101_120001_bob.md'), 'later', 'utf8')
    vi.advanceTimersByTime(1999)
    expect(watcher.size).toBe(0)
    vi.advanceTimersByTime(1)
    expect(watcher.getPending().map((e) => e.content)).toEqual(['later'])

    watcher.stop()
    expect(watcher.isPolling).toBe(false)
    writeFileSync(path.join(inboxDir, '20240101_120002_carol.md'), 'after stop', 'utf8')
    vi.advanceTimersByTime(10_000)
    expect(watcher.size).toBe(0)
    expect(existsSync(path.join(inboxDir, '20240101_120002_carol.md'))).toBe(true)
  })

  it('creates the inbox, processed and attachments directories on start()', () => {
    const dataDir = makeTempDir('mkdir')
    const watcher = new InboxWatcher({ inboxDir: path.join(dataDir, 'data', 'inbox') })
    cleanups.push(() => watcher.stop())

    watcher.start()

    expect(existsSync(path.join(dataDir, 'data', 'inbox', 'processed'))).toBe(true)
    expect(existsSync(path.join(dataDir, 'data', 'attachments'))).toBe(true)
  })

  it('reports starting and stopping on the console, and each received file only in the log file', async () => {
    const logPath = path.join(makeTempDir('log'), 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const { inboxDir, watcher } = makeInbox('logged', { pollIntervalSeconds: 2 })
    writeFileSync(path.join(inboxDir, '20240101_120000_alice.md'), 'hello', 'utf8')
    writeFileSync(path.join(inboxDir, '20240101_120000_bob.png'), Buffer.from([137, 80]))
    writeFileSync(path.join(inboxDir, '20240101_120000_carol.zip'), Buffer.from([0x50]))

    watcher.start()
    watcher.stop()
    await flushLogging()

    // Starting and stopping are lifecycle facts; what arrived is per-file detail.
    expect(lines).toEqual([
      expect.stringMatching(
        /\| INFO\s+\| \[core\.inboxWatcher\] InboxWatcher started, polling .*[/\\]inbox$/,
      ),
      expect.stringMatching(/\| INFO\s+\| \[core\.inboxWatcher\] InboxWatcher stopped$/),
    ])
    // The file keeps the same two lines and, between them, every file that arrived.
    const entries = readFileSync(logPath, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => line.replace(/^\S+ \S+ /, ''))
    expect(entries).toEqual([
      `| INFO     | core.inboxWatcher | InboxWatcher started, polling ${inboxDir}`,
      '| DEBUG    | core.inboxWatcher | Inbox: received message from alice',
      '| DEBUG    | core.inboxWatcher | Inbox: received attachment 20240101_120000_bob.png from bob',
      '| DEBUG    | core.inboxWatcher | Inbox: received file attachment 20240101_120000_carol.zip from carol',
      '| INFO     | core.inboxWatcher | InboxWatcher stopped',
    ])
  })

  it('wakes a resting loop when a file arrives', async () => {
    vi.useFakeTimers()
    const { inboxDir, watcher } = makeInbox('wake', { pollIntervalSeconds: 1 })
    watcher.start()
    writeFileSync(path.join(inboxDir, '20240101_120000_alice.md'), 'wake up', 'utf8')

    const woken = watcher.waitForMessage(30_000)
    vi.advanceTimersByTime(1000)

    await expect(woken).resolves.toBe(true)
    expect(watcher.getPending().map((e) => e.content)).toEqual(['wake up'])
  })
})

describe('AgentRuntime inbox wiring', () => {
  it('polls the configured drop directory while the loop runs and stops with it', async () => {
    const memory = new MemoryEngine({
      store: new SqliteMemoryStore(':memory:'),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    const dataDir = makeTempDir('runtime')
    const inboxDir = path.join(dataDir, 'inbox')
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider({
      name: 'mock',
      defaultModel: 'm1',
      complete: async () => ({
        content: '',
        toolCalls: [],
        stopReason: 'end_turn' as const,
        model: 'm1',
        provider: 'mock',
        usage: {},
        reasoningContent: null,
      }),
    })
    const runtime = new AgentRuntime({
      brain,
      memory,
      inbox: { inboxDir, dataDir, pollIntervalSeconds: 0.05 },
      paused: true,
    })
    cleanups.push(() => runtime.close())

    expect(runtime.inboxWatcher.pollingDirectory).toBe(inboxDir)
    expect(runtime.inboxWatcher.isPolling).toBe(false)

    runtime.startLoop()
    expect(runtime.inboxWatcher.isPolling).toBe(true)
    mkdirSync(inboxDir, { recursive: true })
    writeFileSync(path.join(inboxDir, '20240101_120000_alice.md'), 'dropped while paused', 'utf8')
    for (let i = 0; i < 50 && runtime.inboxWatcher.size === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Paused: the message waits in the queue instead of starting a cycle.
    expect(runtime.inboxWatcher.getPending().map((e) => e.content)).toEqual([
      'dropped while paused',
    ])
    expect(runtime.state.cycle_count).toBe(0)

    await runtime.stopLoop()
    expect(runtime.inboxWatcher.isPolling).toBe(false)
  })

  it('logs a file it cannot process as an error that names the file and carries the failure as its cause', async () => {
    const memory = new MemoryEngine({
      store: new SqliteMemoryStore(':memory:'),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    cleanups.push(() => memory.close())
    const brain = new Brain('mock', 'm1', { retryBackoffMs: 0 })
    brain.registerProvider({
      name: 'mock',
      defaultModel: 'm1',
      complete: async () => ({
        content: '',
        toolCalls: [],
        stopReason: 'end_turn' as const,
        model: 'm1',
        provider: 'mock',
        usage: {},
        reasoningContent: null,
      }),
    })
    const dataDir = makeTempDir('runtime-failure')
    const inboxDir = path.join(dataDir, 'inbox')
    mkdirSync(inboxDir, { recursive: true })
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const runtime = new AgentRuntime({ brain, memory, inbox: { inboxDir, dataDir } })
    cleanups.push(() => runtime.close())
    const name = '20240101_120000_alice.md'
    const file = path.join(inboxDir, name)
    writeFileSync(file, 'hello', 'utf8')
    // A directory in the way makes the move into processed/ fail.
    mkdirSync(path.join(inboxDir, 'processed', name), { recursive: true })

    const failures = () => lines.filter((line) => /\| ERROR\s+\| \[core\.agent\] /.test(line))
    runtime.inboxWatcher.poll()

    expect(failures()).toHaveLength(1)
    expect(failures()[0]).toContain(file)
    // The failure is the cause, named once rather than repeated inside the message.
    expect(failures()[0]!.match(/rename/g)).toHaveLength(1)

    // Every poll retries the file; while it stays, the console is not flooded with it.
    runtime.inboxWatcher.poll()
    runtime.inboxWatcher.poll()
    expect(failures()).toHaveLength(1)

    // Taken away and put back, it is a new failure.
    rmSync(path.join(inboxDir, 'processed'), { recursive: true, force: true })
    rmSync(file, { force: true })
    runtime.inboxWatcher.poll()
    writeFileSync(file, 'hello', 'utf8')
    mkdirSync(path.join(inboxDir, 'processed', name), { recursive: true })
    runtime.inboxWatcher.poll()
    expect(failures()).toHaveLength(2)
  })
})
