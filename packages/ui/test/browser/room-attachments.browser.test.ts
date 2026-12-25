import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const requireCore = createRequire(new URL('../../../core/package.json', import.meta.url))
const requireUi = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = requireCore('playwright')
const chromiumReady = existsSync(chromium.executablePath())
const chromiumRequired =
  process.env['COWORKER_BROWSER_TEST_REQUIRED'] === '1' ||
  process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1'
if (!chromiumReady && chromiumRequired)
  throw new Error('Chromium is required for browser tests; run pnpm run browser:install chromium')

it.skipIf(!chromiumReady)(
  'stacks the viewed image preview under its caption inside the room attachment list',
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

          // Stub the authenticated download endpoint so the preview reaches its
          // ready state without a host: the progress probe and the file body
          // both answer with the exact size the attachment advertises.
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
      // No eager fetching: the attachment card waits for the explicit view action.
      expect(await page.locator('img').count()).toBe(0)
      await page.getByRole('button', { name: 'attachment.viewImage' }).click()
      await page.locator('img').waitFor({ state: 'visible' })
      const layout = await page.locator('li:has(img)').evaluate((item: Element) => {
        const style = getComputedStyle(item)
        const frame = item.querySelector('a')!.getBoundingClientRect()
        const caption = item.querySelector('span')!.getBoundingClientRect()
        return {
          display: style.display,
          stacked: caption.top >= frame.bottom - 1,
          framed: frame.width <= 320,
        }
      })
      // `.cwim-files li` paints attachment items as wrapping flex rows; the
      // preview must win that cascade and stack the caption under the image.
      expect(layout.display).toBe('grid')
      expect(layout.stacked).toBe(true)
      expect(layout.framed).toBe(true)
    } finally {
      await browser.close()
    }
  },
  45_000,
)
