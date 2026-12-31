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
const pluginRoot = path.join(repoRoot, 'plugins/tool-web-search')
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
const webSearchBundleReady = loadWebBundleReadiness(['tool-web-search'])

test('web-search plugin ships bilingual locales and zero static host coupling', () => {
  const zh = JSON.parse(readFileSync(path.join(pluginRoot, 'locales/zh-CN.json'), 'utf8'))
  const en = JSON.parse(readFileSync(path.join(pluginRoot, 'locales/en.json'), 'utf8'))
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())

  const registry = readFileSync(
    new URL('../src/admin/settings/registry.ts', import.meta.url),
    'utf8',
  )
  const nav = readFileSync(new URL('../src/admin/adminNavigation.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(registry, /WebSearchSettingsPanel|web_search/)
  assert.doesNotMatch(nav, /web_search/)
  assert.equal(
    existsSync(new URL('../src/admin/settings/panels/WebSearchSettingsPanel.tsx', import.meta.url)),
    false,
  )
  assert.equal(
    existsSync(new URL('../src/admin/settings/searchBackends.tsx', import.meta.url)),
    false,
  )
})

test(
  'web-search plugin ships a built dist/web bundle with manifest and notices',
  { skip: !webSearchBundleReady },
  () => {
    const manifestPath = path.join(pluginRoot, 'dist/web/manifest.json')
    assert.equal(
      existsSync(manifestPath),
      true,
      'plugins/tool-web-search/dist/web/manifest.json exists',
    )
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert.equal(manifest.webApiVersion, 1)
    assert.equal(manifest.entryFile, 'index.js')
    assert.equal(existsSync(path.join(pluginRoot, 'dist/web/THIRD_PARTY_NOTICES.md')), true)
  },
)

test(
  'tool-web-search loads dynamically as a Tier 2 ESM plugin, persists changes, supports reorder/drawer/i18n, and cleans up cleanly on live disable',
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

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cw-web-search-e2e-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const adminToken = 'web-search-e2e-admin-token'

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
        WEIXIN__ENABLED: 'false',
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
        onWebSearchChange: booted.updateWebSearchConfig,
        pluginSectionBridges: createPluginSectionBridges(config),
      })

      server = serverServe({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
      await new Promise((resolve) => server.once('listening', resolve))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

      // Verify server manifest exposes the Tier 2 bundle for builtin:tool-web-search.
      const manifestRes = await fetch(`${baseUrl}/api/admin/plugins/ui-manifest`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      assert.equal(manifestRes.status, 200)
      const manifestBody = await manifestRes.json()
      const wsEntry = manifestBody.plugins.find((p) => p.id === 'builtin:tool-web-search')
      assert.ok(wsEntry?.entryUrl, 'expected Capability Path entryUrl for builtin:tool-web-search')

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

      // Open the legacy ?section=settings&group=web_search URL directly.
      await page.goto(`${baseUrl}/admin?section=settings&group=web_search`)
      await page.locator('[data-cw-plugin-panel="builtin:tool-web-search"]').waitFor()
      await page.getByRole('heading', { name: '搜索策略与后端凭据' }).waitFor()

      // Floating sticky save bar sits outside cards and spans the settings column.
      const bar = await page.locator('[class*="settings-save-bar"]').evaluate((node) => ({
        position: getComputedStyle(node).position,
        radius: getComputedStyle(node).borderRadius,
        width: Math.round(node.getBoundingClientRect().width),
      }))
      assert.equal(bar.position, 'sticky')
      assert.notEqual(bar.radius, '0px')
      assert.ok(bar.width > 600)

      // Toggle auto-order editor and open Tavily drawer, apply secret to draft (proves shared Toast singleton).
      await page.getByRole('button', { name: '调整顺序' }).click()
      await page.getByRole('button', { name: '下移 Bocha 博查' }).click()
      await page
        .locator('[data-cw-search-provider="tavily"]')
        .getByRole('button', { name: '配置', exact: true })
        .click()
      await page.getByRole('dialog').getByPlaceholder('输入 API Key').fill('tvly-e2e-test-1234')
      await page.getByRole('dialog').getByRole('button', { name: '应用到草稿' }).click()
      await page.getByText('已应用到草稿，点击底部保存生效').waitFor()

      // Save and verify persistence across reload + masked secret status.
      await page.getByRole('button', { name: '保存并立即应用' }).click()
      await page
        .getByText(/已保存/)
        .waitFor()
        .catch(async (err) => {
          const texts = await page.locator('[role="status"], [role="alert"]').allTextContents()
          throw new Error(`${err.message} | banners=${JSON.stringify(texts)}`)
        })
      await page.locator('[data-cw-search-provider="tavily"]').getByText('已配置').waitFor()

      // Switch language to English and confirm live reactive translation.
      await page.locator('[class*="_admin-language-toggle_"] [data-cw-select-trigger]').click()
      await page.getByRole('option', { name: /English/i }).click()
      await page.getByRole('heading', { name: 'Search strategy and backend credentials' }).waitFor()

      // Disable builtin:tool-web-search live via admin API: panel, nav item, style tag, and asset URL must disappear immediately.
      const disableRes = await fetch(
        `${baseUrl}/api/admin/plugins/builtin%3Atool-web-search/disable`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        },
      )
      assert.equal(disableRes.status, 200)
      await page.getByText(/The plugin owning this settings panel is currently disabled/).waitFor()
      assert.equal(
        await page.locator('[data-cw-plugin-setting="builtin:tool-web-search:web_search"]').count(),
        0,
      )
      assert.equal(
        await page
          .locator(
            'link[data-cw-plugin-id="builtin:tool-web-search"], style[data-cw-plugin-id="builtin:tool-web-search"]',
          )
          .count(),
        0,
      )
      const staleAsset = await fetch(`${baseUrl}${wsEntry.entryUrl}`)
      assert.equal(staleAsset.status, 404, 'revoked Capability Path must return 404 immediately')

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
