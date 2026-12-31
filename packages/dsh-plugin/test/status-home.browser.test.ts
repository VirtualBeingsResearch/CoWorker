import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { chromiumReady, webReactReady } from './browser-gate.js'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const web = createRequire(new URL('../../../apps/web/package.json', import.meta.url))
const plugin = createRequire(new URL('../package.json', import.meta.url))
const { chromium } = plugin('playwright')
const ready = chromiumReady(chromium) && webReactReady(repo)
const origin = 'http://status.fixture.test'
const token = 'fixture-communication-token'
const coworkerName = 'Fixture Coworker'
const storageKey = 'coworker-web-communication-token'

let browser: Awaited<ReturnType<typeof chromium.launch>>
let html: string
let script: string
let css: string

beforeAll(async () => {
  if (!ready) return
  const ui = (path: string) => `${repo}/packages/ui/src/${path}`
  const bundle = await build({
    absWorkingDir: repo,
    entryPoints: ['apps/web/src/main.tsx'],
    bundle: true,
    outfile: 'status-home.js',
    jsx: 'automatic',
    alias: {
      react: web.resolve('react'),
      'react/jsx-runtime': web.resolve('react/jsx-runtime'),
      'react-dom/client': web.resolve('react-dom/client'),
      'react-dom': web.resolve('react-dom'),
      '@coworker/ui/primitives': ui('primitives/index.ts'),
      '@coworker/ui/patterns': ui('patterns/index.ts'),
      '@coworker/ui/portal': ui('hooks/portal.tsx'),
      '@coworker/ui/keyboard-composition': ui('hooks/keyboard-composition.ts'),
      '@coworker/ui/theme/web.css': ui('styles/web.css'),
      '@coworker/ui/theme/web-foundation.css': ui('styles/web-foundation.css'),
      '@coworker/ui/theme': ui('theme.ts'),
      '@coworker/ui': ui('index.ts'),
    },
    define: { 'import.meta.env': '{}', 'import.meta.hot': 'undefined' },
    write: false,
  })
  script = bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  css = bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  html = readFileSync(new URL('../../../apps/web/index.html', import.meta.url), 'utf8')
    .replace('/src/main.tsx', '/status-home.js')
    .replace('</head>', '<link rel="stylesheet" href="/status-home.css"></head>')
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
}, 45_000)

afterAll(async () => {
  await browser?.close()
})

type FixtureRoute = {
  request(): { url(): string; headers(): Record<string, string> }
  fulfill(response: {
    status?: number
    contentType?: string
    body?: string
    json?: unknown
  }): Promise<void>
}

async function openStatus(width: number, savedToken = '') {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width, height: 850 } })
  page.setDefaultTimeout(15_000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(
    ({ key, value }: { key: string; value: string }) => {
      if (value) localStorage.setItem(key, value)
    },
    { key: storageKey, value: savedToken },
  )
  await page.route(`${origin}/**`, async (route: FixtureRoute) => {
    const request = route.request()
    const authorized = request.headers().authorization === `Bearer ${token}`
    switch (new URL(request.url()).pathname) {
      case '/':
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
      case '/status-home.js':
        return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script })
      case '/status-home.css':
        return route.fulfill({ contentType: 'text/css; charset=utf-8', body: css })
      case '/status':
        return route.fulfill({
          json: {
            identity: { name: coworkerName },
            communication_token_configured: true,
            authenticated: authorized,
            ...(authorized && {
              usage_stats: {
                today: { total_tokens: 1200, cache_rate: 0.25, llm_calls: 3, tool_calls: 2 },
                last_7_days: { total_tokens: 7600, cache_rate: 0.5, llm_calls: 21, tool_calls: 14 },
                lifetime: { total_tokens: 18000, cache_rate: 0.75, llm_calls: 60, tool_calls: 45 },
              },
            }),
          },
        })
      case '/profile':
        return authorized
          ? route.fulfill({ json: { name: coworkerName } })
          : route.fulfill({ status: 401 })
      case '/logs/stream':
        return route.fulfill({ status: 204 })
      case '/api/chat/sprites':
        return route.fulfill({ json: { sprites: [] } })
      default:
        return route.fulfill({ status: 404 })
    }
  })
  await page.goto(origin)
  await page.getByRole('heading', { name: coworkerName, exact: true }).waitFor()
  return page
}

const isFocused = (element: HTMLElement) => element.ownerDocument.activeElement === element
const sharedButton = (element: HTMLElement) => element.hasAttribute('data-cw-button')

it.skipIf(!ready)(
  'uses shared status header controls and restores token dialog focus after Escape, save, and clear',
  async () => {
    const page = await openStatus(1280)
    try {
      // The header's language control is the shared Select: one combobox that names
      // its purpose and offers both languages, not a button that cycles them.
      const language = page.getByRole('combobox', { name: '切换界面语言', exact: true })
      expect(
        await language.evaluate((element: Element) =>
          element.matches('[data-cw-select-trigger][role="combobox"]'),
        ),
      ).toBe(true)
      await language.click()
      await page.getByRole('option', { name: 'English', exact: true }).click()
      await expect.poll(() => page.title()).toBe('Coworker Status')
      await page.getByRole('combobox', { name: 'Change interface language', exact: true }).click()
      await page.getByRole('option', { name: 'Chinese', exact: true }).click()
      await expect.poll(() => page.title()).toBe('搭档状态')

      // The trigger keeps one class while its accessible name follows the stored
      // token, so it is addressed by that class rather than by a name that moves.
      const trigger = page.locator('[class*="status-token-trigger"]')
      const dialog = page.getByRole('dialog', { name: '设置通信令牌', exact: true })
      const password = dialog.getByLabel('通信令牌', { exact: true })
      const username = dialog.locator('input[name="username"]')
      const storedToken = () =>
        page.evaluate((key: string) => localStorage.getItem(key), storageKey)

      expect(await trigger.getAttribute('aria-label')).toBe('设置令牌')
      expect(await trigger.getAttribute('aria-haspopup')).toBe('dialog')
      await trigger.press('Enter')
      await dialog.waitFor()
      expect(
        await dialog.evaluate((element: Element) =>
          element.matches('dialog[open][data-cw-modal]:modal'),
        ),
      ).toBe(true)
      expect(await password.evaluate(isFocused)).toBe(true)
      expect(
        await dialog.getByRole('button', { name: '保存', exact: true }).evaluate(sharedButton),
      ).toBe(true)
      expect(
        await password.evaluate((element: Element) =>
          element.matches('input[type="password"][name="password"][data-cw-field]'),
        ),
      ).toBe(true)
      expect(await password.getAttribute('autocomplete')).toBe(
        'section-coworker-communication current-password',
      )
      expect(await username.getAttribute('autocomplete')).toBe(
        'section-coworker-communication username',
      )
      expect(await username.inputValue()).toBe('coworker-communication')
      expect(
        await username.evaluate(
          (element: HTMLInputElement) =>
            element.form?.elements.namedItem('password') ===
            element.form?.querySelector('input[type="password"]'),
        ),
      ).toBe(true)

      await password.fill('discarded draft')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(() => trigger.evaluate(isFocused)).toBe(true)
      expect(await storedToken()).toBeNull()

      await trigger.press('Enter')
      expect(await password.inputValue()).toBe('')
      await password.fill(` ${token} `)
      // Exercise the Enter that an IME can deliver in a separate task after composition ends.
      await password.evaluate(async (element: Element) => {
        for (const type of ['compositionstart', 'compositionend']) {
          element.dispatchEvent(new CompositionEvent(type, { data: '中', bubbles: true }))
        }
        await new Promise((resolve) => setTimeout(resolve, 65))
      })
      await page.keyboard.press('Enter')
      expect(await dialog.isVisible()).toBe(true)
      expect(await storedToken()).toBeNull()
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(() => trigger.evaluate(isFocused)).toBe(true)
      expect(await storedToken()).toBe(token)
      expect(await trigger.getAttribute('aria-label')).toBe('令牌已设置')

      await trigger.press('Enter')
      expect(await password.inputValue()).toBe(token)
      await dialog.getByRole('button', { name: '清除', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(() => trigger.evaluate(isFocused)).toBe(true)
      expect(await storedToken()).toBeNull()
      expect(await trigger.getAttribute('aria-label')).toBe('设置令牌')
    } finally {
      await page.close()
    }
  },
  25_000,
)

it.skipIf(!ready)(
  'moves focus between inert status faces with the shared flip trigger at 390px',
  async () => {
    const page = await openStatus(390, token)
    try {
      const front = page.locator('[class*="id-face-front"]')
      const back = page.locator('[class*="id-face-back"]')
      // One trigger beside both faces, so it never sits inside their inert subtrees.
      const flipSwitch = page.locator('[class*="id-flip-switch"]')
      const flipToLogs = flipSwitch.getByRole('button', { name: '查看实时日志', exact: true })
      const flipToProfile = flipSwitch.getByRole('button', { name: '返回身份档案', exact: true })
      const isInert = (element: HTMLElement) => element.inert
      const tryNativeFocus = (element: HTMLElement) => {
        element.focus()
        return element.ownerDocument.activeElement === element
      }

      expect(await front.evaluate(isInert)).toBe(false)
      expect(await back.evaluate(isInert)).toBe(true)
      // A control inside an inert face refuses focus even when focus is asked for natively.
      const usageLink = back.locator('[class*="status-analysis-link"]')
      expect(await usageLink.evaluate(tryNativeFocus)).toBe(false)

      await flipToLogs.press('Enter')
      expect(await front.evaluate(isInert)).toBe(true)
      expect(await back.evaluate(isInert)).toBe(false)
      await expect.poll(() => flipToProfile.evaluate(isFocused)).toBe(true)
      expect(await usageLink.evaluate(tryNativeFocus)).toBe(true)

      const usage = back.getByRole('region', { name: '令牌和调用统计' })
      const values = usage.locator('[class*="usage-value"]')
      expect(await values.nth(0).textContent()).toContain('1.20K')
      expect(await values.nth(1).textContent()).toContain('7.60K')
      expect(await values.nth(2).textContent()).toContain('50.0%')

      await flipToProfile.click()
      expect(await back.evaluate(isInert)).toBe(true)
      expect(await front.evaluate(isInert)).toBe(false)
      await expect.poll(() => flipToLogs.evaluate(isFocused)).toBe(true)
    } finally {
      await page.close()
    }
  },
  25_000,
)
