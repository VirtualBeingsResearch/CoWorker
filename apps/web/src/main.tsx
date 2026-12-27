import React, { Suspense, lazy, type ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { AdminLanguageProvider, StatusLanguageProvider, t, useAdminI18n } from './i18n/admin'
import { ConfirmProvider } from '@coworker/ui/patterns'
import { ToastProvider } from '@coworker/ui/primitives'
import { PortalProvider } from '@coworker/ui/portal'
import { installInputModality } from '@coworker/ui'
import { installWebTheme } from '@coworker/ui/theme'
import { ThemeProvider } from './theme/ThemeSwitch'
import '@coworker/ui/theme/web.css'
import './web-foundation.css'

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
  useAdminI18n()
  return (
    <ConfirmProvider
      defaults={{
        cancelLabel: t('取消'),
        confirmLabel: t('确认'),
        formatError: (error) =>
          error instanceof Error && error.message ? error.message : t('操作失败'),
      }}
    >
      {children}
    </ConfirmProvider>
  )
}

function AdminRoot() {
  return (
    <AdminLanguageProvider>
      <WebConfirmProvider>
        <Suspense
          fallback={
            <main className="route-loading" role="status">
              {t('正在加载')}
            </main>
          }
        >
          <AdminApp />
        </Suspense>
      </WebConfirmProvider>
    </AdminLanguageProvider>
  )
}

function StatusRoot() {
  return (
    <StatusLanguageProvider>
      <WebConfirmProvider>
        <App />
      </WebConfirmProvider>
    </StatusLanguageProvider>
  )
}

const Root = isAdmin ? AdminRoot : StatusRoot
document.title = isAdmin ? '搭档中枢' : '搭档状态'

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
