import type { PluginContributionEntry } from '@coworker/plugin-sdk'
import type { AdminRouteContribution, PublicRouteContribution } from '@coworker/web-contracts'
import { Button } from '@coworker/ui/primitives'
import { useAdminI18n } from '../i18n/admin'
import { PluginErrorBoundary } from './PluginErrorBoundary'
import { matchPluginRoutePattern } from './pluginPaths'
import styles from './PluginRouteView.module.css'

export interface PluginRouteViewProps {
  readonly pathname: string
  readonly slug: string
  readonly subpath: string
  readonly entries: readonly PluginContributionEntry<
    AdminRouteContribution | PublicRouteContribution
  >[]
  readonly onReloadPlugin?: (pluginId: string) => void
  readonly onOpenPlugins?: () => void
  readonly showAdminFallbackActions?: boolean
}

export function PluginRouteView({
  pathname,
  slug,
  subpath,
  entries,
  onReloadPlugin,
  onOpenPlugins,
  showAdminFallbackActions = false,
}: PluginRouteViewProps) {
  const { t } = useAdminI18n()
  for (const entry of entries) {
    const params = matchPluginRoutePattern(entry.contribution.pathPattern, pathname)
    if (!params) continue
    const Component = entry.contribution.Component
    return (
      <PluginErrorBoundary
        pluginId={entry.pluginId}
        onReloadPlugin={onReloadPlugin}
        onOpenPlugins={onOpenPlugins}
      >
        <Component
          pluginId={entry.pluginId}
          pathname={pathname}
          params={params}
          subpath={subpath}
        />
      </PluginErrorBoundary>
    )
  }

  return (
    <section className={styles.fallback} role="status" data-cw-plugin-unavailable={slug}>
      <h2 className={styles.heading}>{t('common.plugin_page_unavailable')}</h2>
      <p className={styles.body}>
        {t('common.plugin_route_p_slug_is_currently_disabled_or', { slug })}
      </p>
      {showAdminFallbackActions && onOpenPlugins && (
        <div className={styles.actions}>
          <Button size="sm" variant="primary" onClick={onOpenPlugins}>
            {t('common.open_plugins')}
          </Button>
        </div>
      )}
    </section>
  )
}
