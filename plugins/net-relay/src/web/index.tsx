import { lazy, Suspense } from 'react'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  WEB_I18N_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }
import styles from './relay.module.css'

const NET_RELAY_PLUGIN_ID = 'builtin:net-relay'

const LazyRelayPage = lazy(() => import('./RelayPage.js'))

const plugin: CoworkerPlugin = {
  manifest: {
    id: NET_RELAY_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Relay Client',

    category: 'network',
    localizedDisplayName: { 'zh-CN': 'Relay 客户端', en: 'Relay Client' },
    localizedDescription: {
      'zh-CN':
        '托管出站端到端加密 Relay 会话，将远程 HTTP 请求转发到本机白名单路由并提供管理接口与面板。',
      en: 'Outbound E2EE relay session with admin management routes and an admin panel.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/net-relay/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(NET_RELAY_PLUGIN_ID, { 'zh-CN': zhCN, en })

    const renderPage = () => (
      <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
        <LazyRelayPage ctx={ctx} />
      </Suspense>
    )

    slots.registerKeyed(
      ADMIN_SETTINGS_PANEL_EP,
      {
        key: 'relay',
        group: 'relay',
        settingsGroup: 'network',
        navLabelKey: 'nav.label',
        descriptionKey: 'nav.description',
        namespace: NET_RELAY_PLUGIN_ID,
        order: 10,
        searchTerms: ['relay', 'remote', 'pairing', 'e2ee'],
        Component: renderPage,
      },
      { priority: -10 },
    )

    slots.registerKeyed(
      ADMIN_ROUTE_EP,
      {
        key: 'net-relay',
        pathPattern: '/admin/p/net-relay/*',
        titleKey: 'nav.label',
        namespace: NET_RELAY_PLUGIN_ID,
        Component: renderPage,
      },
      { priority: -10 },
    )
  },
}

export default plugin
