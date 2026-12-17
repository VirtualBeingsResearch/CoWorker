/**
 * A browser signing in to a host, as its client does: an authorization code
 * with PKCE, the provider's pages followed with the cookies they set, and the
 * form that opens the first account.
 */
import * as client from 'openid-client'
import { CookieJar, atInteraction, walk } from './browser.js'

/** A client of the host's own, as a host tells its provider about it. */
export interface WebClient {
  client_id: string
  /** Where the provider sends the browser back to. */
  redirect_uri: string
}

/** The standalone server's client, which lives at the root of its address. */
export const WEB_CLIENT: WebClient = { client_id: 'platform-web', redirect_uri: '/' }
const SCOPES = 'openid profile email offline_access platform:read platform:write'

export interface SignedIn {
  access_token: string
  refresh_token: string | undefined
  account_id: string
}

/** A JSON answer as a test reads it. */
export async function read(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

/** Asks the platform's API something. */
export async function api(
  origin: string,
  method: string,
  route: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const response = await fetch(`${origin}/platform/v1${route}`, {
    method,
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  return { status: response.status, headers: response.headers, body: await read(response) }
}

/** Asks the API who a token is for. */
export const whoIs = (origin: string, token: string) => api(origin, 'GET', '/me', { token })

/** Where a form on a sign-in page sent the browser back to. */
export interface Sent {
  /** The address the browser is at now: the client's own when the sign-in went through, the host's page when it was refused. */
  at: URL
  /** The answer of the host's page the browser is at, when it is on one. */
  status: number
  text(): Promise<string>
}

/** A sign-in begun, and left at the page the provider sent the browser to. */
export interface SignIn {
  page: URL
  /** Sends a form from that page, and follows where it sends the browser. */
  submit(route: string, fields: Record<string, string>): Promise<Sent>
  /** Ends the sign-in, once the browser has reached the client's own address. */
  finish(sent: Sent): Promise<SignedIn>
}

export async function begin(origin: string, web: WebClient = WEB_CLIENT): Promise<SignIn> {
  const jar = new CookieJar()
  const clientAt = new URL(web.redirect_uri, origin)
  const config = await client.discovery(new URL(origin), web.client_id, undefined, client.None(), {
    execute: [client.allowInsecureRequests],
  })
  if (clientAt.origin !== origin) {
    config[client.customFetch] = async (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set('Origin', clientAt.origin)
      const response = await fetch(url, { ...init, headers } as unknown as RequestInit)
      const allowed = response.headers.get('access-control-allow-origin')
      if (allowed !== clientAt.origin && allowed !== '*')
        throw new Error('The provider did not allow the browser origin')
      return response
    }
  }
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const authorize = client.buildAuthorizationUrl(config, {
    redirect_uri: clientAt.href,
    scope: SCOPES,
    state,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: `${origin}/platform/v1`,
    prompt: 'consent',
  })
  // Up to the page the provider sends the browser to, and no further on its own.
  const page = (await walk(authorize, jar, { at: atInteraction })).url

  // Stop where the provider returns to the client, on this host or another.
  const isClient = (at: URL): boolean =>
    at.origin === clientAt.origin && at.pathname === clientAt.pathname
  /** Follows redirects one by one, and stops where the client's own address begins. */
  const follow = async (first: Response, from: URL): Promise<{ answer: Response; at: URL }> => {
    let answer = first
    let at = from
    for (let hops = 0; hops < 12; hops += 1) {
      const location = answer.headers.get('location')
      if (!location) return { answer, at }
      at = new URL(location, at)
      // Nothing is asked of the client's own address: a browser would be there, and the test is not.
      if (isClient(at)) return { answer, at }
      const cookie = jar.header(at)
      answer = await fetch(at, { redirect: 'manual', headers: cookie ? { cookie } : {} })
      jar.take(answer, at)
    }
    throw new Error('More than 12 redirects')
  }

  return {
    page,
    submit: async (route, fields) => {
      const cookie = jar.header(page)
      const sent = await fetch(new URL(`${page.pathname}/${route}`, page), {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin,
          ...(cookie ? { cookie } : {}),
        },
        body: new URLSearchParams(fields),
      })
      jar.take(sent, page)
      const followed = await follow(sent, page)
      return {
        at: followed.at,
        status: followed.answer.status,
        text: () => followed.answer.text(),
      }
    },
    finish: async (sent) => {
      if (!isClient(sent.at) || !sent.at.searchParams.has('code'))
        throw new Error(
          `The sign-in was not finished: the browser is at ${sent.at.pathname}${sent.at.search}`,
        )
      const tokens = await client.authorizationCodeGrant(config, sent.at, {
        pkceCodeVerifier: verifier,
        expectedState: state,
      })
      const me = await whoIs(origin, tokens.access_token)
      const account = me.body['account'] as Record<string, unknown> | undefined
      return {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        account_id: String(account?.['account_id']),
      }
    },
  }
}

/** Opens the first account with the bootstrap token, and is signed in as it. */
export async function openAccount(
  origin: string,
  form: Record<string, string>,
  web: WebClient = WEB_CLIENT,
): Promise<SignedIn> {
  const signingIn = await begin(origin, web)
  const sent = await signingIn.submit('bootstrap', form)
  if (!sent.at.searchParams.has('code')) {
    const why = sent.at.searchParams.get('error')
    throw new Error(
      `The bootstrap was refused${why ? ` (${why})` : ''}: ${(await sent.text()).replace(/\s+/g, ' ').slice(0, 200)}`,
    )
  }
  return signingIn.finish(sent)
}
