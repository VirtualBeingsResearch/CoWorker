import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'

const deps = loadWebBrowserDeps()

test(
  'memory migration stays readable in both languages and narrow layouts',
  { skip: !deps, timeout: 60_000 },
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
    const types = {
      html: 'text/html',
      js: 'text/javascript',
      css: 'text/css',
      svg: 'image/svg+xml',
      png: 'image/png',
    }
    const browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
    try {
      for (const language of ['zh-CN', 'en']) {
        const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } })
        const errors = []
        page.on('pageerror', (error) => errors.push(error.message))
        await page.addInitScript((locale) => {
          localStorage.setItem('coworker-admin-token', 'fixture-token')
          localStorage.setItem('coworker-language', locale === 'zh-CN' ? 'zh' : locale)
        }, language)
        let backend = 'file'
        let running = false
        const migration = () => ({
          current_backend: backend,
          store_name: backend === 'file' ? 'file' : 'chroma',
          current_embedder: {
            kind: backend === 'file' ? 'noop' : 'openai_compat',
            model: backend === 'file' ? '' : 'text-embedding-3-small',
            dimension: backend === 'file' ? null : 1536,
            fingerprint: 'fp-layout-test',
          },
          available_backends: [
            { backend: 'file', available: true },
            { backend: 'mem0', available: true },
          ],
          needs_reembed: false,
          can_reembed: backend === 'mem0',
          collections: (backend === 'file'
            ? ['long_term', 'entities']
            : ['memories', 'graph_edges']
          ).map((name, i) => ({
            name,
            record_count: i ? 19 : 293,
            staged_lexical_count: 0,
            dimension: 1536,
            embedder_model: 'text-embedding-3-small',
            embedder_fingerprint: 'fp-layout-test',
            status: 'compatible',
          })),
          backups: [],
          staging_leftovers: [],
          job: {
            state: running ? 'running' : 'idle',
            mode: running ? 'backend_switch' : null,
            phase: running ? 'migrating_memories' : 'idle',
            total_records: 312,
            processed_records: 10,
            memories_total: 293,
            memories_processed: 10,
            graph_total: 19,
            graph_processed: 0,
            backups_created: [],
            hot_swapped: false,
          },
        })
        const fixture = {
          '/api/admin/session/verify': { name: 'CoWorker', confirmation_name: 'CoWorker' },
          '/api/admin/identity': { name: '' },
          '/api/admin/bootstrap': { required: false },
          '/api/admin/overview': {
            status: { is_running: true, is_sleeping: true },
            counts: {},
            memory: {},
          },
          '/api/admin/sprites': { sprites: [] },
          '/api/chat/sprites': { sprites: [] },
          '/api/admin/config': {
            config: { i18n: { language } },
            secret_status: {},
            effective_providers: [],
          },
        }
        await page.route('http://memory.test/**', (route) => {
          const url = new URL(route.request().url())
          const path = url.pathname === '/admin' ? 'index.html' : url.pathname.slice(1)
          if (assets.has(path))
            return route.fulfill({
              body: assets.get(path),
              contentType: types[path.split('.').at(-1)],
            })
          return route.fulfill({
            json:
              url.pathname === '/api/admin/memory/migration'
                ? migration()
                : (fixture[url.pathname] ?? {}),
          })
        })
        for (const currentBackend of ['file', 'mem0']) {
          backend = currentBackend
          await page.goto('http://memory.test/admin?section=memory&memory_tab=long')
          const panel = page.locator('[class*="_migration-panel_"]')
          await panel.locator('[class*="_migration-overview_"]').first().waitFor()
          assert.equal(await page.locator('html').getAttribute('lang'), language)
          assert.doesNotMatch(await panel.innerText(), /\{\{|\}\}/)
          const facts = panel.locator('[class*="_migration-facts_"] > div')
          assert.equal(await facts.count(), backend === 'file' ? 2 : 4)
          if (backend === 'file') {
            await panel.locator('summary').click()
            assert.equal(await panel.locator('details').getAttribute('open'), '')
          }
          for (const width of [1600, 768, 390]) {
            await page.setViewportSize({ width, height: 1100 })
            const overflow = await panel.evaluate((node) => ({
              scroll: node.scrollWidth,
              width: node.clientWidth,
            }))
            assert.ok(
              overflow.scroll <= overflow.width + 1,
              `${language} ${backend} ${width}: panel overflow`,
            )
            const controls = panel.locator('[class*="_migration-switch-controls_"]')
            const button = controls.getByRole('button').last()
            assert.equal(await button.isEnabled(), true)
            const buttonBox = await button.boundingBox()
            const panelBox = await panel.boundingBox()
            assert.ok(
              buttonBox.x >= panelBox.x &&
                buttonBox.x + buttonBox.width <= panelBox.x + panelBox.width + 1,
            )
            if (
              process.env.MEMORY_LAYOUT_SCREENSHOT_DIR &&
              backend === 'file' &&
              language === 'zh-CN'
            ) {
              await panel.screenshot({
                path: `${process.env.MEMORY_LAYOUT_SCREENSHOT_DIR}/memory-migration-${width}.png`,
              })
            }
          }
          if (backend === 'file') {
            await panel.getByRole('combobox').click()
            await page.getByRole('option', { name: /openai_compat/ }).click()
            const credential = panel.locator('input[type="password"]')
            await credential.fill('fixture-only-key')
            for (const width of [1600, 390]) {
              await page.setViewportSize({ width, height: 1100 })
              const bounds = await panel.evaluate((node) => ({
                scroll: node.scrollWidth,
                width: node.clientWidth,
              }))
              assert.ok(bounds.scroll <= bounds.width + 1, `${language} custom embedder ${width}`)
            }
          }
        }
        running = true
        await page.goto('http://memory.test/admin?section=memory&memory_tab=long')
        const panel = page.locator('[class*="_migration-panel_"]')
        await panel
          .getByRole('progressbar')
          .waitFor({ timeout: 5000 })
          .catch(async (error) => {
            throw new Error(
              `${error.message} URL=${page.url()} errors=${JSON.stringify(errors)} body=${(await page.locator('body').innerText()).slice(-1800)}`,
            )
          })
        assert.equal(
          await panel.locator('[class*="_migration-action_"] > button').first().isDisabled(),
          true,
        )
        assert.equal(
          await panel
            .locator('[class*="_migration-switch-controls_"]')
            .getByRole('button')
            .last()
            .isDisabled(),
          true,
        )
        assert.deepEqual(errors, [])
        await page.close()
      }
    } finally {
      await browser.close()
    }
  },
)
