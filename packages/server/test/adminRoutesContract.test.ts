/**
 * Contract guards for the admin router (`createAdminRouter`).
 *
 * Two layers:
 * 1. `ADMIN_ROUTE_ORDER` pins every `(method, path)` Hono registers, in order,
 *    including the bearer-auth `ALL /*` middleware. Reordering handlers while
 *    splitting the router into modules fails here first.
 * 2. Real HTTP requests characterize the shared closure state that the route
 *    modules will keep sharing after extraction: pending restart reasons, the
 *    primary communication token, tunnel QR availability, the remote model
 *    catalog cache, and the fallback trigger engine.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AlarmStore, createLLMProvider, TriggerEngine } from '@coworker/core'
import type { TunnelManager } from '@coworker/plugin-net-tunnel'
import { createAdminRouter } from '../src/adminRoutes.js'
import { createHarness, type HarnessOptions } from './helpers/runtimeHarness.js'

const ADMIN_TOKEN = 'admin-contract-token'
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' }

type AdminRouterOptions = Parameters<typeof createAdminRouter>[0]

/** Registration order of `app.routes`; `ALL /*` is the admin bearer gate. */
const ADMIN_ROUTE_ORDER = [
  'ALL /*',
  'POST /session/verify',
  'GET /bootstrap',
  'POST /bootstrap',
  'GET /overview',
  'GET /usage',
  'GET /status',
  'GET /channels',
  'GET /config',
  'GET /communication-token',
  'GET /communication-tokens/:name',
  'PATCH /config',
  'GET /model',
  'PATCH /model',
  'GET /model/catalog',
  'POST /model/catalog/refresh',
  'POST /model/discover',
  'GET /model/providers',
  'POST /model/switch',
  'POST /restart',
  'POST /pause',
  'POST /resume',
  'GET /memories',
  'PATCH /memories/:id',
  'DELETE /memories/:id',
  'DELETE /memory/:id',
  'POST /memories/:id/restore',
  'POST /memory/:id/restore',
  'POST /memory/pinned',
  'DELETE /memory/pinned/:pin_id',
  'POST /memory/compress',
  'POST /memory/backfill',
  'GET /memory/short-term',
  'GET /memory/short-term/messages',
  'GET /memory/short-term/messages/:message_index/content/:block_index',
  'GET /memory/migration',
  'POST /memory/migration/start',
  'POST /memory/migration/cancel',
  'POST /memory/migration/backups/cleanup',
  'GET /alarms',
  'POST /alarms',
  'PATCH /alarms/:id',
  'POST /alarms/:id/test',
  'DELETE /alarms/:id',
  'GET /tasks',
  'POST /tasks',
  'PATCH /tasks/:task_id',
  'DELETE /tasks/:task_id',
  'GET /bubbles',
  'GET /bubbles/events',
  'GET /bubbles/:bubble_id/history',
  'POST /bubbles/:bubble_id/cancel',
  'POST /bubbles/:bubble_id/promote',
  'GET /sprites',
  'POST /sprites',
  'GET /sprites/:sprite_id',
  'PATCH /sprites/:sprite_id',
  'GET /sprites/:sprite_id/system-prompt',
  'PUT /sprites/:sprite_id/system-prompt',
  'GET /sprites/:sprite_id/identity',
  'PUT /sprites/:sprite_id/identity',
  'POST /sprites/:sprite_id/transfer',
  'POST /sprites/:sprite_id/release',
  'POST /sprites/:sprite_id/archive',
  'POST /sprites/:sprite_id/unarchive',
  'POST /sprites/:sprite_id/resume',
  'POST /sprites/:sprite_id/authorize',
  'GET /sprites/:sprite_id/logs',
  'GET /subconscious',
  'GET /subconscious/:log_id/history',
  'GET /backups',
  'POST /backups/restore',
  'DELETE /backups/:filename',
  'GET /interactions',
  'GET /interactions/:seq',
  'GET /diagnostics/tasks',
  'GET /audit',
  'GET /channel-traffic',
  'GET /persons',
  'POST /persons',
  'GET /persons/:person_id',
  'PATCH /persons/:person_id',
  'DELETE /persons/:person_id',
  'POST /persons/:person_id/merge',
  'GET /persons/:person_id/card',
  'GET /content/:kind',
  'PUT /content/:kind/:slug',
  'GET /content/:kind/:slug/files',
  'GET /content/:kind/:slug/files/*',
  'PUT /content/:kind/:slug/files/*',
  'DELETE /content/:kind/:slug/files/*',
  'DELETE /content/:kind/:slug',
  'GET /identity',
  'PUT /identity',
  'GET /system-prompt',
  'GET /migrate/preflight',
  'POST /tokens/primary',
  'GET /plugins',
  'GET /plugins/ui-manifest',
  'GET /plugins/:id/docs',
  'POST /plugins/:id/enable',
  'POST /plugins/:id/disable',
  'POST /plugins/:id/reload',
  'GET /events',
  'ALL /*',
] as const

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) await cleanups.pop()?.()
})

/**
 * Builds the admin router over the shared runtime harness: a mock-provider
 * runtime, a temp `COWORKER_DATA_DIR`, and an in-memory channel registry.
 */
async function boot(
  harnessOptions: HarnessOptions = {},
  routerOptions: Partial<AdminRouterOptions> = {},
) {
  const harness = await createHarness({ adminToken: ADMIN_TOKEN, ...harnessOptions })
  cleanups.push(() => harness.close())
  const app = createAdminRouter({
    config: harness.config,
    runtime: harness.runtime,
    tokens: harness.tokens,
    streamHub: harness.streamHub,
    channels: harness.channels,
    trafficStore: harness.traffic,
    adminToken: ADMIN_TOKEN,
    workspaceRoot: harness.tmp,
    ...routerOptions,
  })
  return { app, harness }
}

function postJson(app: ReturnType<typeof createAdminRouter>, path: string, body: unknown) {
  return app.request(path, { method: 'POST', headers: AUTH, body: JSON.stringify(body) })
}

describe('admin router route-order contract', () => {
  it('registers all pinned (method, path) entries in the exact order', async () => {
    const { app } = await boot()
    const registered = app.routes.map((route) => `${route.method} ${route.path}`)

    expect(registered).toHaveLength(ADMIN_ROUTE_ORDER.length)
    expect(registered).toEqual([...ADMIN_ROUTE_ORDER])
    // The bearer gate is middleware on '*' and must stay ahead of every handler.
    expect(registered[0]).toBe('ALL /*')
  })
})

describe('admin router shared-state contracts', () => {
  it('PATCH /config accumulates pendingRestartReasons reported by /overview and /config', async () => {
    const { app } = await boot()
    const overview = async () =>
      (await (await app.request('/overview', { headers: AUTH })).json()) as {
        pending_restart: boolean
      }

    expect((await overview()).pending_restart).toBe(false)

    // A rejected patch never reaches the restart-reason hook.
    const rejected = await app.request('/config', {
      method: 'PATCH',
      headers: AUTH,
      body: JSON.stringify({ changes: { agent: { system_prompt_template: '{{UNKNOWN_VAR}}' } } }),
    })
    expect(rejected.status).toBe(422)
    expect((await overview()).pending_restart).toBe(false)

    // `api.host` is not hot-reloadable: applying it queues a restart reason.
    const first = await app.request('/config', {
      method: 'PATCH',
      headers: AUTH,
      body: JSON.stringify({ changes: { api: { host: '0.0.0.0' } } }),
    })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({
      saved: true,
      overrides: { api: { host: '0.0.0.0' } },
      pending_restart: true,
      applied_now: [],
      requires_restart: ['api.host'],
    })
    expect((await overview()).pending_restart).toBe(true)

    const snapshot = (await (await app.request('/config', { headers: AUTH })).json()) as {
      pending_restart: boolean
      config: { api: { host: string } }
    }
    expect(snapshot.pending_restart).toBe(true)
    expect(snapshot.config.api.host).toBe('0.0.0.0')

    // `/status` is the older runtime summary and currently has no
    // `pending_restart` field; the shared pending state is reported by the
    // two endpoints above. Pin that shape so adding the field is deliberate.
    const status = (await (await app.request('/status', { headers: AUTH })).json()) as Record<
      string,
      unknown
    >
    expect(status).not.toHaveProperty('pending_restart')

    // A later hot-only patch succeeds (`pending_restart: false` for itself),
    // yet the reason queued above stays pending until the process restarts.
    const second = await app.request('/config', {
      method: 'PATCH',
      headers: AUTH,
      body: JSON.stringify({ changes: { agent: { passive_mode: true } } }),
    })
    expect(second.status).toBe(200)
    const secondBody = (await second.json()) as {
      pending_restart: boolean
      applied_now: string[]
      requires_restart: string[]
    }
    expect(secondBody.pending_restart).toBe(false)
    expect(secondBody.requires_restart).toEqual([])
    expect(secondBody.applied_now).toEqual(['agent.passive_mode'])
    expect((await overview()).pending_restart).toBe(true)
  })

  it('POST /tokens/primary rotates the primary token that authenticates API requests', async () => {
    const { app, harness } = await boot()
    expect(harness.tokens.primary).toBe('comm-tok')
    expect(harness.tokens.isExplicit).toBe(false)
    expect(harness.tokens.matches('Bearer comm-tok')).toBe(true)

    const before = await app.request('/communication-token', { headers: AUTH })
    expect(await before.json()).toEqual({
      communication_token: 'comm-tok',
      source: 'admin.token',
      explicit: false,
    })

    // Too-short tokens are rejected before the registry is touched.
    const invalid = await postJson(app, '/tokens/primary', { token: 'short' })
    expect(invalid.status).toBe(422)
    expect(harness.tokens.primary).toBe('comm-tok')

    const rotated = await postJson(app, '/tokens/primary', {
      token: 'rotated-token-123456',
      explicit: true,
    })
    expect(rotated.status).toBe(200)
    expect(await rotated.json()).toEqual({ status: 'updated', explicit: true })

    // The new token resolves as the primary ('api') credential; the old one is
    // refused with 401 and no longer matches.
    expect(harness.tokens.primary).toBe('rotated-token-123456')
    expect(harness.tokens.isExplicit).toBe(true)
    expect(harness.tokens.resolveTokenName('Bearer rotated-token-123456')).toEqual({
      ok: true,
      name: 'api',
    })
    expect(harness.tokens.resolveTokenName('Bearer comm-tok')).toEqual({ ok: false, status: 401 })
    expect(harness.tokens.matches('Bearer comm-tok')).toBe(false)
    expect(harness.config.api.communicationToken).toBe('rotated-token-123456')

    const after = await app.request('/communication-token', { headers: AUTH })
    expect(after.headers.get('cache-control')).toBe('no-store')
    expect(await after.json()).toEqual({
      communication_token: 'rotated-token-123456',
      source: 'api.communication_token',
      explicit: true,
    })

    // Omitting `explicit` still makes a non-empty rotated token explicit.
    const again = await postJson(app, '/tokens/primary', { token: 'rotated-again-123456' })
    expect(await again.json()).toEqual({ status: 'updated', explicit: true })
    expect(harness.tokens.matches('Bearer rotated-token-123456')).toBe(false)
    expect(harness.tokens.matches('Bearer rotated-again-123456')).toBe(true)
  })

  it('GET /tunnel/qr and /tunnel/qr.png answer 404 while inactive and image/png once a tunnel URL exists (plugin-owned)', async () => {
    const { CoworkerPluginHost } = await import('@coworker/plugin-host')
    const { createServerProvider, ServerPluginDispatchers } =
      await import('../src/plugins/index.js')
    const { NET_TUNNEL_PLUGIN_ID, createNetTunnelPlugin } =
      await import('@coworker/plugin-net-tunnel')
    let tunnelUrl = ''
    const fakeTunnel = {
      get url() {
        return tunnelUrl
      },
      stop: async () => {},
      snapshot: () => ({ phase: 'stopped', url: '', mode: 'off' }),
      refreshBinary: async () => {},
    } as unknown as TunnelManager
    const harness = await createHarness({ adminToken: ADMIN_TOKEN })
    cleanups.push(() => harness.close())
    const dispatchers = new ServerPluginDispatchers({
      adminReservedOwners: [{ prefix: '/tunnel', ownerPluginId: NET_TUNNEL_PLUGIN_ID }],
    })
    const pluginHost = new CoworkerPluginHost({})
    pluginHost.register(
      createServerProvider({
        dispatchers,
        dataDir: harness.config.dataDir,
        workspaceRoot: harness.tmp,
        serverInfo: {
          identityName: () => 'test',
          listActiveSpriteIds: () => [],
          isSetupMode: () => false,
          publicEndpoints: () => [],
        },
      }),
    )
    pluginHost.register(
      createNetTunnelPlugin({
        config: harness.config,
        port: 0,
        dataDir: harness.config.dataDir,
        isCommunicationTokenExplicit: () => harness.tokens.isExplicit,
        isSetupComplete: () => !harness.runtime.state.setup_mode,
        createTunnelManager: () => fakeTunnel,
      }),
    )
    await pluginHost.start()
    cleanups.push(() => pluginHost.shutdown())
    const app = createAdminRouter({
      config: harness.config,
      runtime: harness.runtime,
      tokens: harness.tokens,
      streamHub: harness.streamHub,
      channels: harness.channels,
      trafficStore: harness.traffic,
      adminToken: ADMIN_TOKEN,
      workspaceRoot: harness.tmp,
      pluginHost,
      pluginDispatchers: dispatchers,
    })
    for (const pathname of ['/tunnel/qr', '/tunnel/qr.png']) {
      const res = await app.request(pathname, { headers: AUTH })
      expect(res.status, pathname).toBe(404)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(await res.json()).toEqual({ detail: 'Tunnel URL is not active' })
    }

    // The tunnel supervisor reports a live URL and the plugin starts rendering the PNG.
    tunnelUrl = 'https://quiet-demo.trycloudflare.test'
    for (const pathname of ['/tunnel/qr', '/tunnel/qr.png']) {
      const res = await app.request(pathname, { headers: AUTH })
      expect(res.status, pathname).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/png')
      expect(res.headers.get('cache-control')).toBe('no-store')
      const bytes = new Uint8Array(await res.arrayBuffer())
      expect(bytes.length).toBeGreaterThan(0)
      expect(res.headers.get('content-length')).toBe(String(bytes.length))
      // PNG signature.
      expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    }

    // JSON data-URL mode used by the net-tunnel dynamic web plugin via WEB_API_SERVICE.
    for (const [pathname, headers] of [
      ['/tunnel/qr?format=json', AUTH],
      ['/tunnel/qr.png', { ...AUTH, accept: 'application/json' }],
    ] as const) {
      const res = await app.request(pathname, { headers })
      expect(res.status, pathname).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(res.headers.get('cache-control')).toBe('no-store')
      const body = (await res.json()) as { data_url?: string }
      expect(body.data_url).toMatch(/^data:image\/png;base64,/)
      const decoded = Buffer.from(body.data_url!.slice('data:image/png;base64,'.length), 'base64')
      expect([...decoded.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    }
  })

  it('/model/catalog/refresh caches remote models and reports remote failures without dropping cached models', async () => {
    let requests = 0
    let fail = false
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/v1/models')) {
        requests += 1
        if (fail) {
          res.writeHead(500, { 'content-type': 'text/plain' })
          res.end('boom')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'remote-default' }, { id: 'remote-extra' }],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    )
    const port = (server.address() as AddressInfo).port

    const { app, harness } = await boot()
    harness.brain.registerProvider(
      createLLMProvider({
        name: 'custom-remote',
        type: 'openai-completions',
        apiKey: 'remote-token',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        defaultModel: 'configured-default',
      }),
    )

    interface CatalogProvider {
      name: string
      type: string
      static_models: string[]
      remote_models: string[]
      models: string[]
      fetched_at: string | null
      error: string | null
      remote_error: string | null
    }
    const catalog = async () => {
      const res = await app.request('/model/catalog', { headers: AUTH })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { providers: CatalogProvider[] }
      const found = body.providers.find((provider) => provider.name === 'custom-remote')
      expect(found, 'custom-remote').toBeDefined()
      return found!
    }

    // Initial GET serves only configured/static models without probing remote.
    const initial = await catalog()
    expect(requests).toBe(0)
    expect(initial.remote_models).toEqual([])
    expect(initial.models).toEqual(['configured-default'])
    expect(initial.fetched_at).toBeNull()
    expect(initial.error).toBeNull()

    // Refresh (202) populates the shared remoteCatalogCache.
    const firstRefresh = await postJson(app, '/model/catalog/refresh', {
      provider: 'custom-remote',
    })
    expect(firstRefresh.status).toBe(202)
    expect(requests).toBe(1)
    const firstBody = (await firstRefresh.json()) as { providers: CatalogProvider[] }
    const first = firstBody.providers.find((p) => p.name === 'custom-remote')!
    expect(first.remote_models).toEqual(['remote-default', 'remote-extra'])
    expect(first.models).toEqual(['configured-default', 'remote-default', 'remote-extra'])
    expect(first.error).toBeNull()
    expect(first.remote_error).toBeNull()
    expect(first.fetched_at).toEqual(expect.any(String))

    // Subsequent GET reads the cached result without refetching.
    const cached = await catalog()
    expect(requests).toBe(1)
    expect(cached.fetched_at).toBe(first.fetched_at)
    expect(cached.remote_models).toEqual(['remote-default', 'remote-extra'])

    // A failing refresh preserves previously cached models and records the error.
    fail = true
    const refreshed = await postJson(app, '/model/catalog/refresh', { provider: 'custom-remote' })
    expect(refreshed.status).toBe(202)
    expect(requests).toBe(2)
    const refreshedBody = (await refreshed.json()) as { providers: CatalogProvider[] }
    const refreshedProvider = refreshedBody.providers.find((p) => p.name === 'custom-remote')!
    expect(refreshedProvider.remote_models).toEqual(['remote-default', 'remote-extra'])
    expect(refreshedProvider.models).toEqual([
      'configured-default',
      'remote-default',
      'remote-extra',
    ])
    expect(refreshedProvider.error).toBe('HTTP 500: boom')
    expect(refreshedProvider.remote_error).toBe('HTTP 500: boom')
    expect(Date.parse(refreshedProvider.fetched_at ?? '')).toBeGreaterThanOrEqual(
      Date.parse(first.fetched_at ?? ''),
    )

    // The refreshed error is now what the cached catalog serves.
    const cachedAfterRefresh = await catalog()
    expect(requests).toBe(2)
    expect(cachedAfterRefresh.error).toBe('HTTP 500: boom')

    // An unknown provider filter touches no cache entry and still answers 202.
    const unknown = await postJson(app, '/model/catalog/refresh', { provider: 'missing-provider' })
    expect(unknown.status).toBe(202)
    expect(requests).toBe(2)

    // `/model/discover` validation error and the shared bearer-gate error codes.
    const discover = await postJson(app, '/model/discover', {})
    expect(discover.status).toBe(422)
    expect(await discover.json()).toEqual({ detail: 'provider_type is required' })
    expect((await app.request('/model/catalog')).status).toBe(401)
    expect(
      (await app.request('/model/catalog', { headers: { authorization: 'Bearer wrong-token' } }))
        .status,
    ).toBe(403)
  })

  it('shares one fallback TriggerEngine per AlarmStore across /alarms requests and tests', async () => {
    const { app } = await boot()
    const registerSource = vi.spyOn(TriggerEngine.prototype, 'registerSource')

    // The harness runtime has no alarm store, so the router's own in-memory
    // AlarmStore keys the fallback engine in the WeakMap.
    const cronRes = await postJson(app, '/alarms', {
      message: 'morning check-in',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    })
    expect(cronRes.status).toBe(200)
    const cron = (await cronRes.json()) as { id: string; alarm: { trigger: { kind: string } } }
    expect(cron.alarm.trigger.kind).toBe('cron')
    // `cron` is only advertised by the fallback engine, so this also proves the
    // fallback registered trigger sources on first use.
    const registrations = registerSource.mock.calls.length
    expect(registrations).toBeGreaterThan(0)

    const timeRes = await postJson(app, '/alarms', {
      message: 'one shot',
      trigger: { kind: 'time', at: new Date(Date.now() + 60_000).toISOString() },
    })
    expect(timeRes.status).toBe(200)
    const time = (await timeRes.json()) as { id: string }
    // The cached engine is reused: a second kind does not build a second engine.
    expect(registerSource).toHaveBeenCalledTimes(registrations)

    const tested = await app.request(`/alarms/${cron.id}/test`, { method: 'POST', headers: AUTH })
    expect(tested.status).toBe(200)
    expect(await tested.json()).toMatchObject({ id: cron.id, tested: true })
    expect(registerSource).toHaveBeenCalledTimes(registrations)

    const listed = (await (await app.request('/alarms', { headers: AUTH })).json()) as {
      alarms: Array<{ id: string; trigger: { kind: string; expression?: string } }>
      archived: boolean
    }
    expect(listed.archived).toBe(false)
    expect(listed.alarms.map((alarm) => alarm.id)).toEqual(
      expect.arrayContaining([cron.id, time.id]),
    )
    expect(listed.alarms.find((alarm) => alarm.id === cron.id)?.trigger).toMatchObject({
      kind: 'cron',
      expression: '0 9 * * *',
    })
  })

  it('uses the runtime-owned TriggerEngine when the runtime has an alarm store', async () => {
    const store = new AlarmStore(':memory:')
    const { app } = await boot({ alarms: store })
    const registerSource = vi.spyOn(TriggerEngine.prototype, 'registerSource')

    const res = await postJson(app, '/alarms', {
      message: 'runtime engine alarm',
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    })
    expect(res.status).toBe(200)
    const created = (await res.json()) as { id: string }
    // No fallback engine is built: the runtime already registered its sources.
    expect(registerSource).not.toHaveBeenCalled()
    expect(store.get(created.id)).toBeTruthy()
  })

  it('answers 503 without a configured admin token and 401/403 for missing/invalid bearer tokens', async () => {
    const unconfigured = await boot({}, { adminToken: '' })
    const unavailable = await unconfigured.app.request('/overview')
    expect(unavailable.status).toBe(503)
    expect(((await unavailable.json()) as { detail: string }).detail).toEqual(expect.any(String))

    const configured = await boot()
    expect((await configured.app.request('/overview')).status).toBe(401)
    expect(
      (
        await configured.app.request('/overview', {
          headers: { authorization: 'Bearer wrong-token' },
        })
      ).status,
    ).toBe(403)
  })
})
