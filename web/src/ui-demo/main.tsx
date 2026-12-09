import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { PortalProvider, installInputModality } from '@coworker/ui';
import { ToastProvider } from '@coworker/ui/primitives';
import { PreferencesProvider, usePreferences } from './preferences';
import { TextProvider } from './text';
import { DemoApp } from './DemoApp';
import '@coworker/ui/theme/web.css';
import '@coworker/ui/theme/dsh-host.css';
import '../web-foundation.css';
import './demo.css';

const disposeInputModality = installInputModality(window);
import.meta.hot?.dispose(disposeInputModality);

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
);

function DemoRoot() {
  const { lang } = usePreferences();
  return (
    <TextProvider lang={lang}>
      <DemoApp />
    </TextProvider>
  );
}
