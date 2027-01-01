import { lazy, Suspense } from 'react'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  WEB_I18N_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import { Network } from 'lucide-react'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }
import styles from './im.module.css'

const IM_PLUGIN_ID = 'builtin:im'

const LazyImConsolePage = lazy(() => import('./ImConsolePage.js'))

const plugin: CoworkerPlugin = {
  manifest: {
    id: IM_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Coworker IM',

    category: 'im',
    localizedDisplayName: { 'zh-CN': 'CoWorker IM', en: 'Coworker IM' },
    localizedDescription: {
      'zh-CN':
        '托管点对点端到端加密 IM 网络运行时、A2A HTTP/SSE 路由、注意力桥接与管理端协作网络控制台。',
      en: 'Peer-to-peer E2EE IM network runtime, A2A routes, Attention bridge, and admin console.',
    },
    docsUrl: 'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/im/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(IM_PLUGIN_ID, { 'zh-CN': zhCN, en })

    const renderPage = () => (
      <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
        <LazyImConsolePage ctx={ctx} />
      </Suspense>
    )

    slots.registerList(
      ADMIN_NAV_EP,
      {
        id: 'im-network',
        workspace: 'primary',
        path: '/admin/p/im',
        labelKey: 'nav.label',
        namespace: IM_PLUGIN_ID,
        icon: Network,
        order: 60,
      },
      { key: 'im-network' },
    )

    slots.registerKeyed(
      ADMIN_ROUTE_EP,
      {
        key: 'im',
        pathPattern: '/admin/p/im/*',
        titleKey: 'nav.label',
        namespace: IM_PLUGIN_ID,
        Component: renderPage,
      },
      { priority: -10 },
    )
  },
}

export default plugin
