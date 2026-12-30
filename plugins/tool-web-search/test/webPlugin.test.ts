import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ADMIN_SETTINGS_PANEL_EP, WEB_I18N_SERVICE } from '@coworker/web-contracts'
import { createMockWebHost } from '@coworker/web-testing'
import webPlugin from '../src/web/index.js'
import {
  ALL_WEB_SEARCH_KEYS,
  SEARCH_BACKENDS,
  SEARCH_FIELD_META,
  TOOL_WEB_SEARCH_PLUGIN_ID,
  providerConfigured,
  searchBackendOrder,
} from '../src/web/searchConfig.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('tool-web-search browser plugin', () => {
  it('keeps zh-CN and en locale keys strictly aligned', () => {
    const zh = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'zh-CN.json'), 'utf8'),
    ) as Record<string, string>
    const en = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'en.json'), 'utf8'),
    ) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const meta of Object.values(SEARCH_FIELD_META)) {
      expect(zh, meta.labelKey).toHaveProperty(meta.labelKey)
      if (meta.hintKey) expect(zh, meta.hintKey).toHaveProperty(meta.hintKey)
    }
    for (const backend of SEARCH_BACKENDS) {
      expect(zh, backend.labelKey).toHaveProperty(backend.labelKey)
      expect(zh, backend.summaryKey).toHaveProperty(backend.summaryKey)
    }
  })

  it('registers its settings panel and locales in an isolated browser host and cleans up on disable', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined
    mock.host.register({
      manifest: {
        id: 'test:i18n-probe',
        version: '0.1.0',
        apiVersion: webPlugin.manifest.apiVersion,
        trustTier: 'local',
        target: 'browser',
        displayName: 'i18n Probe',
        requires: [WEB_I18N_SERVICE.id],
      },
      apply(ctx) {
        const i18n = ctx.services.require(WEB_I18N_SERVICE)
        translate = (key) => i18n.t(TOOL_WEB_SEARCH_PLUGIN_ID, key)
      },
    })
    mock.host.register(webPlugin)
    await mock.start()

    const panels = mock.host.extensionPoints.list(ADMIN_SETTINGS_PANEL_EP)
    expect(panels).toHaveLength(1)
    expect(panels[0]).toMatchObject({
      key: 'web_search',
      group: 'web_search',
      settingsGroup: 'runtime',
      namespace: TOOL_WEB_SEARCH_PLUGIN_ID,
    })

    expect(translate?.('nav.label')).toBe('联网搜索')
    mock.setLanguage('en')
    expect(translate?.('nav.label')).toBe('Web search')

    await mock.host.disable(TOOL_WEB_SEARCH_PLUGIN_ID)
    expect(mock.host.extensionPoints.list(ADMIN_SETTINGS_PANEL_EP)).toHaveLength(0)
    expect(translate?.('nav.label')).toBe('nav.label')

    await mock.shutdown()
  })

  it('orders backends deterministically and evaluates credential readiness', () => {
    expect(searchBackendOrder(['tavily', 'bocha', 'tavily', 'unknown']).slice(0, 3)).toEqual([
      'tavily',
      'bocha',
      'qianfan',
    ])
    expect(ALL_WEB_SEARCH_KEYS).toContain('provider_order')
    expect(ALL_WEB_SEARCH_KEYS).toContain('disabled_providers')
    expect(providerConfigured('ddgs', {}, {}, {})).toBe(true)
    expect(providerConfigured('tavily', {}, {}, {})).toBe(false)
    expect(providerConfigured('tavily', {}, { 'web_search.tavily_api_key': 'tvly-1' }, {})).toBe(
      true,
    )
    expect(
      providerConfigured(
        'zhipu',
        { zhipu_use_llm_key: true },
        {},
        { 'llm.zhipu_api_key': { configured: true, last4: '9999' } },
      ),
    ).toBe(true)
    expect(providerConfigured('searxng', { searxng_url: 'https://search.local' }, {}, {})).toBe(
      true,
    )
    expect(providerConfigured('keenable', { keenable_anonymous: true }, {}, {})).toBe(true)
  })
})
