import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const requireBrowserPlugin = createRequire(
  new URL('../../../../plugins/tool-browser/package.json', import.meta.url),
)
const { chromium } = requireBrowserPlugin('playwright')
const chromiumReady = existsSync(chromium.executablePath())
const chromiumRequired =
  process.env['COWORKER_BROWSER_TEST_REQUIRED'] === '1' ||
  process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1'
if (!chromiumReady && chromiumRequired)
  throw new Error('Chromium is required for browser tests; run pnpm run browser:install chromium')

it.skipIf(!chromiumReady)(
  'shows keyboard and editable focus rings while suppressing pointer and automatic focus rings',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { installWebTheme } from './packages/ui/src/theme.ts'
          import { installInputModality } from './packages/ui/src/hooks/input-modality.ts'
          import { focusWithoutRing } from './packages/ui/src/hooks/focus.ts'
          import './packages/ui/src/styles/web.css'
          installWebTheme(window)
          window.disposeTheme = installInputModality(window)
          window.focusAutomatically = () => focusWithoutRing(document.querySelector('#automatic'))
        `,
        resolveDir: repo,
      },
      bundle: true,
      outfile: 'focus-controls.js',
      write: false,
    })
    const browser = await chromium.launch({
      executablePath: chromium.executablePath(),
      headless: true,
    })
    try {
      const page = await browser.newPage()
      await page.setContent(`<button id="first">First</button><button id="second">Second</button>
        <input id="editor" aria-label="Editor"><button id="automatic">Automatic</button>
        <style>
          :is(button, input):focus-visible {
            outline: var(--cw-focus-ring-width) solid var(--cw-focus-ring-color, var(--cw-alias-state-business-primary));
          }
        </style>`)
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      const ring = (selector: string) =>
        page.locator(selector).evaluate((element: Element) => {
          const { outlineColor, outlineWidth, outlineStyle } = getComputedStyle(element)
          return { outlineColor, outlineWidth, outlineStyle }
        })
      const modality = () => page.locator('html').getAttribute('data-input-modality')
      const visible = {
        // The Web palette accent (--cw-palette-accent #4176e6) feeds the default
        // focus ring through --cw-alias-state-business-primary.
        outlineColor: 'rgb(65, 118, 230)',
        outlineWidth: '2px',
        outlineStyle: 'solid',
      }

      await page.click('#first')
      expect(await modality()).toBe('pointer')
      // Blink often declines to match :focus-visible after a direct pointer click. A subsequent
      // pointer-owned focus that does match it must still inherit the suppression color.
      expect((await ring('#first')).outlineStyle).toBe('none')
      await page.keyboard.press('Tab')
      expect(await modality()).toBe('keyboard')
      expect(await ring('#second')).toEqual(visible)
      // Pointer input on a non-focusable target leaves this button focused and proves that
      // the modality token suppresses paint even while Blink still matches :focus-visible.
      await page.evaluate(() =>
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })),
      )
      expect(await modality()).toBe('pointer')
      expect((await ring('#second')).outlineColor).toBe('rgba(0, 0, 0, 0)')
      await page.click('#editor')
      expect(await modality()).toBe('pointer')
      expect(await ring('#editor')).toEqual(visible)
      await page.keyboard.press('Shift+Tab')
      expect(await ring('#second')).toEqual(visible)
      await page.evaluate(() =>
        (window as unknown as { focusAutomatically(): void }).focusAutomatically(),
      )
      expect(
        await page
          .locator('#automatic')
          .evaluate((element: Element) => element === document.activeElement),
      ).toBe(true)
      expect((await ring('#automatic')).outlineColor).toBe('rgba(0, 0, 0, 0)')
      await page.keyboard.press('ArrowLeft')
      expect(await page.locator('#automatic').getAttribute('data-cw-automatic-focus')).toBeNull()
      expect(await ring('#automatic')).toEqual(visible)
      await page.evaluate(() => (window as unknown as { disposeTheme(): void }).disposeTheme())
      await page.click('#first')
      expect(await modality()).toBeNull()
    } finally {
      await browser.close()
    }
  },
)
