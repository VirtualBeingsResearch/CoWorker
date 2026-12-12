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
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConnectedAccount } from '../client/accounts.js'
import { failureOf, PlatformFailure } from '../client/protocol.js'
import { redirectUriOf } from '../client/signIn.js'
import { parseUri } from '../client/uri.js'
import { badgeOf, type Place } from '../models.js'
import { tr } from '../strings.js'
import type { SpaceTreeView, SpaceView } from '../types.js'
import {
  Avatar,
  Button,
  Chip,
  Dialog,
  Empty,
  Failure,
  Field,
  Icon,
  Skeleton,
  TrustMark,
  isAState,
} from './atoms.js'
import {
  Backref as BackrefMark,
  Board,
  Camera,
  Chat,
  Check as CheckMark,
  Chevron,
  ChevronDown,
  Close,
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
} from './icons.js'
import { Markdown } from './Markdown.js'
import { Palette } from './palette.js'
import { useLoad, useSurface, type CallControls } from './surface.js'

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

export function PlatformShell({ page }: { page: ReactNode }) {
  const {
    mode,
    offline,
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
  const tabs = (['backrefs', 'discussion'] as const).filter((tab) => offer?.[tab])
  const shown = tabs.includes(drawer.tab) ? drawer.tab : tabs[0]
  const [switching, setSwitching] = useState(false)
  const [creating, setCreating] = useState<'space' | 'doc' | 'project' | 'folder' | null>(null)
  const [notDone, setNotDone] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const root = useRef<HTMLDivElement>(null)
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
      className="pw"
      data-pw-mode={mode}
      data-pw-drawer={drawer.open ? 'open' : 'closed'}
      data-pw-menu={menu.open ? 'open' : 'closed'}
    >
      {offline && (
        <div className="pw-offline" role="alert">
          {tr('platform.ui.state.offline')}
        </div>
      )}
      <div className="pw-shell">
        {menu.open && (
          <button
            type="button"
            className="pw-menu-shade"
            aria-label={tr('platform.ui.common.close')}
            data-pw-menu-shade
            onClick={menu.close}
          />
        )}
        <nav className="pw-column" aria-label={tr('platform.ui.nav.resources')}>
          <div className="pw-column-scroll">
            {notDone && <Failure failure={new PlatformFailure(0, 'not_done', notDone)} />}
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
                spaceId={space.space_id}
                here={here}
                create={(what) => setCreating(what)}
              />
            ) : (
              <Empty title={tr('platform.ui.space.none')}>
                <Button variant="primary" small onClick={() => setCreating('space')}>
                  <Plus /> {tr('platform.ui.space.create')}
                </Button>
              </Empty>
            )}
          </div>
          <div className="pw-tools">
            {call && (
              <div className="pw-call" role="region" aria-label={tr('platform.ui.call.in')}>
                <span className="pw-call-signal" aria-hidden="true">
                  <Signal />
                </span>
                <span className="pw-call-room">
                  {call.room}
                  {call.participants > 1 && (
                    <span className="pw-muted">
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
                      <Icon
                        key={kind}
                        label={tr(CALL_WORD[kind])}
                        className={`pw-call-${kind}${call.controls?.on[kind] ? ' is-on' : ''}`}
                        aria-pressed={call.controls?.on[kind]}
                        data-pw-call-toggle={kind}
                        onClick={() => call.controls?.toggle(kind)}
                      >
                        <Mark />
                      </Icon>
                    )
                  })}
                <Icon
                  label={tr('platform.ui.call.leave')}
                  className="pw-call-hang"
                  onClick={leaveCall ?? undefined}
                >
                  <HangUp />
                </Icon>
              </div>
            )}
            <ToolsBadge here={here({ view: 'inbox' })} go={go} />
            {/* For whoever does not know the keys: the same search, a row away, wherever the person is. */}
            <button
              type="button"
              className="pw-tool"
              data-pw-tool="search"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => setSearching(true)}
            >
              <Search /> {tr('platform.ui.search.tool')}
              <kbd className="pw-kbd" aria-hidden="true">
                {SEARCH_KEYS}
              </kbd>
            </button>
            {/* Beside the inbox, and whatever Space is shown: every conversation the host has that is no chat of a
                Space is in the host's own panel, where the host has one. */}
            {openConversations && (
              <button
                type="button"
                className="pw-tool"
                data-pw-tool="conversations"
                data-pw-conversations
                onClick={openConversations}
              >
                <List /> {tr('platform.ui.nav.conversations')}
              </button>
            )}
            <button
              type="button"
              className={`pw-tool${here({ view: 'settings' }) ? ' is-on' : ''}`}
              aria-current={here({ view: 'settings' }) ? 'page' : undefined}
              data-pw-tool="settings"
              onClick={() => go({ view: 'settings' })}
            >
              <SettingsMark /> {tr('platform.ui.nav.settings')}
            </button>
            <button
              type="button"
              className="pw-tool"
              data-pw-tool="create"
              onClick={() => (space ? setCreating('doc') : setCreating('space'))}
            >
              <Plus /> {tr('platform.ui.nav.create')}
            </button>
            <button
              type="button"
              className="pw-tool pw-tool-account"
              onClick={() => go({ view: 'settings' })}
              aria-current={here({ view: 'settings' }) ? 'page' : undefined}
            >
              <Avatar name={me.account.display_name} id={me.account.account_id} />
              <span className="pw-tool-text">
                <span className="pw-tool-name">{me.account.display_name}</span>
                <span className="pw-muted pw-tool-sub">
                  {me.account.handle}@{me.account.home_domain}
                </span>
              </span>
            </button>
          </div>
        </nav>
        <main className="pw-main" id="pw-main">
          {page}
        </main>
        {drawer.open && (
          <aside className="pw-drawer" aria-label={tr('platform.ui.drawer.title')}>
            <header className="pw-drawer-head">
              <h2>{tr('platform.ui.drawer.title')}</h2>
              <Icon label={tr('platform.ui.common.close')} onClick={hideDrawer}>
                <Close />
              </Icon>
            </header>
            <div className="pw-drawer-tabs" role="tablist">
              {tabs.map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={shown === tab}
                  data-pw-drawer-tab={tab}
                  className={`pw-drawer-tab${shown === tab ? ' is-on' : ''}`}
                  onClick={() => showDrawer(tab)}
                >
                  {tab === 'backrefs' ? <BackrefMark /> : <Comment />}
                  {offer?.[tab]?.label}
                </button>
              ))}
            </div>
            <div className="pw-drawer-body" role="tabpanel" data-pw-drawer-panel={shown}>
              {shown ? offer?.[shown]?.body : null}
            </div>
          </aside>
        )}
      </div>
      {creating === 'space' && <CreateSpace close={() => setCreating(null)} />}
      {creating && creating !== 'space' && space && (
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
  const { menu } = useSurface()
  return (
    <header className="pw-head">
      <button
        type="button"
        className="pw-icon pw-menu"
        aria-label={tr('platform.ui.nav.resources')}
        aria-expanded={menu.open}
        data-pw-menu-toggle
        onClick={menu.toggle}
      >
        <span aria-hidden="true">☰</span>
      </button>
      <nav className="pw-crumbs" aria-label={tr('platform.ui.common.breadcrumb')}>
        {crumbs.map((crumb, at) => (
          <span key={at} className="pw-crumb">
            {at > 0 && <Chevron />}
            {crumb.go ? (
              <button type="button" onClick={crumb.go}>
                {crumb.label}
              </button>
            ) : (
              <span aria-current="page">{crumb.label}</span>
            )}
          </span>
        ))}
      </nav>
      <div className="pw-head-right">{right}</div>
    </header>
  )
}

/** A Space's name, and on trust the page shows in the open. */
export function HostMark({ domain, encrypted }: { domain: string; encrypted?: boolean }) {
  return <TrustMark domain={domain} encrypted={encrypted} />
}

function SpaceSwitcher({ open, toggle }: { open: boolean; toggle: () => void }) {
  const { space, me } = useSurface()
  const name = space?.name ?? tr('platform.ui.space.pick')
  return (
    <button
      type="button"
      className="pw-switch"
      onClick={toggle}
      aria-expanded={open}
      aria-label={tr('platform.ui.space.switch')}
    >
      <Avatar name={name} id={space?.space_id ?? 'none'} size={28} />
      <span className="pw-switch-text">
        <span className="pw-switch-name">{name}</span>
        <span className="pw-muted pw-switch-host">
          {space ? space.host_domain : me.account.home_domain}
        </span>
      </span>
      {open ? <ChevronDown /> : <Chevron />}
    </button>
  )
}

/** What an account is called in the list: who it is where it is read, and where it is until then. */
const named = (account: ConnectedAccount): string =>
  `${account.me ? `${account.me.account.handle}@${account.me.account.home_domain}` : account.origin}${
    account.source === 'desktop' ? ` · ${tr('platform.ui.account.local')}` : ''
  }`

/**
 * Whether an account's Spaces are gone to from the list. A session that ran
 * out offers no Space it cannot show; a platform that was not reached may
 * answer the next ask, and its Spaces stay within reach.
 */
const standing = (account: ConnectedAccount | null): boolean =>
  !account || account.state !== 'expired'

/** The Spaces of one account: the page's own, or of one of the other platforms it is connected on. */
interface Group {
  account: ConnectedAccount | null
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
    <div className="pw-spaces" data-pw-spaces>
      {groups.map(({ account, spaces }) => {
        // A session that ran out says so, and offers no Space it cannot show.
        const away = account !== null && !standing(account)
        return (
          <section
            key={account?.id ?? 'page'}
            className="pw-account"
            data-pw-account={account?.source ?? 'page'}
            data-pw-account-state={account?.state ?? 'live'}
          >
            <p className="pw-group-label pw-account-head">
              <span className="pw-account-name" data-pw-account-name>
                {account
                  ? named(account)
                  : `${me.account.handle}@${me.account.home_domain} · ${tr('platform.ui.space.account.current')}`}
              </span>
              {account?.state === 'expired' && (
                <>
                  <span className="pw-account-state" data-pw-account-expired>
                    {tr('platform.ui.account.expired')}
                  </span>
                  {account.session.signInAgain && (
                    <button
                      type="button"
                      className="pw-link-button"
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
                  <span className="pw-account-state" data-pw-account-failed>
                    {tr('platform.ui.account.unreachable')}
                  </span>
                  <button
                    type="button"
                    className="pw-link-button"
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
              <Empty title={tr('platform.ui.space.none')} />
            )}
            {spaces.map((one) => (
              <button
                key={one.space_id}
                type="button"
                role="option"
                aria-selected={one.space_id === space?.space_id}
                className={`pw-space${away ? ' is-away' : ''}${
                  one.space_id === space?.space_id ? ' is-on' : ''
                }${one.moving ? ' is-moving' : ''}`}
                {...(away
                  ? { 'aria-disabled': 'true', 'data-pw-space-away': one.space_id }
                  : {
                      onClick: () => {
                        go(
                          one.moving?.state === 'gone'
                            ? { view: 'migration', space_id: one.space_id }
                            : { view: 'overview', space_id: one.space_id },
                        )
                        close()
                      },
                    })}
              >
                <span className="pw-space-text">
                  <span className="pw-space-name">{one.name}</span>
                  <span className="pw-muted pw-space-host">
                    {one.moving
                      ? tr('platform.ui.space.moving')
                      : tr('platform.ui.trust.host', { domain: one.host_domain })}
                  </span>
                </span>
                {one.moving && <Move />}
                {one.space_id === space?.space_id && <CheckMark />}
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
          className="pw-tool"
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
function AddAccount({ close }: { close: () => void }) {
  const { accounts } = useSurface()
  const [address, setAddress] = useState('')
  const [clientId, setClientId] = useState('')
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  // What that platform has to have taken: this page, to come back to, and to answer.
  const here =
    typeof location === 'undefined'
      ? { origin: '', back: '' }
      : {
          origin: location.origin,
          back: redirectUriOf({ origin: location.origin, pathname: location.pathname }),
        }
  const make = (): void => {
    setFailure(null)
    accounts
      ?.connect(address, clientId.trim() || undefined)
      .catch((error: unknown) => setFailure(failureOf(error)))
  }
  return (
    <Dialog title={tr('platform.ui.account.addTitle')} close={close}>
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
      <p className="pw-muted pw-account-needs">
        {tr('platform.ui.account.needs', { redirect: here.back, origin: here.origin })}
      </p>
      {/* What the page itself refused is said here as the page's own words; what a platform refused is said as the platform did. */}
      {failure && failure.code === 'not_a_platform_address' && (
        <div className="pw-state pw-state-warn" role="alert" data-pw-account-refused="address">
          <span>{tr('platform.ui.account.notAddress')}</span>
        </div>
      )}
      {failure && failure.code === 'already_connected' && (
        <div className="pw-state pw-state-warn" role="alert" data-pw-account-refused="already">
          <span>{tr('platform.ui.account.already')}</span>
        </div>
      )}
      {failure &&
        failure.code !== 'not_a_platform_address' &&
        failure.code !== 'already_connected' && <Failure failure={failure} />}
      <div className="pw-form-row">
        <Button variant="primary" data-pw-account-connect onClick={make}>
          <Plus /> {tr('platform.ui.space.addAccount')}
        </Button>
      </div>
    </Dialog>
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
  const { client, space } = useSurface()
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
    <div className="pw-tree" aria-label={tr('platform.ui.nav.resources')}>
      <button
        type="button"
        className={`pw-tree-home${here({ view: 'overview' }) ? ' is-on' : ''}`}
        onClick={() => follow(`space:${spaceId}`)}
      >
        <Home /> {tr('platform.ui.nav.overview')}
      </button>
      {loaded.status === 'loading' && <Skeleton rows={4} />}
      {loaded.status === 'failed' && (
        <div className="pw-tree-state">
          <Failure failure={loaded.failure} again={loaded.again} />
        </div>
      )}
      {groups.map((group) => (
        <section key={group.id} className="pw-tree-group" aria-label={group.label}>
          <header className="pw-tree-head">
            <span>{group.label}</span>
            {group.add && loaded.status === 'ready' && (
              <Icon
                label={tr('platform.ui.common.add', { what: group.label })}
                onClick={() => create(group.add ?? 'doc')}
              >
                <Plus />
              </Icon>
            )}
          </header>
          {group.rows.map((row) => {
            const at = placeOfUri(row.uri, spaceId)
            const on = here(at) && (at.uri === undefined || at.uri === row.uri)
            return (
              <button
                key={row.key}
                type="button"
                className={`pw-tree-row${on ? ' is-on' : ''}`}
                aria-current={on ? 'page' : undefined}
                onClick={() => follow(row.uri)}
              >
                <span className="pw-tree-mark">{row.mark}</span>
                <span className="pw-tree-text">{row.label}</span>
                {row.note && <span className="pw-muted">{row.note}</span>}
              </button>
            )
          })}
          {loaded.status === 'ready' && group.rows.length === 0 && (
            <p className="pw-tree-none pw-muted">{tr('platform.ui.common.emptyGroup')}</p>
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
  const { client } = useSurface()
  const inbox = useLoad('inbox', 'unread', () => client.inbox({ limit: 1 }))
  const unread = inbox.status === 'ready' ? inbox.data.unread.total : 0
  return (
    <button
      type="button"
      className={`pw-tool${here ? ' is-on' : ''}`}
      aria-current={here ? 'page' : undefined}
      data-pw-tool="inbox"
      onClick={() => go({ view: 'inbox' })}
    >
      <Inbox /> {tr('platform.ui.nav.inbox')}
      {unread > 0 && <span className="pw-badge">{badgeOf(unread)}</span>}
    </button>
  )
}

/** Opens a Space on this host, named by the person, with every module in it. */
export function CreateSpace({ close }: { close: () => void }) {
  const { client, go, capabilities } = useSurface()
  const [name, setName] = useState('')
  const [visible, setVisible] = useState(true)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Error | null>(null)
  const make = (): void => {
    setBusy(true)
    client
      .createSpace({ name: name.trim(), members_visible: visible })
      .then((answer) => {
        go({ view: 'overview', space_id: answer.space.space_id })
        close()
      })
      .catch((error: unknown) =>
        setFailure(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => setBusy(false))
  }
  return (
    <Dialog
      title={tr('platform.ui.space.create')}
      close={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {tr('platform.ui.common.cancel')}
          </Button>
          <Button variant="primary" disabled={busy || !name.trim()} onClick={make}>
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
      <p className="pw-muted">
        {tr('platform.ui.space.hostHere', {
          kind: capabilities ? tr(`platform.ui.host.${capabilities.kind}`) : '',
        })}
      </p>
      <ul className="pw-modules" aria-label={tr('platform.ui.space.modules')}>
        {['im', 'doc', 'work', 'drive'].map((module) => (
          <li key={module}>
            <Chip tone="accent">
              {tr(`platform.ui.group.${module === 'work' ? 'work' : module}`)}
            </Chip>
          </li>
        ))}
      </ul>
      <label className="pw-check">
        <input
          type="checkbox"
          checked={visible}
          onChange={(event) => setVisible(event.target.checked)}
        />
        {tr('platform.ui.space.membersVisible')}
      </label>
      {failure && (
        <p className="pw-error" role="alert">
          {tr('platform.ui.common.notDone')} {failure.message}
        </p>
      )}
    </Dialog>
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
    <Dialog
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
        <p className="pw-error" role="alert">
          {failure}
        </p>
      )}
    </Dialog>
  )
}

/** What comes of opening a chat where the page has no chat of its own: said, and left to the panel that has. */
export function ChatElsewhere({ name }: { name: string }) {
  return (
    <Empty title={tr('platform.ui.room.elsewhere', { name })}>
      {/* A block, and not a paragraph: what it holds is written as Markdown, in blocks of its own. */}
      <div className="pw-muted pw-read">
        <Markdown text={tr('platform.ui.room.elsewhereWhy')} />
      </div>
    </Empty>
  )
}
