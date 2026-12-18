/*
 * The page of a server: the interface served by the host it talks to.
 *
 * Signing in is the browser's own flow. The page is the provider's public
 * client: it leaves for the provider with a PKCE challenge, comes back with
 * a code in its address, exchanges it, and keeps what it was given where only
 * this browser can read it. Nothing is asked of the person before the host
 * has said who they are.
 */
import '@coworker/ui/theme/base.css'
import '@coworker/ui/theme/web.css'
import './page.css'
import shellCss from '../shell.module.css'
import { useMemo, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { installInputModality } from '@coworker/ui/input-modality'
import { I18nProvider } from '@coworker/ui/i18n'
import { PortalProvider } from '@coworker/ui/portal'
import { ToastProvider } from '@coworker/ui/primitives'
import { PlatformClient } from '../client/client.js'
import { isFailure } from '../client/protocol.js'
import { pageAccounts } from '../client/connected.js'
import type { Where } from '../client/signIn.js'
import { PlatformInterface } from '../index.js'
import { localeOf, translatorOf, trIn, type Locale } from '../strings.js'
import type { HostCapabilities, MeView } from '../types.js'

/** The client the host was told about, said by the page's own `<head>`. */
const DEFAULT_CLIENT = 'platform-web'
const LOCALE = 'coworker.platform.locale'

const where: Where = {
  origin: location.origin,
  pathname: location.pathname,
  search: location.search,
  assign: (url) => location.assign(url),
  forgetQuery: () => history.replaceState(null, '', location.pathname),
}

const kept = localStorage.getItem(LOCALE)
let activeLocale: Locale = kept === 'en' || kept === 'zh-CN' ? kept : localeOf(navigator.language)
document.documentElement.setAttribute('data-cw-theme', 'web')
document.documentElement.setAttribute('lang', activeLocale)

// The page's own account, and one on each other platform the person signed in to from here.
const registry = pageAccounts({
  where,
  keep: localStorage,
  pending: sessionStorage,
  clientId:
    document
      .querySelector('meta[name="platform-web-client-id"]')
      ?.getAttribute('content')
      ?.trim() || DEFAULT_CLIENT,
})
const client = new PlatformClient(registry.home().session.bearer, { locale: () => activeLocale })
const root = createRoot(document.getElementById('platform-ui') ?? document.body)

installInputModality(window)

function Providers({ children }: { children: ReactNode }) {
  return (
    <PortalProvider container={document.body}>
      <ToastProvider>{children}</ToastProvider>
    </PortalProvider>
  )
}

const said = (text: string): void => {
  root.render(
    <Providers>
      <p className={shellCss.waiting}>{text}</p>
    </Providers>,
  )
}

function WebInterface({ me, capabilities }: { me: MeView; capabilities: HostCapabilities | null }) {
  const [locale, setLocaleState] = useState<Locale>(activeLocale)
  const tr = useMemo(() => translatorOf(locale), [locale])
  return (
    <Providers>
      <I18nProvider locale={locale} tr={tr}>
        <PlatformInterface
          client={client}
          accounts={registry}
          me={me}
          capabilities={capabilities}
          mode="web"
          locale={locale}
          onLocale={(next: Locale) => {
            activeLocale = next
            localStorage.setItem(LOCALE, next)
            document.documentElement.setAttribute('lang', next)
            setLocaleState(next)
          }}
          address={{
            read: () => location.hash,
            write: (hash) => {
              if (location.hash !== hash) location.hash = hash
            },
            listen: (listener) => {
              window.addEventListener('hashchange', listener)
              return () => window.removeEventListener('hashchange', listener)
            },
          }}
          session={{
            // Signing out ends every account the page holds: a browser is left to somebody else.
            signOut: async () => {
              await registry
                .home()
                .session.signOut()
                .catch(() => undefined)
              for (const one of registry.all())
                if (one.source === 'remote') await registry.disconnect(one.id)
              localStorage.removeItem('coworker.platform.accounts')
              location.reload()
            },
            signInAgain: () => registry.home().session.signInAgain?.() ?? Promise.resolve(),
          }}
        />
      </I18nProvider>
    </Providers>
  )
}

async function start(): Promise<void> {
  said(trIn(activeLocale, 'platform.ui.start.opening'))
  // Back from a provider with a code: for whichever account the page left to sign in to.
  await registry.resume()
  const me = await client.me()
  const capabilities = await client.capabilities().catch(() => null)
  root.render(<WebInterface me={me} capabilities={capabilities} />)
}

start().catch((error: unknown) => {
  // The page is leaving to sign in; what it shows meanwhile is not an error.
  if (isFailure(error) && error.code === 'sign_in_begun') return
  said(
    isFailure(error)
      ? `${trIn(activeLocale, 'platform.ui.start.failed')} ${error.message}`
      : `${trIn(activeLocale, 'platform.ui.start.failed')} ${String(error)}`,
  )
})
