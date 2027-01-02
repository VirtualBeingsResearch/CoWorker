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
import styles from './tunnel.module.css'

const NET_TUNNEL_PLUGIN_ID = 'builtin:net-tunnel'

const LazyTunnelPage = lazy(() => import('./TunnelPage.js'))

const plugin: CoworkerPlugin = {
  manifest: {
    id: NET_TUNNEL_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Tunnel',

    category: 'network',
    localizedDisplayName: { 'zh-CN': 'Cloudflare Tunnel 隧道', en: 'Tunnel' },
    localizedDescription: {
      'zh-CN':
        '托管 cloudflared 子进程监督器，提供 Quick/Named Tunnel 连接、重连、测试与二维码端点分享。',
      en: 'Cloudflare tunnel supervision with quick/named connections, admin routes, and endpoint QR.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/net-tunnel/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(NET_TUNNEL_PLUGIN_ID, { 'zh-CN': zhCN, en })

    const renderPage = () => (
      <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
        <LazyTunnelPage ctx={ctx} />
      </Suspense>
    )

    slots.registerKeyed(
      ADMIN_SETTINGS_PANEL_EP,
      {
        key: 'tunnel',
        group: 'tunnel',
        settingsGroup: 'network',
        navLabelKey: 'nav.label',
        descriptionKey: 'nav.description',
        namespace: NET_TUNNEL_PLUGIN_ID,
        order: 20,
        searchTerms: ['tunnel', 'cloudflare', 'cloudflared', 'public', 'remote'],
        Component: renderPage,
      },
      { priority: -10 },
    )

    slots.registerKeyed(
      ADMIN_ROUTE_EP,
      {
        key: 'net-tunnel',
        pathPattern: '/admin/p/net-tunnel/*',
        titleKey: 'nav.label',
        namespace: NET_TUNNEL_PLUGIN_ID,
        Component: renderPage,
      },
      { priority: -10 },
    )
  },
}

export default plugin
