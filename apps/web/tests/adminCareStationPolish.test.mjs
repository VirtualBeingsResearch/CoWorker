import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAdminStyles, readImportedStyles } from './helpers/readAdminStyles.mjs'
import { ENGLISH_PHRASES } from '../src/i18n/catalog.ts'

const styles = await readAdminStyles()
const attentionStyles = await readImportedStyles(
  new URL('../src/admin/attention/AttentionRoomsPage.tsx', import.meta.url),
)
const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8')
const settings = await readFile(
  new URL('../src/admin/AdminSettingsPage.tsx', import.meta.url),
  'utf8',
)
const overview = await readFile(
  new URL('../src/admin/AdminOverviewPages.tsx', import.meta.url),
  'utf8',
)
const identity = await readFile(
  new URL('../src/admin/AdminIdentityPage.tsx', import.meta.url),
  'utf8',
)
const configPresentation = await readFile(
  new URL('../src/admin/settings/configFieldPresentation.ts', import.meta.url),
  'utf8',
)
const configLabels = await readFile(
  new URL('../src/admin/settings/configLabels.ts', import.meta.url),
  'utf8',
)

test('keeps live status actions and long model names readable', () => {
  assert.match(overview, /className="hub-hero-name-row"/)
  assert.match(overview, /className="hub-hero-model"/)
  assert.match(styles, /\.hub-hero-actions button \{[^}]*white-space:\s*nowrap;/)
  assert.match(styles, /@media \(max-width: 1260px\) \{\s*\.hub-hero \{ flex-wrap: wrap; \}/)
})

test('keeps usage window labels and responsibility filters readable', () => {
  assert.match(styles, /\.usage-analytics-windows button \{[^}]*white-space:\s*nowrap;/)
  assert.match(styles, /\.usage-scope-filter > div \{ flex-wrap: wrap; overflow: visible; \}/)
  assert.match(
    styles,
    /\.usage-analytics-metrics \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/,
  )
})

test('pins the settings save bar and marks unsaved groups on its status', () => {
  assert.match(settings, /<StickyActionBar\s+className="settings-save-bar"\s+sticky\b/)
  assert.match(settings, /save-state\$\{groupDirty \? ' dirty' : ''\}/)
})

test('keeps compact tabs on one row instead of wrapping the last tab', () => {
  assert.match(
    styles,
    /\.tabbar:not\(\.compact\) \{\s*display: grid;\s*grid-template-columns: none;\s*grid-auto-flow: column;/,
  )
  assert.match(
    styles,
    /\.memory-tabs \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\) !important; \}/,
  )
})

test('removes the retired desktop release page and keeps the attention surface responsive', () => {
  assert.doesNotMatch(adminApp, /DesktopReleases|DesktopUpdateSettings|\/api\/desktop-updates/)
  assert.doesNotMatch(styles, /\.release-|\.desktop-update-settings/)
  assert.match(adminApp, /section === 'attention' && <AttentionRoomsPage/)
  assert.match(attentionStyles, /\.im-table-scroll\s*\{[^}]*width:\s*100%;[^}]*overflow:\s*auto;/)
  for (const [breakpoint, selector] of [
    ['1260px', 'im-switch-grid'],
    ['900px', 'im-rooms-summary'],
    ['560px', 'im-kpi-grid'],
  ]) {
    assert.match(
      attentionStyles,
      new RegExp(
        `@media \\(max-width: ${breakpoint}\\)\\s*\\{[^}]*\\.attention-rooms-page \\.${selector}\\s*\\{\\s*grid-template-columns:\\s*minmax\\(0, 1fr\\);`,
      ),
    )
  }
})

test('identity saving is guarded by dirty state and reports failures', () => {
  assert.match(identity, /disabled=\{saving \|\| !identityDirty\}/)
  assert.match(identity, /error instanceof Error\s*\?\s*error\.message\s*:\s*t\('保存失败'\)/)
  assert.match(identity, /\{saveError && \(\s*<div className="notice error" role="alert">/)
})

test('localizes every runtime settings field', () => {
  assert.match(configLabels, /'memory\.backend': '记忆后端'/)
  assert.match(configLabels, /'memory\.summary_budget_retries': '摘要预算重试次数'/)
  assert.match(configLabels, /'memory\.summary_budget_tolerance': '摘要预算容差'/)
  assert.match(configLabels, /'api\.compat_tool_result_fold_chars': '工具结果折叠阈值（字符）'/)
  assert.equal(ENGLISH_PHRASES['记忆后端'], 'Memory backend')
  assert.equal(ENGLISH_PHRASES['记忆抽取 Provider（mem0）'], 'Memory extraction Provider (mem0)')
})

test('gives memory backend and summary budgets structured controls', () => {
  assert.match(configPresentation, /path === 'memory\.backend'[\s\S]*?editor: 'choice'/)
  assert.match(configPresentation, /'memory\.summary_budget_retries'/)
  assert.match(configPresentation, /'memory\.summary_budget_tolerance'/)
  assert.match(configPresentation, /'api\.compat_tool_result_fold_chars'/)
})

test('keeps settings actions and single settings full-width on phones', () => {
  assert.match(
    styles,
    /\.settings-page > \.settings-save-bar > div \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); width: 100%; gap: 8px; \}/,
  )
  assert.match(
    styles,
    /\.config-fields > \.field:nth-child\(2\):last-child \{ grid-column: 1 \/ -1; width: min\(100%, 560px\); \}/,
  )
})
