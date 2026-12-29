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
  'keeps the inline confirmation open and locked until an async action settles',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { ConfirmAction } from './packages/ui/src/patterns/ConfirmAction.tsx'
          import './packages/ui/src/styles/web.css'

          function Fixture() {
            const [calls, setCalls] = useState(0)
            return <main data-cw-theme="web">
              <ConfirmAction
                label="Retire"
                question="Retire this room?"
                confirmLabel="Confirm"
                cancelLabel="Cancel"
                action={() => {
                  setCalls((count) => count + 1)
                  return new Promise((resolve) => { window.__confirmRelease = resolve })
                }}
              />
              <output data-test="calls">{calls}</output>
            </main>
          }
          createRoot(document.getElementById('fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'confirm-action.js',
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

      await page.getByRole('button', { name: 'Retire' }).click()
      await page.getByText('Retire this room?').waitFor()
      await page.getByRole('button', { name: 'Confirm' }).click()

      // The action has started, but its promise has not settled: the
      // confirmation must remain here with both actions and Escape locked.
      await page.getByText('Retire this room?').waitFor()
      expect(await page.getByRole('button', { name: 'Confirm' }).isDisabled()).toBe(true)
      expect(await page.getByRole('button', { name: 'Cancel' }).isDisabled()).toBe(true)
      expect(await page.locator('[data-test="calls"]').textContent()).toBe('1')
      await page.keyboard.press('Escape')
      expect(await page.getByText('Retire this room?').isVisible()).toBe(true)

      await page.evaluate(() => {
        ;(window as unknown as { __confirmRelease?: () => void }).__confirmRelease?.()
      })
      await page.getByText('Retire this room?').waitFor({ state: 'detached' })
      const trigger = page.getByRole('button', { name: 'Retire' })
      await trigger.waitFor()
      expect(await trigger.isEnabled()).toBe(true)
      await expect
        .poll(() => trigger.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      expect(await page.locator('[data-test="calls"]').textContent()).toBe('1')
    } finally {
      await browser.close()
    }
  },
  30_000,
)
