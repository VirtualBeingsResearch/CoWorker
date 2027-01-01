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
import styles from './telegram.module.css'

const TELEGRAM_PLUGIN_ID = 'builtin:channel-telegram'

const LazyTelegramSettingsPage = lazy(() => import('./TelegramSettingsPage.js'))
const LazyTelegramSummaryCard = lazy(() =>
  import('./TelegramSettingsPage.js').then((mod) => ({ default: mod.TelegramSummaryCard })),
)
const LazyTelegramBootstrapStep = lazy(() =>
  import('./TelegramSettingsPage.js').then((mod) => ({ default: mod.TelegramBootstrapStep })),
)

const plugin: CoworkerPlugin = {
  manifest: {
    id: TELEGRAM_PLUGIN_ID,
    version: '0.6.1',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: 'Telegram Channel',

    category: 'channels',
    localizedDisplayName: { 'zh-CN': 'Telegram 频道', en: 'Telegram Channel' },
    localizedDescription: {
      'zh-CN':
        '托管基于 grammy 的 Telegram 长轮询频道适配器，支持多 Bot 实例并行运行、热重载与管理面板。',
      en: 'Telegram channel adapter with multi-bot long polling, hot reload, and a management panel.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/channel-telegram/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(TELEGRAM_PLUGIN_ID, { 'zh-CN': zhCN, en })

    slots.registerList(
      ADMIN_CHANNEL_ITEM_EP,
      {
        channelId: 'telegram',
        tabLabelKey: 'tab.label',
        namespace: TELEGRAM_PLUGIN_ID,
        order: 30,
        SummaryCard: () => (
          <Suspense fallback={null}>
            <LazyTelegramSummaryCard ctx={ctx} />
          </Suspense>
        ),
        Panel: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyTelegramSettingsPage ctx={ctx} />
          </Suspense>
        ),
      },
      { key: 'telegram', priority: -30 },
    )

    slots.registerList(
      ADMIN_BOOTSTRAP_STEP_EP,
      {
        id: 'telegram',
        order: 30,
        titleKey: 'bootstrap.title',
        summaryKey: 'bootstrap.summary',
        namespace: TELEGRAM_PLUGIN_ID,
        Component: () => (
          <Suspense fallback={<div className={styles.loadingFallback}>…</div>}>
            <LazyTelegramBootstrapStep ctx={ctx} />
          </Suspense>
        ),
      },
      { key: 'telegram', priority: -30 },
    )
  },
}

export default plugin
