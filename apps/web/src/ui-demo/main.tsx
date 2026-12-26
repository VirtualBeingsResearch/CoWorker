import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfirmProvider, PortalProvider, installInputModality } from '@coworker/ui'
import { ToastProvider } from '@coworker/ui/primitives'
import { PreferencesProvider, usePreferences } from './preferences'
import { TextProvider, useText } from './text'
import { DemoApp } from './DemoApp'
import '@coworker/ui/theme/web.css'
import '@coworker/ui/theme/dsh-host.css'
import '../web-foundation.css'
import './demo.css'

const disposeInputModality = installInputModality(window)
import.meta.hot?.dispose(disposeInputModality)

// Portals mount to document.body, which sits inside the themed <html>, so
// floating surfaces follow the active theme in both modes.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PortalProvider container={document.body}>
      <ToastProvider>
        <PreferencesProvider>
          <DemoRoot />
        </PreferencesProvider>
      </ToastProvider>
    </PortalProvider>
  </StrictMode>,
)

function DemoRoot() {
  const { lang } = usePreferences()
  return (
    <TextProvider lang={lang}>
      <DemoConfirmProvider>
        <DemoApp />
      </DemoConfirmProvider>
    </TextProvider>
  )
}

// Inside the language provider so the defaults follow the demo language switch.
function DemoConfirmProvider({ children }: { children: ReactNode }) {
  const text = useText()
  return (
    <ConfirmProvider
      defaults={{
        cancelLabel: text('取消', 'Cancel'),
        confirmLabel: text('确认', 'Confirm'),
        formatError: (error) =>
          error instanceof Error && error.message
            ? error.message
            : text('操作失败', 'The action failed'),
      }}
    >
      {children}
    </ConfirmProvider>
  )
}
