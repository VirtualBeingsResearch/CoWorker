import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'
import { ENGLISH_PHRASES } from '../src/i18n/catalog.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('Admin Plugins page copy and IM disabled fallback have English catalog coverage', async () => {
  const page = await read('../src/admin/AdminPluginsPage.tsx')
  const roomsPage = await read('../src/admin/attention/AttentionRoomsPage.tsx')
  assert.match(page, /\/api\/admin\/plugins/)
  assert.match(page, /ConfirmDialog/)
  assert.match(roomsPage, /sectionHref\('plugins'\)/)
  for (const phrase of [
    '插件管理',
    '管理外围插件状态、依赖链与运行时启停',
    '运行时插件列表',
    '外部本地插件安全边界',
    '确认停用插件 {{name}}？',
    'IM 插件未启用或暂不可用',
    '前往插件管理',
  ]) {
    assert.ok(Object.hasOwn(ENGLISH_PHRASES, phrase), `missing English catalog entry: ${phrase}`)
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
                  version: '0.6.0',
                  trustTier: 'builtin',
                  displayName: 'IM 协议与联邦协作',
                  description: '提供本地 IM 节点通信',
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
              ],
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

      await page.getByText('IM 协议与联邦协作').waitFor()
      await page.getByText('已关闭（仅内置插件）').waitFor()

      // Click the first "停用" button (builtin:im) — should open cascade ConfirmDialog
      await page.getByRole('button', { name: '停用' }).first().click()
      await page.getByText('确认停用插件 IM 协议与联邦协作？').waitFor()
      await page.getByText('local:collab-sync').last().waitFor()

      await page.getByRole('button', { name: '确认停用' }).click()
      await page.getByText('已停用插件 builtin:im，并级联停用：local:collab-sync').waitFor()
      assert.deepEqual(calls, ['/api/admin/plugins/builtin%3Aim/disable'])
      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)
