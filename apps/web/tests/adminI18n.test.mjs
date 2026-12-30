import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { ENGLISH_SINGULAR_OVERRIDES, selectEnglishPhrase } from '../src/i18n/plural.ts'
import { CORE_LOCALE_BUNDLES, allCoreEntries, hasCoreKey } from './helpers/i18nTestCatalog.mjs'

const sourceRoot = fileURLToPath(new URL('../src', import.meta.url))
const i18nEngine = await readFile(new URL('../src/i18n/admin.tsx', import.meta.url), 'utf8')
const dateTimeSource = await readFile(new URL('../src/lib/dateTime.ts', import.meta.url), 'utf8')
const configLabelsSource = await readFile(
  new URL('../src/admin/settings/configLabels.ts', import.meta.url),
  'utf8',
)
const navigationSource = await readFile(
  new URL('../src/admin/adminNavigation.ts', import.meta.url),
  'utf8',
)
const settingsSource = await readFile(
  new URL('../src/admin/AdminSettingsPage.tsx', import.meta.url),
  'utf8',
)
const cjk = /[\u3400-\u9fff]/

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

test('retires monolithic catalog.ts and removes language/timezone module singletons', () => {
  assert.equal(existsSync(new URL('../src/i18n/catalog.ts', import.meta.url)), false)
  assert.doesNotMatch(i18nEngine, /\bactiveLanguage\b/)
  assert.doesNotMatch(i18nEngine, /\bactiveSurface\b/)
  assert.doesNotMatch(dateTimeSource, /^\s*let\s+serverTimezone\b/m)
  assert.doesNotMatch(dateTimeSource, /^\s*let\s+dateTimeLocale\b/m)
})

test('maintains 100% zh-CN / en key parity across all domain locale namespaces', () => {
  const namespaces = Object.keys(CORE_LOCALE_BUNDLES).filter((ns) => ns !== 'hub')
  assert.ok(namespaces.length >= 15)
  for (const ns of namespaces) {
    const bundle = CORE_LOCALE_BUNDLES[ns]
    const zhKeys = Object.keys(bundle['zh-CN']).sort()
    const enKeys = Object.keys(bundle.en).sort()
    assert.deepEqual(enKeys, zhKeys, `locale key mismatch in namespace ${ns}`)
    for (const key of enKeys) {
      assert.ok(!cjk.test(bundle.en[key]), `CJK leak in ${ns}.en.${key}: ${bundle.en[key]}`)
      const placeholders = (text) =>
        [...text.matchAll(/\{\{(\w+)\}\}/g)]
          .map((match) => match[1])
          .sort()
          .join(',')
      assert.equal(
        placeholders(bundle.en[key]),
        placeholders(bundle['zh-CN'][key]),
        `placeholder mismatch in ${ns}.${key}`,
      )
    }
  }
})

test('selects the English singular override only for one item', () => {
  const sample = allCoreEntries().find((entry) => entry.key in ENGLISH_SINGULAR_OVERRIDES)
  assert.ok(sample, 'expected at least one singular override entry')
  assert.equal(
    selectEnglishPhrase(sample.key, sample.en, { count: 1 }),
    ENGLISH_SINGULAR_OVERRIDES[sample.key],
  )
  assert.equal(
    selectEnglishPhrase(sample.key, sample.en, { count: '1' }),
    ENGLISH_SINGULAR_OVERRIDES[sample.key],
  )
  assert.equal(selectEnglishPhrase(sample.key, sample.en, { count: 0 }), sample.en)
  assert.equal(selectEnglishPhrase(sample.key, sample.en, { count: 2 }), sample.en)
  assert.equal(selectEnglishPhrase(sample.key, sample.en), sample.en)
})

test('keeps singular overrides aligned with domain locale namespaces', () => {
  for (const [key, value] of Object.entries(ENGLISH_SINGULAR_OVERRIDES)) {
    assert.ok(hasCoreKey(key), `missing locale key for singular override: ${key}`)
    assert.match(value, /\{\{count\}\}/)
    assert.ok(!cjk.test(value), `singular override should be English: ${key}`)
  }
})

test('resolves every namespaced key passed to t() and keeps t() free of CJK literals', async () => {
  const files = (await walk(sourceRoot)).filter(
    (path) =>
      !path.endsWith('/i18n/locales.ts') &&
      !path.endsWith('/i18n/plural.ts') &&
      !path.includes('/ui-demo/'),
  )
  const missing = []
  const cjkCalls = []
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const match of source.matchAll(/\bt\(\s*(['"])((?:\\.|(?!\1).)*)\1/gs)) {
      const key = match[2]
      const line = source.slice(0, match.index).split('\n').length
      if (cjk.test(key)) cjkCalls.push(`${file.replace(sourceRoot, 'src')}:${line} ${key}`)
      else if (/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/.test(key) && !hasCoreKey(key)) {
        missing.push(`${file.replace(sourceRoot, 'src')}:${line} ${key}`)
      }
    }
  }
  assert.deepEqual([...new Set(cjkCalls)], [])
  assert.deepEqual([...new Set(missing)], [])
})

test('does not leave untranslated CJK string literals in source files', async () => {
  // Explicit allowlist of non-UI protocol markers, locale autonyms, and language-branched defaults.
  const allowedLiterals = new Set([
    'src/admin/AdminApp.tsx:搭档',
    'src/admin/AdminBootstrap.tsx:阿澈',
    'src/admin/AdminBootstrap.tsx:星野',
    'src/admin/AdminMemoryPage.tsx:并行思考',
    'src/admin/providerSettings.ts:简体中文 (zh-CN)',
    'src/components/ChatDock.tsx:🫧 泡泡：',
    'src/components/ChatDock.tsx:连接被拒绝：',
    'src/main.tsx:搭档中枢',
    'src/main.tsx:搭档状态',
  ])
  const files = (await walk(sourceRoot)).filter(
    (path) =>
      !path.includes('/i18n/') && !path.includes('/ui-demo/') && !path.includes('/locales/'),
  )
  const leaks = []
  for (const file of files) {
    const rel = file.replace(sourceRoot, 'src').replaceAll('\\', '/')
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/)
    lines.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, '')
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
      for (const match of code.matchAll(
        /(["'`])((?:\\.|(?!\1).)*[\u4e00-\u9fff](?:\\.|(?!\1).)*)\1/g,
      )) {
        const text = match[2]
        if (allowedLiterals.has(`${rel}:${text}`)) continue
        leaks.push(`${rel}:${index + 1} ${JSON.stringify(text)}`)
      }
    })
  }
  assert.deepEqual(leaks, [])
})

test('keeps core label maps keyed by valid locale identifiers', () => {
  const blocks = [
    configLabelsSource.slice(configLabelsSource.indexOf('export const CONFIG_LABELS')),
    settingsSource.slice(
      settingsSource.indexOf('const GROUP_LABELS: Record<string, string> = {'),
      settingsSource.indexOf(
        '\n}',
        settingsSource.indexOf('const GROUP_LABELS: Record<string, string> = {'),
      ),
    ),
    navigationSource.slice(
      navigationSource.indexOf('export const NAV: Array'),
      navigationSource.indexOf('export const DEFAULT_SECTION_BY_WORKSPACE'),
    ),
  ]
  const missing = []
  for (const block of blocks) {
    for (const match of block.matchAll(/:\s*(['"])([a-z][a-z0-9_]*\.[a-z0-9_]+)\1/g)) {
      const key = match[2]
      if (
        key.startsWith('web.hub.') ||
        key.startsWith('llm.') ||
        key.startsWith('memory.') ||
        key.startsWith('agent.') ||
        key.startsWith('api.') ||
        key.startsWith('i18n.') ||
        key.startsWith('relay.')
      )
        continue
      if (!hasCoreKey(key)) missing.push(key)
    }
  }
  assert.deepEqual([...new Set(missing)], [])
})
