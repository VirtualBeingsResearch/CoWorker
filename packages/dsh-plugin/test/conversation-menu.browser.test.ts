import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { chromiumReady } from './browser-gate.js'
import { conversationLocale } from '../src/client/conversationLocale.js'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const requirePlugin = createRequire(new URL('../package.json', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const { chromium } = requirePlugin('playwright')
const ready = chromiumReady(chromium)
const en = conversationLocale(0)

/** A CI-friendly poll window; the 5s default can expire on loaded runners. */
function poll<T>(read: () => T | Promise<T>) {
  return expect.poll(read, { timeout: 8_000 })
}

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
              remove: async () => true,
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
      const active = () =>
        page.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText?.trim() ?? '')
      const following = page.locator('[data-following]')
      const followingY = (await following.boundingBox())!.y

      await trigger.focus()
      expect(await trigger.getAttribute('aria-haspopup')).toBe('menu')
      await page.keyboard.press('ArrowUp')
      await poll(active).toBe('Manage room')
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
      await poll(() => input.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )
      expect(await trigger.getAttribute('aria-controls')).toBe(await form.getAttribute('id'))
      expect(await trigger.getAttribute('aria-haspopup')).toBe(null)
      await page.keyboard.press('Escape')
      await poll(active).toBe('Edit local name')
      await page.keyboard.press('Escape')
      await poll(() => trigger.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )
      await menu.waitFor({ state: 'hidden' })

      await row.focus()
      await page.keyboard.press('Shift+F10')
      await poll(active).toBe('Open chat')
      await page.keyboard.press('Shift+Tab')
      await menu.waitFor({ state: 'hidden' })
      expect(await trigger.evaluate((node: Element) => node === document.activeElement)).toBe(true)
      await row.click({ button: 'right' })
      await poll(active).toBe('Open chat')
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
      await poll(() =>
        manage.evaluate((node: Element) => {
          const rect = node.getBoundingClientRect()
          const hit = node.ownerDocument.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          )
          return Boolean(hit && (hit === node || node.contains(hit)))
        }),
      ).toBe(true)
      await page.setViewportSize({ width: 390, height: 640 })
      await manage.click()
      await menu.waitFor({ state: 'hidden' })
      expect(await page.getByRole('status').textContent()).toBe('manage')
      await trigger.click()
      await menu.getByRole('menuitem', { name: 'Pin chat' }).click()
      await poll(() => trigger.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )
      await trigger.click()
      expect(await menu.getByRole('menuitem', { name: 'Unpin chat' }).isVisible()).toBe(true)
      await edit.click()
      await input.fill(' Filtered ')
      await input.press('Enter')
      await poll(() => page.getByRole('status').textContent()).toBe('Filtered')
      await poll(() => search.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )
    } finally {
      await browser.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'deletes a private chat after confirmation and keeps failed attempts retryable',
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

          const strings = { ...conversationLocale(0), 'rooms.cancel': 'Cancel' }
          const t = (key, args) => (strings[key] ?? key).replace('{name}', args?.name ?? '')
          const row = {
            key: '["dm","paired","Lin"]', kind: 'direct', title: 'Lin', subtitle: 'Workstation',
            preview: 'Hello', pinned: false, muted: false, unread: true,
            peer: { nodeId: 'paired', name: 'Workstation', endpoint: 'https://example.test', actors: ['Lin'] },
            actor: 'Lin',
          }
          function Fixture() {
            const [open, toggle] = useState(false)
            const [removed, setRemoved] = useState(false)
            const [outcome, setOutcome] = useState('success')
            const [status, setStatus] = useState('Ready')
            const [calls, setCalls] = useState(0)
            const [portal, setPortal] = useState(null)
            const search = useRef(null)
            const select = () => setStatus('Opened')
            const actions = {
              alias: () => '',
              saveAlias: () => {},
              pin: () => {},
              mute: () => {},
              read: () => {},
              room: () => {},
              remove: async () => {
                setCalls((count) => count + 1)
                await new Promise((resolve) => setTimeout(resolve, 200))
                if (outcome === 'failure') {
                  setStatus('Failed')
                  return false
                }
                setRemoved(true)
                setStatus('Deleted')
                return true
              },
            }
            return <div className={listCss.scope + ' ' + layout.scope}>
              <PortalProvider container={portal}>
                <input ref={search} aria-label="Search chats" />
                <ul className={listCss['cwi-list']}>
                  {!removed && <ConversationRowControls row={row} open={open} toggle={toggle}
                    select={select} restoreFocus={() => search.current.focus()} actions={actions}
                    t={t} metadata="Direct message · Workstation">
                    <button onClick={select}>{row.title}</button>
                  </ConversationRowControls>}
                </ul>
                <button onClick={() => setOutcome('failure')}>Fail next delete</button>
                <button onClick={() => setOutcome('success')}>Succeed next delete</button>
                <p role="status">{status}</p>
                <p data-calls>{calls}</p>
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
      outfile: 'private-chat-delete.js',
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
      const page = await browser.newPage({ viewport: { width: 390, height: 640 } })
      await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      const trigger = page.getByRole('button', { name: 'Options for Lin' })
      const search = page.getByRole('textbox', { name: 'Search chats' })
      const menu = page.getByRole('menu', { name: 'Options for Lin' })
      const dialog = page.getByRole('group', { name: en['conversations.deleteConfirm'] })
      const confirm = dialog.getByRole('button', {
        name: en['conversations.deleteAction'],
        exact: true,
      })
      const active = () =>
        page.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText?.trim() ?? '')

      await trigger.click()
      await menu.getByRole('menuitem', { name: en['conversations.delete'] }).click()
      await menu.waitFor({ state: 'hidden' })
      await poll(active).toBe('Cancel')
      expect(await dialog.isVisible()).toBe(true)
      expect(await trigger.getAttribute('aria-controls')).toBe(await dialog.getAttribute('id'))
      expect(await trigger.getAttribute('aria-haspopup')).toBe(null)
      await page.keyboard.press('Escape')
      await menu.waitFor()
      await poll(active).toBe(en['conversations.delete']!)
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      await poll(() => trigger.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )

      await page.getByRole('button', { name: 'Fail next delete' }).click()
      await trigger.click()
      await menu.getByRole('menuitem', { name: en['conversations.delete'] }).click()
      await confirm.click()
      await poll(() => confirm.isDisabled()).toBe(true)
      const alert = dialog.getByRole('alert')
      await alert.waitFor()
      expect(await alert.textContent()).toBe(en['conversations.deleteFailed'])
      expect(await confirm.isDisabled()).toBe(false)
      expect(await page.getByRole('status').textContent()).toBe('Failed')
      await poll(active).toBe(en['conversations.deleteAction']!)
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await poll(active).toBe(en['conversations.delete']!)
      await page.keyboard.press('Escape')
      await poll(() => trigger.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )

      await page.getByRole('button', { name: 'Succeed next delete' }).click()
      await trigger.click()
      await menu.getByRole('menuitem', { name: en['conversations.delete'] }).click()
      await confirm.click()
      await poll(() => confirm.isDisabled()).toBe(true)
      await poll(() => page.getByRole('status').textContent()).toBe('Deleted')
      await poll(() => search.evaluate((node: Element) => node === document.activeElement)).toBe(
        true,
      )
      expect(await page.getByRole('button', { name: 'Options for Lin' }).count()).toBe(0)
      expect(await page.locator('[data-calls]').textContent()).toBe('2')
    } finally {
      await browser.close()
    }
  },
  30_000,
)
