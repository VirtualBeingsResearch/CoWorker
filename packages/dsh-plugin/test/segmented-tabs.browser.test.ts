import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { chromiumReady, webReactReady } from './browser-gate.js'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const web = createRequire(new URL('../../../apps/web/package.json', import.meta.url))
const plugin = createRequire(new URL('../package.json', import.meta.url))
const { chromium } = plugin('playwright')
const fixture = `
  import { useId, useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { ConfirmProvider } from './packages/ui/src/patterns/ConfirmProvider.tsx'
  import { SegmentedTabPanel, SegmentedTabs } from './packages/ui/src/primitives/SegmentedTabs.tsx'
  import { AdminLanguageProvider } from './apps/web/src/i18n/admin.tsx'
  import { PromptTemplateEditor } from './apps/web/src/admin/PromptTemplateEditor.tsx'
  import './apps/web/src/admin/admin.module.css'

  function RemoteTabsFixture() {
    const tabsId = useId()
    const [tab, setTab] = useState('relay')
    const [loaded, setLoaded] = useState(false)
    return (
      <div>
        <SegmentedTabs
          tabsId={tabsId}
          label="远程访问方式"
          value={tab}
          onChange={(next) => {
            setTab(next)
            if (next === 'tunnel' && !loaded) {
              setLoaded(true)
              document.body.dataset.tunnelLoaded = 'true'
            }
          }}
          activation="manual"
          options={[
            { value: 'relay', label: '自托管中继（Relay）' },
            { value: 'tunnel', label: '公网访问（Cloudflare Tunnel）' },
          ]}
        />
        <SegmentedTabPanel tabsId={tabsId} value="relay" active={tab === 'relay'} focusable>
          Relay panel
        </SegmentedTabPanel>
        <SegmentedTabPanel tabsId={tabsId} value="tunnel" active={tab === 'tunnel'} focusable>
          Tunnel panel
        </SegmentedTabPanel>
      </div>
    )
  }
  const data = { default_template: 'Starting draft', desired_template: 'Starting draft', variables: ['IDENTITY'] }
  function TemplateFixture({ variant }) {
    const [draft, setDraft] = useState(data.desired_template)
    return <PromptTemplateEditor data={data} draft={draft} dirty={draft !== data.desired_template}
      onDraftChange={setDraft} variant={variant} descriptions={{}} onSave={async () => {}} />
  }
  // Pin the admin i18n language to Chinese: PromptTemplateEditor renders via
  // useAdminI18n(), so the labels below would otherwise follow the browser
  // navigator locale (zh on localized dev machines, en on CI).
  localStorage.setItem('coworker-language', 'zh')
  createRoot(document.querySelector('#fixture')).render(<AdminLanguageProvider>
    <button type="button">Before relay</button>
    <ConfirmProvider defaults={{ cancelLabel: 'Cancel', confirmLabel: 'Confirm' }}><RemoteTabsFixture /></ConfirmProvider>
    <TemplateFixture variant="main" />
    <TemplateFixture variant="sprite" />
  </AdminLanguageProvider>)
`

const ready = chromiumReady(chromium) && webReactReady(repo)

it.skipIf(!ready)(
  'navigates the Relay and Prompt tabs with linked panels, one tab stop, and preserved draft state',
  async () => {
    const ui = (path: string) => `${repo}/packages/ui/src/${path}`
    const bundle = await build({
      stdin: { contents: fixture, loader: 'tsx', resolveDir: repo },
      bundle: true,
      outfile: 'segmented-tabs.js',
      jsx: 'automatic',
      alias: {
        react: web.resolve('react'),
        'react/jsx-runtime': web.resolve('react/jsx-runtime'),
        'react-dom/client': web.resolve('react-dom/client'),
        'react-dom': web.resolve('react-dom'),
        '@coworker/ui/primitives': ui('primitives/index.ts'),
        '@coworker/ui/patterns': ui('patterns/index.ts'),
        '@coworker/ui/theme': ui('theme.ts'),
        '@coworker/ui/portal': ui('hooks/portal.tsx'),
        '@coworker/ui/keyboard-composition': ui('hooks/keyboard-composition.ts'),
      },
      define: { 'import.meta.env': '{}' },
      write: false,
    })
    const browser = await chromium.launch({ executablePath: chromium.executablePath() })
    try {
      const page = await browser.newPage()
      await page.route(
        'http://fixture.test/**',
        (route: { fulfill(response: { contentType: string; body: string }): Promise<void> }) =>
          route.fulfill({ contentType: 'text/html', body: '<main id="fixture"></main>' }),
      )
      await page.goto('http://fixture.test/')
      await page.addStyleTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text,
      })
      await page.addScriptTag({
        content: bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
      })
      const relayTabs = page.getByRole('tablist', { name: '远程访问方式' })
      const relay = relayTabs.getByRole('tab', { name: '自托管中继（Relay）' })
      const tunnel = relayTabs.getByRole('tab', { name: '公网访问（Cloudflare Tunnel）' })
      const relayPanel = page.getByRole('tabpanel', { name: '自托管中继（Relay）' })
      const tunnelPanel = page.getByRole('tabpanel', { name: '公网访问（Cloudflare Tunnel）' })
      const before = page.getByRole('button', { name: 'Before relay' })
      const isFocused = (element: Element) => document.activeElement === element
      await before.focus()
      await page.keyboard.press('Tab')
      expect(await relay.evaluate(isFocused)).toBe(true)
      expect(await relay.getAttribute('aria-controls')).toBe(await relayPanel.getAttribute('id'))
      expect(
        await tunnel.evaluate((button: HTMLElement) => {
          const panel = document.getElementById(button.getAttribute('aria-controls') ?? '')
          return panel?.hidden && getComputedStyle(panel).display === 'none'
        }),
      ).toBe(true)
      await page.keyboard.press('End')
      expect(await tunnel.evaluate(isFocused)).toBe(true)
      expect(await relay.getAttribute('aria-selected')).toBe('true')
      expect(await page.locator('body').getAttribute('data-tunnel-loaded')).toBeNull()
      await page.keyboard.press('Tab')
      expect(await relayPanel.evaluate(isFocused)).toBe(true)
      await page.keyboard.press('Shift+Tab')
      expect(await relay.evaluate(isFocused)).toBe(true)
      await page.keyboard.press('ArrowLeft')
      expect(await tunnel.evaluate(isFocused)).toBe(true)
      await page.keyboard.press('Space')
      expect(await tunnel.getAttribute('aria-selected')).toBe('true')
      expect(await tunnelPanel.getAttribute('aria-labelledby')).toBe(
        await tunnel.getAttribute('id'),
      )
      await expect.poll(() => page.locator('body').getAttribute('data-tunnel-loaded')).toBe('true')
      await page.keyboard.press('Home')
      await page.keyboard.press('Enter')
      expect(await relay.evaluate(isFocused)).toBe(true)
      expect(await relay.getAttribute('aria-selected')).toBe('true')

      const promptTabs = page.getByRole('tablist', { name: '模板编辑与预览' })
      const editorTab = promptTabs.first().getByRole('tab', { name: '编辑模板' })
      const previewTab = promptTabs.first().getByRole('tab', { name: '预览最终 Prompt' })
      const otherEditorTab = promptTabs.last().getByRole('tab', { name: '编辑模板' })
      expect(await editorTab.getAttribute('id')).not.toBe(await otherEditorTab.getAttribute('id'))
      const editorPanel = page.getByRole('tabpanel', { name: '编辑模板' }).first()
      const editor = editorPanel.getByRole('textbox')
      await editor.fill('Unsaved draft')
      await editorTab.focus()
      await editorTab.dispatchEvent('compositionstart')
      await page.keyboard.press('ArrowRight')
      expect(await editorTab.evaluate(isFocused)).toBe(true)
      await editorTab.dispatchEvent('compositionend')
      await page.keyboard.press('End')
      expect(await editorTab.evaluate(isFocused)).toBe(true)
      expect(await editorTab.getAttribute('aria-selected')).toBe('true')
      await page.keyboard.press('ArrowRight')
      expect(await previewTab.evaluate(isFocused)).toBe(true)
      expect(await previewTab.getAttribute('aria-selected')).toBe('true')
      const preview = page.getByRole('tabpanel', { name: '预览最终 Prompt' })
      expect(await preview.textContent()).toBe('Unsaved draft')
      const previewCopy = page.getByRole('button', { name: '复制预览' })
      await page.keyboard.press('Tab')
      expect(await previewCopy.evaluate(isFocused)).toBe(true)
      await page.keyboard.press('Tab')
      expect(await preview.locator('pre').evaluate(isFocused)).toBe(true)
      await page.keyboard.press('Shift+Tab')
      await page.keyboard.press('Shift+Tab')
      expect(await previewTab.evaluate(isFocused)).toBe(true)
      await page.keyboard.press('Home')
      expect(await editorTab.getAttribute('aria-selected')).toBe('true')
      await page.keyboard.press('Tab')
      expect(await editor.evaluate(isFocused)).toBe(true)
      expect(await editor.inputValue()).toBe('Unsaved draft')

      await previewTab.click()
      const variableCard = page.locator('[class*="system-prompt-variable-card"]').first()
      await variableCard.locator('summary').click()
      await variableCard.getByRole('button', { name: /完整区段|Whole section/ }).click()
      await expect.poll(() => editor.evaluate(isFocused)).toBe(true)
      expect(await editor.inputValue()).toBe('Unsaved draft\n{{IDENTITY}}')
    } finally {
      await browser.close()
    }
  },
  45_000,
)
