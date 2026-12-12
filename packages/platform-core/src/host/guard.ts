/**
 * The guard of a host that only its own client may reach, such as the one a
 * desktop application starts on its own machine.
 *
 * `127.0.0.1` is not a boundary. Any page the browser opens can ask for it by
 * name, and a name made to point there reaches it without the address showing
 * at all (DNS rebinding). So a request is answered only when it carries a
 * session token the application handed its own client, comes from the origin
 * of that client's pages, and names this port as its host. All three are
 * checked on every request, and none is checked anywhere else instead.
 *
 * An application whose client is served from another address — a host inside
 * another application, whose pages are not its own — names that address, and
 * its pages are then answered too, with the headers a page needs to read the
 * answer. The middleware here sends none of those: that application writes
 * its own listener on the pieces below.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AccountRecord } from '../account.js'
import { accessTokenClaims } from '../auth/localJwt.js'
import type { TokenVerifier } from '../auth/tokenAuth.js'
import { errorEnvelope, PlatformError } from '../errors.js'

/** A session token lives as long as a sitting at the application, and no longer. */
export const SESSION_TOKEN_TTL_MS = 12 * 60 * 60_000
/** How many session tokens are alive at once: one for each surface the application opened. */
export const SESSION_TOKENS_MAX = 16
/** What a session token is good for, as a bearer of the platform: everything of the platform's, as the account it was issued for. */
export const SESSION_TOKEN_SCOPE = 'platform:read platform:write'
/** The subprotocol a client of a loopback host offers beside the one that carries its token. */
export const PLATFORM_PROTOCOL = 'coworker-platform'
const TOKEN_PROTOCOL = 'bearer.'

/** The account a session token was issued for. */
export type SessionAccount = Pick<AccountRecord, 'account_id' | 'handle' | 'home_domain' | 'kind'>

interface Sitting {
  until: number
  /** The account the token was issued for, when it was issued for one. */
  account?: SessionAccount
}

/** The session tokens a desktop application handed out, and which are still alive. */
export class SessionTokens {
  private readonly alive = new Map<string, Sitting>()

  constructor(
    private readonly options: { max?: number; ttlMs?: number; now?: () => number } = {},
  ) {}

  /**
   * Gives out a token — for an account, when one is given, from which point
   * whoever presents it is that account to the platform. The oldest is
   * dropped when more are alive than the application keeps.
   */
  issue(account?: SessionAccount): { token: string; expires_at: string; expires_in: number } {
    const now = (this.options.now ?? Date.now)()
    const ttlMs = this.options.ttlMs ?? SESSION_TOKEN_TTL_MS
    const max = this.options.max ?? SESSION_TOKENS_MAX
    for (const [token, sitting] of this.alive) if (sitting.until <= now) this.alive.delete(token)
    while (this.alive.size >= max) this.alive.delete(this.alive.keys().next().value as string)
    let token = randomBytes(32).toString('base64url')
    while (this.alive.has(token)) token = randomBytes(32).toString('base64url')
    this.alive.set(token, { until: now + ttlMs, ...(account ? { account } : {}) })
    return {
      token,
      expires_at: new Date(now + ttlMs).toISOString(),
      expires_in: Math.floor(ttlMs / 1000),
    }
  }

  /** The tokens that are alive right now. */
  live(): ReadonlySet<string> {
    this.sweep()
    return new Set(this.alive.keys())
  }

  /** Whether a token is alive, compared in a time that does not say which byte was wrong. */
  admits(shown: string): boolean {
    return presented(shown, this.live())
  }

  /** The sitting a token opens: until when, and for which account when it was issued for one. */
  sittingOf(token: string): { until: number; account?: SessionAccount } | undefined {
    if (!this.admits(token)) return undefined
    const sitting = this.alive.get(token)
    return sitting ? { ...sitting } : undefined
  }

  /** Ends one token. The others the application holds keep working. */
  revoke(token: string): boolean {
    return this.alive.delete(token)
  }

  /** Ends every token, as when the application closes or the account changes. */
  clear(): void {
    this.alive.clear()
  }

  private sweep(): void {
    const now = (this.options.now ?? Date.now)()
    for (const [token, sitting] of this.alive) if (sitting.until <= now) this.alive.delete(token)
  }
}

/**
 * The platform's verifier of a host's session tokens, for the authenticator
 * every channel shares: a live token, issued for an account, is answered
 * with that account's claims, and so is a bearer on the HTTP surface and in
 * the first frame of a channel alike. One that has ended, or was issued for
 * nobody, lets nobody in.
 */
export function sessionVerifier(
  tokens: SessionTokens,
  options: { issuer: string; audience: string; scope?: string; now?: () => number },
): TokenVerifier {
  return {
    issuer: 'local',
    async verify(token) {
      const sitting = tokens.sittingOf(token)
      if (!sitting?.account) throw new PlatformError('unauthorized')
      const at = options.now?.() ?? Date.now()
      return accessTokenClaims({
        issuer: options.issuer,
        audience: options.audience,
        account: sitting.account,
        scope: options.scope ?? SESSION_TOKEN_SCOPE,
        issuedAt: new Date(at),
        ttlSeconds: Math.max(1, Math.ceil((sitting.until - at) / 1000)),
      })
    },
  }
}

/** The three things a request says of where it comes from. */
export interface RequestHead {
  host?: string
  origin?: string
  /** What a browser says of its own accord about who asked. A request the application makes itself says nothing. */
  fetchSite?: string
}

/** Where an HTTP request that arrived at this port says it comes from. */
export function headOf(request: IncomingMessage): RequestHead {
  const { host, origin, 'sec-fetch-site': fetchSite } = request.headers
  return {
    ...(host !== undefined ? { host } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(fetchSite !== undefined ? { fetchSite } : {}),
  }
}

export interface LoopbackGuardOptions {
  /** The session tokens that are alive. A request carries one as a bearer. */
  tokens: () => ReadonlySet<string>
  /** The origins the application's own pages are served from. */
  origins: () => ReadonlySet<string>
  /** The `Host` values this port answers to, such as `127.0.0.1:53112`. */
  hosts: () => ReadonlySet<string>
}

/**
 * Whether a request to this port is one the application's own client made:
 * it names this port as its host, and comes from the application's own pages
 * or from no page at all. A WebSocket handshake is asked this too, before any
 * token can be sent.
 */
export function fromOwnClient(
  head: RequestHead,
  options: Pick<LoopbackGuardOptions, 'origins' | 'hosts'>,
): boolean {
  const host = head.host?.toLowerCase()
  if (!host || !options.hosts().has(host)) return false
  // A page sends `Origin` with everything it asks for. `null` is a page too: one opened from a file or a frame.
  const origin = head.origin
  const own = origin !== undefined && options.origins().has(origin.toLowerCase())
  if (origin !== undefined && !own) return false
  // And a browser says what page asked. The application's own requests come from no page — or from
  // a page the host allowed by name, which is another application on this machine, and so same-site.
  const site = head.fetchSite
  return (
    site === undefined || site === 'same-origin' || site === 'none' || (site === 'same-site' && own)
  )
}

/** The first header value, when a header was given at all. */
export const firstHeader = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value

/** The token of an `Authorization` header, when it is a bearer. */
export const bearerOf = (value: string | string[] | undefined): string | undefined =>
  BEARER.exec(firstHeader(value)?.trim() ?? '')?.[1]

/**
 * The token a WebSocket handshake named in its subprotocols, when it named
 * one. A handshake cannot carry a header a page did not ask for, and a token
 * in its address would be written to every log that saw the address.
 */
export const tokenOfProtocols = (value: string | string[] | undefined): string | undefined => {
  const offered = (Array.isArray(value) ? value.join(', ') : (value ?? ''))
    .split(',')
    .map((protocol) => protocol.trim())
  const token = offered
    .find((protocol) => protocol.startsWith(TOKEN_PROTOCOL))
    ?.slice(TOKEN_PROTOCOL.length)
  return token && BEARER.exec(`Bearer ${token}`)?.[1]
}

/** Whether `origin` is the address of a page and nothing else — `scheme://host[:port]`, with no path — and not the `null` of a page that has no address. */
export const isOrigin = (origin: string): boolean => {
  if (origin.length > 256) return false
  try {
    const at = new URL(origin)
    return at.origin !== 'null' && at.origin === origin
  } catch {
    return false
  }
}

/** Answers a WebSocket handshake that was refused — `403`, and nothing else — then closes the socket once it has said so. */
export const refuseUpgrade = (socket: { end(data: string): unknown }): void => {
  socket.end(
    'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n',
  )
}

/**
 * A bearer as long as the authenticator reads one. A session token is short;
 * an access token the node's own authority signed for a paired partner is
 * longer than any session token, and is a bearer of the same surface.
 */
const BEARER = /^Bearer ([A-Za-z0-9._~-]{16,8192})$/

/** Whether a presented token is one of the live ones, compared in a time that does not say which byte was wrong. */
function presented(shown: string, live: ReadonlySet<string>): boolean {
  const bytes = Buffer.from(shown)
  let same = false
  for (const token of live) {
    const kept = Buffer.from(token)
    // A token of another length is not one of ours, and is not read as a match for that reason alone.
    same ||= kept.length === bytes.length && timingSafeEqual(kept, bytes)
  }
  return same
}

/** The guard, as middleware in front of everything the loopback host answers. */
export function loopbackGuard(options: LoopbackGuardOptions): MiddlewareHandler {
  return async (c, next) => {
    // Nothing the loopback host answers is kept by a browser, or read as a page.
    c.header('Cache-Control', 'no-store')
    c.header('Vary', 'Origin')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    // The request as it arrived, which says where it came from; the Web `Request` may not.
    const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming
    const head: RequestHead = incoming
      ? headOf(incoming)
      : {
          ...(c.req.header('host') ? { host: c.req.header('host') } : {}),
          ...(c.req.header('origin') ? { origin: c.req.header('origin') } : {}),
          ...(c.req.header('sec-fetch-site') ? { fetchSite: c.req.header('sec-fetch-site') } : {}),
        }
    // Every refusal from outside says the same thing, and says nothing about what was wrong with it.
    if (!fromOwnClient(head, options))
      return c.json(errorEnvelope(PlatformError.denied('origin')), 403 as ContentfulStatusCode)
    const match = BEARER.exec(c.req.header('authorization') ?? '')
    if (!match || !presented(match[1]!, options.tokens()))
      return c.json(errorEnvelope(new PlatformError('unauthorized')), 401 as ContentfulStatusCode)
    await next()
  }
}
