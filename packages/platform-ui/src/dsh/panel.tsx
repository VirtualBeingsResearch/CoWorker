/*
 * The interface inside DeepSeek Harness: a main panel of its own, and the
 * plugin's one entry on the sidebar.
 *
 * There is no provider here and no page to sign in on. The host's client
 * asks its host for a session over the owner's own channel, and the page is,
 * from there, the person at the device: the platform answers on an address
 * of its own on this machine, which no other page is let into.
 *
 * What the plugin has besides the platform is reached from the page's
 * column: the conversations that are no Space's, and the call that is going
 * on.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { PlatformClient } from '../client/client.js'
import { ConnectedAccountRegistry } from '../client/accounts.js'
import { DEFAULT_REMOTE_CLIENT, remoteSession, type Page } from '../client/connected.js'
import { isFailure, PlatformFailure } from '../client/protocol.js'
import type { Bearer } from '../client/signIn.js'
import { I18nProvider } from '@coworker/ui/i18n'
import { localeOf, translatorOf, trIn, type Locale } from '../strings.js'
import type { HostCapabilities, MeView } from '../types.js'
import { PlatformInterface, type VoiceCall } from '../index.js'
import { Failure } from '@coworker/ui/platform'
import { Skeleton } from '@coworker/ui/primitives'

export type { CallControls, VoiceCall } from '../index.js'

/** What the host's client is told when it asks for the platform: where, as whom, and with what. */
export interface PlatformSession {
  /** Where the platform answers: `http://127.0.0.1:<port>`. */
  url: string
  session_token: string
  /** How long the token lives, in seconds. */
  expires_in: number
}

export interface DshPlatformProps {
  /** Asks the host for a session. Every call is given a new token. */
  bootstrap(): Promise<PlatformSession>
  /** The language DeepSeek Harness is reading in. */
  locale: string
  onLocale?: (locale: Locale) => void
  /** Gives a chat to the plugin's own conversation panel, by its address. */
  openRoom?: (uri: string) => void
  /** Opens every conversation the plugin shows, beside the chats of a Space. */
  openConversations?: () => void
  /** Opens the node's own pages: relay, outbox, governance. */
  openNodeSettings?: () => void
  /** The call that is going on, with what the person may do about it from the column. */
  call?: VoiceCall | null
  onLeaveCall?: () => void
  /** Host-specific call controls rendered in the platform column. */
  callBar?: ReactNode
}

/** A token is asked for again this long before it runs out. */
const SOON_MS = 60_000

/** Makes the one bearer of a desktop: the first session says where the platform is, and each says who the page is until it runs out. */
function desktopSession(bootstrap: () => Promise<PlatformSession>): Bearer {
  let held: { origin: string; token: string; until: number } | undefined
  let asking: Promise<void> | undefined
  const refresh = (): Promise<void> =>
    (asking ??= bootstrap()
      .then((session) => {
        held = {
          origin: session.url.replace(/\/+$/, ''),
          token: session.session_token,
          until: Date.now() + Math.max(30, session.expires_in - 30) * 1000,
        }
      })
      .finally(() => {
        asking = undefined
      }))
  return {
    get origin(): string {
      return held?.origin ?? 'http://127.0.0.1'
    },
    kind: 'desktop',
    async token() {
      if (!held || held.until < Date.now() + SOON_MS) await refresh()
      return held?.token ?? ''
    },
  }
}

export function DshPlatform({
  bootstrap,
  locale,
  onLocale,
  openRoom,
  openConversations,
  openNodeSettings,
  call = null,
  onLeaveCall,
  callBar,
}: DshPlatformProps) {
  const bearer = useMemo(() => desktopSession(bootstrap), [bootstrap])
  const client = useMemo(
    () => new PlatformClient(bearer, { locale: () => localeOf(locale) }),
    [bearer, locale],
  )
  // The device's own account, and one on each other platform the person signs
  // in to from this page. The device's session is its host's; another
  // platform's is kept by this browser, as it is on a page of a server.
  const accounts = useMemo(() => {
    const page: Page = {
      where: {
        origin: location.origin,
        pathname: location.pathname,
        search: location.search,
        assign: (url) => location.assign(url),
        // The page of DeepSeek Harness keeps its route, which is after the address's #.
        forgetQuery: () =>
          history.replaceState(history.state, '', location.pathname + location.hash),
      },
      keep: localStorage,
      pending: sessionStorage,
      clientId: DEFAULT_REMOTE_CLIENT,
    }
    return new ConnectedAccountRegistry({
      keep: page.keep,
      home: { bearer, signOut: () => Promise.resolve() },
      remote: (host) => remoteSession(page, host),
    })
  }, [bearer])
  const [opened, setOpened] = useState<{
    me: MeView
    capabilities: HostCapabilities | null
  } | null>(null)
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  // The platform is a guest of the node: on a start where it did not come up, the panel says so and offers to look again.
  const [unavailable, setUnavailable] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const reading = localeOf(locale)
  const [activeLocale, setActiveLocale] = useState<Locale>(reading)
  const tr = useMemo(() => translatorOf(activeLocale), [activeLocale])

  useEffect(() => {
    setActiveLocale(reading)
    onLocale?.(reading)
  }, [reading])

  useEffect(() => {
    let live = true
    accounts
      // Back from another platform's provider with a code, before anything is read of the device's own.
      .resume()
      .catch(() => false)
      .then(() => Promise.all([client.me(), client.capabilities().catch(() => null)]))
      .then(([me, capabilities]) => {
        if (live) setOpened({ me, capabilities })
      })
      .catch((error: unknown) => {
        if (!live) return
        if (error instanceof Error && error.message === 'platform_unavailable')
          return setUnavailable(true)
        setFailure(
          isFailure(error)
            ? error
            : new PlatformFailure(
                0,
                'not_opened',
                error instanceof Error ? error.message : String(error),
              ),
        )
      })
    return () => {
      live = false
    }
  }, [client, accounts, attempt])

  const content = opened ? (
    <div className="pw-slot">
      <PlatformInterface
        client={client}
        accounts={accounts}
        me={opened.me}
        capabilities={opened.capabilities}
        mode="desktop"
        locale={activeLocale}
        onLocale={(next: Locale) => {
          setActiveLocale(next)
          onLocale?.(next)
        }}
        openRoom={openRoom}
        openConversations={openConversations}
        openNodeSettings={openNodeSettings}
        call={call}
        onLeaveCall={onLeaveCall}
        callBar={callBar}
      />
    </div>
  ) : (
    <div className="pw-slot">
      <div className="pw pw-opening" data-pw-mode="desktop">
        {failure ? (
          <Failure
            failure={failure}
            again={() => {
              setFailure(null)
              setAttempt((count) => count + 1)
            }}
          />
        ) : unavailable ? (
          <Failure
            failure={
              new PlatformFailure(
                503,
                'platform_unavailable',
                trIn(activeLocale, 'platform.ui.start.unavailable'),
              )
            }
            again={() => {
              setUnavailable(false)
              setAttempt((count) => count + 1)
            }}
          />
        ) : (
          <Skeleton rows={5} />
        )}
        <span className="pw-visually-hidden" role="status">
          {trIn(activeLocale, 'platform.ui.start.opening')}
        </span>
      </div>
    </div>
  )
  return (
    <I18nProvider locale={activeLocale} tr={tr}>
      {content}
    </I18nProvider>
  )
}

/** What the panel's sidebar entry is called, in the language being read. */
export const panelTitle = (locale: Locale = 'zh-CN'): string =>
  translatorOf(locale)('platform.ui.title')
