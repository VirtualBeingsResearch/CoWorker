import React, { Suspense, lazy } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { AdminLanguageProvider, StatusLanguageProvider, t } from './i18n/admin'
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

function AdminRoot() {
  return (
    <AdminLanguageProvider>
      <Suspense
        fallback={
          <main className="route-loading" role="status">
            {t('正在加载')}
          </main>
        }
      >
        <AdminApp />
      </Suspense>
    </AdminLanguageProvider>
  )
}

function StatusRoot() {
  return (
    <StatusLanguageProvider>
      <App />
    </StatusLanguageProvider>
  )
}

const Root = isAdmin ? AdminRoot : StatusRoot
document.title = isAdmin ? '搭档中枢' : '搭档状态'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PortalProvider container={document.body}>
      <ThemeProvider runtime={webTheme}>
        <Root />
      </ThemeProvider>
    </PortalProvider>
  </React.StrictMode>,
)
