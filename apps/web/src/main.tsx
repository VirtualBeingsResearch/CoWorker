import React, { Suspense, lazy, type ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import {
  AdminLanguageProvider,
  detectInitialLanguage,
  StatusLanguageProvider,
  useAdminI18n,
} from './i18n/admin'
import { DateTimeProvider } from './lib/DateTimeContext'
import { ConfirmProvider } from '@coworker/ui/patterns'
import { ToastProvider } from '@coworker/ui/primitives'
import { PortalProvider } from '@coworker/ui/portal'
import { installInputModality } from '@coworker/ui'
import { installWebTheme } from '@coworker/ui/theme'
import { ThemeProvider } from './theme/ThemeSwitch'
import '@coworker/ui/theme/web.css'
import '@coworker/ui/theme/web-foundation.css'
import sharedStyles from './shared.module.css'

const webTheme = installWebTheme(window)
const disposeInputModality = installInputModality(window)
import.meta.hot?.dispose(() => {
  disposeInputModality()
  webTheme.dispose()
})

const isAdmin = window.location.pathname.startsWith('/admin')
const AdminApp = lazy(() => import('./admin/AdminApp'))

// Inside the language providers and subscribed to I18nContext so defaults
// re-render immediately when the user switches languages.
function WebConfirmProvider({ children }: { children: ReactNode }) {
  const { t } = useAdminI18n()
  return (
    <ConfirmProvider
      defaults={{
        cancelLabel: t('common.cancel'),
        confirmLabel: t('common.confirm'),
        formatError: (error) =>
          error instanceof Error && error.message ? error.message : t('common.operation_failed'),
      }}
    >
      {children}
    </ConfirmProvider>
  )
}

function AdminLoadingFallback() {
  const { t } = useAdminI18n()
  return (
    <main className={sharedStyles['route-loading']} role="status">
      {t('common.loading')}
    </main>
  )
}

function AdminRoot() {
  return (
    <AdminLanguageProvider>
      <WebConfirmProvider>
        <Suspense fallback={<AdminLoadingFallback />}>
          <AdminApp />
        </Suspense>
      </WebConfirmProvider>
    </AdminLanguageProvider>
  )
}

function StatusDateTimeBridge({ children }: { children: ReactNode }) {
  const { language } = useAdminI18n()
  return (
    <DateTimeProvider locale={language === 'zh' ? 'zh-CN' : 'en-US'}>{children}</DateTimeProvider>
  )
}

function StatusRoot() {
  return (
    <StatusLanguageProvider>
      <StatusDateTimeBridge>
        <WebConfirmProvider>
          <App />
        </WebConfirmProvider>
      </StatusDateTimeBridge>
    </StatusLanguageProvider>
  )
}

const Root = isAdmin ? AdminRoot : StatusRoot
const initialLang = detectInitialLanguage()
document.title = isAdmin
  ? initialLang === 'en'
    ? 'Coworker Hub'
    : '搭档中枢'
  : initialLang === 'en'
    ? 'Coworker Status'
    : '搭档状态'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PortalProvider container={document.body}>
      <ToastProvider>
        <ThemeProvider runtime={webTheme}>
          <Root />
        </ThemeProvider>
      </ToastProvider>
    </PortalProvider>
  </React.StrictMode>,
)
