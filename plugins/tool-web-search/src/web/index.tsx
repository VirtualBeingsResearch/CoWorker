import { lazy, Suspense } from 'react'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_SETTINGS_PANEL_EP,
  WEB_I18N_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }
import { TOOL_WEB_SEARCH_PLUGIN_ID } from './searchConfig.js'
import styles from './webSearch.module.css'

const LazyWebSearchSettingsPage = lazy(() => import('./WebSearchSettingsPage.js'))

const plugin: CoworkerPlugin = {
  manifest: {
    id: TOOL_WEB_SEARCH_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Web Search Tools',

    category: 'tools',
    localizedDisplayName: { 'zh-CN': '联网搜索工具', en: 'Web Search Tools' },
    localizedDescription: {
      'zh-CN':
        '托管 search_web 与 fetch_url 两个网页搜索/抓取工具，提供多搜索引擎后端策略与独立设置面板。',
      en: 'search_web / fetch_url backed by the configured web_search providers.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/tool-web-search/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(TOOL_WEB_SEARCH_PLUGIN_ID, {
      'zh-CN': zhCN,
      en,
    })

    slots.registerKeyed(
      ADMIN_SETTINGS_PANEL_EP,
      {
        key: 'web_search',
        group: 'web_search',
        settingsGroup: 'runtime',
        navLabelKey: 'nav.label',
        descriptionKey: 'nav.description',
        namespace: TOOL_WEB_SEARCH_PLUGIN_ID,
        order: 5,
        searchTerms: [
          'web search',
          'search',
          'tavily',
          'bocha',
          'zhipu',
          'searxng',
          'ddgs',
          'deepseek',
          'qianfan',
          'linkai',
          'anysearch',
          'serply',
          'keenable',
        ],
        searchFields: [
          {
            field: 'strategy',
            labelKey: 'field.strategy.label',
            cardTitleKey: 'section.policy.title',
          },
          {
            field: 'provider',
            labelKey: 'field.provider.label',
            cardTitleKey: 'section.policy.title',
          },
          {
            field: 'timeout_seconds',
            labelKey: 'field.timeout_seconds.label',
            cardTitleKey: 'section.policy.title',
          },
        ],
        Component: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyWebSearchSettingsPage ctx={ctx} />
          </Suspense>
        ),
      },
      { priority: -5 },
    )
  },
}

export default plugin
