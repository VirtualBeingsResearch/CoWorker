/*
 * The shell of the interface, and the one place its columns are laid out.
 *
 * Three columns on a page, and the same three beside DeepSeek Harness's own
 * sidebar — which makes four there. Nothing else differs between the two: the
 * resource column, the page and the drawer are the same pieces, fed the same
 * way, so that what a person learns in one is what they know in the other.
 *
 *   ┌──────────────┬───────────────────────────────┬───────────────┐
 *   │ Space        │ breadcrumb · host · share     │ drawer        │
 *   │ ├ chats      │                               │ (reversible)  │
 *   │ ├ docs       │ the page                      │               │
 *   │ ├ projects   │                               │               │
 *   │ └ files      │                               │               │
 *   │ …            │                               │               │
 *   │ call         │                               │               │
 *   │ inbox (n)    │                               │               │
 *   │ settings     │                               │               │
 *   │ + create     │                               │               │
 *   │ account      │                               │               │
 *   └──────────────┴───────────────────────────────┴───────────────┘
 *
 * The resource column is the same element for as long as the surface is
 * shown. Pages come and go inside the middle; what is at the left — a call
 * in progress above all — is never taken down and put up again.
 */
import { pwClass } from '../classes.js'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { InspectorHeader } from '../../patterns/InspectorHeader.js'
import type { PlatformAccount } from '../adapter.js'
import { failureOf, PlatformFailure } from '../failure.js'
import { parseUri } from '../uri.js'
import { badgeOf, type Place } from '../models.js'
import { useTr, type Translate } from '../../i18n.js'

import type { InboxPageView, SpaceTreeView, SpaceView } from '../types.js'
import {
  Avatar,
  Button,
  Tag,
  EmptyState,
  Field,
  IconButton,
  Skeleton,
} from '../../primitives/index.js'
import { PlatformDialog, Failure, TrustMark, isAState } from './controls.js'
import {
  Backref as BackrefMark,
  Board,
  Camera,
  Chat,
  Check as CheckMark,
  Chevron,
  ChevronDown,
  Close,
  Columns,
  Comment,
  Doc,
  File,
  Folder,
  HangUp,
  Home,
  Inbox,
  List,
  Mic,
  Move,
  Plus,
  Screen,
  Search,
  Settings as SettingsMark,
  Signal,
} from '../../icons/index.js'
import { Markdown } from './Markdown.js'
import { Palette } from './palette.js'
import { useLoad, useSurface, type CallControls } from '../surface.js'

/** How the search's keys are written, as the keyboard in front of the person has them. */
const SEARCH_KEYS = /Mac|iPhone|iPad/.test(
  typeof navigator === 'undefined' ? '' : (navigator.platform ?? ''),
)
  ? '⌘K'
  : 'Ctrl K'

/** Whether a key event is the search's own: ⌘K, or Ctrl+K where there is no ⌘ — with nothing else held. */
export const asksForSearch = (event: {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  defaultPrevented: boolean
}): boolean =>
  !event.defaultPrevented &&
  !event.altKey &&
  !event.shiftKey &&
  (event.metaKey || event.ctrlKey) &&
  event.key.toLowerCase() === 'k'

/** The call's own controls, in the order the column shows them. */
const CALL_MEDIA = ['microphone', 'camera', 'screen'] as const
const CALL_MARK = { microphone: Mic, camera: Camera, screen: Screen } as const
/** What each is called; the microphone was there before the rest, under its own name. */
const CALL_WORD = {
  microphone: 'platform.ui.call.mic',
  camera: 'platform.ui.call.camera',
  screen: 'platform.ui.call.screen',
} as const

/** Whether a call's controls are shown: only where the person may send anything in it. */
const shownControls = (call: { controls?: CallControls }): CallControls | undefined =>
  call.controls?.mayShare ? call.controls : undefined

/** Where a click on a row of the resource column goes. */
export const placeOfUri = (uri: string, fallback: string): Place => {
  const address = parseUri(uri)
  if (!address) return { view: 'overview', space_id: fallback }
  switch (address.kind) {
    case 'space':
      return { view: 'overview', space_id: address.space_id }
    case 'project':
      return { view: 'board', space_id: address.space_id, uri }
    case 'proposal':
      return { view: 'overview', space_id: address.space_id }
    case 'object':
      if (address.module === 'doc') return { view: 'doc', space_id: address.space_id, uri }
      if (address.module === 'work') return { view: 'work', space_id: address.space_id, uri }
      if (address.module === 'im') return { view: 'room', space_id: address.space_id, uri }
      return { view: 'drive', space_id: address.space_id, node_id: address.object_id }
  }
}

/** Follows an address into the page for it. A chat is a page too: one that gives itself to the panel that shows chats when it cannot be read here. */
export function useFollow(): (uri: string) => void {
  const { go, space, menu } = useSurface()
  return (uri) => {
    menu.close()
    go(placeOfUri(uri, space?.space_id ?? ''))
  }
}

export function PlatformShell({ page, callBar }: { page: ReactNode; callBar?: ReactNode }) {
  const tr = useTr()
  const {
    mode,
    offline,
    accounts,
    place,
    go,
    me,
    space,
    drawer,
    offer,
    showDrawer,
    hideDrawer,
    call,
    leaveCall,
    openConversations,
    menu,
    session,
  } = useSurface()
  // Only the panels the page put there are tabs; the first of them is the one shown first.
  const tabs = (
    offer?.outline
      ? (['outline', 'discussion', 'backrefs'] as const)
      : (['backrefs', 'discussion'] as const)
  ).filter((tab) => offer?.[tab])
  const shown = tabs.includes(drawer.tab) ? drawer.tab : tabs[0]
  const [switching, setSwitching] = useState(false)
  const [creating, setCreating] = useState<
    'choose' | 'space' | 'doc' | 'project' | 'folder' | null
  >(null)
  const [notDone, setNotDone] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  useEffect(() => {
    const node = root.current
    if (!node) return
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) =>
      setWide((entry?.contentRect.width ?? 0) >= 1180),
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const [dismissed, setDismissed] = useState(false)
  const pageKey = place.space_id
    ? JSON.stringify([
        place,
        accounts?.inSpace(place.space_id)?.id,
        me.account.account_id,
        space?.host_node_id,
      ])
    : JSON.stringify(place)
  useEffect(() => {
    setDismissed(false)
    setSwitching(false)
    setCreating(null)
  }, [pageKey])
  const drawerVisible = !!shown && (drawer.open || (wide && !dismissed && place.view !== 'inbox'))
  const dismiss = () => {
    setDismissed(true)
    hideDrawer()
  }
  const title = tr(
    (
      {
        doc: 'platform.ui.context.document',
        work: 'platform.ui.context.properties',
        room: 'platform.ui.context.room',
        overview: offer?.backrefs
          ? 'platform.ui.context.governance'
          : 'platform.ui.overview.aboutTab',
        inbox: 'platform.ui.inbox.previewTab',
      } as Record<string, string>
    )[place.view] ?? 'platform.ui.drawer.title',
  )
  const closeSearch = useCallback(() => setSearching(false), [])
  // ⌘K or Ctrl+K opens the search from anywhere in the interface — a document, a box to write in, nothing focused.
  // From anywhere else in the page the keys are not the interface's: the host around it keeps them.
  useEffect(() => {
    const pressed = (event: KeyboardEvent): void => {
      if (!asksForSearch(event)) return
      const target = event.target as Node | null
      const outside =
        root.current &&
        target &&
        target !== document.body &&
        target !== document.documentElement &&
        !root.current.contains(target)
      if (outside) return
      event.preventDefault()
      setSearching(true)
    }
    window.addEventListener('keydown', pressed)
    return () => window.removeEventListener('keydown', pressed)
  }, [])
  const here = (at: Place): boolean =>
    at.view === place.view && (at.space_id === undefined || at.space_id === place.space_id)

  return (
    <div
      ref={root}
      className={pwClass('pw')}
      data-cw-shell
      data-pw-mode={mode}
      data-pw-drawer={drawerVisible ? 'open' : 'closed'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || searching || creating) return
        if (switching) setSwitching(false)
        else if (menu.open) menu.close()
        else if (drawerVisible) dismiss()
      }}
      data-pw-menu={menu.open ? 'open' : 'closed'}
    >
      {offline && (
        <div className={pwClass('pw-offline')} role="alert">
          {tr('platform.ui.state.offline')}
        </div>
      )}
      <div className={pwClass('pw-shell')}>
        {menu.open && (
          <button
            type="button"
            className={pwClass('pw-menu-shade')}
            aria-label={tr('platform.ui.common.close')}
            data-pw-menu-shade
            onClick={menu.close}
          />
        )}
        <nav
          className={pwClass('pw-column')}
          data-cw-column
          aria-label={tr('platform.ui.nav.resources')}
        >
          <div className={pwClass('pw-column-scroll')}>
            {notDone && <Failure failure={new PlatformFailure(0, 'not_done', notDone)} />}
            {place.view === 'settings' && !switching ? (
              <SettingsNav />
            ) : (
              <>
                <SpaceSwitcher open={switching} toggle={() => setSwitching((before) => !before)} />
                {switching ? (
                  // Another platform is connected from here wherever the page can
                  // begin a sign-in to it; the page's own host is signed in to
                  // again from here only where the page's session is its own, and
                  // not a desktop host's client's.
                  <SpaceList
                    close={() => setSwitching(false)}
                    onAddAccount={
                      session
                        ? () =>
                            void session
                              .signInAgain()
                              .catch((error: unknown) => setNotDone(String(error)))
                        : undefined
                    }
                  />
                ) : space ? (
                  <ResourceTree
                    key={JSON.stringify([
                      space.space_id,
                      me.account.account_id,
                      space.host_node_id,
                      accounts?.inSpace(space.space_id)?.id,
                    ])}
                    spaceId={space.space_id}
                    here={here}
                    create={(what) => setCreating(what)}
                  />
                ) : (
                  <EmptyState
                    message={tr('platform.ui.space.none')}
                    action={
                      <Button variant="primary" size="sm" onClick={() => setCreating('space')}>
                        <Plus /> {tr('platform.ui.space.create')}
                      </Button>
                    }
                  />
                )}
              </>
            )}
          </div>
          <div className={pwClass('pw-tools')} data-cw-tools>
            {callBar ??
              (call && (
                <div
                  className={pwClass('pw-call')}
                  data-cw-call
                  role="region"
                  aria-label={tr('platform.ui.call.in')}
                >
                  <span className={pwClass('pw-call-signal')} aria-hidden="true">
                    <Signal />
                  </span>
                  <span className={pwClass('pw-call-room')}>
                    {call.room}
                    {call.participants > 1 && (
                      <span className={pwClass('pw-muted')}>
                        {' '}
                        · {tr('platform.ui.call.count', { n: call.participants })}
                      </span>
                    )}
                  </span>
                  {/* The call's own controls, where the host has the call: each says whether it is on. Where it has not
                    them the column says there is a call, and offers nothing that would do nothing. */}
                  {shownControls(call) &&
                    CALL_MEDIA.map((kind) => {
                      const Mark = CALL_MARK[kind]
                      return (
                        <IconButton
                          key={kind}
                          aria-label={tr(CALL_WORD[kind])}
                          className={pwClass(
                            `pw-call-${kind}${call.controls?.on[kind] ? ' is-on' : ''}`,
                          )}
                          aria-pressed={call.controls?.on[kind]}
                          data-cw-on={call.controls?.on[kind] ? 'true' : 'false'}
                          data-pw-call-toggle={kind}
                          onClick={() => call.controls?.toggle(kind)}
                        >
                          <Mark />
                        </IconButton>
                      )
                    })}
                  <IconButton
                    aria-label={tr('platform.ui.call.leave')}
                    className={pwClass('pw-call-hang')}
                    data-cw-call-hang
                    onClick={leaveCall ?? undefined}
                  >
                    <HangUp />
                  </IconButton>
                </div>
              ))}
            <ToolsBadge here={here({ view: 'inbox' })} go={go} />
            {/* For whoever does not know the keys: the same search, a row away, wherever the person is. */}
            <button
              type="button"
              className={pwClass('pw-tool')}
              data-pw-tool="search"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => setSearching(true)}
            >
              <Search /> {tr('platform.ui.search.tool')}
              <kbd className={pwClass('pw-kbd')} aria-hidden="true">
                {SEARCH_KEYS}
              </kbd>
            </button>
            {/* Beside the inbox, and whatever Space is shown: every conversation the host has that is no chat of a
                Space is in the host's own panel, where the host has one. */}
            {openConversations && (
              <button
                type="button"
                className={pwClass('pw-tool')}
                data-pw-tool="conversations"
                data-pw-conversations
                onClick={openConversations}
              >
                <List /> {tr('platform.ui.nav.conversations')}
              </button>
            )}
            <button
              type="button"
              className={pwClass(`pw-tool${here({ view: 'settings' }) ? ' is-on' : ''}`)}
              aria-current={here({ view: 'settings' }) ? 'page' : undefined}
              data-pw-tool="settings"
              onClick={() => go({ view: 'settings' })}
            >
              <SettingsMark /> {tr('platform.ui.nav.settings')}
            </button>
            <button
              type="button"
              className={pwClass('pw-tool')}
              data-pw-tool="create"
              onClick={() => setCreating(space ? 'choose' : 'space')}
            >
              <Plus /> {tr('platform.ui.nav.create')}
            </button>
            <button
              type="button"
              className={pwClass('pw-tool pw-tool-account')}
              data-cw-tool-account
              onClick={() => go({ view: 'settings' })}
              aria-current={here({ view: 'settings' }) ? 'page' : undefined}
              data-pw-account-tool
            >
              <Avatar name={me.account.display_name} id={me.account.account_id} />
              <span className={pwClass('pw-tool-text')}>
                <span className={pwClass('pw-tool-name')}>{me.account.display_name}</span>
                <span className={pwClass('pw-muted pw-tool-sub')}>
                  {me.account.handle}@{me.account.home_domain}
                </span>
              </span>
              <span className={pwClass('pw-tool-gear')} aria-hidden="true">
                <SettingsMark />
              </span>
            </button>
          </div>
        </nav>
        <main className={pwClass('pw-main')} data-cw-main id="pw-main">
          {place.space_id &&
          accounts &&
          (!space || accounts.inSpace(place.space_id)?.state === 'expired') ? (
            <RouteNotice
              spaceId={place.space_id}
              choose={() => {
                setSwitching(true)
                if (!menu.open) menu.toggle()
              }}
            />
          ) : (
            <div className={pwClass('pw-route')} key={pageKey}>
              {page}
            </div>
          )}
        </main>
        {drawerVisible && (
          <aside className={pwClass('pw-drawer')} data-cw-drawer aria-label={title}>
            <InspectorHeader
              className={pwClass('pw-drawer-head')}
              data-cw-drawer-head
              title={title}
              close={
                <IconButton
                  aria-label={tr('platform.ui.common.close')}
                  data-cw-drawer-close
                  onClick={dismiss}
                >
                  <Close />
                </IconButton>
              }
            />
            {tabs.length > 1 && (
              <div className={pwClass('pw-drawer-tabs')} role="tablist">
                {tabs.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={shown === tab}
                    data-pw-drawer-tab={tab}
                    className={pwClass(`pw-drawer-tab${shown === tab ? ' is-on' : ''}`)}
                    onClick={() => showDrawer(tab)}
                  >
                    {tab === 'outline' ? (
                      <List />
                    ) : tab === 'backrefs' ? (
                      <BackrefMark />
                    ) : (
                      <Comment />
                    )}
                    {offer?.[tab]?.label}
                  </button>
                ))}
              </div>
            )}
            <div
              className={pwClass('pw-drawer-body')}
              data-cw-drawer-body
              role="tabpanel"
              data-pw-drawer-panel={shown}
            >
              {shown ? offer?.[shown]?.body : null}
            </div>
          </aside>
        )}
      </div>
      {creating === 'space' && <CreateSpace close={() => setCreating(null)} />}
      {creating === 'choose' && space && (
        <PlatformDialog title={tr('platform.ui.nav.create')} close={() => setCreating(null)}>
          <button type="button" className={pwClass('pw-tool')} onClick={() => setCreating('space')}>
            <Plus />
            {tr('platform.ui.space.create')}
          </button>
          {(['doc', 'project', 'folder'] as const).map(
            (kind) =>
              space.enabled_modules.includes(
                { doc: 'doc', project: 'work', folder: 'drive' }[kind],
              ) && (
                <button
                  key={kind}
                  className={pwClass('pw-tool')}
                  type="button"
                  onClick={() => setCreating(kind)}
                >
                  <Plus />
                  {tr(`platform.ui.create.${kind}`)}
                </button>
              ),
          )}
        </PlatformDialog>
      )}
      {creating && creating !== 'space' && creating !== 'choose' && space && (
        <CreateKind kind={creating} close={() => setCreating(null)} />
      )}
      {searching && (
        <Palette close={closeSearch} open={(uri, spaceId) => go(placeOfUri(uri, spaceId))} />
      )}
    </div>
  )
}

/** The top of the middle: where this is, whose it is, and what can be done with it. */
export function PageHead({
  crumbs,
  right,
}: {
  crumbs: { label: string; go?: () => void }[]
  right?: ReactNode
}) {
  const tr = useTr()
  const { menu, space, me, place, offer, showDrawer } = useSurface()
  return (
    <header className={pwClass('pw-head')} data-cw-head>
      <button
        type="button"
        className={pwClass('pw-icon pw-menu')}
        data-cw-menu
        aria-label={tr('platform.ui.nav.resources')}
        aria-expanded={menu.open}
        data-pw-menu-toggle
        onClick={menu.toggle}
      >
        <span aria-hidden="true">☰</span>
      </button>
      <nav className={pwClass('pw-crumbs')} aria-label={tr('platform.ui.common.breadcrumb')}>
        {crumbs.map((crumb, at) => (
          <span key={at} className={pwClass('pw-crumb')}>
            {at > 0 && (
              <span className={pwClass('pw-crumb-sep')} aria-hidden="true">
                /
              </span>
            )}
            {crumb.go ? (
              <button type="button" onClick={crumb.go}>
                {crumb.label}
              </button>
            ) : (
              <span aria-current={at === crumbs.length - 1 ? 'page' : undefined}>
                {crumb.label}
              </span>
            )}
          </span>
        ))}
      </nav>
      <div className={pwClass('pw-head-right')}>
        {space && place.space_id && (
          <span
            className={pwClass('pw-context')}
            data-pw-actor={me.account.account_id}
            title={`${me.account.handle}@${me.account.home_domain}`}
          >
            {me.account.handle}@{me.account.home_domain}
          </span>
        )}
        {right}
        {offer && (place.view === 'doc' || place.view === 'room' || place.view === 'overview') && (
          <IconButton
            aria-label={tr('platform.ui.common.openDrawer')}
            data-pw-open-drawer
            onClick={() => showDrawer(place.view === 'doc' ? 'discussion' : 'backrefs')}
          >
            <Columns />
          </IconButton>
        )}
      </div>
    </header>
  )
}

/** A Space's name, and on trust the page shows in the open. */
export function HostMark({ domain, encrypted }: { domain: string; encrypted?: boolean }) {
  return <TrustMark domain={domain} encrypted={encrypted} />
}

function SpaceSwitcher({ open, toggle }: { open: boolean; toggle: () => void }) {
  const tr = useTr()
  const { space, me } = useSurface()
  const name = space?.name ?? tr('platform.ui.space.pick')
  return (
    <button
      type="button"
      className={pwClass('pw-switch')}
      data-cw-account-switch
      onClick={toggle}
      aria-expanded={open}
      aria-label={tr('platform.ui.space.switch')}
    >
      <Avatar name={name} id={space?.space_id ?? 'none'} size={40} />
      <span className={pwClass('pw-switch-text')}>
        <span className={pwClass('pw-switch-name')} data-cw-switch-name>
          {name}
        </span>
        <span className={pwClass('pw-muted pw-switch-host')} data-cw-account-switch-host>
          {space ? space.host_domain : me.account.home_domain}
        </span>
      </span>
      <ChevronDown />
    </button>
  )
}

/** What an account is called in the list: who it is where it is read, and where it is until then. */
const named = (tr: Translate, account: PlatformAccount): string =>
  `${account.me ? `${account.me.account.handle}@${account.me.account.home_domain}` : account.origin}${
    account.source === 'desktop' ? ` · ${tr('platform.ui.account.local')}` : ''
  }`

/**
 * Whether an account's Spaces are gone to from the list. A session that ran
 * out offers no Space it cannot show; a platform that was not reached may
 * answer the next ask, and its Spaces stay within reach.
 */
const standing = (account: PlatformAccount | null): boolean =>
  !account || account.state !== 'expired'

/** The Spaces of one account: the page's own, or of one of the other platforms it is connected on. */
interface Group {
  account: PlatformAccount | null
  spaces: readonly SpaceView[]
}

/**
 * Every Space of every account the page is connected as, grouped by the
 * account. Where the page was given one session there is one group, the
 * page's own account; where it holds several, each is read as its own, and a
 * session that ran out is signed in again from its own group — the others go
 * on. Another platform is connected where the page can begin a sign-in.
 */
function SpaceList({
  onAddAccount,
  close,
}: {
  onAddAccount?: () => void
  /** Closes the list, as a Space is gone to from it. */
  close: () => void
}) {
  const tr = useTr()
  const { me, go, space, client, accounts } = useSurface()
  const loaded = useLoad('me', 'me', () => client.me())
  const [adding, setAdding] = useState(false)
  // Opened, the list reads again who the account is on every platform, and whether each one stands.
  useEffect(() => {
    void accounts?.refresh()
  }, [accounts])
  const groups: Group[] = accounts
    ? accounts.all().map((account) => ({ account, spaces: account.me?.spaces ?? [] }))
    : [
        {
          account: null,
          spaces: loaded.status === 'ready' ? loaded.data.spaces : me.spaces,
        },
      ]
  return (
    <div className={pwClass('pw-spaces')} data-pw-spaces>
      {groups.map(({ account, spaces }) => {
        // A session that ran out says so, and offers no Space it cannot show.
        const away = account !== null && !standing(account)
        return (
          <section
            key={account?.id ?? 'page'}
            className={pwClass('pw-account')}
            data-pw-account={account?.source ?? 'page'}
            data-pw-account-state={account?.state ?? 'live'}
          >
            <p className={pwClass('pw-group-label pw-account-head')}>
              <span className={pwClass('pw-account-name')} data-pw-account-name>
                {account
                  ? named(tr, account)
                  : `${me.account.handle}@${me.account.home_domain} · ${tr('platform.ui.space.account.current')}`}
              </span>
              {account?.state === 'expired' && (
                <>
                  <span className={pwClass('pw-account-state')} data-pw-account-expired>
                    {tr('platform.ui.account.expired')}
                  </span>
                  {account.session.signInAgain && (
                    <button
                      type="button"
                      className={pwClass('pw-link-button')}
                      data-pw-account-again
                      onClick={() => void accounts?.signInAgain(account.id)}
                    >
                      {tr('platform.ui.account.signInAgain')}
                    </button>
                  )}
                </>
              )}
              {account?.state === 'failed' && (
                <>
                  <span className={pwClass('pw-account-state')} data-pw-account-failed>
                    {tr('platform.ui.account.unreachable')}
                  </span>
                  <button
                    type="button"
                    className={pwClass('pw-link-button')}
                    data-pw-account-retry
                    onClick={() => void accounts?.refresh()}
                  >
                    {tr('platform.ui.state.again')}
                  </button>
                </>
              )}
            </p>
            {/* Nothing is said of an account until it is read: a list still being read is not an empty one. */}
            {account?.state === 'live' && spaces.length === 0 && (
              <EmptyState message={tr('platform.ui.space.none')} />
            )}
            {spaces.map((one) => (
              <button
                key={one.space_id}
                type="button"
                role="option"
                aria-selected={
                  one.space_id === space?.space_id &&
                  (!account || account === accounts?.inSpace(one.space_id))
                }
                className={pwClass(
                  `pw-space${away ? ' is-away' : ''}${
                    one.space_id === space?.space_id &&
                    (!account || account === accounts?.inSpace(one.space_id))
                      ? ' is-on'
                      : ''
                  }${one.moving ? ' is-moving' : ''}`,
                )}
                data-cw-space
                {...(away
                  ? { 'aria-disabled': 'true', 'data-pw-space-away': one.space_id }
                  : {
                      onClick: async () => {
                        if (account?.state === 'failed') await accounts?.refresh()
                        if (account && account.state !== 'live') return
                        if (account) accounts?.select(one.space_id, account)
                        go(
                          one.moving?.state === 'gone'
                            ? { view: 'migration', space_id: one.space_id }
                            : { view: 'overview', space_id: one.space_id },
                        )
                        close()
                      },
                    })}
              >
                <span className={pwClass('pw-space-text')}>
                  <span className={pwClass('pw-space-name')}>{one.name}</span>
                  <span className={pwClass('pw-muted pw-space-host')}>
                    {one.moving
                      ? tr('platform.ui.space.moving')
                      : tr('platform.ui.trust.host', { domain: one.host_domain })}
                  </span>
                </span>
                {one.moving && <Move />}
                {one.space_id === space?.space_id &&
                  (!account || account === accounts?.inSpace(one.space_id)) && <CheckMark />}
              </button>
            ))}
          </section>
        )
      })}
      {loaded.status === 'failed' && !accounts && !isAState(loaded.failure) && (
        <Failure failure={loaded.failure} />
      )}
      {(accounts || onAddAccount) && (
        <button
          type="button"
          className={pwClass('pw-tool')}
          data-pw-switch-account
          onClick={() => (accounts ? setAdding(true) : onAddAccount?.())}
        >
          <Plus /> {tr('platform.ui.space.addAccount')}
        </button>
      )}
      {adding && accounts && <AddAccount close={() => setAdding(false)} />}
    </div>
  )
}

/** Asks where another platform is, and leaves to sign in to it. */
export function AddAccount({ close }: { close: () => void }) {
  const tr = useTr()
  const { accounts, redirectUri } = useSurface()
  const [address, setAddress] = useState('')
  const [clientId, setClientId] = useState('')
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  // What that platform has to have taken: this page, to come back to, and to answer.
  const here =
    typeof location === 'undefined'
      ? { origin: '', back: '' }
      : {
          origin: location.origin,
          back: redirectUri?.({ origin: location.origin, pathname: location.pathname }) ?? '',
        }
  const make = (): void => {
    setFailure(null)
    accounts
      ?.connect(address, clientId.trim() || undefined)
      .catch((error: unknown) => setFailure(failureOf(error)))
  }
  return (
    <PlatformDialog title={tr('platform.ui.account.addTitle')} close={close}>
      <Field label={tr('platform.ui.account.address')} hint={tr('platform.ui.account.addressHint')}>
        {(props) => (
          <input
            {...props}
            type="url"
            value={address}
            placeholder="https://"
            autoComplete="url"
            autoFocus
            data-pw-account-address
            onChange={(event) => setAddress(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                make()
              }
            }}
          />
        )}
      </Field>
      <Field
        label={tr('platform.ui.account.clientId')}
        hint={tr('platform.ui.account.clientIdHint')}
      >
        {(props) => (
          <input
            {...props}
            value={clientId}
            spellCheck={false}
            data-pw-account-client
            onChange={(event) => setClientId(event.target.value)}
          />
        )}
      </Field>
      <p className={pwClass('pw-muted pw-account-needs')} data-cw-account-needs>
        {tr('platform.ui.account.needs', { redirect: here.back, origin: here.origin })}
      </p>
      {/* What the page itself refused is said here as the page's own words; what a platform refused is said as the platform did. */}
      {failure && failure.code === 'not_a_platform_address' && (
        <div
          className={pwClass('pw-state pw-state-warn')}
          role="alert"
          data-pw-account-refused="address"
        >
          <span>{tr('platform.ui.account.notAddress')}</span>
        </div>
      )}
      {failure && failure.code === 'already_connected' && (
        <div
          className={pwClass('pw-state pw-state-warn')}
          role="alert"
          data-pw-account-refused="already"
        >
          <span>{tr('platform.ui.account.already')}</span>
        </div>
      )}
      {failure &&
        failure.code !== 'not_a_platform_address' &&
        failure.code !== 'already_connected' && <Failure failure={failure} />}
      <div className={pwClass('pw-form-row')}>
        <Button variant="primary" data-pw-account-connect onClick={make}>
          <Plus /> {tr('platform.ui.space.addAccount')}
        </Button>
      </div>
    </PlatformDialog>
  )
}

interface Row {
  key: string
  label: string
  uri: string
  mark: ReactNode
  note?: string
}

/** What a Space holds, in its four groups. A group is shown only when the Space has that module. */
function ResourceTree({
  spaceId,
  here,
  create,
}: {
  spaceId: string
  here: (at: Place) => boolean
  create: (what: 'doc' | 'project' | 'folder') => void
}) {
  const tr = useTr()
  const { client, space, place } = useSurface()
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const loaded = useLoad(spaceId, 'tree', () => client.tree(spaceId))
  const follow = useFollow()
  const groups = useMemo(() => {
    const tree: SpaceTreeView = loaded.status === 'ready' ? loaded.data : emptyTree(spaceId)
    const has = (module: string): boolean => space?.enabled_modules.includes(module) ?? true
    const row = (key: string, label: string, uri: string, mark: ReactNode, note?: string): Row => ({
      key,
      label: label || tr('platform.ui.common.untitled'),
      uri,
      mark,
      ...(note ? { note } : {}),
    })
    return [
      {
        id: 'im',
        label: tr('platform.ui.group.im'),
        rows: has('im')
          ? tree.rooms.map((room) => row(room.uri, room.name, room.uri, <Chat />))
          : [],
        add: null as 'doc' | 'project' | 'folder' | null,
      },
      {
        id: 'doc',
        label: tr('platform.ui.group.doc'),
        rows: has('doc')
          ? tree.pages.map((page) => row(page.uri, page.title, page.uri, <Doc />))
          : [],
        add: 'doc' as const,
      },
      {
        id: 'work',
        label: tr('platform.ui.group.work'),
        rows: has('work')
          ? tree.projects.map((project) => row(project.uri, project.name, project.uri, <Board />))
          : [],
        add: 'project' as const,
      },
      {
        id: 'drive',
        label: tr('platform.ui.group.drive'),
        rows: has('drive')
          ? tree.drive.map((node) =>
              row(node.uri, node.name, node.uri, node.kind === 'folder' ? <Folder /> : <File />),
            )
          : [],
        add: 'folder' as const,
      },
    ]
  }, [loaded, space, spaceId])

  return (
    <div className={pwClass('pw-tree')} data-cw-tree aria-label={tr('platform.ui.nav.resources')}>
      <button
        type="button"
        className={pwClass(`pw-tree-home${here({ view: 'overview' }) ? ' is-on' : ''}`)}
        onClick={() => follow(`space:${spaceId}`)}
      >
        <Home /> {tr('platform.ui.nav.overview')}
      </button>
      {loaded.status === 'loading' && <Skeleton rows={4} />}
      {loaded.status === 'failed' && (
        <div className={pwClass('pw-tree-state')}>
          <Failure failure={loaded.failure} again={loaded.again} />
        </div>
      )}
      {groups
        .filter((group) => space?.enabled_modules.includes(group.id))
        .map((group) => (
          <section key={group.id} className={pwClass('pw-tree-group')} aria-label={group.label}>
            <header className={pwClass('pw-tree-head')}>
              <button
                type="button"
                className={pwClass('pw-fold')}
                aria-expanded={!folded.has(group.id)}
                data-pw-group={group.id}
                onClick={() =>
                  setFolded((before) => {
                    const next = new Set(before)
                    if (next.has(group.id)) next.delete(group.id)
                    else next.add(group.id)
                    return next
                  })
                }
              >
                {folded.has(group.id) ? <Chevron /> : <ChevronDown />}
                {group.label}
              </button>
              {group.add && loaded.status === 'ready' && (
                <IconButton
                  aria-label={tr('platform.ui.common.add', { what: group.label })}
                  onClick={() => create(group.add ?? 'doc')}
                >
                  <Plus />
                </IconButton>
              )}
            </header>
            {!folded.has(group.id) &&
              group.rows.map((row) => {
                const at = placeOfUri(row.uri, spaceId)
                const on = here(at) && at.uri === place.uri && at.node_id === place.node_id
                return (
                  <button
                    key={row.key}
                    type="button"
                    className={pwClass(`pw-tree-row${on ? ' is-on' : ''}`)}
                    data-cw-tree-row
                    aria-current={on ? 'page' : undefined}
                    onClick={() => follow(row.uri)}
                  >
                    <span className={pwClass('pw-tree-mark')}>{row.mark}</span>
                    <span className={pwClass('pw-tree-text')}>{row.label}</span>
                    {row.note && <span className={pwClass('pw-muted')}>{row.note}</span>}
                  </button>
                )
              })}
            {!folded.has(group.id) && loaded.status === 'ready' && group.rows.length === 0 && (
              <p className={pwClass('pw-tree-none pw-muted')}>
                {tr('platform.ui.common.emptyGroup')}
              </p>
            )}
          </section>
        ))}
    </div>
  )
}

const emptyTree = (spaceId: string): SpaceTreeView => ({
  space_id: spaceId,
  name: '',
  rooms: [],
  collections: [],
  pages: [],
  projects: [],
  drive: [],
})

/** The inbox, with how many notices are unread in it. */
function ToolsBadge({ here, go }: { here: boolean; go: (place: Place) => void }) {
  const tr = useTr()
  const { client, accounts } = useSurface()
  const inbox = useLoad<InboxPageView>('inbox', 'unread', (progress) =>
    accounts ? accounts.inbox({ limit: 1 }, progress) : client.inbox({ limit: 1 }),
  )
  const unread = inbox.status === 'ready' ? inbox.data.unread.total : 0
  return (
    <button
      type="button"
      className={pwClass(`pw-tool${here ? ' is-on' : ''}`)}
      aria-current={here ? 'page' : undefined}
      data-pw-tool="inbox"
      onClick={() => go({ view: 'inbox' })}
    >
      <Inbox /> {tr('platform.ui.nav.inbox')}
      {unread > 0 && (
        <span className={pwClass('pw-badge')} data-cw-badge>
          {badgeOf(unread)}
        </span>
      )}
    </button>
  )
}

/** Opens a Space on this host, named by the person, with every module in it. */
export function CreateSpace({ close }: { close: () => void }) {
  const tr = useTr()
  const { client, go, capabilities, accounts, space } = useSurface()
  const [destination, setDestination] = useState(
    () => accounts?.inSpace(space?.space_id)?.id ?? accounts?.home().id,
  )
  const host = accounts?.find(destination ?? '')
  const [name, setName] = useState('')
  const [visible, setVisible] = useState(true)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const make = (): void => {
    if (busy || (accounts && host?.state !== 'live')) return
    setBusy(true)
    ;(host?.client ?? client)
      .createSpace({ name: name.trim(), members_visible: visible })
      .then(async (answer) => {
        if (host && accounts) {
          await accounts.refresh()
          accounts.select(answer.space.space_id, host)
        }
        go({ view: 'overview', space_id: answer.space.space_id })
        close()
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => setBusy(false))
  }
  return (
    <PlatformDialog
      title={tr('platform.ui.space.create')}
      close={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {tr('platform.ui.common.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={busy || !name.trim() || (!!accounts && host?.state !== 'live')}
            onClick={make}
          >
            {tr('platform.ui.common.create')}
          </Button>
        </>
      }
    >
      <Field label={tr('platform.ui.space.name')}>
        {(props) => (
          <input
            {...props}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            autoFocus
          />
        )}
      </Field>
      {accounts ? (
        <fieldset className={pwClass('pw-destinations')} disabled={busy}>
          <legend>{tr('platform.ui.context.destination')}</legend>
          {accounts.all().map((one) => (
            <label key={one.id} className={pwClass('pw-check')} data-cw-check>
              <input
                type="radio"
                name="destination"
                value={one.id}
                checked={destination === one.id}
                onChange={() => setDestination(one.id)}
                disabled={one.state !== 'live'}
              />
              {named(tr, one)} · {one.origin}
            </label>
          ))}
        </fieldset>
      ) : (
        <p className={pwClass('pw-muted')}>
          {tr('platform.ui.space.hostHere', {
            kind: capabilities ? tr(`platform.ui.host.${capabilities.kind}`) : '',
          })}
        </p>
      )}
      <ul className={pwClass('pw-modules')} aria-label={tr('platform.ui.space.modules')}>
        {['im', 'doc', 'work', 'drive'].map((module) => (
          <li key={module}>
            <Tag tone="accent">
              {tr(`platform.ui.group.${module === 'work' ? 'work' : module}`)}
            </Tag>
          </li>
        ))}
      </ul>
      <label className={pwClass('pw-check')} data-cw-check>
        <input
          type="checkbox"
          checked={visible}
          onChange={(event) => setVisible(event.target.checked)}
        />
        {tr('platform.ui.space.membersVisible')}
      </label>
      {failure && (
        <p className={pwClass('pw-error')} role="alert">
          {tr('platform.ui.common.notDone')} {failure.message}
        </p>
      )}
    </PlatformDialog>
  )
}

/** A page, a project or a folder, made where the person is. */
export function CreateKind({
  kind,
  close,
}: {
  kind: 'doc' | 'project' | 'folder'
  close: () => void
}) {
  const tr = useTr()
  const { client, go } = useSurface()
  const [title, setTitle] = useState('')
  const [key, setKey] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const target = useSurface().space?.space_id ?? ''
  const make = (): void => {
    // What each makes is an address; a page is named by its id.
    const made: Promise<Record<string, unknown>> =
      kind === 'doc'
        ? client.run(`space:${target}`, 'space.doc.create', { title: title.trim(), markdown: '' })
        : kind === 'project'
          ? client.run(`space:${target}`, 'space.project.create', {
              project_key: key.trim().toLowerCase(),
              name: title.trim(),
            })
          : client.run(`space:${target}`, 'space.drive.create_folder', { name: title.trim() })
    made
      .then((answer) => {
        const uri =
          typeof answer['uri'] === 'string'
            ? answer['uri']
            : typeof answer['doc_id'] === 'string'
              ? `obj:doc:${target}:${answer['doc_id']}`
              : ''
        if (uri) go(placeOfUri(uri, target))
        close()
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error.message : tr('platform.ui.common.notDone')),
      )
  }
  return (
    <PlatformDialog
      title={tr(`platform.ui.create.${kind}`)}
      close={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {tr('platform.ui.common.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!title.trim() || (kind === 'project' && !key.trim())}
            onClick={make}
          >
            {tr('platform.ui.common.create')}
          </Button>
        </>
      }
    >
      <Field
        label={tr(kind === 'project' ? 'platform.ui.common.name' : 'platform.ui.common.title')}
      >
        {(props) => (
          <input
            {...props}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={200}
            autoFocus
          />
        )}
      </Field>
      {kind === 'project' && (
        <Field label={tr('platform.ui.project.key')} hint={tr('platform.ui.project.keyHint')}>
          {(props) => (
            <input
              {...props}
              value={key}
              onChange={(event) => setKey(event.target.value.replace(/[^A-Za-z0-9-]/g, ''))}
              maxLength={12}
            />
          )}
        </Field>
      )}
      {failure && (
        <p className={pwClass('pw-error')} role="alert">
          {failure}
        </p>
      )}
    </PlatformDialog>
  )
}

/** What comes of opening a chat where the page has no chat of its own: said, and left to the panel that has. */
export function ChatElsewhere({ name }: { name: string }) {
  const tr = useTr()
  return (
    <EmptyState
      message={tr('platform.ui.room.elsewhere', { name })}
      action={
        // A block, and not a paragraph: what it holds is written as Markdown, in blocks of its own.
        <div className={pwClass('pw-muted pw-read')}>
          <Markdown text={tr('platform.ui.room.elsewhereWhy')} />
        </div>
      }
    />
  )
}

function SettingsNav() {
  const tr = useTr()
  const {
    settingsTab: tab,
    setSettingsTab,
    menu,
    go,
    openNodeSettings,
    space,
    accounts,
    me,
  } = useSurface()
  const node = accounts?.home().me?.account ?? me.account
  const setTab = (next: typeof tab) => {
    setSettingsTab(next)
    menu.close()
  }
  return (
    <>
      <h2 className={pwClass('pw-section-title')}>{tr('platform.ui.nav.settings')}</h2>{' '}
      <nav className={pwClass('pw-settings-nav')} aria-label={tr('platform.ui.nav.settings')}>
        <p className={pwClass('pw-group-label')}>{tr('platform.ui.settings.groupAccount')}</p>
        {(['profile', 'devices', 'security'] as const).map((one) => (
          <button
            key={one}
            type="button"
            className={pwClass(`pw-tree-row${tab === one ? ' is-on' : ''}`)}
            data-cw-tree-row
            aria-current={tab === one ? 'page' : undefined}
            data-pw-settings-tab={one}
            onClick={() => setTab(one)}
          >
            {tr(`platform.ui.settings.tab.${one}`)}
          </button>
        ))}
        <p className={pwClass('pw-group-label')}>
          {tr('platform.ui.settings.groupNode', {
            node: node.home_platform_node_id ?? node.home_domain,
          })}
        </p>
        <button
          type="button"
          className={pwClass(`pw-tree-row${tab === 'moves' ? ' is-on' : ''}`)}
          data-cw-tree-row
          aria-current={tab === 'moves' ? 'page' : undefined}
          data-pw-settings-tab="moves"
          onClick={() => setTab('moves')}
        >
          {tr('platform.ui.settings.tab.moves')}
        </button>
        {openNodeSettings && (
          <button
            type="button"
            className={pwClass('pw-tree-row')}
            data-cw-tree-row
            data-pw-node-settings
            onClick={openNodeSettings}
          >
            {tr('platform.ui.settings.nodeOperations')}
          </button>
        )}
        <button
          type="button"
          className={pwClass('pw-tree-row')}
          data-cw-tree-row
          data-pw-back
          onClick={() =>
            go(space ? { view: 'overview', space_id: space.space_id } : { view: 'inbox' })
          }
        >
          ← {tr('platform.ui.settings.back')}
        </button>
      </nav>
    </>
  )
}

function RouteNotice({ spaceId, choose }: { spaceId: string; choose: () => void }) {
  const tr = useTr()
  const { accounts, ready } = useSurface()
  const [waiting, setWaiting] = useState(true)
  useEffect(() => {
    void ready?.then(() => setWaiting(false))
  }, [ready])
  if (waiting) return <Skeleton rows={3} />
  const account = accounts?.inSpace(spaceId)
  return (
    <div className={pwClass('pw-page')}>
      <PageHead crumbs={[{ label: tr('platform.ui.space.pick') }]} />
      <EmptyState
        message={tr(
          account?.state === 'expired'
            ? 'platform.ui.account.expired'
            : accounts?.candidates(spaceId).length
              ? 'platform.ui.context.ambiguous'
              : 'platform.ui.context.unresolved',
        )}
        action={
          <Button variant="primary" onClick={choose}>
            {tr('platform.ui.space.switch')}
          </Button>
        }
      />
    </div>
  )
}
