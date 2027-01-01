import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '@coworker/ui/primitives'
import { createCoreTranslator, detectInitialLanguage, type AdminLanguage } from '../i18n/admin'
import { ErrorStateActionLink, ErrorStateCard } from './ErrorStateCard'
import { ErrorTopbar } from './ErrorTopbar'
import { formatSafePathForDisplay, isChunkLoadError } from './routeMatch'
import styles from './AppErrorBoundary.module.css'

export interface AppErrorBoundaryProps {
  readonly children: ReactNode
}

interface AppErrorBoundaryState {
  readonly error: Error | null
  readonly language: AdminLanguage
}

const LANGUAGE_STORAGE_KEY = 'coworker-language'

function normalizeError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  return new Error(String(error))
}

function sanitizeDiagnosticMessage(raw: string): string {
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  const redacted = singleLine
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|access_token|api_key|password|secret)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/\b(token|password|secret|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
  return redacted.length > 240 ? `${redacted.slice(0, 239)}…` : redacted
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = {
    error: null,
    language: detectInitialLanguage(),
  }

  static getDerivedStateFromError(error: unknown): { error: Error; language: AdminLanguage } {
    return { error: normalizeError(error), language: detectInitialLanguage() }
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    document.title = createCoreTranslator(this.state.language)('common.error_boundary_title')
  }

  private readonly handleLanguageChange = (language: AdminLanguage) => {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language)
    } catch {
      // Storage may be unavailable in privacy-constrained browser contexts.
    }
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en'
    document.title = createCoreTranslator(language)('common.error_boundary_title')
    this.setState({ language })
  }

  override render(): ReactNode {
    const { error, language } = this.state
    if (!error) return this.props.children

    const t = createCoreTranslator(language)
    const chunkError = isChunkLoadError(error)
    const code = chunkError ? 'ERR_CHUNK_LOAD' : 'ERR_RENDER_BOUNDARY'
    const message = sanitizeDiagnosticMessage(
      `${error.name || 'Error'}: ${error.message || String(error)}`,
    )
    const safePath = formatSafePathForDisplay(window.location.pathname)
    const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent.slice(0, 120)
    const copyPayload = [
      `Code: ${code}`,
      `Message: ${message}`,
      `Path: ${safePath}`,
      `Time: ${new Date().toISOString()}`,
      `User-Agent: ${userAgent}`,
    ].join('\n')

    return (
      <div className={styles.page}>
        <ErrorTopbar t={t} language={language} onLanguageChange={this.handleLanguageChange} />
        <main className={styles.main}>
          <ErrorStateCard
            variant="crash"
            kaomoji="(×_×)"
            badgeLabel={t('common.error_boundary_badge')}
            title={t('common.error_boundary_title')}
            description={
              chunkError ? t('common.error_boundary_chunk_desc') : t('common.error_boundary_desc')
            }
            noticeMessage={t('common.error_boundary_data_safe')}
            errorDiagnostic={{
              tagLabel: t('common.error_diagnostic_summary'),
              code,
              message,
              copyLabel: t('common.error_copy_diagnostic'),
              copiedLabel: t('common.copied'),
              copyPayload,
            }}
            actions={
              <>
                <Button variant="primary" onClick={() => window.location.reload()}>
                  {t('common.reload_and_recover')}
                </Button>
                <ErrorStateActionLink href="/" variant="outline">
                  {t('common.back_to_status_home')}
                </ErrorStateActionLink>
                <ErrorStateActionLink href="/admin" variant="ghost">
                  {t('common.go_to_admin_hub')}
                </ErrorStateActionLink>
              </>
            }
            footerLeft={t('common.error_boundary_footer')}
          />
        </main>
      </div>
    )
  }
}
