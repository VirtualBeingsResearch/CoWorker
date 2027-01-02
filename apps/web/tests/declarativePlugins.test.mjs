import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'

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

test(
  'Tier 1 declarative engine mounts four built-in plugins with zero plugin TSX, supports hot reload, 422 draft retention, channelMeta, search, and live disable cleanup',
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

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cw-declarative-e2e-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const adminToken = 'declarative-e2e-admin-token'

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
        PLUGINS__ENABLED: 'builtin:service-host',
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

      // Seed one OpenAI channel traffic entry so Audit verifies channelMeta resolution.
      booted.trafficStore.record({
        direction: 'inbound',
        status: 'received',
        channel: 'openai',
        participant_id: 'openai:default',
        actor: 'main',
        source: 'openai',
      })

      await new Promise((resolve) => {
        server = serverServe({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, resolve)
      })
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object')
      const baseUrl = `http://127.0.0.1:${addr.port}`

      // Verify manifest exposes all 4 Tier 1 plugins with zero client bundles.
      const manifestRes = await fetch(`${baseUrl}/api/admin/plugins/ui-manifest`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      assert.equal(manifestRes.status, 200)
      const manifest = await manifestRes.json()
      const byId = new Map(manifest.plugins.map((entry) => [entry.id, entry]))
      for (const id of [
        'builtin:tool-browser',
        'builtin:tool-code-exec',
        'builtin:net-tailscale',
        'builtin:channel-openai-compat',
      ]) {
        const entry = byId.get(id)
        assert.ok(entry, `missing Tier 1 manifest entry for ${id}`)
        assert.equal(entry.entryUrl, null, `${id} should be Tier 1 with no ESM bundle`)
        assert.ok(entry.declarativeConfig, `${id} should declare declarativeConfig`)
      }
      assert.equal(byId.get('builtin:channel-openai-compat').channelMeta?.channelId, 'openai')

      browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
      const page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1280, height: 860 },
      })
      page.setDefaultTimeout(6000)
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(error))
      await page.addInitScript(
        (token) => localStorage.setItem('coworker-admin-token', token),
        adminToken,
      )

      // 1. PluginsPage displays Tier 1 + admin tags for all 4 plugins.
      await page.goto(`${baseUrl}/admin?section=plugins`)
      for (const id of [
        'builtin:tool-browser',
        'builtin:tool-code-exec',
        'builtin:net-tailscale',
        'builtin:channel-openai-compat',
      ]) {
        const card = page.locator('[class*="_plugin-card_"]').filter({ hasText: id })
        await card.waitFor()
        await card.getByText('Tier 1 声明式').waitFor()
        await card.getByText('admin', { exact: true }).waitFor()
      }

      // 2. Navigate via sidebar search to codeHardTimeout and verify declarative panel renders.
      await page.goto(`${baseUrl}/admin?section=settings&group=i18n`)
      const searchBox = page.locator('[class*="_settings-sidebar-search_"] input')
      await searchBox.fill('codeHardTimeout')
      await page
        .locator('[class*="_settings-sidebar-field-link_"]')
        .filter({ hasText: '代码执行硬超时' })
        .click()
      await page.locator('[data-cw-schema-field="codeHardTimeout"]').waitFor()

      // 3. Clear search, navigate to the OpenAI-compatible declarative panel via
      //    the channel workbench tab (Tier 1 `settingsGroup: 'channels'` mounts
      //    into the message-channel workspace, not the settings sidebar), save a
      //    valid hot update, and verify the override strip.
      await searchBox.fill('')
      await page.goto(`${baseUrl}/admin?section=settings&group=channel_access`)
      await page.getByRole('tab', { name: 'OpenAI 兼容接口' }).click()
      await page.locator('[data-cw-declarative-settings="builtin:channel-openai-compat"]').waitFor()
      const timeoutRow = page.locator('[data-cw-schema-field="timeoutSeconds"]')
      await timeoutRow.waitFor()
      const timeoutInput = timeoutRow.locator('input[type="number"]')
      await timeoutInput.fill('95')
      await page.getByRole('button', { name: '保存', exact: true }).click()
      await page.getByText(/已保存，.*项修改已立即生效/).waitFor()
      await page.locator('[data-cw-settings-overrides]').waitFor()
      await page
        .locator('[data-cw-settings-overrides]')
        .getByText('OpenAI 兼容请求超时（秒）')
        .waitFor()

      // 4a. Client-side validation rejects out-of-range values without sending PATCH and preserves draft.
      let patchCountDuringInvalid = 0
      const countInvalidPatch = async (route) => {
        if (route.request().method() === 'PATCH') patchCountDuringInvalid += 1
        await route.continue()
      }
      await page.route('**/api/admin/config', countInvalidPatch)
      await timeoutInput.fill('-5')
      await page.getByRole('button', { name: '保存', exact: true }).click()
      await page.getByText(/不能小于 1/).waitFor()
      assert.equal(await timeoutInput.inputValue(), '-5')
      assert.equal(patchCountDuringInvalid, 0)
      await page.unroute('**/api/admin/config', countInvalidPatch)

      // 4b. Server HTTP 422 validation failure displays server error and preserves draft.
      const reject422 = async (route) => {
        if (route.request().method() === 'PATCH') {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({ detail: 'Server rejected timeout 120' }),
          })
          return
        }
        await route.continue()
      }
      await page.route('**/api/admin/config', reject422)
      await timeoutInput.fill('120')
      await page.getByRole('button', { name: '保存', exact: true }).click()
      await page.getByText('Server rejected timeout 120').waitFor()
      assert.equal(await timeoutInput.inputValue(), '120')
      await page.unroute('**/api/admin/config', reject422)

      // Discard invalid draft so we can navigate without dirty-guard prompt.
      await page.getByRole('button', { name: '放弃修改' }).click()
      assert.equal(await timeoutInput.inputValue(), '95')

      // 4c. Saving a tool-code-exec plugin_config field hot-applies immediately.
      await page.locator('[data-cw-plugin-setting="builtin:tool-code-exec:tool-code-exec"]').click()
      const codeTimeoutInput = page.locator(
        '[data-cw-schema-field="codeHardTimeout"] input[type="number"]',
      )
      await codeTimeoutInput.fill('120')
      await page.getByRole('button', { name: '保存', exact: true }).click()
      await page.getByText(/已保存，.*项修改已立即生效/).waitFor()
      const codeConfigAfterSave = await fetch(`${baseUrl}/api/admin/config`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }).then((r) => r.json())
      assert.equal(
        codeConfigAfterSave.config.plugins.config['builtin:tool-code-exec'].codeHardTimeout,
        120,
      )

      // 5. Audit traffic panel resolves channelMeta ('openai' -> 'OpenAI 兼容 API') and searches by localized label.
      await page.goto(`${baseUrl}/admin?section=audit`)
      await page.getByRole('tab', { name: /消息流量|流量/ }).click()
      await page.getByRole('searchbox', { name: /搜索信道/ }).fill('OpenAI 兼容')
      await page
        .locator('[class*="_hub-traffic-row_"]')
        .filter({ hasText: 'OpenAI 兼容 API' })
        .first()
        .waitFor()

      // 5b. A plugin with BOTH declarativeConfig and a Tier 2 client bundle (service-host)
      // must keep both locale bundles registered under the same namespace, render
      // declared defaults, and save only changed fields through the real server.
      assert.ok(
        byId.get('builtin:service-host')?.entryUrl,
        'service-host should ship a client bundle',
      )
      assert.ok(byId.get('builtin:service-host')?.declarativeConfig)
      await page.goto(`${baseUrl}/admin?section=settings&group=service-host-config`)
      await page.locator('[data-cw-declarative-settings="builtin:service-host"]').waitFor()
      assert.equal(await page.getByText('service_host.settings.title').count(), 0)
      await page.getByRole('link', { name: '服务管理', exact: true }).first().waitFor()
      await page.getByRole('link', { name: '托管参数配置', exact: true }).first().waitFor()

      const fieldRow = (key) => page.locator(`[data-cw-schema-field="${key}"]`)
      assert.equal(
        await fieldRow('enableLocalhostSubdomains').locator('input[role="switch"]').isChecked(),
        true,
      )
      assert.equal(
        await fieldRow('allowSubpathFallback').locator('input[role="switch"]').isChecked(),
        true,
      )
      assert.equal(
        await fieldRow('allowPublicExposure').locator('input[role="switch"]').isChecked(),
        false,
      )
      assert.equal(
        await fieldRow('defaultAccess').locator('input[role="combobox"]').inputValue(),
        '通信令牌',
      )
      assert.equal(
        await fieldRow('portRangeStart').locator('input[type="number"]').inputValue(),
        '19100',
      )
      assert.equal(
        await fieldRow('portRangeEnd').locator('input[type="number"]').inputValue(),
        '19999',
      )
      assert.equal(await page.getByText('暂无条目').count(), 0)
      // Compact controls share one fixed width and right edge (like core settings rows).
      const controlBoxes = await page
        .locator(
          '[data-cw-schema-field="portRangeStart"] input, [data-cw-schema-field="portRangeEnd"] input, [data-cw-schema-field="defaultAccess"] [data-cw-select]',
        )
        .evaluateAll((els) =>
          els.map((el) => {
            const r = el.getBoundingClientRect()
            return { width: Math.round(r.width), right: Math.round(r.right) }
          }),
        )
      assert.equal(controlBoxes.length, 3)
      assert.ok(
        controlBoxes.every((b) => b.width === controlBoxes[0].width),
        JSON.stringify(controlBoxes),
      )
      assert.ok(
        controlBoxes.every((b) => Math.abs(b.right - controlBoxes[0].right) <= 1),
        JSON.stringify(controlBoxes),
      )
      const switchBox = await fieldRow('enableLocalhostSubdomains')
        .locator('input[role="switch"]')
        .evaluate((el) => el.parentElement.getBoundingClientRect().right)
      assert.ok(Math.abs(Math.round(switchBox) - controlBoxes[0].right) <= 1)
      // Default values are shown explicitly in the field meta row.
      assert.equal(await page.getByText('默认值：20', { exact: true }).count(), 1)
      // Only the three card headers carry the hot-reload badge, not each field row.
      assert.equal(await page.locator('[data-cw-schema-form] [data-cw-tone="success"]').count(), 3)

      const saveButton = page.getByRole('button', { name: '保存', exact: true })
      assert.equal(await saveButton.isDisabled(), true)
      await fieldRow('maxServices').locator('input[type="number"]').fill('25')
      assert.equal(await saveButton.isEnabled(), true)
      await saveButton.click()
      await page.getByText(/已保存，.*项修改已立即生效/).waitFor()

      const configAfterSave = await fetch(`${baseUrl}/api/admin/config`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }).then((r) => r.json())
      assert.deepEqual(configAfterSave.config.plugins.config['builtin:service-host'], {
        maxServices: 25,
      })

      await page.goto(`${baseUrl}/admin?section=settings&group=service-host`)
      await page.locator('[data-cw-plugin-panel="builtin:service-host"]').waitFor()
      await page.getByRole('button', { name: '托管配置' }).click()
      await page.locator('[data-cw-declarative-settings="builtin:service-host"]').waitFor()
      assert.equal(await fieldRow('maxServices').locator('input[type="number"]').inputValue(), '25')

      // 6. Disable builtin:tool-code-exec and builtin:channel-openai-compat -> sidebar & search vanish live.
      await page.goto(`${baseUrl}/admin?section=plugins`)
      for (const id of ['builtin:tool-code-exec', 'builtin:channel-openai-compat']) {
        await page
          .locator('[class*="_plugin-card_"]')
          .filter({ hasText: id })
          .getByRole('button', { name: '停用' })
          .click()
        await page.getByText(`已停用插件 ${id}`).waitFor()
      }

      // The Tier 1 channel no longer has a settings-sidebar entry at all: its
      // workbench tab disappears with the plugin.
      await page.goto(`${baseUrl}/admin?section=settings&group=channel_access`)
      assert.equal(await page.getByRole('tab', { name: 'OpenAI 兼容接口' }).count(), 0)
      await page.goto(`${baseUrl}/admin?section=settings&group=i18n`)
      await page.locator('[data-cw-plugin-setting="builtin:tool-browser:tool-browser"]').waitFor()
      assert.equal(
        await page
          .locator('[data-cw-plugin-setting="builtin:tool-code-exec:tool-code-exec"]')
          .count(),
        0,
      )
      const searchAfter = page.locator('[class*="_settings-sidebar-search_"] input')
      await searchAfter.fill('codeHardTimeout')
      assert.equal(
        await page
          .locator('[class*="_settings-sidebar-field-link_"]')
          .filter({ hasText: '代码执行硬超时' })
          .count(),
        0,
      )
      await searchAfter.fill('timeoutSeconds')
      assert.equal(
        await page
          .locator('[class*="_settings-sidebar-field-link_"]')
          .filter({ hasText: 'OpenAI 兼容请求超时' })
          .count(),
        0,
      )

      // Core api settings stay clean without plugin-owned fields leaking into "其他设置".
      await page.goto(`${baseUrl}/admin?section=settings&group=api`)
      assert.equal(await page.locator('#setting-compat_timeout_seconds').count(), 0)
      assert.equal(await page.locator('#setting-compat_tool_result_fold_chars').count(), 0)

      assert.deepEqual(pageErrors, [])
    } finally {
      await browser?.close()
      if (server) await new Promise((resolve) => server.close(resolve))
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

test(
  'PluginsPage surfaces load_failed state for broken Tier 2 bundles and triggers reload retry',
  { skip: !e2eReady, timeout: 45_000 },
  async () => {
    const { loadConfig, flushLogging, resetLogging } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/core/dist/index.js')).href
    )
    const { createRuntimeFromConfig } = await import(pathToFileURL(serverCliDist).href)
    const { createApp } = await import(pathToFileURL(serverAppDist).href)
    const { WebUiRegistry } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/server/dist/plugins/webUiRegistry.js')).href
    )

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cw-plugins-retry-'))
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    const adminToken = 'retry-e2e-admin-token'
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
        pluginDispatchers: booted.pluginDispatchers,
        adminToken,
        staticDir: publicDir,
        pluginHost: booted.pluginHost,
        webUiRegistry,
      })

      await new Promise((resolve) => {
        server = serverServe({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, resolve)
      })
      const addr = server.address()
      const baseUrl = `http://127.0.0.1:${addr.port}`

      browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
      const page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1280, height: 860 },
      })
      page.setDefaultTimeout(6000)
      await page.addInitScript(
        (token) => localStorage.setItem('coworker-admin-token', token),
        adminToken,
      )

      let bundleRequests = 0
      await page.route('**/api/admin/plugins/ui-manifest', async (route) => {
        const res = await route.fetch()
        const json = await res.json()
        json.plugins.push({
          id: 'builtin:tool-browser',
          contributionId: 'broken-tier2',
          version: '0.6.1',
          trustTier: 'builtin',
          displayName: 'Browser Automation Tools',
          surface: 'admin',
          principals: ['admin'],
          rev: 'rev-broken',
          entryUrl: `${baseUrl}/api/fake-broken-bundle.js`,
          cssUrls: [],
        })
        await route.fulfill({ json })
      })
      await page.route('**/api/fake-broken-bundle.js*', async (route) => {
        bundleRequests += 1
        await route.fulfill({
          status: 500,
          contentType: 'application/javascript',
          body: 'throw new Error("boom")',
        })
      })

      await page.goto(`${baseUrl}/admin?section=plugins`)
      const card = page
        .locator('[class*="_plugin-card_"]')
        .filter({ hasText: 'builtin:tool-browser' })
      await card.getByText('前端加载失败').waitFor()
      const initialRequests = bundleRequests
      assert.ok(initialRequests >= 1)
      await card.getByRole('button', { name: '重试加载' }).click()
      const deadline = Date.now() + 5000
      while (bundleRequests <= initialRequests && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(
        bundleRequests > initialRequests,
        'retry button should re-request the failed bundle',
      )
    } finally {
      await browser?.close()
      if (server) await new Promise((resolve) => server.close(resolve))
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
