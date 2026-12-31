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
  'drives dialogs, drawers, confirmations, popovers, secret fields and validation',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { PortalProvider } from './packages/ui/src/hooks/portal.tsx'
          import {
            Field,
            Input,
            Popover,
            SecretInput,
            Select,
          } from './packages/ui/src/primitives/index.js'
          import { ConfirmDialog } from './packages/ui/src/patterns/Actions.tsx'
          import { ConfirmProvider, useConfirm } from './packages/ui/src/patterns/ConfirmProvider.tsx'
          import { Dialog } from './packages/ui/src/patterns/Dialog.tsx'
          import { Drawer } from './packages/ui/src/patterns/Drawer.tsx'
          import './packages/ui/src/styles/web.css'

          function Suite() {
            const [dialog, setDialog] = useState(false)
            const [drawer, setDrawer] = useState(false)
            const [typed, setTyped] = useState(false)
            const [busy, setBusy] = useState(false)
            const [nestedConfirm, setNestedConfirm] = useState(false)
            const [outcome, setOutcome] = useState('')
            const [secret, setSecret] = useState('s3cret')
            const confirm = useConfirm()
            return (
              <main>
                <button data-test="open-dialog" onClick={() => setDialog(true)}>Dialog</button>
                {dialog && (
                  <Dialog
                    title="Channel"
                    description="Body scrolls on its own"
                    closeLabel="Close"
                    size="md"
                    footer={
                      <>
                        <button onClick={() => setDialog(false)}>Cancel</button>
                        <button onClick={() => setDialog(false)}>Save</button>
                      </>
                    }
                    onDismiss={() => setDialog(false)}
                  >
                    <button data-test="open-drawer" onClick={() => setDrawer(true)}>Drawer</button>
                    <Select
                      name="dialog-kind"
                      aria-label="Kind"
                      defaultValue="a"
                      options={[{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]}
                    />
                  </Dialog>
                )}
                {drawer && (
                  <Drawer
                    title={<span>Edit</span>}
                    description="Drawer description"
                    closeLabel="Close"
                    onDismiss={() => setDrawer(false)}
                  >
                    <p>Drawer body</p>
                    <Select
                      name="drawer-priority"
                      aria-label="Priority"
                      defaultValue="n"
                      options={[{ value: 'n', label: 'Normal' }, { value: 'h', label: 'High' }]}
                    />
                  </Drawer>
                )}
                <button data-test="open-typed" onClick={() => setTyped(true)}>Typed</button>
                {typed && (
                  <ConfirmDialog
                    title="Delete?"
                    confirmLabel="Delete"
                    cancelLabel="Cancel"
                    busy={busy}
                    confirmInput={{ expected: 'DELETE', label: 'Type DELETE' }}
                    onDismiss={() => setTyped(false)}
                    onConfirm={() => {
                      setBusy(true)
                      setTimeout(() => {
                        setBusy(false)
                        setTyped(false)
                      }, 250)
                    }}
                  />
                )}
                <button
                  data-test="ask-success"
                  onClick={async () => {
                    const ok = await confirm({
                      title: 'Archive?',
                      confirmLabel: 'Archive',
                      onConfirm: async () => {
                        await new Promise((resolve) => setTimeout(resolve, 120))
                      },
                    })
                    setOutcome(ok ? 'ok' : 'no')
                  }}
                >
                  Ask success
                </button>
                <button
                  data-test="ask-fail"
                  onClick={async () => {
                    const ok = await confirm({
                      title: 'Publish?',
                      confirmLabel: 'Retry',
                      onConfirm: async () => {
                        await new Promise((resolve) => setTimeout(resolve, 80))
                        throw new Error('boom')
                      },
                    })
                    setOutcome(ok ? 'ok' : 'no')
                  }}
                >
                  Ask fail
                </button>
                <button
                  data-test="ask-queued"
                  onClick={() => {
                    void confirm({
                      title: 'Step one',
                      confirmLabel: 'Next',
                      confirmInput: { expected: 'ONE', label: 'Type ONE' },
                    })
                    void confirm({
                      title: 'Step two',
                      confirmLabel: 'Finish',
                      confirmInput: { expected: 'TWO', label: 'Type TWO' },
                    }).then((ok) => setOutcome(ok ? 'queued-ok' : 'queued-no'))
                  }}
                >
                  Ask queued
                </button>
                <span data-test="outcome">{outcome}</span>
                <Popover
                  label="Filters"
                  minWidth={260}
                  content={({ close }) => (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault()
                        close()
                      }}
                    >
                      <Select
                        name="filter-kind"
                        aria-label="Scope"
                        defaultValue="all"
                        options={[{ value: 'all', label: 'All' }, { value: 'b', label: 'Beta' }]}
                      />
                      <button
                        type="button"
                        data-test="popover-confirm"
                        onClick={() => setNestedConfirm(true)}
                      >
                        Nested confirm
                      </button>
                      {nestedConfirm && (
                        <ConfirmDialog
                          title="Inner confirm"
                          confirmLabel="Proceed"
                          cancelLabel="Cancel"
                          onConfirm={() => setNestedConfirm(false)}
                          onDismiss={() => setNestedConfirm(false)}
                        />
                      )}
                      <button type="submit">Apply</button>
                    </form>
                  )}
                >
                  {(trigger) => <button {...trigger}>Filters</button>}
                </Popover>
                <SecretInput
                  value={secret}
                  onChange={(event) => setSecret(event.currentTarget.value)}
                  showLabel="Show"
                  hideLabel="Hide"
                  clearLabel="Clear"
                  onClear={() => setSecret('')}
                />
                <Field label="Name" required error="Name is required">
                  {(props) => <Input {...props} />}
                </Field>
                <Field label="Token" error="Token is invalid">
                  {(props) => (
                    <SecretInput
                      {...props}
                      defaultValue=""
                      showLabel="Show token"
                      hideLabel="Hide token"
                    />
                  )}
                </Field>
              </main>
            )
          }

          function Fixture() {
            const [container, setContainer] = useState(null)
            return (
              <>
                <PortalProvider container={container}>
                  <ConfirmProvider
                    defaults={{ cancelLabel: 'Cancel', confirmLabel: 'Confirm' }}
                  >
                    <Suite />
                  </ConfirmProvider>
                </PortalProvider>
                <div id="portal" ref={setContainer} />
              </>
            )
          }
          createRoot(document.querySelector('#fixture')).render(<Fixture />)
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'dialogs.js',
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })

      // Field wires the error message into aria-describedby and marks invalid.
      const fieldInput = page.locator('[data-cw-field-group] input[data-cw-field]').first()
      await fieldInput.waitFor()
      expect(await fieldInput.getAttribute('aria-invalid')).toBe('true')
      const describedBy = await fieldInput.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      const alert = page.locator(`[id="${describedBy}"][role="alert"]`)
      expect((await alert.textContent())?.trim()).toBe('Name is required')
      // Invalid SecretInput reflects aria-invalid on its outer frame.
      expect(await page.locator('[data-cw-secret][data-cw-invalid]').count()).toBe(1)

      // SecretInput toggles between password and text, clears, and hides Clear once empty.
      const secret = page.locator('[data-cw-secret] input').first()
      expect(await secret.getAttribute('type')).toBe('password')
      await page.getByRole('button', { name: 'Show', exact: true }).click()
      expect(await secret.getAttribute('type')).toBe('text')
      const clearButton = page.getByRole('button', { name: 'Clear' })
      await clearButton.click()
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-cw-secret] input') as HTMLInputElement | null)?.value ===
          '',
      )
      expect(await clearButton.count()).toBe(0)

      // Popover: opens, hosts a nested Select portal and nested ConfirmDialog, closes on outside click.
      const filters = page.getByRole('button', { name: 'Filters' })
      await filters.click()
      const panel = page.getByRole('dialog', { name: 'Filters' })
      await panel.waitFor()
      await panel.locator('input[data-cw-select-trigger]').click()
      const menu = page.locator('[data-cw-select-popup]')
      await menu.waitFor()
      // The select menu lives inside the popover surface, so a click inside it
      // must not dismiss the popover.
      await menu.getByRole('option', { name: 'Beta' }).click()
      await menu.waitFor({ state: 'detached' })
      await panel.waitFor()
      expect(await panel.locator('input[data-cw-select-trigger]').getAttribute('value')).toBe(
        'Beta',
      )
      // Escape inside a nested modal dialog closes only the dialog, not the popover.
      await panel.getByRole('button', { name: 'Nested confirm' }).click()
      const innerConfirm = page.getByRole('dialog', { name: 'Inner confirm' })
      await innerConfirm.waitFor()
      await page.keyboard.press('Escape')
      await innerConfirm.waitFor({ state: 'detached' })
      await panel.waitFor()
      await page.mouse.click(5, 400)
      await panel.waitFor({ state: 'detached' })
      // Escape closes the panel and hands focus back to the trigger.
      await filters.click()
      await panel.waitFor()
      await page.keyboard.press('Escape')
      await panel.waitFor({ state: 'detached' })
      expect(await filters.evaluate((node: Element) => node === document.activeElement)).toBe(true)

      // Dialog opens; a Drawer opened inside it stacks as a second native dialog.
      await page.getByRole('button', { name: 'Dialog', exact: true }).click()
      const outer = page.getByRole('dialog', { name: 'Channel' })
      await outer.waitFor()
      await outer.getByRole('button', { name: 'Drawer' }).click()
      const drawer = page.getByRole('dialog', { name: 'Edit' })
      await drawer.waitFor()
      expect(await page.locator('dialog[open]').count()).toBe(2)
      // Escape closes only the topmost layer.
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'detached' })
      await outer.waitFor()
      expect(
        await outer
          .getByRole('button', { name: 'Drawer' })
          .evaluate((node: Element) => node === document.activeElement),
      ).toBe(true)
      await page.keyboard.press('Escape')
      await outer.waitFor({ state: 'detached' })

      // Typed confirmation gates the button, then busy locks every exit path.
      await page.getByRole('button', { name: 'Typed' }).click()
      const confirmDialog = page.getByRole('dialog', { name: 'Delete?' })
      await confirmDialog.waitFor()
      const typedInput = confirmDialog.locator('input[data-cw-field]')
      const deleteButton = confirmDialog.getByRole('button', { name: 'Delete' })
      // The contract keeps initial focus on the cancel action.
      expect(
        await confirmDialog
          .getByRole('button', { name: 'Cancel' })
          .evaluate((node: Element) => node === document.activeElement),
      ).toBe(true)
      const isEnabled = () =>
        deleteButton.evaluate((node: Element) => !(node as HTMLButtonElement).disabled)
      expect(await isEnabled()).toBe(false)
      await typedInput.fill('DEL')
      expect(await isEnabled()).toBe(false)
      await typedInput.fill('DELETE')
      expect(await isEnabled()).toBe(true)
      await typedInput.press('Enter')
      expect(await confirmDialog.getAttribute('aria-busy')).toBe('true')
      await page.keyboard.press('Escape')
      await confirmDialog.waitFor()
      await confirmDialog.waitFor({ state: 'detached', timeout: 10_000 })

      // useConfirm success resolves true after the async action settles.
      await page.getByRole('button', { name: 'Ask success' }).click()
      const archive = page.getByRole('dialog', { name: 'Archive?' })
      await archive.waitFor()
      await archive.getByRole('button', { name: 'Archive' }).click()
      await archive.waitFor({ state: 'detached' })
      expect((await page.locator('[data-test="outcome"]').textContent())?.trim()).toBe('ok')

      // A rejecting action keeps the dialog open with the error inline; retry
      // fails again; dismissing finally resolves false.
      await page.getByRole('button', { name: 'Ask fail' }).click()
      const publish = page.getByRole('dialog', { name: 'Publish?' })
      await publish.waitFor()
      const retry = publish.getByRole('button', { name: 'Retry' })
      await retry.click()
      await publish.locator('[role="alert"]').waitFor()
      expect((await publish.locator('[role="alert"]').textContent())?.trim()).toBe('boom')
      await retry.click()
      await publish.locator('[role="alert"]').waitFor()
      expect((await publish.locator('[role="alert"]').textContent())?.trim()).toBe('boom')
      await publish.getByRole('button', { name: 'Cancel' }).click()
      await publish.waitFor({ state: 'detached' })
      expect((await page.locator('[data-test="outcome"]').textContent())?.trim()).toBe('no')

      // Queued confirm dialogs remount cleanly so typed input and cancel focus reset.
      await page.getByRole('button', { name: 'Ask queued' }).click()
      const stepOne = page.getByRole('dialog', { name: 'Step one' })
      await stepOne.waitFor()
      await stepOne.locator('input[data-cw-field]').fill('ONE')
      await stepOne.getByRole('button', { name: 'Next' }).click()
      const stepTwo = page.getByRole('dialog', { name: 'Step two' })
      await stepTwo.waitFor()
      expect(await stepTwo.locator('input[data-cw-field]').inputValue()).toBe('')
      expect(
        await stepTwo
          .getByRole('button', { name: 'Cancel' })
          .evaluate((node: Element) => node === document.activeElement),
      ).toBe(true)
      await stepTwo.locator('input[data-cw-field]').fill('TWO')
      await stepTwo.getByRole('button', { name: 'Finish' }).click()
      await stepTwo.waitFor({ state: 'detached' })
      expect((await page.locator('[data-test="outcome"]').textContent())?.trim()).toBe('queued-ok')
    } finally {
      await browser.close()
    }
  },
  60_000,
)
