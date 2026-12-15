/*
 * What every page of the interface stands on, as a pure UI context.
 *
 * The host shell owns transport, event channels and account sessions. It
 * builds a SurfaceValue and provides it here; views read data and actions
 * through the adapter-shaped value and never import a network client.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { PlatformAccounts, PlatformApi } from './adapter.js'
import { failureOf, type PlatformFailure } from './failure.js'
import type { Place } from './models.js'
import type { Found } from './search.js'
import type { Locale } from './types.js'
import type { Translate } from '../i18n.js'
import type { AccountSaidView, HostCapabilities, MeView, SpaceView } from './types.js'

export type ChannelState = 'closed' | 'opening' | 'open'

export interface CallControls {
  on: { microphone: boolean; camera: boolean; screen: boolean }
  mayShare: boolean
  toggle(kind: keyof CallControls['on']): void
}

export interface VoiceCall {
  room: string
  participants: number
  controls?: CallControls
}

export interface SessionActions {
  signOut(): Promise<void>
  signInAgain(): Promise<void>
}

export interface Addressing {
  read(): string
  write(hash: string): void
  listen(listener: () => void): () => void
}

export class Versions {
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
export const NONE: readonly never[] = []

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
  readonly client: PlatformApi
  readonly accounts: PlatformAccounts | null
  readonly ready: Promise<void> | null
  readonly me: MeView
  readonly capabilities: HostCapabilities | null
  readonly channelState: ChannelState
  readonly offline: boolean
  readonly locale: string
  readonly tr: Translate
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
  readonly look: (q: string) => Promise<Found[]>
  readonly call: VoiceCall | null
  readonly leaveCall: (() => void) | null
  readonly openConversations?: () => void
  readonly openRoom?: (uri: string) => void
  readonly session: SessionActions | null
  readonly openNodeSettings?: () => void
  readonly dismiss: () => void
  readonly dismissed: number
  readonly menu: { open: boolean; toggle(): void; close(): void }
  /** Host-provided OAuth redirect helper, used only to explain what another platform must allow. */
  readonly redirectUri?: (target: { origin: string; pathname: string }) => string
}

const Surface = createContext<SurfaceValue | null>(null)

export const useSurface = (): SurfaceValue => {
  const found = useContext(Surface)
  if (!found) throw new Error('The platform interface is shown outside of its surface')
  return found
}

export function SurfaceContextProvider({
  value,
  children,
}: {
  value: SurfaceValue
  children: ReactNode
}) {
  return <Surface.Provider value={value}>{children}</Surface.Provider>
}

export type Loaded<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'failed'; failure: PlatformFailure }

/** Reads what a page shows, when it is shown and whenever something in `scope` changed. */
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
  const shown = state?.key === key ? state.loaded : ({ status: 'loading' } as const)

  useEffect(() => {
    let live = true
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
  void names
  return nameOf
}

/** Puts the panels of a page in the right-hand drawer for as long as the page is shown. */
export function useDrawerPanels({ outline, backrefs, discussion }: DrawerOffer): void {
  const { setOffer } = useSurface()
  useEffect(() => {
    setOffer({ outline, backrefs, discussion })
    return () => setOffer(null)
  }, [outline, backrefs, discussion, setOffer])
}
