import { useEffect, useState } from 'react'
import type { PluginHostContext } from '@coworker/plugin-sdk'
import { Button, Tag, useToast } from '@coworker/ui/primitives'
import { NoticeBanner } from '@coworker/ui/patterns'
import {
  WEB_API_SERVICE,
  WEB_ROUTER_SERVICE,
  usePluginI18n,
  useWebConfig,
  useWebSession,
} from '@coworker/web-contracts'
import { FULLSTACK_EXAMPLE_PLUGIN_ID, FULLSTACK_EXAMPLE_STANDALONE_HREF } from './constants.js'
import styles from './fullstackExample.module.css'

interface PluginStatusResponse {
  readonly status: string
  readonly greeting: string
  readonly mode: string
}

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

export default function AdminPage({ ctx }: { readonly ctx: PluginHostContext }) {
  const { t } = usePluginI18n(ctx, FULLSTACK_EXAMPLE_PLUGIN_ID)
  const session = useWebSession(ctx)
  const configSnapshot = useWebConfig(ctx)
  const toast = useToast()
  const [dirty, setDirty] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{
    kind: 'success' | 'danger'
    text: string
  } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const router = ctx.services.require(WEB_ROUTER_SERVICE)
    const dispose = router.registerDirtyGuard('draft', () => dirty)
    return () => {
      void dispose()
    }
  }, [ctx, dirty])

  const greeting = readGreeting(configSnapshot.config)

  async function refreshStatus() {
    setBusy(true)
    setStatusMessage(null)
    try {
      const api = ctx.services.require(WEB_API_SERVICE)
      const data = await api.request<PluginStatusResponse>('/api/admin/fullstack-example/status')
      setStatusMessage({
        kind: 'success',
        text: t('page.statusLoaded', {
          status: data.status,
          greeting: data.greeting,
        }),
      })
    } catch (error) {
      setStatusMessage({
        kind: 'danger',
        text: t('page.statusUnavailable', {
          error: error instanceof Error ? error.message : String(error),
        }),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={styles.page} data-cw-fullstack-example-admin="true">
      <header className={styles.header}>
        <h2 className={styles.title}>{t('page.title')}</h2>
        <p className={styles.subtitle}>{t('page.subtitle')}</p>
        <div className={styles.metaRow}>
          <Tag tone="info">
            {t('page.session', {
              surface: session.surface,
              principal: session.principal,
            })}
          </Tag>
          <Tag tone="neutral">{t('page.greeting', { greeting })}</Tag>
          {dirty && <Tag tone="warning">{t('page.dirtyActive')}</Tag>}
        </div>
      </header>

      <div className={styles.actions}>
        <Button
          size="sm"
          variant="primary"
          onClick={() => toast({ message: t('page.toastMessage') })}
        >
          {t('page.toastButton')}
        </Button>
        <Button size="sm" onClick={() => setDirty((prev) => !prev)}>
          {dirty ? t('page.dirtyOff') : t('page.dirtyOn')}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void refreshStatus()}>
          {t('page.refreshStatus')}
        </Button>
        <a
          className={styles.link}
          href={FULLSTACK_EXAMPLE_STANDALONE_HREF}
          target="_blank"
          rel="noreferrer"
        >
          {t('page.openStandalone')}
        </a>
      </div>

      {statusMessage && <NoticeBanner tone={statusMessage.kind}>{statusMessage.text}</NoticeBanner>}
    </section>
  )
}
