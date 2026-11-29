import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { catalogKeys, configureLocale, tr, withLocale } from '../src/index.js'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const catalogsDir = path.join(pkgDir, 'catalogs')

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!)
  return [...new Set(matches)].sort()
}

describe('@coworker/i18n (packages/i18n/catalogs)', () => {
  it('loads zh-CN and en catalogs with identical file names, keys, and placeholder sets', () => {
    configureLocale('zh-CN', catalogsDir)
    const zhFiles = readdirSync(path.join(catalogsDir, 'zh-CN'))
      .filter((f) => f.endsWith('.toml'))
      .sort()
    const enFiles = readdirSync(path.join(catalogsDir, 'en'))
      .filter((f) => f.endsWith('.toml'))
      .sort()
    expect(zhFiles.length).toBeGreaterThan(0)
    expect(zhFiles).toEqual(enFiles)

    const zhKeys = catalogKeys('zh-CN')
    const enKeys = catalogKeys('en')
    expect(zhKeys.length).toBeGreaterThan(50)
    expect(zhKeys).toEqual(enKeys)

    const mismatches: string[] = []
    for (const key of zhKeys) {
      const zhTemplate = tr(key)
      const enTemplate = withLocale('en', () => tr(key))
      const zhPh = extractPlaceholders(zhTemplate)
      const enPh = extractPlaceholders(enTemplate)
      if (JSON.stringify(zhPh) !== JSON.stringify(enPh)) {
        mismatches.push(`${key}: zh-CN=${zhPh.join(',')} vs en=${enPh.join(',')}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('keeps the bundled catalogs in sync with source TOMLs', () => {
    configureLocale('zh-CN', catalogsDir)
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-i18n-bundle-'))
    const outPath = path.join(outDir, 'catalogs.json')
    execFileSync(process.execPath, [path.join(pkgDir, 'scripts', 'bundle-catalogs.mjs'), outPath])
    const bundled = JSON.parse(readFileSync(outPath, 'utf8')) as Record<
      string,
      Record<string, string>
    >
    expect(Object.keys(bundled['zh-CN'] ?? {}).sort()).toEqual(catalogKeys('zh-CN'))
    expect(Object.keys(bundled['en'] ?? {}).sort()).toEqual(catalogKeys('en'))
  })

  it('switches locale cleanly via AsyncLocalStorage without leaking', () => {
    configureLocale('zh-CN')
    const zh = tr('api.auth.communication_token_invalid')
    const en = withLocale('en', () => tr('api.auth.communication_token_invalid'))
    expect(zh).not.toBe(en)
    expect(zh).not.toBe('api.auth.communication_token_invalid')
    expect(en).not.toBe('api.auth.communication_token_invalid')
  })
})
