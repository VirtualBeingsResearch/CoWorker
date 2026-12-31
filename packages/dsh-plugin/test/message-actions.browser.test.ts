import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { chromiumReady } from './browser-gate.js'

const requirePlugin = createRequire(new URL('../package.json', import.meta.url))
const requireUi = createRequire(new URL('../../ui/package.json', import.meta.url))
const { chromium } = requirePlugin('playwright')
const ready = chromiumReady(chromium)
let browser: Awaited<ReturnType<typeof chromium.launch>>
let code: string
let css: string

beforeAll(async () => {
  if (!ready) return
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL('./fixtures/message-actions.tsx', import.meta.url))],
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
  css = compiled.outputFiles.find((file) => file.path.endsWith('.css'))!.text
  browser = await chromium.launch({ executablePath: chromium.executablePath() })
})

afterAll(async () => {
  await browser?.close()
})

async function fixture(mode?: string) {
  const page = await browser.newPage({ viewport: { width: 840, height: 720 } })
  page.setDefaultTimeout(15_000)
  await page.setContent(
    `<style>html, body { height: 100%; margin: 0; }</style><main id="fixture"${mode ? ` data-mode="${mode}"` : ''}></main>`,
  )
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: code })
  return page
}

const focusedLabel = (node: HTMLElement) => node.ownerDocument.activeElement === node

it.skipIf(!ready)(
  'keeps group reactions and message actions in floating menus without repeating status noise',
  async () => {
    const page = await fixture()
    try {
      const message = page.locator('[data-cwr-message="m-1"]')
      const lastAction = page.getByLabel('Last action')
      const reactionTrigger = message.getByRole('button', { name: 'Add reaction' })
      const actionsTrigger = message.getByRole('button', { name: 'Message actions' })
      const status = page.getByText('Completed.', { exact: true })

      await expect.poll(() => reactionTrigger.isVisible()).toBe(true)
      expect(await message.getByRole('button', { name: 'Quote' }).count()).toBe(0)
      expect(
        await message.getByRole('button', { name: 'Open member profile for Me' }).textContent(),
      ).toBe('Me')
      expect(await message.getByRole('button', { name: 'React with 👍' }).count()).toBe(1)
      expect(await status.count()).toBe(0)

      await reactionTrigger.click()
      const reactionMenu = page.getByRole('menu', { name: 'Reactions' })
      await reactionMenu.waitFor()
      expect(
        await reactionMenu.evaluate((node: Element) => node.closest('.cw-portal-root') !== null),
      ).toBe(true)
      expect(await reactionMenu.getByRole('menuitem').count()).toBe(3)
      expect(await message.getByRole('button', { name: 'React with 👍' }).count()).toBe(1)
      await reactionMenu.getByRole('menuitem', { name: 'React with ❤️' }).click()
      await reactionMenu.waitFor({ state: 'hidden' })
      await expect.poll(() => lastAction.textContent()).toContain('"emoji":"❤️"')
      await expect
        .poll(() =>
          message.getByRole('button', { name: 'React with ❤️' }).getAttribute('aria-pressed'),
        )
        .toBe('true')
      expect(await message.getByRole('button', { name: 'React with ❤️' }).textContent()).toBe('❤️2')
      expect(await status.count()).toBe(0)

      await reactionTrigger.click()
      const selectedReaction = reactionMenu.getByRole('menuitem', { name: 'Remove reaction ❤️' })
      await selectedReaction.waitFor()
      expect(await selectedReaction.getAttribute('data-selected')).toBe('true')
      await page.keyboard.press('Escape')
      await reactionMenu.waitFor({ state: 'hidden' })

      await actionsTrigger.click()
      const actionMenu = page.getByRole('menu', { name: 'Message actions' })
      await actionMenu.waitFor()
      expect(
        await actionMenu.evaluate((node: Element) => node.closest('.cw-portal-root') !== null),
      ).toBe(true)
      expect(await actionMenu.getByRole('menuitem', { name: 'Reply' }).count()).toBe(1)
      expect(await actionMenu.getByRole('menuitem', { name: 'Quote' }).count()).toBe(1)
      expect(await actionMenu.getByRole('menuitem', { name: 'Edit' }).count()).toBe(1)
      expect(await actionMenu.getByRole('menuitem', { name: 'Forward' }).count()).toBe(1)
      expect(await actionMenu.getByRole('menuitem', { name: 'Recall' }).count()).toBe(1)
      expect(await actionMenu.getByRole('menuitem', { name: /^React with/ }).count()).toBe(0)

      await actionMenu.getByRole('menuitem', { name: 'Edit' }).click()
      await actionMenu.waitFor({ state: 'hidden' })
      const edit = message.getByRole('textbox', { name: 'Message' })
      await expect.poll(() => edit.evaluate(focusedLabel)).toBe(true)
      await edit.fill('Updated group message')
      await message.getByRole('button', { name: 'Save' }).click()
      await expect.poll(() => message.getByText('Updated group message').count()).toBe(1)
      await expect.poll(() => lastAction.textContent()).toContain('edit_message')
      expect(await status.count()).toBe(0)

      await actionsTrigger.click()
      await page.getByRole('menuitem', { name: 'Recall', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Recall this message for everyone?' })
      await dialog.waitFor()
      expect(await dialog.getByRole('button', { name: 'Cancel' }).evaluate(focusedLabel)).toBe(true)
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(() => actionsTrigger.evaluate(focusedLabel)).toBe(true)

      await actionsTrigger.click()
      await page.getByRole('menuitem', { name: 'Recall', exact: true }).click()
      await dialog.getByRole('button', { name: 'Recall', exact: true }).click()
      await expect.poll(() => message.getByText('Message recalled').count()).toBe(1)
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(() => lastAction.textContent()).toContain('recall_message')
      expect(await status.count()).toBe(0)

      const other = page.locator('[data-cwr-message="m-2"]')
      await other.getByRole('button', { name: 'Message actions' }).click()
      const otherMenu = page.getByRole('menu', { name: 'Message actions' })
      await expect.poll(() => otherMenu.getByRole('menuitem').count()).toBe(3)
      expect(await otherMenu.getByRole('menuitem', { name: 'Edit' }).count()).toBe(0)
      expect(await otherMenu.getByRole('menuitem', { name: 'Recall' }).count()).toBe(0)
    } finally {
      await page.close()
    }
  },
  30_000,
)

it.skipIf(!ready)(
  'uses labeled switches for room policies and submits only changed values',
  async () => {
    const page = await fixture('policies')
    try {
      const switches = page.getByRole('switch')
      await expect.poll(() => switches.count()).toBe(5)
      expect(await page.getByRole('checkbox').count()).toBe(0)
      const visible = page.getByRole('switch', { name: 'Show the full member list' })
      const dm = page.getByRole('switch', { name: 'Allow private messages between members' })
      const comments = page.getByRole('switch', { name: 'Allow thread replies' })
      for (const name of [
        'Show the full member list',
        'Allow private messages between members',
        'Enable read receipts',
        'Allow thread replies',
        'Allow peer multi-hop forwarding',
      ]) {
        expect(await page.getByRole('switch', { name, exact: true }).count()).toBe(1)
      }
      expect(await visible.isChecked()).toBe(true)
      expect(await dm.isChecked()).toBe(false)
      expect(await comments.isChecked()).toBe(true)

      const layout = await visible.evaluate((node: Element) => {
        const label = node.closest('[data-cw-switch]')!
        const track = label.querySelector('[aria-hidden="true"]')!
        const text = label.lastElementChild!
        const labelRect = label.getBoundingClientRect()
        const trackRect = track.getBoundingClientRect()
        const textRect = text.getBoundingClientRect()
        return {
          labelRight: labelRect.right,
          trackLeft: trackRect.left,
          trackRight: trackRect.right,
          textRight: textRect.right,
          width: trackRect.width,
          height: trackRect.height,
        }
      })
      expect(layout.trackLeft).toBeGreaterThan(layout.textRight)
      expect(Math.abs(layout.trackRight - layout.labelRight)).toBeLessThanOrEqual(1)
      expect(layout.width).toBe(36)
      expect(layout.height).toBe(20)

      await page.getByText('Allow private messages between members', { exact: true }).click()
      expect(await dm.isChecked()).toBe(true)
      await comments.focus()
      await page.keyboard.press('Space')
      expect(await comments.isChecked()).toBe(false)

      const form = comments.locator('xpath=ancestor::form')
      await form.getByRole('button', { name: 'Save', exact: true }).click()
      const lastAction = page.getByLabel('Last action')
      await expect.poll(() => lastAction.textContent()).toContain('room.settings')
      expect(JSON.parse((await lastAction.textContent())!)).toEqual({
        name: 'room.settings',
        params: { allow_member_dm: true, allow_comments: false },
      })
      expect(await dm.isChecked()).toBe(true)
      expect(await comments.isChecked()).toBe(false)
    } finally {
      await page.close()
    }
  },
  30_000,
)
