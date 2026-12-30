import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isSettingsSection,
  modelPricingHref,
  pageCrumbs,
  sectionFromLocation,
  sectionHref,
  workspaceForSection,
} from '../src/admin/adminNavigation.ts'

const admin = 'https://coworker.example.invalid/admin'

test('opens the requested admin section and falls back for unknown or plugin-owned sections', () => {
  assert.equal(sectionFromLocation(`${admin}?section=sprites`), 'sprites')
  assert.equal(workspaceForSection('sprites').id, 'relationships')
  assert.equal(sectionFromLocation(`${admin}?section=attention`), 'overview')
  assert.equal(sectionFromLocation(`${admin}?section=unknown`), 'overview')
  assert.equal(sectionFromLocation(admin), 'overview')
})

test('keeps runtime filters within the runtime section and clears them on exit', () => {
  const currentUrl = `${admin}?section=runtime&runtime_tab=logs&log_type=event&log_cursor=cursor&sprite=atlas#detail`
  assert.equal(
    sectionHref('runtime', currentUrl),
    '/admin?section=runtime&runtime_tab=logs&log_type=event&log_cursor=cursor&sprite=atlas',
  )
  assert.equal(sectionHref('overview', currentUrl), '/admin?sprite=atlas')
})

test('preserves usage subject filters only where the value is meaningful', () => {
  assert.equal(sectionHref('usage', `${admin}?subject=all`), '/admin?subject=all&section=usage')
  assert.equal(sectionHref('models', `${admin}?section=usage&subject=all`), '/admin?section=models')
  assert.equal(
    sectionHref('models', `${admin}?section=usage&subject=atlas`),
    '/admin?section=models&subject=atlas',
  )
})

test('links directly to model pricing without carrying a settings source filter', () => {
  assert.equal(
    modelPricingHref(`${admin}?section=usage&source=old`),
    '/admin?section=settings&group=llm#model-pricing',
  )
})

test('routes plugins under the advanced workspace and Settings navigation layout', () => {
  const params = new URLSearchParams('section=plugins')
  assert.equal(sectionFromLocation(`${admin}?section=plugins`), 'plugins')
  assert.equal(workspaceForSection('plugins').id, 'advanced')
  assert.equal(isSettingsSection('plugins', params), true)
  assert.deepEqual(
    pageCrumbs('plugins', params).map((c) => c.labelKey),
    ['web.hub.settings_root', 'web.hub.plugin_extensions', 'web.hub.plugins'],
  )
})
