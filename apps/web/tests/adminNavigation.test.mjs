import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isSettingsSection,
  modelPricingHref,
  pageCrumbs,
  resolveLegacySectionRedirect,
  sectionFromLocation,
  sectionHref,
  settingsItemHref,
  workspaceForSection,
} from '../src/admin/adminNavigation.ts'

const admin = 'https://coworker.example.invalid/admin'

test('opens the requested admin section from path routes and falls back for unknown or plugin-owned sections', () => {
  assert.equal(sectionFromLocation(`${admin}/sprites`), 'sprites')
  assert.equal(sectionFromLocation(`${admin}?section=sprites`), 'sprites')
  assert.equal(workspaceForSection('sprites').id, 'relationships')
  assert.equal(sectionFromLocation(`${admin}?section=attention`), 'overview')
  assert.equal(sectionFromLocation(`${admin}/attention`), 'overview')
  assert.equal(sectionFromLocation(`${admin}?section=unknown`), 'overview')
  assert.equal(sectionFromLocation(`${admin}/unknown`), 'overview')
  assert.equal(sectionFromLocation(admin), 'overview')
})

test('redirects legacy ?section= bookmarks to canonical path routes while preserving query and hash', () => {
  assert.equal(
    resolveLegacySectionRedirect(`${admin}?section=settings&group=llm#model-pricing`),
    '/admin/settings?group=llm#model-pricing',
  )
  assert.equal(resolveLegacySectionRedirect(`${admin}?section=overview`), '/admin/overview')
  assert.equal(resolveLegacySectionRedirect(`${admin}?section=relay`), null)
  assert.equal(resolveLegacySectionRedirect(`${admin}?section=attention`), null)
  assert.equal(resolveLegacySectionRedirect(`${admin}/models?subject=atlas`), null)
})

test('builds clean path routes and keeps only explicit sprite subject context', () => {
  const currentUrl = `${admin}/runtime?runtime_tab=logs&log_type=event&log_cursor=cursor&sprite=atlas#detail`
  assert.equal(sectionHref('runtime', currentUrl), '/admin/runtime')
  assert.equal(sectionHref('overview', currentUrl), '/admin/overview')
  assert.equal(sectionHref('usage', `${admin}?subject=all`), '/admin/usage')
  assert.equal(sectionHref('models', `${admin}/usage?subject=all`), '/admin/models')
  assert.equal(sectionHref('models', `${admin}/usage?subject=atlas`), '/admin/models?subject=atlas')
  assert.equal(
    settingsItemHref({
      id: 'i18n',
      section: 'settings',
      group: 'i18n',
      icon: /** @type {any} */ (null),
      labelKey: 'web.hub.runtime_language',
      groupLabelKey: 'web.hub.core_runtime',
    }),
    '/admin/settings?group=i18n',
  )
})

test('links directly to model pricing at the canonical settings path', () => {
  assert.equal(modelPricingHref(), '/admin/settings?group=llm#model-pricing')
})

test('routes plugins under the advanced workspace and Settings navigation layout', () => {
  const params = new URLSearchParams()
  assert.equal(sectionFromLocation(`${admin}/plugins`), 'plugins')
  assert.equal(workspaceForSection('plugins').id, 'advanced')
  assert.equal(isSettingsSection('plugins', params), true)
  assert.deepEqual(
    pageCrumbs('plugins', params).map((c) => c.labelKey),
    ['web.hub.settings_root', 'web.hub.plugin_extensions', 'web.hub.plugins'],
  )
})
