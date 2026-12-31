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
const channelBundleReady = loadWebBundleReadiness([
  'channel-weixin',
  'channel-telegram',
  'channel-wecom',
])

test('channel plugins ship bilingual locales and zero static host coupling', () => {
  for (const slug of ['channel-weixin', 'channel-telegram', 'channel-wecom']) {
    const root = path.join(repoRoot, 'plugins', slug)
    const zh = JSON.parse(readFileSync(path.join(root, 'locales/zh-CN.json'), 'utf8'))
    const en = JSON.parse(readFileSync(path.join(root, 'locales/en.json'), 'utf8'))
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), slug)
  }

  const registry = readFileSync(
    new URL('../src/admin/settings/registry.ts', import.meta.url),
    'utf8',
  )
  const runtime = readFileSync(new URL('../src/admin/pluginRuntime.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(registry, /Weixin|Telegram|WeCom|weixin|telegram|wecom/)
  assert.doesNotMatch(
    runtime,
    /WEIXIN_PLUGIN_ID|CHANNEL_TELEGRAM_PLUGIN_ID|CHANNEL_WECOM_PLUGIN_ID|OPENAI_COMPAT_PLUGIN_ID/,
  )
})

test(
  'channel plugins ship built dist/web bundles with manifest and notices',
  { skip: !channelBundleReady },
  () => {
    for (const slug of ['channel-weixin', 'channel-telegram', 'channel-wecom']) {
      const root = path.join(repoRoot, 'plugins', slug)
      const manifest = JSON.parse(readFileSync(path.join(root, 'dist/web/manifest.json'), 'utf8'))
      assert.equal(manifest.webApiVersion, 1, slug)
      assert.equal(manifest.entryFile, 'index.js', slug)
      assert.equal(existsSync(path.join(root, 'dist/web/THIRD_PARTY_NOTICES.md')), true, slug)
    }
  },
)

test(
  'weixin, telegram, and wecom mount dynamic channel tabs, summary cards, and bootstrap steps, and tear down cleanly on live disable',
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

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cw-channels-e2e-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    // `WEIXIN__*` reaches the inherited config from the process environment.
    const prevWeixinEnabled = process.env['WEIXIN__ENABLED']
    process.env['WEIXIN__ENABLED'] = 'false'
    const adminToken = 'channels-e2e-admin-token'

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
        pluginSectionBridges: createPluginSectionBridges(config),
      })

      server = serverServe({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
      await new Promise((resolve) => server.once('listening', resolve))
      const baseUrl = `http://127.0.0.1:${server.address().port}`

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

      await page.goto(`${baseUrl}/admin?section=settings&group=channel_access`)
      await page.locator('[data-cw-channel-card="wecom"]').waitFor()
      await page.locator('[data-cw-channel-card="weixin"]').waitFor()
      await page.locator('[data-cw-channel-card="telegram"]').waitFor()

      // Switch to Telegram tab and open Create Bot Drawer.
      await page.getByRole('tab', { name: 'Telegram' }).click()
      await page.locator('[data-cw-plugin-panel="builtin:channel-telegram"]').waitFor()
      await page.getByRole('button', { name: '添加 Bot 实例' }).click()
      await page.getByRole('dialog').getByLabel('Telegram instance_id').waitFor()
      await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()

      // Switch to WeCom tab and verify dynamic panel loads cleanly.
      await page.getByRole('tab', { name: '企业微信' }).click()
      await page.locator('[data-cw-plugin-panel="builtin:channel-wecom"]').waitFor()
      await page.getByText('长连接说明').waitFor()

      // Switch to Weixin tab and verify QR panel loads cleanly.
      await page.getByRole('tab', { name: '微信 Claw' }).click()
      await page.locator('[data-cw-plugin-panel="builtin:channel-weixin"]').waitFor()
      await page.getByText('微信 Claw 已停用').waitFor()

      // Live disable Weixin -> tab, card, style tags, and panel disappear immediately without reload.
      const disableWeixin = await fetch(
        `${baseUrl}/api/admin/plugins/builtin%3Achannel-weixin/disable`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        },
      )
      assert.equal(disableWeixin.status, 200)
      await page.getByText(/该设置面板所属插件当前未启用或暂不可用/).waitFor()
      assert.equal(await page.getByRole('tab', { name: '微信 Claw' }).count(), 0)
      assert.equal(
        await page
          .locator(
            'link[data-cw-plugin-id="builtin:channel-weixin"], style[data-cw-plugin-id="builtin:channel-weixin"]',
          )
          .count(),
        0,
      )

      // Disable Telegram & WeCom and confirm channel_access retains only core desktop card.
      for (const id of ['builtin:channel-telegram', 'builtin:channel-wecom']) {
        const res = await fetch(`${baseUrl}/api/admin/plugins/${encodeURIComponent(id)}/disable`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
        assert.equal(res.status, 200)
      }
      await page.goto(`${baseUrl}/admin?section=settings&group=channel_access`)
      await page.getByRole('tab', { name: '信道访问规则' }).waitFor()
      // The plugin tabs/cards go, but the workbench still shows real status
      // cards for the remaining registered channels (openai/stream/im).
      await page.waitForFunction(
        () => {
          const ids = [...document.querySelectorAll('[data-cw-channel-card]')].map((el) =>
            el.getAttribute('data-cw-channel-card'),
          )
          return ids.length === 3 && ['openai', 'stream', 'im'].every((id) => ids.includes(id))
        },
        undefined,
        { polling: 250 },
      )
      assert.equal(await page.locator('[data-cw-channel-card="stream"]').count(), 1)
      assert.equal(await page.locator('[data-cw-channel-card="im"]').count(), 1)
      assert.equal(await page.locator('[data-cw-channel-card="openai"]').count(), 1)
      assert.equal(await page.getByRole('tab', { name: 'Telegram' }).count(), 0)
      assert.equal(await page.getByRole('tab', { name: '企业微信' }).count(), 0)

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
      if (prevWeixinEnabled === undefined) delete process.env['WEIXIN__ENABLED']
      else process.env['WEIXIN__ENABLED'] = prevWeixinEnabled
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  },
)
