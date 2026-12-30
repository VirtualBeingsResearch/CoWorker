import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'
import {
  createSettingsRow,
  loadSettingsDraft,
  loadSettingsGroup,
  settingsRowKey,
} from '../src/admin/settings/settingsRowIdentity.ts'

const capability = (model) => ({ model, tools: false, vision: false, video: false })
const provider = (name, models) => ({
  name,
  type: 'openai',
  model_capabilities: models.map(capability),
})
const price = (provider, model) => ({
  provider,
  model,
  currency: 'USD',
  input_per_million: 1,
  output_per_million: 2,
})
const config = {
  llm: {
    max_tokens: 1024,
    managed_providers: [provider('alpha', ['first', 'second']), provider('beta', ['second'])],
    model_prices: [price('alpha', 'first'), price('alpha', 'second')],
  },
  agent: { agent_options: { max_parallel: 2 } },
}

test('config drafts keep distinct UI identities through edits and reordered server rows without changing serialized data', () => {
  const draft = loadSettingsDraft(config)
  assert.deepEqual(JSON.parse(JSON.stringify(draft)), config)
  const [first, second] = draft.llm.managed_providers[0].model_capabilities
  const renamed = { ...second, model: 'renamed' }
  assert.equal(settingsRowKey(renamed), settingsRowKey(second))
  const blanks = [createSettingsRow(capability('')), createSettingsRow(capability(''))]
  assert.notEqual(settingsRowKey(blanks[0]), settingsRowKey(blanks[1]))
  draft.llm.managed_providers[0].model_capabilities = [first, renamed]
  const refreshed = loadSettingsGroup(
    'llm',
    {
      managed_providers: [provider('beta', ['second']), provider('alpha', ['renamed', 'first'])],
      model_prices: [...config.llm.model_prices].reverse(),
    },
    draft.llm,
  )
  assert.equal(
    settingsRowKey(refreshed.managed_providers[1]),
    settingsRowKey(draft.llm.managed_providers[0]),
  )
  assert.deepEqual(
    refreshed.managed_providers[1].model_capabilities.map(settingsRowKey),
    [second, first].map(settingsRowKey),
  )
  assert.deepEqual(
    refreshed.model_prices.map(settingsRowKey),
    draft.llm.model_prices.map(settingsRowKey).reverse(),
  )
})

const webRequire = createRequire(new URL('../package.json', import.meta.url))
const deps = loadWebBrowserDeps({ needEsbuild: true })

test(
  'settings preserve focused row DOM through edits, earlier row removal, and post-save reload',
  { skip: !deps, timeout: 30_000 },
  async () => {
    const repo = fileURLToPath(new URL('../../..', import.meta.url))
    const source = (path) => fileURLToPath(new URL(`../../../${path}`, import.meta.url))
    const bundle = await deps.build({
      stdin: {
        contents: `import { createRoot } from 'react-dom/client';
        import { Settings } from './apps/web/src/admin/AdminSettingsPage.tsx';
        import { AdminLanguageProvider } from './apps/web/src/i18n/admin.tsx';
        import { ConfirmProvider } from './packages/ui/src/patterns/ConfirmProvider.tsx';
        import { ToastProvider } from './packages/ui/src/primitives/Toast.tsx';
        createRoot(document.querySelector('main')).render(<AdminLanguageProvider><ToastProvider><ConfirmProvider defaults={{ cancelLabel: '取消', confirmLabel: '确认' }}><Settings /></ConfirmProvider></ToastProvider></AdminLanguageProvider>);`,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'settings.js',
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
      let saved
      const refreshed = structuredClone(config)
      await page.route('http://settings.test/**', async (route) => {
        if (new URL(route.request().url()).pathname === '/api/admin/config') {
          if (route.request().method() === 'PATCH') {
            saved = route.request().postDataJSON()
            refreshed.llm = { ...refreshed.llm, ...saved.changes.llm }
            refreshed.llm.managed_providers = [...refreshed.llm.managed_providers].reverse()
            await route.fulfill({ json: {} })
          } else {
            await route.fulfill({ json: { config: refreshed, secret_status: {} } })
          }
        } else {
          await route.fulfill({ contentType: 'text/html', body: '<main></main>' })
        }
      })
      await page.goto('http://settings.test/?section=settings&group=llm')
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js')).text,
      })
      // Provider connections edit inside a drawer against an isolated draft.
      await page
        .locator('[class*="provider-summary"]')
        .first()
        .getByRole('button', { name: '编辑' })
        .click()
      const models = page.locator('[class*="provider-drawer-form"]').getByPlaceholder('model-id')
      const targeted = await models
        .nth(1)
        .elementHandle()
        .catch(async (error) => {
          throw new Error(
            `Settings failed to render: ${pageErrors.map(String).join(', ')}; ${await page.locator('main').textContent()}`,
            { cause: error },
          )
        })
      await targeted.evaluate((input) => {
        input.focus()
      })
      await page.keyboard.press('End')
      await page.keyboard.type('-edited')
      assert.equal(await targeted.evaluate((input) => input.value), 'second-edited')
      const removeEarlier = page
        .locator(
          '[class*="provider-drawer-form"] [class*="provider-model-list"] [class*="danger-icon"]',
        )
        .first()
      await removeEarlier.evaluate((button) => button.click())
      assert.equal(await targeted.evaluate((input) => input === document.activeElement), true)
      await page.getByRole('button', { name: '应用到草稿' }).click()

      const prices = page.locator('[class*="provider-price-list"]').getByPlaceholder('gpt-5.2')
      const secondPrice = await prices.nth(1).elementHandle()
      await secondPrice.evaluate((input) => input.focus())
      await page.keyboard.press('End')
      await page.keyboard.type('-priced')
      await page
        .locator('[class*="provider-price-remove"]')
        .first()
        .evaluate((button) => button.click())
      assert.equal(await secondPrice.evaluate((input) => input === document.activeElement), true)
      // Re-open the drawer so a capability input holds focus across the save.
      await page
        .locator('[class*="provider-summary"]')
        .first()
        .getByRole('button', { name: '编辑' })
        .click()
      const retained = page.locator('[class*="provider-drawer-form"]').getByPlaceholder('model-id')
      const focused = await retained.first().elementHandle()
      await focused.evaluate((input) => input.focus())
      const save = page.getByRole('button', { name: '保存覆盖' })
      await save.evaluate((button) => button.click())
      await page.waitForFunction(() =>
        (document.querySelectorAll('[class*="provider-summary"]')[1]?.textContent || '').includes(
          'alpha',
        ),
      )
      assert.equal(await focused.evaluate((input) => input === document.activeElement), true)
      assert.equal(await focused.evaluate((input) => input.value), 'second-edited')
      await page.getByRole('button', { name: '取消' }).click()
      assert.deepEqual(saved, {
        changes: {
          llm: {
            managed_providers: [provider('alpha', ['second-edited']), provider('beta', ['second'])],
            model_prices: [price('alpha', 'second-priced')],
          },
        },
        secrets: {},
        clear_overrides: [],
      })

      await page.evaluate(() => {
        history.pushState(null, '', '?section=settings&group=agent')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      const json = page.locator('textarea')
      await json.fill('{')
      assert.equal(await json.getAttribute('aria-invalid'), 'true')
      assert.equal(await save.isDisabled(), true)
      await page.getByRole('button', { name: '放弃本组修改' }).click()
      assert.equal(await json.getAttribute('aria-invalid'), 'false')
      await json.fill('{ "max_parallel": 4 }')
      assert.equal(await json.inputValue(), '{ "max_parallel": 4 }')
      assert.equal(await save.isEnabled(), true)
      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)
