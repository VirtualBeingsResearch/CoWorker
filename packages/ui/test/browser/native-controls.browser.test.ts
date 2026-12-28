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
  'keeps switch and segmented control keyboard, focus, and form behavior',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { SegmentedControl } from './packages/ui/src/primitives/SegmentedControl.tsx'
          import { Switch } from './packages/ui/src/primitives/Switch.tsx'
          import './packages/ui/src/styles/web.css'
          function Fixture() {
            const [value, setValue] = useState('full')
            return <>
              <form onSubmit={event => event.preventDefault()}>
                <Switch name="enabled">Enable alerts</Switch>
                <Switch name="unavailable" disabled>Unavailable flag</Switch>
                <SegmentedControl name="mode" label="Report mode" value={value} onChange={setValue}
                  options={[
                    { value: 'full', label: 'A detailed full report', description: 'Includes all events' },
                    { value: 'locked', label: 'Restricted report', disabled: true },
                    { value: 'summary', label: 'A short summary report' },
                  ]} />
                <button type="reset">Reset</button>
              </form>
              <SegmentedControl label="Separate mode" value="locked" onChange={() => {}}
                options={[{ value: 'locked', label: 'Second control choice' }]} />
            </>
          }
          createRoot(document.querySelector('#fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'native-controls.js',
      alias: {
        react: requireUi.resolve('react'),
        'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
        'react-dom': requireUi.resolve('react-dom'),
        'react-dom/client': requireUi.resolve('react-dom/client'),
      },
      write: false,
    })
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 240, height: 640 } })
      await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      const toggle = page.getByRole('switch', { name: 'Enable alerts' })
      await toggle.waitFor({ state: 'visible' })
      await page.keyboard.press('Tab')
      expect(await toggle.evaluate((el: Element) => el.matches(':focus-visible'))).toBe(true)
      await page.keyboard.press('Space')
      expect(await toggle.isChecked()).toBe(true)
      expect(await page.getByRole('switch', { name: 'Unavailable flag' }).isDisabled()).toBe(true)

      const group = page.getByRole('radiogroup', { name: 'Report mode' })
      const full = group.getByRole('radio', { name: 'A detailed full report' })
      const summary = group.getByRole('radio', { name: 'A short summary report' })
      await page.keyboard.press('Tab')
      expect(await full.evaluate((el: Element) => el === document.activeElement)).toBe(true)
      await page.keyboard.press('ArrowRight')
      expect(await summary.isChecked()).toBe(true)
      expect(await summary.evaluate((el: Element) => el.matches(':focus-visible'))).toBe(true)
      expect(await page.getByRole('radio', { name: 'Second control choice' }).isChecked()).toBe(
        true,
      )
      const bounds = await group
        .locator('[data-cw-segment-surface]')
        .evaluateAll((items: Element[]) => items.map((item) => item.getBoundingClientRect().top))
      expect(new Set(bounds).size).toBeGreaterThan(1)
      expect(
        await page
          .locator('form')
          .evaluate((form: HTMLFormElement) => Object.fromEntries(new FormData(form))),
      ).toEqual({
        enabled: 'on',
        mode: 'summary',
      })
      await page.getByRole('button', { name: 'Reset' }).click()
      expect(await toggle.isChecked()).toBe(false)
    } finally {
      await browser.close()
    }
  },
  45_000,
)
