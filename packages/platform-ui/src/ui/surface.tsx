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
  createContext,
  useCallback,
  useContext,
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
import { failureOf, type PlatformFailure } from '../client/protocol.js'
import type { Bearer } from '../client/signIn.js'
import { spaceUri } from '../client/uri.js'
import { hashOfPlace, placeOfHash, type Place } from '../models.js'
import { SEARCH_EACH, type Found } from '../search.js'
import {
  getLocale,
  setLocale as readIn,
  subscribeLocale,
  tr,
  type Locale,
  type Said,
} from '../strings.js'
import type { AccountSaidView, HostCapabilities, MeView, SpaceView } from '../types.js'

/** What the person may do, from the resource column, about the call that is going on. Absent where the column can only say that there is one. */
export interface CallControls {
  /** Which of the person's own media are being sent. */
  on: { microphone: boolean; camera: boolean; screen: boolean }
  /** Whether the person may send anything at all in this call. */
  mayShare: boolean
  /** Starts or stops one of them. */
  toggle(kind: keyof CallControls['on']): void
}

/** A call that is going on, shown at the foot of the resource column for as long as it does. */
export interface VoiceCall {
  room: string
  /** How many are in it. */
  participants: number
  /** The call's own controls, where the host around the page has the call. */
  controls?: CallControls
}

/** What the account can do about its own session. Absent on a desktop, where the host's client owns the session. */
export interface SessionActions {
  signOut(): Promise<void>
  /** Signs in again, as the same account or as another one. */
  signInAgain(): Promise<void>
}

/** How the surface is told where it is, and says where it goes, where there is an address to say it in. */
export interface Addressing {
  read(): string
  write(hash: string): void
  listen(listener: () => void): () => void
}

/** Changes are counted, a page is told of the count it reads, and nothing else is told. */
class Versions {
  private readonly counts = new Map<string, number>()
  private readonly listeners = new Set<() => void>()

  readonly get = (scope: string): number => this.counts.get(scope) ?? 0
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  bump(scope: string): void {
    if (!scope) return
    this.counts.set(scope, (this.counts.get(scope) ?? 0) + 1)
    for (const listener of [...this.listeners]) listener()
  }
}

export type DrawerTab = 'outline' | 'discussion' | 'backrefs'

/**
 * Nothing, as the same thing every time. What a page holds before it has read
 * is not a new nothing on every render: a list made afresh each time would
 * have everything that holds it worked out again each time, without end.
 */
export const NONE: readonly never[] = []

/** One panel of the drawer: what its tab is called, and what it shows. A page that has no panel for a tab offers none, and the tab is not shown. */
export interface DrawerPanel {
  label: string
  body: ReactNode
}

export interface DrawerOffer {
  outline?: DrawerPanel
  backrefs?: DrawerPanel
  discussion?: DrawerPanel
}

export type SettingsTab = 'profile' | 'devices' | 'security' | 'moves'

export interface SurfaceValue {
  settingsTab: SettingsTab
  setSettingsTab: (tab: SettingsTab) => void
  readonly mode: 'web' | 'desktop'
  /** What is asked of the platform. Where the page is connected as several accounts, the one that owns what is asked answers. */
  readonly client: Platform
  /** Every account the page is connected as, where it is connected as several; `null` where it is one. */
  readonly accounts: ConnectedAccountRegistry | null
  /**
   * Resolved once every account has been read once, where there are several;
   * `null` where there is one. Nothing is asked of the platform before it, so
   * that what is asked is answered by the account that owns it.
   */
  readonly ready: Promise<void> | null
  readonly me: MeView
  readonly capabilities: HostCapabilities | null
  readonly channelState: ChannelState
  readonly offline: boolean
  readonly locale: Locale
  readonly tr: (key: string, params?: Said) => string
  readonly setLocale: (locale: Locale) => void
  readonly space: SpaceView | null
  readonly place: Place
  readonly go: (place: Place) => void
  readonly versions: Versions
  readonly names: ReadonlyMap<string, AccountSaidView>
  readonly nameOf: (accountId: string | null | undefined) => string
  readonly learn: (spaceId: string, accountIds: string[]) => void
  readonly drawer: { tab: DrawerTab; open: boolean }
  readonly showDrawer: (tab: DrawerTab) => void
  readonly hideDrawer: () => void
  readonly offer: DrawerOffer | null
  readonly setOffer: (offer: DrawerOffer | null) => void
  /** Looks for what is typed in every Space of the account's, all at once, and answers what was found. */
  readonly look: (q: string) => Promise<Found[]>
  readonly call: VoiceCall | null
  readonly leaveCall: (() => void) | null
  /** Opens every conversation the host shows beside the chats of a Space. Absent where the host has none. */
  readonly openConversations?: () => void
  /** Gives a chat to the panel that shows chats. Absent where there is none. */
  readonly openRoom?: (uri: string) => void
  readonly session: SessionActions | null
  /** Opens the node's own operations, where the host has a panel for them. */
  readonly openNodeSettings?: () => void
  /** Closes every dialog and panel the page has open; the shell asks for it when the person starts another thing. */
  readonly dismiss: () => void
  readonly dismissed: number
  /** Whether the resource column is drawn over the page, which is how it is reached on a narrow screen. */
  readonly menu: { open: boolean; toggle(): void; close(): void }
}

const Surface = createContext<SurfaceValue | null>(null)

export const useSurface = (): SurfaceValue => {
  const found = useContext(Surface)
  if (!found) throw new Error('The platform interface is shown outside of its surface')
  return found
}

export interface SurfaceProps {
  client: PlatformClient
  /** The other platforms the person is also connected on. Without it the page is the one account it was given. */
  accounts?: ConnectedAccountRegistry
  me: MeView
  capabilities: HostCapabilities | null
  mode: 'web' | 'desktop'
  locale: Locale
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
  // The third says what is read when the page is first drawn as markup, before anything is subscribed.
  const reading = useSyncExternalStore(subscribeLocale, getLocale, getLocale)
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
      readIn(next)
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
  }
  return <Surface.Provider value={value}>{children}</Surface.Provider>
}

// ---- Reading what a page shows ----------------------------------------------

export type Loaded<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'failed'; failure: PlatformFailure }

/**
 * Reads what a page shows, when it is shown and whenever something in
 * `scope` is told to have changed, and forgets it when the page goes away.
 */
export function useLoad<T>(
  scope: string,
  key: string,
  load: (progress: (data: T) => void) => Promise<T>,
): Loaded<T> & { again: () => void } {
  const { versions, ready } = useSurface()
  const count = (): number => versions.get(scope)
  const version = useSyncExternalStore(versions.subscribe, count, count)
  const latest = useRef(load)
  latest.current = load
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<{ key: string; loaded: Loaded<T> } | null>(null)
  key = `${scope}\u0000${key}`
  const at = `${key}\u0000${version}\u0000${attempt}`
  // What was read before stays on the page until what is read now has come: to
  // be told that something changed is never to have the page go blank.
  const shown = state?.key === key ? state.loaded : ({ status: 'loading' } as const)

  useEffect(() => {
    let live = true
    // Space routes need the full directory. Inbox reads are already scoped to each session.
    void (scope === 'inbox' ? Promise.resolve() : (ready ?? Promise.resolve())).then(() => {
      if (!live) return
      const progress = (data: T) => {
        if (live) setState({ key, loaded: { status: 'ready', data } })
      }
      Promise.resolve()
        .then(() => latest.current(progress))
        .then(
          (data): Loaded<T> => ({ status: 'ready', data }),
          (error: unknown): Loaded<T> => ({ status: 'failed', failure: failureOf(error) }),
        )
        .then((loaded) => {
          if (live) setState({ key, loaded })
        })
    })
    return () => {
      live = false
    }
  }, [at, ready])

  const again = useCallback(() => setAttempt((count) => count + 1), [])
  return { ...shown, again }
}

/** Asks for the names of the accounts a page shows, and says them as they come. */
export function useNames(
  spaceId: string | undefined,
  accountIds: (string | null | undefined)[],
): (accountId: string | null | undefined) => string {
  const { learn, nameOf, names } = useSurface()
  const key = (spaceId ?? '') + JSON.stringify(accountIds)
  useEffect(() => {
    if (spaceId)
      learn(
        spaceId,
        accountIds.filter((id): id is string => typeof id === 'string'),
      )
  }, [key, spaceId, learn])
  // A name is read again once it has been learnt.
  void names
  return nameOf
}

/**
 * Puts the panels of a page in the right-hand drawer, for as long as the page
 * that has them is shown. What the page worked out is given as it changes —
 * a panel that was waiting for something to be read is given again once it
 * has been — and taken away when the page goes.
 */
export function useDrawerPanels({ outline, backrefs, discussion }: DrawerOffer): void {
  const { setOffer } = useSurface()
  // Given as a panel itself changes, and at no other time.
  useEffect(() => {
    setOffer({ outline, backrefs, discussion })
    return () => setOffer(null)
  }, [outline, backrefs, discussion, setOffer])
}
