import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '@coworker/ui/primitives'
import { t } from '../i18n/admin'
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
export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  state: PluginErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): PluginErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is rendered inside the isolated fallback card for immediate diagnosis.
  }

  private readonly handleRetry = () => {
    this.setState({ error: null })
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <section className={styles.boundary} role="alert" data-cw-plugin-error={this.props.pluginId}>
        <h3 className={styles.title}>{t('插件渲染异常：{{id}}', { id: this.props.pluginId })}</h3>
        {!this.props.compact && (
          <p className={styles.detail}>{error.message || t('未知渲染错误')}</p>
        )}
        <div className={styles.actions}>
          <Button size="sm" onClick={this.handleRetry}>
            {t('重试渲染')}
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
              {t('重载插件')}
            </Button>
          )}
          {this.props.onOpenPlugins && (
            <Button size="sm" variant="ghost" onClick={this.props.onOpenPlugins}>
              {t('前往插件管理')}
            </Button>
          )}
        </div>
      </section>
    )
  }
}
