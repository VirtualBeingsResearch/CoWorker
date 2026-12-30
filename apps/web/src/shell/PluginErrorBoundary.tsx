import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '@coworker/ui/primitives'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'
import styles from './PluginErrorBoundary.module.css'

export interface PluginErrorBoundaryProps {
  readonly pluginId: string
  readonly children: ReactNode
  readonly onReloadPlugin?: (pluginId: string) => void
  readonly onOpenPlugins?: () => void
  readonly compact?: boolean
}

interface PluginErrorBoundaryState {
  readonly error: Error | null
}

/**
 * Isolates rendering exceptions inside any dynamically loaded plugin slot so a
 * broken plugin degrades only its own card/route without crashing the host shell.
 */
class PluginErrorBoundaryInner extends Component<
  PluginErrorBoundaryProps & { readonly t: TranslateFn },
  PluginErrorBoundaryState
> {
  state: PluginErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): PluginErrorBoundaryState {
    return { error }
  }

  override componentDidUpdate(
    prevProps: PluginErrorBoundaryProps & { readonly t: TranslateFn },
  ): void {
    if (this.state.error && prevProps.pluginId !== this.props.pluginId) {
      this.setState({ error: null })
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is rendered inside the isolated fallback card for immediate diagnosis.
  }

  private readonly handleRetry = () => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    const { error } = this.state
    const { t } = this.props
    if (!error) return this.props.children

    return (
      <section className={styles.boundary} role="alert" data-cw-plugin-error={this.props.pluginId}>
        <h3 className={styles.title}>
          {t('common.plugin_render_error_id', { id: this.props.pluginId })}
        </h3>
        {!this.props.compact && (
          <p className={styles.detail}>{error.message || t('common.unknown_render_error')}</p>
        )}
        <div className={styles.actions}>
          <Button size="sm" onClick={this.handleRetry}>
            {t('common.retry_render')}
          </Button>
          {this.props.onReloadPlugin && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                this.setState({ error: null })
                this.props.onReloadPlugin?.(this.props.pluginId)
              }}
            >
              {t('common.reload_plugin')}
            </Button>
          )}
          {this.props.onOpenPlugins && (
            <Button size="sm" variant="ghost" onClick={this.props.onOpenPlugins}>
              {t('common.open_plugins')}
            </Button>
          )}
        </div>
      </section>
    )
  }
}

export function PluginErrorBoundary(props: PluginErrorBoundaryProps) {
  const { t } = useAdminI18n()
  return <PluginErrorBoundaryInner {...props} t={t} />
}
