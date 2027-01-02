import { lazy, Suspense } from 'react'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginHostContext,
} from '@coworker/plugin-sdk'
import {
  ADMIN_NAV_EP,
  ADMIN_COMMAND_EP,
  WEB_API_SERVICE,
  WEB_FORMAT_SERVICE,
  WEB_ROUTER_SERVICE,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  WEB_I18N_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }
import styles from './service-host.module.css'

const PLUGIN_ID = 'builtin:service-host'
const LazyPage = lazy(() => import('./ServicesPage.js'))
const renderPage = (ctx: PluginHostContext) => (
  <Suspense fallback={<div className={styles.loading}>…</div>}>
    <LazyPage ctx={ctx} />
  </Suspense>
)

const plugin: CoworkerPlugin = {
  manifest: {
    id: PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Hosted Services',

    category: 'tools',
    localizedDisplayName: { 'zh-CN': '托管服务', en: 'Hosted Services' },
    localizedDescription: {
      'zh-CN': '通过 hosted_service 工具部署和管理静态站点、受管本机进程与获准的外部 HTTP 上游。',
      en: 'Publishes static sites and local services behind controlled host routes with the hosted_service tool.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/service-host/README.md',
    requires: [
      WEB_I18N_SERVICE.id,
      WEB_SLOTS_SERVICE.id,
      WEB_ROUTER_SERVICE.id,
      WEB_API_SERVICE.id,
      WEB_FORMAT_SERVICE.id,
    ],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)
    i18n.register(PLUGIN_ID, { 'zh-CN': zhCN, en })
    const router = ctx.services.require(WEB_ROUTER_SERVICE)
    slots.registerList(
      ADMIN_NAV_EP,
      {
        id: 'service-host',
        workspace: 'secondary',
        path: '/admin/p/service-host/',
        labelKey: 'nav.label',
        namespace: PLUGIN_ID,
        order: 90,
      },
      { priority: 0 },
    )
    slots.registerList(
      ADMIN_COMMAND_EP,
      {
        id: 'service-host',
        labelKey: 'nav.label',
        namespace: PLUGIN_ID,
        run: () => router.navigate('/admin/p/service-host/'),
      },
      { priority: 0 },
    )
    slots.registerKeyed(
      ADMIN_SETTINGS_PANEL_EP,
      {
        key: 'service-host',
        group: 'service-host',
        settingsGroup: 'network',
        navLabelKey: 'settings.nav_label',
        descriptionKey: 'nav.description',
        namespace: PLUGIN_ID,
        order: 89,
        searchTerms: ['hosted services', 'apps', 'deploy', '托管服务', '服务管理'],
        Component: () => renderPage(ctx),
      },
      { priority: 0 },
    )
    slots.registerKeyed(
      ADMIN_ROUTE_EP,
      {
        key: 'service-host',
        pathPattern: '/admin/p/service-host/*',
        titleKey: 'nav.label',
        namespace: PLUGIN_ID,
        Component: () => renderPage(ctx),
      },
      { priority: 0 },
    )
  },
}

export default plugin
