import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')
const PLUGINS_DIR = path.join(REPO_ROOT, 'plugins')
const CATALOGS_DIR = path.join(REPO_ROOT, 'packages/i18n/catalogs')

function pluginSlugs(): string[] {
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

function readJsonObject(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
}

function placeholders(template: string): string[] {
  return [...new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]!))].sort()
}

function sourceFiles(dir: string, extensions: readonly string[]): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full, extensions))
    else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push(full)
  }
  return out
}

function importSpecifiers(source: string): string[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const specs: string[] = []
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of clean.matchAll(pattern)) {
      if (match[1]) specs.push(match[1])
    }
  }
  return specs
}

describe('per-plugin i18n guardrails', () => {
  it('keeps every plugin UI and runtime locale pair complete, key-aligned, and placeholder-aligned', () => {
    const problems: string[] = []
    for (const slug of pluginSlugs()) {
      const localeDir = path.join(PLUGINS_DIR, slug, 'locales')
      for (const [kind, zhName, enName] of [
        ['ui', 'zh-CN.json', 'en.json'],
        ['runtime', 'runtime.zh-CN.json', 'runtime.en.json'],
      ] as const) {
        const zhPath = path.join(localeDir, zhName)
        const enPath = path.join(localeDir, enName)
        if (!existsSync(zhPath)) problems.push(`${slug}: missing locales/${zhName}`)
        if (!existsSync(enPath)) problems.push(`${slug}: missing locales/${enName}`)
        if (!existsSync(zhPath) || !existsSync(enPath)) continue
        const zh = readJsonObject(zhPath)
        const en = readJsonObject(enPath)
        const zhKeys = Object.keys(zh).sort()
        const enKeys = Object.keys(en).sort()
        if (JSON.stringify(zhKeys) !== JSON.stringify(enKeys)) {
          problems.push(`${slug} ${kind}: zh-CN and en key sets differ`)
          continue
        }
        for (const key of zhKeys) {
          const zhValue = zh[key]
          const enValue = en[key]
          if (typeof zhValue !== 'string' || typeof enValue !== 'string') {
            problems.push(`${slug} ${kind}: ${key} must be a string in both locales`)
            continue
          }
          const zhPlaceholders = placeholders(zhValue)
          const enPlaceholders = placeholders(enValue)
          if (JSON.stringify(zhPlaceholders) !== JSON.stringify(enPlaceholders)) {
            problems.push(
              `${slug} ${kind}: ${key} placeholders zh-CN=${zhPlaceholders.join(',')} en=${enPlaceholders.join(',')}`,
            )
          }
        }
      }
    }
    expect(problems).toEqual([])
  })

  it('forbids plugin browser sources from importing Node runtime locale dictionaries', () => {
    const offenders: string[] = []
    for (const slug of pluginSlugs()) {
      for (const file of sourceFiles(path.join(PLUGINS_DIR, slug, 'src', 'web'), [
        '.ts',
        '.tsx',
        '.mts',
        '.mjs',
        '.js',
        '.jsx',
      ])) {
        for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
          if (
            /runtime\.(?:zh-CN|en)\.json$/.test(spec) ||
            /(?:^|\/)runtime\.[^/]+\.json$/.test(spec)
          ) {
            offenders.push(`${path.relative(REPO_ROOT, file)} imports ${spec}`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('keeps inline declarative locale literal blocks out of plugin entrypoints', () => {
    const inlineLocaleBlock = /locales\s*:\s*\{\s*(?:['"](?:zh-CN|en)['"]|zh-CN|en)\s*:\s*\{/
    const offenders: string[] = []
    for (const slug of pluginSlugs()) {
      const file = path.join(PLUGINS_DIR, slug, 'src', 'plugin.ts')
      if (existsSync(file) && inlineLocaleBlock.test(readFileSync(file, 'utf8'))) {
        offenders.push(`plugins/${slug}/src/plugin.ts`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('registers every non-empty plugin runtime dictionary through createPluginTranslator and I18N_SERVICE', () => {
    const nonEmptySlugs = pluginSlugs().filter((slug) => {
      const zh = readJsonObject(path.join(PLUGINS_DIR, slug, 'locales', 'runtime.zh-CN.json'))
      return Object.keys(zh).length > 0
    })
    expect(nonEmptySlugs.length).toBeGreaterThanOrEqual(12)
    for (const slug of nonEmptySlugs) {
      const i18nPath = path.join(PLUGINS_DIR, slug, 'src', 'i18n.ts')
      expect(existsSync(i18nPath), `${slug} has runtime keys and must define src/i18n.ts`).toBe(
        true,
      )
      const i18nSource = readFileSync(i18nPath, 'utf8')
      expect(i18nSource, `${slug} should use createPluginTranslator`).toContain(
        'createPluginTranslator',
      )
      expect(i18nSource, `${slug} should load runtime.zh-CN.json`).toContain('runtime.zh-CN.json')
      expect(i18nSource, `${slug} should load runtime.en.json`).toContain('runtime.en.json')
      const pluginSource = readFileSync(path.join(PLUGINS_DIR, slug, 'src', 'plugin.ts'), 'utf8')
      expect(pluginSource, `${slug} should register its runtime dictionary`).toMatch(
        /ctx\.i18n\?\.register\(/,
      )
      expect(pluginSource, `${slug} should declare the optional I18N_SERVICE dependency`).toContain(
        'I18N_SERVICE.id',
      )
    }
  })

  it('removes migrated plugin catalogs and sections from the core TOML catalog tree', () => {
    for (const locale of ['zh-CN', 'en']) {
      for (const file of ['im.toml', 'service_host.toml', 'tunnel.toml']) {
        expect(existsSync(path.join(CATALOGS_DIR, locale, file)), `${locale}/${file}`).toBe(false)
      }
      const api = readFileSync(path.join(CATALOGS_DIR, locale, 'api.toml'), 'utf8')
      expect(api).not.toMatch(/^\[api\.(relay|im|openai)\]/m)
      const runtime = readFileSync(path.join(CATALOGS_DIR, locale, 'runtime.toml'), 'utf8')
      expect(runtime).not.toMatch(/^\[channel\.(telegram|wecom|weixin|openai)\]/m)
      expect(runtime).not.toMatch(/^\[config\.(telegram|wecom|web_search|tunnel)\]/m)
      expect(runtime).not.toMatch(/^label_(telegram|wecom|weixin)\s*=/m)
      const prompt = readFileSync(path.join(CATALOGS_DIR, locale, 'prompt.toml'), 'utf8')
      expect(prompt).not.toMatch(/^(im|telegram|weixin|wecom|openai)\s*=/m)
    }
  })
})
