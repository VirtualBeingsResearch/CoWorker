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
import '../styles.css'
import './page.css'
import { createRoot } from 'react-dom/client'
import { PlatformClient } from '../client/client.js'
import { isFailure } from '../client/protocol.js'
import { WebSignIn, type Where } from '../client/signIn.js'
import { PlatformInterface } from '../index.js'
import { getLocale, localeOf, setLocale, tr, type Locale } from '../strings.js'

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
setLocale(kept === 'en' || kept === 'zh-CN' ? kept : localeOf(navigator.language))
document.documentElement.setAttribute('data-cw-theme', 'web')
document.documentElement.setAttribute('lang', getLocale())

const signIn = new WebSignIn({
  where,
  keep: localStorage,
  pending: sessionStorage,
  clientId:
    document
      .querySelector('meta[name="platform-web-client-id"]')
      ?.getAttribute('content')
      ?.trim() || DEFAULT_CLIENT,
})
const client = new PlatformClient(signIn, { locale: getLocale })
const root = createRoot(document.getElementById('platform-ui') ?? document.body)

const said = (text: string): void => {
  root.render(<p className="pw pw-waiting">{text}</p>)
}

async function start(): Promise<void> {
  said(tr('platform.ui.start.opening'))
  await signIn.resume()
  const me = await client.me()
  const capabilities = await client.capabilities().catch(() => null)
  root.render(
    <PlatformInterface
      client={client}
      me={me}
      capabilities={capabilities}
      mode="web"
      locale={getLocale()}
      onLocale={(locale: Locale) => {
        localStorage.setItem(LOCALE, locale)
        document.documentElement.setAttribute('lang', locale)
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
        signOut: async () => {
          await signIn.signOut()
          location.reload()
        },
        signInAgain: () => signIn.begin('login'),
      }}
    />,
  )
}

start().catch((error: unknown) => {
  // The page is leaving to sign in; what it shows meanwhile is not an error.
  if (isFailure(error) && error.code === 'sign_in_begun') return
  said(
    isFailure(error)
      ? `${tr('platform.ui.start.failed')} ${error.message}`
      : `${tr('platform.ui.start.failed')} ${String(error)}`,
  )
})
