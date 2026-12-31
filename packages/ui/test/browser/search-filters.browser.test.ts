import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

const requireBrowserPlugin = createRequire(
  new URL('../../../../plugins/tool-browser/package.json', import.meta.url),
)
const requireUi = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = requireBrowserPlugin('playwright')
const ready = existsSync(chromium.executablePath())
const chromiumRequired =
  process.env['COWORKER_BROWSER_TEST_REQUIRED'] === '1' ||
  process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1'
if (!ready && chromiumRequired)
  throw new Error('Chromium is required for browser tests; run pnpm run browser:install chromium')
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let code: string

beforeAll(async () => {
  if (!ready) return
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../fixtures/search-filters.tsx', import.meta.url))],
    bundle: true,
    jsx: 'automatic',
    outfile: 'search-filters.js',
    alias: {
      react: requireUi.resolve('react'),
      'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
      'react-dom': requireUi.resolve('react-dom'),
      'react-dom/client': requireUi.resolve('react-dom/client'),
    },
    write: false,
  })
  code = result.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
})

afterAll(async () => {
  await browser?.close()
})

async function open() {
  const page = await browser!.newPage()
  page.setDefaultTimeout(15_000)
  await page.setContent('<main id="fixture"></main>')
  await page.addScriptTag({ content: code })
  return page
}

it.skipIf(!ready)(
  'publishes only committed text and keeps search focus and form semantics',
  async () => {
    const page = await open()
    try {
      const search = page.getByRole('searchbox', { name: 'Filter people' })
      await page.getByRole('button', { name: 'Focus search' }).click()
      expect(await search.evaluate((node: HTMLElement) => node === document.activeElement)).toBe(
        true,
      )
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
      expect(await search.inputValue()).toBe('ni')
      expect(await page.locator('#published').textContent()).toBe('0')
      await cdp.send('Input.imeSetComposition', { text: '拟', selectionStart: 1, selectionEnd: 1 })
      expect(await search.inputValue()).toBe('拟')
      expect(await page.locator('#query').textContent()).toBe('')
      await page.keyboard.insertText('你')
      await expect.poll(() => page.locator('#query').textContent()).toBe('你')
      expect(await page.locator('#published').textContent()).toBe('1')
      await page.keyboard.press('Enter')
      expect(await page.locator('#enter').textContent()).toBe('0')
      expect(await page.locator('#submitted').textContent()).toBe('')
      await page.keyboard.press('Enter')
      expect(await page.locator('#enter').textContent()).toBe('1')
      expect(await page.locator('#submitted').textContent()).toBe('你')
      await cdp.send('Input.imeSetComposition', { text: '好', selectionStart: 1, selectionEnd: 1 })
      expect(await search.inputValue()).toBe('你好')
      expect(await page.locator('#query').textContent()).toBe('你')
      // The clear action hides while a composition is live so a pending commit
      // cannot resurrect the cleared text.
      expect(await page.getByRole('button', { name: 'Clear search' }).count()).toBe(0)
      await page.keyboard.insertText('好')
      await expect.poll(() => page.locator('#query').textContent()).toBe('你好')
      await page.getByRole('button', { name: 'Clear search' }).click()
      expect(await search.inputValue()).toBe('')
      expect(await page.locator('#query').textContent()).toBe('')
      expect(await search.evaluate((node: HTMLElement) => node === document.activeElement)).toBe(
        true,
      )
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready)(
  'keeps filters keyed and focused when selection changes and options reorder',
  async () => {
    const page = await open()
    try {
      const group = page.getByRole('group', { name: 'Choose scope' })
      const teams = group.getByRole('button', { name: 'Teams' })
      expect(await group.getByRole('button', { name: 'Retired' }).isDisabled()).toBe(true)
      expect(await group.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe(
        'true',
      )
      const before = await teams.elementHandle()
      await teams.press('Space')
      expect(await teams.getAttribute('aria-pressed')).toBe('true')
      expect(await teams.getAttribute('class')).toBe('active')
      expect(
        await teams.evaluate(
          (node: HTMLElement, prior: HTMLElement) =>
            node === prior && node === document.activeElement,
          before,
        ),
      ).toBe(true)
      expect(await group.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe(
        'false',
      )
    } finally {
      await page.close()
    }
  },
)
