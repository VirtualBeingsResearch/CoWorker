import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Identity,
  configureLogging,
  flushLogging,
  readIdentityField,
  readIdentitySnapshot,
  resetLogging,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-identity-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeIdentity(prefix: string): { dir: string; identity: Identity } {
  const dir = makeTempDir(prefix)
  const identity = new Identity(path.join(dir, 'identity'))
  identity.load()
  return { dir, identity }
}

const SUCCESS = { status: 'success', country: 'China', regionName: 'Guangdong', city: 'Guangzhou' }

/** A fetch that answers the IP geolocation request from a canned payload. */
function locationService(payload: unknown, status = 200) {
  const urls: string[] = []
  const fetchImpl: typeof fetch = async (input) => {
    urls.push(String(input instanceof Request ? input.url : input))
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetchImpl, urls }
}

describe('Identity.detectLocation', () => {
  it('records the city the IP is in, in the runtime language, the first time only', async () => {
    const { dir, identity } = makeIdentity('locate')
    const service = locationService(SUCCESS)

    expect(await identity.detectLocation({ fetchImpl: service.fetchImpl })).toBe(true)

    expect(readFileSync(path.join(dir, 'identity', 'current_location.txt'), 'utf8')).toBe(
      'China · Guangdong · Guangzhou',
    )
    expect(identity.currentLocation).toBe('China · Guangdong · Guangzhou')
    const url = new URL(service.urls[0]!)
    expect(url.origin + url.pathname).toBe('http://ip-api.com/json/')
    expect(url.searchParams.get('fields')).toBe('status,city,regionName,country')
    // The runtime locale is Chinese unless configured otherwise.
    expect(url.searchParams.get('lang')).toBe('zh-CN')

    // A second start does not look the location up again.
    expect(await identity.detectLocation({ fetchImpl: service.fetchImpl })).toBe(false)
    expect(service.urls).toHaveLength(1)

    // The location is now part of who the agent says it is.
    identity.update({ name: 'Sora' })
    expect(identity.toSystemPromptSection()).toContain('China · Guangdong · Guangzhou')
  })

  it('asks for place names in English when the runtime language is English', async () => {
    const { identity } = makeIdentity('lang')
    const service = locationService(SUCCESS)

    await identity.detectLocation({ locale: 'en', fetchImpl: service.fetchImpl })

    expect(new URL(service.urls[0]!).searchParams.get('lang')).toBe('en-US')
  })

  it('never overwrites a location that is already recorded', async () => {
    const dir = makeTempDir('keep')
    const identityDir = path.join(dir, 'identity')
    const previous = new Identity(identityDir)
    previous.update({ current_location: 'Hangzhou' })
    const service = locationService(SUCCESS)
    const identity = new Identity(identityDir)
    identity.load()

    expect(await identity.detectLocation({ fetchImpl: service.fetchImpl })).toBe(false)

    expect(service.urls).toEqual([])
    expect(identity.currentLocation).toBe('Hangzhou')
    expect(readFileSync(path.join(identityDir, 'current_location.txt'), 'utf8')).toBe('Hangzhou')
  })

  it('leaves the location unknown when the lookup cannot be used', async () => {
    const cases: Array<[string, typeof fetch]> = [
      [
        'the service refuses',
        locationService({ status: 'fail', message: 'private range' }).fetchImpl,
      ],
      ['the response is an error', locationService(SUCCESS, 500).fetchImpl],
      [
        'no place is returned',
        locationService({ status: 'success', country: '', regionName: '', city: '' }).fetchImpl,
      ],
      [
        'the payload is not what was expected',
        async () => new Response('not json', { status: 200 }),
      ],
      [
        'the network is down',
        async () => {
          throw new TypeError('fetch failed')
        },
      ],
    ]
    for (const [name, fetchImpl] of cases) {
      const { dir, identity } = makeIdentity('offline')

      expect(await identity.detectLocation({ fetchImpl }), name).toBe(false)

      expect(existsSync(path.join(dir, 'identity', 'current_location.txt')), name).toBe(false)
      expect(identity.currentLocation, name).toBe('')
    }
  })

  it('skips the parts of the place the service did not return', async () => {
    const { identity } = makeIdentity('partial')
    const service = locationService({ status: 'success', country: 'Japan', city: 'Kyoto' })

    await identity.detectLocation({ fetchImpl: service.fetchImpl })

    expect(identity.currentLocation).toBe('Japan · Kyoto')
  })

  it('reports a detected location on the console, and a failed lookup only in the log file', async () => {
    const logPath = path.join(makeTempDir('log'), 'coworker.log')
    const lines: string[] = []
    configureLogging({
      filePath: logPath,
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())
    const { identity: offline } = makeIdentity('offline')
    const { identity: located } = makeIdentity('located')

    expect(
      await offline.detectLocation({
        fetchImpl: async () => {
          throw new TypeError('fetch failed')
        },
      }),
    ).toBe(false)
    expect(await located.detectLocation({ fetchImpl: locationService(SUCCESS).fetchImpl })).toBe(
      true,
    )
    await flushLogging()

    // Where the agent is is worth a console line; being offline is routine.
    expect(lines).toEqual([
      expect.stringMatching(/\| INFO\s+\| \[core\.identity\] Identity loaded: name=''/),
      expect.stringMatching(/\| INFO\s+\| \[core\.identity\] Identity loaded: name=''/),
      expect.stringMatching(
        /\| INFO\s+\| \[core\.identity\] Location detected: China · Guangdong · Guangzhou$/,
      ),
    ])
    const file = readFileSync(logPath, 'utf8')
    expect(file).toContain('DEBUG    | core.identity | IP location detection failed:')
    expect(file).toContain('TypeError: fetch failed')
  })
})

describe('on-demand identity reads', () => {
  it('reads identity files without creating the directory or emitting info logs', () => {
    const dir = makeTempDir('ondemand')
    const identityDir = path.join(dir, 'identity')
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })
    cleanups.push(() => resetLogging())

    expect(readIdentityField(identityDir, 'name')).toBe('')
    expect(readIdentitySnapshot(identityDir)).toEqual({
      name: '',
      personality: '',
      currentLocation: '',
      isInitialized: false,
    })

    const silentIdentity = new Identity(identityDir)
    silentIdentity.load({ silent: true, ensureDir: false })
    expect(silentIdentity.name).toBe('')
    expect(existsSync(identityDir)).toBe(false)
    expect(lines).toEqual([])

    mkdirSync(identityDir, { recursive: true })
    writeFileSync(path.join(identityDir, 'name.txt'), '  Sora \n', 'utf8')
    writeFileSync(path.join(identityDir, 'personality.md'), '  Calm and direct.\n', 'utf8')
    writeFileSync(path.join(identityDir, 'current_location.txt'), ' Kyoto ', 'utf8')

    expect(readIdentityField(identityDir, 'name')).toBe('Sora')
    expect(readIdentityField(identityDir, 'personality')).toBe('Calm and direct.')
    expect(readIdentityField(identityDir, 'current_location')).toBe('Kyoto')
    expect(readIdentitySnapshot(identityDir)).toEqual({
      name: 'Sora',
      personality: 'Calm and direct.',
      currentLocation: 'Kyoto',
      isInitialized: true,
    })
    expect(lines).toEqual([])
  })

  it('caches personality.md by file stat metadata and reloads when modified or removed', () => {
    const dir = makeTempDir('personality-cache')
    const identityDir = path.join(dir, 'identity')
    mkdirSync(identityDir, { recursive: true })
    const personalityPath = path.join(identityDir, 'personality.md')
    writeFileSync(personalityPath, 'First draft\n', 'utf8')
    const t0 = new Date(Date.now() - 10_000)
    utimesSync(personalityPath, t0, t0)

    const readSpy = vi.spyOn(fs, 'readFileSync')
    cleanups.push(() => readSpy.mockRestore())
    const personalityReads = () =>
      readSpy.mock.calls.filter((call) => String(call[0]) === personalityPath).length

    expect(readIdentityField(identityDir, 'personality')).toBe('First draft')
    expect(personalityReads()).toBe(1)

    // Repeated field and snapshot reads reuse the cached text when stat metadata is unchanged.
    expect(readIdentityField(identityDir, 'personality')).toBe('First draft')
    expect(readIdentitySnapshot(identityDir).personality).toBe('First draft')
    expect(personalityReads()).toBe(1)

    // External edit with updated mtime invalidates the cache and re-reads.
    writeFileSync(personalityPath, 'Second draft\n', 'utf8')
    const t1 = new Date(t0.getTime() + 5_000)
    utimesSync(personalityPath, t1, t1)
    expect(readIdentityField(identityDir, 'personality')).toBe('Second draft')
    expect(personalityReads()).toBe(2)

    // Same-length update via Identity.update() evicts the cache immediately.
    const identity = new Identity(identityDir)
    identity.update({ personality: 'Third! draft' })
    expect(readIdentityField(identityDir, 'personality')).toBe('Third! draft')

    // Removing the file evicts the cache and returns an empty string.
    rmSync(personalityPath)
    expect(readIdentityField(identityDir, 'personality')).toBe('')
  })
})
