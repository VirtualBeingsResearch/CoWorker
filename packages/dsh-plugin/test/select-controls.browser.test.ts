import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const client = path.resolve(here, '../src/client')
const requireCore = createRequire(path.join(repo, 'packages/core/package.json'))
const requireUi = createRequire(path.join(repo, 'packages/ui/package.json'))
const { chromium } = requireCore('playwright')
const ready = existsSync(chromium.executablePath())

afterAll(async () => {
  await browser?.close()
})

let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
let code: string
let css: string

beforeAll(async () => {
  if (!ready) return
  const result = await build({
    entryPoints: [path.join(here, 'fixtures/select-controls.tsx')],
    bundle: true,
    jsx: 'automatic',
    outfile: path.join(here, 'select-controls.js'),
    alias: {
      react: requireUi.resolve('react'),
      'react/jsx-runtime': requireUi.resolve('react/jsx-runtime'),
      'react-dom': requireUi.resolve('react-dom'),
      'react-dom/client': requireUi.resolve('react-dom/client'),
      '@coworker/ui/theme/dsh-host.css': path.join(repo, 'packages/ui/src/styles/dsh-host.css'),
      '@coworker/ui': path.join(repo, 'packages/ui/src/index.ts'),
      '@coworker/ui/keyboard-composition': path.join(
        repo,
        'packages/ui/src/hooks/keyboard-composition.ts',
      ),
      '@coworker/ui/patterns/composerDocument': path.join(
        repo,
        'packages/ui/src/patterns/composerDocument.ts',
      ),
      '@coworker/ui/patterns': path.join(repo, 'packages/ui/src/patterns/index.ts'),
      '@coworker/ui/primitives': path.join(repo, 'packages/ui/src/primitives/index.ts'),
      '@coworker/ui/icons': path.join(repo, 'packages/ui/src/icons/index.tsx'),
      '@coworker/ui/voice': path.join(repo, 'packages/ui/src/voice/index.tsx'),
      '@coworker/ui/im': path.join(repo, 'packages/ui/src/im/index.ts'),
    },
    write: false,
  })
  code = result.outputFiles.find((file) => file.path.endsWith('.js'))!.text
  css = result.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
})

async function open(touch = false) {
  const page = await browser!.newPage({ viewport: { width: 390, height: 800 }, hasTouch: touch })
  page.setDefaultTimeout(5_000)
  await page.setContent(
    '<main data-cw-theme="dsh"><div id="fixture"></div><div id="portals"></div></main>',
  )
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: code })
  return page
}

it('uses shared selection controls throughout the plugin client', () => {
  for (const file of readdirSync(client, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue
    expect(readFileSync(path.join(client, file), 'utf8'), file).not.toMatch(
      /<\/?(?:select|option|optgroup)\b/,
    )
  }
})

it.skipIf(!ready)('submits the chosen chat search member and tag', async () => {
  const page = await open()
  try {
    await page.getByRole('combobox', { name: 'rooms.search.actor' }).press('ArrowDown')
    await page.getByRole('option', { name: 'alice@peer' }).click()
    await page.getByRole('combobox', { name: 'rooms.search.tag' }).press('ArrowDown')
    await page.getByRole('option', { name: 'Team' }).click()
    await page.getByRole('button', { name: 'rooms.search.title' }).click()
    await expect
      .poll(() => page.locator('#search-payload').textContent())
      .toContain('"tag_id":"team"')
    expect(JSON.parse((await page.locator('#search-payload').textContent())!)).toMatchObject({
      speaker_actor: 'alice',
      speaker_node_id: 'peer',
      tag_id: 'team',
    })
  } finally {
    await page.close()
  }
})

it.skipIf(!ready)(
  'submits both chosen invitees and keeps only the failed invite selected',
  async () => {
    const page = await open()
    try {
      const sam = page.getByRole('checkbox', { name: /sam@new-peer/ })
      const ren = page.getByRole('checkbox', { name: /ren@new-peer/ })
      await sam.check()
      await ren.check()
      await page.getByRole('button', { name: 'rooms.invite.send' }).click()
      await expect
        .poll(() => page.locator('#invite-payload').textContent())
        .toBe('sam@new-peer\nren@new-peer\n')
      await expect.poll(() => sam.isChecked()).toBe(false)
      expect(await ren.isChecked()).toBe(true)
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready)(
  'keeps the listbox inside a modal and validates the chosen form value',
  async () => {
    const page = await open()
    try {
      await page.getByRole('button', { name: 'Open fixture dialog' }).click()
      const dialog = page.getByRole('dialog', { name: 'Fixture dialog' })
      const trigger = dialog.getByRole('combobox', { name: 'Host' })
      const save = dialog.getByRole('button', { name: 'Save host' })
      const listbox = dialog.getByRole('listbox')
      await save.click()
      expect(await page.locator('#host-payload').textContent()).toBe('')
      expect(await trigger.getAttribute('aria-invalid')).toBe('true')
      expect(await trigger.evaluate((node: Element) => node === document.activeElement)).toBe(true)

      await trigger.click()
      await listbox.waitFor()
      await expect
        .poll(() => trigger.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      await page.keyboard.press('Escape')
      await listbox.waitFor({ state: 'detached' })
      expect(await dialog.isVisible()).toBe(true)
      expect(await trigger.evaluate((node: Element) => node === document.activeElement)).toBe(true)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })

      await page.getByRole('button', { name: 'Open fixture dialog' }).click()
      await trigger.click()
      await listbox.getByRole('option', { name: 'Local host' }).click()
      await save.click()
      await expect.poll(() => page.locator('#host-payload').textContent()).toBe('host-id')
      expect(await trigger.getAttribute('aria-invalid')).toBeNull()
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready)(
  'closes the portaled listbox when a scroll parent clips the trigger',
  async () => {
    const page = await open()
    try {
      const panel = page.getByRole('region', { name: 'Scrollable fixture panel' })
      const trigger = panel.getByRole('combobox', { name: 'Scrollable choice' })
      const listbox = page.locator('#portals').getByRole('listbox')
      await trigger.click()
      await listbox.waitFor()
      const clippedInsideViewport = await panel.evaluate((element: HTMLElement) => {
        element.scrollTop = 80
        const input = element.querySelector('[role="combobox"]')!.getBoundingClientRect()
        const boundary = element.getBoundingClientRect()
        return input.bottom < boundary.top && input.top > 0 && input.bottom < innerHeight
      })
      expect(clippedInsideViewport).toBe(true)
      await listbox.waitFor({ state: 'detached', timeout: 3_000 })
      expect(await trigger.getAttribute('aria-expanded')).toBe('false')
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!ready)('searches on touch and preserves composition and form behavior', async () => {
  const page = await open(true)
  try {
    const form = page.getByRole('form', { name: 'Searchable choice form' })
    const trigger = form.getByRole('combobox', { name: 'Destination', exact: true })
    expect(await form.getByRole('combobox', { name: 'Unavailable destination' }).isDisabled()).toBe(
      true,
    )
    expect((await trigger.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await trigger.tap()
    const search = page.getByRole('combobox', { name: 'Filter destinations' })
    await expect
      .poll(() => search.evaluate((node: Element) => node === document.activeElement))
      .toBe(true)
    await search.fill('本地')
    expect(await page.getByRole('option').count()).toBe(1)
    await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
    expect(await search.isVisible()).toBe(true)
    expect(await trigger.inputValue()).toBe('Remote server')
    await page.getByRole('option', { name: '本地服务' }).tap()
    expect(await trigger.inputValue()).toBe('本地服务')
    const values = await form.evaluate((node: HTMLFormElement) => [...new FormData(node).entries()])
    expect(values).toEqual([['destination', 'local']])
    await form.getByRole('button', { name: 'Reset destination' }).tap()
    await expect.poll(() => trigger.inputValue()).toBe('Remote server')
  } finally {
    await page.close()
  }
})

it.skipIf(!ready)(
  'restores voice device focus when a switch fails and keeps an unavailable device visible',
  async () => {
    const page = await open()
    try {
      await page.getByText('voice.devices', { exact: true }).click()
      const microphone = page.getByRole('combobox', { name: 'voice.deviceMicrophone' })
      await expect.poll(() => microphone.isEnabled()).toBe(true)
      await microphone.press('ArrowDown')
      await page.getByRole('option', { name: 'Spare microphone' }).click()
      await expect.poll(() => microphone.isDisabled()).toBe(true)
      await page.evaluate(() => document.dispatchEvent(new Event('fail-device-switch')))
      await expect
        .poll(() => microphone.evaluate((node: Element) => node === document.activeElement))
        .toBe(true)
      expect(await microphone.inputValue()).toBe('Current microphone')
      await page.evaluate(() => document.dispatchEvent(new Event('unplug-device')))
      await expect.poll(() => microphone.inputValue()).toBe('voice.deviceUnavailable')
      await microphone.press('ArrowDown')
      const unavailable = page.getByRole('option', { name: 'voice.deviceUnavailable' })
      expect(await unavailable.getAttribute('aria-disabled')).toBe('true')
    } finally {
      await page.close()
    }
  },
)
