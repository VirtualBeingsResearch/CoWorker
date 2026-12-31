import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadWebBrowserDeps, loadWebBundleReadiness } from './helpers/browserTest.mjs'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const publicDir = path.join(repoRoot, 'packages/server/public')
const deps = loadWebBrowserDeps()
const serverCliDist = path.join(repoRoot, 'packages/server/dist/cli.js')
const serverAppDist = path.join(repoRoot, 'packages/server/dist/app.js')
const requireServer = createRequire(path.join(repoRoot, 'packages/server/package.json'))

function loadServerServe() {
  try {
    return requireServer('@hono/node-server').serve
  } catch (error) {
    if (process.env.WEB_BROWSER_TEST_REQUIRED === '1') throw error
    return null
  }
}

const serverServe =
  existsSync(serverCliDist) && existsSync(serverAppDist) ? loadServerServe() : null
const e2eReady = Boolean(deps && serverServe)
const netBundleReady = loadWebBundleReadiness(['net-relay', 'net-tunnel'])

test('net-relay and net-tunnel ship bilingual locales and zero static host coupling', () => {
  for (const slug of ['net-relay', 'net-tunnel']) {
    const root = path.join(repoRoot, 'plugins', slug)
    const zh = JSON.parse(readFileSync(path.join(root, 'locales/zh-CN.json'), 'utf8'))
    const en = JSON.parse(readFileSync(path.join(root, 'locales/en.json'), 'utf8'))
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), slug)
  }

  const runtime = readFileSync(new URL('../src/admin/pluginRuntime.tsx', import.meta.url), 'utf8')
  const nav = readFileSync(new URL('../src/admin/adminNavigation.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(runtime, /NET_RELAY_PLUGIN_ID|NET_TUNNEL_PLUGIN_ID/)
  assert.doesNotMatch(nav, /builtin:net-relay|builtin:net-tunnel/)
  assert.equal(existsSync(new URL('../src/admin/AdminRelayPage.tsx', import.meta.url)), false)
  assert.equal(existsSync(new URL('../src/admin/styles/relay.css', import.meta.url)), false)
  assert.equal(existsSync(new URL('../src/admin/styles/tunnel.css', import.meta.url)), false)
})

test(
  'net-relay and net-tunnel ship built dist/web bundles with manifest and notices',
  { skip: !netBundleReady },
  () => {
    for (const slug of ['net-relay', 'net-tunnel']) {
      const root = path.join(repoRoot, 'plugins', slug)
      const manifest = JSON.parse(readFileSync(path.join(root, 'dist/web/manifest.json'), 'utf8'))
      assert.equal(manifest.webApiVersion, 1, slug)
      assert.equal(manifest.entryFile, 'index.js', slug)
      assert.equal(existsSync(path.join(root, 'dist/web/THIRD_PARTY_NOTICES.md')), true, slug)
    }
  },
)

test(
  'net-relay and net-tunnel mount independently under connections, handle live disable and legacy ?section=relay, and revoke capability paths',
  { skip: !e2eReady, timeout: 60_000 },
  async () => {
    const { loadConfig, flushLogging, resetLogging } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/core/dist/index.js')).href
    )
    const { createRuntimeFromConfig } = await import(pathToFileURL(serverCliDist).href)
    const { createApp } = await import(pathToFileURL(serverAppDist).href)
    const { createPluginSectionBridges } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/server/dist/plugins/channelConfigBridges.js'))
        .href
    )
    const { WebUiRegistry } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/server/dist/plugins/webUiRegistry.js')).href
    )

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cw-network-e2e-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const adminToken = 'network-e2e-admin-token'

    let server
    let browser
    let booted
    let webUiRegistry

    try {
      const config = loadConfig({
        COWORKER_DATA_DIR: tmp,
        COWORKER_PROFILE: 'desktop',
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
        MEMORY__BACKEND: 'file',
        ADMIN__TOKEN: adminToken,
      })
      booted = await createRuntimeFromConfig(config)
      webUiRegistry = new WebUiRegistry({ pluginHost: booted.pluginHost })
      const app = createApp({
        config,
        inheritedConfig: booted.inheritedConfig,
        runtime: booted.runtime,
        tokens: booted.tokens,
        channels: booted.channels,
        trafficStore: booted.trafficStore,
        progressCoordinator: booted.progressCoordinator,
        pluginDispatchers: booted.pluginDispatchers,
        adminToken,
        staticDir: publicDir,
        pluginHost: booted.pluginHost,
        webUiRegistry,
        pluginSectionBridges: createPluginSectionBridges(config),
      })

      server = serverServe({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
      await new Promise((resolve) => server.once('listening', resolve))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      const manifestRes = await fetch(`${baseUrl}/api/admin/plugins/ui-manifest`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      assert.equal(manifestRes.status, 200)
      const uiManifest = await manifestRes.json()
      const relayAsset = uiManifest.plugins.find((b) => b.id === 'builtin:net-relay')
      const tunnelAsset = uiManifest.plugins.find((b) => b.id === 'builtin:net-tunnel')
      assert.ok(relayAsset?.entryUrl, 'net-relay capability entryUrl present')
      assert.ok(tunnelAsset?.entryUrl, 'net-tunnel capability entryUrl present')

      browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 1440, height: 960 },
      })
      const page = await context.newPage()
      page.setDefaultTimeout(8_000)
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.addInitScript((token) => {
        localStorage.setItem('coworker-admin-token', token)
        localStorage.setItem('coworker-language', 'zh')
      }, adminToken)

      // Legacy ?section=relay redirects into the first active network panel (net-relay).
      await page.goto(`${baseUrl}/admin?section=relay`)
      await page.locator('[data-cw-plugin-panel="builtin:net-relay"]').waitFor()
      await page.waitForURL('**/admin/settings?group=relay')
      await page
        .locator('[class*="_admin-sidebar_"] [data-cw-plugin-setting="builtin:net-relay:relay"]')
        .waitFor()
      await page
        .locator('[class*="_admin-sidebar_"] [data-cw-plugin-setting="builtin:net-tunnel:tunnel"]')
        .waitFor()

      // Switch to Tunnel sidebar entry and verify independent rendering.
      await page
        .locator('[class*="_admin-sidebar_"] [data-cw-plugin-setting="builtin:net-tunnel:tunnel"]')
        .click()
      await page.locator('[data-cw-plugin-panel="builtin:net-tunnel"]').waitFor()
      await page.getByText('公网访问（Cloudflare Tunnel）').first().waitFor()

      // Disable net-relay -> net-tunnel remains active, relay entry & style tags disappear,
      // and legacy ?section=relay redirects to group=tunnel.
      const disableRelay = await fetch(`${baseUrl}/api/admin/plugins/builtin%3Anet-relay/disable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      assert.equal(disableRelay.status, 200)
      await page.waitForFunction(
        () => !document.querySelector('[data-cw-plugin-setting="builtin:net-relay:relay"]'),
      )
      assert.equal(
        await page
          .locator(
            'link[data-cw-plugin-id="builtin:net-relay"], style[data-cw-plugin-id="builtin:net-relay"]',
          )
          .count(),
        0,
      )
      assert.equal(
        await page.locator('[data-cw-plugin-panel="builtin:net-tunnel"]').isVisible(),
        true,
      )
      const revokedRelayRes = await fetch(`${baseUrl}${relayAsset.entryUrl}`)
      assert.equal(revokedRelayRes.status, 404)

      await page.goto(`${baseUrl}/admin?section=relay`)
      await page.locator('[data-cw-plugin-panel="builtin:net-tunnel"]').waitFor()
      await page.waitForURL('**/admin/settings?group=tunnel')

      // Disable net-tunnel -> legacy ?section=relay shows clean fallback and capability URL returns 404.
      const disableTunnel = await fetch(
        `${baseUrl}/api/admin/plugins/builtin%3Anet-tunnel/disable`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        },
      )
      assert.equal(disableTunnel.status, 200)
      await page.getByText(/该设置面板所属插件当前未启用或暂不可用/).waitFor()
      const revokedTunnelRes = await fetch(`${baseUrl}${tunnelAsset.entryUrl}`)
      assert.equal(revokedTunnelRes.status, 404)

      await page.goto(`${baseUrl}/admin?section=relay`)
      await page.getByText(/远程访问插件当前已停用/).waitFor()

      assert.deepEqual(pageErrors, [])
    } finally {
      await browser?.close()
      if (server) await new Promise((resolve) => server.close(() => resolve()))
      webUiRegistry?.dispose()
      await booted?.close()
      await flushLogging()
      resetLogging()
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  },
)
