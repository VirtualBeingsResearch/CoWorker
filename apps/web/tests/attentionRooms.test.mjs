import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadWebBrowserDeps, loadWebBundleReadiness } from './helpers/browserTest.mjs'
import {
  attentionOwnerPath,
  buildChannelModeRequest,
  buildFocusRequest,
  buildLockRequest,
  normalizeMaxAutoHops,
} from '../../../plugins/im/src/web/model.ts'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const publicDir = path.join(repoRoot, 'packages/server/public')
const imWebDist = path.join(repoRoot, 'plugins/im/dist/web')
const imBundleReady = loadWebBundleReadiness(['im'])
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

function collectJsFiles(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

test('attention helpers build exact admin policy requests and treat zero hops as unlimited', () => {
  assert.equal(normalizeMaxAutoHops(0), 0)
  assert.equal(normalizeMaxAutoHops('2'), 2)
  assert.equal(
    attentionOwnerPath('sprite:spr_atlas', 'policy'),
    '/api/admin/attention/sprite%3Aspr_atlas/policy',
  )
  assert.deepEqual(buildLockRequest(' room:one ', 'badge', ' human lock '), {
    channel_key: 'room:one',
    mode: 'badge',
    reason: 'human lock',
  })
  assert.deepEqual(buildChannelModeRequest('room:one', 'digest'), {
    channel_key: 'room:one',
    mode: 'digest',
  })
  assert.deepEqual(buildFocusRequest([' focus ', 'focus', '']), { active_focus: ['focus'] })
})

test('IM plugin owns its frontend sources using node-admin while host stays free of IM and node-admin', async () => {
  const api = await readFile(new URL('../../../plugins/im/src/web/api.ts', import.meta.url), 'utf8')
  const model = await readFile(
    new URL('../../../plugins/im/src/web/model.ts', import.meta.url),
    'utf8',
  )
  for (const route of [
    '/api/admin/im/node',
    '/api/admin/im/network',
    '/api/admin/im/pairing',
    '/api/admin/im/settings',
    '/api/admin/im/peers',
    '/api/admin/im/rooms',
    '/api/admin/im/relay',
    '/api/admin/im/attention/',
  ]) {
    assert.ok(api.includes(route), `missing ${route}`)
  }
  assert.ok(model.includes('/api/admin/attention/${encodeURIComponent(owner)}/${action}'))
  assert.equal(existsSync(new URL('../src/admin/attention', import.meta.url)), false)

  const runtime = await readFile(new URL('../src/admin/pluginRuntime.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(runtime, /IM_PLUGIN_ID/)

  const hostNotices = readFileSync(path.join(publicDir, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  assert.doesNotMatch(hostNotices, /node-admin/)
  const hostJs = collectJsFiles(path.join(publicDir, 'assets'))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n')
  assert.doesNotMatch(hostJs, /data-network-reachability/)
  assert.doesNotMatch(hostJs, /MAX_PREVIEW_BYTES|decodeBase64UrlUtf8/)
})

test(
  'IM plugin ships a built web bundle with manifest, notices, and shared UI primitives',
  { skip: !imBundleReady },
  () => {
    const manifest = JSON.parse(readFileSync(path.join(imWebDist, 'manifest.json'), 'utf8'))
    assert.equal(manifest.webApiVersion, 1)
    assert.equal(manifest.entryFile, 'index.js')
    assert.equal(existsSync(path.join(imWebDist, 'THIRD_PARTY_NOTICES.md')), true)

    const imJs = collectJsFiles(imWebDist)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    assert.match(imJs, /data-network-reachability/)
    assert.match(imJs, /@coworker\/ui\/primitives/)
    assert.match(imJs, /@coworker\/ui\/patterns/)
  },
)

test(
  'IM console loads dynamically on /admin/p/im, redirects legacy ?section=attention, switches lazy tabs, and tears down cleanly on disable',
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

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cw-im-e2e-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const adminToken = 'im-e2e-admin-token'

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
      const imAsset = uiManifest.plugins.find((entry) => entry.id === 'builtin:im')
      assert.ok(imAsset?.entryUrl, 'builtin:im capability entryUrl present')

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

      // Legacy ?section=attention redirects cleanly to /admin/p/im.
      await page.goto(`${baseUrl}/admin?section=attention`)
      await page.locator('[data-cw-plugin-panel="builtin:im"]').waitFor()
      await page.waitForURL('**/admin/p/im')
      await page.locator('[data-cw-plugin-nav="builtin:im:im-network"]').waitFor()

      // Shared node-admin reachability badge renders inside the dynamically loaded plugin.
      await page.locator('[data-network-reachability]').waitFor()

      // Switch across lazy-loaded tabs.
      await page.getByRole('tab', { name: /托管房间与存储/ }).click()
      await page.getByText('可审计房间').waitFor()
      await page.getByRole('tab', { name: '中继健康与队列' }).click()
      await page.getByText('队列路由明细').waitFor()
      await page.getByRole('tab', { name: '注意力与房间策略' }).click()
      await page.getByText('参与的房间与注意力路由').waitFor()

      // Live disable tears down nav item, styles, active panel, and revokes capability path.
      const disableRes = await fetch(`${baseUrl}/api/admin/plugins/builtin%3Aim/disable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      assert.equal(disableRes.status, 200)
      await page.waitForFunction(
        () => !document.querySelector('[data-cw-plugin-nav="builtin:im:im-network"]'),
      )
      assert.equal(
        await page
          .locator('link[data-cw-plugin-id="builtin:im"], style[data-cw-plugin-id="builtin:im"]')
          .count(),
        0,
      )
      const revokedRes = await fetch(`${baseUrl}${imAsset.entryUrl}`)
      assert.equal(revokedRes.status, 404)

      await page.goto(`${baseUrl}/admin?section=attention`)
      await page.getByText(/IM 插件未启用或暂不可用/).waitFor()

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
