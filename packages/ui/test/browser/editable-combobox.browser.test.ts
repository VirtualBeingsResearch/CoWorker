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
  'keeps editable values, native form submission, and option selection in a dialog',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { EditableCombobox } from './packages/ui/src/primitives/index.ts'
          import { PortalProvider } from './packages/ui/src/hooks/portal.tsx'
          import './packages/ui/src/styles/web.css'

          const options = [
            { value: 'alpha', label: 'Recommended' },
            { value: 'beta', detail: 'Catalog' },
            ...Array.from({ length: 24 }, (_, index) => ({ value: 'entry-' + index })),
          ]
          function Form() {
            const [value, setValue] = useState('alpha')
            const [submitted, setSubmitted] = useState('')
            return <form onSubmit={event => {
              event.preventDefault()
              setSubmitted(new FormData(event.currentTarget).get('model'))
            }}>
              <button type="button">Outside</button>
              <div style={{ overflow: 'hidden', width: 225 }}>
                <label htmlFor="model">Model ID</label>
                <EditableCombobox id="model" name="model" value={value} onChange={setValue}
                  options={options} toggleLabel="Show catalog" emptyMessage="Custom ID is allowed"
                  normalize={next => next.toLowerCase()} required maxLength={24} />
              </div>
              <button>Save</button>
              <output aria-label="Submitted value">{submitted}</output>
            </form>
          }
          const dialog = document.querySelector('dialog')
          createRoot(dialog).render(<PortalProvider container={document.body}><Form /></PortalProvider>)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'editable-combobox.js',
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
      const page = await browser.newPage({ viewport: { width: 390, height: 640 } })
      await page.setContent('<main data-cw-theme="web"><dialog></dialog></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      await page.locator('dialog form').waitFor({ state: 'attached' })
      await page.locator('dialog').evaluate((dialog: HTMLDialogElement) => dialog.showModal())

      const combo = page.getByRole('combobox', { name: 'Model ID' })
      const list = page.getByRole('dialog').getByRole('listbox')
      const submitted = page.getByRole('status', { name: 'Submitted value' })
      const toggle = page.getByRole('button', { name: 'Show catalog' })
      await combo.focus()
      await list.waitFor()
      expect(await list.getByRole('option', { selected: true }).innerText()).toContain('alpha')
      await combo.press('ArrowUp')
      expect(await combo.getAttribute('aria-activedescendant')).toBe('model-option-25')
      expect(await list.evaluate((menu: HTMLElement) => menu.scrollTop)).toBeGreaterThan(0)
      expect(await page.locator('dialog').evaluate((dialog: HTMLElement) => dialog.scrollTop)).toBe(
        0,
      )
      await combo.press('ArrowDown')
      expect(await combo.getAttribute('aria-activedescendant')).toBe('model-option-0')
      expect(await list.evaluate((menu: HTMLElement) => menu.scrollTop)).toBe(0)
      await combo.press('ArrowDown')
      expect(await combo.getAttribute('aria-activedescendant')).toBe('model-option-1')
      await combo.press('Enter')
      await list.waitFor({ state: 'detached' })
      expect(await combo.inputValue()).toBe('beta')
      expect(await submitted.textContent()).toBe('')
      expect(await combo.evaluate((input: HTMLInputElement) => input.matches(':focus'))).toBe(true)

      await combo.fill('RecoMMended')
      await list.waitFor()
      expect(await combo.inputValue()).toBe('recommended')
      expect(await list.getByRole('option').count()).toBe(1)
      await combo.press('Escape')
      await list.waitFor({ state: 'detached' })
      expect(await page.getByRole('dialog').isVisible()).toBe(true)
      expect(await combo.inputValue()).toBe('recommended')
      await toggle.click()
      expect(await list.getByRole('option').count()).toBe(26)
      await list.getByRole('option', { name: /beta/ }).click()
      await list.waitFor({ state: 'detached' })
      expect(await combo.inputValue()).toBe('beta')

      await combo.fill('custom/ID')
      expect(await list.getByRole('status').textContent()).toBe('Custom ID is allowed')
      await combo.press('Enter')
      expect(await submitted.textContent()).toBe('custom/id')
      await combo.fill('')
      expect(await combo.evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(
        true,
      )
      expect(await combo.getAttribute('maxlength')).toBe('24')
      await page.getByRole('button', { name: 'Outside' }).click()
      await list.waitFor({ state: 'detached' })
    } finally {
      await browser.close()
    }
  },
  45_000,
)
