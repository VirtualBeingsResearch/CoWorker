import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { catalogKeys, configureLocale, withLocale, type PluginTranslator } from '@coworker/i18n'
import { trTelegram } from '@coworker/plugin-channel-telegram'
import { trWeCom } from '@coworker/plugin-channel-wecom'
import { trWeixin } from '@coworker/plugin-channel-weixin'
import { trOpenAiCompat } from '@coworker/plugin-channel-openai-compat'
import { trIm } from '@coworker/plugin-im'
import { trTunnel } from '@coworker/plugin-net-tunnel'
import { trWebSearch } from '@coworker/plugin-tool-web-search'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const catalogs = path.join(repoRoot, 'packages/i18n/catalogs')

interface Baseline {
  catalogs: Record<string, Record<string, Record<'zh-CN' | 'en', string>>>
}

const baseline = JSON.parse(
  readFileSync(path.join(repoRoot, 'scripts/test/fixtures/pluginChannelI18nBaseline.json'), 'utf8'),
) as Baseline

const TRANSLATORS: Record<string, PluginTranslator> = {
  'channel-telegram': trTelegram,
  'channel-wecom': trWeCom,
  'channel-weixin': trWeixin,
  'channel-openai-compat': trOpenAiCompat,
  im: trIm,
  'net-tunnel': trTunnel,
  'tool-web-search': trWebSearch,
}

function loadRuntime(slug: string, locale: 'zh-CN' | 'en'): Record<string, string> {
  return JSON.parse(
    readFileSync(path.join(repoRoot, 'plugins', slug, 'locales', `runtime.${locale}.json`), 'utf8'),
  ) as Record<string, string>
}

describe('channel and IM plugin bilingual i18n baseline', () => {
  it('keeps every migrated channel/IM/config/prompt template byte-identical in plugin runtime dictionaries and translators', () => {
    for (const [slug, entries] of Object.entries(baseline.catalogs)) {
      const translator = TRANSLATORS[slug]
      expect(translator, `missing translator for ${slug}`).toBeDefined()
      for (const locale of ['zh-CN', 'en'] as const) {
        const runtime = loadRuntime(slug, locale)
        for (const [key, values] of Object.entries(entries)) {
          expect(runtime[key], `${slug} ${locale} runtime dict ${key}`).toBe(values[locale])
          expect(
            withLocale(locale, () => translator!(key)),
            `${slug} ${locale} translator ${key}`,
          ).toBe(values[locale])
        }
      }
    }
  })

  it('removes all migrated channel, IM, and plugin config keys from the central catalogs', () => {
    configureLocale('zh-CN', catalogs)
    const zh = new Set(catalogKeys('zh-CN'))
    configureLocale('en', catalogs)
    const en = new Set(catalogKeys('en'))
    for (const entries of Object.values(baseline.catalogs)) {
      for (const key of Object.keys(entries)) {
        expect(zh.has(key), `zh-CN still contains ${key}`).toBe(false)
        expect(en.has(key), `en still contains ${key}`).toBe(false)
      }
    }
  })
})
