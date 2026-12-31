import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'

const deps = loadWebBrowserDeps()

test(
  'login gate matches the compact Hub entry card and keeps its disabled action legible',
  {
    skip: !deps,
    timeout: 30_000,
  },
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
      for (const language of ['zh-CN', 'en']) {
        const page = await browser.newPage({
          locale: language,
          viewport: { width: 1440, height: 960 },
        })
        await page.route('http://login.test/**', (route) => {
          const pathname = new URL(route.request().url()).pathname
          const path = pathname === '/' || pathname === '/admin' ? 'index.html' : pathname.slice(1)
          if (assets.has(path))
            return route.fulfill({
              body: assets.get(path),
              contentType: contentTypes[path.split('.').at(-1)],
            })
          return route.fulfill({ json: {} })
        })
        await page.goto('http://login.test/admin')
        const card = page.locator('[class*="_login-card_"]')
        await card.waitFor()
        assert.equal(await card.locator('[class*="_login-presence_"]').count(), 0)
        assert.equal(
          await card.locator('h1').innerText(),
          language === 'zh-CN' ? '进入搭档中枢' : 'Enter CoWorker Hub',
        )
        const bounds = await card.boundingBox()
        assert.ok(bounds.width <= 470 && bounds.height < 460)
        const submit = card.locator('[class*="_login-submit_"]')
        assert.equal(await submit.isDisabled(), true)
        assert.notEqual(
          await submit.evaluate((el) => getComputedStyle(el).color),
          await submit.evaluate((el) => getComputedStyle(el).backgroundColor),
        )
        await page.setViewportSize({ width: 390, height: 844 })
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        )
        await page.close()
      }
    } finally {
      await browser.close()
    }
  },
)

test(
  'hub navigation, command palette, and scoped maintenance work with fixture APIs',
  {
    skip: !deps,
    timeout: 30_000,
  },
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
    const contentTypes = { html: 'text/html', js: 'text/javascript', css: 'text/css' }
    const browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
    try {
      const page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1200, height: 830 },
      })
      page.setDefaultTimeout(4500)
      await page.addInitScript(() => localStorage.setItem('coworker-admin-token', 'fixture-token'))
      const fixture = {
        '/api/admin/session/verify': { name: 'CoWorker', confirmation_name: 'CoWorker' },
        '/api/admin/identity': { name: '' },
        '/api/admin/bootstrap': { required: false },
        '/api/admin/overview': {
          status: { is_running: true, is_sleeping: true },
          counts: {},
          memory: {},
          platform: { web_ui_available: true, url: 'https://space.test/' },
        },
        '/api/admin/sprites': { sprites: [] },
        '/api/admin/tasks': { tasks: [] },
        '/api/admin/interactions': {
          events: [
            { seq: 8, ts: '2026-12-13T02:00:00.000Z', type: 'message_in', preview: 'new entry' },
            { seq: 7, ts: '2026-12-13T01:00:00.000Z', type: 'message_in', preview: 'old entry' },
          ],
        },
        '/api/admin/config': {
          config: { i18n: {}, llm: { max_tokens: 1024 } },
          secret_status: {},
          effective_providers: [],
        },
        '/api/chat/sprites': { sprites: [{ id: 'spr_test', name: 'Atlas', status: 'active' }] },
      }
      const requests = []
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(error))
      await page.route('http://hub.test/**', (route) => {
        const url = new URL(route.request().url())
        requests.push(url.pathname + url.search)
        const path =
          url.pathname === '/' || url.pathname === '/admin' || url.pathname.startsWith('/admin/')
            ? 'index.html'
            : url.pathname.slice(1)
        if (assets.has(path))
          return route.fulfill({
            body: assets.get(path),
            contentType: contentTypes[path.split('.').at(-1)],
          })
        return route.fulfill({ json: fixture[url.pathname] ?? {} })
      })

      await page.goto('http://hub.test/admin?section=runtime')
      const sidebar = page.locator('[class*="_admin-sidebar_"]')
      await sidebar.getByText('搭档中枢', { exact: true }).waitFor()
      assert.equal(await page.title(), '搭档中枢')
      await page.getByRole('link', { name: '生命体主页 ↗' }).waitFor()
      const portalLinks = page.locator(
        '[class*="_topbar-actions_"] > a[class*="_topbar-portal-link_"]',
      )
      assert.equal(await portalLinks.count(), 1)
      const portalStyles = await portalLinks.evaluateAll((links) =>
        links.map((link) => {
          const style = getComputedStyle(link)
          const bounds = link.getBoundingClientRect()
          return {
            borderStyle: style.borderTopStyle,
            borderWidth: parseFloat(style.borderTopWidth),
            borderColor: style.borderTopColor,
            borderRadius: style.borderRadius,
            background: style.backgroundColor,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            height: bounds.height,
            alignItems: style.alignItems,
            paddingTop: style.paddingTop,
          }
        }),
      )
      for (const style of portalStyles) {
        assert.equal(style.borderStyle, 'solid')
        assert.ok(style.borderWidth > 0 && style.borderColor !== 'rgba(0, 0, 0, 0)')
        assert.equal(style.borderRadius, '8px')
        assert.equal(style.background, 'rgb(255, 255, 255)')
        assert.equal(style.fontSize, '13px')
        assert.equal(style.fontWeight, '500')
        assert.equal(style.height, 28)
        assert.equal(style.alignItems, 'center')
        assert.equal(style.paddingTop, '2px')
      }
      assert.equal(await sidebar.getByText('待命', { exact: true }).count(), 1)
      assert.equal(await page.getByRole('button', { name: '系统维护' }).count(), 0)

      const opener = page.getByRole('button', { name: '命令面板' })
      await opener.click()
      const palette = page.getByRole('dialog', { name: '命令面板' })
      const commandSearch = palette.getByRole('searchbox')
      await commandSearch.waitFor()
      assert.equal(await commandSearch.evaluate((node) => node === document.activeElement), true)
      await page.keyboard.press('Escape')
      await palette.waitFor({ state: 'hidden' })
      assert.equal(await opener.evaluate((node) => node === document.activeElement), true)

      await page.keyboard.press('Control+k')
      await commandSearch.fill('系统维护')
      await commandSearch.dispatchEvent('compositionstart')
      await commandSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      assert.equal(await palette.isVisible(), true)
      await commandSearch.dispatchEvent('compositionend')
      await commandSearch.dispatchEvent('keyup', { key: 'Enter' })
      await commandSearch.fill('运行语言')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await page.waitForURL('**/admin/settings?group=i18n')
      const settingsSearch = sidebar.getByRole('searchbox')
      await settingsSearch.fill('服务商')
      assert.equal(await sidebar.getByRole('link').count(), 1)
      await settingsSearch.fill('无此设置')
      await sidebar.getByRole('status').waitFor()
      assert.equal(await sidebar.getByRole('link').count(), 0)
      await settingsSearch.fill('')
      await sidebar.getByRole('link', { name: '服务商与定价' }).click()
      await page.waitForURL('**/admin/settings?group=llm')
      await page.goBack()
      await page.waitForURL('**/admin/settings?group=i18n')
      await page.goForward()
      await page.waitForURL('**/admin/settings?group=llm')
      const budget = page.locator('input[type="number"]').first()
      await budget.fill('2048')
      await page.getByText('有未保存修改', { exact: true }).waitFor()
      // Dirty navigation bounces to a custom confirm dialog. Cancelling keeps
      // the URL on group=llm without duplicating history entries: the next
      // back lands on group=i18n in one step. The settings draft survives the
      // group switch, so forward re-confirms once before landing back on llm.
      await page.evaluate(() => history.back())
      const guardDialog = page.getByRole('dialog', { name: '当前页面有未保存修改，确定离开？' })
      await guardDialog.waitFor()
      assert.equal(
        await guardDialog
          .getByRole('button', { name: '取消' })
          .evaluate((node) => /** @type {HTMLElement} */ (node) === document.activeElement),
        true,
      )
      await guardDialog.getByRole('button', { name: '取消' }).click()
      await guardDialog.waitFor({ state: 'detached' })
      await page.waitForURL('**/admin/settings?group=llm')
      assert.equal(await budget.inputValue(), '2048')
      await page.evaluate(() => history.back())
      await guardDialog.waitFor()
      await guardDialog.getByRole('button', { name: '离开' }).click()
      await page.waitForURL('**/admin/settings?group=i18n')
      await page.evaluate(() => history.forward())
      await guardDialog.waitFor()
      await guardDialog.getByRole('button', { name: '离开' }).click()
      await page.waitForURL('**/admin/settings?group=llm')
      await guardDialog.waitFor({ state: 'detached' })

      await page.setViewportSize({ width: 390, height: 812 })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.waitForFunction(() => document.documentElement.dataset.cwColor === 'dark')
      await settingsSearch.fill('消息信道')
      assert.equal(
        await sidebar.getByRole('link', { name: '消息信道', exact: true }).isVisible(),
        true,
      )
      await settingsSearch.fill('Telegram')
      assert.equal(await sidebar.getByRole('link', { name: 'Telegram', exact: true }).count(), 0)
      assert.equal(
        await sidebar.getByRole('link', { name: '系统维护', exact: true }).isVisible(),
        false,
      )
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      )

      await page.getByRole('combobox', { name: '切换界面语言' }).click()
      await page.getByRole('option', { name: /English/ }).click()
      await page.waitForFunction(
        () =>
          document.querySelector('[class*="_admin-shell_"]')?.getAttribute('data-language') ===
          'en',
      )
      assert.equal(
        await portalLinks.first().evaluate((link) => getComputedStyle(link).paddingTop),
        '0px',
      )
      fixture['/api/admin/identity'].name = 'Aster'
      await page.goto(
        'http://hub.test/admin?section=runtime&runtime_tab=maintenance&subject=spr_missing',
      )
      await page
        .getByRole('alert')
        .filter({ hasText: 'System maintenance applies only to the host' })
        .waitFor()
      await page.waitForFunction(() => document.title === 'Aster · CoWorker Hub')

      requests.length = 0
      await page.goto('http://hub.test/admin?section=runtime&subject=spr_missing')
      await page.getByRole('alert').filter({ hasText: 'This sprite is unavailable' }).waitFor()
      assert.ok(!requests.includes('/api/admin/tasks'))

      fixture['/api/admin/sprites'].sprites = [
        { manifest: { id: 'spr_test', name: 'Atlas', status: 'archived' }, runtime: {} },
      ]
      await page.goto('http://hub.test/admin?section=runtime&subject=spr_test')
      await page.getByText(/task board is read.only/i).waitFor()
      assert.equal(await page.locator('[class*="_task-compose_"]').count(), 0)
      await page.goto('http://hub.test/admin?section=runtime&runtime_tab=logs')
      const range = page.getByRole('button', { name: 'Range', exact: true })
      const rows = page.locator('[class*="_interaction-row-copy_"] code')
      await rows.first().waitFor()
      assert.deepEqual(await rows.allTextContents(), ['old entry', 'new entry'])
      assert.equal(await range.getAttribute('aria-expanded'), 'false')
      assert.equal(await page.locator('[class*="_interaction-context-toggle_"]').count(), 0)
      await range.click()
      assert.equal(await range.getAttribute('aria-expanded'), 'true')

      await page.goto('http://hub.test/')
      // The left chip opens a sprite conversation directly when only one sprite exists.
      await page.locator('[class*="_chat-dock-sprites_"]').click()
      await page.locator('#coworker-chat').waitFor()
      assert.match(await page.locator('[class*="_chat-object-name_"]').first().innerText(), /Atlas/)
      await page.getByRole('button', { name: 'Close chat' }).click()
      // The right pill is the standalone conversation with the main partner.
      await page.locator('[class*="_chat-launcher-open_"]').click()
      await page.locator('#coworker-chat').waitFor()
      assert.match(
        await page.locator('[class*="_chat-object-name_"]').first().innerText(),
        /Coworker/,
      )
      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)

test(
  'every Hub design route renders in English and Chinese at desktop and phone widths',
  {
    skip: !deps,
    timeout: 60_000,
  },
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
    const memory = {
      archived: false,
      token_watermark: {
        ratio: 0.38,
        tokens: 45620,
        capacity: 120000,
        source: 'provider',
        provider: 'opendesign',
        model: 'fixture/model',
        estimated_short_term_tokens: 31400,
        measured_at: '2026-12-13T02:00:00.000Z',
      },
      stats: { message_count: 294, tree_node_count: 16, pinned_count: 0 },
      messages: [
        {
          timestamp: '2026-12-13T02:00:00.000Z',
          index: 1,
          role: 'user',
          source: 'wecom',
          content: 'Fixture memory entry',
        },
      ],
      tree: { nodes: [] },
      pinned_items: [],
      backfill: { running: false, done: 0, total: 0 },
    }
    const model = {
      active: { provider: 'opendesign', model: 'fixture/model' },
      providers: ['opendesign'],
      summary: { provider: '', model: '', thinking: false, thinking_effort: '' },
      vision: { provider: '', model: '', thinking: false, thinking_effort: '' },
      mem0: { provider: '', model: '', thinking: false },
      fallbacks: [],
      thinking_effort: 'medium',
    }
    const person = {
      person_id: 'person_fixture',
      display_name: 'Kai',
      notes: [],
      aliases: [],
      created_at: '2026-12-13T02:00:00.000Z',
      updated_at: '2026-12-13T02:00:00.000Z',
    }
    const fixture = {
      '/api/admin/memory/migration': {
        current_backend: 'file',
        store_name: 'file',
        current_embedder: { kind: 'noop', model: '', dimension: 0, fingerprint: '' },
        available_backends: [
          { backend: 'file', available: true, reason: null },
          { backend: 'mem0', available: true, reason: null },
        ],
        needs_reembed: false,
        can_reembed: false,
        collections: [],
        backups: [
          {
            id: 'file_directory:before-migration',
            kind: 'file_directory',
            name: 'before-migration',
            source: 'file',
            record_count: 3,
            dimension: null,
            embedder_model: null,
            created_at: '2026-12-01T00:00:00Z',
          },
        ],
        staging_leftovers: [],
        job: { state: 'idle', mode: null, phase: 'idle', total_records: 0, processed_records: 0 },
      },
      '/api/admin/session/verify': { name: 'CoWorker', confirmation_name: 'CoWorker' },
      '/api/admin/identity': { name: 'Aster' },
      '/api/admin/bootstrap': { required: false },
      '/api/admin/overview': {
        status: {
          is_running: true,
          is_sleeping: true,
          model: 'fixture/model',
          provider: 'opendesign',
          cycle_count: 42,
          idle_sleep_seconds: 300,
          started_at: '2026-12-13T02:00:00.000Z',
        },
        counts: {
          active_tasks: 2,
          tasks: 5,
          active_bubbles: 1,
          short_term_messages: 294,
          long_term_memories: 147,
          alarms: 3,
        },
        memory: { tree_nodes: 16, max_tokens: 120000, backfill: { running: false } },
        platform: { web_ui_available: true, url: 'https://space.test/' },
      },
      '/api/admin/sprites': {
        sprites: [
          {
            manifest: {
              id: 'spr_fixture',
              name: 'Atlas',
              status: 'active',
              role: 'Research partner',
            },
            runtime: { status: 'active' },
          },
        ],
      },
      '/api/admin/tasks': {
        tasks: [
          {
            id: 'task_fixture',
            title: 'Review the launch notes',
            status: 'in_progress',
            description: 'Fixture task',
            created_at: '2026-12-13T02:00:00.000Z',
            updated_at: '2026-12-13T02:00:00.000Z',
          },
        ],
      },
      '/api/admin/triggers': { triggers: [], alarms: [] },
      '/api/admin/interactions': {
        events: [
          { seq: 8, ts: '2026-12-13T02:00:00.000Z', type: 'message_in', preview: 'new entry' },
          { seq: 7, ts: '2026-12-13T01:00:00.000Z', type: 'message_in', preview: 'old entry' },
        ],
      },
      '/api/admin/config': {
        config: {
          llm: {
            default_provider: 'opendesign',
            default_model: 'fixture/model',
            max_tokens: 8192,
            thinking_effort: '',
            summary_thinking_effort: '',
            fallback_recovery_seconds: 300,
            managed_providers: [],
            model_prices: [],
          },
          memory: {
            backend: 'mem0',
            short_term_max_tokens: 120000,
            compress_ratio: 0.3,
            tree_enabled: true,
            auto_recall_enabled: true,
            auto_recall_limit: 8,
          },
          agent: { tick: true, passive_mode: false, bubble_thinking: true },
          i18n: { locale: 'zh-CN' },
          api: { host: '127.0.0.1', port: 8000, compat_timeout_seconds: 120 },
          channels: {},
          web_search: {},
        },
        secret_status: {},
        effective_providers: [
          { name: 'opendesign', type: 'openai', base_url: 'https://opendesign.test/v1' },
        ],
        overridden_fields: [
          'llm.default_provider',
          'llm.default_model',
          'llm.max_tokens',
          'memory.auto_recall_limit',
        ],
        override_path: 'data/admin_config.json',
        sources: { providers: 'providers.json' },
        hot_reloadable: [
          'llm.max_tokens',
          'memory.auto_recall_enabled',
          'memory.auto_recall_limit',
          'agent.bubble_thinking',
        ],
        provider_types: [
          {
            type: 'openai',
            label: 'OpenAI Compatible',
            default_base_url: 'https://api.openai.test/v1',
            default_model: 'fixture/model',
            apis: ['chat/completions'],
          },
        ],
      },
      '/api/admin/usage': { today: {}, last_7_days: {}, lifetime: {} },
      '/api/admin/people': { people: [] },
      '/api/admin/attention': { nodes: [], rooms: [], policies: [] },
      '/api/admin/im/node': {
        name: 'Fixture node',
        identity: { actors: [] },
        settings: { max_auto_hops: 0, capabilities: { host: false } },
      },
      '/api/admin/im/pairing': { pairing_code: '', card: {} },
      '/api/admin/im/peers': { peers: [] },
      '/api/admin/im/rooms': { rooms: [] },
      '/api/admin/im/relay': { health: { outbox: [] }, attachment_bytes: 0 },
      '/api/admin/audit': { events: [], entries: [] },
      '/api/admin/diagnostics/tasks': { tasks: [] },
      '/api/admin/channel-traffic': { events: [], records: [] },
      '/api/chat/sprites': { sprites: [{ id: 'spr_fixture', name: 'Atlas', status: 'active' }] },
    }
    const browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
    const pageErrors = []
    try {
      const page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1440, height: 960 },
      })
      page.setDefaultTimeout(3000)
      await page.addInitScript(() => localStorage.setItem('coworker-admin-token', 'fixture-token'))
      page.on('pageerror', (error) => pageErrors.push(error.message))
      const cleanupRequests = []
      await page.route('http://all-pages.test/**', (route) => {
        const url = new URL(route.request().url())
        const path =
          url.pathname === '/' || url.pathname === '/admin' || url.pathname.startsWith('/admin/')
            ? 'index.html'
            : url.pathname.slice(1)
        if (assets.has(path))
          return route.fulfill({
            body: assets.get(path),
            contentType: contentTypes[path.split('.').at(-1)],
          })
        if (url.pathname === '/api/admin/memory/migration/backups/cleanup') {
          cleanupRequests.push(route.request().postDataJSON())
          fixture['/api/admin/memory/migration'].backups = []
          return route.fulfill({ json: { deleted: ['before-migration'], failed: [] } })
        }
        if (url.pathname === '/api/admin/memory/short-term') return route.fulfill({ json: memory })
        if (url.pathname === '/api/admin/memory/short-term/messages')
          return route.fulfill({ json: { messages: memory.messages } })
        if (url.pathname === '/api/admin/bubbles' || url.pathname === '/api/admin/subconscious')
          return route.fulfill({ json: { bubbles: [], total: 0, has_more: false } })
        if (url.pathname === '/api/admin/model') return route.fulfill({ json: model })
        if (url.pathname === '/api/admin/model/catalog')
          return route.fulfill({
            json: { providers: [{ name: 'opendesign', models: ['fixture/model'] }] },
          })
        if (url.pathname.startsWith('/api/admin/content/'))
          return route.fulfill({
            json: {
              items: [
                {
                  id: 'release-check',
                  name: 'Release Check',
                  summary: 'Review release evidence',
                  raw: '---\nname: release-check\ndescription: Review release evidence\n---\n',
                },
              ],
            },
          })
        if (url.pathname === '/api/admin/persons')
          return route.fulfill({ json: { persons: [person] } })
        if (url.pathname === '/api/admin/persons/person_fixture/card')
          return route.fulfill({ json: { content: 'Fixture person card' } })
        return route.fulfill({ json: fixture[url.pathname] ?? {} })
      })
      await page.goto('http://all-pages.test/admin')
      const routes = [
        '/admin?section=overview',
        '/admin?section=usage',
        '/admin?section=runtime',
        '/admin?section=runtime&runtime_tab=alarms',
        '/admin?section=runtime&runtime_tab=logs',
        '/admin?section=memory',
        '/admin?section=memory&memory_tab=long',
        '/admin?section=memory&memory_tab=thoughts',
        '/admin?section=sprites',
        '/admin?section=attention',
        '/admin?section=attention&im_ops_view=rooms',
        '/admin?section=attention&im_ops_view=relay',
        '/admin?section=attention&im_ops_view=attention',
        '/admin?section=models',
        '/admin?section=settings&group=llm#model-pricing',
        '/admin?section=settings&group=i18n',
        '/admin?section=settings&group=memory',
        '/admin?section=settings&group=agent',
        '/admin?section=settings&group=channel_access',
        '/admin?section=settings&group=api',
        '/admin?section=settings&group=admin',
        '/admin?section=identity',
        '/admin?section=content',
        '/admin?section=people',
        '/admin?section=audit',
        '/admin?section=runtime&runtime_tab=maintenance',
        '/admin?section=relay',
      ]
      for (let index = 0; index < routes.length; index++) {
        const english = index % 2 === 1
        await page.evaluate(
          (language) => localStorage.setItem('coworker-language', language),
          english ? 'en' : 'zh',
        )
        await page.emulateMedia({ colorScheme: index % 3 === 0 ? 'dark' : 'light' })
        await page.setViewportSize(
          index % 2 === 0 ? { width: 1440, height: 960 } : { width: 390, height: 844 },
        )
        await page.goto('http://all-pages.test' + routes[index])
        await page
          .waitForFunction(
            () => Boolean(document.querySelector('[class*="_admin-content_"]')?.children.length),
            undefined,
            { timeout: 4500 },
          )
          .catch(async () => {
            throw new Error(
              `Missing Hub content at ${routes[index]}: ${(await page.locator('body').innerText()).slice(0, 500)}; errors=${pageErrors.join(' | ')}`,
            )
          })
        assert.equal(
          await page.evaluate(() =>
            Boolean(document.querySelector('[class*="_admin-content_"]')?.children.length),
          ),
          true,
          routes[index],
        )
        const overflow = await page.evaluate(() => ({
          viewport: innerWidth,
          scroll: document.documentElement.scrollWidth,
          nodes: [...document.querySelectorAll('body *')]
            .map((node) => ({
              tag: node.tagName,
              cls: String(node.className).slice(0, 100),
              right: Math.round(node.getBoundingClientRect().right),
              width: Math.round(node.getBoundingClientRect().width),
            }))
            .filter((node) => node.right > innerWidth + 2)
            .slice(0, 8),
        }))
        assert.ok(
          overflow.scroll <= overflow.viewport,
          routes[index] + ' horizontal overflow: ' + JSON.stringify(overflow),
        )
      }

      // Model orchestration follows the design's stacked field flow: the switch
      // row stays on one line, cards in a row share their height, and the phone
      // layout keeps the primary action and topbar controls inside the viewport.
      await page.evaluate(() => localStorage.setItem('coworker-language', 'en'))
      await page.setViewportSize({ width: 1440, height: 960 })
      await page.goto('http://all-pages.test/admin?section=models')
      await page.locator('[class*="_hub-models_"]').waitFor()
      assert.equal(await page.locator('.hub-model-active-icon').count(), 0)
      const effortTrigger = page.locator(
        '[class*="_hub-model-effort-field_"] [data-cw-select-trigger]',
      )
      await effortTrigger.click()
      assert.deepEqual(await page.getByRole('option').allInnerTexts(), [
        'Provider default',
        'Thinking off',
        'Very low',
        'Low',
        'Medium',
        'High',
        'Very high',
        'Maximum',
      ])
      await page.keyboard.press('Escape')
      assert.equal(await effortTrigger.inputValue(), 'Medium')
      const switchButton = await page
        .locator('[class*="_hub-model-main_"] > [data-cw-button]')
        .boundingBox()
      const switchProvider = await page
        .locator('[class*="_hub-model-main_"] > [data-cw-select]')
        .first()
        .boundingBox()
      assert.ok(
        Math.abs(
          switchButton.y + switchButton.height / 2 - (switchProvider.y + switchProvider.height / 2),
        ) < 8,
      )
      const firstCards = page
        .locator('[class*="_hub-model-columns_"]')
        .first()
        .locator('[class*="_admin-panel_"]')
      const summaryCard = await firstCards.nth(0).boundingBox()
      const visionCard = await firstCards.nth(1).boundingBox()
      assert.ok(Math.abs(summaryCard.height - visionCard.height) <= 2)
      const summaryFields = firstCards.nth(0).locator('[data-cw-settings-row]')
      const providerField = await summaryFields.nth(0).boundingBox()
      const modelField = await summaryFields.nth(1).boundingBox()
      assert.ok(modelField.y >= providerField.y + providerField.height - 2)
      await page.setViewportSize({ width: 390, height: 844 })
      assert.ok(
        (await page
          .locator('[class*="_topbar-actions_"]')
          .evaluate((node) => node.getBoundingClientRect().right)) <= 390,
      )
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      )
      assert.equal(
        await page
          .locator('[class*="_hub-save-bar_"]')
          .evaluate((node) => getComputedStyle(node).position),
        'static',
      )
      const phoneButton = await page
        .locator('[class*="_hub-model-main_"] > [data-cw-button]')
        .boundingBox()
      const phoneCard = await page
        .locator('[class*="_hub-models_"] [class*="_admin-panel_"]')
        .first()
        .boundingBox()
      assert.ok(phoneButton.width > phoneCard.width * 0.8)
      assert.equal(
        await page
          .locator('[class*="_hub-model-active_"] strong')
          .first()
          .evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
        true,
      )

      // Runtime settings follow the design's single-column card stack: grouped
      // cards with a title/description/badge header, one setting per row, and the
      // control on the trailing edge. The same rows stack on a phone.
      await page.evaluate(() => localStorage.setItem('coworker-language', 'zh'))
      await page.setViewportSize({ width: 1440, height: 960 })
      await page.goto('http://all-pages.test/admin?section=settings&group=memory')
      await page.locator('[class*="_hub-settings-card_"]').first().waitFor()
      assert.equal(
        await page.locator('[class*="_hub-settings-card-heading_"] h2').first().innerText(),
        '上下文窗口与自动压缩',
      )
      assert.ok((await page.locator('[class*="_hub-settings-card_"]').count()) >= 2)
      assert.equal(
        await page
          .locator('[class*="_settings-rows_"] > [data-cw-settings-row]')
          .first()
          .getAttribute('data-cw-settings-row'),
        'true',
      )
      const desktopRow = await page.evaluate(() => {
        const row = [
          ...document.querySelectorAll('[class*="_settings-rows_"] > [data-cw-settings-row]'),
        ].find((node) => node.querySelector('input[type="number"]'))
        const label = row.querySelector(':scope > span').getBoundingClientRect()
        const control = row.querySelector('input[type="number"]').getBoundingClientRect()
        return {
          labelRight: label.right,
          controlLeft: control.left,
          controlWidth: control.width,
          rowWidth: row.getBoundingClientRect().width,
        }
      })
      assert.ok(
        desktopRow.controlLeft > desktopRow.labelRight - 4,
        'control sits in the trailing column',
      )
      assert.ok(
        desktopRow.controlWidth < desktopRow.rowWidth * 0.4,
        'trailing control keeps the design width',
      )
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      assert.equal(
        await page
          .locator('[class*="_settings-save-bar_"]')
          .evaluate((node) => getComputedStyle(node).position),
        'sticky',
      )

      await page.goto('http://all-pages.test/admin?section=settings&group=llm')
      await page.locator('[class*="_settings-intro_"] h2').waitFor()
      assert.equal(await page.locator('[class*="_settings-intro_"] h2').innerText(), '服务商与定价')
      assert.equal(await page.locator('[class*="_hub-override-strip_"]').count(), 1)
      assert.equal(await page.locator('[class*="_hub-override-chips_"] > button').count(), 3)
      assert.equal(await page.locator('[class*="_hub-facts-strip_"] > div').count(), 4)
      assert.equal(await page.locator('[class*="_settings-save-bar_"]').count(), 1)

      // Field-level settings search matches specific fields and navigates to their anchor.
      const sidebarSearch = page.locator('[class*="_settings-sidebar-search_"] input')
      await sidebarSearch.fill('compress_ratio')
      const fieldHit = page.locator('[class*="_settings-sidebar-field-link_"]').first()
      await fieldHit.waitFor()
      await fieldHit.click()
      await page.waitForFunction(() => window.location.hash === '#setting-compress_ratio')
      assert.equal(await page.locator('#setting-compress_ratio').count(), 1)
      await sidebarSearch.fill('')

      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto('http://all-pages.test/admin?section=settings&group=memory')
      await page.locator('[class*="_hub-settings-card_"]').first().waitFor()
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      )
      const phoneRow = await page.evaluate(() => {
        const row = [
          ...document.querySelectorAll('[class*="_settings-rows_"] > [data-cw-settings-row]'),
        ].find((node) => node.querySelector('input[type="number"]'))
        const label = row.querySelector(':scope > span').getBoundingClientRect()
        const control = row.querySelector('input[type="number"]').getBoundingClientRect()
        return {
          labelTop: label.top,
          controlTop: control.top,
          controlWidth: control.width,
          rowWidth: row.getBoundingClientRect().width,
        }
      })
      assert.ok(
        phoneRow.controlTop > phoneRow.labelTop,
        'phone rows stack the control under the copy',
      )
      assert.ok(
        phoneRow.controlWidth > phoneRow.rowWidth * 0.8,
        'phone controls fill the row width',
      )
      const topbar = await page.locator('[class*="_admin-topbar_"]').boundingBox()
      assert.ok(topbar.height <= 120, `phone topbar stays compact (${topbar.height}px)`)
      const saveAction = await page.getByRole('button', { name: '放弃本组修改' }).boundingBox()
      const savePrimary = await page.getByRole('button', { name: '保存覆盖' }).boundingBox()
      assert.equal(
        Math.round(saveAction.y),
        Math.round(savePrimary.y),
        'phone save actions share one row',
      )

      await page.goto('http://all-pages.test/admin?section=settings&group=llm')
      await page.locator('[class*="_hub-facts-strip_"]').waitFor()
      const factOne = await page.locator('[class*="_hub-facts-strip_"] > div').nth(0).boundingBox()
      const factTwo = await page.locator('[class*="_hub-facts-strip_"] > div').nth(1).boundingBox()
      assert.ok(factTwo.y > factOne.y, 'facts stack into one column on a phone')
      for (const width of [1120, 820, 768]) {
        await page.setViewportSize({ width, height: 900 })
        await page.goto('http://all-pages.test/admin?section=settings&group=llm')
        await page.locator('[class*="_hub-settings-card_"]').first().waitFor()
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
          `pricing has no horizontal overflow at ${width}px`,
        )
        await page.goto('http://all-pages.test/admin?section=settings&group=agent')
        await page.locator('[class*="_hub-settings-card_"]').first().waitFor()
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
          `agent settings have no horizontal overflow at ${width}px`,
        )
      }

      // Pages with a bespoke settings panel (web search, channels, access tokens)
      // share the same floating save bar as the card pages, outside the panel.
      await page.setViewportSize({ width: 1440, height: 960 })
      for (const group of ['channel_access', 'admin']) {
        await page.goto(`http://all-pages.test/admin?section=settings&group=${group}`)
        await page.locator('[class*="_settings-save-bar_"]').waitFor()
        const bar = await page.locator('[class*="_settings-save-bar_"]').evaluate((node) => ({
          insidePanel: Boolean(node.closest('[class*="_admin-panel_"]')),
          position: getComputedStyle(node).position,
          radius: getComputedStyle(node).borderRadius,
          width: Math.round(node.getBoundingClientRect().width),
        }))
        assert.equal(bar.insidePanel, false, `${group} save bar sits outside the card`)
        assert.equal(bar.position, 'sticky', `${group} save bar stays pinned`)
        assert.ok(bar.radius !== '0px', `${group} save bar keeps the floating card shape`)
        assert.ok(bar.width > 800, `${group} save bar spans the settings column`)
      }

      // Sprite-scope guardrail: the main line shows no subject control, and a
      // sprite-scoped page offers the lavender context banner plus a way back.
      await page.evaluate(() => localStorage.setItem('coworker-language', 'zh'))
      await page.setViewportSize({ width: 1440, height: 960 })
      await page.goto('http://all-pages.test/admin?section=memory')
      assert.equal(await page.getByRole('combobox', { name: '选择对象' }).count(), 0)
      assert.equal(await page.getByRole('button', { name: '回到主线' }).count(), 0)
      await page.goto('http://all-pages.test/admin?section=memory&subject=spr_fixture')
      await page.getByText('当前正在查看精灵', { exact: false }).waitFor()
      await page.getByRole('button', { name: '回到主线' }).click()
      await page.waitForURL('**/admin/memory')
      await page.getByRole('button', { name: '回到主线' }).waitFor({ state: 'detached' })
      // The migration panel follows the selected locale and uses the shared
      // typed-name confirmation before any destructive cleanup request.
      for (const language of ['zh', 'en']) {
        await page.evaluate((value) => localStorage.setItem('coworker-language', value), language)
        await page.goto('http://all-pages.test/admin?section=memory&memory_tab=long')
        await page
          .getByRole('heading', {
            name: language === 'zh' ? '长期记忆迁移' : 'Long-term memory migration',
            exact: true,
          })
          .waitFor()
        await page
          .getByRole('button', {
            name: language === 'zh' ? '清理旧备份' : 'Clean up old backups',
            exact: true,
          })
          .click()
        const dialog = page.getByRole('dialog')
        const confirm = dialog.getByRole('button', {
          name: language === 'zh' ? '确认清理' : 'Confirm cleanup',
          exact: true,
        })
        assert.equal(await confirm.isDisabled(), true)
        await dialog.getByRole('textbox').fill('wrong-name')
        assert.equal(await confirm.isDisabled(), true)
        await dialog.getByRole('textbox').fill('CoWorker')
        assert.equal(await confirm.isDisabled(), false)
        assert.equal(cleanupRequests.length, 0)
        if (language === 'zh') {
          await dialog.getByRole('button', { name: '取消', exact: true }).click()
        } else {
          await confirm.click()
        }
        await dialog.waitFor({ state: 'detached' })
      }
      assert.deepEqual(cleanupRequests, [
        { confirm_name: 'CoWorker', include_staging_leftovers: true },
      ])
      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)
