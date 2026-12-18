/*
 * What the browser tests load: the interface, whole, on a page of its own,
 * fed by the client the web page is fed by. The token is in the page's
 * address because the test puts it there; the page of a server signs in
 * instead (see `src/web/main.tsx`).
 *
 * What a host around the page would provide is provided here as a host
 * provides it: a chat is handed to a function that remembers it, and a call
 * is on for as long as the address says it is, until it is hung up. The
 * account's session is the page's to start again for as long as the address
 * says it is (`session`), as it is on the page of a server and is not on a
 * desktop's.
 */
import '@coworker/ui/theme/base.css'
import '@coworker/ui/theme/web.css'
import '../../src/web/page.css'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nProvider } from '@coworker/ui/i18n'
import { PortalProvider } from '@coworker/ui/portal'
import { ConnectedAccountRegistry } from '../../src/client/accounts.js'
import { PlatformClient } from '../../src/client/client.js'
import { remoteSession, type Page } from '../../src/client/connected.js'
import { failureOf } from '../../src/client/protocol.js'
import type { Bearer } from '../../src/client/signIn.js'
import { PlatformInterface, type Addressing } from '../../src/index.js'
import { translatorOf } from '../../src/strings.js'
import type { HostCapabilities, MeView } from '../../src/types.js'
import { Failure } from '@coworker/ui/platform'

const asked = new URLSearchParams(location.search)
const locale = asked.get('locale') === 'en' ? 'en' : 'zh-CN'
const tr = translatorOf(locale)
document.documentElement.setAttribute('data-cw-theme', 'web')
document.documentElement.setAttribute('lang', locale)

/** What the page handed to its host, for the test to read back. */
interface Hands {
  room?: string
  leftCall?: boolean
  /** How many times a sign-in was started again from the page. */
  signedInAgain?: number
  /** What the page asked of the call, in order. */
  toggled?: string[]
  /** Whether the page asked for every other conversation. */
  conversations?: boolean
  /** Where the browser was told to go to sign in to another platform, with the page it is to come back to. */
  leftFor?: string
}
const hands = window as unknown as Hands

const bearer: Bearer = {
  origin: location.origin,
  kind: 'web',
  token: async () => asked.get('token') ?? '',
}
const client = new PlatformClient(bearer, { locale: () => locale })
// Connected on other platforms too, where the address says so (`accounts`):
// their sessions are this browser's, kept as a page of a server keeps them.
// The page itself keeps its route, which is after the address's `#`.
const page: Page = {
  where: {
    origin: location.origin,
    pathname: location.pathname,
    search: location.search,
    assign: (url) => void (hands.leftFor = url),
    forgetQuery: () => history.replaceState(history.state, '', location.pathname + location.hash),
  },
  keep: localStorage,
  pending: sessionStorage,
  clientId: 'platform-web',
}
const accounts = asked.has('accounts')
  ? new ConnectedAccountRegistry({
      keep: localStorage,
      // The token is in the page's address because the test put it there; the host's own client owns the session.
      home: { bearer, signOut: () => Promise.resolve() },
      remote: (host) => remoteSession(page, host),
    })
  : undefined
const address: Addressing = {
  read: () => location.hash,
  write: (hash) => {
    if (location.hash !== hash) location.hash = hash
  },
  listen: (listener) => {
    window.addEventListener('hashchange', listener)
    return () => window.removeEventListener('hashchange', listener)
  },
}

function Entry() {
  const [me, setMe] = useState<MeView | null>(null)
  const [capabilities, setCapabilities] = useState<HostCapabilities | null>(null)
  const [call, setCall] = useState(asked.has('call') ? { room: asked.get('call') ?? '' } : null)
  // What is being sent in the call, where the address says the host has the call's controls.
  const [sent, setSent] = useState({ microphone: false, camera: false, screen: false })
  const [failure, setFailure] = useState<unknown>(null)
  useEffect(() => {
    void client.me().then(setMe, setFailure)
    void client.capabilities().then(setCapabilities, () => setCapabilities(null))
  }, [])
  // Not let in: said on the page, as the page of a server says it.
  if (failure)
    return (
      <I18nProvider locale={locale} tr={tr}>
        <div className="pw" data-pw-root="">
          <Failure failure={failureOf(failure)} />
        </div>
      </I18nProvider>
    )
  if (!me) return null
  return (
    <I18nProvider locale={locale} tr={tr}>
      <PlatformInterface
        client={client}
        accounts={accounts}
        me={me}
        capabilities={capabilities}
        mode="web"
        locale={locale}
        address={address}
        openRoom={(uri) => {
          hands.room = uri
        }}
        {...(asked.has('conversations')
          ? { openConversations: () => void (hands.conversations = true) }
          : {})}
        callBar={
          call ? (
            <div data-cw-call style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <span>{call.room}</span>
              {asked.has('controls') &&
                (['microphone', 'camera', 'screen'] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    aria-label={kind}
                    aria-pressed={sent[kind]}
                    className={sent[kind] ? 'is-on' : undefined}
                    data-pw-call-toggle={kind}
                    onClick={() => {
                      hands.toggled = [...(hands.toggled ?? []), kind]
                      setSent((before) => ({ ...before, [kind]: !before[kind] }))
                    }}
                  >
                    {kind}
                  </button>
                ))}
              <button
                type="button"
                data-cw-call-hang
                onClick={() => {
                  hands.leftCall = true
                  setCall(null)
                }}
              >
                hang up
              </button>
            </div>
          ) : undefined
        }
        session={
          asked.has('session')
            ? {
                signOut: () => Promise.resolve(),
                signInAgain: () => {
                  hands.signedInAgain = (hands.signedInAgain ?? 0) + 1
                  return Promise.resolve()
                },
              }
            : undefined
        }
      />
    </I18nProvider>
  )
}

createRoot(document.getElementById('platform-ui') ?? document.body).render(
  <PortalProvider container={document.body}>
    <Entry />
  </PortalProvider>,
)
