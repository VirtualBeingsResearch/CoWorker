import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { loadWebBrowserDeps } from './helpers/browserTest.mjs'

const deps = loadWebBrowserDeps()

test(
  'the web chat sends picked and pasted attachments with the message',
  { skip: !deps, timeout: 60_000 },
  async () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const { output } = await build({
      root,
      logLevel: 'silent',
      envFile: false,
      define: { 'import.meta.env.VITE_API_BASE_URL': '""' },
      build: { write: false },
    })
    const assets = new Map(
      output.map((item) => [item.fileName, item.type === 'chunk' ? item.code : item.source]),
    )
    const contentTypes = { html: 'text/html', js: 'text/javascript', css: 'text/css' }
    const browser = await deps.chromium.launch({ executablePath: deps.chromium.executablePath() })
    try {
      const page = await browser.newPage({
        locale: 'zh-CN',
        viewport: { width: 1280, height: 900 },
      })
      page.setDefaultTimeout(8000)
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(String(error)))
      const sent = []
      await page.addInitScript(() => {
        window.localStorage.setItem('coworker-web-communication-token', 'fixture-token')
        window.localStorage.setItem(
          'coworker-web-chat-profile',
          JSON.stringify({ clientId: 'abcdefghijkl', name: '小林' }),
        )
        // Keep the chat and log SSE streams open; a closed response would look like a dead channel.
        const original = window.fetch.bind(window)
        window.fetch = (input, init) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (!url.includes('/sse/') && !url.endsWith('/logs/stream')) return original(input, init)
          return Promise.resolve(
            new Response(new ReadableStream({ start() {} }), {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
          )
        }
      })
      await page.route('http://chat.test/**', (route) => {
        const request = route.request()
        const path = new URL(request.url()).pathname.slice(1) || 'index.html'
        const content = assets.get(path)
        if (content !== undefined) {
          return route.fulfill({ body: content, contentType: contentTypes[path.split('.').at(-1)] })
        }
        if (path === 'messages' && request.method() === 'POST') {
          sent.push(request.postDataJSON())
          return route.fulfill({
            json: { status: 'queued', sender_id: 'w:abcdefghijkl', conversation_id: 'main' },
          })
        }
        if (path === 'status') {
          return route.fulfill({
            json: {
              identity: { name: 'Aster' },
              communication_token_configured: true,
              authenticated: true,
            },
          })
        }
        if (path === 'profile')
          return route.fulfill({
            json: { name: 'Aster', earliest_log_ts: '2026-03-18T00:00:00.000Z' },
          })
        if (path === 'api/chat/sprites') {
          return route.fulfill({
            json: {
              sprites: [{ id: 'spr_atlas', name: 'Atlas', role: '数据精灵', status: 'active' }],
            },
          })
        }
        return route.fulfill({ json: {} })
      })

      await page.goto('http://chat.test/')
      await page.locator('[class*="_chat-launcher-open_"]').click()
      const composer = page.locator('#chat-composer-input')
      await composer.waitFor()
      await page.locator('[class*="_chat-connection_"][data-state="connected"]').waitFor()

      // A picked file becomes a removable chip inside the composer card.
      await page.locator('[class*="_chat-composer-card_"] input[type=file]').setInputFiles({
        name: '验收清单.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# 验收清单\n\n- 状态页\n- 聊天框\n'),
      })
      const pending = page.locator('[class*="_chat-composer-card_"] [class*="_chat-pending_"]')
      await pending.getByText('验收清单.md').waitFor()

      // A pasted image joins the same pending list.
      await page.evaluate(() => {
        const transfer = new DataTransfer()
        transfer.items.add(
          new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'diagram.svg', {
            type: 'image/svg+xml',
          }),
        )
        document.getElementById('chat-composer-input')?.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: transfer,
            bubbles: true,
            cancelable: true,
          }),
        )
      })
      await pending.getByText('diagram.svg').waitFor()

      // A dropped file also joins the pending list.
      await page.evaluate(() => {
        const transfer = new DataTransfer()
        transfer.items.add(new File(['drop body'], 'notes.txt', { type: 'text/plain' }))
        const form = document.querySelector('[data-cw-chat-composer]')
        form?.dispatchEvent(
          new DragEvent('dragenter', { dataTransfer: transfer, bubbles: true, cancelable: true }),
        )
        form?.dispatchEvent(
          new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
        )
      })
      await pending.getByText('notes.txt').waitFor()

      // Typing @ opens the sprite trigger list above the chat overlay and inserts an atomic @Atlas chip.
      await composer.click()
      await page.keyboard.type('把验收清单发给 @At')
      const spriteList = page.getByRole('listbox', { name: '提及精灵' })
      await spriteList.waitFor()
      const popupLayer = await spriteList.evaluate((node) => {
        const surface = node.closest('[data-cw-menu-surface]')
        if (!surface) return null
        const style = getComputedStyle(surface)
        const rect = surface.getBoundingClientRect()
        return {
          position: style.position,
          zIndex: Number(style.zIndex),
          width: rect.width,
          height: rect.height,
          top: rect.top,
        }
      })
      assert.ok(popupLayer, 'mention menu should render inside MenuSurface')
      assert.equal(popupLayer.position, 'fixed')
      assert.ok(
        popupLayer.zIndex > 950,
        `mention popup z-index (${popupLayer.zIndex}) must exceed chat overlay (950)`,
      )
      assert.ok(
        popupLayer.width >= 200 && popupLayer.height > 20,
        'mention popup must have visible dimensions',
      )
      await page.keyboard.press('Enter')
      await spriteList.waitFor({ state: 'hidden' })
      await page.keyboard.type('看下 **重点**')
      await page.locator('[class*="_chat-send_"]').click()
      await page.waitForFunction(
        () => document.querySelectorAll('[class*="_chat-row-user_"]').length > 0,
      )

      assert.equal(sent.length, 1, 'one message request should be sent')
      const body = sent[0]
      assert.equal(body.content, '我叫小林。\n\n把验收清单发给 @Atlas 看下 **重点**')
      assert.equal(body.attachments.length, 3)
      assert.deepEqual(
        body.attachments.map((attachment) => [attachment.filename, attachment.media_type]),
        [
          ['验收清单.md', 'text/markdown'],
          ['diagram.svg', 'image/svg+xml'],
          ['notes.txt', 'text/plain'],
        ],
      )
      assert.equal(
        Buffer.from(body.attachments[0].data, 'base64').toString('utf8'),
        '# 验收清单\n\n- 状态页\n- 聊天框\n',
      )
      assert.equal(
        Buffer.from(body.attachments[1].data, 'base64').toString('utf8'),
        '<svg xmlns="http://www.w3.org/2000/svg"/>',
      )

      // The local echo renders the file card, markdown bold, mention chip, and clears the composer.
      const echo = page.locator('[class*="_chat-row-user_"]').last()
      await echo.getByText('验收清单.md').waitFor()
      assert.equal(await echo.locator('strong').textContent(), '重点')
      assert.equal(await echo.locator('[data-cw-message-mention="true"]').textContent(), '@Atlas')
      assert.equal(
        await page.locator('[class*="_chat-composer-card_"] [class*="_chat-pending_"]').count(),
        0,
      )
      assert.equal(await composer.textContent(), '')
      assert.deepEqual(pageErrors, [])
    } finally {
      await browser.close()
    }
  },
)
