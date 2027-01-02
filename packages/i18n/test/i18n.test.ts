import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  catalogKeys,
  configureLocale,
  createPluginTranslator,
  registerPluginCatalog,
  tr,
  withLocale,
} from '../src/index.js'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const catalogsDir = path.join(pkgDir, 'catalogs')
const packagesDir = path.resolve(pkgDir, '..')

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!)
  return [...new Set(matches)].sort()
}

/** Every key that a package's `src` asks `tr` for by name, and the files that ask. A key assembled at run time is not among them. */
function literalKeys(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const at = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') visit(at)
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        const where = path.relative(packagesDir, at).split(path.sep).join('/')
        for (const match of readFileSync(at, 'utf8').matchAll(/\btr\(\s*['"`]([\w.-]+)['"`]/g)) {
          const files = found.get(match[1]!) ?? new Set<string>()
          files.add(where)
          found.set(match[1]!, files)
        }
      }
    }
  }
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    const src = path.join(packagesDir, entry.name, 'src')
    if (entry.isDirectory() && existsSync(src)) visit(src)
  }
  return found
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

  it('answers every key the code asks for by name, in both languages', () => {
    configureLocale('zh-CN', catalogsDir)
    // A missing key is answered with its own name, so nothing downstream notices that a line is gone.
    const entries = new Map<string, Set<string>>([
      ['zh-CN', new Set(catalogKeys('zh-CN'))],
      ['en', new Set(catalogKeys('en'))],
    ])
    const gone: string[] = []
    for (const [key, files] of literalKeys()) {
      for (const [locale, known] of entries) {
        if (!known.has(key)) gone.push(`${locale}: ${key} <- ${[...files].join(', ')}`)
      }
    }
    expect(gone).toEqual([])
    expect(literalKeys().size).toBeGreaterThan(800)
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
    const hub = JSON.parse(
      readFileSync(path.resolve(pkgDir, '../../apps/web/src/i18n/hub.generated.json'), 'utf8'),
    ) as typeof bundled
    for (const locale of ['zh-CN', 'en']) {
      expect(hub[locale]).toEqual(
        Object.fromEntries(
          Object.entries(bundled[locale]!).filter(([key]) => key.startsWith('web.hub.')),
        ),
      )
    }
  })

  it.each(['zh-CN', 'en'] as const)('renders IM messages and receipts in %s', (locale) => {
    configureLocale(locale, catalogsDir)
    const imRoot = path.resolve(pkgDir, '../../plugins/im/locales')
    const imTranslate = createPluginTranslator('test:plugin-im-runtime', {
      'zh-CN': JSON.parse(readFileSync(path.join(imRoot, 'runtime.zh-CN.json'), 'utf8')) as Record<
        string,
        string
      >,
      en: JSON.parse(readFileSync(path.join(imRoot, 'runtime.en.json'), 'utf8')) as Record<
        string,
        string
      >,
    })
    const chinese = locale === 'zh-CN'
    const room = '接口讨论'
    const content = 'Keep {{node_id}} and #24 verbatim.'
    const message = imTranslate('im.room_inbound', {
      kind: 'group',
      room,
      time: '12-06 15:20',
      speaker: 'Ana',
      content,
    })
    expect(message).toBe(`[group ${room} | 12-06 15:20] Ana${chinese ? '：' : ': '}${content}`)
    expect(imTranslate('im.room_quote_recalled', { target_seq: 142 })).toBe(
      chinese ? '[引用 #142：[被撤回消息]]' : '[Quote #142: [recalled message]]',
    )
    expect(imTranslate('im.help_room')).toBe(chinese ? '房间操作' : 'Room actions')
    expect(imTranslate('im.help_space')).toBe(chinese ? '空间操作' : 'Space actions')
    expect(imTranslate('im.help_control')).toBe(chinese ? 'IM 节点操作' : 'IM node actions')
    expect(imTranslate('im.online')).toBe(chinese ? '在线' : 'online')
    expect(imTranslate('im.offline')).toBe(chinese ? '离线' : 'offline')
    expect(imTranslate('im.post_ack', { channel_id: 'room:core@im_ab', seq: 14 })).toBe(
      chinese ? '已送达 room:core@im_ab (seq=14)。' : 'Delivered to room:core@im_ab (seq=14).',
    )
    for (const receipt of [
      'post_queued',
      'action_queued',
      'invite_queued',
      'query_timeout',
      'dm_queued',
    ]) {
      const result = imTranslate(`im.${receipt}`, {
        timeout: '125ms',
        id: 'request-42',
        expires_local: '12-13 15:20',
      })
      expect(result).toMatch(
        chinese ? /^等待 125ms 上游未响应/ : /^No upstream response after 125ms/,
      )
      expect(result).not.toContain('{{')
      if (receipt === 'query_timeout') expect(result).toContain('error=upstream_unreachable')
      else expect(result).toContain('request-42')
    }
  })

  it('prefers the registered I18N_SERVICE catalog and falls back to bundled plugin dictionaries', () => {
    configureLocale('zh-CN', catalogsDir)
    const namespace = 'test:plugin-translator'
    const translate = createPluginTranslator(namespace, {
      'zh-CN': { greet: '你好 {{name}}' },
      en: { greet: 'Hello {{name}}' },
    })
    expect(translate('greet', { name: 'A' })).toBe('你好 A')
    expect(withLocale('en', () => translate('greet', { name: 'A' }))).toBe('Hello A')
    expect(translate('missing')).toBe('missing')

    const unregister = registerPluginCatalog(namespace, {
      'zh-CN': { greet: '已注册 {{name}}' },
      en: { greet: 'Registered {{name}}' },
    })
    expect(translate('greet', { name: 'B' })).toBe('已注册 B')
    expect(withLocale('en', () => translate('greet', { name: 'B' }))).toBe('Registered B')
    const unregisterNewer = registerPluginCatalog(namespace, {
      'zh-CN': { greet: '新注册 {{name}}' },
      en: { greet: 'Newer {{name}}' },
    })
    // A stale disposer from an earlier registration must not wipe out a newer entry.
    unregister()
    expect(translate('greet', { name: 'B' })).toBe('新注册 B')
    expect(withLocale('en', () => translate('greet', { name: 'B' }))).toBe('Newer B')
    unregisterNewer()
    expect(translate('greet', { name: 'B' })).toBe('你好 B')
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
