import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settingsFilePath, normalizeConfig } from '../src/host/config.js'
import { CoworkerHost } from '../src/host/plugin.js'
import { ConnectionPool } from '../src/host/bridge/connectionPool.js'
import { ProactiveHub, type HubEvent } from '../src/host/bridge/proactiveHub.js'
import { ClientMessageStore } from '../src/host/storage/clientStore.js'
import { MediaCache } from '../src/host/storage/mediaCache.js'
import { StickerStore } from '../src/host/storage/stickerStore.js'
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
  /** Rooms this teammate reports through `GET /api/rooms` (default: none). */
  rooms: Array<Record<string, unknown>> = []
  /** Messages returned by `GET /api/rooms/:id/messages` (default: none). */
  roomHistory: Array<Record<string, unknown>> = []
  /** Simulate a Phase 1B endpoint missing from an older teammate. */
  unsupportedPhase1b = false
  /** Metadata captured by the fake chunked-upload routes. */
  upload: {
    upload_id: string
    filename: string
    media_type: string
    size: number
    kind: string
  } | null = null

  constructor(readonly baseUrl: string) {}

  private bodyOf(init: TransportRequest): Record<string, unknown> {
    if (typeof init.body !== 'string') return {}
    try {
      return JSON.parse(init.body) as Record<string, unknown>
    } catch {
      return {}
    }
  }

  private roomFrom(body: Record<string, unknown>, fallback: Record<string, unknown> = {}) {
    return {
      id: String(fallback['id'] ?? 'room-1'),
      name: String(body['name'] ?? fallback['name'] ?? 'room'),
      description: String(body['description'] ?? fallback['description'] ?? ''),
      members: Array.isArray(body['members']) ? body['members'] : [],
      default_unmentioned_policy: String(
        body['default_unmentioned_policy'] ?? fallback['default_unmentioned_policy'] ?? 'main_only',
      ),
      max_auto_hops: Number(body['max_auto_hops'] ?? fallback['max_auto_hops'] ?? 4),
      updated_at: new Date().toISOString(),
    }
  }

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
    if (pathname === '/api/rooms' && method === 'POST') {
      return jsonResponse(201, this.roomFrom(this.bodyOf(init)))
    }
    if (pathname === '/api/rooms' && method === 'GET') {
      return jsonResponse(200, { rooms: this.rooms })
    }
    if (this.unsupportedPhase1b && /\/operations$/.test(pathname)) {
      return jsonResponse(404, { detail: 'not found' })
    }
    if (method === 'GET' && /^\/api\/rooms\/[^/]+\/attachments\/[^/]+$/.test(pathname)) {
      return transportResponse(
        200,
        new Headers({
          'content-type': 'text/plain; charset=utf-8',
          'content-length': '6',
          'content-disposition': "inline; filename*=UTF-8''remote.txt",
        }),
        Buffer.from('remote'),
      )
    }
    if (method === 'POST' && /^\/api\/rooms\/[^/]+\/attachments\/init$/.test(pathname)) {
      const body = this.bodyOf(init)
      this.upload = {
        upload_id: 'upload-1',
        filename: String(body['filename'] ?? 'file.bin'),
        media_type: String(body['media_type'] ?? 'application/octet-stream'),
        size: Number(body['expected_size'] ?? 0),
        kind: String(body['kind'] ?? 'file'),
      }
      return jsonResponse(201, { room_id: 'frontend', ...this.upload, chunk_size: 4 * 1024 * 1024 })
    }
    if (method === 'PUT' && /^\/api\/rooms\/[^/]+\/attachments\/[^/]+\/chunk$/.test(pathname)) {
      return jsonResponse(200, { upload_id: 'upload-1', uploaded_bytes: this.upload?.size ?? 0 })
    }
    if (method === 'POST' && /^\/api\/rooms\/[^/]+\/attachments\/[^/]+\/complete$/.test(pathname)) {
      return jsonResponse(201, {
        attachment_id: 'att_1',
        room_id: 'frontend',
        sha256: 'a'.repeat(64),
        filename: this.upload?.filename ?? 'file.bin',
        media_type: this.upload?.media_type ?? 'application/octet-stream',
        size: this.upload?.size ?? 0,
        kind: this.upload?.kind ?? 'file',
        uploader_id: 'user',
        message_seq: null,
      })
    }
    if (/^\/api\/rooms\/[^/]+\/leave$/.test(pathname) && method === 'POST') {
      const roomId = decodeURIComponent(
        pathname.slice('/api/rooms/'.length, pathname.length - '/leave'.length),
      )
      return jsonResponse(
        200,
        this.roomFrom(
          {},
          {
            id: roomId,
            name: 'Server snapshot after leave',
            members: [{ id: 'user', kind: 'user', role: 'owner', display_name: 'Alice' }],
          },
        ),
      )
    }
    if (method === 'GET' && /^\/api\/rooms\/[^/]+\/messages(?:\?|$)/.test(pathname)) {
      return jsonResponse(200, { messages: this.roomHistory })
    }
    if (/^\/api\/rooms\/[^/]+\/messages$/.test(pathname) && method === 'POST') {
      const body = this.bodyOf(init)
      const roomId = decodeURIComponent(
        pathname.slice('/api/rooms/'.length, pathname.length - '/messages'.length),
      )
      return jsonResponse(201, {
        room: this.roomFrom({}, { id: roomId, name: 'Room' }),
        message: {
          message_id: `m-${this.bodies.length}`,
          speaker_kind: 'user',
          speaker_id: String(body['sender_id'] ?? 'user'),
          speaker_name: String(body['sender_name'] ?? 'Alice'),
          content: String(body['content'] ?? ''),
          attachments: Array.isArray(body['attachments']) ? body['attachments'] : [],
          created_at: '2026-01-02T00:00:00.000Z',
        },
      })
    }
    if (pathname === '/api/admin/model/switch' && method === 'POST') {
      return this.switchStatus >= 200 && this.switchStatus <= 299
        ? jsonResponse(this.switchStatus, { status: 'switched' })
        : jsonResponse(this.switchStatus, { detail: 'model switch failed' })
    }
    if (/^\/api\/rooms\/[^/]+$/.test(pathname) && method === 'PATCH') {
      const roomId = decodeURIComponent(pathname.slice('/api/rooms/'.length))
      return jsonResponse(200, this.roomFrom(this.bodyOf(init), { id: roomId, name: 'Room' }))
    }
    if (/^\/api\/rooms\/[^/]+$/.test(pathname) && method === 'DELETE') {
      const roomId = decodeURIComponent(pathname.slice('/api/rooms/'.length))
      return jsonResponse(200, { deleted: true, id: roomId })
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
    const saved = await call(handler, 'coworkers.upsert', { coworkers: [entry] })
    expect(saved.ok).toBe(true)
    const started = await call(handler, 'local.start', { coworkerId: 'local-model' })
    expect(started.ok).toBe(true)
    expect(harness.launcher.starts).toHaveLength(1)
    expect(harness.launcher.models).toEqual(['dsh-default'])

    const transport = harness.transports[0]!
    const switched = await call(handler, 'coworkers.upsert', {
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
    const status = await call(handler, 'local.diagnose', { coworkerId: 'local-model' })
    expect(status.ok).toBe(true)
    if (!status.ok) throw new Error(status.error.message)
    expect((status.value as { llmBridge?: { model?: string } }).llmBridge?.model).toBe(
      'opencode-go/glm-5.3',
    )

    // A failing switch falls back to a child restart with the stored model.
    transport.switchStatus = 500
    const restarted = await call(handler, 'coworkers.upsert', {
      coworkers: [{ ...entry, localModel: 'deepseek/deepseek-v4' }],
    })
    expect(restarted.ok).toBe(true)
    expect(harness.launcher.starts).toHaveLength(2)
    expect(harness.launcher.models.at(-1)).toBe('deepseek/deepseek-v4')

    const stopped = await call(handler, 'local.stop', { coworkerId: 'local-model' })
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

    const models = await call(handler, 'models.list')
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

    const baseline = await call(handler, 'baseline')
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.error.message)
    expect((baseline.value as Record<string, unknown>)['models']).toEqual(catalog)
  })

  it('creates and updates rooms with members, then deletes them end to end', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-rooms-'))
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
    const saved = await call(handler, 'coworkers.upsert', {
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
    expect(saved.ok).toBe(true)

    const members = [
      { id: 'main', kind: 'main', display_name: 'Main line', attention_mode: 'immediate' },
      {
        id: 'sprite:writer',
        kind: 'sprite',
        display_name: 'Writer',
        attention_mode: 'mention_only',
        participant_id: 'sprite:writer',
      },
    ]
    const created = await call(handler, 'rooms.create', {
      coworkerId: 'lan',
      name: 'Doomed',
      members,
      defaultUnmentionedPolicy: 'member_modes',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error(created.error.message)
    const room = (created.value as Record<string, unknown>)['room'] as Record<string, unknown>
    const roomId = String(room['id'])
    expect(roomId).toBe('room-1')

    const createRequest = harness.transports[0]?.bodies.find(
      (entry) => entry.pathname === '/api/rooms' && entry.method === 'POST',
    )
    const createBody = JSON.parse(createRequest?.body ?? '{}') as Record<string, unknown>
    expect(createBody).toMatchObject({
      name: 'Doomed',
      default_unmentioned_policy: 'member_modes',
    })
    // The Host always adds the human seat and promotes it to owner because the
    // supplied members did not claim that role.
    expect(createBody['members']).toEqual([
      ...members,
      {
        id: 'user',
        kind: 'user',
        role: 'owner',
        display_name: 'DeepSeek Harness',
        participant_id: 'participant:http://127.0.0.1:8000',
      },
    ])

    const updated = await call(handler, 'rooms.update', {
      coworkerId: 'lan',
      roomId,
      patch: { members: [members[0]], default_unmentioned_policy: 'main_only' },
    })
    expect(updated.ok).toBe(true)
    const updateRequest = harness.transports[0]?.bodies.find(
      (entry) => entry.pathname === `/api/rooms/${roomId}` && entry.method === 'PATCH',
    )
    const updateBody = JSON.parse(updateRequest?.body ?? '{}') as Record<string, unknown>
    expect(updateBody['default_unmentioned_policy']).toBe('main_only')
    expect(updateBody['members']).toEqual([
      members[0],
      {
        id: 'user',
        kind: 'user',
        role: 'owner',
        display_name: 'DeepSeek Harness',
        participant_id: 'participant:http://127.0.0.1:8000',
      },
    ])

    const before = await call(handler, 'baseline')
    expect(before.ok).toBe(true)
    if (!before.ok) throw new Error(before.error.message)
    expect(JSON.stringify(before.value)).toContain(roomId)

    const deleted = await call(handler, 'rooms.delete', { coworkerId: 'lan', roomId })
    expect(deleted.ok).toBe(true)
    if (!deleted.ok) throw new Error(deleted.error.message)
    expect(deleted.value).toEqual({ deleted: true, id: roomId })

    const after = await call(handler, 'baseline')
    expect(after.ok).toBe(true)
    if (!after.ok) throw new Error(after.error.message)
    expect(JSON.stringify(after.value)).not.toContain(roomId)
    // The deleted room no longer reaches the channel list either.
    expect(JSON.stringify((after.value as Record<string, unknown>)['details'] ?? {})).not.toContain(
      roomId,
    )

    const missing = await call(handler, 'rooms.delete', { coworkerId: 'lan' })
    expect(missing.ok).toBe(false)
    if (missing.ok) throw new Error('expected a validation failure')
    expect(missing.error.code).toBe('coworker/room_required')
  })

  it('removes a deleted room from the hub caches and broadcasts the SSE event', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-hub-delete-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const hub = new ProactiveHub()
    const events: HubEvent[] = []
    hub.subscribe((event) => events.push(event))
    const config = normalizeConfig({
      dshHome: root,
      coworkers: [
        {
          id: 'lan',
          displayName: 'LAN',
          mode: 'direct',
          baseUrl: 'http://127.0.0.1:8000',
        },
      ],
    })
    const pool = new ConnectionPool({
      config,
      ctx: harness.ctx,
      hub,
      secrets: { tokens: { lan: 'lan-token' }, adminTokens: {} },
      createTransport: ({ baseUrl }) => new FakeTransport(baseUrl),
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('lan')

    await hub.ingest('lan', {
      type: 'room.message',
      data: {
        room: {
          id: 'room-1',
          name: 'Room',
          description: '',
          members: [{ id: 'main', kind: 'main', display_name: 'Main' }],
          default_unmentioned_policy: 'main_only',
          max_auto_hops: 4,
          updated_at: '2026-01-01T00:00:00.000Z',
        },
        message: {
          message_id: 'm1',
          speaker_kind: 'sprite',
          speaker_id: 'writer',
          speaker_name: 'Writer',
          content: 'hi',
          created_at: '2026-01-01T00:00:00.000Z',
          attachments: [],
          extra: {},
        },
        mentions: [],
      },
    })
    await hub.ingest('lan', {
      type: 'room.read_cursor',
      data: { cursor: { channel_key: 'room:room-1' } },
    })
    expect(hub.rooms('lan')).toHaveLength(1)
    expect(hub.roomMessages('lan', 'room-1')).toHaveLength(1)
    expect(hub.unreadByChannel('lan')['room:room-1']).toBe(1)

    events.length = 0
    const result = await pool.deleteRoom('lan', 'room-1')
    expect(result).toEqual({ deleted: true, id: 'room-1' })
    expect(hub.rooms('lan')).toHaveLength(0)
    expect(hub.roomMessages('lan', 'room-1')).toHaveLength(0)
    expect(hub.unreadByChannel('lan')['room:room-1']).toBeUndefined()
    expect(hub.unreadFor('lan')).toBe(0)

    const deletion = events.find((event) => event.type === 'coworker.room.deleted')
    expect(deletion).toEqual({
      type: 'coworker.room.deleted',
      data: { coworkerId: 'lan', roomId: 'room-1' },
    })
    const unread = events.filter((event) => event.type === 'coworker.unread')
    expect(unread.at(-1)).toMatchObject({
      data: { coworkerId: 'lan', channelId: 'room:room-1', unread: 0, total: 0 },
    })
  })

  it('applies a room migration tombstone when a room action returns HTTP 410', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-room-gone-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const hub = new ProactiveHub()
    const events: HubEvent[] = []
    hub.subscribe((event) => events.push(event))
    const config = normalizeConfig({
      dshHome: root,
      coworkers: [
        {
          id: 'lan',
          displayName: 'LAN',
          mode: 'direct',
          baseUrl: 'http://127.0.0.1:8000',
        },
      ],
    })
    let transport: FakeTransport | undefined
    const pool = new ConnectionPool({
      config,
      ctx: harness.ctx,
      hub,
      secrets: { tokens: { lan: 'lan-token' }, adminTokens: {} },
      createTransport: ({ baseUrl }) => {
        transport = new FakeTransport(baseUrl)
        return transport
      },
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('lan')
    hub.ingestRooms('lan', [
      {
        id: 'room-1',
        name: 'Before migration',
        members: [{ id: 'main', kind: 'main' }],
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ])
    const tombstone = {
      new_host_node_id: 'node-target',
      new_host_name: 'Target',
      new_host_endpoints: ['https://target.example'],
      new_room_id: 'room-2',
      migrated_at: '2026-01-02T00:00:00.000Z',
      migrated_by: 'owner',
    }
    transport!.responseOverrides.set('POST /api/rooms/room-1/members/invite', {
      status: 410,
      body: { detail: 'room migrated', code: 'room_migrated', migrated_to: tombstone },
    })
    events.length = 0

    await expect(
      pool.inviteRoomMember('lan', 'room-1', { member: { id: 'new-member', kind: 'sprite' } }),
    ).rejects.toMatchObject({ status: 410 })

    expect(hub.rooms('lan').find((room) => room.id === 'room-1')?.migratedTo).toMatchObject(
      tombstone,
    )
    expect(events.filter((event) => event.type === 'coworker.room.migrated')).toHaveLength(1)
    expect(events.find((event) => event.type === 'coworker.room.deleted')).toBeUndefined()
  })

  it('hot-updates the user profile, mute list, and channel aliases without reconnecting', async () => {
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
    await call(handler, 'coworkers.upsert', {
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

    const profile = await call(handler, 'profile.setUserName', { name: '  Alice  ' })
    expect(profile.ok).toBe(true)
    if (!profile.ok) throw new Error(profile.error.message)
    expect(profile.value).toEqual({ userProfile: { name: 'Alice', prompted: true } })

    const notified = await call(handler, 'channels.setNotify', {
      coworkerId: 'lan',
      channelId: 'room:frontend',
      level: 'mentions',
      silentMentionAll: true,
    })
    expect(notified.ok).toBe(true)
    if (!notified.ok) throw new Error(notified.error.message)
    expect((notified.value as Record<string, unknown>)['channelNotifications']).toEqual({
      'lan::room:frontend': 'mentions',
    })
    expect((notified.value as Record<string, unknown>)['silentMentionAll']).toEqual([
      'lan::room:frontend',
    ])

    const aliased = await call(handler, 'channels.setAlias', {
      coworkerId: 'lan',
      channelId: 'main',
      alias: '  Front desk  ',
    })
    expect(aliased.ok).toBe(true)
    if (!aliased.ok) throw new Error(aliased.error.message)
    expect((aliased.value as Record<string, unknown>)['channelAliases']).toEqual({
      'lan::main': 'Front desk',
    })

    const baseline = await call(handler, 'baseline')
    expect(baseline.ok).toBe(true)
    if (!baseline.ok) throw new Error(baseline.error.message)
    const baselineValue = baseline.value as Record<string, unknown>
    const config = baselineValue['config'] as Record<string, unknown>
    expect(config['userProfile']).toEqual({ name: 'Alice', prompted: true })
    expect(config['channelNotifications']).toEqual({ 'lan::room:frontend': 'mentions' })
    expect(config['silentMentionAll']).toEqual(['lan::room:frontend'])
    expect(config['channelAliases']).toEqual({ 'lan::main': 'Front desk' })
    const mainChannel = (
      (baselineValue['details'] as Array<Record<string, unknown>>)[0]?.['channels'] as Array<
        Record<string, unknown>
      >
    ).find((channel) => channel['id'] === 'main')
    expect(mainChannel).toMatchObject({
      alias: 'Front desk',
      label: 'Front desk',
      identityName: 'Atlas',
      model: 'deepseek-v4',
      defaultLabel: 'Atlas',
    })
    expect(JSON.stringify(mainChannel)).not.toContain('Main line')

    // Profile/mute/alias changes are pure metadata: the live stream survives.
    expect(harness.transports).toHaveLength(1)
    expect(harness.transports[0]?.closes).toBe(0)

    const persisted = JSON.parse(readFileSync(settingsFilePath(root), 'utf8')) as Record<
      string,
      unknown
    >
    expect(persisted['userProfile']).toEqual({ name: 'Alice', prompted: true })
    expect(persisted['channelNotifications']).toEqual({ 'lan::room:frontend': 'mentions' })
    expect(persisted['silentMentionAll']).toEqual(['lan::room:frontend'])
    expect(persisted['channelAliases']).toEqual({ 'lan::main': 'Front desk' })
  })

  it('gives the human admin rights when an AI member already owns a new room', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-room-owner-'))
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
    await call(handler, 'coworkers.upsert', {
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
    await call(handler, 'rooms.create', {
      coworkerId: 'lan',
      name: 'AI owned',
      members: [{ id: 'main', kind: 'main', role: 'owner', display_name: 'Main' }],
    })
    const createRequest = harness.transports[0]?.bodies.find(
      (entry) => entry.pathname === '/api/rooms' && entry.method === 'POST',
    )
    const body = JSON.parse(createRequest?.body ?? '{}') as {
      members: Array<Record<string, unknown>>
    }
    const user = body.members.find((member) => member['kind'] === 'user')
    expect(user).toMatchObject({ id: 'user', role: 'admin' })
  })

  it('sends room messages with the user profile name and patches legacy rooms', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-room-send-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const hub = new ProactiveHub()
    const config = normalizeConfig({
      dshHome: root,
      displayName: 'DSH Host',
      userProfile: { name: 'Alice', prompted: true },
      coworkers: [
        {
          id: 'lan',
          displayName: 'LAN Teammate',
          mode: 'direct',
          baseUrl: 'http://127.0.0.1:8000',
        },
      ],
    })
    const pool = new ConnectionPool({
      config,
      ctx: harness.ctx,
      hub,
      secrets: { tokens: { lan: 'lan-token' }, adminTokens: {} },
      createTransport: ({ baseUrl }) => {
        const transport = new FakeTransport(baseUrl)
        harness.transports.push(transport)
        return transport
      },
    })
    cleanups.push(() => pool.stopAll())
    await pool.connect('lan')
    const transport = harness.transports[0]!

    hub.ingestRooms('lan', [
      {
        id: 'known',
        name: 'Known room',
        members: [{ id: 'user', kind: 'user', display_name: 'Alice', role: 'owner' }],
      },
    ])
    await pool.sendRoomMessage('lan', 'known', { text: 'hello known' })
    const knownPost = transport.bodies.find(
      (entry) => entry.pathname === '/api/rooms/known/messages' && entry.method === 'POST',
    )
    expect(JSON.parse(knownPost?.body ?? '{}')).toMatchObject({
      sender_id: 'user',
      sender_name: 'Alice',
      content: 'hello known',
    })

    hub.ingestRooms('lan', [
      {
        id: 'legacy',
        name: 'Legacy room',
        members: [{ id: 'main', kind: 'main', display_name: 'Main', role: 'member' }],
      },
    ])
    await pool.sendRoomMessage('lan', 'legacy', { text: 'hello legacy' })
    const patch = transport.bodies.find(
      (entry) => entry.pathname === '/api/rooms/legacy' && entry.method === 'PATCH',
    )
    expect(patch).toBeDefined()
    const patchBody = JSON.parse(patch?.body ?? '{}') as Record<string, unknown>
    expect(patchBody['members']).toEqual([
      { id: 'main', kind: 'main', display_name: 'Main', role: 'member' },
      {
        id: 'user',
        kind: 'user',
        role: 'owner',
        display_name: 'Alice',
        participant_id: 'participant:http://127.0.0.1:8000',
      },
    ])
    const legacyPost = transport.bodies.find(
      (entry) => entry.pathname === '/api/rooms/legacy/messages' && entry.method === 'POST',
    )
    expect(JSON.parse(legacyPost?.body ?? '{}')).toMatchObject({
      sender_id: 'user',
      sender_name: 'Alice',
      content: 'hello legacy',
    })
    // The teammate's display name must never become the human sender name.
    expect(JSON.stringify(legacyPost?.body)).not.toContain('LAN Teammate')
  })

  it('forwards room attachments through rooms.send and allows a file-only post', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-room-files-'))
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
    await call(handler, 'coworkers.upsert', {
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
    const transport = harness.transports[0]!
    transport.rooms = [
      {
        id: 'frontend',
        name: 'Frontend',
        members: [{ id: 'user', kind: 'user', display_name: 'Alice', role: 'owner' }],
      },
    ]

    const attachment = { filename: 'notes.txt', media_type: 'text/plain', data: 'aGVsbG8=' }
    const sent = await call(handler, 'rooms.send', {
      coworkerId: 'lan',
      roomId: 'frontend',
      text: '',
      attachments: [attachment],
    })
    expect(sent.ok).toBe(true)
    const post = transport.bodies.find(
      (entry) => entry.pathname === '/api/rooms/frontend/messages' && entry.method === 'POST',
    )
    expect(JSON.parse(post?.body ?? '{}')).toMatchObject({
      content: '',
      attachments: [attachment],
    })

    // Nothing said and nothing attached is still an error.
    const empty = await call(handler, 'rooms.send', {
      coworkerId: 'lan',
      roomId: 'frontend',
      text: '   ',
    })
    expect(empty.ok).toBe(false)
  })

  it('forwards chunk-uploaded room attachments by reference and never inlines them', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-room-upload-'))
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
    await call(handler, 'coworkers.upsert', {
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
    const transport = harness.transports[0]!
    transport.rooms = [
      {
        id: 'frontend',
        name: 'Frontend',
        members: [{ id: 'user', kind: 'user', display_name: 'Alice', role: 'owner' }],
      },
    ]

    const upload = await call(handler, 'rooms.attachments.upload', {
      coworkerId: 'lan',
      roomId: 'frontend',
      filename: 'sheet.png',
      mediaType: 'image/png',
      dataBase64: Buffer.from('png').toString('base64'),
      kind: 'image',
    })
    expect(upload.ok).toBe(true)
    if (!upload.ok) throw new Error(upload.error.message)
    const stored = (upload.value as { attachment: Record<string, unknown> }).attachment
    expect(stored['attachment_id']).toBe('att_1')

    const reference = {
      filename: String(stored['filename']),
      media_type: String(stored['media_type']),
      attachment_id: String(stored['attachment_id']),
      size: Number(stored['size']),
      kind: String(stored['kind']),
      url: `/coworker/media/lan/frontend/${String(stored['attachment_id'])}`,
    }
    const sent = await call(handler, 'rooms.send', {
      coworkerId: 'lan',
      roomId: 'frontend',
      text: '能收到这个文件吗？',
      attachments: [reference],
    })
    expect(sent.ok).toBe(true)
    const post = transport.bodies.find(
      (entry) => entry.pathname === '/api/rooms/frontend/messages' && entry.method === 'POST',
    )
    const body = JSON.parse(post?.body ?? '{}') as {
      content?: string
      attachments?: Array<Record<string, unknown>>
    }
    expect(body.content).toBe('能收到这个文件吗？')
    // The posted file keeps its store reference instead of a base64 copy.
    expect(body.attachments).toEqual([
      {
        filename: 'sheet.png',
        media_type: 'image/png',
        attachment_id: 'att_1',
        size: 3,
        kind: 'image',
      },
    ])
    expect(JSON.stringify(body.attachments)).not.toContain('"data"')
  })

  it('keeps store references out of direct-message sends', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-dm-upload-'))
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
    await call(handler, 'coworkers.upsert', {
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
    const transport = harness.transports[0]!

    const sent = await call(handler, 'messages.send', {
      coworkerId: 'lan',
      channelId: 'main',
      text: 'no bytes here',
      attachments: [{ filename: 'sheet.png', media_type: 'image/png', attachment_id: 'att_1' }],
    })
    expect(sent.ok).toBe(true)
    const post = transport.bodies.find((entry) => entry.pathname === '/messages')
    expect(post?.body).not.toContain('att_1')
  })

  it('asks the teammate for the newest room page when history is requested', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-room-history-'))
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
    await call(handler, 'coworkers.upsert', {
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
    const transport = harness.transports[0]!
    transport.roomHistory = [
      {
        message_id: 'm-newest',
        speaker_kind: 'main',
        speaker_name: 'Main',
        content: 'the newest line',
        created_at: '2026-01-02T00:00:00.000Z',
      },
    ]

    const history = await call(handler, 'messages.history', {
      coworkerId: 'lan',
      channelId: 'room:frontend',
      limit: 200,
    })

    expect(history.ok).toBe(true)
    const request = transport.requests.find((path) =>
      path.startsWith('/api/rooms/frontend/messages?'),
    )
    expect(request).toContain('tail=200')
    if (!history.ok) throw new Error(history.error.message)
    const page = history.value as { messages: Array<Record<string, unknown>> }
    expect(page.messages[0]).toMatchObject({ id: 'm-newest', text: 'the newest line' })
  })
})

async function invokeRoute(
  harness: Harness,
  routePath: string,
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<FakeResponse> {
  const route = harness.routes.get(routePath)
  if (!route) throw new Error(`route ${routePath} was not registered`)
  const response = new FakeResponse()
  const finished = new Promise<void>((resolve, reject) => {
    response.once('finish', () => resolve())
    response.once('error', reject)
  })
  const request = {
    method: options.method ?? 'GET',
    url,
    headers: options.headers ?? {},
  }
  await route.handler(request as never, response as never)
  await finished
  return response
}

/** Same as `invokeRoute`, for handlers that read a request body. */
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

describe('Phase 1B host routes and graceful compatibility', () => {
  async function setup(prefix: string): Promise<{
    root: string
    harness: Harness
    host: CoworkerHost
    store: ClientMessageStore
    media: MediaCache
    stickers: StickerStore
  }> {
    const root = mkdtempSync(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const store = new ClientMessageStore(':memory:')
    const media = new MediaCache({ cacheDir: path.join(root, 'media') })
    const stickers = new StickerStore({ directory: path.join(root, 'stickers') })
    const host = new CoworkerHost(
      harness.ctx,
      { coworkers: [], dshHome: root },
      {
        createTransport: ({ baseUrl }) => {
          const transport = new FakeTransport(baseUrl)
          harness.transports.push(transport)
          return transport
        },
        clientStore: store,
        mediaCache: media,
        stickerStore: stickers,
      },
    )
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()
    await call(handler, 'coworkers.upsert', {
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
    return { root, harness, host, store, media, stickers }
  }

  it('falls back to an empty operations document on a legacy teammate', async () => {
    const { harness, store } = await setup('coworker-phase1b-ops-')
    const transport = harness.transports[0]!
    transport.unsupportedPhase1b = true
    const handler = harness.rpc()
    store.upsertChannel('lan', 'room:legacy', {
      kind: 'group',
      label: 'Legacy room',
      room: { id: 'legacy', name: 'Legacy room', kind: 'group' },
    })
    const result = await call(handler, 'rooms.operations', {
      coworkerId: 'lan',
      roomId: 'legacy',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).toMatchObject({ protocol_version: 0, operations: [] })
  })

  it('leaves a room and keeps its transcript and archived metadata locally', async () => {
    const { harness, store } = await setup('coworker-phase1b-leave-')
    const handler = harness.rpc()
    store.upsertChannel('lan', 'room:archived', {
      kind: 'group',
      label: 'Archived room',
      room: { id: 'archived', name: 'Archived room', kind: 'group' },
      latestSeq: 1,
    })
    store.upsertMessage({
      coworkerId: 'lan',
      channelId: 'room:archived',
      messageId: 'm-kept',
      seq: 1,
      actor: 'main',
      actorName: 'Atlas',
      text: 'kept after leaving',
      timestamp: '2026-01-02T00:00:00.000Z',
    })

    const left = await call(handler, 'rooms.leave', {
      coworkerId: 'lan',
      roomId: 'archived',
    })
    expect(left.ok).toBe(true)
    expect(store.isArchived('lan', 'room:archived')).toBe(true)
    expect(store.listMessages('lan', 'room:archived')).toHaveLength(1)

    const history = await call(handler, 'messages.history', {
      coworkerId: 'lan',
      channelId: 'room:archived',
    })
    expect(history.ok).toBe(true)
    if (!history.ok) throw new Error(history.error.message)
    const page = history.value as { messages: Array<Record<string, unknown>> }
    expect(page.messages.map((message) => message['id'])).toContain('m-kept')

    const baseline = await call(handler, 'baseline')
    if (!baseline.ok) throw new Error(baseline.error.message)
    const details = (baseline.value as Record<string, unknown>)['details'] as Array<
      Record<string, unknown>
    >
    const detail = details.find((entry) => entry['coworkerId'] === 'lan')!
    const archivedRooms = detail['archivedRooms'] as Array<Record<string, unknown>>
    expect(archivedRooms.some((room) => room['id'] === 'archived')).toBe(true)
    const rooms = detail['rooms'] as Array<Record<string, unknown>>
    const archivedRoom = rooms.find((room) => room['id'] === 'archived')
    expect(archivedRoom?.['archivedReason']).toBe('left')
    expect(archivedRoom?.['name']).toBe('Server snapshot after leave')
  })

  it('lists a direct channel from the durable cache even without unread', async () => {
    const { harness, store } = await setup('coworker-phase1b-dm-dir-')
    const handler = harness.rpc()
    store.upsertMessage({
      coworkerId: 'lan',
      channelId: 'bubble:b1',
      messageId: 'dm1',
      seq: 1,
      actor: 'main',
      actorName: 'Atlas',
      text: 'hello from a bubble',
      timestamp: '2026-01-02T00:00:00.000Z',
    })

    const baseline = await call(handler, 'baseline')
    if (!baseline.ok) throw new Error(baseline.error.message)
    const details = (baseline.value as Record<string, unknown>)['details'] as Array<
      Record<string, unknown>
    >
    const detail = details.find((entry) => entry['coworkerId'] === 'lan')!
    const channels = detail['channels'] as Array<Record<string, unknown>>
    // No unread exists in a fresh Host; the cached transcript alone keeps the
    // conversation reachable after a restart.
    expect(channels.some((channel) => channel['id'] === 'bubble:b1')).toBe(true)
    expect(detail['messages']).toMatchObject({ 'bubble:b1': [{ id: 'dm1' }] })
  })

  it('returns the full direct-chat transcript from the local cache', async () => {
    const { harness, store } = await setup('coworker-phase1b-dm-history-')
    const handler = harness.rpc()
    store.upsertMessages(
      Array.from({ length: 150 }, (_, index) => ({
        coworkerId: 'lan',
        channelId: 'main',
        messageId: `m${index + 1}`,
        seq: index + 1,
        actor: index % 2 === 0 ? 'main' : 'user',
        actorName: 'Atlas',
        text: `line ${index + 1}`,
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        fromUser: index % 2 === 1,
      })),
    )

    const history = await call(handler, 'messages.history', {
      coworkerId: 'lan',
      channelId: 'main',
    })

    expect(history.ok).toBe(true)
    if (!history.ok) throw new Error(history.error.message)
    const messages = (history.value as { messages: Array<Record<string, unknown>> }).messages
    // The live UI used to stop at the newest 100; a direct chat opens with the
    // whole retained transcript so scrolling up reaches the first line.
    expect(messages).toHaveLength(150)
    expect(messages[0]?.['id']).toBe('m1')
    expect(messages.at(-1)?.['id']).toBe('m150')
  })

  it('searches and recalls a direct message in the local cache', async () => {
    const { harness, store } = await setup('coworker-phase1b-dm-actions-')
    const handler = harness.rpc()
    store.upsertMessages([
      {
        coworkerId: 'lan',
        channelId: 'main',
        messageId: 'u1',
        seq: 1,
        actor: 'user',
        actorName: 'Alice',
        text: 'the needle',
        timestamp: '2026-01-02T00:00:00.000Z',
        fromUser: true,
      },
      {
        coworkerId: 'lan',
        channelId: 'main',
        messageId: 'p1',
        seq: 2,
        actor: 'main',
        actorName: 'Atlas',
        text: 'partner line',
        timestamp: '2026-01-02T00:01:00.000Z',
      },
    ])

    const found = await call(handler, 'messages.search', {
      coworkerId: 'lan',
      channelId: 'main',
      q: 'needle',
    })
    expect(found.ok).toBe(true)
    if (!found.ok) throw new Error(found.error.message)
    const hits = (found.value as { messages: Array<Record<string, unknown>> }).messages
    expect(hits.map((message) => message['id'])).toEqual(['u1'])

    const recalled = await call(handler, 'messages.recall', {
      coworkerId: 'lan',
      channelId: 'main',
      messageId: 'u1',
    })
    expect(recalled.ok).toBe(true)
    expect(store.getMessage('lan', 'main', 'u1')?.text).toBe('')
    expect(store.getMessage('lan', 'main', 'u1')?.recalledAt).toBeTruthy()
    expect(store.searchMessages('lan', 'main', { q: 'needle' })).toHaveLength(0)

    // The partner's line and a room channel are outside this local route.
    const partner = await call(handler, 'messages.recall', {
      coworkerId: 'lan',
      channelId: 'main',
      messageId: 'p1',
    })
    expect(partner.ok).toBe(false)
    const room = await call(handler, 'messages.recall', {
      coworkerId: 'lan',
      channelId: 'room:x',
      messageId: 'u1',
    })
    expect(room.ok).toBe(false)
  })

  it('serves cached media with Range, caches small remote files, and returns 410 for uncached archives', async () => {
    const { harness, store, media, stickers } = await setup('coworker-phase1b-media-')
    store.archiveChannel('lan', 'room:archived', 'kicked')
    media.putBuffer(
      {
        coworkerId: 'lan',
        roomId: 'archived',
        attachmentId: 'a1',
        filename: 'cached.txt',
        mediaType: 'text/plain',
      },
      Buffer.from('cached-body'),
    )
    const cached = await invokeRoute(harness, '/coworker/media', '/coworker/media/lan/archived/a1')
    expect(cached.statusCode).toBe(200)
    expect(cached.text).toBe('cached-body')
    expect(cached.headers['accept-ranges']).toBe('bytes')

    const ranged = await invokeRoute(
      harness,
      '/coworker/media',
      '/coworker/media/lan/archived/a1',
      { headers: { range: 'bytes=0-5' } },
    )
    expect(ranged.statusCode).toBe(206)
    expect(ranged.text).toBe('cached')
    expect(ranged.headers['content-range']).toBe('bytes 0-5/11')

    const gone = await invokeRoute(
      harness,
      '/coworker/media',
      '/coworker/media/lan/archived/missing',
    )
    expect(gone.statusCode).toBe(410)

    // A live room fetches through the teammate and caches files ≤ 25 MiB.
    const remote = await invokeRoute(
      harness,
      '/coworker/media',
      '/coworker/media/lan/frontend/remote-file',
    )
    expect(remote.statusCode).toBe(200)
    expect(remote.text).toBe('remote')
    expect(media.getByLocation('lan', 'frontend', 'remote-file')?.filename).toBe('remote.txt')

    const sticker = stickers.add({
      name: 'wave',
      mediaType: 'image/png',
      dataBase64: Buffer.from('PNGDATA').toString('base64'),
    })
    const served = await invokeRoute(
      harness,
      '/coworker/stickers',
      `/coworker/stickers/${sticker.id}`,
    )
    expect(served.statusCode).toBe(200)
    expect(served.headers['content-type']).toBe('image/png')
    expect(served.text).toBe('PNGDATA')
  })
})

describe('fallback RPC route', () => {
  it('accepts an attachment upload body larger than one MiB', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-fallback-rpc-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext({ manualRpc: true })
    const host = new CoworkerHost(harness.ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => host.dispose())
    await host.snapshot()

    const envelope = JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-1',
      method: 'rooms.attachments.upload',
      payload: {
        coworkerId: 'lan',
        roomId: 'frontend',
        filename: 'sheet.png',
        mediaType: 'image/png',
        kind: 'image',
        dataBase64: 'A'.repeat(2 * 1024 * 1024),
      },
    })
    const response = await invokeRouteWithBody(
      harness,
      '/coworker',
      '/coworker/rooms.attachments.upload',
      envelope,
    )

    // A base64 photo or document is normal input, not an oversized request;
    // the endpoint answers (here: no such teammate) instead of 413.
    expect(response.statusCode).toBe(200)
    const body = JSON.parse(response.text) as { rpcId: string; result: { ok: boolean } }
    expect(body.rpcId).toBe('rpc-1')
    expect(body.result.ok).toBe(false)
  })

  it('persists checklistDismissed and guide restart through profile.setUserName without losing name', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-hot-guide-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const harness = fakeContext()
    const host = new CoworkerHost(harness.ctx, { coworkers: [], dshHome: root })
    cleanups.push(() => host.dispose())
    await host.snapshot()
    const handler = harness.rpc()

    const named = await call(handler, 'profile.setUserName', { name: 'Alice', prompted: true })
    expect(named.ok).toBe(true)
    if (!named.ok) throw new Error(named.error.message)
    expect(named.value).toEqual({ userProfile: { name: 'Alice', prompted: true } })

    const skipped = await call(handler, 'profile.setUserName', {
      prompted: true,
      checklistDismissed: true,
    })
    expect(skipped.ok).toBe(true)
    if (!skipped.ok) throw new Error(skipped.error.message)
    expect(skipped.value).toEqual({
      userProfile: { name: 'Alice', prompted: true, checklistDismissed: true },
    })

    const restarted = await call(handler, 'profile.setUserName', {
      prompted: false,
      checklistDismissed: false,
    })
    expect(restarted.ok).toBe(true)
    if (!restarted.ok) throw new Error(restarted.error.message)
    expect(restarted.value).toEqual({ userProfile: { name: 'Alice', prompted: false } })
  })
})
