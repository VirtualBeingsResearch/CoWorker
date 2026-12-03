import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settingsFilePath } from '../src/host/config.js'
import { CoworkerHost } from '../src/host/plugin.js'
import type { DshContext, RpcHandler, RpcResult } from '../src/host/dsh/types.js'
import {
  transportResponse,
  type CoworkerTransport,
  type SseListener,
  type SseStatusListener,
  type SseSubscription,
  type TransportDiagnosis,
  type TransportRequest,
  type TransportResponse,
} from '../src/host/transport/types.js'
import type {
  LocalCoworkerHandleLike,
  LocalLauncherOptions,
} from '../src/host/local/processManager.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
  vi.useRealTimers()
})

function jsonResponse(status: number, body: unknown): TransportResponse {
  return transportResponse(
    status,
    new Headers({ 'content-type': 'application/json' }),
    Buffer.from(JSON.stringify(body)),
  )
}

class FakeTransport implements CoworkerTransport {
  readonly mode = 'direct' as const
  closes = 0
  readonly requests: string[] = []

  constructor(readonly baseUrl: string) {}

  async fetch(pathname: string, _init?: TransportRequest): Promise<TransportResponse> {
    this.requests.push(pathname)
    if (pathname === '/api/communicate/register') {
      return jsonResponse(200, {
        participant_id: `participant:${this.baseUrl}`,
        registration_id: `registration:${this.baseUrl}`,
      })
    }
    if (pathname.startsWith('/api/communicate/register/')) {
      return jsonResponse(204, {})
    }
    return jsonResponse(200, {})
  }

  async openSse(
    _pathname: string,
    _onEvent: SseListener,
    _signal: AbortSignal,
    onStatus?: SseStatusListener,
  ): Promise<SseSubscription> {
    onStatus?.('open')
    return { close: () => onStatus?.('closed') }
  }

  async diagnose(): Promise<TransportDiagnosis> {
    return { mode: 'direct', baseUrl: this.baseUrl, reachable: true, latencyMs: 1 }
  }

  async close(): Promise<void> {
    this.closes += 1
  }
}

interface Harness {
  readonly ctx: DshContext
  readonly rpc: () => RpcHandler
  readonly transports: FakeTransport[]
  readonly launcher: {
    launcher: (options: LocalLauncherOptions) => Promise<LocalCoworkerHandleLike>
    starts: string[]
    stops: string[]
  }
  readonly persisted: Array<Record<string, unknown>>
}

function fakeContext(): Harness {
  const transports: FakeTransport[] = []
  const starts: string[] = []
  const stops: string[] = []
  const persisted: Array<Record<string, unknown>> = []
  const secrets = new Map<string, unknown>()
  const generated: string[] = []
  let rpcHandler: RpcHandler | undefined
  const services: Record<string, unknown> = {}

  const ctxObject = {
    effect: () => () => {},
    inject: (names: string[], callback: (scope: DshContext) => void) => {
      if (names.every((name) => services[name] !== undefined)) {
        callback(ctxObject as unknown as DshContext)
      }
      return () => {}
    },
    on: () => () => {},
    get: <T = unknown>(name: string): T | undefined => services[name] as T | undefined,
    logger: undefined,
    fiber: { entry: { id: 'coworker' } },
  }

  services['credentials'] = {
    readRecord: async (key: string) => secrets.get(key),
    modifyRecord: async (key: string, mutate: (current: unknown) => Promise<unknown>) => {
      const next = await mutate(secrets.get(key))
      secrets.set(key, next)
      return next
    },
    deleteRecord: async (key: string) => {
      secrets.delete(key)
    },
  }
  services['configEditor'] = {
    edit: async (_entry: unknown, change: (current: object, inherited: object) => object) => {
      persisted.push(change({}, {}) as Record<string, unknown>)
    },
  }
  services['connection'] = {
    requestRejection: () => undefined,
    rpc: {
      handle: (_channel: string, handler: RpcHandler) => {
        rpcHandler = handler
        return () => {
          rpcHandler = undefined
        }
      },
    },
  }
  services['webServer'] = { register: () => () => {} }

  const launcher = async (options: LocalLauncherOptions): Promise<LocalCoworkerHandleLike> => {
    starts.push(options.dataDir)
    let resolveExit: (code: number | null) => void = () => {}
    const exit = new Promise<number | null>((resolve) => {
      resolveExit = resolve
    })
    const url = `http://127.0.0.1:${45000 + starts.length}`
    generated.push(url)
    return {
      url,
      port: 45000 + starts.length,
      communicationToken: `local-token-${starts.length}`,
      pid: 4200 + starts.length,
      stop: async () => {
        stops.push(options.dataDir)
        resolveExit(0)
      },
      waitUntilExit: () => exit,
      onEvent: () => () => {},
    }
  }

  const ctx = ctxObject as unknown as DshContext
  return {
    ctx,
    rpc: () => {
      if (!rpcHandler) throw new Error('RPC handler was not registered')
      return rpcHandler
    },
    transports,
    launcher: { launcher, starts, stops },
    persisted,
  }
}

async function call(
  handler: RpcHandler,
  endpoint: string,
  payload: Record<string, unknown> = {},
): Promise<RpcResult> {
  return handler(endpoint, payload, new AbortController().signal)
}

describe('hot config apply', () => {
  it('saves a new local teammate and immediately starts it without a Host restart', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(
      harness.ctx,
      { coworkers: [], dshHome: root },
      {
        createTransport: ({ baseUrl }) => {
          const transport = new FakeTransport(baseUrl)
          harness.transports.push(transport)
          return transport
        },
        launcher: harness.launcher.launcher,
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()

    const handler = harness.rpc()
    const upserted = await call(handler, 'coworkers.upsert', {
      coworkers: [
        {
          id: 'local-one',
          displayName: 'Local One',
          mode: 'local',
          enabled: true,
          autoStart: true,
          dataDir: path.join(root, 'local-one'),
        },
      ],
    })
    expect(upserted.ok).toBe(true)
    // Saving runtime settings must persist to settings.json without invoking
    // configEditor.edit (which triggers a Cordis fiber reload and drops routes).
    expect(harness.persisted).toHaveLength(0)
    expect(existsSync(settingsFilePath(root))).toBe(true)
    expect(readFileSync(settingsFilePath(root), 'utf8')).toContain('"local-one"')
    expect(harness.launcher.starts).toHaveLength(0)

    const started = await call(handler, 'local.start', { coworkerId: 'local-one' })
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error(started.error.message)
    expect((started.value as Record<string, unknown>)['online']).toBe(true)
    expect(harness.launcher.starts).toHaveLength(1)
    expect(harness.transports).toHaveLength(1)

    const snapshot = await host.snapshot()
    const coworkers = snapshot['coworkers'] as Array<Record<string, unknown>>
    expect(coworkers.find((item) => item['id'] === 'local-one')?.['online']).toBe(true)
    const config = snapshot['config'] as Record<string, unknown>
    expect((config['coworkers'] as Array<Record<string, unknown>>)[0]?.['mode']).toBe('local')

    const stopped = await call(handler, 'local.stop', { coworkerId: 'local-one' })
    expect(stopped.ok).toBe(true)
    expect(harness.launcher.stops).toHaveLength(1)
    expect(harness.transports[0]?.closes).toBeGreaterThan(0)
  })

  it('returns local admin and communication tokens on demand without exposing them in baseline', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-credentials-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(
      harness.ctx,
      { coworkers: [], dshHome: root },
      {
        createTransport: ({ baseUrl }) => {
          const transport = new FakeTransport(baseUrl)
          harness.transports.push(transport)
          return transport
        },
        launcher: harness.launcher.launcher,
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()
    await call(handler, 'coworkers.upsert', {
      coworkers: [
        {
          id: 'local-credentials',
          displayName: 'Local Credentials',
          mode: 'local',
          enabled: true,
          autoStart: true,
          dataDir: path.join(root, 'local-credentials'),
        },
      ],
    })
    const started = await call(handler, 'local.start', { coworkerId: 'local-credentials' })
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error(started.error.message)

    const admin = await call(handler, 'local.admin', { coworkerId: 'local-credentials' })
    expect(admin.ok).toBe(true)
    if (!admin.ok) throw new Error(admin.error.message)
    expect(admin.value).toMatchObject({
      url: 'http://127.0.0.1:45001',
      communicationToken: 'local-token-1',
    })

    const credentials = await call(handler, 'coworkers.credentials', {
      coworkerId: 'local-credentials',
    })
    expect(credentials.ok).toBe(true)
    if (!credentials.ok) throw new Error(credentials.error.message)
    expect(credentials.value).toMatchObject({
      url: 'http://127.0.0.1:45001',
      communicationToken: 'local-token-1',
    })
    expect(typeof (credentials.value as Record<string, unknown>)['adminToken']).toBe('string')

    const baseline = await call(handler, 'baseline')
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.error.message)
    expect(JSON.stringify(baseline.value)).not.toContain('local-token-1')

    const missing = await call(handler, 'coworkers.credentials', { coworkerId: 'unknown' })
    expect(missing.ok).toBe(false)
    if (missing.ok) throw new Error('expected failure')
    expect(missing.error.code).toBe('coworker/not_found')
  })

  it('returns a remote teammate communication token through coworkers.credentials', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-remote-credentials-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(
      harness.ctx,
      { coworkers: [], dshHome: root },
      {
        createTransport: ({ baseUrl }) => {
          const transport = new FakeTransport(baseUrl)
          harness.transports.push(transport)
          return transport
        },
        launcher: harness.launcher.launcher,
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()
    const saved = await call(handler, 'coworkers.upsert', {
      coworkers: [
        {
          id: 'remote-credentials',
          displayName: 'Remote Credentials',
          mode: 'direct',
          baseUrl: 'http://192.168.1.20:8000',
          enabled: true,
          token: 'remote-communication-token',
          adminToken: 'remote-admin-token',
        },
      ],
    })
    expect(saved.ok).toBe(true)
    const credentials = await call(handler, 'coworkers.credentials', {
      coworkerId: 'remote-credentials',
    })
    expect(credentials.ok).toBe(true)
    if (!credentials.ok) throw new Error(credentials.error.message)
    expect(credentials.value).toMatchObject({
      url: 'http://192.168.1.20:8000',
      communicationToken: 'remote-communication-token',
      adminToken: 'remote-admin-token',
    })
  })

  it('honours an explicit local.start even when autoStart is off', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-manual-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(
      harness.ctx,
      { coworkers: [], dshHome: root },
      {
        createTransport: ({ baseUrl }) => {
          const transport = new FakeTransport(baseUrl)
          harness.transports.push(transport)
          return transport
        },
        launcher: harness.launcher.launcher,
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()
    const upserted = await call(handler, 'coworkers.upsert', {
      coworkers: [
        {
          id: 'manual-local',
          displayName: 'Manual Local',
          mode: 'local',
          enabled: true,
          autoStart: false,
          dataDir: path.join(root, 'manual-local'),
        },
      ],
    })
    expect(upserted.ok).toBe(true)
    expect(harness.launcher.starts).toHaveLength(0)
    const started = await call(handler, 'local.start', { coworkerId: 'manual-local' })
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error(started.error.message)
    expect((started.value as Record<string, unknown>)['online']).toBe(true)
    expect(harness.launcher.starts).toHaveLength(1)
  })

  it('reconnects a changed remote teammate and leaves an unchanged one online', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-remote-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(
      harness.ctx,
      { coworkers: [], dshHome: root },
      {
        createTransport: ({ baseUrl }) => {
          const transport = new FakeTransport(baseUrl)
          harness.transports.push(transport)
          return transport
        },
        launcher: harness.launcher.launcher,
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()

    const entry = {
      id: 'lan',
      displayName: 'LAN teammate',
      mode: 'direct',
      baseUrl: 'http://192.168.1.10:8000',
      enabled: true,
      token: 'lan-token',
    }
    const first = await call(handler, 'coworkers.upsert', { coworkers: [entry] })
    expect(first.ok).toBe(true)
    expect(harness.transports).toHaveLength(1)
    const firstStatus = await call(handler, 'coworkers.status', { coworkerId: 'lan' })
    expect((firstStatus as { ok: true; value: { online: boolean } }).value.online).toBe(true)

    // Saving the same entry must keep the existing stream.
    const unchanged = await call(handler, 'coworkers.upsert', {
      coworkers: [{ ...entry, token: undefined }],
    })
    expect(unchanged.ok).toBe(true)
    expect(harness.transports).toHaveLength(1)

    const changed = await call(handler, 'coworkers.upsert', {
      coworkers: [{ ...entry, baseUrl: 'http://192.168.1.11:9000', token: undefined }],
    })
    expect(changed.ok).toBe(true)
    expect(harness.transports).toHaveLength(2)
    expect(harness.transports[0]?.closes).toBeGreaterThan(0)
    const status = await call(handler, 'coworkers.status', { coworkerId: 'lan' })
    expect((status as { ok: true; value: { online: boolean } }).value.online).toBe(true)

    const removed = await call(handler, 'coworkers.remove', { coworkerId: 'lan' })
    expect(removed.ok).toBe(true)
    const snapshot = await host.snapshot()
    expect(snapshot['coworkers']).toEqual([])
  })

  it('reports a useful validation error for public plaintext HTTP', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-http-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(harness.ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()
    const result = await call(handler, 'coworkers.upsert', {
      coworkers: [
        {
          id: 'public',
          displayName: 'Public',
          mode: 'direct',
          baseUrl: 'http://example.com',
        },
      ],
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(result.error.code).toBe('coworker/config_invalid')
    expect(result.error.message).toContain('plaintext_remote_forbidden')
    expect(JSON.stringify(result.error.details)).toContain('public')
  })

  it('releases webServer routes synchronously on dispose so reload never leaves /coworker returning 405', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-reload-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const activeRoutes = new Map<string, unknown>()
    const services: Record<string, unknown> = {
      connection: {
        requestRejection: () => undefined,
        rpc: {
          handle: () => {
            throw new Error('cannot get property webServer without inject')
          },
        },
      },
      webServer: {
        register: (route: { path: string; handler: unknown }) => {
          if (activeRoutes.has(route.path)) {
            throw new Error(`duplicate route ${route.path}`)
          }
          activeRoutes.set(route.path, route.handler)
          return () => {
            if (activeRoutes.get(route.path) === route.handler) {
              activeRoutes.delete(route.path)
            }
          }
        },
      },
    }
    const ctx = {
      effect: () => () => {},
      inject: (names: string[], cb: (scope: DshContext) => void) => {
        if (names.every((n) => services[n] !== undefined)) cb(ctx as unknown as DshContext)
        return () => {}
      },
      on: () => () => {},
      get: <T = unknown>(name: string): T | undefined => services[name] as T | undefined,
    } as unknown as DshContext

    let releaseStop!: () => void
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const slowLauncher = async (): Promise<LocalCoworkerHandleLike> => ({
      url: 'http://127.0.0.1:46001',
      port: 46001,
      communicationToken: 'tok',
      pid: 9999,
      stop: () => stopGate,
      waitUntilExit: () => new Promise<number | null>(() => {}),
      onEvent: () => () => {},
    })

    const first = new CoworkerHost(
      ctx,
      {
        dshHome: root,
        coworkers: [
          {
            id: 'local-slow',
            displayName: 'Local Slow',
            mode: 'local',
            enabled: true,
            autoStart: true,
            dataDir: path.join(root, 'local-slow'),
          },
        ],
      },
      {
        createTransport: ({ baseUrl }) => new FakeTransport(baseUrl),
        launcher: slowLauncher,
      },
    )
    await first.snapshot()
    expect(activeRoutes.has('/coworker')).toBe(true)

    // Simulate Cordis hot-reload: dispose() is invoked without awaiting its
    // async child stop, and the replacement host mounts immediately.
    const disposing = first.dispose()
    expect(activeRoutes.has('/coworker')).toBe(false)

    const second = new CoworkerHost(ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => second.dispose())
    expect(activeRoutes.has('/coworker')).toBe(true)

    releaseStop?.()
    await disposing
    // After the old host finishes stopping its child, the replacement's route must remain live.
    expect(activeRoutes.has('/coworker')).toBe(true)
  })
})
