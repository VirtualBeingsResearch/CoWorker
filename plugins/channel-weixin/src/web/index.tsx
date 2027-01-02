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
import styles from './weixin.module.css'

const WEIXIN_PLUGIN_ID = 'builtin:channel-weixin'

const LazyWeixinSettingsPage = lazy(() => import('./WeixinSettingsPage.js'))
const LazyWeixinSummaryCard = lazy(() =>
  import('./WeixinSettingsPage.js').then((mod) => ({ default: mod.WeixinSummaryCard })),
)
const LazyWeixinBootstrapStep = lazy(() =>
  import('./WeixinSettingsPage.js').then((mod) => ({ default: mod.WeixinBootstrapStep })),
)

const plugin: CoworkerPlugin = {
  manifest: {
    id: WEIXIN_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Weixin Claw Channel',

    category: 'channels',
    localizedDisplayName: { 'zh-CN': '微信 Claw 频道', en: 'Weixin Claw Channel' },
    localizedDescription: {
      'zh-CN':
        '托管微信 Claw（iLink）长轮询频道适配器，提供扫码登录配对、连接管理与独立的配对管理路由。',
      en: 'Weixin Claw (iLink) long-polling channel with QR pairing, connection management, and admin routes.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/channel-weixin/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(WEIXIN_PLUGIN_ID, { 'zh-CN': zhCN, en })

    slots.registerList(
      ADMIN_CHANNEL_ITEM_EP,
      {
        channelId: 'weixin',
        tabLabelKey: 'tab.label',
        namespace: WEIXIN_PLUGIN_ID,
        order: 20,
        SummaryCard: () => (
          <Suspense fallback={null}>
            <LazyWeixinSummaryCard ctx={ctx} />
          </Suspense>
        ),
        Panel: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyWeixinSettingsPage ctx={ctx} />
          </Suspense>
        ),
      },
      { key: 'weixin', priority: -20 },
    )

    slots.registerList(
      ADMIN_BOOTSTRAP_STEP_EP,
      {
        id: 'weixin',
        order: 20,
        titleKey: 'bootstrap.title',
        summaryKey: 'bootstrap.summary',
        namespace: WEIXIN_PLUGIN_ID,
        Component: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyWeixinBootstrapStep ctx={ctx} />
          </Suspense>
        ),
      },
      { key: 'weixin', priority: -20 },
    )
  },
}

export default plugin
