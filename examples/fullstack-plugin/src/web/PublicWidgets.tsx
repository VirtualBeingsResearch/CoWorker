import type { PluginHostContext } from '@coworker/plugin-sdk'
import { Tag } from '@coworker/ui/primitives'
import { usePluginI18n, useWebConfig } from '@coworker/web-contracts'
import { FULLSTACK_EXAMPLE_PLUGIN_ID, FULLSTACK_EXAMPLE_STANDALONE_HREF } from './constants.js'
import styles from './fullstackExample.module.css'

function readGreeting(config: Readonly<Record<string, unknown>>): string {
  const plugins = config['plugins']
  if (plugins && typeof plugins === 'object') {
    const pluginConfigMap = (plugins as Record<string, unknown>)['config']
    if (pluginConfigMap && typeof pluginConfigMap === 'object') {
      const own = (pluginConfigMap as Record<string, unknown>)[FULLSTACK_EXAMPLE_PLUGIN_ID]
      if (own && typeof own === 'object') {
        const value = (own as Record<string, unknown>)['greeting']
        if (typeof value === 'string' && value.trim()) return value
      }
    }
  }
  return 'Hello from external plugin'
}

export function PublicTopbarAction({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, FULLSTACK_EXAMPLE_PLUGIN_ID)
  return (
    <a className={styles.topbarLink} href={FULLSTACK_EXAMPLE_STANDALONE_HREF}>
      {t('public.topbar.label')}
    </a>
  )
}

export function PublicStatusCard({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, FULLSTACK_EXAMPLE_PLUGIN_ID)
  const configSnapshot = useWebConfig(ctx)
  const greeting = readGreeting(configSnapshot.config)
  return (
    <div className={styles.publicCard} data-cw-fullstack-example-card="true">
      <div className={styles.publicCardTitle}>{t('public.card.title')}</div>
      <div className={styles.publicCardBody}>{t('public.card.body', { greeting })}</div>
    </div>
  )
}

export function PublicChatChip({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, FULLSTACK_EXAMPLE_PLUGIN_ID)
  return <Tag tone="neutral">{t('public.chat.chip')}</Tag>
}
