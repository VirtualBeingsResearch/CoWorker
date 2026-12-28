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
  'exposes native table headers and a keyboard-scrollable region only when content overflows',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { DataTable } from './packages/ui/src/patterns/DataTable.tsx'
          import './packages/ui/src/styles/web.css'
          function Fixture() {
            const [rows, setRows] = useState([{ model: 'Example model', tokens: 120 }])
            return <>
              <h2 id="model-title">Model usage</h2>
              <div style={{ display: 'flex' }}>
                <DataTable
                  labelledBy="model-title"
                  rows={rows}
                  rowKey={row => row.model}
                  empty="No model calls"
                  className="model-table"
                  columns={[
                    { id: 'model', header: 'Model', cell: row => row.model, rowHeader: true },
                    { id: 'tokens', header: 'Tokens', cell: row => row.tokens, sort: 'descending' },
                  ]}
                />
              </div>
              <button onClick={() => setRows([])}>Clear</button>
            </>
          }
          createRoot(document.querySelector('#fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'data-table.js',
      alias: {
        react: requireUi.resolve('react'),
        'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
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
      await page.addStyleTag({ content: '.model-table { min-inline-size: 420px; }' })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })

      const table = page.getByRole('table', { name: 'Model usage' })
      const scroller = page.getByRole('region', { name: 'Model usage' })
      await scroller.waitFor({ state: 'visible' })
      expect(
        await table.getByRole('columnheader', { name: 'Tokens' }).getAttribute('aria-sort'),
      ).toBe('descending')
      expect(
        await table.getByRole('rowheader', { name: 'Example model' }).getAttribute('scope'),
      ).toBe('row')
      expect(await table.getByRole('cell', { name: '120' }).textContent()).toBe('120')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(240)
      await page.keyboard.press('Tab')
      expect(await scroller.evaluate((element: Element) => element.matches(':focus-visible'))).toBe(
        true,
      )
      await page.keyboard.press('ArrowRight')
      await expect
        .poll(() => scroller.evaluate((element: Element) => element.scrollLeft))
        .toBeGreaterThan(0)

      await page.setViewportSize({ width: 800, height: 640 })
      await scroller.waitFor({ state: 'detached' })
      expect(await table.locator('..').getAttribute('tabindex')).toBeNull()
      await page.getByRole('button', { name: 'Clear' }).click()
      expect(
        await table.getByRole('cell', { name: 'No model calls' }).getAttribute('colspan'),
      ).toBe('2')
    } finally {
      await browser.close()
    }
  },
  45_000,
)
