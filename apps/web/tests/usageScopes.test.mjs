import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  USAGE_SCOPE_LABELS,
  USAGE_SCOPE_ORDER,
  usageScopeClassName,
  usageScopeEntries,
} from '../src/lib/usageStats.ts'

const analytics = await readFile(
  new URL('../src/admin/UsageAnalytics.tsx', import.meta.url),
  'utf8',
)

const CANONICAL_SCOPES = ['main', 'summary', 'vision', 'bubble', 'subconscious', 'memory_extract']

test('the scope filter exposes exactly the six canonical runtime scopes', () => {
  assert.deepEqual(USAGE_SCOPE_ORDER, CANONICAL_SCOPES)
  assert.ok(!USAGE_SCOPE_ORDER.includes('long_term'))
  assert.ok(!USAGE_SCOPE_ORDER.includes('mem0'))
})

test('scope labels cover the canonical scopes and keep legacy fallbacks harmless', () => {
  for (const scope of CANONICAL_SCOPES) {
    assert.ok(USAGE_SCOPE_LABELS[scope], `missing label for ${scope}`)
  }
  assert.equal(USAGE_SCOPE_LABELS['memory_extract'], 'common.memory_extraction')
  assert.equal(USAGE_SCOPE_LABELS['subconscious'], 'common.subconscious')
  // Extreme external old data still renders instead of leaking a raw key.
  assert.equal(USAGE_SCOPE_LABELS['long_term'], 'common.long_term_memory')
  assert.equal(USAGE_SCOPE_LABELS['mem0'], 'mem0')
})

test('scope ordering, class names, and entries stay canonical for legacy payloads', () => {
  const entries = usageScopeEntries({
    by_scope: {
      'subconscious:explore': {},
      long_term: {},
      memory_extract: {},
      subconscious: {},
      unknown: {},
    },
  })
  const keys = entries.map(([key]) => key)
  // The six canonical scopes always lead in the fixed order; stray legacy keys
  // (only possible from external old payloads) sort after them, never before.
  assert.deepEqual(
    keys.filter((key) => CANONICAL_SCOPES.includes(key)),
    CANONICAL_SCOPES,
  )
  assert.ok(keys.includes('unknown'))
  assert.equal(usageScopeClassName('memory_extract'), 'scope-memory_extract')
  assert.equal(usageScopeClassName('subconscious'), 'scope-subconscious')
  assert.equal(usageScopeClassName('long_term'), 'scope-unknown')
})

test('UsageAnalytics resets a scope filter that no longer exists in the window', () => {
  // Defensive fallback: after switching window or subject, a selected dynamic
  // scope may vanish from `scopeOptions`; the effect must fall back to `all`.
  assert.match(
    analytics,
    /if \(scopeKey !== 'all' && !scopeOptions\.includes\(scopeKey\)\) \{\s*setScopeKey\('all'\)/,
  )
})
