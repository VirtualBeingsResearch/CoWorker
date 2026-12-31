import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const publicDir = path.join(repoRoot, 'packages/server/public')
const deps = loadWebBrowserDeps()
const serverAppDist = path.join(repoRoot, 'packages/server/dist/app.js')
const pluginBuildDist = path.join(repoRoot, 'packages/plugin-build/dist/index.js')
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
  existsSync(serverAppDist) && existsSync(pluginBuildDist) ? loadServerServe() : null
const canaryReady = Boolean(deps && serverServe)

function rawGet(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method: 'GET', headers },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end()
  })
}

test('built packages/server/public/index.html declares a valid Import Map before module scripts', () => {
  const htmlPath = path.join(publicDir, 'index.html')
  assert.ok(existsSync(htmlPath), 'packages/server/public/index.html must exist')
  const html = readFileSync(htmlPath, 'utf8')
  const importMapMatch = html.match(/<script\s+type="importmap">([\s\S]*?)<\/script>/i)
  assert.ok(importMapMatch, 'index.html must contain <script type="importmap">')
  const moduleScriptIdx = html.search(/<script\b[^>]*type="module"/i)
  assert.ok(moduleScriptIdx > importMapMatch.index, 'importmap must appear before module scripts')

  const parsed = JSON.parse(importMapMatch[1])
  assert.ok(parsed.imports && typeof parsed.imports === 'object')
  for (const [specifier, mappedPath] of Object.entries(parsed.imports)) {
    assert.ok(
      typeof mappedPath === 'string' && mappedPath.startsWith('/assets/'),
      `expected /assets/ mapping for ${specifier}, got ${mappedPath}`,
    )
    const diskPath = path.join(publicDir, mappedPath.slice(1))
    assert.ok(existsSync(diskPath), `missing Import Map target on disk: ${mappedPath}`)
  }
  for (const required of [
    'react',
    'react-dom',
    'react-dom/client',
    'react/jsx-runtime',
    '@coworker/web-contracts',
    '@coworker/ui/primitives',
    '@coworker/ui/patterns',
  ]) {
    assert.ok(required in parsed.imports, `missing Import Map entry: ${required}`)
  }
  // L2 subpaths must never appear in the host Import Map.
  for (const forbidden of ['@coworker/ui/im', '@coworker/ui/node-admin']) {
    assert.ok(!(forbidden in parsed.imports), `L2 subpath must not be in Import Map: ${forbidden}`)
  }
})

test(
  'out-of-repo Canary full-stack plugin runs across /admin, /, and /p/* with singleton React, hot disable, crash isolation, security checks, and release guard',
  { skip: !canaryReady, timeout: 60_000 },
  async () => {
    const serve = serverServe
    const { buildPluginWeb } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/plugin-build/dist/index.js')).href
    )
    const { CoworkerPluginHost, loadExternalPlugins } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/plugin-host/dist/index.js')).href
    )
    const { PLUGIN_API_VERSION } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/plugin-sdk/dist/index.js')).href
    )
    const { WEB_UI_EXTENSION_POINT, WEB_CONTRACTS_API_VERSION } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/server-contracts/dist/index.js')).href
    )
    const { createApp } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/server/dist/app.js')).href
    )
    const { ServerPluginDispatchers, WebUiRegistry, createServerProvider } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/server/dist/plugins/index.js')).href
    )
    const {
      AgentRuntime,
      Brain,
      CommunicationTokenRegistry,
      Identity,
      MockLLMProvider,
      SystemPromptBuilder,
      ToolRegistry,
      loadConfig,
    } = await import(pathToFileURL(path.join(repoRoot, 'packages/core/dist/index.js')).href)
    const { ChannelAccessPolicy, ChannelRegistry, ChannelTrafficStore } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/channels/dist/index.js')).href
    )
    const { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } = await import(
      pathToFileURL(path.join(repoRoot, 'packages/memory/dist/index.js')).href
    )

    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'cw-canary-e2e-'))
    const pluginDir = path.join(tmpRoot, 'canary-plugin')
    const outsideDir = path.join(tmpRoot, 'outside')
    const dataDir = path.join(tmpRoot, 'data')
    const standaloneDir = path.join(pluginDir, 'standalone')
    mkdirSync(path.join(pluginDir, 'src/web'), { recursive: true })
    mkdirSync(standaloneDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })

    let server
    let browser
    let pluginHost
    let webUiRegistry
    let runtime

    try {
      // 1. Write out-of-repo Canary plugin frontend and build it with @coworker/plugin-build.
      writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 'canary-fullstack-plugin', version: '0.1.0', type: 'module' }),
      )
      writeFileSync(
        path.join(pluginDir, 'src/web/Canary.module.css'),
        '.card {\n  padding: 12px;\n}\n',
      )
      writeFileSync(
        path.join(pluginDir, 'src/web/index.tsx'),
        `import React, { useState } from 'react'
import { Button, useToast } from '@coworker/ui/primitives'
import { useConfirm } from '@coworker/ui/patterns'
import {
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  PUBLIC_CHAT_TOOLBAR_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  WEB_ROUTER_SERVICE,
  WEB_SLOTS_SERVICE,
  WEB_STYLE_SERVICE,
  usePluginI18n,
} from '@coworker/web-contracts'
import type { CoworkerPlugin } from '@coworker/plugin-sdk'
import styles from './Canary.module.css'

const PLUGIN_ID = 'local:canary-fullstack'

function createCanaryComponents(ctx: Parameters<CoworkerPlugin['apply']>[0]) {
  function CanaryAdminPage() {
    const { t } = usePluginI18n(ctx, PLUGIN_ID)
    const toast = useToast()
    const confirm = useConfirm()
    const [crash, setCrash] = useState(false)
    const [dirty, setDirty] = useState(false)
    const [confirmResult, setConfirmResult] = useState('none')

    React.useEffect(() => {
      const router = ctx.services.require(WEB_ROUTER_SERVICE)
      const dispose = router.registerDirtyGuard('canary-dirty', () => dirty)
      return () => {
        void dispose()
      }
    }, [dirty])

    if (crash) {
      throw new Error('canary-intentional-render-crash')
    }

    return (
      <div className={styles.card} data-canary-admin-page="true">
        <h2 data-canary-title="true">{t('title')}</h2>
        <span data-canary-react-version="true">{React.version}</span>
        <span data-canary-confirm-result="true">{confirmResult}</span>
        <Button
          size="sm"
          data-canary-toast-btn="true"
          onClick={() => toast({ message: 'canary-toast-ok' })}
        >
          Toast
        </Button>
        <Button
          size="sm"
          data-canary-confirm-btn="true"
          onClick={() => {
            void confirm({ title: 'canary-confirm-modal', confirmLabel: 'Yes', cancelLabel: 'No' }).then(
              (ok) => setConfirmResult(ok ? 'confirmed' : 'cancelled'),
            )
          }}
        >
          Confirm
        </Button>
        <Button
          size="sm"
          data-canary-dirty-btn="true"
          onClick={() => setDirty(true)}
        >
          SetDirty
        </Button>
        <Button
          size="sm"
          data-canary-crash-btn="true"
          onClick={() => setCrash(true)}
        >
          Crash
        </Button>
      </div>
    )
  }

  function CanaryTopbarAction() {
    return <span data-canary-public-topbar="true">CanaryTop</span>
  }

  function CanaryStatusCard() {
    return <div data-canary-public-card="true">Canary Status Card</div>
  }

  function CanaryChatTool() {
    return <span data-canary-chat-tool="true">CT</span>
  }

  return { CanaryAdminPage, CanaryTopbarAction, CanaryStatusCard, CanaryChatTool }
}

const canaryPlugin: CoworkerPlugin = {
  manifest: {
    id: PLUGIN_ID,
    version: '0.1.0',
    apiVersion: ${PLUGIN_API_VERSION},
    trustTier: 'local',
    target: 'browser',
    displayName: 'Canary Fullstack Plugin',
  },
  apply(ctx) {
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)
    const stylesSvc = ctx.services.require(WEB_STYLE_SERVICE)
    const { CanaryAdminPage, CanaryTopbarAction, CanaryStatusCard, CanaryChatTool } =
      createCanaryComponents(ctx)

    stylesSvc.mountCss('canary-inline', '[data-canary-admin-page] { min-height: 24px; }')
    slots.registerList(ADMIN_NAV_EP, {
      id: 'home',
      workspace: 'primary',
      path: '/admin/p/canary-fullstack',
      labelKey: 'nav',
      namespace: PLUGIN_ID,
      order: 90,
    })
    slots.registerKeyed(ADMIN_ROUTE_EP, {
      key: 'canary-route',
      pathPattern: '/admin/p/canary-fullstack',
      titleKey: 'title',
      namespace: PLUGIN_ID,
      Component: CanaryAdminPage,
    })
    slots.registerList(PUBLIC_TOPBAR_ACTION_EP, {
      id: 'topbar',
      order: 10,
      Component: CanaryTopbarAction,
    })
    slots.registerList(PUBLIC_STATUS_CARD_EP, {
      id: 'card',
      face: 'front',
      order: 10,
      Component: CanaryStatusCard,
    })
    slots.registerList(PUBLIC_CHAT_TOOLBAR_EP, {
      id: 'tool',
      order: 10,
      Component: CanaryChatTool,
    })
  },
}

export default canaryPlugin
`,
      )

      const builtWeb = await buildPluginWeb({ root: pluginDir })
      assert.equal(builtWeb.manifest.entryFile, 'index.js')

      // Plant a symlink escape target and a secret file outside assetsDir.
      const secretOutside = path.join(outsideDir, 'secret.js')
      writeFileSync(secretOutside, 'export const secret = 42\n')
      try {
        symlinkSync(secretOutside, path.join(builtWeb.outDir, 'escape-link.js'))
      } catch {
        // Ignore on Windows configurations without symlink privilege.
      }

      // Tier 3 standalone micro-app.
      writeFileSync(
        path.join(standaloneDir, 'index.html'),
        '<!doctype html><html><head><title>Canary Standalone</title></head><body><h1 id="s">Tier 3 Canary</h1></body></html>',
      )

      // 2. Write out-of-repo Node plugin entry loaded via real loadExternalPlugins().
      const nodeEntryPath = path.join(pluginDir, 'node-entry.mjs')
      const entryUrl = pathToFileURL(path.join(builtWeb.outDir, 'index.js')).href
      writeFileSync(
        nodeEntryPath,
        `export default {
  manifest: {
    id: 'local:canary-fullstack',
    version: '0.1.0',
    apiVersion: ${PLUGIN_API_VERSION},
    trustTier: 'local',
    target: 'node',
    displayName: 'Canary Fullstack Plugin',
  },
  apply(ctx) {
    ctx.extensionPoints.contribute(
      { id: ${JSON.stringify(WEB_UI_EXTENSION_POINT.id)} },
      {
        id: 'canary-ui',
        surface: 'both',
        clientBundle: {
          entryFile: ${JSON.stringify(path.join(builtWeb.outDir, 'index.js'))},
          assetsDir: ${JSON.stringify(builtWeb.outDir)},
          cssFiles: ${JSON.stringify(builtWeb.manifest.cssFiles)},
          webApiVersion: ${WEB_CONTRACTS_API_VERSION},
        },
        standalonePage: {
          slug: 'canary-app',
          rootDir: ${JSON.stringify(standaloneDir)},
          principals: ['anonymous', 'authenticated', 'admin'],
          csp: "default-src 'self'; script-src 'self'",
        },
        locales: {
          'zh-CN': { nav: '金丝雀插件', title: '金丝雀工作台' },
          en: { nav: 'Canary Plugin', title: 'Canary Workbench' },
        },
      },
      { key: 'canary-ui' },
    )
    ctx.extensionPoints.contribute(
      { id: ${JSON.stringify(WEB_UI_EXTENSION_POINT.id)} },
      {
        id: 'canary-admin-only',
        surface: 'admin',
      },
      { key: 'canary-admin-only' },
    )
  },
}
`,
      )

      // 3. Boot real CoWorker server + real built packages/server/public SPA.
      const adminToken = 'canary-admin-token-123456'
      const config = loadConfig({
        COWORKER_DATA_DIR: dataDir,
        COWORKER_PROFILE: 'desktop',
        ADMIN__TOKEN: adminToken,
      })
      const memory = new MemoryEngine({
        store: new InMemoryMemoryStore(),
        embedder: new NoopEmbedder(),
      })
      await memory.init()
      const brain = new Brain('mock', 'mock-1')
      brain.registerProvider(new MockLLMProvider('mock', 'mock-1', () => 'ok'))
      const identity = new Identity(path.join(dataDir, 'identity'))
      runtime = new AgentRuntime({
        brain,
        memory,
        tools: new ToolRegistry(),
        systemPromptBuilder: new SystemPromptBuilder({ identity }),
        identityName: identity.name,
        idleSleepSeconds: 0,
        setupMode: false,
      })
      const tokens = new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: false })
      const channels = new ChannelRegistry(new ChannelAccessPolicy({}), new ChannelTrafficStore())
      const dispatchers = new ServerPluginDispatchers()
      pluginHost = new CoworkerPluginHost()
      pluginHost.register(
        createServerProvider({
          dispatchers,
          dataDir,
          workspaceRoot: tmpRoot,
          serverInfo: {
            identityName: () => 'CanaryHost',
            listActiveSpriteIds: () => [],
            publicEndpoints: () => [],
          },
        }),
      )

      const loadedExternal = await loadExternalPlugins({
        allowExternal: true,
        entries: [pathToFileURL(nodeEntryPath).href],
      })
      assert.equal(loadedExternal.failed.length, 0, JSON.stringify(loadedExternal.failed))
      assert.equal(loadedExternal.loaded.length, 1)
      pluginHost.register(loadedExternal.loaded[0])
      await pluginHost.start()

      webUiRegistry = new WebUiRegistry({
        pluginHost,
        releaseInfo: { version: '0.6.1', commit: 'canary1', hash: 'canary-rel-0001' },
      })

      const app = createApp({
        config,
        runtime,
        tokens,
        channels,
        adminToken,
        workspaceRoot: tmpRoot,
        webDistDir: publicDir,
        pluginHost,
        pluginDispatchers: dispatchers,
        webUiRegistry,
      })

      let port = 0
      server = await new Promise((resolve) => {
        const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
          port = info.port
          resolve(s)
        })
      })
      const baseUrl = `http://127.0.0.1:${port}`

      // 4. Dual-surface isolation, path-traversal, symlink escape, and Tier 3 checks.
      const pubManifest = await fetch(`${baseUrl}/api/public/plugins/ui-manifest`).then((r) =>
        r.json(),
      )
      assert.equal(pubManifest.principal, 'anonymous')
      assert.equal(pubManifest.plugins.length, 1)
      assert.equal(pubManifest.plugins[0].contributionId, 'canary-ui')
      assert.ok(!JSON.stringify(pubManifest).includes('canary-admin-only'))

      const adminManifest = await fetch(`${baseUrl}/api/admin/plugins/ui-manifest`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }).then((r) => r.json())
      const canaryAssetUrl = adminManifest.plugins.find(
        (p) => p.contributionId === 'canary-ui',
      ).entryUrl
      const assetToken = canaryAssetUrl.split('/')[3]
      assert.ok(entryUrl)
      const rawTraversal = await rawGet(port, `/api/plugin-assets/${assetToken}/../package.json`)
      assert.ok(
        rawTraversal.status === 400 || rawTraversal.status === 404,
        `expected 400 or 404 for raw traversal, got ${rawTraversal.status}`,
      )
      const encodedTraversal = await rawGet(
        port,
        `/api/plugin-assets/${assetToken}/%2e%2e/package.json`,
      )
      assert.ok(
        encodedTraversal.status === 400 || encodedTraversal.status === 404,
        `expected 400 or 404 for encoded traversal, got ${encodedTraversal.status}`,
      )
      assert.equal(
        (await rawGet(port, `/api/plugin-assets/${assetToken}/escape-link.js`)).status,
        404,
      )

      const standaloneRes = await fetch(`${baseUrl}/p/canary-app`)
      assert.equal(standaloneRes.status, 200)
      assert.equal(
        standaloneRes.headers.get('content-security-policy'),
        "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
      )
      assert.match(await standaloneRes.text(), /Tier 3 Canary/)

      // 5. Real Chromium checks on `/` and `/admin`.
      browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
      const context = await browser.newContext({ locale: 'zh-CN' })
      await context.addInitScript((tok) => {
        window.localStorage.setItem('coworker-admin-token', tok)
        window.localStorage.setItem('coworker-language', 'zh')
      }, adminToken)

      // Public surface `/`.
      const publicPage = await context.newPage()
      const pubErrors = []
      publicPage.on('pageerror', (e) => {
        pubErrors.push(e.message)
      })
      await publicPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
      await publicPage.locator('[data-canary-public-topbar="true"]').waitFor({ timeout: 8000 })
      await publicPage.locator('[data-canary-public-card="true"]').waitFor({ timeout: 8000 })
      // Open ChatDock and complete the visitor-name onboarding step to mount ChatComposer.
      const launcher = publicPage
        .locator('.chat-launcher, button[aria-label*="聊天"], button[aria-label*="对话"]')
        .first()
      if ((await launcher.count()) > 0 && (await launcher.isVisible())) {
        await launcher.click()
      }
      const nameInput = publicPage.locator('#chat-user-name')
      if ((await nameInput.count()) > 0 && (await nameInput.isVisible())) {
        await nameInput.fill('CanaryTester')
        await publicPage.getByRole('button', { name: '开始对话' }).click()
      }
      await publicPage.locator('[data-canary-chat-tool="true"]').waitFor({ timeout: 8000 })
      assert.deepEqual(pubErrors, [])

      // Admin surface `/admin`.
      const adminPage = await context.newPage()
      const adminErrors = []
      adminPage.on('pageerror', (e) => adminErrors.push(e.message))
      await adminPage.goto(`${baseUrl}/admin`, { waitUntil: 'domcontentloaded' })
      const navLink = adminPage.locator('[data-cw-plugin-nav="local:canary-fullstack:home"]')
      await navLink.waitFor({ timeout: 8000 })
      assert.equal((await navLink.textContent())?.trim(), '金丝雀插件')

      // Verify style injection and navigate to plugin route.
      await navLink.click()
      await adminPage.locator('[data-canary-admin-page="true"]').waitFor({ timeout: 8000 })
      assert.equal(
        (await adminPage.locator('[data-canary-title="true"]').textContent())?.trim(),
        '金丝雀工作台',
      )
      assert.ok(
        (await adminPage.locator('head [data-cw-plugin-id="local:canary-fullstack"]').count()) >= 1,
        'expected plugin style/link tag in <head>',
      )

      // Verify switching language updates plugin nav label and route title immediately (no stale frame).
      await adminPage
        .locator('[class*="_admin-language-toggle_"] [data-cw-select-trigger="true"]')
        .click()
      await adminPage.getByRole('option', { name: 'English' }).click()
      await adminPage.waitForFunction(
        () =>
          document
            .querySelector('[data-cw-plugin-nav="local:canary-fullstack:home"]')
            ?.textContent?.trim() === 'Canary Plugin' &&
          document.querySelector('[data-canary-title="true"]')?.textContent?.trim() ===
            'Canary Workbench',
        null,
        { timeout: 5000 },
      )
      await adminPage
        .locator('[class*="_admin-language-toggle_"] [data-cw-select-trigger="true"]')
        .click()
      await adminPage.getByRole('option', { name: /^(?:Chinese|中文|简体中文)$/ }).click()
      await adminPage.waitForFunction(
        () =>
          document
            .querySelector('[data-cw-plugin-nav="local:canary-fullstack:home"]')
            ?.textContent?.trim() === '金丝雀插件',
        null,
        { timeout: 5000 },
      )

      // Prove React singleton identity: bare `import('react')` matches Import Map module.
      const singletonOk = await adminPage.evaluate(async () => {
        const map = JSON.parse(document.querySelector('script[type="importmap"]').textContent)
        const bare = await import('react')
        const mapped = await import(map.imports.react)
        return bare === mapped && bare.useState === mapped.useState
      })
      assert.equal(singletonOk, true, 'bare import("react") must equal Import Map target')

      // Prove host Toast + Confirm overlays work across plugin bundle boundary.
      await adminPage.locator('[data-canary-toast-btn="true"]').click()
      await adminPage.getByText('canary-toast-ok').waitFor({ timeout: 5000 })
      await adminPage.locator('[data-canary-confirm-btn="true"]').click()
      await adminPage.getByText('canary-confirm-modal').waitFor({ timeout: 5000 })
      await adminPage.getByRole('button', { name: 'Yes' }).click()
      assert.equal(
        (await adminPage.locator('[data-canary-confirm-result="true"]').textContent())?.trim(),
        'confirmed',
      )

      // Activate dirty guard and verify it intercepts navigation.
      await adminPage.locator('[data-canary-dirty-btn="true"]').click()
      await adminPage.locator('a[href="/admin/overview"]').first().click()
      await adminPage.getByText('当前页面有未保存修改，确定离开？').waitFor({ timeout: 5000 })
      await adminPage.getByRole('button', { name: '取消' }).click()
      await adminPage.locator('[data-canary-admin-page="true"]').waitFor({ timeout: 5000 })

      // Crash isolation: intentional render error only degrades plugin panel.
      await adminPage.locator('[data-canary-crash-btn="true"]').click()
      await adminPage
        .locator('[data-cw-plugin-error="local:canary-fullstack"]')
        .waitFor({ timeout: 5000 })
      assert.ok(await navLink.isVisible(), 'sidebar must remain intact after plugin crash')
      // Reset via Retry render button.
      await adminPage.getByRole('button', { name: '重试渲染' }).click()
      await adminPage.locator('[data-canary-admin-page="true"]').waitFor({ timeout: 5000 })

      // Re-arm dirty guard, then hot-disable plugin via server API (NO page reload!).
      await adminPage.locator('[data-canary-dirty-btn="true"]').click()
      const disableRes = await fetch(
        `${baseUrl}/api/admin/plugins/${encodeURIComponent('local:canary-fullstack')}/disable`,
        { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } },
      )
      assert.equal(disableRes.status, 200)

      // SSE pushes plugin.graph_changed -> nav, styles, route, dirty guard all clear cleanly.
      await adminPage
        .locator('[data-cw-plugin-unavailable="canary-fullstack"]')
        .waitFor({ timeout: 8000 })
      assert.equal(await navLink.count(), 0, 'plugin nav must vanish after hot disable')
      assert.equal(
        await adminPage.locator('head [data-cw-plugin-id="local:canary-fullstack"]').count(),
        0,
        'plugin <style>/<link> tags must be removed after hot disable',
      )
      // Old capability token must immediately return 404.
      assert.equal((await fetch(`${baseUrl}${canaryAssetUrl}`)).status, 404)

      // Navigating back to Overview must NOT trigger a ghost dirty confirm dialog!
      await adminPage.locator('a[href="/admin/overview"]').first().click()
      assert.equal(await adminPage.getByText('当前页面有未保存修改，确定离开？').count(), 0)
      await adminPage.waitForFunction(
        () => !location.pathname.includes('/admin/p/canary-fullstack'),
        null,
        { timeout: 5000 },
      )

      // Verify release mismatch guard refuses cross-version module loads and shows banner.
      webUiRegistry.setReleaseInfo({
        version: '0.6.2',
        commit: 'upgraded1',
        hash: 'canary-rel-9999',
      })
      await fetch(
        `${baseUrl}/api/admin/plugins/${encodeURIComponent('local:canary-fullstack')}/enable`,
        { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } },
      )
      await adminPage.locator('[data-cw-release-mismatch="true"]').waitFor({ timeout: 8000 })
      assert.equal(await navLink.count(), 0, 'must refuse loading plugin across mismatched release')

      // Public errors check (note intentional crash test logs error via React boundary on admin).
      assert.deepEqual(pubErrors, [])
      assert.deepEqual(adminErrors, [])
    } finally {
      await browser?.close()
      if (server) {
        await new Promise((resolve) => server.close(resolve))
      }
      webUiRegistry?.dispose()
      await pluginHost?.shutdown()
      runtime?.close?.()
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  },
)
