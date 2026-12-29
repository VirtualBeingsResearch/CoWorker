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
  'keeps native disclosure and exposes only overflowing technical content as keyboard scroll regions',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { CodeSurface } from './packages/ui/src/primitives/CodeSurface.tsx'
          import { DisclosureRow } from './packages/ui/src/primitives/DisclosureRow.tsx'
          import { JsonTree } from './packages/ui/src/primitives/JsonTree.tsx'
          import './packages/ui/src/styles/web.css'

          function Fixture() {
            const [open, setOpen] = useState(false)
            const payload = { data: { metadata: ['example', null] } }
            return <>
              <DisclosureRow open={open} onToggle={event => setOpen(event.currentTarget.open)} summary="Technical details">
                <CodeSurface label="Short log" text="Short pristine log" />
                <JsonTree label="Payload" value={payload} />
                <CodeSurface label="Long log" text={'Sample detail: ' + 'one '.repeat(1200)} />
              </DisclosureRow>
              <button onClick={() => setOpen(true)}>Open externally</button>
            </>
          }
          createRoot(document.querySelector('#fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'disclosure-code.js',
      alias: {
        react: requireUi.resolve('react'),
        'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
        'react-dom/client': requireUi.resolve('react-dom/client'),
      },
      write: false,
    })
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 750 }, hasTouch: true })
      await page.setContent('<main id="fixture" data-cw-theme="web"></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })

      const disclosure = page.locator('details').first()
      await disclosure.locator('> summary').press('Enter')
      await expect.poll(() => disclosure.getAttribute('open')).toBe('')
      expect(
        await page.getByText('Short pristine log').locator('..').getAttribute('tabindex'),
      ).toBeNull()
      const branch = page.locator('summary').filter({ hasText: '"data"' })
      expect(await page.getByText('"metadata"').count()).toBe(0)
      await branch.press('Space')
      await page.locator('summary').filter({ hasText: '"metadata"' }).press('Enter')
      await page.getByText('"example"', { exact: true }).waitFor({ state: 'visible' })
      expect(await disclosure.getAttribute('open')).toBe('')

      const log = page.getByRole('region', { name: 'Long log' })
      await log.focus()
      await page.keyboard.press('PageDown')
      await expect
        .poll(() => log.evaluate((element: HTMLElement) => element.scrollTop))
        .toBeGreaterThan(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
      await disclosure.locator('> summary').press('Space')
      await expect.poll(() => disclosure.getAttribute('open')).toBeNull()
      await page.getByRole('button', { name: 'Open externally' }).click()
      await page.getByText('"example"', { exact: true }).waitFor({ state: 'visible' })
    } finally {
      await browser.close()
    }
  },
  45_000,
)
