import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { roomEn, roomZh } from '../src/client/rooms/locales.js'

const requireCore = createRequire(new URL('../../core/package.json', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const { chromium } = requireCore('playwright')
const ready = existsSync(chromium.executablePath())
let browser: Awaited<ReturnType<typeof chromium.launch>>
let code: string
let css: string

beforeAll(async () => {
  if (!ready) return
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL('./fixtures/message-scroll.tsx', import.meta.url))],
    jsx: 'automatic',
    bundle: true,
    alias: {
      react: requireUi.resolve('react'),
      'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
      'react-dom': requireUi.resolve('react-dom'),
      'react-dom/client': requireUi.resolve('react-dom/client'),
    },
    outfile: 'fixture.js',
    write: false,
  })
  code = compiled.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  css = compiled.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
})

afterAll(async () => {
  await browser?.close()
})

async function fixture(locale?: string) {
  const page = await browser.newPage({ viewport: { width: 840, height: 720 } })
  page.setDefaultTimeout(5_000)
  await page.setContent(`<main id="fixture"${locale ? ` data-locale="${locale}"` : ''}></main>`)
  await page.addStyleTag({
    content: locale ? css : '[role="log"] { height: 240px; overflow: auto; }',
  })
  await page.addScriptTag({ content: code })
  return page
}

const bottomGap = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop
const scrollTop = (node: HTMLElement) => node.scrollTop
const rowY = (node: HTMLElement) => node.getBoundingClientRect().top

it.skipIf(!ready)(
  'follows the main and thread logs separately and restores prepended history',
  async () => {
    const page = await fixture()
    try {
      const main = page.getByRole('log', { name: 'rooms.chat.timeline' })
      await expect.poll(() => main.evaluate(bottomGap)).toBeLessThan(1)
      await page.getByRole('button', { name: 'Append root' }).click()
      await main.locator('[data-cwr-message="root-86"]').waitFor()
      await expect.poll(() => main.evaluate(bottomGap)).toBeLessThan(1)

      // Reach the history button and let the real scroll event pause following.
      await main.press('Home')
      await expect.poll(() => main.evaluate(scrollTop)).toBe(0)
      const previousFirst = main.locator('[data-cwr-message="root-22"]')
      const previousY = await previousFirst.evaluate(rowY)
      await main.getByRole('button', { name: 'rooms.chat.loadOlder' }).click()
      await main.locator('[data-cwr-message="root-1"]').waitFor()
      await expect.poll(() => previousFirst.evaluate(rowY)).toBeCloseTo(previousY, 0)
      expect(
        await previousFirst.evaluate((node: HTMLElement) => document.activeElement === node),
      ).toBe(true)
      const restoredTop = await main.evaluate(scrollTop)
      await page.getByRole('button', { name: 'Append root' }).click()
      await main.locator('[data-cwr-message="root-87"]').waitFor()
      expect(await main.evaluate(scrollTop)).toBe(restoredTop)

      const root = main.locator('[data-cwr-message="root-70"]')
      await root.getByRole('button', { name: 'rooms.chat.replies', exact: true }).click()
      const thread = page.getByRole('log', { name: 'rooms.chat.thread' })
      await expect.poll(() => thread.evaluate(bottomGap)).toBeLessThan(1)
      await page.getByRole('button', { name: 'Append reply' }).click()
      await thread.locator('[data-cwr-message="reply-88"]').waitFor()
      await expect.poll(() => thread.evaluate(bottomGap)).toBeLessThan(1)
      await thread.press('Home')
      await expect.poll(() => thread.evaluate(scrollTop)).toBe(0)
      await page.getByRole('button', { name: 'Append reply' }).click()
      await thread.locator('[data-cwr-message="reply-89"]').waitFor()
      expect(await thread.evaluate(scrollTop)).toBe(0)
      await page.getByRole('button', { name: 'rooms.close' }).click()
      await expect
        .poll(() => root.evaluate((node: HTMLElement) => document.activeElement === node))
        .toBe(true)
      await root.getByRole('button', { name: 'rooms.chat.replies', exact: true }).click()
      await expect.poll(() => thread.evaluate(bottomGap)).toBeLessThan(1)
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready)(
  'updates a room nickname without remounting its input or reviving a stale draft',
  async () => {
    const page = await fixture()
    try {
      const nickname = page.getByLabel('rooms.alias', { exact: true })
      await nickname.fill('Original draft')
      const input = await nickname.elementHandle()
      const external = page.getByRole('button', { name: 'Change stored alias' })
      await external.evaluate((node: HTMLButtonElement) => node.click())
      await expect.poll(() => nickname.inputValue()).toBe('External alias')
      expect(
        await input.evaluate((node: HTMLInputElement) => document.activeElement === node),
      ).toBe(true)
      await external.evaluate((node: HTMLButtonElement) => node.click())
      await expect.poll(() => nickname.inputValue()).toBe('Initial alias')
      await nickname.fill('  New alias  ')
      await nickname.press('Enter')
      await expect.poll(() => nickname.inputValue()).toBe('New alias')
      expect(await page.getByLabel('Stored alias').textContent()).toBe('New alias')
      expect(await page.getByText('rooms.aliasSaved').isVisible()).toBe(true)
      await nickname.fill('  New alias  ')
      expect(await page.getByText('rooms.aliasSaved').count()).toBe(0)
      await nickname.press('Enter')
      await expect.poll(() => nickname.inputValue()).toBe('New alias')
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready).each([
  ['en', roomEn],
  ['zh-CN', roomZh],
] as const)(
  'keeps channel details and comment permissions in the compact chat (%s)',
  async (locale, catalog) => {
    const page = await fixture(locale)
    const isFocused = (node: HTMLElement) => document.activeElement === node
    try {
      const header = page.locator('header.conversationLayout_cwi-chat-header')
      const details = header.getByRole('button', { name: catalog['rooms.chat.channelDetails'] })
      const search = header.getByRole('button', { name: catalog['rooms.search.title'] })
      const query = page.getByRole('searchbox', { name: catalog['rooms.search.query'] })
      await search.click()
      await expect.poll(() => query.evaluate(isFocused)).toBe(true)
      await query.press('Escape')
      await expect.poll(() => search.evaluate(isFocused)).toBe(true)
      expect(await search.getAttribute('aria-expanded')).toBe('false')

      await details.click()
      const panel = page.getByRole('region', { name: catalog['rooms.info.title'] })
      await panel.waitFor()
      expect(await panel.getByRole('button', { name: catalog['rooms.info.invite'] }).count()).toBe(
        0,
      )
      await panel.getByRole('tab', { name: catalog['rooms.info.manage'] }).click()
      expect(await page.getByLabel(catalog['rooms.alias'], { exact: true }).isVisible()).toBe(true)
      await panel.getByRole('button', { name: catalog['rooms.close'], exact: true }).click()
      await panel.waitFor({ state: 'hidden' })
      await expect.poll(() => details.evaluate(isFocused)).toBe(true)

      const posts = page.getByRole('log', { name: catalog['rooms.chat.posts'], exact: true })
      const post = posts.locator('[data-cwr-message="root-1"]')
      const comments = post.getByRole('button', {
        name: catalog['rooms.chat.comments'].replace('{count}', '1'),
      })
      expect(await page.getByText(catalog['rooms.chat.adminOnly']).isVisible()).toBe(true)
      expect(await page.getByRole('button', { name: catalog['rooms.chat.post'] }).count()).toBe(0)
      await comments.click()
      const thread = page.getByRole('log', { name: catalog['rooms.chat.commentThread'] })
      const close = page.getByRole('button', { name: catalog['rooms.close'], exact: true })
      await expect.poll(() => close.evaluate(isFocused)).toBe(true)
      expect(await posts.isVisible()).toBe(true)
      expect(await thread.isVisible()).toBe(true)
      const comment = page.getByRole('textbox', { name: catalog['rooms.chat.comment'] })
      await comment.fill('Fixture reply')
      await page.getByRole('button', { name: catalog['rooms.chat.send'], exact: true }).click()
      const otherComments = posts.locator('[data-cwr-message="root-3"]').getByRole('button', {
        name: catalog['rooms.chat.comments'].replace('{count}', '0'),
      })
      await expect.poll(() => otherComments.isDisabled()).toBe(true)
      expect(await close.isDisabled()).toBe(true)
      await page.getByRole('button', { name: 'Complete send' }).click()
      await expect.poll(() => otherComments.isEnabled()).toBe(true)
      await page.setViewportSize({ width: 390, height: 720 })
      await posts.waitFor({ state: 'hidden' })
      const sent = page.getByLabel('Sent payload')
      await expect.poll(() => sent.textContent()).toContain('Fixture reply')
      expect(JSON.parse((await sent.textContent())!)).toMatchObject({
        options: { thread_root_id: 'root-1' },
      })
      await close.click()
      await expect.poll(() => post.evaluate(isFocused)).toBe(true)
    } finally {
      await page.close()
    }
  },
)
