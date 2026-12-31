import { lazy, Suspense } from 'react'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_BOOTSTRAP_STEP_EP,
  ADMIN_CHANNEL_ITEM_EP,
  WEB_I18N_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }
import styles from './wecom.module.css'

const WECOM_PLUGIN_ID = 'builtin:channel-wecom'

const LazyWeComSettingsPage = lazy(() => import('./WeComSettingsPage.js'))
const LazyWeComSummaryCard = lazy(() =>
  import('./WeComSettingsPage.js').then((mod) => ({ default: mod.WeComSummaryCard })),
)
const LazyWeComBootstrapStep = lazy(() =>
  import('./WeComSettingsPage.js').then((mod) => ({ default: mod.WeComBootstrapStep })),
)

const plugin: CoworkerPlugin = {
  manifest: {
    id: WECOM_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'WeCom Channel',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(WECOM_PLUGIN_ID, { 'zh-CN': zhCN, en })

    slots.registerList(
      ADMIN_CHANNEL_ITEM_EP,
      {
        channelId: 'wecom',
        tabLabelKey: 'tab.label',
        namespace: WECOM_PLUGIN_ID,
        order: 10,
        SummaryCard: () => (
          <Suspense fallback={null}>
            <LazyWeComSummaryCard ctx={ctx} />
          </Suspense>
        ),
        Panel: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyWeComSettingsPage ctx={ctx} />
          </Suspense>
        ),
      },
      { key: 'wecom', priority: -10 },
    )

    slots.registerList(
      ADMIN_BOOTSTRAP_STEP_EP,
      {
        id: 'wecom',
        order: 10,
        titleKey: 'bootstrap.title',
        summaryKey: 'bootstrap.summary',
        namespace: WECOM_PLUGIN_ID,
        Component: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyWeComBootstrapStep ctx={ctx} />
          </Suspense>
        ),
      },
      { key: 'wecom', priority: -10 },
    )
  },
}

export default plugin
