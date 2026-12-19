import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const web = path.join(repo, 'web')
const requireCore = createRequire(path.join(repo, 'packages/core/package.json'))
const { chromium } = requireCore('playwright')
const ready =
  existsSync(chromium.executablePath()) &&
  existsSync(path.join(web, 'node_modules/react-dom/client.js'))

// A minimal DSH client context mounts each registered slot into its own React root.
const mountSlots = `
import * as React from 'react'
import * as Jsx from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
const runtime = { react: React, 'react/jsx-runtime': Jsx, 'react-dom': ReactDOM }
window.__ModuleLoader__ = {
  load({ factory }) {
    const { apply } = factory((name) => runtime[name])
    const entries = new Map()
    apply({
      connection: { rpc: window.fixtureRpc ?? (() => new Promise(() => {})) },
      layout: {},
      locale: { register: () => () => {}, bind: () => (key) => key, getLocale: () => ({ active: 'en' }) },
      effect: (setup) => setup(),
      slots: {
        inject: (_, setup) => setup(),
        register({ name }, component) {
          entries.set(name, component)
          return () => entries.delete(name)
        },
      },
    })
    for (const [slot, name] of [['main', 'main'], ['settings', 'plugins.bundle.config']]) {
      const root = createRoot(document.getElementById(slot))
      root.render(React.createElement(entries.get(name), { view: 'page', t: (key) => key }))
      document.addEventListener('unmount-' + slot, () => root.unmount())
    }
  },
}
`

async function compileSlots() {
  const [host, client] = await Promise.all([
    build({ stdin: { contents: mountSlots, resolveDir: web }, bundle: true, write: false }),
    build({
      entryPoints: [path.join(here, '../src/client/index.tsx')],
      bundle: true,
      jsx: 'automatic',
      target: 'chrome120',
      format: 'cjs',
      external: ['react', 'react/jsx-runtime', 'react-dom'],
      outfile: path.join(here, 'slot-layout.js'),
      write: false,
    }),
  ])
  const css = client.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  const js = client.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  const artifact = `window.__ModuleLoader__.load({ factory(require) {
      const module = { exports: {} }
      const exports = module.exports
      const __COWORKER_UI_CSS__ = ${JSON.stringify(css)}
      ${js}
      return module.exports
    } })`
  return { host: host.outputFiles[0]!.text, artifact }
}

it.skipIf(!ready)(
  'scopes the compiled layout CSS to its mounted slots and preserves the responsive cascade',
  async () => {
    const { host, artifact } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
      await page.setContent(
        '<div class="cwi-list" id="outside"></div><div id="main"></div><div id="settings"></div>',
      )
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const main = page.locator('[data-cw-slot="main"]')
      const settings = page.locator('[data-cw-slot="settings"]')
      await main.waitFor()
      await settings.waitFor()
      const layout = await page.evaluate(() => {
        const fixture = `<div class="conversationLayout_cwim host_cwim conversationLayout_cwi-shell" data-mobile-view="list">
          <div class="conversationLayout_cwi-list-pane"><ul class="conversationLayout_cwi-list conversationList_cwi-list"><li><div class="conversationLayout_cwi-row-controls conversationList_cwi-row-controls">
            <button class="conversationLayout_cwi-row-button conversationList_cwi-row-button" aria-current="page">row</button>
          </div></li></ul></div>
          <div class="conversationLayout_cwi-main"><div class="styles_cwim-voice">call</div><div class="conversationLayout_cwim-page host_cwim-page">Workbench</div></div>
        </div>`
        const collect = (slot: string) => {
          const root = document.querySelector<HTMLElement>(`[data-cw-slot="${slot}"]`)!
          root.insertAdjacentHTML('beforeend', fixture)
          root.style.setProperty('--dsw-alias-interactive-bg-active', 'rgb(30, 45, 60)')
          const computed = (selector: string) => getComputedStyle(root.querySelector(selector)!)
          return {
            styles: root.querySelectorAll('style').length,
            list: computed('.conversationLayout_cwi-list').display,
            row: computed('.conversationLayout_cwi-row-button').minBlockSize,
            selected: computed('.conversationLayout_cwi-row-controls').backgroundColor,
            voice: computed('.styles_cwim-voice').display,
            workbench: computed('.conversationLayout_cwim-page').display,
          }
        }
        return {
          outside: getComputedStyle(document.querySelector('#outside')!).display,
          main: collect('main'),
          settings: collect('settings'),
        }
      })
      expect(layout.outside).toBe('block')
      expect(layout.main).toEqual({
        styles: 1,
        list: 'grid',
        row: '38px',
        selected: 'rgb(30, 45, 60)',
        voice: 'grid',
        workbench: 'grid',
      })
      expect(layout.settings).toMatchObject({
        styles: 1,
        list: 'block',
        voice: 'block',
        workbench: 'block',
      })

      await page.setViewportSize({ width: 390, height: 800 })
      const detail = main.locator('.conversationLayout_cwi-main')
      await detail.waitFor({ state: 'hidden' })
      await main.locator('.conversationLayout_cwi-shell').evaluate((element: HTMLElement) => {
        element.dataset.mobileView = 'detail'
      })
      await detail.waitFor({ state: 'visible' })
      await page.evaluate(() => document.dispatchEvent(new Event('unmount-main')))
      await main.waitFor({ state: 'detached' })
      expect(await settings.locator('style').count()).toBe(1)
      expect(await page.locator('head style').count()).toBe(0)
    } finally {
      await browser.close()
    }
  },
  15_000,
)

it.skipIf(!ready)(
  'preserves the desktop split, narrow back navigation, and focus when reopening the selected chat',
  async () => {
    const { host, artifact } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 800 } })
      page.setDefaultTimeout(3000)
      await page.setContent('<div id="main" style="height: 780px"></div><div id="settings"></div>')
      await page.addScriptTag({
        content: `
        window.fixtureRpc = { call: async (_channel, _endpoint, { method }) => {
          const ok = (value) => ({ ok: true, value })
          switch (method) {
            case 'identity': return ok({ nodeId: 'local', actorId: 'human', endpoint: 'http://local.invalid', pairingCode: 'fixture' })
            case 'listPeers': return ok([{ nodeId: 'remote', name: 'Fixture peer', endpoint: 'http://remote.invalid', actors: ['contact'] }])
            case 'listChatPreviews':
            case 'listRoomDmPreviews': return ok({ latest: [], inbound: [] })
            case 'workbench.reviewCount': return ok(0)
            case 'listRooms': {
              const shared = {
                host_node_id: 'local', actor: 'human', role: 'member', reachable: true,
                messages: [], members: [], member_count: 1, tags: [], self_tag_ids: [],
              }
              const child = {
                host_node_id: 'local', room_id: 'child', kind: 'channel', name: 'Team updates',
                access_tags: [], tag_match_mode: 'any', order: 0,
              }
              return ok([
                { ...shared, ...child, visible_rooms: [] },
                { ...shared, room_id: 'space', kind: 'space', name: 'Team Space', visible_rooms: [child] },
              ])
            }
            default: return ok([])
          }
        } }
      `,
      })
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const shell = page.locator('.conversationLayout_cwi-shell')
      const directory = shell.locator('.conversationLayout_cwi-list-pane')
      const detail = shell.locator('.conversationLayout_cwi-main')
      await directory.waitFor()
      expect(await shell.evaluate((element: Element) => getComputedStyle(element).display)).toBe(
        'grid',
      )
      const bounds = await Promise.all([directory.boundingBox(), detail.boundingBox()])
      expect(bounds[0]!.width).toBe(288)
      expect(bounds[1]!.x).toBe(bounds[0]!.x + bounds[0]!.width)
      const welcome = detail.locator('.conversationLayout_cwi-empty-state')
      await welcome.waitFor()
      expect(await welcome.getByRole('heading', { name: 'conversations.select' }).isVisible()).toBe(
        true,
      )
      await welcome.getByRole('button', { name: 'rooms.create' }).click()
      await detail
        .locator('.conversationLayout_cwi-main-scroll:not([hidden])')
        .getByRole('heading', { name: 'rooms.create' })
        .waitFor()
      expect(await welcome.isVisible()).toBe(false)
      await directory
        .locator('.conversationLayout_cwi-row-button')
        .filter({ hasText: 'Fixture peer' })
        .click()
      await detail.getByRole('heading', { name: 'Fixture peer' }).waitFor()
      // Keep the following narrow-screen back navigation on the list.
      await page.setViewportSize({ width: 390, height: 800 })
      await shell.locator('.conversationLayout_cwi-back').click()

      await page.setViewportSize({ width: 390, height: 800 })
      await detail.waitFor({ state: 'hidden' })
      expect(await directory.isVisible()).toBe(true)
      const heading = page.getByRole('heading', { name: 'Fixture peer' })
      const selected = page
        .locator('.conversationLayout_cwi-row-button')
        .filter({ hasText: 'Fixture peer' })
      await selected.click()
      await directory.waitFor({ state: 'hidden' })
      const headingFocused = () =>
        heading.evaluate((element: Element) => element === document.activeElement)
      await expect.poll(headingFocused).toBe(true)
      await shell.locator('.conversationLayout_cwi-back').click()
      await detail.waitFor({ state: 'hidden' })
      await expect
        .poll(() => selected.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)

      await page.setViewportSize({ width: 1080, height: 800 })
      const spaces = directory.getByRole('region', { name: 'conversations.sections.spaces' })
      const child = spaces
        .locator('.cwi-space-children .conversationLayout_cwi-row-button')
        .filter({ hasText: 'Team updates' })
      const disclosure = spaces.getByRole('button', { name: 'conversations.spaceChildren' })
      await child.waitFor()
      expect(
        await directory
          .locator('.conversationLayout_cwi-row-button')
          .filter({ hasText: 'Team updates' })
          .count(),
      ).toBe(1)
      const spaceRow = spaces.locator('.conversationLayout_cwi-row-controls[data-with-trailing]')
      const spaceButton = spaceRow.locator('.conversationLayout_cwi-row-button')
      const more = spaceRow.locator('.conversationLayout_cwi-row-more')
      await spaceButton.focus()
      await page.keyboard.press('Tab')
      await expect
        .poll(() => more.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      await page.keyboard.press('Tab')
      await expect
        .poll(() => disclosure.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      await disclosure.press('Space')
      expect(await disclosure.getAttribute('aria-expanded')).toBe('false')
      await child.waitFor({ state: 'hidden' })
      const search = directory.getByRole('searchbox', { name: 'conversations.search' })
      await search.fill('Team updates')
      await child.waitFor()
      expect(await spaces.getByText('Team Space', { exact: true }).isVisible()).toBe(true)
      await search.clear()
      await child.waitFor({ state: 'hidden' })
      expect(await disclosure.getAttribute('aria-expanded')).toBe('false')

      await directory
        .getByRole('button', { name: 'conversations.moreFor' })
        .first()
        .press('ArrowDown')
      const open = page.getByRole('menuitem', { name: 'conversations.open' })
      await expect
        .poll(() => open.evaluate((element: Element) => element === document.activeElement))
        .toBe(true)
      await page.keyboard.press('Enter')
      await expect.poll(headingFocused).toBe(true)
    } finally {
      await browser.close()
    }
  },
  15_000,
)
