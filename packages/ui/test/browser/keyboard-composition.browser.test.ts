import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const requireBrowserPlugin = createRequire(
  new URL('../../../../plugins/tool-browser/package.json', import.meta.url),
)
const requireUi = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = requireBrowserPlugin('playwright')
const available = existsSync(chromium.executablePath())
const chromiumRequired =
  process.env['COWORKER_BROWSER_TEST_REQUIRED'] === '1' ||
  process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1'
if (!available && chromiumRequired)
  throw new Error('Chromium is required for browser tests; run pnpm run browser:install chromium')

let browser: Awaited<ReturnType<typeof chromium.launch>>
let code: string
let css: string

beforeAll(async () => {
  if (!available) return
  const bundle = await build({
    stdin: {
      contents: `
        import { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { PortalProvider } from './packages/ui/src/hooks/portal.tsx'
        import { ChatComposer } from './packages/ui/src/patterns/Chat.tsx'
        import { composerDocumentFromText } from './packages/ui/src/patterns/composerDocument.ts'
        import { EditableCombobox } from './packages/ui/src/primitives/EditableCombobox.tsx'
        import { Tooltip } from './packages/ui/src/primitives/Hint.tsx'
        import { Menu, MenuRow } from './packages/ui/src/primitives/Menu.tsx'
        import { Modal } from './packages/ui/src/primitives/Modal.tsx'
        import { Select } from './packages/ui/src/primitives/Select.tsx'
        import './packages/ui/src/styles/web.css'

        const options = [{value: 'first', label: '第一项'}, {value: 'second', label: '第二项'}]
        function Fixture() {
          const [portal, setPortal] = useState(null)
          const [open, setOpen] = useState(true)
          const [menuOpen, setMenuOpen] = useState(false)
          const [selected, setSelected] = useState('first')
          const [editable, setEditable] = useState('first')
          const [sends, setSends] = useState(0)
          const [activations, setActivations] = useState(0)
          const [allowSend, setAllowSend] = useState(false)
          const [composerDoc, setComposerDoc] = useState(() => composerDocumentFromText('草稿'))
          return <PortalProvider container={portal}>
            {open && <Modal aria-label="Fixture" onDismiss={() => setOpen(false)}>
              <Select aria-label="Choices" value={selected} onChange={setSelected}
                options={options} search={{label: 'Find choices', emptyMessage: 'No matches'}} />
              <EditableCombobox aria-label="Editable model" id="model" value={editable}
                onChange={setEditable} options={options} toggleLabel="All models" emptyMessage="No models" />
              <Tooltip content="Field help">
                {trigger => <input {...trigger} aria-label="Hint field" />}
              </Tooltip>
              <input aria-label="Plain field" />
              <button type="button" onClick={() => setMenuOpen(true)}>Show menu</button>
              {menuOpen && <Menu onDismiss={() => setMenuOpen(false)}>
                <MenuRow onClick={() => setActivations(n => n + 1)}>Action</MenuRow>
              </Menu>}
              <output aria-label="Activations">{activations}</output>
              <button type="button" onClick={() => setAllowSend(true)}>Enable send</button>
              <ChatComposer
                onSubmit={event => { event.preventDefault(); setSends(n => n + 1) }}
                editor={{
                  id: 'message',
                  value: composerDoc,
                  onChange: setComposerDoc,
                  readOnly: !allowSend,
                  'aria-label': 'Message',
                  'aria-describedby': 'hint',
                }}
                label={<label htmlFor="message">Message</label>}
                send={{disabled: !allowSend, children: 'Send'}}>
                <p id="hint">Delivery info</p>
              </ChatComposer>
              <output aria-label="Sent">{sends}</output>
            </Modal>}
            <div ref={setPortal} />
          </PortalProvider>
        }
        createRoot(document.querySelector('#fixture')).render(<Fixture />)
      `,
      loader: 'tsx',
      resolveDir: repo,
    },
    alias: Object.fromEntries(
      ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].map((name) => [
        name,
        requireUi.resolve(name),
      ]),
    ),
    bundle: true,
    jsx: 'automatic',
    outfile: 'composition-controls.js',
    write: false,
  })
  code = bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  css = bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
})

afterAll(async () => {
  await browser?.close()
})

async function open() {
  const page = await browser.newPage({ viewport: { width: 500, height: 740 } })
  page.setDefaultTimeout(15_000)
  await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: code })
  await page.getByRole('dialog').waitFor()
  return page
}

// Wait beyond a frame to model an engine that delivers the closing key in a later task.
async function endComposition(locator: ReturnType<Awaited<ReturnType<typeof open>>['locator']>) {
  const focused = await locator.evaluate(async (node: Element) => {
    if (node.ownerDocument.activeElement !== node) return false
    for (const type of ['compositionstart', 'compositionend']) {
      node.dispatchEvent(new CompositionEvent(type, { data: '中', bubbles: true }))
    }
    await new Promise((resolve) => setTimeout(resolve, 65))
    return node.ownerDocument.activeElement === node
  })
  expect(focused, 'the composing control still owns the keyboard').toBe(true)
}

it.skipIf(!available)(
  'guards search and editable selection on delayed Enter and Escape',
  async () => {
    const page = await open()
    try {
      const select = page.getByRole('combobox', { name: 'Choices' })
      await select.focus()
      await page.keyboard.press('Enter')
      const search = page.getByRole('combobox', { name: 'Find choices' })
      await search.waitFor()
      await search.fill('第二')
      await endComposition(search)
      await page.keyboard.press('Enter')
      expect(await search.isVisible()).toBe(true)
      await page.keyboard.press('Enter')
      await search.waitFor({ state: 'hidden' })
      expect(await select.inputValue()).toBe('第二项')

      const editable = page.getByRole('combobox', { name: 'Editable model' })
      const models = page.getByRole('listbox', { name: 'Editable model' })
      const secondModel = models.getByRole('option', { name: '第二项' })
      await editable.focus()
      await secondModel.waitFor()
      await page.keyboard.press('ArrowDown')
      await endComposition(editable)
      await page.keyboard.press('Enter')
      expect(await editable.inputValue()).toBe('first')
      await page.keyboard.press('Enter')
      expect(await editable.inputValue()).toBe('second')

      // Reopen by keyboard while the input still has focus after selection.
      await page.keyboard.press('ArrowDown')
      await secondModel.waitFor()
      await endComposition(editable)
      await page.keyboard.press('Escape')
      expect(await models.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await models.waitFor({ state: 'hidden' })
      expect(await page.getByRole('dialog').isVisible()).toBe(true)
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!available)('guards composer sends and preserves the next Enter', async () => {
  const page = await open()
  try {
    const message = page.getByRole('textbox', { name: 'Message' })
    const sent = page.getByLabel('Sent')
    expect(await message.getAttribute('aria-describedby')).toBe('hint')
    expect(await message.getAttribute('aria-readonly')).toBe('true')
    expect(await page.getByText('Delivery info').isVisible()).toBe(true)
    expect(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled()).toBe(true)
    await page.getByRole('button', { name: 'Enable send' }).click()
    await message.focus()
    await endComposition(message)
    await page.keyboard.press('Enter')
    expect(await sent.textContent()).toBe('0')
    expect(await message.textContent()).toBe('草稿')
    await message.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
    expect(await sent.textContent()).toBe('0')
    await page.keyboard.press('Enter')
    expect(await sent.textContent()).toBe('1')

    // This ordering has no late keydown. The closing key's release clears the pending guard.
    await endComposition(message)
    await message.dispatchEvent('keyup', { key: 'Enter' })
    await page.keyboard.press('Enter')
    expect(await sent.textContent()).toBe('2')
  } finally {
    await page.close()
  }
})

it.skipIf(!available)(
  'keeps the hint, menu, and native dialog open through IME Escape',
  async () => {
    const page = await open()
    try {
      const dialog = page.getByRole('dialog')
      const field = page.getByRole('textbox', { name: 'Hint field' })
      const tip = page.getByRole('tooltip')
      await field.focus()
      await tip.waitFor()
      await endComposition(field)
      await page.keyboard.press('Escape')
      expect(await tip.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await tip.waitFor({ state: 'hidden' })
      expect(await dialog.isVisible()).toBe(true)

      await page.getByRole('button', { name: 'Show menu' }).click()
      const action = page.getByRole('menuitem', { name: 'Action' })
      await action.waitFor()
      await action.focus()
      await endComposition(action)
      await page.keyboard.press('Enter')
      expect(await page.getByLabel('Activations').textContent()).toBe('0')
      await page.keyboard.press('Enter')
      expect(await page.getByLabel('Activations').textContent()).toBe('1')
      await endComposition(action)
      await page.keyboard.press('Escape')
      expect(await action.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await action.waitFor({ state: 'hidden' })
      expect(await dialog.isVisible()).toBe(true)

      const plain = page.getByRole('textbox', { name: 'Plain field' })
      await plain.focus()
      await endComposition(plain)
      await page.keyboard.press('Escape')
      expect(await dialog.isVisible()).toBe(true)
      await plain.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 })
      // Synthetic keydown has no native default action. Exercise the dialog's cancel handler too.
      await dialog.dispatchEvent('cancel', { cancelable: true })
      expect(await dialog.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    } finally {
      await page.close()
    }
  },
)
