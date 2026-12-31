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
        import { useRef, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { PortalProvider } from './packages/ui/src/hooks/portal.tsx'
        import { useStickyMessageScroll } from './packages/ui/src/hooks/stickyMessageScroll.ts'
        import {
          ChatComposer,
          JumpToBottomButton,
          MessageBubble,
          PendingAttachments,
          composerDocumentFromText,
          composerDocumentTokens,
          composerDocumentToText,
          createPendingAttachments,
          emptyComposerDocument,
        } from './packages/ui/src/patterns/index.ts'
        import './packages/ui/src/styles/web.css'

        const triggers = [{
          char: '@',
          label: 'Mention someone',
          emptyMessage: 'No matches',
          options: [
            { id: 'alice@n1', kind: 'mention', label: '@Alice', text: '@Alice', description: 'alice@n1' },
            { id: 'everyone', kind: 'mention', label: '@所有人', text: '@所有人', keywords: ['all', 'everyone'] },
          ],
        }]

        function Fixture() {
          const [portal, setPortal] = useState(null)
          const [mode, setMode] = useState('enter')
          const [draft, setDraft] = useState(emptyComposerDocument())
          const [files, setFiles] = useState([])
          const [messages, setMessages] = useState(() =>
            Array.from({ length: 18 }, (_, index) => ({
              id: 'm-' + index,
              text: index === 17
                ? '# 频道公告\\n\\n请 @Alice 看下代码：\\n\\n\`\`\`ts\\nconst ok = true\\n\`\`\`'
                : '历史消息 ' + index,
              mentions: index === 17 ? [{ id: 'alice@n1', label: 'Alice', self: true }] : [],
            })),
          )
          const [copiedText, setCopiedText] = useState('')
          const editorRef = useRef(null)
          const scroll = useStickyMessageScroll(messages.length, { threshold: 24 })

          const submit = (event) => {
            event.preventDefault()
            const text = composerDocumentToText(draft).trim()
            if (!text && files.length === 0) return
            const mentionTokens = composerDocumentTokens(draft, 'mention')
            setMessages((current) => [
              ...current,
              {
                id: 'sent-' + current.length,
                text,
                mentions: mentionTokens.map((token) => ({
                  id: token.id,
                  label: token.label.replace(/^@/, ''),
                  self: token.id === 'alice@n1',
                })),
                files: files.map((item) => item.file.name),
              },
            ])
            setDraft(emptyComposerDocument())
            setFiles([])
          }

          return <PortalProvider container={portal}>
            <div style={{ display: 'grid', gap: 8, height: '100vh', gridTemplateRows: 'auto 1fr auto' }}>
              <div>
                <button type="button" onClick={() => setMode(mode === 'enter' ? 'mod-enter' : 'enter')}>
                  Toggle shortcut ({mode})
                </button>
                <button type="button" onClick={() => setMessages((c) => [...c, { id: 'ext-' + c.length, text: '外部新消息 ' + c.length, mentions: [] }])}>
                  Append incoming
                </button>
                <output aria-label="Copied">{copiedText}</output>
              </div>
              <div style={{ position: 'relative', minHeight: 0 }}>
                <div
                  ref={scroll.viewport}
                  role="log"
                  aria-label="Chat timeline"
                  onScroll={scroll.onScroll}
                  style={{ height: 220, overflow: 'auto', display: 'grid', gap: 8 }}
                >
                  {messages.map((message) => (
                    <MessageBubble
                      key={message.id}
                      text={message.text}
                      mentions={message.mentions}
                      copyLabel="复制消息"
                      copiedLabel="已复制"
                      copyCodeLabel="复制代码"
                      copiedCodeLabel="已复制"
                      onCopy={setCopiedText}
                    />
                  ))}
                </div>
                {!scroll.atBottom && (
                  <JumpToBottomButton label="回到底部" onClick={scroll.scrollToBottom} />
                )}
              </div>
              <ChatComposer
                onSubmit={submit}
                header={
                  <PendingAttachments
                    entries={files}
                    onRemove={(entry) => setFiles((c) => c.filter((item) => item.key !== entry.key))}
                    removeLabel={(file) => 'Remove ' + file.name}
                  />
                }
                drop={{
                  label: '松开以添加附件',
                  onDropFiles: (dropped) => setFiles((c) => [...c, ...createPendingAttachments(dropped)]),
                }}
                editor={{
                  id: 'rich-editor',
                  editorRef,
                  value: draft,
                  onChange: setDraft,
                  onPasteFiles: (pasted) => setFiles((c) => [...c, ...createPendingAttachments(pasted)]),
                  submitShortcut: mode,
                  triggers,
                  placeholder: '输入消息…',
                  'aria-label': '消息输入框',
                }}
                tools={
                  <button type="button" onClick={() => editorRef.current?.insertTrigger('@')}>
                    提及
                  </button>
                }
                send={{ children: '发送' }}
              />
            </div>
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
    outfile: 'chat-composer.js',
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
  const page = await browser.newPage({ viewport: { width: 720, height: 640 } })
  page.setDefaultTimeout(15_000)
  await page.setContent('<main data-cw-theme="web"><div id="fixture"></div></main>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: code })
  await page.getByRole('textbox', { name: '消息输入框' }).waitFor()
  return page
}

it.skipIf(!available)(
  'inserts atomic @mention chips via keyboard, deletes them atomically with Backspace, restores with Ctrl+Z, and renders markdown + mentions on send',
  async () => {
    const page = await open()
    try {
      const editor = page.getByRole('textbox', { name: '消息输入框' })
      await editor.click()
      await page.keyboard.type('请 @al')
      const listbox = page.getByRole('listbox', { name: 'Mention someone' })
      await listbox.waitFor()
      await page.keyboard.press('Enter')
      await listbox.waitFor({ state: 'hidden' })

      const chip = editor.locator('[data-cw-composer-token="true"]')
      expect(await chip.count()).toBe(1)
      expect(await chip.textContent()).toBe('@Alice')

      // Delete the trailing space then delete the entire atomic chip in one Backspace.
      await page.keyboard.press('Backspace')
      await page.keyboard.press('Backspace')
      expect(await chip.count()).toBe(0)

      // Ctrl+Z restores the atomic chip.
      await page.keyboard.press('Control+z')
      await expect.poll(() => chip.count()).toBe(1)

      await page.keyboard.type(' 看下 **重点**')
      await page.keyboard.press('Enter')

      const lastMessage = page.locator('[data-cw-message-bubble]').last()
      await lastMessage.getByText('重点').waitFor()
      expect(await lastMessage.locator('strong').textContent()).toBe('重点')
      expect(await lastMessage.locator('[data-cw-message-mention="true"]').textContent()).toBe(
        '@Alice',
      )
      expect(await editor.textContent()).toBe('')
    } finally {
      await page.close()
    }
  },
)

it.skipIf(!available)(
  'respects mod-enter shortcut mode, drop & paste files, markdown rendering, copy callbacks, and sticky scroll jump-to-bottom',
  async () => {
    const page = await open()
    try {
      // Initial announcement renders Markdown heading, mention chip, and fenced code block.
      const timeline = page.getByRole('log', { name: 'Chat timeline' })
      expect(await timeline.locator('h1').textContent()).toBe('频道公告')
      expect(await timeline.locator('pre code').textContent()).toContain('const ok = true')

      // Copy message stays hidden until hovered, then triggers callback.
      const lastBubble = timeline.locator('[data-cw-message-bubble]').last()
      const copyBtn = lastBubble.getByRole('button', { name: '复制消息' })
      expect(
        await copyBtn.evaluate((node: Element) => getComputedStyle(node.parentElement!).opacity),
      ).toBe('0')
      await lastBubble.hover()
      await copyBtn.click()
      expect(await page.getByLabel('Copied').textContent()).toContain('# 频道公告')

      // Scroll up pauses sticky scroll and reveals JumpToBottomButton.
      await timeline.evaluate((node: HTMLElement) => {
        node.scrollTop = 0
        node.dispatchEvent(new Event('scroll'))
      })
      const jump = page.getByRole('button', { name: '回到底部' })
      await jump.waitFor()
      await page.getByRole('button', { name: 'Append incoming' }).click()
      expect(await timeline.evaluate((node: HTMLElement) => node.scrollTop)).toBe(0)
      await jump.click()
      await jump.waitFor({ state: 'hidden' })

      // Mod-enter mode makes Enter insert a newline instead of submitting.
      await page.getByRole('button', { name: /Toggle shortcut/ }).click()
      const editor = page.getByRole('textbox', { name: '消息输入框' })
      await editor.click()
      await page.keyboard.type('第一行')
      await page.keyboard.press('Enter')
      await page.keyboard.type('第二行')
      expect(await timeline.locator('[data-cw-message-bubble]').count()).toBe(19)

      // Drop and paste files join PendingAttachments.
      await page.evaluate(() => {
        const dropTransfer = new DataTransfer()
        dropTransfer.items.add(new File(['hello'], 'drop.txt', { type: 'text/plain' }))
        const form = document.querySelector('[data-cw-chat-composer]')
        form?.dispatchEvent(
          new DragEvent('dragenter', {
            dataTransfer: dropTransfer,
            bubbles: true,
            cancelable: true,
          }),
        )
        form?.dispatchEvent(
          new DragEvent('drop', { dataTransfer: dropTransfer, bubbles: true, cancelable: true }),
        )

        const pasteTransfer = new DataTransfer()
        pasteTransfer.items.add(new File(['<svg/>'], 'shot.svg', { type: 'image/svg+xml' }))
        document.getElementById('rich-editor')?.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: pasteTransfer,
            bubbles: true,
            cancelable: true,
          }),
        )
      })
      await page.getByText('drop.txt').waitFor()
      await page.getByText('shot.svg').waitFor()

      await page.keyboard.press('Control+Enter')
      await expect.poll(() => timeline.locator('[data-cw-message-bubble]').count()).toBe(20)
    } finally {
      await page.close()
    }
  },
)
