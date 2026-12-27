import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { ENGLISH_SINGULAR_OVERRIDES, selectEnglishPhrase } from '../src/i18n/plural.ts'
import { ENGLISH_PHRASES, STATUS_ENGLISH_PHRASES } from '../src/i18n/catalog.ts'

const sourceRoot = fileURLToPath(new URL('../src', import.meta.url))
const i18nEngine = await readFile(new URL('../src/i18n/admin.tsx', import.meta.url), 'utf8')
const bootstrapSource = await readFile(
  new URL('../src/admin/AdminBootstrap.tsx', import.meta.url),
  'utf8',
)
const settingsSource = await readFile(
  new URL('../src/admin/AdminSettingsPage.tsx', import.meta.url),
  'utf8',
)
const navigationSource = await readFile(
  new URL('../src/admin/adminNavigation.ts', import.meta.url),
  'utf8',
)
const configLabelsSource = await readFile(
  new URL('../src/admin/settings/configLabels.ts', import.meta.url),
  'utf8',
)
const cjk = /[\u3400-\u9fff]/

const translatedKeys = new Set([
  ...Object.keys(ENGLISH_PHRASES),
  ...Object.keys(STATUS_ENGLISH_PHRASES),
])
const englishValues = [
  ...Object.entries(ENGLISH_PHRASES),
  ...Object.entries(STATUS_ENGLISH_PHRASES),
].map(([key, value]) => ({ key, value }))

const SIMPLE_ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }
function decodeLiteral(raw) {
  return raw.replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g,
    (_, escape) => {
      if (escape[0] === 'u') {
        const hex = escape.startsWith('u{') ? escape.slice(2, -1) : escape.slice(1)
        return String.fromCodePoint(parseInt(hex, 16))
      }
      if (escape[0] === 'x') return String.fromCharCode(parseInt(escape.slice(1), 16))
      return SIMPLE_ESCAPES[escape] ?? escape
    },
  )
}

function blockValues(source, marker) {
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, `${marker} must exist`)
  const end = source.indexOf('\n}', start)
  assert.notEqual(end, -1, `${marker} must be a complete object`)
  return source.slice(start, end)
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) files.push(...(await walk(path)))
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(path)
  }
  return files
}

test('selects the English singular override only for one item', () => {
  assert.equal(
    selectEnglishPhrase('{{count}} 项能力', '{{count}} capabilities', { count: 1 }),
    '{{count}} capability',
  )
  assert.equal(
    selectEnglishPhrase('{{count}} 项能力', '{{count}} capabilities', { count: '1' }),
    '{{count}} capability',
  )
  assert.equal(
    selectEnglishPhrase('{{count}} 项能力', '{{count}} capabilities', { count: 0 }),
    '{{count}} capabilities',
  )
  assert.equal(
    selectEnglishPhrase('{{count}} 项能力', '{{count}} capabilities', { count: 2 }),
    '{{count}} capabilities',
  )
  assert.equal(
    selectEnglishPhrase('{{count}} 项能力', '{{count}} capabilities'),
    '{{count}} capabilities',
  )
})

test('keeps singular overrides aligned with the catalog', () => {
  for (const [key, value] of Object.entries(ENGLISH_SINGULAR_OVERRIDES)) {
    assert.ok(translatedKeys.has(key), `missing catalog key: ${key}`)
    assert.match(key, /\{\{count\}\}/)
    assert.match(value, /\{\{count\}\}/)
    assert.ok(!cjk.test(value), `singular override should be English: ${key}`)
  }
})

test('keeps every English catalog value free of untranslated Chinese', () => {
  const leaks = englishValues.filter((item) => cjk.test(item.value))
  assert.deepEqual(leaks, [])
})

test('translates every Chinese string passed to t()', async () => {
  const files = (await walk(sourceRoot)).filter((path) => !path.includes('/i18n/'))
  const missing = []
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const match of source.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/gs)) {
      const key = decodeLiteral(match[2])
      if (cjk.test(key) && !translatedKeys.has(key)) {
        const line = source.slice(0, match.index).split('\n').length
        missing.push(`${file.replace(sourceRoot, 'src')}:${line} ${key}`)
      }
    }
  }
  assert.deepEqual([...new Set(missing)], [])
})

test('translates every label rendered through the admin label maps', () => {
  const blocks = [
    blockValues(configLabelsSource, 'export const CONFIG_LABELS: Record<string, string> = {'),
    blockValues(bootstrapSource, 'const BOOTSTRAP_CONFIG_GROUP_LABELS: Record<string, string> = {'),
    blockValues(bootstrapSource, 'const BOOTSTRAP_CONFIG_GROUP_NOTES: Record<string, string> = {'),
    blockValues(settingsSource, 'const GROUP_LABELS: Record<string, string> = {'),
  ]
  const navBlock = navigationSource.slice(
    navigationSource.indexOf('export const NAV: Array'),
    navigationSource.indexOf('export const DEFAULT_SECTION_BY_WORKSPACE'),
  )
  blocks.push(navBlock)

  const missing = []
  for (const block of blocks) {
    for (const match of block.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const label = match[2]
      if (cjk.test(label) && !translatedKeys.has(label)) missing.push(label)
    }
  }
  assert.deepEqual([...new Set(missing)], [])
})

test('prefers the catalog for the active surface and falls back to the other', () => {
  assert.match(i18nEngine, /activeSurface = surface\b/)
  assert.match(
    i18nEngine,
    /const primary = activeSurface === 'admin'\s*\?\s*ENGLISH_PHRASES\s*:\s*STATUS_ENGLISH_PHRASES\b/,
  )
  assert.match(
    i18nEngine,
    /const secondary = activeSurface === 'admin'\s*\?\s*STATUS_ENGLISH_PHRASES\s*:\s*ENGLISH_PHRASES\b/,
  )
})
