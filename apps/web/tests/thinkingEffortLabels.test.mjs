import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { hasCoreKey, lookupCoreValue } from './helpers/i18nTestCatalog.mjs'

const providerSettings = await readFile(
  new URL('../src/admin/providerSettings.ts', import.meta.url),
  'utf8',
)

// The API keeps provider-native enum values; the menu must not show them raw.
const labels = [
  ["''", 'common.provider_default', 'Provider default'],
  ['none', 'common.thinking_off', 'Thinking off'],
  ['minimal', 'common.very_low', 'Very low'],
  ['low', 'common.low', 'Low'],
  ['medium', 'common.medium', 'Medium'],
  ['high', 'common.high', 'High'],
  ['xhigh', 'common.very_high', 'Very high'],
  ['max', 'common.maximum', 'Maximum'],
]

test('thinking effort options read as a localized scale instead of raw enums', () => {
  assert.match(providerSettings, /label: t\(THINKING_EFFORT_LABELS\[level\] \|\| level\)/)
  for (const [value, key] of labels) {
    assert.match(providerSettings, new RegExp(`^\\s*${value}: ['"]${key}['"],`, 'm'))
  }
})

test('every thinking effort label has its English locale entry', () => {
  for (const [, key, english] of labels) {
    assert.ok(hasCoreKey(key), key)
    assert.equal(lookupCoreValue('en', key), english, key)
  }
})
