import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const requireBrowserPlugin = createRequire(
  new URL('../../../../plugins/tool-browser/package.json', import.meta.url),
)
const requireUi = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = requireBrowserPlugin('playwright')
const chromiumReady = existsSync(chromium.executablePath())
const chromiumRequired =
  process.env['COWORKER_BROWSER_TEST_REQUIRED'] === '1' ||
  process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1'
if (!chromiumReady && chromiumRequired)
  throw new Error('Chromium is required for browser tests; run pnpm run browser:install chromium')

it.skipIf(!chromiumReady)(
  'dismisses hints independently of their dialog and announces a toast without moving focus',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useEffect, useRef, useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { PortalProvider } from './packages/ui/src/hooks/portal.tsx'
          import { ToastProvider, useToast } from './packages/ui/src/primitives/Toast.tsx'
          import { HoverCard, Tooltip } from './packages/ui/src/primitives/Hint.tsx'
          import './packages/ui/src/styles/web.css'

          function Dialog() {
            const dialog = useRef(null)
            const notify = useToast()
            useEffect(() => { dialog.current.showModal() }, [])
            return <dialog ref={dialog}>
              <button autoFocus>Initial focus</button>
              <div data-test="menu-scroll" style={{height: 70, overflow: 'auto'}}>
                <Tooltip content="More actions">
                  {props => <button {...props}>Menu</button>}
                </Tooltip>
                <div aria-hidden="true" style={{height: 150}} />
              </div>
              <HoverCard content="Full host node ID">
                {props => <button {...props}>Host</button>}
              </HoverCard>
              <button onClick={event => notify({ message: 'Copied', anchor: event.currentTarget })}>Copy</button>
            </dialog>
          }
          function Fixture() {
            const [container, setContainer] = useState(null)
            return <PortalProvider container={container}>
              <ToastProvider><Dialog /></ToastProvider>
              <div id="portal" ref={setContainer} />
            </PortalProvider>
          }
          createRoot(document.querySelector('#fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'hint-controls.js',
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
      page.setDefaultTimeout(15_000)
      await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      const dialog = page.getByRole('dialog')
      const menu = dialog.getByRole('button', { name: 'Menu' })
      await menu.waitFor()
      await page.keyboard.press('Tab')
      const tip = dialog.getByRole('tooltip', { name: 'More actions' })
      await tip.waitFor()
      expect(
        await tip.evaluate((node: Element) => {
          const style = getComputedStyle(node)
          return { background: style.backgroundColor, color: style.color }
        }),
      ).toEqual({ background: 'rgb(44, 44, 46)', color: 'rgb(255, 255, 255)' })
      expect(await menu.getAttribute('aria-describedby')).toBe(await tip.getAttribute('id'))
      const scroll = dialog.locator('[data-test="menu-scroll"]')
      await scroll.evaluate((element: HTMLElement) => {
        element.scrollTop = 85
      })
      await tip.waitFor({ state: 'detached', timeout: 10_000 })
      expect(await menu.getAttribute('aria-describedby')).toBeNull()
      expect(await menu.evaluate((node: Element) => node === document.activeElement)).toBe(true)
      await scroll.evaluate((element: HTMLElement) => {
        element.scrollTop = 0
      })
      await page.keyboard.press('Shift+Tab')
      await page.keyboard.press('Tab')
      await tip.waitFor()
      await page.keyboard.press('Escape')
      await tip.waitFor({ state: 'hidden' })
      expect(await dialog.isVisible()).toBe(true)
      expect(await menu.evaluate((node: Element) => node === document.activeElement)).toBe(true)

      const host = dialog.getByRole('button', { name: 'Host' })
      const card = dialog.getByText('Full host node ID')
      await host.hover()
      await card.waitFor()
      await card.hover()
      expect(await card.isVisible()).toBe(true)
      await host.click()
      expect(await host.getAttribute('aria-expanded')).toBe('true')
      await dialog.getByRole('button', { name: 'Initial focus' }).click()
      await card.waitFor({ state: 'hidden' })
      await host.focus()
      await page.keyboard.press('Enter')
      await card.waitFor()
      await page.keyboard.press('Escape')
      await card.waitFor({ state: 'hidden' })
      expect(await host.getAttribute('aria-expanded')).toBe('false')

      const copy = dialog.getByRole('button', { name: 'Copy' })
      await copy.click()
      const toast = dialog.getByRole('status')
      await toast.getByText('Copied').waitFor()
      expect(await copy.evaluate((node: Element) => node === document.activeElement)).toBe(true)
      await toast.getByText('Copied').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    } finally {
      await browser.close()
    }
  },
  45_000,
)
