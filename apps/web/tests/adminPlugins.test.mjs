import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'
import { lookupEnglishByChinese } from './helpers/i18nTestCatalog.mjs'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('Admin Plugins page copy and IM disabled fallback have English catalog coverage', async () => {
  const page = await read('../src/admin/AdminPluginsPage.tsx')
  assert.match(page, /\/api\/admin\/plugins/)
  assert.match(page, /ConfirmDialog/)
  const registrySource = await read('../src/admin/settings/registry.ts')
  const navSource = await read('../src/admin/adminNavigation.ts')
  assert.doesNotMatch(navSource, /builtin:im/)
  assert.doesNotMatch(registrySource, /weixin:/)
  assert.doesNotMatch(registrySource, /telegram:/)
  assert.doesNotMatch(registrySource, /wecom:/)
  assert.doesNotMatch(registrySource, /web_search:/)
  assert.doesNotMatch(navSource, /group:\s*'web_search'/)
  for (const phrase of [
    '插件管理',
    '管理外围插件状态、依赖链与运行时启停',
    '运行时插件列表',
    '核心能力提供者',
    '运行失败',
    '已拒载',
    '核心受保护',
    '不可启用',
    '外部本地插件安全边界',
    '确认停用插件 {{name}}？',
    '搜索插件名称、ID 或描述',
    '停用将级联 {{count}} 个插件',
    '没有匹配的插件',
    '调整搜索词或状态筛选后重试。',
    '消息信道',
    '网络接入',
    '消息与协作',
    '领域工具',
    '其他扩展',
    '查看文档',
    '插件文档',
    '在浏览器中打开',
    '关闭文档',
    '暂时无法在应用内加载该插件的文档',
    'IM 插件未启用或暂不可用',
    '前往插件管理',
  ]) {
    assert.ok(lookupEnglishByChinese(phrase), `missing English locale entry: ${phrase}`)
  }
})

const webRequire = createRequire(new URL('../package.json', import.meta.url))
const deps = loadWebBrowserDeps({ needEsbuild: true })

test(
  'PluginsPage renders runtime plugins, shows cascade confirm modal, and disables via admin API',
  { skip: !deps, timeout: 30_000 },
  async () => {
    const repo = fileURLToPath(new URL('../../..', import.meta.url))
    const source = (path) => fileURLToPath(new URL(`../../../${path}`, import.meta.url))
    const bundle = await deps.build({
      stdin: {
        contents: `import { createRoot } from 'react-dom/client';
        import { PluginsPage } from './apps/web/src/admin/AdminPluginsPage.tsx';
        import { AdminLanguageProvider } from './apps/web/src/i18n/admin.tsx';
        createRoot(document.querySelector('main')).render(<AdminLanguageProvider><PluginsPage /></AdminLanguageProvider>);`,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'plugins.js',
      define: { 'import.meta.env.VITE_API_BASE_URL': '""', 'import.meta.env.DEV': 'false' },
      alias: {
        react: webRequire.resolve('react'),
        'react/jsx-runtime': webRequire.resolve('react/jsx-runtime'),
        'react-dom': webRequire.resolve('react-dom'),
        'react-dom/client': webRequire.resolve('react-dom/client'),
        '@coworker/ui/primitives': source('packages/ui/src/primitives/index.ts'),
        '@coworker/ui/patterns': source('packages/ui/src/patterns/index.ts'),
        '@coworker/ui/portal': source('packages/ui/src/hooks/portal.tsx'),
        '@coworker/ui/keyboard-composition': source(
          'packages/ui/src/hooks/keyboard-composition.ts',
        ),
      },
      write: false,
    })

    const browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
    try {
      const page = await browser.newPage({ locale: 'zh-CN' })
      page.setDefaultTimeout(4500)
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(error))

      let disabled = false
      const calls = []
      const docsRequests = []
      await page.route('http://plugins.test/**', async (route) => {
        const url = new URL(route.request().url())
        if (url.pathname === '/api/admin/plugins' && route.request().method() === 'GET') {
          await route.fulfill({
            json: {
              host_enabled: true,
              external_allowed: false,
              plugins: [
                {
                  id: 'builtin:im',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'IM 协议与联邦协作',
                  description: '提供本地 IM 节点通信',
                  category: 'im',
                  localizedDisplayName: {
                    'zh-CN': 'IM 协作网络',
                    en: 'IM Collaboration Network',
                  },
                  localizedDescription: {
                    'zh-CN': '提供本地 IM 节点通信与协作网络管理',
                    en: 'Provides local IM node messaging and collaboration network management',
                  },
                  docsUrl:
                    'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/im/README.md',
                  state: disabled ? 'disabled' : 'active',
                  enabled: !disabled,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: disabled ? [] : ['local:collab-sync'],
                  providesServices: ['coworker:im'],
                  definesExtensionPoints: [],
                },
                {
                  id: 'local:collab-sync',
                  version: '0.1.0',
                  trustTier: 'local',
                  displayName: 'Collab Sync',
                  state: disabled ? 'waiting_deps' : 'active',
                  enabled: true,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: ['builtin:im'],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:core-provider',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'CoWorker Core Services',
                  state: 'active',
                  enabled: true,
                  critical: true,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: ['core:tools'],
                  definesExtensionPoints: ['core:prompt.instructions'],
                },
                {
                  id: 'local:unsafe-docs',
                  version: '0.1.0',
                  trustTier: 'local',
                  displayName: 'Unsafe Docs',
                  description: 'Plugin with an unsafe docsUrl payload',
                  docsUrl: 'javascript:alert(1)',
                  state: 'active',
                  enabled: true,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'local:broken-v1',
                  version: '0.0.0',
                  trustTier: 'local',
                  displayName: 'local:broken-v1',
                  state: 'rejected',
                  enabled: false,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                  error: {
                    message: 'Unsupported plugin apiVersion: expected 2, got 1',
                    since: '2026-12-28T00:00:00.000Z',
                  },
                },
              ],
            },
          })
          return
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Aim/docs') {
          docsRequests.push(`${url.pathname}${url.search}`)
          await route.fulfill({
            json: {
              markdown:
                '# IM 文档\n\n插件文档正文，见 [指南](../docs/guide.md)。\n\n| 列 | 值 |\n| --- | --- |\n| 协议 | A2A |',
              language: url.searchParams.get('lang') === 'en' ? 'en' : 'zh',
              path: 'plugins/im/README.md',
            },
          })
          return
        }
        if (
          url.pathname === '/api/admin/plugins/builtin%3Aim/disable' &&
          route.request().method() === 'POST'
        ) {
          disabled = true
          calls.push(url.pathname)
          await route.fulfill({
            json: {
              plugin: { id: 'builtin:im', state: 'disabled', enabled: false },
              cascaded: ['local:collab-sync'],
            },
          })
          return
        }
        await route.fulfill({ contentType: 'text/html', body: '<main></main>' })
      })

      await page.goto('http://plugins.test/?section=plugins')
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js')).text,
      })

      await page.getByText('IM 协作网络').waitFor()
      await page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: '消息与协作', exact: true }) })
        .getByText('IM 协作网络')
        .waitFor()
      await page.getByText('提供本地 IM 节点通信与协作网络管理').waitFor()
      await page.getByText('核心能力提供者').waitFor()
      await page.getByText('核心受保护').waitFor()
      await page.getByText('已拒载').waitFor()
      await page.getByText('不可启用').waitFor()
      await page.getByText('已关闭（仅内置插件）').waitFor()
      const docsButton = page.getByRole('button', { name: '查看文档' })
      assert.equal(await docsButton.count(), 1)
      const unsafeCard = page.locator('[class*="_plugin-card_"]').filter({ hasText: 'Unsafe Docs' })
      assert.equal(await unsafeCard.getByRole('button', { name: '查看文档' }).count(), 0)

      await docsButton.click()
      const docsDialog = page.getByRole('dialog')
      await docsDialog.getByRole('heading', { name: 'IM 文档' }).waitFor()
      await docsDialog.getByText('插件文档正文，见').waitFor()
      await docsDialog.getByText('A2A').waitFor()
      await docsDialog.getByRole('button', { name: '在浏览器中打开' }).waitFor()
      assert.deepEqual(docsRequests, ['/api/admin/plugins/builtin%3Aim/docs?lang=zh'])
      await docsDialog.getByRole('button', { name: '关闭文档' }).click()
      await docsDialog.waitFor({ state: 'hidden' })

      // Click the first "停用" button (builtin:im) — should open cascade ConfirmDialog
      await page.getByRole('button', { name: '停用' }).first().click()
      await page.getByText('确认停用插件 IM 协作网络？').waitFor()
      await page.getByText('local:collab-sync').last().waitFor()

      await page.getByRole('button', { name: '确认停用' }).click()
      await page.getByText('已停用插件 builtin:im，并级联停用：local:collab-sync').waitFor()
      assert.deepEqual(calls, ['/api/admin/plugins/builtin%3Aim/disable'])

      // Persisted English language renders the localized English title/description/category/docs link.
      await page.evaluate(() => localStorage.setItem('coworker-language', 'en'))
      await page.goto('http://plugins.test/?section=plugins')
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js')).text,
      })
      await page.getByText('IM Collaboration Network').waitFor()
      await page
        .locator('section')
        .filter({
          has: page.getByRole('heading', { name: 'Messaging & collaboration', exact: true }),
        })
        .getByText('IM Collaboration Network')
        .waitFor()
      await page
        .getByText('Provides local IM node messaging and collaboration network management')
        .waitFor()
      await page.getByRole('button', { name: 'View documentation' }).click()
      const docsDialogEn = page.getByRole('dialog')
      await docsDialogEn.getByRole('heading', { name: 'IM 文档' }).waitFor()
      await docsDialogEn.getByRole('button', { name: 'Open in browser' }).waitFor()
      assert.equal(docsRequests.at(-1), '/api/admin/plugins/builtin%3Aim/docs?lang=en')
      assert.equal(await page.locator('a[href^="javascript:"]').count(), 0)
      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)

test(
  'Hub shell hides and restores plugin-owned navigation, channel tabs, and direct-URL fallbacks live',
  { skip: !deps, timeout: 45_000 },
  async () => {
    const { output } = await build({
      root: fileURLToPath(new URL('..', import.meta.url)),
      logLevel: 'silent',
      envFile: false,
      define: { 'import.meta.env.VITE_API_BASE_URL': '""' },
      build: { write: false },
    })
    const assets = new Map(
      output.map((item) => [item.fileName, item.type === 'chunk' ? item.code : item.source]),
    )
    const contentTypes = {
      html: 'text/html',
      js: 'text/javascript',
      css: 'text/css',
      png: 'image/png',
      svg: 'image/svg+xml',
    }
    const browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
    try {
      const page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1280, height: 860 },
      })
      page.setDefaultTimeout(5000)
      await page.addInitScript(() => localStorage.setItem('coworker-admin-token', 'fixture-token'))

      let imActive = true
      let weixinActive = true
      let telegramActive = true
      let wecomActive = true
      let openaiCompatActive = true
      let netRelayActive = true
      let netTunnelActive = true
      let webSearchActive = true
      const requestedPaths = []
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(error))

      await page.route('http://hub-plugins.test/**', async (route) => {
        const url = new URL(route.request().url())
        const assetPath =
          url.pathname === '/' || url.pathname === '/admin' || url.pathname.startsWith('/admin/')
            ? 'index.html'
            : url.pathname.slice(1)
        if (assets.has(assetPath)) {
          return route.fulfill({
            body: assets.get(assetPath),
            contentType: contentTypes[assetPath.split('.').at(-1)] ?? 'application/octet-stream',
          })
        }
        requestedPaths.push(url.pathname)
        if (url.pathname === '/api/admin/session/verify') {
          return route.fulfill({ json: { name: 'CoWorker', confirmation_name: 'CoWorker' } })
        }
        if (url.pathname === '/api/admin/bootstrap') {
          return route.fulfill({ json: { required: false } })
        }
        if (url.pathname === '/api/admin/identity') {
          return route.fulfill({ json: { name: '' } })
        }
        if (url.pathname === '/api/admin/overview') {
          return route.fulfill({ json: { status: { is_running: true }, counts: {}, memory: {} } })
        }
        if (url.pathname === '/api/admin/sprites') {
          return route.fulfill({ json: { sprites: [] } })
        }
        if (url.pathname === '/api/admin/config') {
          return route.fulfill({
            json: {
              config: {
                channel_access: {},
                weixin: { enabled: true },
                wecom: { bots: {} },
                telegram: { bots: {} },
                web_search: { strategy: 'auto', provider: 'ddgs' },
                api: {},
              },
              overrides: {},
              secret_status: {},
              effective_providers: [],
            },
          })
        }
        if (url.pathname === '/api/admin/plugins') {
          return route.fulfill({
            json: {
              host_enabled: true,
              external_allowed: false,
              plugins: [
                {
                  id: 'builtin:im',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'Coworker IM',
                  state: imActive ? 'active' : 'disabled',
                  enabled: imActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: ['builtin:im.runtime'],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:channel-weixin',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'Weixin Claw Channel',
                  state: weixinActive ? 'active' : 'disabled',
                  enabled: weixinActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: ['builtin:channel-weixin.manager'],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:channel-telegram',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'Telegram Channel',
                  state: telegramActive ? 'active' : 'disabled',
                  enabled: telegramActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:channel-wecom',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'WeCom Channel',
                  state: wecomActive ? 'active' : 'disabled',
                  enabled: wecomActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:channel-openai-compat',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'OpenAI-Compatible API',
                  state: openaiCompatActive ? 'active' : 'disabled',
                  enabled: openaiCompatActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:net-relay',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'Relay Client',
                  state: netRelayActive ? 'active' : 'disabled',
                  enabled: netRelayActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:net-tunnel',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'Tunnel',
                  state: netTunnelActive ? 'active' : 'disabled',
                  enabled: netTunnelActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: [],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
                {
                  id: 'builtin:tool-web-search',
                  version: '0.6.1',
                  trustTier: 'builtin',
                  displayName: 'Web Search Tools',
                  state: webSearchActive ? 'active' : 'disabled',
                  enabled: webSearchActive,
                  critical: false,
                  parentId: null,
                  children: [],
                  requires: ['core:tools'],
                  optionalRequires: [],
                  cascadeDependents: [],
                  providesServices: [],
                  definesExtensionPoints: [],
                },
              ],
            },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Aim/disable') {
          imActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:im', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Aim/enable') {
          imActive = true
          return route.fulfill({ json: { plugin: { id: 'builtin:im', state: 'active' } } })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Achannel-weixin/disable') {
          weixinActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:channel-weixin', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Achannel-telegram/disable') {
          telegramActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:channel-telegram', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Achannel-wecom/disable') {
          wecomActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:channel-wecom', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Achannel-openai-compat/disable') {
          openaiCompatActive = false
          return route.fulfill({
            json: {
              plugin: { id: 'builtin:channel-openai-compat', state: 'disabled' },
              cascaded: [],
            },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Anet-relay/disable') {
          netRelayActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:net-relay', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Anet-tunnel/disable') {
          netTunnelActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:net-tunnel', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Atool-web-search/disable') {
          webSearchActive = false
          return route.fulfill({
            json: { plugin: { id: 'builtin:tool-web-search', state: 'disabled' }, cascaded: [] },
          })
        }
        if (url.pathname === '/api/admin/plugins/builtin%3Atool-web-search/enable') {
          webSearchActive = true
          return route.fulfill({
            json: { plugin: { id: 'builtin:tool-web-search', state: 'active' } },
          })
        }
        return route.fulfill({ json: {} })
      })

      // 1. Dynamic plugins are absent from the mock fixture (no ui-manifest endpoint);
      // channels show core 信道访问规则 tab.
      await page.goto('http://hub-plugins.test/admin?section=overview')
      const sidebar = page.locator('[class*="_admin-sidebar_"]')
      await sidebar.getByText('生命总览', { exact: true }).waitFor()
      assert.equal(await sidebar.getByText('协作网络', { exact: true }).count(), 0)

      await page.goto('http://hub-plugins.test/admin?section=settings&group=channel_access')
      await page.getByRole('tab', { name: '信道访问规则' }).waitFor()

      // 2. Disable both plugins from ?section=plugins and verify live UI updates without reload.
      // Cards are grouped by category, so target each card instead of relying on list order.
      const disableFromCard = async (name) => {
        await page
          .locator('[class*="_plugin-card_"]')
          .filter({ hasText: name })
          .getByRole('button', { name: '停用' })
          .click()
      }
      await page.goto('http://hub-plugins.test/admin?section=plugins')
      await page.getByText('Coworker IM').waitFor()
      await disableFromCard('Coworker IM')
      await page.getByText('已停用插件 builtin:im').waitFor()

      await disableFromCard('Weixin Claw Channel')
      await page.getByText('已停用插件 builtin:channel-weixin').waitFor()

      await disableFromCard('Telegram Channel')
      await page.getByText('已停用插件 builtin:channel-telegram').waitFor()

      await disableFromCard('WeCom Channel')
      await page.getByText('已停用插件 builtin:channel-wecom').waitFor()

      await disableFromCard('OpenAI-Compatible API')
      await page.getByText('已停用插件 builtin:channel-openai-compat').waitFor()

      await disableFromCard('Relay Client')
      await page.getByText('已停用插件 builtin:net-relay').waitFor()

      await disableFromCard('Web Search Tools')
      await page.getByText('已停用插件 builtin:tool-web-search').waitFor()

      // Navigate back to Hub overview via back button (in-app navigation, no page reload)
      await page.locator('[class*="_admin-back-link_"]').click()
      await sidebar.getByText('生命总览', { exact: true }).waitFor()
      assert.equal(await sidebar.getByText('协作网络', { exact: true }).count(), 0)

      // Navigate to channels via Settings -> 消息信道: disabled channel tabs & cards are gone,
      // and dynamic plugin nav items (联网搜索 / Relay / Tunnel) are absent without ui-manifest.
      await page.goto('http://hub-plugins.test/admin?section=settings&group=channel_access')
      await page.getByRole('tab', { name: '信道访问规则' }).waitFor()
      assert.equal(await page.getByRole('tab', { name: '微信 Claw' }).count(), 0)
      assert.equal(await page.getByRole('tab', { name: 'Telegram' }).count(), 0)
      assert.equal(await page.getByRole('tab', { name: '企业微信' }).count(), 0)
      assert.equal(
        await page
          .locator('[class*="_channel-status-card_"]')
          .filter({ hasText: '微信 Claw' })
          .count(),
        0,
      )
      assert.equal(
        await page
          .locator('[class*="_admin-sidebar_"]')
          .getByText('联网搜索', { exact: true })
          .count(),
        0,
      )
      assert.equal(
        await page
          .locator('[class*="_admin-sidebar_"]')
          .getByText('远程访问', { exact: true })
          .count(),
        0,
      )

      // Core api settings no longer embed a hardcoded plugin notice; plugin-owned
      // settings panels disappear when their plugin is disabled.
      await page.goto('http://hub-plugins.test/admin?section=settings&group=api')
      assert.equal(await page.getByText(/兼容接口插件（OpenAI-Compatible API）已停用/).count(), 0)

      // Legacy ?section=relay renders the fallback without polling /api/admin/relay when no network plugin panel is mounted.
      requestedPaths.length = 0
      await page.goto('http://hub-plugins.test/admin?section=relay')
      await page.getByText(/远程访问插件当前已停用/).waitFor()
      assert.equal(requestedPaths.includes('/api/admin/relay'), false)

      // Direct URL to disabled IM, Weixin, Telegram, WeCom & Web Search pages renders clean fallback without hitting 404 endpoints.
      requestedPaths.length = 0
      await page.goto('http://hub-plugins.test/admin?section=attention')
      await page.getByText('IM 插件未启用或暂不可用').waitFor()
      assert.equal(requestedPaths.includes('/api/admin/im/node'), false)

      await page.goto('http://hub-plugins.test/admin?section=settings&group=weixin')
      await page.getByText(/该设置面板所属插件当前未启用或暂不可用/).waitFor()
      assert.equal(requestedPaths.includes('/api/admin/channels/weixin/management'), false)

      await page.goto('http://hub-plugins.test/admin?section=settings&group=telegram')
      await page.getByText(/该设置面板所属插件当前未启用或暂不可用/).waitFor()

      await page.goto('http://hub-plugins.test/admin?section=settings&group=wecom')
      await page.getByText(/该设置面板所属插件当前未启用或暂不可用/).waitFor()

      await page.goto('http://hub-plugins.test/admin?section=settings&group=web_search')
      await page.getByText(/该设置面板所属插件当前未启用或暂不可用/).waitFor()

      // 3. Re-enable builtin:im from plugins page without error.
      await page.getByRole('button', { name: '前往插件管理' }).click()
      await page.getByText('Coworker IM').waitFor()
      await page
        .locator('[class*="_plugin-card_"]')
        .filter({ hasText: 'Coworker IM' })
        .getByRole('button', { name: '启用' })
        .click()
      await page.getByText('已启用插件 builtin:im').waitFor()

      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)
