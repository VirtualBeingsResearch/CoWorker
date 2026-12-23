import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { chromiumReady } from './browser-gate.js'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const requirePlugin = createRequire(new URL('../package.json', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const { chromium } = requirePlugin('playwright')
const ready = chromiumReady(chromium)

it.skipIf(!ready)(
  'keeps the conversation menu and inline alias editing usable by keyboard, mouse, and touch',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useRef, useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { ConversationRowControls } from './packages/ui/src/im/conversationActions.tsx'
          import { PortalProvider } from './packages/ui/src/hooks/portal.tsx'
          import { conversationLocale } from './packages/dsh-plugin/src/client/conversationLocale.ts'
          import layout from './packages/ui/src/im/conversationLayout.module.css'
          import listCss from './packages/ui/src/im/conversationList.module.css'
          import './packages/ui/src/styles/web.css'

          const strings = {
            ...conversationLocale(0),
            'rooms.alias': 'Local name',
            'rooms.aliasHelp': 'Visible on this device',
            'rooms.save': 'Save',
            'rooms.cancel': 'Cancel',
            'rooms.invite': 'Invite',
            'rooms.manage': 'Manage room',
          }
          const t = (key, args) => (strings[key] ?? key).replace('{name}', args?.name ?? '')
          const room = {
            key: 'room', kind: 'space', title: 'Projects', subtitle: 'Space', preview: '',
            pinned: false, muted: false, unread: true,
            room: { role: 'owner', invite_policy: 'admins_only', archived: false },
          }
          function Fixture() {
            const [open, toggle] = useState(false)
            const [row, setRow] = useState(room)
            const [removed, setRemoved] = useState(false)
            const [result, setResult] = useState('Ready')
            const [portal, setPortal] = useState(null)
            const search = useRef(null)
            const select = () => setResult('Opened')
            const actions = {
              alias: () => '',
              saveAlias: (_, title) => { setResult(title); setRemoved(title === 'Filtered') },
              pin: (_, value) => setRow({ ...row, pinned: value }),
              mute: (_, value) => setRow({ ...row, muted: value }),
              read: () => setRow({ ...row, unread: false }),
              room: (_, pane) => setResult(pane),
            }
            return <div className={listCss.scope + ' ' + layout.scope}>
              <PortalProvider container={portal}>
                <input ref={search} aria-label="Search chats" />
                <ul className={listCss['cwi-list']}>
                  {!removed && <ConversationRowControls row={row} open={open} toggle={toggle}
                    select={select} restoreFocus={() => search.current.focus()} actions={actions}
                    t={t} metadata="Space · Projects">
                    <button onClick={select}>{row.title}</button>
                  </ConversationRowControls>}
                </ul>
                <p data-following>Following row</p>
                <button style={{ position: 'fixed', top: 0, right: 0 }}
                  onClick={() => setRow({ ...row, room: { ...row.room, role: 'member' } })}>
                  Restrict invites
                </button>
                <p role="status">{result}</p>
                <div ref={setPortal} data-test-portal />
              </PortalProvider>
            </div>
          }
          createRoot(document.querySelector('#fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'conversation-menu.js',
      alias: Object.fromEntries(
        ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].map((name) => [
          name,
          requireUi.resolve(name),
        ]),
      ),
      write: false,
    })
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({
        viewport: { width: 390, height: 640 },
        hasTouch: true,
      })
      await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      const trigger = page.getByRole('button', { name: 'Options for Projects' })
      const row = page.getByRole('button', { name: 'Projects', exact: true })
      const search = page.getByRole('textbox', { name: 'Search chats' })
      const outside = page.getByRole('button', { name: 'Restrict invites' })
      const menu = page.getByRole('menu', { name: 'Options for Projects' })
      const edit = menu.getByRole('menuitem', { name: 'Edit local name' })
      const active = () => page.locator(':focus').innerText()
      const following = page.locator('[data-following]')
      const followingY = (await following.boundingBox())!.y

      await trigger.focus()
      expect(await trigger.getAttribute('aria-haspopup')).toBe('menu')
      await page.keyboard.press('ArrowUp')
      await expect.poll(active).toBe('Manage room')
      expect(
        await menu.evaluate((node: Element) => node.closest('[data-test-portal]') !== null),
      ).toBe(true)
      const openRow = await trigger.evaluate((node: Element) => ({
        row: getComputedStyle(node.parentElement!).backgroundColor,
        trigger: getComputedStyle(node).backgroundColor,
      }))
      expect(openRow.row).not.toBe('rgba(0, 0, 0, 0)')
      expect(openRow.trigger).toBe('rgba(0, 0, 0, 0)')
      expect((await following.boundingBox())!.y).toBeCloseTo(followingY, 0)
      expect(await trigger.getAttribute('aria-controls')).toBe(await menu.getAttribute('id'))
      expect(await menu.getByRole('group').getByRole('menuitem').count()).toBe(2)
      await page.keyboard.press('ArrowDown')
      expect(await active()).toBe('Open chat')
      await page.keyboard.press('End')
      expect(await active()).toBe('Manage room')
      await page.keyboard.press('Home')
      expect(await active()).toBe('Open chat')
      await page.keyboard.press('ArrowDown')
      expect(await active()).toBe('Edit local name')
      await page.keyboard.press('Enter')
      await menu.waitFor({ state: 'hidden' })
      const form = page.getByRole('form', { name: 'Edit local name' })
      const input = form.getByRole('textbox', { name: 'Local name' })
      expect(
        await form.evaluate((node: Element) => node.closest('[data-test-portal]') !== null),
      ).toBe(true)
      await expect
        .poll(() => input.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      expect(await trigger.getAttribute('aria-controls')).toBe(await form.getAttribute('id'))
      expect(await trigger.getAttribute('aria-haspopup')).toBe(null)
      await page.keyboard.press('Escape')
      await expect.poll(active).toBe('Edit local name')
      await page.keyboard.press('Escape')
      await expect
        .poll(() => trigger.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      await menu.waitFor({ state: 'hidden' })

      await row.focus()
      await page.keyboard.press('Shift+F10')
      await expect.poll(active).toBe('Open chat')
      await page.keyboard.press('Shift+Tab')
      await menu.waitFor({ state: 'hidden' })
      expect(await trigger.evaluate((node: Element) => node === document.activeElement)).toBe(true)
      await row.click({ button: 'right' })
      await expect.poll(active).toBe('Open chat')
      await page.keyboard.press('Tab')
      await menu.waitFor({ state: 'hidden' })
      expect(await outside.evaluate((node: Element) => node === document.activeElement)).toBe(true)

      const cdp = await page.context().newCDPSession(page)
      const bounds = (await row.boundingBox())!
      const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await menu.waitFor()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      expect(await page.getByRole('status').textContent()).toBe('Ready')
      expect(await menu.isVisible()).toBe(true)
      await outside.click()
      await menu.waitFor({ state: 'hidden' })
      await trigger.click()
      expect(await menu.getByRole('menuitem', { name: 'Invite' }).count()).toBe(0)
      const manage = menu.getByRole('menuitem', { name: 'Manage room' })
      await page.setViewportSize({ width: 390, height: 480 })
      await expect
        .poll(() =>
          manage.evaluate((node: Element) => {
            const rect = node.getBoundingClientRect()
            const hit = node.ownerDocument.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            )
            return Boolean(hit && (hit === node || node.contains(hit)))
          }),
        )
        .toBe(true)
      await page.setViewportSize({ width: 390, height: 640 })
      await manage.click()
      await menu.waitFor({ state: 'hidden' })
      expect(await page.getByRole('status').textContent()).toBe('manage')
      await trigger.click()
      await menu.getByRole('menuitem', { name: 'Pin chat' }).click()
      await expect
        .poll(() => trigger.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      await trigger.click()
      expect(await menu.getByRole('menuitem', { name: 'Unpin chat' }).isVisible()).toBe(true)
      await edit.click()
      await input.fill(' Filtered ')
      await input.press('Enter')
      await expect.poll(() => page.getByRole('status').textContent()).toBe('Filtered')
      await expect
        .poll(() => search.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
    } finally {
      await browser.close()
    }
  },
  30_000,
)
