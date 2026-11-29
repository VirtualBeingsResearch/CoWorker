import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, flushLogging, resetLogging } from '@coworker/core'
import {
  DesktopReleaseStore,
  DesktopUpdateSyncService,
  GitHubReleaseSource,
  type ReleasePage,
  type ReleaseSource,
  type SyncRuntimeSpec,
  type SyncStatus,
} from '../src/desktopUpdates.js'

const emptyRateLimit = () => ({
  limit: null,
  remaining: null,
  reset_at: null,
  retry_after_seconds: null,
})
const emptyPage = (): ReleasePage => ({
  releases: [],
  etag: null,
  not_modified: false,
  rate_limit: emptyRateLimit(),
  skipped: [],
})
/** A console line without its clock prefix, so entries can be compared verbatim. */
const withoutClock = (lines: string[]) =>
  lines.map((line) => line.replace(/^\d{2}:\d{2}:\d{2} \| /, ''))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return true
    await sleep(10)
  }
  return condition()
}

/** An upstream that only counts how often it is asked for releases. */
function countingSource(onFetch?: () => void): ReleaseSource & { calls: number } {
  const source = {
    calls: 0,
    sourceSummary: {
      source_id: 'adbf7086-422d-48a0-8007-2a192b751d97',
      name: 'Test upstream',
      provider: 'github',
      endpoint: 'https://api.github.com',
      target: 'owner/repo',
      options: {},
    },
    async fetchReleases(): Promise<ReleasePage> {
      source.calls += 1
      onFetch?.()
      return emptyPage()
    },
    fingerprintRelease: () => null,
    async downloadRelease(): Promise<Record<string, unknown>> {
      throw new Error('no release is downloaded in these tests')
    },
  }
  return source
}

function specFor(source: ReleaseSource, intervalSeconds: number): SyncRuntimeSpec {
  return {
    source,
    sourceSummary: source.sourceSummary,
    runtimeKey: 'schedule-test',
    token: '',
    intervalSeconds,
    enabled: true,
    ready: true,
    readiness: 'ready',
    autoPublish: false,
  }
}

describe('Desktop update sync scheduling', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function createStore(): Promise<DesktopReleaseStore> {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-sync-schedule-'))
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
    return new DesktopReleaseStore(path.join(tmp, 'desktop_updates'))
  }
  const track = (service: DesktopUpdateSyncService) =>
    cleanups.push(() => service.stop().catch(() => {}))

  it('records the next run one interval ahead and re-arms after each run', async () => {
    const store = await createStore()
    const nextRunDuringFetch: Array<string | null> = []
    const source = countingSource(() => {
      void store.readSyncState().then((status) => nextRunDuringFetch.push(status.next_run_at))
    })
    const service = new DesktopUpdateSyncService(store, specFor(source, 0.15))
    track(service)

    const startedAt = Date.now()
    await service.start()
    expect(
      await waitUntil(async () => (await store.readSyncState()).next_run_at !== null, 2_000),
    ).toBe(true)
    const armedFor = Date.parse((await store.readSyncState()).next_run_at!)
    // Python writes `now + interval` before waiting, so the plan is visible in the UI.
    expect(armedFor - startedAt).toBeGreaterThanOrEqual(140)
    expect(armedFor - startedAt).toBeLessThan(1_000)

    // The run happens at the recorded time, not before.
    await sleep(70)
    expect(source.calls).toBe(0)
    expect(await waitUntil(() => source.calls === 1, 2_000)).toBe(true)
    expect(await waitUntil(() => !service.running, 2_000)).toBe(true)
    // While a run is in flight there is no future run planned...
    expect(nextRunDuringFetch[0]).toBeNull()
    const afterRun = await store.readSyncState()
    expect(afterRun.outcome).toBe('no_updates')
    expect(afterRun.trigger).toBe('scheduled')

    // ...and the scheduler arms the following run once it has finished.
    expect(
      await waitUntil(async () => (await store.readSyncState()).next_run_at !== null, 2_000),
    ).toBe(true)
    await service.stop()
    // A stopped service holds no planned run.
    expect((await store.readSyncState()).next_run_at).toBeNull()
  })

  it('honours a back-off left by a previous process instead of the regular interval', async () => {
    const store = await createStore()
    // The previous process was rate limited and recorded when to try again.
    const backOffUntil = Date.now() + 400
    const previous = await store.readSyncState()
    await store.writeSyncState({
      ...previous,
      outcome: 'rate_limited',
      phase: 'rate_limited',
      next_run_at: new Date(backOffUntil).toISOString(),
      last_error: 'API rate limit exceeded',
    } satisfies SyncStatus)
    const source = countingSource()
    const service = new DesktopUpdateSyncService(store, specFor(source, 0.03))
    track(service)

    const startedAt = Date.now()
    await service.start()
    // The 30ms interval is not used while the recorded back-off is in the future.
    await sleep(250)
    expect(source.calls).toBe(0)
    expect(await waitUntil(() => source.calls === 1, 3_000)).toBe(true)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(380)
    expect((await store.readSyncState()).outcome).toBe('no_updates')
  })

  it('does not retry a rate-limited upstream before its reset time', async () => {
    const store = await createStore()
    let hits = 0
    const firstHitAt = Date.now()
    // The reset stamp is rounded to whole seconds, so it lands 1.5s..2.5s ahead.
    const resetSeconds = Math.floor((firstHitAt + 2_500) / 1000)
    const upstream = await new Promise<Server>((resolve) => {
      const server = createServer((_req, res) => {
        hits += 1
        if (hits === 1) {
          // `retry-after` is shorter than the rate-limit window; the later one wins.
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': '2',
            'x-ratelimit-limit': '60',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetSeconds),
          })
          res.end(JSON.stringify({ message: 'API rate limit exceeded' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('[]')
      })
      server.listen(0, '127.0.0.1', () => resolve(server))
    })
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
    const source = new GitHubReleaseSource(
      {
        id: 'adbf7086-422d-48a0-8007-2a192b751d97',
        name: 'GitHub 上游',
        type: 'github',
        api_base_url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
        repository: 'owner/repo',
        token: '',
        include_drafts: false,
        include_prereleases: false,
        auto_publish: false,
      },
      1024 * 1024,
      2 * 1024 * 1024,
    )
    const service = new DesktopUpdateSyncService(store, specFor(source, 0.05))
    track(service)

    await service.start({ runImmediately: true })
    expect(await waitUntil(() => hits === 1, 2_000)).toBe(true)
    expect(
      await waitUntil(async () => (await store.readSyncState()).outcome === 'rate_limited', 2_000),
    ).toBe(true)
    const limited = await store.readSyncState()
    const planned = Date.parse(limited.next_run_at!)
    expect(Number.isFinite(planned)).toBe(true)
    // The retry is planned for the rate-limit reset, not for the regular interval.
    expect(planned - firstHitAt).toBeGreaterThanOrEqual(1_900)

    // A regular 50ms interval would have retried about thirty times by now.
    await sleep(1_500)
    expect(hits).toBe(1)
    expect(await waitUntil(() => hits >= 2, 6_000)).toBe(true)
    expect(Date.now() - firstHitAt).toBeGreaterThanOrEqual(1_900)
    expect(
      await waitUntil(async () => (await store.readSyncState()).outcome === 'no_updates', 2_000),
    ).toBe(true)
  })

  it('reports a failed synchronization at error, with the error as the cause', async () => {
    const store = await createStore()
    const consoleLines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    try {
      const source: ReleaseSource = {
        ...countingSource(),
        async fetchReleases(): Promise<ReleasePage> {
          throw new Error('upstream exploded')
        },
      }
      const service = new DesktopUpdateSyncService(store, specFor(source, 60))
      track(service)
      const status = await service.syncNow()
      expect(status.outcome).toBe('failed')
      // The failure needs attention, so it is one console line at error; the
      // level label is padded to eight characters.
      expect(
        withoutClock(consoleLines).filter((line) => line.includes('[server.desktopUpdates]')),
      ).toEqual([
        `${'ERROR'.padEnd(8)} | [server.desktopUpdates] Desktop release synchronization failed: upstream exploded`,
      ])
    } finally {
      resetLogging()
    }
  })

  it('keeps a skipped GitHub release out of the default console and records it in the file', async () => {
    const store = await createStore()
    // Drafts are disabled for this upstream, so its only release is skipped.
    const upstream = await new Promise<Server>((resolve) => {
      const server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify([
            { id: 7, tag_name: 'v0.9.0', draft: true, prerelease: false, assets: [] },
          ]),
        )
      })
      server.listen(0, '127.0.0.1', () => resolve(server))
    })
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())))
    const source = new GitHubReleaseSource(
      {
        id: 'adbf7086-422d-48a0-8007-2a192b751d97',
        name: 'GitHub 上游',
        type: 'github',
        api_base_url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
        repository: 'owner/repo',
        token: '',
        include_drafts: false,
        include_prereleases: false,
        auto_publish: false,
      },
      1024 * 1024,
      2 * 1024 * 1024,
    )
    const service = new DesktopUpdateSyncService(store, specFor(source, 60))
    track(service)

    const logFile = path.join(path.dirname(store.root), 'coworker.log')
    const consoleLines: string[] = []
    configureLogging({
      filePath: logFile,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    try {
      const status = await service.syncNow()
      expect(status.skipped_releases).toEqual(['v0.9.0: draft releases are disabled'])
      // Skips recur with every poll, so they are debug: the notice is absent
      // from the default console, and the file says which release and why.
      expect(
        consoleLines.filter((line) => line.includes('Skipped GitHub desktop release')),
      ).toEqual([])
      await flushLogging()
      expect(readFileSync(logFile, 'utf8')).toContain(
        `${'DEBUG'.padEnd(8)} | server.desktopUpdates | Skipped GitHub desktop release: v0.9.0: draft releases are disabled`,
      )
    } finally {
      resetLogging()
    }
  })
})
