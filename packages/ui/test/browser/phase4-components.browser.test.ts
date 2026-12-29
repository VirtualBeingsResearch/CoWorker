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
  'drives Chip, TagInput, CopyButton, Tabs, ProgressBar, Pagination, and DataTable interactions',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { Chip, ProgressBar, TabPanel, Tabs } from './packages/ui/src/primitives/index.js'
          import {
            CopyButton,
            DataTable,
            Pagination,
            SectionCard,
            TagInput,
          } from './packages/ui/src/patterns/index.js'
          import './packages/ui/src/styles/web.css'

          let copiedValue = ''
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (text) => {
                copiedValue = text
              },
            },
          })
          ;(window as unknown as { __copied: () => string }).__copied = () => copiedValue

          function Suite() {
            const [formSubmits, setFormSubmits] = useState(0)
            const [tags, setTags] = useState(['one', 'one'])
            const [chipClicks, setChipClicks] = useState(0)
            const [chipRemoved, setChipRemoved] = useState(false)
            const [tab, setTab] = useState<'alpha' | 'beta'>('alpha')
            const [sort, setSort] = useState<'ascending' | 'descending'>('ascending')
            const [selected, setSelected] = useState('r1')
            const [rowActions, setRowActions] = useState(0)
            const [page, setPage] = useState(1)
            const rows =
              sort === 'ascending'
                ? [
                    { id: 'r1', name: 'Alpha' },
                    { id: 'r2', name: 'Beta' },
                  ]
                : [
                    { id: 'r2', name: 'Beta' },
                    { id: 'r1', name: 'Alpha' },
                  ]
            return (
              <main>
                <form
                  onSubmit={(event) => {
                    event.preventDefault()
                    setFormSubmits((n) => n + 1)
                  }}
                >
                  <TagInput
                    values={tags}
                    onChange={setTags}
                    allowDuplicates
                    addLabel="Add item"
                    removeLabel={(v) => 'Remove ' + v}
                    validate={(candidate) => (candidate === 'bad' ? 'Rejected' : undefined)}
                  />
                </form>
                <span data-test="submits">{formSubmits}</span>
                <span data-test="tags">{tags.join(',')}</span>
                {!chipRemoved && (
                  <Chip
                    tone="warning"
                    onClick={() => setChipClicks((n) => n + 1)}
                    onRemove={() => setChipRemoved(true)}
                    removeLabel="Drop chip"
                  >
                    Split chip
                  </Chip>
                )}
                <span data-test="chip-clicks">{chipClicks}</span>
                <CopyButton
                  value={async () => 'secret-token'}
                  label="Copy token"
                  copiedLabel="Copied token"
                  copyingLabel="Copying..."
                  resetDelayMs={500}
                />
                <SectionCard title="Metrics" badge={{ label: 'Live', tone: 'success' }}>
                  <ProgressBar value={65} max={100} label="Quota" valueText="65%" tone="warning" />
                  <Tabs
                    tabsId="suite-tabs"
                    label="Views"
                    value={tab}
                    onChange={setTab}
                    options={[
                      { value: 'alpha', label: 'Alpha', count: 2 },
                      { value: 'beta', label: 'Beta' },
                    ]}
                  />
                  <TabPanel tabsId="suite-tabs" value="alpha" active={tab === 'alpha'}>
                    Alpha view
                  </TabPanel>
                  <TabPanel tabsId="suite-tabs" value="beta" active={tab === 'beta'}>
                    Beta view
                  </TabPanel>
                  <DataTable
                    label="Entries"
                    rows={rows}
                    rowKey={(row) => row.id}
                    empty="None"
                    selectedRowKey={selected}
                    onRowClick={(row) => setSelected(row.id)}
                    columns={[
                      {
                        id: 'name',
                        header: 'Name',
                        sortable: true,
                        sort,
                        onSort: () =>
                          setSort((current) =>
                            current === 'ascending' ? 'descending' : 'ascending',
                          ),
                        cell: (row) => row.name,
                      },
                      {
                        id: 'act',
                        header: 'Act',
                        cell: (row) => (
                          <button
                            type="button"
                            data-test={'act-' + row.id}
                            onClick={() => setRowActions((n) => n + 1)}
                          >
                            Ping
                          </button>
                        ),
                      },
                    ]}
                  />
                  <span data-test="selected">{selected}</span>
                  <span data-test="row-actions">{rowActions}</span>
                  <Pagination
                    mode="pages"
                    page={page}
                    totalPages={3}
                    onPageChange={setPage}
                    prevLabel="Prev"
                    nextLabel="Next"
                    summary={'Page ' + page}
                  />
                </SectionCard>
              </main>
            )
          }

          createRoot(document.querySelector('#fixture')!).render(<Suite />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'phase4.js',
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
      const page = await browser.newPage({ viewport: { width: 1024, height: 768 } })
      await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })

      // TagInput inside an outer form: IME Enter does not commit, regular Enter adds without submitting outer form.
      const entry = page.locator('[data-cw-tag-input] input')
      await entry.fill('bad')
      await entry.press('Enter')
      expect((await page.locator('[data-cw-tag-input] [role="alert"]').textContent())?.trim()).toBe(
        'Rejected',
      )
      await entry.fill('two')
      expect(await page.locator('[data-cw-tag-input] [role="alert"]').count()).toBe(0)
      await entry.dispatchEvent('compositionstart')
      await entry.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      await entry.dispatchEvent('compositionend')
      expect(await page.locator('[data-test="tags"]').textContent()).toBe('one,one')
      await entry.dispatchEvent('keyup', { key: 'Enter' })
      await entry.press('Enter')
      expect(await page.locator('[data-test="tags"]').textContent()).toBe('one,one,two')
      expect(await page.locator('[data-test="submits"]').textContent()).toBe('0')
      // Removing one duplicate removes only that index.
      await page.getByRole('button', { name: 'Remove one' }).first().click()
      expect(await page.locator('[data-test="tags"]').textContent()).toBe('one,two')

      // Split Chip activates and removes independently without nested buttons.
      await page.getByRole('button', { name: 'Split chip' }).click()
      expect(await page.locator('[data-test="chip-clicks"]').textContent()).toBe('1')
      await page.getByRole('button', { name: 'Drop chip' }).click()
      expect(await page.getByRole('button', { name: 'Split chip' }).count()).toBe(0)

      // CopyButton pulls asynchronously and reports copied state.
      const copyBtn = page.getByRole('button', { name: 'Copy token' })
      await copyBtn.click()
      await page.getByRole('button', { name: 'Copied token' }).waitFor()
      expect(
        await page.evaluate(() => (window as unknown as { __copied: () => string }).__copied()),
      ).toBe('secret-token')

      // Tabs arrow-key navigation updates panel.
      const alphaTab = page.getByRole('tab', { name: /Alpha/ })
      await alphaTab.focus()
      await page.keyboard.press('ArrowRight')
      await page.getByRole('tabpanel', { name: 'Beta' }).waitFor()

      // DataTable sorting, row selection, and inner button isolation.
      const sortBtn = page.getByRole('button', { name: 'Name' })
      expect(
        await sortBtn.locator('svg').evaluate((node: Element) => getComputedStyle(node).transform),
      ).toBe('none')
      await sortBtn.click()
      expect(await page.locator('tbody tr').first().textContent()).toContain('Beta')
      // Clicking an inner button must not switch selectedRowKey.
      await page.locator('[data-test="act-r2"]').click()
      expect(await page.locator('[data-test="row-actions"]').textContent()).toBe('1')
      expect(await page.locator('[data-test="selected"]').textContent()).toBe('r1')
      // Clicking the row itself selects it.
      await page.locator('tbody tr').first().click()
      expect(await page.locator('[data-test="selected"]').textContent()).toBe('r2')

      // Pagination advances pages.
      await page.getByRole('button', { name: 'Next' }).click()
      expect(await page.locator('[data-cw-pagination] [role="status"]').textContent()).toBe(
        'Page 2',
      )
    } finally {
      await browser.close()
    }
  },
  60_000,
)
