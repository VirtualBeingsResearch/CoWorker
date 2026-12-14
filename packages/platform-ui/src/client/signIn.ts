/*
 * How a page is somebody to the platform.
 *
 * A token is presented as `Authorization: Bearer …`, and where it comes from
 * is the one thing that differs between the two kinds of host:
 *
 *  - on a server with a public address, the page is the provider's own
 *    public client: it signs in with an authorization code and PKCE, and is
 *    given an access token and a refresh token that turns over;
 *  - on a desktop, there is no provider. The host's own client asks for a
 *    session token over its owner's channel, and hands it to the page.
 *
 * Nothing that lets anybody sign in is kept anywhere a page can read, except
 * the refresh token in the browser's own storage, which the provider gave
 * that browser and which turns over each time it is used.
 */
import { OAUTH, PlatformFailure, resourceOf } from './protocol.js'

export interface Bearer {
  /** Where the platform answers, with nothing after the host: `https://team-a.com`, or `http://127.0.0.1:<port>` on a desktop. */
  readonly origin: string
  readonly kind: 'web' | 'desktop'
  /** A token that has not run out, to present. */
  token(): Promise<string>
}

/** A session a desktop host handed out. `token` is asked again whenever the one given is close to running out. */
export const desktopBearer = (origin: string, token: () => Promise<string>): Bearer => ({
  origin,
  kind: 'desktop',
  token,
})

/** The least a page needs of the place it is at, so that a sign-in can be read without a window. */
export interface Where {
  readonly origin: string
  readonly pathname: string
  readonly search: string
  /** Goes to an address, leaving this page. */
  assign(url: string): void
  /** Takes the query off this page's address. */
  forgetQuery(): void
}

/** The least a page needs of somewhere to keep something. */
export interface Keep {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const KEPT = 'coworker.platform.session'
const PENDING = 'coworker.platform.signin'
/** What is asked of the provider: who the account is, a refresh token, and the platform's own two scopes. */
const SCOPES = 'openid profile offline_access platform:read platform:write'
/** A token is asked for again this long before it runs out. */
const SOON_MS = 60_000
/** When nothing says when a token runs out, it is read again after this long. */
const UNSAID_MS = 5 * 60_000

interface Kept {
  access_token: string
  refresh_token: string | null
  expires_at: number
}

interface Pending {
  verifier: string
  state: string
}

interface TokenAnswer {
  access_token: string
  refresh_token?: string
  expires_in?: number
}

const toBase64Url = (bytes: Uint8Array): string => {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const read = <T>(keep: Keep, key: string): T | undefined => {
  const text = keep.getItem(key)
  if (!text) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

const write = (keep: Keep, key: string, value: unknown): void =>
  keep.setItem(key, JSON.stringify(value))

/** Where the provider sends the browser back to: the page it left, with a slash after its directory and nothing more. */
export const redirectUriOf = (where: Pick<Where, 'origin' | 'pathname'>): string => {
  const page = where.pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '')
  // The page's own directory under the console's is `/platform-ui`; anywhere else it is the host's root.
  return `${where.origin}${page === '/platform-ui' || page.startsWith('/platform-ui/') ? '/platform-ui/' : '/'}`
}

/** When a token runs out, in seconds from now, read off the token itself. */
const lifeOf = (token: string, now: number): number => {
  const part = token.split('.')[1]
  if (!part) return UNSAID_MS / 1000
  try {
    const claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number }
    return typeof claims.exp === 'number' ? Math.max(1, claims.exp - now / 1000) : UNSAID_MS / 1000
  } catch {
    return UNSAID_MS / 1000
  }
}

export interface WebSignInOptions {
  where: Where
  keep: Keep
  pending: Keep
  /** The client the host was told about; the one the page says it is, in its own `<head>`. */
  clientId: string
  fetchImpl?: typeof fetch
  now?: () => number
  random?: (bytes: number) => Uint8Array
  digest?: (text: string) => Promise<Uint8Array>
  /**
   * Lets the pages of this browser take turns: `run` is started only when no
   * page holds `name`. The browser's own lock where it has one, and nothing
   * held where it has none.
   */
  lock?: <T>(name: string, run: () => Promise<T>) => Promise<T>
  /**
   * Where the provider sends the browser back to. The page's own address
   * where nothing is said: a session on another host is signed in to from
   * this page, and so comes back to it.
   */
  redirectUri?: string
  /**
   * What the session is kept under, and what a sign-in begun is kept under.
   * The one key of each where nothing is said — the session of the page's own
   * host; another host's under its own.
   */
  keepKey?: string
  pendingKey?: string
  /** What the pages of a browser take turns at for this session. */
  lockName?: string
  /**
   * What becomes of the page when the session has run out and cannot be
   * renewed. `leave`: the page goes to sign in, there being nothing else to
   * show — the session of the page's own host. `refuse`: the ask is refused
   * and the page stays where it is — a session beside others is signed in
   * again by the person, and the others are not disturbed.
   */
  runOut?: 'leave' | 'refuse'
}

/** What the pages of a browser take turns at: spending a refresh token. */
const RENEW_LOCK = 'coworker.platform.renew'

/** The browser's own lock, which every page of this browser shares. */
async function browserLock<T>(name: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return run()
  // Held for as long as what was started under it has not ended: the browser
  // waits on what `run` returns before it lets the next page in.
  let held: Promise<T> | undefined
  await locks.request(name, () => (held = run()))
  return held ?? run()
}

/**
 * The page of a server, signing in as the provider's own client. The flow is
 * the browser's: the page leaves for the provider and comes back with a code
 * in its address, which is read once and forgotten.
 *
 * A session that runs out is renewed, and is renewed once however many asks
 * arrive together and however many pages of the browser ask: a refresh token
 * turns over when it is spent, and one spent twice takes the whole session
 * back.
 */
export class WebSignIn implements Bearer {
  readonly origin: string
  readonly kind = 'web' as const
  readonly redirectUri: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly random: (bytes: number) => Uint8Array
  private readonly digest: (text: string) => Promise<Uint8Array>
  private readonly lock: NonNullable<WebSignInOptions['lock']>
  private readonly keptKey: string
  private readonly pendingKey: string
  private kept?: Kept
  /** The renewal that is going on, for every ask that comes while it does. */
  private renewing?: Promise<string>

  constructor(private readonly options: WebSignInOptions) {
    this.origin = options.where.origin
    this.redirectUri = options.redirectUri ?? redirectUriOf(options.where)
    // Another host's session is kept under its own key, beside the page's own.
    this.keptKey = options.keepKey ?? KEPT
    this.pendingKey = options.pendingKey ?? PENDING
    // Sent as the page's own and not as a method of this sign-in: a browser's
    // `fetch` is refused ("Illegal invocation") when it is asked by anything
    // but the page itself, and no token would ever be asked for.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? Date.now
    this.random = options.random ?? ((bytes) => crypto.getRandomValues(new Uint8Array(bytes)))
    this.digest =
      options.digest ??
      (async (text) =>
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
    this.lock = options.lock ?? browserLock
  }

  /** Whether a sign-in was begun for this session and not come back from: the page left for the provider, and has not returned. */
  pending(): boolean {
    return read<Pending>(this.options.pending, this.pendingKey) !== undefined
  }

  /**
   * Reads the answer the provider left in this page's address. Said true when
   * a session was made; the query is taken off the address either way, so
   * that a code is not left in a history entry to be read twice.
   */
  async resume(): Promise<boolean> {
    const { where, pending } = this.options
    const query = new URLSearchParams(where.search)
    const code = query.get('code')
    const state = query.get('state')
    if (!code && !query.get('error')) return false
    const begun = read<Pending>(pending, this.pendingKey)
    pending.removeItem(this.pendingKey)
    where.forgetQuery()
    // A code that is not this page's — not the one it left for — is nobody's.
    if (!code || !begun || !state || state !== begun.state) return false
    this.kept = this.keptOf(
      await this.tokens({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
        client_id: this.options.clientId,
        code_verifier: begun.verifier,
      }),
    )
    return true
  }

  /** Leaves for the provider, to come back signed in. Nothing is left for this page to do meanwhile. */
  async begin(prompt: 'consent' | 'login' = 'consent'): Promise<void> {
    const { where, pending } = this.options
    const verifier = toBase64Url(this.random(32))
    const state = toBase64Url(this.random(16))
    write(pending, this.pendingKey, { verifier, state } satisfies Pending)
    const url = new URL(`${OAUTH}/authorize`, this.origin)
    // A refresh token is given for a consent that was asked for; what this host's own client asks for is granted without a page.
    url.search = new URLSearchParams({
      client_id: this.options.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      scope: SCOPES,
      state,
      code_challenge: toBase64Url(await this.digest(verifier)),
      code_challenge_method: 'S256',
      resource: resourceOf(this.origin),
      prompt: prompt === 'login' ? 'login consent' : prompt,
    }).toString()
    where.assign(url.toString())
  }

  /** Signs out: the refresh token is taken back, and what was kept is dropped. */
  async signOut(): Promise<void> {
    const kept = this.kept ?? read<Kept>(this.options.keep, this.keptKey)
    this.kept = undefined
    this.options.keep.removeItem(this.keptKey)
    if (!kept?.refresh_token) return
    await this.fetchImpl(new URL(`${OAUTH}/revoke`, this.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: kept.refresh_token,
        client_id: this.options.clientId,
      }).toString(),
    }).catch(() => undefined)
  }

  async token(): Promise<string> {
    const kept = (this.kept ??= read<Kept>(this.options.keep, this.keptKey))
    if (kept && kept.expires_at > this.now() + SOON_MS) return kept.access_token
    // Every ask that comes while the session is being renewed waits on that
    // one renewal: a refresh token spent a second time ends the session.
    this.renewing ??= this.renew().finally(() => {
      this.renewing = undefined
    })
    return this.renewing
  }

  /**
   * Renews the session — once for this page, and once among the pages of this
   * browser. What is kept is read again first: another page may have turned
   * the token over while this one waited for its turn, and what this page
   * read before is then spent already. Where there is nothing to renew with,
   * the page leaves to sign in.
   */
  private async renew(): Promise<string> {
    const kept = await this.lock(
      this.options.lockName ?? RENEW_LOCK,
      async (): Promise<Kept | null> => {
        const stored = read<Kept>(this.options.keep, this.keptKey) ?? this.kept
        if (stored && stored.expires_at > this.now() + SOON_MS) {
          this.kept = stored
          return stored
        }
        if (!stored?.refresh_token) return null
        try {
          const answer = await this.tokens({
            grant_type: 'refresh_token',
            refresh_token: stored.refresh_token,
            client_id: this.options.clientId,
            resource: resourceOf(this.origin),
          })
          // A refresh token turns over; when none came back, the one spent still stands until it does not.
          this.kept = this.keptOf(answer, answer.refresh_token ?? stored.refresh_token)
          return this.kept
        } catch (error) {
          // A token that was turned over, or withdrawn, is not tried again; anything else may pass in a moment.
          if (
            !(error instanceof PlatformFailure) ||
            (error.kind !== 'auth' && error.kind !== 'invalid')
          )
            throw error
          this.kept = undefined
          this.options.keep.removeItem(this.keptKey)
          return null
        }
      },
    )
    if (kept) return kept.access_token
    // A session beside others is not signed in again behind the person's back: the others go on, and this one waits.
    if (this.options.runOut === 'refuse')
      throw new PlatformFailure(401, 'session_run_out', 'session_run_out')
    await this.begin()
    // The page is leaving to sign in; what it shows meanwhile is not an error.
    throw new PlatformFailure(401, 'sign_in_begun', 'sign_in_begun')
  }

  private keptOf(
    answer: TokenAnswer,
    refresh_token: string | null = answer.refresh_token ?? null,
  ): Kept {
    const access_token = answer.access_token
    const kept: Kept = {
      access_token,
      refresh_token,
      expires_at: this.now() + (answer.expires_in ?? lifeOf(access_token, this.now())) * 1000,
    }
    write(this.options.keep, this.keptKey, kept)
    return kept
  }

  /** Asks the provider's token endpoint, as a public client does: with no secret, and from the browser. */
  private async tokens(form: Record<string, string>): Promise<TokenAnswer> {
    const response = await this.fetchImpl(new URL(`${OAUTH}/token`, this.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    const access_token = body['access_token']
    if (!response.ok || typeof access_token !== 'string')
      throw new PlatformFailure(
        response.status,
        typeof body['error'] === 'string' ? body['error'] : 'token_refused',
        typeof body['error_description'] === 'string' ? body['error_description'] : 'token_refused',
      )
    return {
      access_token,
      ...(typeof body['refresh_token'] === 'string'
        ? { refresh_token: body['refresh_token'] }
        : {}),
      ...(typeof body['expires_in'] === 'number' ? { expires_in: body['expires_in'] } : {}),
    }
  }
}
