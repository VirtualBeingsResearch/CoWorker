import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { chromiumReady, webReactReady } from './browser-gate.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const web = path.join(repo, 'apps/web')
const requirePlugin = createRequire(path.join(repo, 'packages/dsh-plugin/package.json'))
const { chromium } = requirePlugin('playwright')
const ready = chromiumReady(chromium) && webReactReady(repo)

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

const fixtureClassesSource = `
import { roomClass } from '../../ui/src/im/rooms/classes.js'
export const fixtureClasses = {
  shell: roomClass('cwim cwi-shell'),
  listPane: roomClass('cwi-list-pane'),
  list: roomClass('cwi-list'),
  rowControls: roomClass('cwi-row-controls'),
  rowButton: roomClass('cwi-row-button'),
  main: roomClass('cwi-main'),
  page: roomClass('cwim-page'),
}
`

type FixtureClasses = {
  shell: string
  listPane: string
  list: string
  rowControls: string
  rowButton: string
  main: string
  page: string
}

async function compileSlots() {
  const [host, client, classesBuild] = await Promise.all([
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
    build({
      stdin: { contents: fixtureClassesSource, resolveDir: here, loader: 'ts' },
      bundle: true,
      format: 'cjs',
      target: 'node24',
      outfile: path.join(here, 'slot-classes.cjs'),
      write: false,
    }),
  ])
  const css = client.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  const js = client.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  const classesJs = classesBuild.outputFiles.find((file) => file.path.endsWith('.cjs'))!.text
  const moduleShim: { exports: { fixtureClasses?: FixtureClasses } } = { exports: {} }
  new Function('exports', 'module', classesJs)(moduleShim.exports, moduleShim)
  const fixtureClasses = moduleShim.exports.fixtureClasses!
  const artifact = `window.__ModuleLoader__.load({ factory(require) {
      const module = { exports: {} }
      const exports = module.exports
      const __COWORKER_UI_CSS__ = ${JSON.stringify(css)}
      ${js}
      return module.exports
    } })`
  return { host: host.outputFiles[0]!.text, artifact, fixtureClasses }
}

it.skipIf(!ready)(
  'scopes the compiled layout CSS to its mounted slots and preserves the responsive cascade',
  async () => {
    const { host, artifact, fixtureClasses } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
      await page.setContent(
        `<div class="${fixtureClasses.list}" id="outside"></div><div id="main"></div><div id="settings"></div>`,
      )
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const main = page.locator('[data-cw-slot="main"]')
      const settings = page.locator('[data-cw-slot="settings"]')
      await main.waitFor()
      await settings.waitFor()
      const layout = await page.evaluate((classes: FixtureClasses) => {
        const fixture = `<div class="${classes.shell}" data-fixture="shell" data-mobile-view="list">
          <div class="${classes.listPane}"><ul class="${classes.list}" data-fixture="list"><li><div class="${classes.rowControls}" data-fixture="row-controls">
            <button class="${classes.rowButton}" data-fixture="row" aria-current="page">row</button>
          </div></li></ul></div>
          <div class="${classes.main}" data-fixture="main"><div class="${classes.page}" data-fixture="page">Settings</div></div>
        </div>`
        const collect = (slot: string) => {
          const root = document.querySelector<HTMLElement>(`[data-cw-slot="${slot}"]`)!
          root.insertAdjacentHTML('beforeend', fixture)
          root.style.setProperty('--dsw-alias-interactive-bg-active', 'rgb(30, 45, 60)')
          const computed = (selector: string) => getComputedStyle(root.querySelector(selector)!)
          return {
            styles: root.querySelectorAll('style').length,
            list: computed('[data-fixture="list"]').display,
            row: computed('[data-fixture="row"]').minBlockSize,
            selected: computed('[data-fixture="row-controls"]').backgroundColor,
            page: computed('[data-fixture="page"]').display,
          }
        }
        return {
          outside: getComputedStyle(document.querySelector('#outside')!).display,
          main: collect('main'),
          settings: collect('settings'),
        }
      }, fixtureClasses)
      expect(layout.outside).toBe('block')
      expect(layout.main).toEqual({
        styles: 1,
        list: 'grid',
        row: '38px',
        selected: 'rgb(30, 45, 60)',
        page: 'grid',
      })
      expect(layout.settings).toMatchObject({
        styles: 1,
        list: 'block',
        page: 'block',
      })

      await page.setViewportSize({ width: 390, height: 800 })
      const detail = main.locator('[data-fixture="main"]')
      await detail.waitFor({ state: 'hidden' })
      await main.locator('[data-fixture="shell"]').evaluate((element: HTMLElement) => {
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
      const shell = page.getByRole('region', { name: 'title', exact: true })
      const directory = shell.getByRole('complementary', { name: 'conversations.title' })
      const detail = shell.locator('[data-cw-im-detail]')
      await directory.waitFor()
      expect(await shell.evaluate((element: Element) => getComputedStyle(element).display)).toBe(
        'grid',
      )
      const bounds = await Promise.all([directory.boundingBox(), detail.boundingBox()])
      expect(bounds[0]!.width).toBe(288)
      expect(bounds[1]!.x).toBe(bounds[0]!.x + bounds[0]!.width)
      const searchField = directory.getByRole('searchbox', { name: 'conversations.search' })
      const refreshButton = directory.getByRole('button', { name: 'refresh' })
      const searchBox = (await searchField.boundingBox())!
      const refreshBox = (await refreshButton.boundingBox())!
      expect(
        Math.abs(searchBox.y + searchBox.height / 2 - (refreshBox.y + refreshBox.height / 2)),
      ).toBeLessThanOrEqual(1)
      expect(refreshBox.x).toBeGreaterThanOrEqual(searchBox.x + searchBox.width)
      const footer = directory.locator('footer')
      const createRoom = footer.getByRole('button', { name: 'rooms.create' })
      const pairing = footer.getByRole('button', { name: 'conversations.nodes' })
      const inbox = footer.locator('button[data-kind="inbox"]')
      const createBox = (await createRoom.boundingBox())!
      const pairingBox = (await pairing.boundingBox())!
      const inboxBox = (await inbox.boundingBox())!
      expect(createBox.y + createBox.height).toBeLessThanOrEqual(pairingBox.y)
      expect(pairingBox.y + pairingBox.height).toBeLessThanOrEqual(inboxBox.y)
      expect(inboxBox.y).toBeGreaterThan(searchBox.y + searchBox.height + 100)
      expect(bounds[0]!.y + bounds[0]!.height - (inboxBox.y + inboxBox.height)).toBeLessThanOrEqual(
        20,
      )
      const welcome = detail.getByRole('region', { name: 'conversations.select' })
      await welcome.waitFor()
      expect(await welcome.getByRole('heading', { name: 'conversations.select' }).isVisible()).toBe(
        true,
      )
      await welcome.getByRole('button', { name: 'rooms.create' }).click()
      await detail.getByRole('heading', { name: 'rooms.create' }).waitFor()
      expect(await welcome.isVisible()).toBe(false)
      await directory.locator('button[data-kind]').filter({ hasText: 'Fixture peer' }).click()
      await detail.getByRole('heading', { name: 'Fixture peer' }).waitFor()
      // Keep the following narrow-screen back navigation on the list.
      await page.setViewportSize({ width: 390, height: 800 })
      const back = shell.getByRole('button', { name: 'conversations.back' })
      await back.click()

      await page.setViewportSize({ width: 390, height: 800 })
      await detail.waitFor({ state: 'hidden' })
      expect(await directory.isVisible()).toBe(true)
      const heading = page.getByRole('heading', { name: 'Fixture peer' })
      const selected = directory.locator('button[data-kind]').filter({ hasText: 'Fixture peer' })
      await selected.click()
      await directory.waitFor({ state: 'hidden' })
      const headingFocused = () =>
        heading.evaluate((element: Element) => element === document.activeElement)
      await expect.poll(headingFocused).toBe(true)
      await back.click()
      await detail.waitFor({ state: 'hidden' })
      await expect
        .poll(() => selected.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)

      await page.setViewportSize({ width: 1080, height: 800 })
      const switcher = directory.locator('[data-cw-space-switcher]')
      await switcher.waitFor()
      expect(await switcher.textContent()).toContain('conversations.mySpace')
      expect(
        await directory.locator('button[data-kind]').filter({ hasText: 'Team updates' }).count(),
      ).toBe(0)

      // Open the Space Switcher dropdown by keyboard and switch to Team Space.
      await switcher.focus()
      await page.keyboard.press('ArrowDown')
      const switcherMenu = page.getByRole('menu', { name: 'conversations.switchSpace' })
      await switcherMenu.waitFor()
      await switcherMenu.getByRole('menuitem', { name: /Team Space/ }).click()
      await switcherMenu.waitFor({ state: 'hidden' })
      expect(await switcher.textContent()).toContain('Team Space')
      const overview = directory.locator('button[data-kind="space"][data-overview]')
      await overview.waitFor()
      const child = directory.locator('button[data-kind="channel"]').filter({
        hasText: 'Team updates',
      })
      await child.waitFor()
      expect(
        await directory.locator('button[data-kind]').filter({ hasText: 'Team updates' }).count(),
      ).toBe(1)

      // Switch back to My Space, then use global cross-space search to jump into Team updates.
      await switcher.click()
      await switcherMenu.getByRole('menuitem', { name: /conversations\.mySpace/ }).click()
      await switcherMenu.waitFor({ state: 'hidden' })
      expect(await switcher.textContent()).toContain('conversations.mySpace')
      await child.waitFor({ state: 'hidden' })

      const search = directory.getByRole('searchbox', { name: 'conversations.search' })
      await search.fill('Team updates')
      await child.waitFor()
      expect(await child.textContent()).toContain('Team Space')
      await child.click()
      expect(await switcher.textContent()).toContain('Team Space')
      await search.clear()
      await child.waitFor()

      // Switch back to My Space and test the conversation options menu keyboard flow.
      await switcher.click()
      await switcherMenu.getByRole('menuitem', { name: /conversations\.mySpace/ }).click()
      await switcherMenu.waitFor({ state: 'hidden' })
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

it.skipIf(!ready)(
  'deletes a private chat from the full panel, restores it after new activity, and toggles unread reminders',
  async () => {
    const { host, artifact } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 800 } })
      page.setDefaultTimeout(3000)
      await page.setContent('<div id="main" style="height: 780px"></div><div id="settings"></div>')
      await page.addScriptTag({
        content: `
          window.fixtureMessages = []
          window.fixtureRpc = { call: async (_channel, _endpoint, { method, payload }) => {
            const ok = (value) => ({ ok: true, value })
            switch (method) {
              case 'identity': return ok({ nodeId: 'local', actorId: 'human', endpoint: 'http://local.invalid', pairingCode: 'fixture' })
              case 'listPeers': return ok([{ nodeId: 'remote', name: 'Fixture peer', endpoint: 'http://remote.invalid', actors: ['contact'] }])
              case 'listChatPreviews': return ok({
                latest: window.fixtureMessages,
                inbound: window.fixtureMessages.filter((message) => message.direction === 'inbound'),
              })
              case 'listRoomDmPreviews': return ok({ latest: [], inbound: [] })
              case 'listRooms': case 'listRoomInvites': case 'listRoomInbox': return ok([])
              case 'listMessages': return ok([])
              case 'deleteDm':
                document.body.dataset.deleted = JSON.stringify(payload)
                return ok(true)
              default: return ok([])
            }
          } }
        `,
      })
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const shell = page.getByRole('region', { name: 'title', exact: true })
      const directory = shell.getByRole('complementary', { name: 'conversations.title' })
      const detail = shell.locator('[data-cw-im-detail]')
      await directory.waitFor()
      await directory.locator('button[data-kind]').filter({ hasText: 'Fixture peer' }).waitFor()

      await directory.getByRole('button', { name: 'conversations.moreFor' }).first().click()
      await page.getByRole('menuitem', { name: 'conversations.delete' }).click()
      const dialog = page.getByRole('group', { name: 'conversations.deleteConfirm' })
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'conversations.deleteAction', exact: true }).click()
      await expect.poll(() => directory.locator('button[data-kind="direct"]').count()).toBe(0)
      expect(await page.locator('body').getAttribute('data-deleted')).toBe(
        JSON.stringify({ peerNodeId: 'remote', actorId: 'contact' }),
      )
      await directory.getByText('conversations.deleted', { exact: true }).waitFor()

      // A refresh without new activity keeps the chat hidden.
      await directory.getByRole('button', { name: 'refresh' }).click()
      await page.waitForTimeout(100)
      expect(await directory.locator('button[data-kind="direct"]').count()).toBe(0)

      await page.evaluate(() => {
        ;(window as unknown as { fixtureMessages: unknown[] }).fixtureMessages = [
          {
            id: 'after-delete',
            peerNodeId: 'remote',
            actorId: 'contact',
            direction: 'inbound',
            text: 'New after delete',
            timestamp: new Date().toISOString(),
            status: 'received',
          },
        ]
      })
      await directory.getByRole('button', { name: 'refresh' }).click()
      const revived = directory.locator('button[data-kind="direct"]').filter({
        hasText: 'Fixture peer',
      })
      await revived.waitFor()
      expect(await revived.textContent()).not.toContain('New after delete')
      const unreadBadge = revived.getByRole('img', { name: 'conversations.unread' })
      await unreadBadge.waitFor()
      await directory.getByRole('button', { name: 'conversations.moreFor' }).first().click()
      await page.getByRole('menuitem', { name: 'conversations.mute' }).click()
      await expect.poll(() => unreadBadge.count()).toBe(0)
      await expect
        .poll(() => directory.getByText('conversations.muted', { exact: true }).count())
        .toBe(0)
      await expect
        .poll(() => directory.getByText('conversations.deleted', { exact: true }).count())
        .toBe(0)
      await directory.getByRole('button', { name: 'conversations.moreFor' }).first().click()
      await page.getByRole('menuitem', { name: 'conversations.unmute' }).click()
      await unreadBadge.waitFor()
      await expect
        .poll(() => directory.getByText('conversations.unmute', { exact: true }).count())
        .toBe(0)
      await revived.click()
      await detail.getByRole('heading', { name: 'Fixture peer' }).waitFor()
    } finally {
      await browser.close()
    }
  },
  15_000,
)

it.skipIf(!ready)(
  'aligns direct-chat and group-chat composer geometry, surface radius, and circular send buttons',
  async () => {
    const { host, artifact } = await compileSlots()
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 800 } })
      page.setDefaultTimeout(3000)
      await page.setContent(
        '<!doctype html><div id="main" style="height: 780px"></div><div id="settings"></div>',
      )
      await page.addScriptTag({
        content: `
          window.fixtureRpc = { call: async (_channel, _endpoint, { method }) => {
            const ok = (value) => ({ ok: true, value })
            switch (method) {
              case 'identity': return ok({
                nodeId: 'local', actorId: 'human', endpoint: 'http://local.invalid', pairingCode: 'fixture',
                capabilities: { host: true, roomDm: true, relay: true },
              })
              case 'listPeers': return ok([{
                nodeId: 'remote', name: 'Fixture peer', endpoint: 'http://remote.invalid',
                actors: ['contact'], enabled: true,
              }])
              case 'listChatPreviews':
              case 'listRoomDmPreviews': return ok({ latest: [], inbound: [] })
              case 'listRooms': return ok([{
                host_node_id: 'local', room_id: 'grp-1', kind: 'group', name: 'Fixture group',
                actor: 'human', role: 'owner', reachable: true, max_attachment_bytes: 10485760,
                messages: [], members: [{ member_id: 'local:human', display_name: 'Me', role: 'owner', active: true }],
                member_count: 1, tags: [], self_tag_ids: [], visible_rooms: [],
              }])
              case 'listMessages': return ok([])
              default: return ok([])
            }
          } }
        `,
      })
      await page.addScriptTag({ content: host })
      await page.addScriptTag({ content: artifact })
      const shell = page.getByRole('region', { name: 'title', exact: true })
      const directory = shell.getByRole('complementary', { name: 'conversations.title' })
      const detail = shell.locator('[data-cw-im-detail]')
      await directory.waitFor()

      const measureComposer = async () => {
        const form = detail.locator('[data-cw-chat-composer]')
        await form.waitFor()
        await expect.poll(() => form.locator('[data-cw-inline-editor]').count()).toBe(1)
        return form.evaluate((element: HTMLElement) => {
          const surface = element.firstElementChild as HTMLElement
          const send = element.querySelector('button[type="submit"]') as HTMLElement
          const formStyle = getComputedStyle(element)
          const surfaceStyle = getComputedStyle(surface)
          const sendStyle = getComputedStyle(send)
          const round = (n: number) => Math.round(n * 10) / 10
          const rectOf = (node: Element) => {
            const rect = node.getBoundingClientRect()
            return {
              x: round(rect.x),
              y: round(rect.y),
              right: round(rect.right),
              bottom: round(rect.bottom),
              width: round(rect.width),
              height: round(rect.height),
            }
          }
          return {
            form: {
              padding: formStyle.padding,
              margin: formStyle.margin,
            },
            surface: {
              rect: rectOf(surface),
              padding: surfaceStyle.padding,
              margin: surfaceStyle.margin,
              borderRadius: surfaceStyle.borderRadius,
              cornerShape: surfaceStyle.getPropertyValue('corner-shape'),
              boxShadow: surfaceStyle.boxShadow,
            },
            send: {
              width: round(send.getBoundingClientRect().width),
              height: round(send.getBoundingClientRect().height),
              padding: sendStyle.padding,
              borderRadius: sendStyle.borderRadius,
              cornerShape: sendStyle.getPropertyValue('corner-shape'),
            },
          }
        })
      }

      await directory
        .locator('button[data-kind="direct"]')
        .filter({ hasText: 'Fixture peer' })
        .click()
      await detail.getByRole('heading', { name: 'Fixture peer' }).waitFor()
      const direct = await measureComposer()

      await directory
        .locator('button[data-kind="group"]')
        .filter({ hasText: 'Fixture group' })
        .click()
      await detail.getByRole('heading', { name: 'Fixture group' }).waitFor()
      const group = await measureComposer()

      expect(direct.form).toEqual(group.form)
      expect(direct.surface).toEqual(group.surface)
      expect(direct.send).toEqual(group.send)
      expect(direct.send).toMatchObject({
        width: 40,
        height: 40,
        padding: '0px',
        borderRadius: '999px',
      })
    } finally {
      await browser.close()
    }
  },
  15_000,
)
