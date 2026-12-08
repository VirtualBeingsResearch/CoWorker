import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const requireCore = createRequire(new URL('../../core/package.json', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const { chromium } = requireCore('playwright')
const ready = existsSync(chromium.executablePath())
let browser: Awaited<ReturnType<typeof chromium.launch>>
let code: string

const source = `
  import { createRoot } from 'react-dom/client'
  import { WorkbenchPanel, createWorkbenchApi } from './packages/dsh-plugin/src/client/workbench/index.tsx'

  const api = createWorkbenchApi(async (method) => {
    if (method !== 'workbench.status') throw new Error('Unexpected call: ' + method)
    const binding = document.body.dataset.binding
    const remote = {
      adminUrl: 'https://coworker.example.test/admin',
      pairing: 'idle',
      canPair: true,
      nodeId: binding === 'replacement' ? 'im_mnopqrstuvwx' : 'im_abcdefghijkl',
    }
    return {
      local: { configured: false, state: 'stopped', pairing: 'idle' },
      llmAvailable: false,
      instances: [{
        id: 'remote-default', kind: 'remote', name: 'Test remote',
        ...(binding === 'unavailable' ? { bindingUnavailable: true } : { remote }),
      }],
    }
  })
  createRoot(document.querySelector('#fixture')).render(<WorkbenchPanel api={api} t={key => key} locale="en" />)
`

beforeAll(async () => {
  if (!ready) return
  const compiled = await build({
    stdin: { contents: source, loader: 'tsx', resolveDir: repo },
    jsx: 'automatic',
    bundle: true,
    alias: {
      react: requireUi.resolve('react'),
      'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
      'react-dom': requireUi.resolve('react-dom'),
      'react-dom/client': requireUi.resolve('react-dom/client'),
    },
    outfile: 'fixture.js',
    write: false,
  })
  code = compiled.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
})

afterAll(async () => {
  await browser?.close()
})

async function fixture() {
  const page = await browser.newPage()
  page.setDefaultTimeout(4_000)
  await page.clock.install()
  await page.setContent('<main id="fixture"></main><button>Outside Workbench</button>')
  await page.addScriptTag({ content: code })
  await page.getByRole('button', { name: 'workbench.removeRemote', exact: true }).waitFor()
  return page
}

async function pollBinding(
  page: Awaited<ReturnType<typeof fixture>>,
  binding: 'original' | 'unavailable' | 'replacement',
) {
  await page.evaluate((next: string) => {
    document.body.dataset.binding = next
  }, binding)
  await page.clock.runFor(2_000)
}

const isFocused = (node: HTMLElement) => node.ownerDocument.activeElement === node

it.skipIf(!ready).each(['disconnect', 'remove'] as const)(
  'closes the %s confirmation on binding loss and focuses the remote heading',
  async (action) => {
    const page = await fixture()
    try {
      if (action === 'remove') {
        await page.getByRole('button', { name: 'workbench.instanceSettings' }).click()
      }
      const trigger = page.getByRole('button', {
        name: action === 'disconnect' ? 'workbench.removeRemote' : 'workbench.removeInstance',
        exact: true,
      })
      const modal = page.locator('dialog[open]')
      const cancel = modal.getByRole('button', { name: 'workbench.cancel', exact: true })
      const heading = page.getByRole('heading', { name: 'Test remote' })

      await trigger.press('Enter')
      expect(await cancel.evaluate(isFocused)).toBe(true)
      await page.keyboard.press('Escape')
      await expect.poll(() => trigger.evaluate(isFocused)).toBe(true)
      await trigger.press('Enter')
      expect(await cancel.evaluate(isFocused)).toBe(true)

      await pollBinding(page, 'unavailable')
      await page.getByText('workbench.remoteBindingReadFailed', { exact: true }).waitFor()
      expect(await modal.count()).toBe(0)
      expect(await heading.evaluate(isFocused)).toBe(true)

      await pollBinding(page, 'original')
      await trigger.waitFor()
      await expect.poll(() => trigger.isEnabled()).toBe(true)
      expect(await modal.count()).toBe(0)
      expect(await heading.evaluate(isFocused)).toBe(true)
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready).each(['remote input', 'remove trigger'] as const)(
  'redirects focus from the affected %s when the binding is unavailable',
  async (target) => {
    const page = await fixture()
    try {
      if (target === 'remove trigger') {
        await page.getByRole('button', { name: 'workbench.instanceSettings' }).click()
      }
      const control =
        target === 'remote input'
          ? page.getByLabel('workbench.remoteAdminToken')
          : page.getByRole('button', { name: 'workbench.removeInstance', exact: true })
      await control.focus()
      expect(await control.evaluate(isFocused)).toBe(true)

      await pollBinding(page, 'unavailable')
      await page.getByText('workbench.remoteBindingReadFailed', { exact: true }).waitFor()
      const heading = page.getByRole('heading', { name: 'Test remote' })
      expect(await heading.evaluate(isFocused)).toBe(true)
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready)(
  'preserves outside focus during loss and invalidates replaced targets',
  async () => {
    const page = await fixture()
    try {
      const input = page.getByLabel('workbench.remoteAdminToken')
      const outside = page.getByRole('button', { name: 'Outside Workbench' })
      const disconnect = page.getByRole('button', { name: 'workbench.removeRemote', exact: true })
      const modal = page.locator('dialog[open]')
      await input.fill('test credential draft')
      await outside.focus()
      await pollBinding(page, 'unavailable')
      await page.getByText('workbench.remoteBindingReadFailed', { exact: true }).waitFor()
      expect(await outside.evaluate(isFocused)).toBe(true)

      await pollBinding(page, 'original')
      expect(await input.inputValue()).toBe('test credential draft')
      await disconnect.press('Enter')
      await modal.waitFor()
      await pollBinding(page, 'replacement')
      await disconnect.waitFor()
      expect(await modal.count()).toBe(0)
      expect(await input.inputValue()).toBe('')
      await pollBinding(page, 'original')
      expect(await modal.count()).toBe(0)
      expect(await input.inputValue()).toBe('')
    } finally {
      await page.close()
    }
  },
)
