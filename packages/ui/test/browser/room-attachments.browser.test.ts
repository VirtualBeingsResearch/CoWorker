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
  'shows viewed image previews bare and rows batches of them in one strip',
  async () => {
    const bundle = await build({
      stdin: {
        contents: `
          import { createRoot } from 'react-dom/client'
          import { RoomAttachments } from './packages/ui/src/im/rooms/attachments.tsx'
          // The plugin mounts every IM scope class on its root, which is what
          // puts the host module's cwim-files li rule in the cascade.
          import {
            conversationLayoutScope,
            conversationListScope,
            hostScope,
            roomsScope,
          } from './packages/ui/src/im/index.ts'

          // Stub the authenticated download endpoint so the previews reach
          // their ready state without a host: the progress probe and the file
          // body both answer with the exact size each attachment advertises.
          const body = new Uint8Array(8)
          globalThis.fetch = (input => {
            const url = String(input)
            if (url.includes('progress=1')) {
              return Promise.resolve(
                new Response(JSON.stringify({ size: 8, cachedBytes: 8 }), { status: 200 }),
              )
            }
            return Promise.resolve(new Response(body, { status: 200 }))
          }) as typeof fetch

          const t = (key: string) => key
          const scopes = [
            roomsScope,
            hostScope,
            conversationLayoutScope,
            conversationListScope,
          ].join(' ')
          createRoot(document.querySelector('#fixture')!).render(
            <div className={scopes}>
              <RoomAttachments
                roomId="room"
                hostNodeId="host"
                seq={1}
                downloadPath="room-download"
                t={t}
                attachments={[
                  { attachmentId: 'a1', filename: 'photo.jpeg', size: 8, mime: 'image/jpeg' },
                  { attachmentId: 'a2', filename: 'shot.png', size: 8, mime: 'image/png' },
                ]}
              />
            </div>,
          )
        `,
        loader: 'tsx',
        resolveDir: repo,
      },
      bundle: true,
      jsx: 'automatic',
      outfile: 'room-attachments.js',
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
      const page = await browser.newPage({ viewport: { width: 640, height: 640 } })
      await page.setContent('<div id="fixture"></div>')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      // No eager fetching: each attachment card waits for its view action.
      expect(await page.locator('img').count()).toBe(0)
      const viewButtons = page.getByRole('button', { name: 'attachment.viewImage' })
      expect(await viewButtons.count()).toBe(2)
      // Viewing a card swaps it for the image, so the remaining view button
      // keeps matching at index 0.
      await viewButtons.first().click()
      await viewButtons.first().click()
      await page.locator('img').first().waitFor({ state: 'visible' })
      await page.locator('img').nth(1).waitFor({ state: 'visible' })
      const layout = await page.locator('li:has(img)').evaluateAll((items: Element[]) => {
        const frames = items.map((item) => {
          const frame = item.querySelector('a')!.getBoundingClientRect()
          return {
            display: getComputedStyle(item).display,
            bare: item.children.length === 1 && !item.textContent,
            framed: frame.width <= 320,
            top: frame.top,
            left: frame.left,
          }
        })
        return { items, frames }
      })
      // The `.cwim-images` strip flows previews as a wrapping flex row; each
      // viewed preview is a bare clickable frame at its own size, not a chip row.
      expect(layout.items.length).toBe(2)
      for (const frame of layout.frames) {
        expect(frame.display).toBe('block')
        expect(frame.bare).toBe(true)
        expect(frame.framed).toBe(true)
      }
      // A batch of images shares one thumbnail row.
      expect(Math.abs(layout.frames[0].top - layout.frames[1].top)).toBeLessThan(2)
      expect(layout.frames[1].left).toBeGreaterThan(layout.frames[0].left)
    } finally {
      await browser.close()
    }
  },
  45_000,
)
