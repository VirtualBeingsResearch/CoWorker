import { lazy, Suspense } from 'react'
import { Blocks } from 'lucide-react'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_COMMAND_EP,
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  PUBLIC_CHAT_TOOLBAR_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  WEB_I18N_SERVICE,
  WEB_ROUTER_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }
import { FULLSTACK_EXAMPLE_ADMIN_PATH, FULLSTACK_EXAMPLE_PLUGIN_ID } from './constants.js'
import { PublicChatChip, PublicStatusCard, PublicTopbarAction } from './PublicWidgets.js'
import styles from './fullstackExample.module.css'

const LazyAdminPage = lazy(() => import('./AdminPage.js'))

const plugin: CoworkerPlugin = {
  manifest: {
    id: FULLSTACK_EXAMPLE_PLUGIN_ID,
    version: '0.1.0',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'local',
    target: 'browser',
    displayName: 'Full-Stack Example Plugin',
    category: 'tools',
    localizedDisplayName: {
      'zh-CN': '全栈示例插件',
      en: 'Full-Stack Example Plugin',
    },
    localizedDescription: {
      'zh-CN': '展示 Tier 1 声明式配置、Tier 2 动态 ESM 前端与 Tier 3 独立页面的外部参考插件。',
      en: 'Reference external plugin covering Tier 1, Tier 2 (/admin & /), and Tier 3.',
    },
    docsUrl:
      'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/examples/fullstack-plugin/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    optionalRequires: [WEB_ROUTER_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)

    i18n.register(FULLSTACK_EXAMPLE_PLUGIN_ID, {
      'zh-CN': zhCN,
      en,
    })

    // Admin console: sidebar entry, lazy-loaded route, and command-palette shortcut.
    slots.registerList(ADMIN_NAV_EP, {
      id: 'home',
      workspace: 'primary',
      path: FULLSTACK_EXAMPLE_ADMIN_PATH,
      labelKey: 'nav.label',
      namespace: FULLSTACK_EXAMPLE_PLUGIN_ID,
      icon: Blocks,
      order: 90,
    })
    slots.registerKeyed(ADMIN_ROUTE_EP, {
      key: 'fullstack-example-route',
      pathPattern: FULLSTACK_EXAMPLE_ADMIN_PATH,
      titleKey: 'page.title',
      namespace: FULLSTACK_EXAMPLE_PLUGIN_ID,
      Component: () => (
        <Suspense fallback={<div className={styles.loading}>…</div>}>
          <LazyAdminPage ctx={ctx} />
        </Suspense>
      ),
    })
    slots.registerList(ADMIN_COMMAND_EP, {
      id: 'open-workbench',
      labelKey: 'command.open',
      keywords: ['example', 'fullstack', 'demo'],
      namespace: FULLSTACK_EXAMPLE_PLUGIN_ID,
      run: () => {
        ctx.services.optional(WEB_ROUTER_SERVICE)?.navigate(FULLSTACK_EXAMPLE_ADMIN_PATH)
      },
    })

    // Public surface `/`: topbar action, front status card, and chat composer chip.
    slots.registerList(PUBLIC_TOPBAR_ACTION_EP, {
      id: 'topbar',
      order: 90,
      Component: () => <PublicTopbarAction ctx={ctx} />,
    })
    slots.registerList(PUBLIC_STATUS_CARD_EP, {
      id: 'card',
      face: 'front',
      order: 90,
      Component: () => <PublicStatusCard ctx={ctx} />,
    })
    slots.registerList(PUBLIC_CHAT_TOOLBAR_EP, {
      id: 'chip',
      order: 90,
      Component: () => <PublicChatChip ctx={ctx} />,
    })
  },
}

export default plugin
