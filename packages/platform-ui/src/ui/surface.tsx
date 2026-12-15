/*
 * What every page of the interface stands on: who is reading, where they are,
 * how they are told that something changed, and where the right-hand drawer
 * is.
 *
 * One surface is one account on one host. It keeps the event channel — so
 * that going from one page to another opens nothing and closes nothing — and
 * keeps, for each Space and for the inbox, a count that goes up whenever the
 * host says something in it changed. A page reads what it needs when it is
 * shown, and reads it again when its count goes up.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  ConnectedAccountRegistry,
  RoutedClient,
  type ConnectedAccount,
  type Platform,
} from '../client/accounts.js'
import type { PlatformClient } from '../client/client.js'
import { EventsChannel, type ChannelState, type EventFrame, type Notice } from '../client/events.js'
import { redirectUriOf, type Bearer } from '../client/signIn.js'
import { spaceUri } from '../client/uri.js'
import { hashOfPlace, placeOfHash, type Place } from '../models.js'
import { SEARCH_EACH, type Found } from '../search.js'
import { useI18n } from '@coworker/ui/i18n'
import type { Locale } from '../strings.js'
import type { AccountSaidView, HostCapabilities, MeView } from '../types.js'
import {
  SurfaceContextProvider,
  Versions,
  type Addressing,
  type DrawerOffer,
  type DrawerTab,
  type SettingsTab,
  type SessionActions,
  type SurfaceValue,
  type VoiceCall,
} from '@coworker/ui/platform'

export {
  NONE,
  useDrawerPanels,
  useLoad,
  useNames,
  useSurface,
  type DrawerOffer,
  type DrawerPanel,
  type DrawerTab,
  type Loaded,
  type SettingsTab,
  type SurfaceValue,
} from '@coworker/ui/platform'
export type { Addressing, CallControls, SessionActions, VoiceCall } from '@coworker/ui/platform'

export interface SurfaceProps {
  client: PlatformClient
  /** The other platforms the person is also connected on. Without it the page is the one account it was given. */
  accounts?: ConnectedAccountRegistry
  me: MeView
  capabilities: HostCapabilities | null
  mode: 'web' | 'desktop'
  locale?: Locale
  onLocale?: (locale: Locale) => void
  address?: Addressing
  openRoom?: (uri: string) => void
  session?: SessionActions | null
  openNodeSettings?: () => void
  call?: VoiceCall | null
  onLeaveCall?: () => void
  openConversations?: () => void
  children: ReactNode
}

const NOT_CONNECTED: readonly ConnectedAccount[] = []
const nothingConnected = (): readonly ConnectedAccount[] => NOT_CONNECTED
const subscribeToNothing = (): (() => void) => () => undefined

/** A session as its channel takes it: which account, whose token lets it in, and where. */
interface Session_ {
  id: string
  bearer: Bearer
  url: string
}

export function SurfaceProvider({
  client: given,
  accounts: givenAccounts,
  me: givenMe,
  capabilities,
  mode,
  onLocale,
  address,
  openRoom,
  session = null,
  openNodeSettings,
  call = null,
  onLeaveCall,
  openConversations,
  children,
}: SurfaceProps) {
  const { locale: reading, tr } = useI18n()
  const accounts = givenAccounts ?? null
  const [versions] = useState(() => new Versions())
  const [channelState, setChannelState] = useState<ChannelState>('closed')
  const [offline, setOffline] = useState(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  )
  const [names, setNames] = useState<ReadonlyMap<string, AccountSaidView>>(new Map())
  const [offer, setOffer] = useState<DrawerOffer | null>(null)
  const [drawer, setDrawer] = useState<{ tab: DrawerTab; open: boolean }>({
    tab: 'backrefs',
    open: false,
  })
  const [dismissed, setDismissed] = useState(0)
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('profile')
  const [menuOpen, setMenuOpen] = useState(false)
  // Who the page is connected as, read again whenever it changes.
  const connected = useSyncExternalStore(
    accounts ? accounts.subscribe : subscribeToNothing,
    accounts ? accounts.getSnapshot : nothingConnected,
    accounts ? accounts.getSnapshot : nothingConnected,
  )
  // What is asked of "the platform" is answered by the account that owns it, where there are several.
  const routed = useMemo(() => (accounts ? new RoutedClient(accounts) : null), [accounts])
  const client: Platform = routed ?? given
  const directory = useMemo(
    () =>
      accounts
        ? {
            ...(accounts.home().me ?? givenMe),
            spaces: connected.flatMap(
              (one) => one.me?.spaces ?? (one === accounts.home() ? givenMe.spaces : []),
            ),
          }
        : givenMe,
    [accounts, connected, givenMe],
  )
  const first = directory.spaces.find((space) => !space.moving)?.space_id
  const [place, setPlace] = useState<Place>(() => {
    const initialHash = address?.read().trim() ?? ''
    if (initialHash) return placeOfHash(initialHash)
    if (first) return { view: 'overview', space_id: first }
    if (capabilities?.kind === 'coworker') return { view: 'overview' }
    return { view: 'inbox' }
  })

  // Who the account is on every platform is read as soon as the page is shown; nothing is asked before it.
  const ready = useMemo(() => accounts?.readOnce() ?? null, [accounts])

  const told = useCallback(
    (frame: EventFrame) => versions.bump(frame.space_id === '' ? 'inbox' : frame.space_id),
    [versions],
  )
  const noticed = useCallback(
    (notice: Notice) => {
      // A Space that changed where it is, or that this account was shut out of, is not what any page shows of it.
      if (notice.type === 'migration' || notice.type === 'revoked')
        for (const id of notice.space_ids) versions.bump(id)
    },
    [versions],
  )
  // One channel for each account whose session stands — or is not read yet:
  // each is let in with its own token, on its own host. They are made once and
  // kept, so that a change in what is known of the accounts opens nothing again.
  const held = useRef(new Map<string, Session_ & { channel: EventsChannel }>())
  const channels = useMemo(() => {
    const live: Session_[] = accounts
      ? accounts
          .all()
          .flatMap((account) =>
            account.state === 'live' || account.state === 'unread'
              ? [{ id: account.id, bearer: account.client.bearer, url: account.client.eventsUrl() }]
              : [],
          )
      : [{ id: 'page', bearer: given.bearer, url: given.eventsUrl() }]
    const next = new Map<string, Session_ & { channel: EventsChannel }>()
    for (const one of live) {
      let made = held.current.get(one.id)
      if (!made) {
        made = {
          ...one,
          channel: new EventsChannel({
            bearer: one.bearer,
            url: one.url,
            onState: setChannelState,
            onFrame: told,
            onNotice: noticed,
          }),
        }
        held.current.set(one.id, made)
      }
      next.set(one.id, made)
    }
    // An account gone, or one whose session no longer stands, is told nothing more.
    for (const [id, made] of held.current)
      if (!next.has(id)) {
        made.channel.close()
        held.current.delete(id)
      }
    return next
  }, [accounts, connected, given, told, noticed])

  useEffect(() => {
    for (const { channel } of channels.values()) channel.open()
    const changed = (): void => setOffline(navigator.onLine === false)
    window.addEventListener('online', changed)
    window.addEventListener('offline', changed)
    return () => {
      window.removeEventListener('online', changed)
      window.removeEventListener('offline', changed)
      for (const { channel } of channels.values()) channel.close()
    }
  }, [channels])

  useEffect(() => {
    if (!address) return
    return address.listen(() => setPlace(placeOfHash(address.read())))
  }, [address])

  const lastSpace = useRef<string | undefined>(first)
  if (place.space_id) lastSpace.current = place.space_id
  const spaceId = place.space_id ?? lastSpace.current
  const owner = accounts?.inSpace(spaceId)
  const space =
    (accounts ? owner?.me : directory)?.spaces.find((one) => one.space_id === spaceId) ?? null
  const me = useMemo(
    () => (owner?.me ? { ...owner.me, spaces: directory.spaces } : directory),
    [owner, directory],
  )
  const contextKey = JSON.stringify([
    owner?.id,
    me.account.account_id,
    spaceId,
    space?.host_node_id,
  ])
  // What names no Space is asked of the account that is in the one being shown.
  if (routed) routed.show(place.space_id)

  // The page is told of the Space it is in, and of nothing else — by the account that is in it.
  useEffect(() => {
    // With one account it is that one's channel, wherever the person is.
    const subscribed = accounts ? accounts.inSpace(place.space_id)?.id : 'page'
    for (const [id, { channel }] of channels)
      channel.setSpaces(id === subscribed ? [place.space_id ?? ''] : [])
  }, [accounts, channels, place.space_id, owner])

  const go = useCallback(
    (next: Place) => {
      setPlace(next)
      // Going somewhere from the resource column closes it: on a narrow screen it is drawn over where the person is going.
      setMenuOpen(false)
      address?.write(hashOfPlace(next))
    },
    [address],
  )

  const setLocale = useCallback(
    (next: Locale) => {
      onLocale?.(next)
    },
    [onLocale],
  )

  const look = useCallback(
    (q: string): Promise<Found[]> => {
      // Every Space is asked at once, and each answers for itself: one that could not be asked is passed over
      // while another answered, and is the answer only where not one of them did.
      type Answer = { found: Found[] } | { refused: unknown }
      return Promise.all(
        me.spaces
          .filter((one) => !accounts || accounts.inSpace(one.space_id)?.me?.spaces.includes(one))
          .map((space) =>
            client.search(space.space_id, q, SEARCH_EACH).then<Answer, Answer>(
              (answer) => ({ found: answer.hits.map((hit) => ({ space, hit })) }),
              (refused: unknown) => ({ refused }),
            ),
          ),
      ).then((answers) => {
        const found = answers.flatMap((answer) => ('found' in answer ? answer.found : []))
        const refused = answers.filter(
          (answer): answer is { refused: unknown } => 'refused' in answer,
        )
        if (refused.length && refused.length === answers.length) throw refused[0]!.refused
        return found
      })
    },
    [client, me.spaces, accounts],
  )

  const learn = useCallback(
    (inSpace: string, accountIds: string[]) => {
      const unknown = [...new Set(accountIds)].filter(
        (id) => id && !names.has(contextKey + id) && id !== me.account.account_id,
      )
      if (!unknown.length) return
      void (ready ?? Promise.resolve())
        .then(() =>
          client.run<{ accounts: AccountSaidView[] }>(spaceUri(inSpace), 'space.members.describe', {
            account_ids: unknown,
          }),
        )
        .then((answer) =>
          setNames((before) => {
            const next = new Map(before)
            for (const account of answer.accounts)
              next.set(contextKey + account.account_id, account)
            return next
          }),
        )
        .catch(() => undefined)
    },
    [client, me.account.account_id, names, ready, contextKey],
  )

  const nameOf = useCallback(
    (accountId: string | null | undefined): string => {
      if (!accountId) return ''
      if (accountId === me.account.account_id) return me.account.display_name
      const said = names.get(contextKey + accountId)
      if (said) return said.display_name || said.handle
      // Not named yet: the id's last letters, which tell two apart and nothing else.
      return `…${accountId.slice(-6)}`
    },
    [me.account, names, contextKey],
  )

  const route = JSON.stringify([place.view, place.uri, place.node_id, contextKey])
  useEffect(() => {
    setDrawer({ tab: place.view === 'doc' ? 'discussion' : 'backrefs', open: false })
    setMenuOpen(false)
  }, [route])

  const value: SurfaceValue = {
    settingsTab,
    setSettingsTab,
    mode,
    client,
    accounts,
    ready,
    me,
    capabilities,
    channelState,
    offline,
    locale: reading,
    tr,
    setLocale,
    space,
    place,
    go,
    versions,
    names,
    nameOf,
    learn,
    drawer,
    showDrawer: (tab) => setDrawer({ tab, open: true }),
    hideDrawer: () => setDrawer((before) => ({ ...before, open: false })),
    offer,
    setOffer,
    look,
    call,
    leaveCall: onLeaveCall ?? null,
    openConversations,
    openRoom: owner?.source === 'remote' ? undefined : openRoom,
    session,
    openNodeSettings,
    dismiss: () => setDismissed((count) => count + 1),
    dismissed,
    menu: {
      open: menuOpen,
      toggle: () => setMenuOpen((before) => !before),
      close: () => setMenuOpen(false),
    },
    redirectUri: (target) => redirectUriOf(target),
  }
  return <SurfaceContextProvider value={value}>{children}</SurfaceContextProvider>
}
