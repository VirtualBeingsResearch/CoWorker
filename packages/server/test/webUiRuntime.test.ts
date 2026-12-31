import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CommunicationTokenRegistry } from '@coworker/core'
import { CoworkerPluginHost } from '@coworker/plugin-host'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  WEB_CONTRACTS_API_VERSION as SERVER_WEB_API_VERSION,
  WEB_UI_EXTENSION_POINT,
  resolvePluginWebBundle,
} from '@coworker/server-contracts'
import { WEB_CONTRACTS_API_VERSION as CLIENT_WEB_API_VERSION } from '@coworker/web-contracts'
import { createApp } from '../src/app.js'
import {
  ServerPluginDispatchers,
  WebUiRegistry,
  createServerProvider,
} from '../src/plugins/index.js'
import { createHarness } from './helpers/runtimeHarness.js'

const ADMIN_TOKEN = 'web-ui-admin-token-123456'
const COMM_TOKEN = 'web-ui-comm-token-123456'
const AUTH_ADMIN = { authorization: `Bearer ${ADMIN_TOKEN}` }
const AUTH_COMM = { authorization: `Bearer ${COMM_TOKEN}` }

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

async function setupServer(plugins: readonly CoworkerPlugin[]) {
  const harness = await createHarness({
    adminToken: ADMIN_TOKEN,
    tokens: new CommunicationTokenRegistry({ primaryToken: COMM_TOKEN, explicit: true }),
  })
  cleanups.push(() => harness.close())
  const dispatchers = new ServerPluginDispatchers()
  const pluginHost = new CoworkerPluginHost()
  pluginHost.register(
    createServerProvider({
      dispatchers,
      dataDir: harness.config.dataDir,
      workspaceRoot: harness.tmp,
      serverInfo: {
        identityName: () => 'Test',
        listActiveSpriteIds: () => [],
        isSetupMode: () => false,
        publicEndpoints: () => [],
      },
    }),
  )
  for (const plugin of plugins) pluginHost.register(plugin)
  await pluginHost.start()
  cleanups.push(() => pluginHost.shutdown())

  const webUiRegistry = new WebUiRegistry({
    pluginHost,
    releaseInfo: { version: '0.6.1', commit: 'abc1234', hash: 'rel-hash-0001' },
  })
  cleanups.push(() => webUiRegistry.dispose())

  const app = createApp({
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
    webUiRegistry,
  })
  return { app, harness, pluginHost, webUiRegistry, dispatchers }
}

describe('Web UI manifest, capability assets, standalone pages, and admin SSE', () => {
  it('keeps WEB_CONTRACTS_API_VERSION identical between server-contracts and web-contracts', () => {
    expect(SERVER_WEB_API_VERSION).toBe(CLIENT_WEB_API_VERSION)
  })

  it('enforces surface x principal filtering, capability path security, and instant disable revocation', async () => {
    const dir = makeTempDir('cw-webui-assets-')
    const assetsDir = path.join(dir, 'dist/web')
    const outsideDir = makeTempDir('cw-webui-outside-')
    mkdirSync(path.join(assetsDir, 'chunks'), { recursive: true })
    writeFileSync(
      path.join(assetsDir, 'index.js'),
      'export default { manifest: { id: "local:a" }, apply() {} }\n',
    )
    writeFileSync(path.join(assetsDir, 'chunks/sub.js'), 'export const x = 1\n')
    writeFileSync(path.join(assetsDir, 'icon.svg'), '<svg><script>alert(1)</script></svg>')
    writeFileSync(path.join(assetsDir, 'evil.html'), '<script>alert(1)</script>')
    writeFileSync(
      path.join(assetsDir, 'manifest.json'),
      JSON.stringify({
        webApiVersion: SERVER_WEB_API_VERSION,
        entryFile: 'index.js',
        cssFiles: [],
        contentHash: 'deadbeef00112233',
      }),
    )
    const secretFile = path.join(outsideDir, 'secret.js')
    writeFileSync(secretFile, 'export const leaked = true\n')
    try {
      symlinkSync(secretFile, path.join(assetsDir, 'escape-link.js'))
    } catch {
      // Symlink creation may require elevated privilege on some Windows setups.
    }

    const pluginModulePath = path.join(dir, 'dist/index.js')
    mkdirSync(path.dirname(pluginModulePath), { recursive: true })
    writeFileSync(pluginModulePath, '')
    const resolvedBundle = resolvePluginWebBundle(pathToFileURL(pluginModulePath).href)

    const adminOnlyPlugin: CoworkerPlugin = {
      manifest: {
        id: 'local:admin-secret',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Admin Secret Plugin',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          WEB_UI_EXTENSION_POINT,
          {
            id: 'admin-ui',
            surface: 'admin',
            clientBundle: resolvedBundle,
          },
          { key: 'admin-ui' },
        )
      },
    }

    const authPublicPlugin: CoworkerPlugin = {
      manifest: {
        id: 'local:auth-public',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Auth Public Plugin',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          WEB_UI_EXTENSION_POINT,
          {
            id: 'auth-pub',
            surface: 'public',
            principals: ['authenticated'],
            clientBundle: resolvedBundle,
          },
          { key: 'auth-pub' },
        )
      },
    }

    const incompatiblePlugin: CoworkerPlugin = {
      manifest: {
        id: 'local:incompatible',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Incompatible Plugin',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          WEB_UI_EXTENSION_POINT,
          {
            id: 'old-api',
            surface: 'both',
            clientBundle: { ...resolvedBundle, webApiVersion: 999 },
          },
          { key: 'old-api' },
        )
      },
    }

    const { app, dispatchers } = await setupServer([
      adminOnlyPlugin,
      authPublicPlugin,
      incompatiblePlugin,
    ])

    // Reserved prefixes must reject business plugins.
    for (const reserved of [
      '/api/plugin-assets/foo',
      '/api/public/plugins/ui-manifest',
      '/p/demo',
    ]) {
      expect(() =>
        dispatchers.publicHttp.register('local:evil', {
          method: 'GET',
          path: reserved,
          handler: () => new Response('nope'),
        }),
      ).toThrow(/reserved/i)
    }

    // Anonymous public manifest leaks zero admin/authenticated/incompatible metadata.
    const anonRes = await app.request('/api/public/plugins/ui-manifest')
    expect(anonRes.status).toBe(200)
    const anonBody = (await anonRes.json()) as { principal: string; plugins: unknown[] }
    expect(anonBody.principal).toBe('anonymous')
    expect(anonBody.plugins).toEqual([])

    // Authenticated public manifest sees only `local:auth-public`.
    const commRes = await app.request('/api/public/plugins/ui-manifest', { headers: AUTH_COMM })
    expect(commRes.status).toBe(200)
    const commBody = (await commRes.json()) as {
      principal: string
      plugins: Array<{ id: string; entryUrl: string | null }>
    }
    expect(commBody.principal).toBe('authenticated')
    expect(commBody.plugins.map((p) => p.id)).toEqual(['local:auth-public'])

    // Admin manifest requires bearer auth and flags incompatible plugins with entryUrl: null.
    expect((await app.request('/api/admin/plugins/ui-manifest')).status).toBe(401)
    const adminRes = await app.request('/api/admin/plugins/ui-manifest', { headers: AUTH_ADMIN })
    expect(adminRes.status).toBe(200)
    const adminBody = (await adminRes.json()) as {
      release: { hash: string }
      plugins: Array<{ id: string; entryUrl: string | null; incompatible?: boolean }>
    }
    expect(adminBody.release.hash).toBe('rel-hash-0001')
    const adminEntry = adminBody.plugins.find((p) => p.id === 'local:admin-secret')!
    expect(adminEntry.entryUrl).toMatch(/^\/api\/plugin-assets\/[^/]+\/index\.js$/)
    const incompatEntry = adminBody.plugins.find((p) => p.id === 'local:incompatible')!
    expect(incompatEntry.incompatible).toBe(true)
    expect(incompatEntry.entryUrl).toBeNull()

    const token = adminEntry.entryUrl!.split('/')[3]!
    const entryAsset = await app.request(adminEntry.entryUrl!)
    expect(entryAsset.status).toBe(200)
    expect(entryAsset.headers.get('x-content-type-options')).toBe('nosniff')
    expect(entryAsset.headers.get('referrer-policy')).toBe('no-referrer')
    expect(entryAsset.headers.get('cache-control')).toContain('immutable')

    // Nested chunk works, SVG is sandboxed, HTML is forbidden, traversal and symlink escape return 404.
    expect((await app.request(`/api/plugin-assets/${token}/chunks/sub.js`)).status).toBe(200)
    const svgAsset = await app.request(`/api/plugin-assets/${token}/icon.svg`)
    expect(svgAsset.status).toBe(200)
    expect(svgAsset.headers.get('content-type')).toBe('image/svg+xml')
    expect(svgAsset.headers.get('content-security-policy')).toContain('sandbox')
    expect(svgAsset.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect((await app.request(`/api/plugin-assets/${token}/evil.html`)).status).toBe(404)
    expect((await app.request(`/api/plugin-assets/${token}/%2e%2e/package.json`)).status).toBe(404)
    expect((await app.request(`/api/plugin-assets/${token}/../package.json`)).status).toBe(404)
    expect((await app.request(`/api/plugin-assets/${token}/escape-link.js`)).status).toBe(404)

    // Disabling immediately revokes the capability token -> 404.
    const disableRes = await app.request(
      `/api/admin/plugins/${encodeURIComponent('local:admin-secret')}/disable`,
      { method: 'POST', headers: AUTH_ADMIN },
    )
    expect(disableRes.status).toBe(200)
    expect((await app.request(adminEntry.entryUrl!)).status).toBe(404)
  })

  it('serves Tier 3 standalone pages with CSP and enforces principals', async () => {
    const dir = makeTempDir('cw-webui-standalone-')
    const rootDir = path.join(dir, 'standalone')
    mkdirSync(rootDir, { recursive: true })
    writeFileSync(path.join(rootDir, 'index.html'), '<!doctype html><h1>Standalone App</h1>')
    writeFileSync(path.join(rootDir, 'app.js'), 'console.log("standalone")')
    writeFileSync(path.join(rootDir, 'logo.svg'), '<svg><script>alert(1)</script></svg>')

    const standalonePlugin: CoworkerPlugin = {
      manifest: {
        id: 'local:standalone-demo',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Standalone Demo',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          WEB_UI_EXTENSION_POINT,
          {
            id: 'page',
            surface: 'public',
            standalonePage: {
              slug: 'demo-app',
              rootDir,
              principals: ['anonymous', 'authenticated', 'admin'],
              csp: "default-src 'self'; script-src 'self'",
            },
          },
          { key: 'page' },
        )
      },
    }

    const { app, webUiRegistry } = await setupServer([standalonePlugin])
    const pageRes = await app.request('/p/demo-app')
    expect(pageRes.status).toBe(200)
    expect(pageRes.headers.get('content-type')).toContain('text/html')
    expect(pageRes.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
    )
    expect(await pageRes.text()).toContain('Standalone App')

    const standaloneSvg = await app.request('/p/demo-app/logo.svg')
    expect(standaloneSvg.status).toBe(200)
    expect(standaloneSvg.headers.get('content-type')).toBe('image/svg+xml')
    expect(standaloneSvg.headers.get('content-security-policy')).toContain('sandbox')
    expect(standaloneSvg.headers.get('content-security-policy')).toContain("default-src 'none'")

    const assetRes = await app.request('/p/demo-app/app.js')
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('content-type')).toContain('application/javascript')
    expect((await app.request('/p/demo-app/missing.js')).status).toBe(404)
    expect((await app.request('/p/demo-app/%2e%2e/package.json')).status).toBe(404)
    // Bypass WHATWG URL normalization (which collapses `sub/%2e%2e/` before routing)
    // to confirm the registry rejects both raw and percent-encoded `..` segments directly.
    expect(
      webUiRegistry.serveStandalonePage('demo-app', 'sub/../secret', 'anonymous')?.status,
    ).toBe(404)
    expect(
      webUiRegistry.serveStandalonePage('demo-app', 'sub/%2e%2e/secret', 'anonymous')?.status,
    ).toBe(404)
  })

  it('rejects unsafe cssFiles entries in server:web.ui and handles pre-aborted SSE requests', async () => {
    const dir = makeTempDir('cw-webui-bad-css-')
    const assetsDir = path.join(dir, 'dist/web')
    mkdirSync(assetsDir, { recursive: true })
    writeFileSync(path.join(assetsDir, 'index.js'), 'export default {}')

    const { validateWebUiContribution } = await import('../src/plugins/index.js')
    for (const badCss of ['../escape.css', '/abs.css', 'a\\b.css', 'page.html', '']) {
      const check = validateWebUiContribution({
        id: 'bad',
        surface: 'admin',
        clientBundle: {
          entryFile: path.join(assetsDir, 'index.js'),
          assetsDir,
          cssFiles: [badCss],
          webApiVersion: SERVER_WEB_API_VERSION,
        },
      })
      expect(check.ok, `expected "${badCss}" to be rejected`).toBe(false)
    }

    const okCheck = validateWebUiContribution({
      id: 'good',
      surface: 'admin',
      clientBundle: {
        entryFile: path.join(assetsDir, 'index.js'),
        assetsDir,
        cssFiles: ['index.css', 'chunks/panel.css'],
        webApiVersion: SERVER_WEB_API_VERSION,
      },
    })
    expect(okCheck.ok).toBe(true)

    const { app, webUiRegistry } = await setupServer([])
    const aborted = new AbortController()
    aborted.abort()
    const sseRes = await app.request('/api/admin/events', {
      headers: AUTH_ADMIN,
      signal: aborted.signal,
    })
    expect(sseRes.status).toBe(200)
    await sseRes.body?.cancel()
    // Pre-aborted SSE must not leave dangling subscribers emitting errors.
    expect(() => webUiRegistry.emitConfigPatched(['agent'])).not.toThrow()
  })

  it('streams hello, plugin.graph_changed, and config.patched over Bearer-authenticated /api/admin/events', async () => {
    const togglePlugin: CoworkerPlugin = {
      manifest: {
        id: 'local:sse-toggle',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'SSE Toggle',
      },
      apply() {},
    }

    const { app, webUiRegistry } = await setupServer([togglePlugin])
    expect((await app.request('/api/admin/events')).status).toBe(401)

    const ac = new AbortController()
    const res = await app.request('/api/admin/events', {
      headers: AUTH_ADMIN,
      signal: ac.signal,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()

    const firstChunk = await reader.read()
    expect(decoder.decode(firstChunk.value)).toContain('"type":"hello"')
    expect(decoder.decode(firstChunk.value)).toContain('"rel-hash-0001"')

    const disableRes = await app.request(
      `/api/admin/plugins/${encodeURIComponent('local:sse-toggle')}/disable`,
      { method: 'POST', headers: AUTH_ADMIN },
    )
    expect(disableRes.status).toBe(200)
    const graphChunk = await reader.read()
    expect(decoder.decode(graphChunk.value)).toContain('"plugin.graph_changed"')
    expect(decoder.decode(graphChunk.value)).toContain('local:sse-toggle')

    webUiRegistry.emitConfigPatched(['agent'])
    const cfgChunk = await reader.read()
    expect(decoder.decode(cfgChunk.value)).toContain('"config.patched"')
    expect(decoder.decode(cfgChunk.value)).toContain('"agent"')

    ac.abort()
    await reader.cancel()
  })

  it('rejects unsafe custom CSPs, throws duplicate_route on slug conflicts, protects /events, and allows plugin UI in setup_mode', async () => {
    const dir = makeTempDir('cw-webui-hardening-')
    const rootDir = path.join(dir, 'standalone')
    const assetsDir = path.join(dir, 'dist/web')
    const spaDir = path.join(dir, 'public')
    mkdirSync(rootDir, { recursive: true })
    mkdirSync(assetsDir, { recursive: true })
    mkdirSync(spaDir, { recursive: true })
    writeFileSync(path.join(rootDir, 'index.html'), '<!doctype html><h1>A</h1>')
    writeFileSync(path.join(assetsDir, 'index.js'), 'export default {}')
    writeFileSync(path.join(spaDir, 'index.html'), '<!doctype html><div id="host-spa"></div>')

    const { validateWebUiContribution } = await import('../src/plugins/index.js')
    for (const badCsp of [
      '',
      ';;;',
      "default-src 'self'\r\nX-Injected: 1",
      "default-src 'self'; script-src 'unsafe-inline'",
      "default-src 'self'; script-src 'unsafe-eval'",
      'default-src *',
      "default-src 'self'; frame-ancestors *",
      "default-src 'self'; base-uri *",
    ]) {
      const check = validateWebUiContribution({
        id: 'bad-csp',
        surface: 'public',
        standalonePage: {
          slug: 'valid-slug',
          rootDir,
          principals: ['anonymous'],
          csp: badCsp,
        },
      })
      expect(check.ok, `expected CSP "${badCsp}" to be rejected`).toBe(false)
    }

    const pluginA: CoworkerPlugin = {
      manifest: {
        id: 'local:page-a',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Page A',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          WEB_UI_EXTENSION_POINT,
          {
            id: 'page',
            surface: 'public',
            standalonePage: { slug: 'shared-slug', rootDir, principals: ['anonymous'] },
          },
          { key: 'page' },
        )
      },
    }

    const { app, dispatchers, harness, pluginHost, webUiRegistry } = await setupServer([pluginA])

    // Duplicate standalone slug throws PluginHostError('duplicate_route').
    expect(() =>
      pluginHost.extensionPoints.contribute(
        'local:page-b',
        WEB_UI_EXTENSION_POINT,
        {
          id: 'page',
          surface: 'public',
          standalonePage: { slug: 'shared-slug', rootDir, principals: ['anonymous'] },
        },
        { key: 'page' },
      ),
    ).toThrow(/conflicts with "local:page-a"/)

    let dupCode = ''
    try {
      pluginHost.extensionPoints.contribute(
        'local:page-b',
        WEB_UI_EXTENSION_POINT,
        {
          id: 'page',
          surface: 'public',
          standalonePage: { slug: 'admin', rootDir, principals: ['anonymous'] },
        },
        { key: 'reserved' },
      )
    } catch (err) {
      dupCode = (err as { code?: string }).code ?? ''
    }
    expect(dupCode).toBe('duplicate_route')

    // Admin /events is reserved against plugin hijacking.
    expect(() =>
      dispatchers.adminHttp.register('local:evil', {
        method: 'GET',
        path: '/events',
        handler: () => new Response('nope'),
      }),
    ).toThrow(/reserved/i)

    // Tier 2 public clientBundle routes at /p/<slug> fall through to host SPA index.html.
    pluginHost.register({
      manifest: {
        id: 'local:public-route-plugin',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Public Route Plugin',
      },
      apply(ctx) {
        ctx.extensionPoints.contribute(
          WEB_UI_EXTENSION_POINT,
          {
            id: 'pub-bundle',
            surface: 'both',
            clientBundle: {
              entryFile: path.join(assetsDir, 'index.js'),
              assetsDir,
              webApiVersion: SERVER_WEB_API_VERSION,
            },
          },
          { key: 'pub-bundle' },
        )
      },
    })
    await pluginHost.enable('local:public-route-plugin')

    const appWithSpa = createApp({
      config: harness.config,
      runtime: harness.runtime,
      tokens: harness.tokens,
      streamHub: harness.streamHub,
      channels: harness.channels,
      trafficStore: harness.traffic,
      adminToken: ADMIN_TOKEN,
      workspaceRoot: harness.tmp,
      webDistDir: spaDir,
      pluginHost,
      pluginDispatchers: dispatchers,
      webUiRegistry,
    })

    const tier2RouteRes = await appWithSpa.request('/p/public-route-plugin/sub')
    expect(tier2RouteRes.status).toBe(200)
    expect(await tier2RouteRes.text()).toContain('host-spa')
    expect((await appWithSpa.request('/p/public-route-plugin/missing.js')).status).toBe(404)

    // First-run setup_mode allows authenticated ui-manifest, events, and capability assets.
    harness.runtime.state.setup_mode = true
    const setupManifest = await appWithSpa.request('/api/admin/plugins/ui-manifest', {
      headers: AUTH_ADMIN,
    })
    expect(setupManifest.status).toBe(200)
    const setupManifestBody = (await setupManifest.json()) as {
      plugins: Array<{ id: string; entryUrl: string | null }>
    }
    const pubEntry = setupManifestBody.plugins.find((p) => p.id === 'local:public-route-plugin')
    expect(pubEntry?.entryUrl).toBeTruthy()
    expect((await appWithSpa.request(pubEntry!.entryUrl!)).status).toBe(200)
    expect((await appWithSpa.request('/api/admin/plugins/ui-manifest')).status).toBe(401)
    expect(app).toBeDefined()
  })
})
