import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settingsFilePath, normalizeConfig } from '../src/host/config.js'
import { createRpcHandler } from '../src/host/rpc/endpoints.js'
import { CoworkerHost } from '../src/host/plugin.js'
import { ConnectionPool } from '../src/host/bridge/connectionPool.js'
import { ProactiveHub } from '../src/host/bridge/proactiveHub.js'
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
  readonly bodies: Array<{ pathname: string; method: string; body: string | null }> = []
  readonly responseOverrides = new Map<string, { status: number; body: unknown }>()
  switchStatus = 200

  constructor(readonly baseUrl: string) {}

  async fetch(pathname: string, init: TransportRequest = {}): Promise<TransportResponse> {
    this.requests.push(pathname)
    const method = init.method ?? 'GET'
    this.bodies.push({
      pathname,
      method,
      body: typeof init.body === 'string' ? init.body : null,
    })
    const override = this.responseOverrides.get(`${method} ${pathname}`)
    if (override) return jsonResponse(override.status, override.body)
    if (pathname === '/status') {
      return jsonResponse(200, {
        identity: { name: 'Atlas' },
        name: 'Atlas fallback',
        model: 'deepseek-v4',
        model_config: { default_model: 'fallback-model' },
      })
    }
    if (pathname === '/api/communicate/register') {
      return jsonResponse(200, {
        participant_id: `participant:${this.baseUrl}`,
        registration_id: `registration:${this.baseUrl}`,
      })
    }
    if (pathname.startsWith('/api/communicate/register/')) {
      return jsonResponse(204, {})
    }
    if (pathname === '/api/admin/model/switch' && method === 'POST') {
      return this.switchStatus >= 200 && this.switchStatus <= 299
        ? jsonResponse(this.switchStatus, { status: 'switched' })
        : jsonResponse(this.switchStatus, { detail: 'model switch failed' })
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
  readonly routes: Map<string, CapturedRoute>
  readonly launcher: {
    launcher: (options: LocalLauncherOptions) => Promise<LocalCoworkerHandleLike>
    starts: string[]
    stops: string[]
    models: string[]
  }
  readonly persisted: Array<Record<string, unknown>>
}

interface CapturedRoute {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: never, res: never) => void | Promise<void>
}

/** Minimal ServerResponse stand-in that records status, headers, and bytes. */
class FakeResponse extends Writable {
  statusCode = 0
  headers: Record<string, string | string[]> = {}
  private chunks: Buffer[] = []

  writeHead(status: number, headers: Record<string, string | string[]> = {}): this {
    this.statusCode = status
    this.headers = headers
    return this
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk))
    callback()
  }

  get body(): Buffer {
    return Buffer.concat(this.chunks)
  }

  get text(): string {
    return this.body.toString('utf8')
  }
}

function fakeContext(options: { llm?: unknown; manualRpc?: boolean } = {}): Harness {
  const transports: FakeTransport[] = []
  const starts: string[] = []
  const stops: string[] = []
  const models: string[] = []
  const persisted: Array<Record<string, unknown>> = []
  const secrets = new Map<string, unknown>()
  const generated: string[] = []
  const routes = new Map<string, CapturedRoute>()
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
        // Some DSH compositions cannot host the generic channel; the plugin
        // then mounts its own `/coworker` route.
        if (options.manualRpc) throw new Error('connection rpc is unavailable')
        rpcHandler = handler
        return () => {
          rpcHandler = undefined
        }
      },
    },
  }
  services['webServer'] = {
    register: (route: CapturedRoute) => {
      routes.set(route.path, route)
      return () => {
        routes.delete(route.path)
      }
    },
  }
  if (options.llm) services['llm'] = options.llm

  const launcher = async (options: LocalLauncherOptions): Promise<LocalCoworkerHandleLike> => {
    starts.push(options.dataDir)
    models.push(options.upstreamLlm?.model ?? '')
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
    routes,
    launcher: { launcher, starts, stops, models },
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
    const upserted = await call(handler, 'workbench.coworkers.upsert', {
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

    const started = await call(handler, 'workbench.local.start', { coworkerId: 'local-one' })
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

    const stopped = await call(handler, 'workbench.local.stop', { coworkerId: 'local-one' })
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
    await call(handler, 'workbench.coworkers.upsert', {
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
    const started = await call(handler, 'workbench.local.start', {
      coworkerId: 'local-credentials',
    })
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error(started.error.message)

    const admin = await call(handler, 'workbench.local.admin', { coworkerId: 'local-credentials' })
    expect(admin.ok).toBe(true)
    if (!admin.ok) throw new Error(admin.error.message)
    expect(admin.value).toMatchObject({
      url: 'http://127.0.0.1:45001',
      communicationToken: 'local-token-1',
    })

    const credentials = await call(handler, 'workbench.coworkers.credentials', {
      coworkerId: 'local-credentials',
    })
    expect(credentials.ok).toBe(true)
    if (!credentials.ok) throw new Error(credentials.error.message)
    expect(credentials.value).toMatchObject({
      url: 'http://127.0.0.1:45001',
      communicationToken: 'local-token-1',
    })
    expect(typeof (credentials.value as Record<string, unknown>)['adminToken']).toBe('string')

    const baseline = await call(handler, 'workbench.baseline')
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.error.message)
    expect(JSON.stringify(baseline.value)).not.toContain('local-token-1')

    const missing = await call(handler, 'workbench.coworkers.credentials', {
      coworkerId: 'unknown',
    })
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
    const saved = await call(handler, 'workbench.coworkers.upsert', {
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
    const credentials = await call(handler, 'workbench.coworkers.credentials', {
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
    const upserted = await call(handler, 'workbench.coworkers.upsert', {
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
    const started = await call(handler, 'workbench.local.start', { coworkerId: 'manual-local' })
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
    const first = await call(handler, 'workbench.coworkers.upsert', { coworkers: [entry] })
    expect(first.ok).toBe(true)
    expect(harness.transports).toHaveLength(1)
    const firstStatus = await call(handler, 'workbench.coworkers.status', { coworkerId: 'lan' })
    expect((firstStatus as { ok: true; value: { online: boolean } }).value.online).toBe(true)

    // Saving the same entry must keep the existing stream.
    const unchanged = await call(handler, 'workbench.coworkers.upsert', {
      coworkers: [{ ...entry, token: undefined }],
    })
    expect(unchanged.ok).toBe(true)
    expect(harness.transports).toHaveLength(1)

    const changed = await call(handler, 'workbench.coworkers.upsert', {
      coworkers: [{ ...entry, baseUrl: 'http://192.168.1.11:9000', token: undefined }],
    })
    expect(changed.ok).toBe(true)
    expect(harness.transports).toHaveLength(2)
    expect(harness.transports[0]?.closes).toBeGreaterThan(0)
    const status = await call(handler, 'workbench.coworkers.status', { coworkerId: 'lan' })
    expect((status as { ok: true; value: { online: boolean } }).value.online).toBe(true)

    const removed = await call(handler, 'workbench.coworkers.remove', { coworkerId: 'lan' })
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
    const result = await call(handler, 'workbench.coworkers.upsert', {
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

  it('hot-switches a running local child on a model change and restarts when the switch fails', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-local-model-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext({
      llm: {
        listProviders: () => [],
        listModels: async () => [],
        async *stream() {
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })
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
      id: 'local-model',
      displayName: 'Local Model',
      mode: 'local',
      enabled: true,
      autoStart: true,
      dataDir: path.join(root, 'local-model'),
    }
    const saved = await call(handler, 'workbench.coworkers.upsert', { coworkers: [entry] })
    expect(saved.ok).toBe(true)
    const started = await call(handler, 'workbench.local.start', { coworkerId: 'local-model' })
    expect(started.ok).toBe(true)
    expect(harness.launcher.starts).toHaveLength(1)
    expect(harness.launcher.models).toEqual(['dsh-default'])

    const transport = harness.transports[0]!
    const switched = await call(handler, 'workbench.coworkers.upsert', {
      coworkers: [{ ...entry, localModel: 'opencode-go/glm-5.3' }],
    })
    expect(switched.ok).toBe(true)
    const snapshot = await host.snapshot()
    expect(
      (snapshot['config'] as { coworkers: Array<Record<string, unknown>> }).coworkers[0]?.[
        'localModel'
      ],
    ).toBe('opencode-go/glm-5.3')
    const switchRequest = transport.bodies.find(
      (request) => request.pathname === '/api/admin/model/switch',
    )
    expect(switchRequest?.method).toBe('POST')
    expect(JSON.parse(switchRequest?.body ?? '{}')).toEqual({
      provider: 'dsh-bridge',
      model_id: 'opencode-go/glm-5.3',
    })
    // A working admin switch keeps the child and its stream alive.
    expect(harness.launcher.starts).toHaveLength(1)
    const status = await call(handler, 'workbench.local.diagnose', { coworkerId: 'local-model' })
    expect(status.ok).toBe(true)
    if (!status.ok) throw new Error(status.error.message)
    expect((status.value as { llmBridge?: { model?: string } }).llmBridge?.model).toBe(
      'opencode-go/glm-5.3',
    )

    // A failing switch falls back to a child restart with the stored model.
    transport.switchStatus = 500
    const restarted = await call(handler, 'workbench.coworkers.upsert', {
      coworkers: [{ ...entry, localModel: 'deepseek/deepseek-v4' }],
    })
    expect(restarted.ok).toBe(true)
    expect(harness.launcher.starts).toHaveLength(2)
    expect(harness.launcher.models.at(-1)).toBe('deepseek/deepseek-v4')

    const stopped = await call(handler, 'workbench.local.stop', { coworkerId: 'local-model' })
    expect(stopped.ok).toBe(true)
  })

  it('exposes the live DSH model catalog from models.list and the baseline', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-models-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const llm = {
      listProviders: () => [
        { id: 'opencode-go', name: 'OpenCode Go' },
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'broken', name: 'Broken provider' },
      ],
      listModels: async (provider: string) => {
        if (provider === 'broken') throw new Error('catalog is offline')
        if (provider === 'deepseek') {
          return [{ provider, id: 'deepseek-v4', name: 'DeepSeek V4' }]
        }
        return [{ provider, id: 'glm-5.3', name: 'GLM 5.3' }]
      },
      async *stream() {
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      defaultModel: async () => ({ provider: 'opencode-go', model: 'glm-5.3' }),
    }
    const harness = fakeContext({ llm })
    const host = new CoworkerHost(harness.ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()

    const models = await call(handler, 'workbench.models.list')
    expect(models.ok).toBe(true)
    if (!models.ok) throw new Error(models.error.message)
    const catalog = models.value as {
      defaultModel: { provider: string; model: string } | null
      providers: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>
    }
    expect(catalog.defaultModel).toEqual({ provider: 'opencode-go', model: 'glm-5.3' })
    expect(catalog.providers.find((provider) => provider.id === 'opencode-go')).toMatchObject({
      name: 'OpenCode Go',
      models: [{ id: 'glm-5.3', name: 'GLM 5.3' }],
    })
    expect(catalog.providers.find((provider) => provider.id === 'deepseek')?.models).toEqual([
      { id: 'deepseek-v4', name: 'DeepSeek V4' },
    ])
    // A provider whose model listing fails is still visible with no models.
    expect(catalog.providers.find((provider) => provider.id === 'broken')?.models).toEqual([])

    const baseline = await call(handler, 'workbench.baseline')
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.error.message)
    expect((baseline.value as Record<string, unknown>)['models']).toEqual(catalog)
  })

  it('hot-updates and persists the user profile without reconnecting', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-profile-'))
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
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()
    await call(handler, 'workbench.coworkers.upsert', {
      coworkers: [
        {
          id: 'lan',
          displayName: 'LAN',
          mode: 'direct',
          baseUrl: 'http://127.0.0.1:8000',
          enabled: true,
          token: 'lan-token',
        },
      ],
    })
    expect(harness.transports).toHaveLength(1)

    const profile = await call(handler, 'workbench.profile.setUserName', { name: '  Alice  ' })
    expect(profile.ok).toBe(true)
    if (!profile.ok) throw new Error(profile.error.message)
    expect(profile.value).toEqual({ userProfile: { name: 'Alice', prompted: true } })

    const baseline = await call(handler, 'workbench.baseline')
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.error.message)
    const baselineValue = baseline.value as Record<string, unknown>
    const config = baselineValue['config'] as Record<string, unknown>
    expect(config['userProfile']).toEqual({ name: 'Alice', prompted: true })
    expect(Object.keys(baselineValue).sort()).toEqual([
      'capabilities',
      'config',
      'coworkers',
      'generatedAt',
      'models',
    ])
    expect(harness.transports).toHaveLength(1)
    expect(harness.transports[0]?.closes).toBe(0)

    const persisted = JSON.parse(readFileSync(settingsFilePath(root), 'utf8')) as Record<
      string,
      unknown
    >
    expect(persisted['userProfile']).toEqual({ name: 'Alice', prompted: true })
  })
})

async function invokeRouteWithBody(
  harness: Harness,
  routePath: string,
  url: string,
  body: string,
): Promise<FakeResponse> {
  const route = harness.routes.get(routePath)
  if (!route) throw new Error(`route ${routePath} was not registered`)
  const response = new FakeResponse()
  const finished = new Promise<void>((resolve, reject) => {
    response.once('finish', () => resolve())
    response.once('error', reject)
  })
  const bytes = Buffer.from(body)
  const request = {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', 'content-length': String(bytes.byteLength) },
    async *[Symbol.asyncIterator]() {
      yield bytes
    },
  }
  await route.handler(request as never, response as never)
  await finished
  return response
}
describe('fallback RPC route', () => {
  it('accepts RPC envelopes larger than one MiB', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-fallback-rpc-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext({ manualRpc: true })
    const host = new CoworkerHost(harness.ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => host.dispose())
    await host.snapshot()

    const envelope = JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-1',
      method: 'workbench.local.diagnose',
      payload: {
        coworkerId: 'lan',
        filename: 'sheet.png',
        mediaType: 'image/png',
        kind: 'image',
        dataBase64: 'A'.repeat(2 * 1024 * 1024),
      },
    })
    const response = await invokeRouteWithBody(
      harness,
      '/coworker',
      '/coworker/workbench.local.diagnose',
      envelope,
    )

    // Body size is handled by the fallback transport, independently of dispatch.
    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.text) as { rpcId: string; result: { ok: boolean } }
    expect(body.rpcId).toBe('rpc-1')
    expect(body.result.ok).toBe(true)
  })

  it('persists checklistDismissed and guide restart through profile.setUserName without losing name', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-guide-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(harness.ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()

    const named = await call(handler, 'workbench.profile.setUserName', {
      name: 'Alice',
      prompted: true,
    })
    expect(named.ok).toBe(true)
    if (!named.ok) throw new Error(named.error.message)
    expect(named.value).toEqual({ userProfile: { name: 'Alice', prompted: true } })

    const skipped = await call(handler, 'workbench.profile.setUserName', {
      prompted: true,
      checklistDismissed: true,
    })
    expect(skipped.ok).toBe(true)
    if (!skipped.ok) throw new Error(skipped.error.message)
    expect(skipped.value).toEqual({
      userProfile: { name: 'Alice', prompted: true, checklistDismissed: true },
    })

    const restarted = await call(handler, 'workbench.profile.setUserName', {
      prompted: false,
      checklistDismissed: false,
    })
    expect(restarted.ok).toBe(true)
    if (!restarted.ok) throw new Error(restarted.error.message)
    expect(restarted.value).toEqual({ userProfile: { name: 'Alice', prompted: false } })
  })
})

describe('host plane boundaries', () => {
  it('only dispatches human RPC via imRpc, never via a workbench connection', async () => {
    const imRpc = vi.fn(async () => ['human-room'])
    const pool = { list: vi.fn(() => []), listDshModels: vi.fn(async () => ({})) }
    const handler = createRpcHandler({
      imRpc,
      pool,
      getConfig: () => normalizeConfig({}),
      orchestrator: { capabilities: async () => ({}) },
    } as unknown as Parameters<typeof createRpcHandler>[0])
    expect(await call(handler, 'im.listRooms')).toEqual({ ok: true, value: ['human-room'] })
    expect(imRpc).toHaveBeenCalledWith('im.listRooms', {})
    expect(pool.list).not.toHaveBeenCalled()
    for (const endpoint of [
      'baseline',
      'rooms.list',
      'messages.history',
      'peers.overview',
      'migration.execute',
      'workbench.rooms.list',
    ]) {
      expect(await call(handler, endpoint)).toMatchObject({
        ok: false,
        error: { code: 'coworker/unknown_endpoint' },
      })
    }
    expect(imRpc).toHaveBeenCalledTimes(1)
    const baseline = await call(handler, 'workbench.baseline')
    expect(baseline.ok).toBe(true)
    if (baseline.ok)
      expect(Object.keys(baseline.value as object).sort()).toEqual([
        'capabilities',
        'config',
        'coworkers',
        'generatedAt',
        'models',
      ])
  })

  it.each([
    { admin: '', status: 200, paired: false },
    { admin: 'invalid', status: 403, paired: false },
    { admin: 'owner', status: 200, paired: true },
  ])(
    'requires verified admin ownership before pairing ($admin)',
    async ({ admin, status, paired }) => {
      const card = { name: 'owned-node' }
      const transport = new FakeTransport('https://alpha.example.com')
      transport.responseOverrides.set('GET /api/admin/im/pairing', { status, body: { card } })
      const fetch = vi.spyOn(transport, 'fetch')
      const onOwnedConnection = vi.fn(
        async (_card: Record<string, unknown>, register: (code: string) => Promise<void>) => {
          await register('human-code')
        },
      )
      const pool = new ConnectionPool({
        ctx: fakeContext().ctx,
        hub: new ProactiveHub(),
        config: normalizeConfig({
          coworkers: [{ id: 'alpha', mode: 'direct', enabled: true, baseUrl: transport.baseUrl }],
        }),
        secrets: { tokens: { alpha: 'communication' }, adminTokens: admin ? { alpha: admin } : {} },
        createTransport: () => transport,
        onOwnedConnection,
      })
      cleanups.push(() => pool.stopAll())
      expect((await pool.connect('alpha')).online).toBe(true)
      expect(onOwnedConnection).toHaveBeenCalledTimes(paired ? 1 : 0)
      if (!admin) expect(transport.requests).not.toContain('/api/admin/im/pairing')
      else
        expect(fetch).toHaveBeenCalledWith('/api/admin/im/pairing', {
          headers: { authorization: `Bearer ${admin}` },
        })
      if (paired) {
        expect(onOwnedConnection).toHaveBeenCalledWith(
          card,
          expect.any(Function),
          transport,
          'alpha',
        )
        expect(fetch).toHaveBeenCalledWith('/api/admin/im/peers', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
          body: JSON.stringify({ pairing_code: 'human-code' }),
        })
      } else expect(transport.requests).not.toContain('/api/admin/im/peers')
    },
  )
})
