/*
 * The accounts a page is connected as: the one on the page's own host — or, on
 * a desktop, the one the host handed out — and one on each other platform the
 * person signed in to from here.
 *
 * Each account has a session of its own, with a token of its own, kept under
 * its own key: one running out touches none of the others, and signing out of
 * one signs out of that one. What the interface asks of "the platform" is
 * answered by the account that owns what it is asked about — a Space, or an
 * object in one — and what is every account's, the inbox, is asked of all of
 * them at once and brought together.
 *
 * Another platform is signed in to the way the page's own is: the browser
 * leaves for that platform's provider and comes back to this page with a
 * code. The platform has to have taken this page's address for that, and to
 * answer this page's origin; whether it does is its own to say.
 */
import { PlatformClient, type Ask, type InboxQuery } from './client.js'
import { failureOf, PlatformFailure } from './protocol.js'
import type { Bearer, Keep } from './signIn.js'
import { parseUri, spaceOf } from './uri.js'
import type { InboxItemView, InboxPageView, MeView } from '../types.js'

/** Where an account's session comes from: the page's own host, another platform, or the host of a desktop. */
export type AccountSource = 'page' | 'remote' | 'desktop'

/** How an account's session stands: not read yet; standing; run out; or not answered, which may pass. */
export type AccountState = 'unread' | 'live' | 'expired' | 'failed'

/** What is done with a session: how its tokens are had, and how it is begun again and ended. */
export interface Session {
  readonly bearer: Bearer
  /** Leaves to sign in again. Absent where the host's own client owns the session. */
  signInAgain?(): Promise<void>
  /** Ends it where there is a sign-in to end; a desktop's session is its host's to end. */
  signOut(): Promise<void>
  /** Reads the answer the provider left in this page's address, where a sign-in was begun. */
  resume?(): Promise<boolean>
  /** Whether a sign-in was begun for this session and not come back from. */
  pending?(): boolean
}

/** Another platform as the page keeps it across visits: where it is, and as which client the page says it is there. */
export interface KeptHost {
  origin: string
  client_id?: string
}

export interface ConnectedAccount {
  /** The platform's own address, which is also where it answers. */
  readonly id: string
  readonly origin: string
  readonly source: AccountSource
  /** The client the page says it is on that platform, where the person said. */
  readonly clientId?: string
  readonly client: PlatformClient
  readonly session: Session
  /** Who the account is there, once read. */
  me: MeView | null
  state: AccountState
  /** Why the session does not stand, where it does not. */
  failure: PlatformFailure | null
}

/** What the interface asks of the platform, whichever account's session answers it. A `PlatformClient` is one of these. */
export type Platform = Pick<
  PlatformClient,
  | 'me'
  | 'sessionOf'
  | 'revokeDevice'
  | 'setPassword'
  | 'listInvites'
  | 'createInvite'
  | 'revokeInvite'
  | 'capabilities'
  | 'inbox'
  | 'inboxMark'
  | 'help'
  | 'run'
  | 'govern'
  | 'tree'
  | 'search'
  | 'projection'
  | 'links'
  | 'chat'
  | 'say'
  | 'cards'
  | 'createSpace'
  | 'upload'
  | 'uploadDocImage'
  | 'fileUrl'
  | 'fetchFile'
  | 'exportBundle'
  | 'importBundle'
  | 'importStatus'
  | 'importCommit'
  | 'importActivate'
  | 'importDiscard'
  | 'migration'
  | 'migrationComplete'
  | 'migrationCancel'
  | 'fetch'
  | 'call'
>

export interface RegistryOptions {
  /** Where the other platforms are kept across visits. */
  keep: Keep
  /** The session that is open already: the page's own host's, or a desktop's. */
  home: Session
  /** Opens a session on another platform, to be signed in to from this page. */
  remote: (host: KeptHost) => Session
}

const KEPT = 'coworker.platform.accounts'
/** The client a platform's own page says it is, where the person said nothing. */
export const DEFAULT_REMOTE_CLIENT = 'platform-web'
/** How long an account is waited for as it is read, and as its inbox is. A platform that says nothing holds nothing up for longer. */
const READ_MS = 4_000
const INBOX_MS = 10_000

/** What `work` comes to, or that it did not come in time: as a platform that says nothing has not been reached. */
const inTime = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const late = setTimeout(() => reject(new PlatformFailure(0, 'offline', 'offline')), ms)
    work.then(
      (value) => {
        clearTimeout(late)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(late)
        reject(error)
      },
    )
  })

const hostsKept = (keep: Keep): KeptHost[] => {
  const text = keep.getItem(KEPT)
  if (!text) return []
  try {
    const kept: unknown = JSON.parse(text)
    if (!Array.isArray(kept)) return []
    return kept.flatMap((one): KeptHost[] => {
      if (typeof one !== 'object' || !one) return []
      const host = one as Partial<KeptHost>
      return typeof host.origin === 'string'
        ? [
            {
              origin: host.origin,
              ...(typeof host.client_id === 'string' ? { client_id: host.client_id } : {}),
            },
          ]
        : []
    })
  } catch {
    return []
  }
}

/**
 * A platform's address as it is written, or nothing: `https://` only, except
 * on this machine, where a platform may answer without a name.
 */
export const platformAt = (written: string): string | undefined => {
  let url: URL
  try {
    url = new URL(written.trim())
  } catch {
    return undefined
  }
  if (url.username || url.password || url.search || url.hash || url.origin === 'null')
    return undefined
  if (url.protocol === 'https:') return url.origin
  if (url.protocol !== 'http:') return undefined
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(url.host) ? url.origin : undefined
}

/** Whether an account is in a Space: it has read that it is. */
const inSpace = (account: ConnectedAccount, spaceId: string): boolean =>
  account.me?.spaces.some((space) => space.space_id === spaceId) ?? false

/** An inbox that could not be read, and why. */
export interface Unreadable {
  account: ConnectedAccount
  failure: PlatformFailure
}

/** Every account the page is connected as. */
export class ConnectedAccountRegistry {
  private readonly accounts: ConnectedAccount[] = []
  private readonly listeners = new Set<() => void>()
  /** The account each notice was brought from, so that a mark on it goes back there. */
  private readonly ownerOf = new Map<string, Set<ConnectedAccount>>()
  // Only a membership read from this session can be selected. Never route by a notice's host hint.
  private readonly choices = new Map<
    string,
    { account: ConnectedAccount; subject: string; node: string; explicit: boolean }
  >()
  private readonly sources = new WeakMap<
    InboxItemView,
    { account: ConnectedAccount; subject: string }
  >()
  /** The accounts whose inbox could not be read the last time it was asked for. */
  unreadable: readonly Unreadable[] = []
  private list: readonly ConnectedAccount[] = []
  private reading?: Promise<void>
  private first?: Promise<void>

  constructor(private readonly options: RegistryOptions) {
    const home = options.home
    this.push(
      { origin: home.bearer.origin },
      home.bearer.kind === 'desktop' ? 'desktop' : 'page',
      home,
    )
    for (const host of hostsKept(options.keep)) this.push(host, 'remote', options.remote(host))
    this.tell()
  }

  private push(host: KeptHost, source: AccountSource, session: Session): ConnectedAccount {
    // Asked through the account's own session, and what comes of it told of the account: `account` is read as each ask is made, and not as this is made.
    const through = this.through(session, () => account)
    const account: ConnectedAccount = {
      id: host.origin,
      origin: host.origin,
      source,
      ...(host.client_id ? { clientId: host.client_id } : {}),
      client: new PlatformClient(through.bearer, { fetchImpl: through.fetchImpl }),
      session,
      me: null,
      state: 'unread',
      failure: null,
    }
    this.accounts.push(account)
    return account
  }

  /**
   * How an account asks of its platform: as its session says, and with what
   * came of every ask told back. A session that runs out, or a platform that
   * is not reached, while the page is open is then said of where the account
   * is listed — and not only where the page that asked shows its failure.
   */
  private through(
    session: Session,
    account: () => ConnectedAccount,
  ): { bearer: Bearer; fetchImpl: typeof fetch } {
    const bearer: Bearer = {
      ...session.bearer,
      get origin() {
        return session.bearer.origin
      },
      token: async () => {
        try {
          return await session.bearer.token()
        } catch (error) {
          this.learnt(account(), error)
          throw error
        }
      },
    }
    // Looked up as it is asked: a browser's `fetch` is refused when it is asked as a method of anything but the page.
    const fetchImpl: typeof fetch = async (input, init) => {
      try {
        const answer = await fetch(input, init)
        if (answer.status === 401)
          this.learnt(account(), new PlatformFailure(401, 'session_run_out', 'session_run_out'))
        else if (answer.ok) this.stood(account())
        return answer
      } catch (error) {
        this.learnt(account(), error)
        throw error
      }
    }
    return { bearer, fetchImpl }
  }

  /**
   * How an account stands after one ask of it went wrong while the page was
   * open: a session that ran out is signed in again by the person; a platform
   * not reached may pass in a moment. One refusal of anything else says
   * nothing of the session, and the account stands as it did.
   */
  private learnt(account: ConnectedAccount, error: unknown): void {
    const failure = failureOf(error)
    const state: AccountState =
      failure.kind === 'auth' ? 'expired' : failure.kind === 'offline' ? 'failed' : account.state
    if (state === account.state) return
    account.state = state
    account.failure = failure
    this.tell()
  }

  /** A platform that was not reached answered: the account stands again. */
  private stood(account: ConnectedAccount): void {
    if (account.state !== 'failed') return
    account.state = 'live'
    account.failure = null
    this.tell()
  }

  /** Whether a session is one to ask with: read to stand, or not read yet. A page does not wait on the answer to show a Space. */
  private stands(account: ConnectedAccount): boolean {
    return account.state === 'live' || account.state === 'unread'
  }

  private tell(): void {
    this.list = [...this.accounts]
    for (const listener of [...this.listeners]) listener()
  }

  /** Every account, the page's own first. */
  all(): readonly ConnectedAccount[] {
    return this.list
  }

  /** The account of the page's own host — or the desktop's. */
  home(): ConnectedAccount {
    return this.accounts[0]!
  }

  find(id: string): ConnectedAccount | undefined {
    return this.accounts.find((account) => account.id === id)
  }

  getSnapshot = (): readonly ConnectedAccount[] => this.list

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Resolved once every account has been read once — or has tried to, and
   * could not. Nothing is asked of the platform before it, so that what is
   * asked is answered by the account that owns it.
   */
  readOnce(): Promise<void> {
    return (this.first ??= this.refresh().then(() => undefined))
  }

  /** Reads who the account is on every platform at once. One that cannot be read stands as it does; the others are not held up by it. */
  refresh(): Promise<void> {
    this.reading ??= Promise.allSettled(this.accounts.map((account) => this.read(account)))
      .then(() => undefined)
      .finally(() => {
        this.reading = undefined
      })
    return this.reading
  }

  private readonly pending = new Map<ConnectedAccount, Promise<void>>()

  private read(account: ConnectedAccount): Promise<void> {
    const active = this.pending.get(account)
    if (active) return active
    const request = this.readIdentity(account).finally(() => this.pending.delete(account))
    this.pending.set(account, request)
    return request
  }

  private async readIdentity(account: ConnectedAccount): Promise<void> {
    try {
      account.me = await inTime(account.client.me(), READ_MS)
      account.state = 'live'
      account.failure = null
    } catch (error) {
      account.failure = failureOf(error)
      // A session that ran out is signed in again by the person; anything else may pass in a moment.
      account.state = account.failure.kind === 'auth' ? 'expired' : 'failed'
    }
    this.tell()
  }

  candidates(spaceId: string): ConnectedAccount[] {
    return this.accounts.filter((account) => inSpace(account, spaceId))
  }

  select(spaceId: string, account: ConnectedAccount): void {
    this.bind(spaceId, account, true)
    this.tell()
  }

  private bind(spaceId: string, account: ConnectedAccount, explicit: boolean): void {
    const membership = account.me?.spaces.find((one) => one.space_id === spaceId)
    if (!this.accounts.includes(account) || !membership || !account.me || account.state !== 'live')
      return
    this.choices.set(spaceId, {
      account,
      subject: account.me.account.account_id,
      node: membership.host_node_id,
      explicit,
    })
  }

  inSpace(spaceId: string | null | undefined): ConnectedAccount | undefined {
    if (!spaceId) return undefined
    const choice = this.choices.get(spaceId)
    const matches = this.candidates(spaceId)
    if (!choice) return matches.length === 1 ? matches[0] : undefined
    if (!choice.explicit && matches.length !== 1) return undefined
    // A stale selection must not silently become the next account in the list.
    return matches.find(
      (one) =>
        one === choice.account &&
        one.me?.account.account_id === choice.subject &&
        one.me.spaces.some(
          (space) => space.space_id === spaceId && space.host_node_id === choice.node,
        ),
    )
  }

  ownerOfUri(uri: string): ConnectedAccount | undefined {
    return this.inSpace(parseUri(uri)?.space_id)
  }

  forSpace(spaceId: string | null | undefined): ConnectedAccount {
    if (spaceId == null) return this.home()
    const account = this.inSpace(spaceId)
    if (!account) {
      const code = this.candidates(spaceId).length ? 'choose_account' : 'unresolved_space'
      throw new PlatformFailure(422, code, code)
    }
    if (account.state !== 'live')
      throw account.failure ?? new PlatformFailure(0, 'offline', 'offline')
    if (!this.choices.has(spaceId)) this.bind(spaceId, account, false)
    return account
  }

  forUri(uri: string): ConnectedAccount {
    return this.forSpace(parseUri(uri)?.space_id ?? '')
  }

  source(item: InboxItemView): ConnectedAccount | undefined {
    const source = this.sources.get(item)
    return source &&
      this.accounts.includes(source.account) &&
      source.subject === source.account.me?.account.account_id
      ? source.account
      : undefined
  }

  /** Every account's Spaces, as one list; the page's own account's other things as they are. */
  me(): MeView {
    const mine = this.home().me
    if (!mine) throw new PlatformFailure(0, 'not_read', 'not_read')
    return {
      ...mine,
      spaces: this.accounts.flatMap((account) => account.me?.spaces ?? []),
    }
  }

  /**
   * Reads the answer a provider left in the page's address, for the one
   * session a sign-in was begun for. Said true when a session was made.
   */
  async resume(): Promise<boolean> {
    for (const account of [...this.accounts].reverse()) {
      if (!account.session.pending?.()) continue
      const made = (await account.session.resume?.()) ?? false
      await this.refresh()
      return made
    }
    return false
  }

  /**
   * Connects another platform: its session is opened and kept, and is signed
   * in to — which leaves this page for that platform's provider, and comes back.
   */
  async connect(written: string, clientId?: string): Promise<void> {
    const origin = platformAt(written)
    if (!origin) throw new PlatformFailure(0, 'not_a_platform_address', 'not_a_platform_address')
    if (this.find(origin)) throw new PlatformFailure(0, 'already_connected', 'already_connected')
    const said = clientId?.trim()
    const host: KeptHost = { origin, ...(said ? { client_id: said } : {}) }
    const account = this.push(host, 'remote', this.options.remote(host))
    this.tell()
    try {
      await account.session.signInAgain?.()
    } catch (error) {
      // Nothing was left for: the platform is not connected after all.
      this.accounts.splice(this.accounts.indexOf(account), 1)
      this.tell()
      throw error
    }
    this.keep()
  }

  /** Signs an account out of its platform, and forgets it. The others are not touched. */
  async disconnect(id: string): Promise<void> {
    const account = this.find(id)
    if (!account || account === this.home()) return
    await account.session.signOut().catch(() => undefined)
    this.accounts.splice(this.accounts.indexOf(account), 1)
    for (const owners of this.ownerOf.values()) owners.delete(account)
    this.keep()
    this.tell()
  }

  /** Leaves to sign an account in again, where there is a sign-in to begin. */
  signInAgain(id: string): Promise<void> {
    const account = this.find(id)
    return account?.session.signInAgain ? account.session.signInAgain() : Promise.resolve()
  }

  /** Keeps the other platforms, and only them: the page's own is where the page is. */
  private keep(): void {
    this.options.keep.setItem(
      KEPT,
      JSON.stringify(
        this.accounts.flatMap((account): KeptHost[] =>
          account.source === 'remote'
            ? [
                {
                  origin: account.origin,
                  ...(account.clientId ? { client_id: account.clientId } : {}),
                },
              ]
            : [],
        ),
      ),
    )
  }

  /**
   * Every account's inbox at once, newest first. An account that could not be
   * read — or did not answer in time — is said of, and the rest are shown.
   */
  async inbox(
    query: InboxQuery = {},
    progress?: (page: InboxPageView) => void,
  ): Promise<InboxPageView> {
    const unreadable: Unreadable[] = []
    const items: InboxItemView[] = []
    const unread = { total: 0, approval: 0, assign_mention: 0, invite_system: 0 }
    const snapshot = () => ({
      items: [...items].sort((a, b) => b.created_at.localeCompare(a.created_at)),
      unread: { ...unread },
    })
    await Promise.all(
      this.accounts.map(async (account) => {
        try {
          if (!account.me && account.state !== 'expired') await this.read(account)
          if (account.state === 'expired' || !account.me)
            throw account.failure ?? new PlatformFailure(0, 'not_read', 'not_read')
          const subject = account.me.account.account_id
          const page = await inTime(account.client.inbox(query), INBOX_MS)
          if (!this.accounts.includes(account) || account.me?.account.account_id !== subject) return
          for (const item of page.items) {
            this.sources.set(item, { account, subject })
            const owners = this.ownerOf.get(item.inbox_id) ?? new Set<ConnectedAccount>()
            owners.add(account)
            this.ownerOf.set(item.inbox_id, owners)
            items.push(item)
          }
          for (const key of Object.keys(unread) as (keyof typeof unread)[])
            unread[key] += page.unread[key]
          progress?.(snapshot())
        } catch (error) {
          unreadable.push({ account, failure: failureOf(error) })
        }
      }),
    )
    if (query.limit !== 1) this.unreadable = unreadable
    return snapshot()
  }

  /**
   * Marks notices on the platform each came from. With none named, every
   * notice of every account the session of which stands is marked.
   */
  async inboxMark(mark: 'read' | 'unread' | 'archive', ids?: string[]): Promise<void> {
    const asked = new Map<ConnectedAccount, string[]>()
    if (ids) {
      for (const id of ids) {
        const owners = this.ownerOf.get(id)
        if (owners?.size !== 1) throw new PlatformFailure(422, 'unknown_notice', 'unknown_notice')
        const account = [...owners][0]!
        asked.set(account, [...(asked.get(account) ?? []), id])
      }
    } else for (const account of this.accounts) if (this.stands(account)) asked.set(account, [])
    const marks = await Promise.allSettled(
      [...asked].map(([account, own]) =>
        account.client.inboxMark(mark, ids?.length ? own : undefined),
      ),
    )
    const refused = marks.find((mark) => mark.status === 'rejected')
    if (refused?.status === 'rejected') throw refused.reason
  }
}

/**
 * What the interface asks of "the platform": answered by the account that
 * owns what is asked about, and by every account at once where it is every
 * account's.
 */
export class RoutedClient implements Platform {
  private showing: string | undefined

  constructor(private readonly registry: ConnectedAccountRegistry) {}

  /** Says which Space is being shown: what names none is asked of the account that is in it. */
  show(spaceId: string | undefined): void {
    this.showing = spaceId
  }

  /** The account to ask of what names no Space. */
  private current(): PlatformClient {
    return this.registry.forSpace(this.showing).client
  }

  /** The client to ask of a request: read off the Space its path, its query or its body names. */
  private of(path: string, ask: Ask = {}): PlatformClient {
    const inPath = /^\/(?:spaces|drive)\/([^/?#]+)/.exec(path)
    if (inPath) return this.registry.forSpace(decodeURIComponent(inPath[1]!)).client
    const query = ask.query ?? {}
    if (typeof query['space_id'] === 'string')
      return this.registry.forSpace(query['space_id']).client
    if (typeof query['uri'] === 'string') return this.registry.forUri(query['uri']).client
    const body = ask.json
    if (typeof body === 'object' && body && 'target' in body && typeof body.target === 'string')
      return this.registry.forUri(body.target).client
    return this.current()
  }

  async me(): Promise<MeView> {
    return Promise.resolve(this.registry.me())
  }

  sessionOf(uri: string): PlatformClient {
    return this.registry.forUri(uri).client
  }

  async revokeDevice(deviceId: string): Promise<void> {
    return this.current().revokeDevice(deviceId)
  }

  async setPassword(
    input: Parameters<PlatformClient['setPassword']>[0],
  ): ReturnType<PlatformClient['setPassword']> {
    return this.current().setPassword(input)
  }

  async listInvites(): ReturnType<PlatformClient['listInvites']> {
    return this.current().listInvites()
  }

  async createInvite(
    input: Parameters<PlatformClient['createInvite']>[0],
  ): ReturnType<PlatformClient['createInvite']> {
    return this.current().createInvite(input)
  }

  async revokeInvite(inviteId: string): ReturnType<PlatformClient['revokeInvite']> {
    return this.current().revokeInvite(inviteId)
  }

  async capabilities(): ReturnType<PlatformClient['capabilities']> {
    return this.current().capabilities()
  }

  async inbox(query: InboxQuery = {}): Promise<InboxPageView> {
    return this.registry.inbox(query)
  }

  async inboxMark(mark: 'read' | 'unread' | 'archive', ids?: string[]): Promise<void> {
    return this.registry.inboxMark(mark, ids)
  }

  async help(target: string): ReturnType<PlatformClient['help']> {
    return this.registry.forUri(target).client.help(target)
  }

  async run<T = Record<string, unknown>>(
    target: string,
    action: string,
    input?: Record<string, unknown>,
  ): Promise<T> {
    return this.registry.forUri(target).client.run<T>(target, action, input)
  }

  async govern(
    spaceId: string,
    action: string,
    params: Record<string, unknown> = {},
  ): ReturnType<PlatformClient['govern']> {
    return this.registry.forSpace(spaceId).client.govern(spaceId, action, params)
  }

  async tree(spaceId: string): ReturnType<PlatformClient['tree']> {
    return this.registry.forSpace(spaceId).client.tree(spaceId)
  }

  async search(spaceId: string, q: string, limit: number): ReturnType<PlatformClient['search']> {
    return this.registry.forSpace(spaceId).client.search(spaceId, q, limit)
  }

  async projection(uri: string, include?: string[]): ReturnType<PlatformClient['projection']> {
    return this.registry.forUri(uri).client.projection(uri, include)
  }

  async links(uri: string): ReturnType<PlatformClient['links']> {
    return this.registry.forUri(uri).client.links(uri)
  }

  async chat(uri: string, sinceSeq?: number, limit?: number): ReturnType<PlatformClient['chat']> {
    return this.registry.forUri(uri).client.chat(uri, sinceSeq, limit)
  }

  async say(uri: string, text: string): ReturnType<PlatformClient['say']> {
    return this.registry.forUri(uri).client.say(uri, text)
  }

  /** Addresses of more than one platform are asked of each, and answered in the order they were given. */
  async cards(uris: string[]): ReturnType<PlatformClient['cards']> {
    const groups = new Map<PlatformClient, number[]>()
    uris.forEach((uri, at) => {
      const client = this.registry.forUri(uri).client
      groups.set(client, [...(groups.get(client) ?? []), at])
    })
    const cards = new Array<Awaited<ReturnType<PlatformClient['cards']>>[number]>(uris.length)
    await Promise.all(
      [...groups].map(async ([client, places]) => {
        const answer = await client.cards(places.map((at) => uris[at]!))
        places.forEach((at, index) => {
          cards[at] = answer[index]!
        })
      }),
    )
    return cards
  }

  async createSpace(
    input: Parameters<PlatformClient['createSpace']>[0],
  ): ReturnType<PlatformClient['createSpace']> {
    return this.current().createSpace(input)
  }

  async upload(
    spaceId: string,
    file: Parameters<PlatformClient['upload']>[1],
    bytes: Blob | ArrayBuffer,
  ): ReturnType<PlatformClient['upload']> {
    return this.registry.forSpace(spaceId).client.upload(spaceId, file, bytes)
  }

  async uploadDocImage(
    docUri: string,
    file: { name: string; type: string },
    bytes: Blob | ArrayBuffer,
  ): ReturnType<PlatformClient['uploadDocImage']> {
    const spaceId = spaceOf(docUri)
    if (!spaceId) throw new Error('A document image needs a document address')
    return this.registry.forSpace(spaceId).client.uploadDocImage(docUri, file, bytes)
  }

  fileUrl(spaceId: string, nodeId: string): string {
    return this.registry.forSpace(spaceId).client.fileUrl(spaceId, nodeId)
  }

  async fetchFile(spaceId: string, nodeId: string): ReturnType<PlatformClient['fetchFile']> {
    return this.registry.forSpace(spaceId).client.fetchFile(spaceId, nodeId)
  }

  async exportBundle(spaceId: string): ReturnType<PlatformClient['exportBundle']> {
    return this.registry.forSpace(spaceId).client.exportBundle(spaceId)
  }

  async importBundle(bytes: Blob | ArrayBuffer): ReturnType<PlatformClient['importBundle']> {
    return this.current().importBundle(bytes)
  }

  async importStatus(spaceId: string): ReturnType<PlatformClient['importStatus']> {
    return this.registry.forSpace(spaceId).client.importStatus(spaceId)
  }

  async importCommit(
    spaceId: string,
    accounts: Record<string, string>,
  ): ReturnType<PlatformClient['importCommit']> {
    return this.registry.forSpace(spaceId).client.importCommit(spaceId, accounts)
  }

  async importActivate(spaceId: string): ReturnType<PlatformClient['importActivate']> {
    return this.registry.forSpace(spaceId).client.importActivate(spaceId)
  }

  async importDiscard(spaceId: string): ReturnType<PlatformClient['importDiscard']> {
    return this.registry.forSpace(spaceId).client.importDiscard(spaceId)
  }

  async migration(spaceId: string): ReturnType<PlatformClient['migration']> {
    return this.registry.forSpace(spaceId).client.migration(spaceId)
  }

  async migrationComplete(
    spaceId: string,
    receipt: Record<string, unknown>,
  ): ReturnType<PlatformClient['migrationComplete']> {
    return this.registry.forSpace(spaceId).client.migrationComplete(spaceId, receipt)
  }

  async migrationCancel(spaceId: string): ReturnType<PlatformClient['migrationCancel']> {
    return this.registry.forSpace(spaceId).client.migrationCancel(spaceId)
  }

  async fetch(method: string, path: string, ask: Ask = {}): Promise<Response> {
    return this.of(path, ask).fetch(method, path, ask)
  }

  async call<T>(method: string, path: string, ask: Ask = {}): Promise<T> {
    return this.of(path, ask).call<T>(method, path, ask)
  }
}
