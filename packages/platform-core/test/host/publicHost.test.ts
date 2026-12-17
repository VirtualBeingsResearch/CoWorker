/**
 * A host with a public address, whole: the platform, its own OIDC provider
 * and the pages a browser signs in on, answering on one port — and what a
 * browser, a client of the host, and an outside provider's answer can and
 * cannot do there.
 *
 * The outside provider is a fixture on this machine, reached by the name on
 * its certificate. It signs whatever it is asked to; what matters here is
 * what the host makes of the answer.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as client from 'openid-client'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import { deriveSealingKey, sealSecret } from '../../src/auth/keyRing.js'
import { OIDC_ROUTES } from '../../src/auth/oidc/index.js'
import type { OauthProviderRecord, SafeOutboundPolicy } from '../../src/auth/oauth-client.js'
import { openPublicPlatform, type PublicPlatform } from '../../src/host/index.js'
import type { PlatformStore } from '../../src/storage/index.js'
import { firstSpace } from '../modules/harness.js'
import { CookieJar, atInteraction, walk, type Walk, type WalkOptions } from './browser.js'
import { NICK, NODE, SPACE, listOf } from './harness.js'

const REDIRECT = 'http://127.0.0.1:4000/callback'
const SCOPES = 'openid profile offline_access platform:read platform:write'
const TOKEN = 'a bootstrap secret of at least thirty-two characters'
const SEALING = deriveSealingKey('public-host-test-sealing-secret-0123456789abcdef')
const tls = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/tls')
/** The outside provider's name resolves to this machine, and the host is told it may reach it there. */
const OUTBOUND: SafeOutboundPolicy = {
  lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  allowedHosts: ['idp.example.test'],
  ca: readFileSync(path.join(tls, 'ca-cert.pem')),
}
const SLUG = 'fixture'
const SECRET = 'the client secret the host keeps sealed'

const recordOf = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('not an object')
  return value as Record<string, unknown>
}

/** A browser: it keeps cookies, and follows redirects one at a time. */
class Session {
  readonly jar = new CookieJar()

  constructor(
    readonly origin: string,
    /** The language this browser asks for on every page. */
    readonly language?: string,
  ) {}

  private headers(to: URL, extra: Record<string, string> = {}): Record<string, string> {
    const cookie = this.jar.header(to)
    return {
      ...(this.language ? { 'accept-language': this.language } : {}),
      ...(cookie ? { cookie } : {}),
      ...extra,
    }
  }

  /** Asks for an address, without following where it points. */
  get(url: URL, extra: Record<string, string> = {}): Promise<Response> {
    return fetch(url, { redirect: 'manual', headers: this.headers(url, extra) }).then(
      (response) => {
        this.jar.take(response, url)
        return response
      },
    )
  }

  /** Sends a form from a page of the host, as the page's own form would. */
  post(
    url: URL,
    fields: Record<string, string>,
    extra: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: this.headers(url, {
        'content-type': 'application/x-www-form-urlencoded',
        origin: this.origin,
        ...extra,
      }),
      body: new URLSearchParams(fields),
    }).then((response) => {
      this.jar.take(response, url)
      return response
    })
  }

  /** Follows a redirect on, until the walk's own `at` or `before` says where to stop. */
  follow(response: Response, from: URL, options: WalkOptions = {}): Promise<Walk> {
    const location = response.headers.get('location')
    if (!location)
      return Promise.reject(
        new Error(`Expected a redirect from ${from.pathname}, got ${response.status}`),
      )
    const headers = new Headers(options.headers)
    if (this.language && !headers.has('accept-language'))
      headers.set('accept-language', this.language)
    return walk(new URL(location, from), this.jar, { ...options, headers })
  }
}

const atClient = (url: URL): boolean => url.origin === new URL(REDIRECT).origin

interface PublicHarness {
  platform: PublicPlatform
  store: PlatformStore
  origin: string
  /** Every failure the host did not raise itself. */
  failures: unknown[]
  close(): Promise<void>
}

/** A standalone host as a test starts it: on a port of its own, over a real store. */
async function openPublic(
  options: {
    bootstrap?: boolean
    signup?: 'open' | 'closed'
    firstParty?: string[]
    provider?: OauthProviderRecord
  } = {},
): Promise<PublicHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-public-'))
  const store = await openSqliteStore({
    path: path.join(dir, 'platform.db'),
    blobDir: path.join(dir, 'blobs'),
  })
  const space = firstSpace()
  const server: Server = createServer()
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const failures: unknown[] = []
  const platform = await openPublicPlatform({
    store,
    spaces: { space: (spaceId) => Promise.resolve(spaceId === SPACE ? space : undefined) },
    kind: 'standalone',
    blob: 'local',
    origin,
    hostDomain: 'platform.test',
    homePlatformNodeId: NODE,
    sealingKey: SEALING,
    webClient: { client_id: 'web', redirect_uris: [REDIRECT] },
    signup: options.signup ?? 'open',
    ...(options.bootstrap ? { bootstrapToken: TOKEN } : {}),
    ...(options.firstParty ? { firstParty: options.firstParty } : {}),
    outbound: OUTBOUND,
    listSpaces: async () => [space],
    onError: (error) => void failures.push(error),
  })
  if (options.provider) await store.repos.oauthProviders.put(options.provider)
  server.addListener('request', platform.handle)
  platform.host.attach(server)
  return {
    platform,
    store,
    origin,
    failures,
    close: async () => {
      platform.host.close()
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
      await platform.close()
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

type Tokens = client.TokenEndpointResponse & client.TokenEndpointResponseHelpers

interface SignIn {
  readonly session: Session
  /** The page the browser is asked to sign in on. */
  readonly page: Walk
  /** Follows a redirect on to the client's address, and exchanges what it brings back. */
  complete(response: Response): Promise<{ tokens: Tokens; end: URL; refused: string | null }>
  /** What the platform answers to a token. */
  me(token: string): Promise<Record<string, unknown>>
}

/** Starts a sign-in the way the web client does, and stops where the browser is asked to sign in. */
async function begin(h: PublicHarness, headers: Record<string, string> = {}): Promise<SignIn> {
  const session = new Session(h.origin, new Headers(headers).get('accept-language') ?? undefined)
  const config = await client.discovery(new URL(h.origin), 'web', undefined, client.None(), {
    execute: [client.allowInsecureRequests],
  })
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const authorize = client.buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT,
    scope: SCOPES,
    state,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    resource: `${h.origin}/platform/v1`,
    prompt: 'consent',
  })
  const page = await walk(authorize, session.jar, { headers, at: atInteraction })
  return {
    session,
    page,
    complete: async (response) => {
      const end = await session.follow(response, page.url, { before: atClient })
      // A refusal reaches the client as the provider's own error, not as a token.
      // A refusal reaches the client as the provider's own error, not as a token.
      if (end.url.searchParams.has('error'))
        return {
          tokens: undefined as never,
          end: end.url,
          refused: end.url.searchParams.get('error'),
        }
      const tokens = await client.authorizationCodeGrant(config, end.url, {
        pkceCodeVerifier: verifier,
        expectedState: state,
      })
      return { tokens, end: end.url, refused: null }
    },
    me: async (token) =>
      recordOf(
        await (
          await fetch(`${h.origin}/platform/v1/me`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).json(),
      ),
  }
}

/** Presents a refresh token at the token endpoint, as a client that stored one would. */
const refreshWith = (h: PublicHarness, refresh_token: string) =>
  fetch(`${h.origin}${OIDC_ROUTES.token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token, client_id: 'web' }),
  })

/** The form that opens the first account, with whatever token is given. */
const bootstrapForm = (token = TOKEN, handle = 'nick'): Record<string, string> => ({
  handle,
  display_name: handle === 'nick' ? 'Nick' : handle,
  kind: 'human',
  token,
})

/** An outside identity provider on this machine: discovery, keys, and a token endpoint that asks nothing of the client. */
async function startIdentityProvider(): Promise<{
  issuer: string
  /** Every token request the provider was asked, as the client made it. */
  exchanges: URLSearchParams[]
  /** The provider's side of a sign-in: it agrees, and sends the browser back with a code for that login. */
  agree(authorize: URL, profile: Record<string, unknown>): URL
  close(): Promise<void>
}> {
  const pair = await generateKeyPair('EdDSA', { extractable: true })
  const jwk = await exportJWK(pair.publicKey)
  const kid = 'idp-ed25519-1'
  const codes = new Map<string, { nonce: string; profile: Record<string, unknown> }>()
  const exchanges: URLSearchParams[] = []
  let issuer = ''
  const reply = (response: ServerResponse, status: number, document: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(document))
  }
  const server: HttpsServer = createHttpsServer(
    {
      key: readFileSync(path.join(tls, 'server-key.pem')),
      cert: readFileSync(path.join(tls, 'server-cert.pem')),
    },
    (request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'https://idp.example.test')
      if (pathname === '/.well-known/openid-configuration')
        return void reply(response, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['EdDSA'],
        })
      if (pathname === '/jwks')
        return void reply(response, 200, { keys: [{ ...jwk, kid, use: 'sig' }] })
      if (pathname === '/token' && request.method === 'POST') {
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk: string) => (body += chunk))
        request.on('end', () => {
          void (async () => {
            const form = new URLSearchParams(body)
            exchanges.push(form)
            const code = form.get('code') ?? ''
            const issued = codes.get(code)
            // A code is exchanged once.
            codes.delete(code)
            if (!issued) return reply(response, 400, { error: 'invalid_grant' })
            const id_token = await new SignJWT({ ...issued.profile, nonce: issued.nonce })
              .setProtectedHeader({ alg: 'EdDSA', kid })
              .setIssuer(issuer)
              .setAudience(form.get('client_id') ?? '')
              .setIssuedAt()
              .setExpirationTime('10m')
              .sign(pair.privateKey)
            reply(response, 200, {
              access_token: 'opaque',
              token_type: 'Bearer',
              expires_in: 3600,
              id_token,
            })
          })().catch((error: unknown) => reply(response, 500, { error: String(error) }))
        })
        return
      }
      response.writeHead(404)
      response.end()
    },
  )
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  issuer = `https://idp.example.test:${(server.address() as AddressInfo).port}`
  return {
    issuer,
    exchanges,
    agree: (authorize, profile) => {
      const code = randomBytes(12).toString('base64url')
      codes.set(code, { nonce: authorize.searchParams.get('nonce') ?? '', profile })
      const back = new URL(authorize.searchParams.get('redirect_uri') ?? '')
      back.searchParams.set('code', code)
      back.searchParams.set('state', authorize.searchParams.get('state') ?? '')
      return back
    },
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}

const ALICE = {
  sub: 'auth0|alice',
  email: 'alice@example.test',
  email_verified: true,
  preferred_username: 'Alice Example',
  name: 'Alice',
}

type IdentityProvider = Awaited<ReturnType<typeof startIdentityProvider>>

const BOB = {
  sub: 'auth0|bob',
  email: 'bob@example.test',
  email_verified: true,
  preferred_username: 'bob',
  name: 'Bob',
}

/** The provider record of the fixture, as an administrator configures one. */
const providerOf = (idp: IdentityProvider): OauthProviderRecord => ({
  provider_id: 'op_fixture',
  slug: SLUG,
  display_name: 'The fixture',
  kind: 'oidc',
  issuer_url: idp.issuer,
  client_id: 'coworker-test',
  client_secret_enc: sealSecret(SECRET, SEALING),
  scopes: 'openid profile email',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
})

/** Leaves for the provider as `profile`, and comes back: what the host answered the browser on its return. */
async function comeBack(h: PublicHarness, idp: IdentityProvider, profile: Record<string, unknown>) {
  const signIn = await begin(h)
  const page = signIn.page.url.pathname
  const out = await signIn.session.get(new URL(`${page}/signin/${SLUG}`, h.origin))
  const authorize = new URL(out.headers.get('location') ?? 'about:blank')
  const back = idp.agree(authorize, profile)
  let returned = await signIn.session.get(back)
  if (
    returned.status === 302 &&
    returned.headers.get('location')?.includes(`/signin/${SLUG}/callback`)
  ) {
    returned = await signIn.session.get(new URL(returned.headers.get('location')!, h.origin))
  }
  return { signIn, page, out, authorize, back, returned }
}

/** Signs the first account in as far as the provider asking whether it agrees to a client. */
async function askedToConsent(h: PublicHarness) {
  const signIn = await begin(h, { 'accept-language': 'en' })
  const opened = await signIn.session.post(
    new URL(`${signIn.page.url.pathname}/bootstrap`, h.origin),
    bootstrapForm(),
  )
  return {
    signIn,
    asking: await signIn.session.follow(opened, signIn.page.url, { at: atInteraction }),
  }
}

describe('a host with a public address', () => {
  describe('on a port of its own', () => {
    let h: PublicHarness
    beforeAll(async () => {
      h = await openPublic({ bootstrap: true })
    })
    afterAll(async () => {
      await h.close()
    })

    it('publishes its discovery document and keys, and answers the platform on the same port', async () => {
      const discovery = recordOf(await (await fetch(`${h.origin}${OIDC_ROUTES.discovery}`)).json())
      expect(discovery).toMatchObject({
        issuer: h.origin,
        authorization_endpoint: `${h.origin}/oauth/authorize`,
        token_endpoint: `${h.origin}/oauth/token`,
        jwks_uri: `${h.origin}${OIDC_ROUTES.jwks}`,
        id_token_signing_alg_values_supported: ['EdDSA'],
      })
      const jwks = recordOf(await (await fetch(`${h.origin}${OIDC_ROUTES.jwks}`)).json())
      expect(listOf(jwks['keys'])[0]).toMatchObject({
        kty: 'OKP',
        crv: 'Ed25519',
        alg: 'EdDSA',
        use: 'sig',
      })
      // Only the public halves are published.
      expect(JSON.stringify(jwks)).not.toContain('"d"')

      const health = await fetch(`${h.origin}/platform/health`)
      expect([health.status, await health.json()]).toEqual([
        200,
        { status: 'ok', storage: { dialect: 'sqlite' } },
      ])
      const anonymous = await fetch(`${h.origin}/platform/v1/me`)
      expect([anonymous.status, await anonymous.json()]).toEqual([
        401,
        { error: { code: 'unauthorized', message: expect.any(String) } },
      ])
      // It says what it is before anything is asked of the one asking.
      const capabilities = recordOf(
        recordOf(await (await fetch(`${h.origin}/platform/v1/host/capabilities`)).json())[
          'capabilities'
        ],
      )
      expect(capabilities).toMatchObject({
        kind: 'standalone',
        oauth_issuer: h.origin,
        external_login: true,
        public_webhooks: true,
      })
    })

    it('answers its sign-in page in the language asked for, and says when there is no way in', async () => {
      const bare = await openPublic()
      try {
        const english = await begin(bare, { 'accept-language': 'en-GB,en;q=0.8' })
        const html = await english.page.text()
        expect(english.page.response.status).toBe(200)
        expect(html).toContain('<html lang="en">')
        expect(html).toContain('Sign in')
        expect(html).toContain('This host has not been initialized yet')
        // With no way in, nothing is offered.
        expect(html).not.toContain('<form')
        // And nothing on the page is kept, or framed, or loads anything from anywhere.
        const headers = english.page.response.headers
        expect(headers.get('cache-control')).toBe('no-store')
        expect(headers.get('content-security-policy')).toContain("default-src 'none'")
        expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
        expect(headers.get('referrer-policy')).toBe('same-origin')

        const chinese = await begin(bare, { 'accept-language': 'zh-CN' })
        expect(await chinese.page.text()).toContain('登录')
      } finally {
        await bare.close()
      }
    })

    it('TC-AUTH-01: opens the first account with the bootstrap secret, and signs it in with PKCE', async () => {
      const signIn = await begin(h, { 'accept-language': 'en' })
      const page = signIn.page.url.pathname
      expect(await signIn.page.text()).toContain('bootstrap token')
      expect(signIn.page.response.headers.get('content-security-policy')).toContain(
        `form-action 'self' ${new URL(REDIRECT).origin};`,
      )

      // A token that is not the host's opens nothing.
      const wrong = await signIn.session.post(
        new URL(`${page}/bootstrap`, h.origin),
        bootstrapForm(`${TOKEN.slice(0, -1)}x`),
      )
      expect([wrong.status, wrong.headers.get('location')]).toEqual([
        303,
        `${page}?error=bootstrap_refused`,
      ])
      // The refusal is said on the page, without saying which part was wrong.
      const said = await signIn.session.get(
        new URL(wrong.headers.get('location') ?? '', h.origin),
        {
          'accept-language': 'en',
        },
      )
      expect(await said.text()).toContain('The bootstrap token is not the one this host was given')

      // A page of another site cannot post this form, with the right token or without.
      const foreign = await signIn.session.post(
        new URL(`${page}/bootstrap`, h.origin),
        bootstrapForm(),
        { origin: 'https://evil.example.test' },
      )
      expect(foreign.status).toBe(403)
      expect(await h.platform.accounts.countAccounts()).toBe(0)

      const opened = await signIn.session.post(
        new URL(`${page}/bootstrap`, h.origin),
        bootstrapForm(),
      )
      // The provider takes the browser back to the authorization itself, as a redirect it may repeat.
      expect([opened.status, opened.headers.get('location')]).toEqual([
        303,
        expect.stringContaining('/oauth/authorize'),
      ])
      const { tokens, refused } = await signIn.complete(opened)
      expect(refused).toBeNull()
      const me = await signIn.me(tokens.access_token)
      expect(recordOf(me['account'])).toMatchObject({
        handle: 'nick',
        display_name: 'Nick',
        kind: 'human',
        home_domain: 'platform.test',
        home_platform_node_id: NODE,
      })
      expect(tokens.refresh_token).toBeTruthy()
      // What was done is written once: the account was opened, and then signed in.
      const audit = await h.store.repos.audit.list('')
      expect(audit.map(({ action }) => action).sort()).toEqual(['account.open', 'account.signin'])
      expect(
        audit.every(({ actor_id }) => actor_id === recordOf(me['account'])['account_id']),
      ).toBe(true)

      // The secret opened a host that had nobody. It opens nothing more.
      const next = await begin(h)
      const second = await next.session.post(
        new URL(`${next.page.url.pathname}/bootstrap`, h.origin),
        bootstrapForm(TOKEN, 'second'),
      )
      expect(second.headers.get('location')).toContain('error=bootstrap_refused')
      expect(await h.platform.accounts.countAccounts()).toBe(1)

      // A refresh token rotates, and one that is used again ends its whole family.
      const rotated = await refreshWith(h, tokens.refresh_token!)
      expect(rotated.status).toBe(200)
      const replay = await refreshWith(h, tokens.refresh_token!)
      expect([replay.status, await replay.json()]).toMatchObject([
        401,
        { error: 'invalid_grant', code: 'auth_token_family_revoked' },
      ])
      expect(h.failures).toEqual([])
    })

    it('refuses a sign-in page that was opened for another sign-in', async () => {
      const signIn = await begin(h)
      // This browser's cookie is for one interaction, and it asks for another's page.
      const elsewhere = new URL(`${OIDC_ROUTES.interaction}/not-this-one`, h.origin)
      const page = await signIn.session.get(elsewhere, { 'accept-language': 'en' })
      // The provider's cookie is scoped to the page it was set for: another's page is nobody's.
      expect([page.status, await page.text()]).toEqual([
        400,
        expect.stringContaining('has already been finished or has run out'),
      ])
      // And one's own cookie, presented on another's page, does not open that one either.
      const own = signIn.session.jar.header(signIn.page.url)
      const forged = await signIn.session.get(elsewhere, {
        'accept-language': 'en',
        cookie: own ?? '',
      })
      expect([forged.status, await forged.text()]).toEqual([
        400,
        expect.stringContaining('was not started from this page'),
      ])
      // Nor can it post a form for that one, with the secret that opens accounts.
      const posted = await signIn.session.post(
        new URL(`${elsewhere.pathname}/bootstrap`, h.origin),
        bootstrapForm(),
      )
      expect(posted.status).toBe(400)
      expect(await h.platform.accounts.countAccounts()).toBe(1)
    })
  })

  describe('signing in with an outside provider', () => {
    let idp: IdentityProvider
    let h: PublicHarness
    beforeAll(async () => {
      idp = await startIdentityProvider()
      h = await openPublic({ provider: providerOf(idp) })
    })
    afterAll(async () => {
      await h.close()
      await idp.close()
    })

    it('refuses a callback whose state it never issued, before asking the provider anything', async () => {
      const signIn = await begin(h)
      const page = signIn.page.url.pathname
      const forged = await signIn.session.get(
        new URL(`${page}/signin/${SLUG}/callback?code=anything&state=forged`, h.origin),
      )
      expect(forged.status).toBe(303)
      expect(forged.headers.get('location')).toContain('error=unknown_state')
      expect(idp.exchanges).toEqual([])
      expect(await h.platform.accounts.countAccounts()).toBe(0)
    })

    it('opens an account for a login nobody has registered', async () => {
      const { signIn, out, authorize, back, returned } = await comeBack(h, idp, ALICE)
      expect(await signIn.page.text()).toContain(`signin/${SLUG}`)

      // Out to the provider, with a state, a nonce and a PKCE challenge of this host's own.
      expect(out.status).toBe(302)
      expect([authorize.origin, authorize.pathname]).toEqual([idp.issuer, '/authorize'])
      expect(authorize.searchParams.get('redirect_uri')).toBe(
        `${h.origin}${OIDC_ROUTES.interaction}/signin/${SLUG}/callback`,
      )
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
      expect(authorize.searchParams.get('scope')?.split(' ').sort()).toEqual([
        'email',
        'openid',
        'profile',
      ])
      for (const own of ['state', 'nonce', 'code_challenge'])
        expect(authorize.searchParams.get(own), own).toMatch(/^[\w-]{43}$/)

      // The provider agrees, and the browser comes back.
      expect([returned.status, returned.headers.get('location')]).toEqual([
        303,
        expect.stringContaining('/oauth/authorize'),
      ])
      // The code was exchanged with the verifier of that challenge and the client's sealed secret.
      expect(idp.exchanges).toHaveLength(1)
      const exchange = idp.exchanges[0]!
      expect(exchange.get('code')).toBe(back.searchParams.get('code'))
      expect(exchange.get('code_verifier')).toMatch(/^[\w-]{43}$/)
      expect(exchange.get('client_secret')).toBe(SECRET)

      // The same callback again is nobody's: its state was read with the first.
      // Replaying the callback URL fails once the one-time state has been consumed.
      const replay = await signIn.session.get(back, { 'accept-language': 'en' })
      expect(replay.status).toBe(400)
      expect(await replay.text()).toContain('This sign-in did not start here, or has run out.')
      expect(idp.exchanges).toHaveLength(1)

      const { tokens, refused } = await signIn.complete(returned)
      expect(refused).toBeNull()
      const me = await signIn.me(tokens.access_token)
      expect(recordOf(me['account'])).toMatchObject({
        handle: 'alice-example',
        display_name: 'Alice',
        kind: 'human',
        home_domain: 'platform.test',
        home_platform_node_id: NODE,
      })
      expect(
        listOf(me['identities']).map(({ issuer, subject, verified_email }) => [
          issuer,
          subject,
          verified_email,
        ]),
      ).toEqual([[idp.issuer, 'auth0|alice', 'alice@example.test']])

      // The same login again is the same account, and no other.
      const again = await comeBack(h, idp, ALICE)
      const second = await again.signIn.complete(again.returned)
      expect(
        recordOf(recordOf(await again.signIn.me(second.tokens.access_token))['account'])[
          'account_id'
        ],
      ).toBe(recordOf(me['account'])['account_id'])
      expect(await h.platform.accounts.countAccounts()).toBe(1)
      expect(h.failures).toEqual([])
    })

    it('refuses a login whose email is an account’s, unless that account takes it', async () => {
      // A shared email is never a merge: the login has to be linked from the account itself.
      const sameEmail = await comeBack(h, idp, { ...ALICE, sub: 'auth0|alice-again' })
      expect(sameEmail.returned.status).toBe(303)
      expect(sameEmail.returned.headers.get('location')).toContain('error=email_matches')
      // An unverified one proves even less.
      const unverified = await comeBack(h, idp, {
        ...ALICE,
        sub: 'auth0|alice-third',
        email_verified: false,
      })
      expect(unverified.returned.status).toBe(303)
      expect(unverified.returned.headers.get('location')).toContain('error=email_matches')
      expect(await h.platform.accounts.countAccounts()).toBe(1)
    })

    it('opens no account where the host forbids it', async () => {
      const closed = await openPublic({ signup: 'closed', provider: providerOf(idp) })
      try {
        const { returned } = await comeBack(closed, idp, BOB)
        expect(returned.status).toBe(303)
        expect(returned.headers.get('location')).toContain('error=signup_closed')
        expect(await closed.platform.accounts.countAccounts()).toBe(0)
      } finally {
        await closed.close()
      }
    })

    it('is no way in when the provider cannot be reached', async () => {
      // Configured, but at an address this host was not told it may go to.
      const unreachable = await openPublic({
        provider: { ...providerOf(idp), issuer_url: 'https://elsewhere.example.test' },
      })
      try {
        const signIn = await begin(unreachable)
        const page = signIn.page.url.pathname
        const out = await signIn.session.get(new URL(`${page}/signin/${SLUG}`, unreachable.origin))
        expect(out.status).toBe(303)
        expect(out.headers.get('location')).toContain('error=provider_unreachable')
        // And one nobody configured is not offered at all.
        const unknown = await signIn.session.get(
          new URL(`${page}/signin/nowhere`, unreachable.origin),
        )
        expect(unknown.headers.get('location')).toContain('error=unknown_provider')
        expect(await unreachable.platform.accounts.countAccounts()).toBe(0)
      } finally {
        await unreachable.close()
      }
    })
  })

  describe('a client that is not the host’s own', () => {
    it('is granted what it asks for only by a consent page', async () => {
      const h = await openPublic({ bootstrap: true, firstParty: [] })
      try {
        const { signIn, asking } = await askedToConsent(h)
        // After the sign-in, the provider asks whether the account agrees to what the client wants.
        const html = await asking.text()
        expect(asking.url.pathname.startsWith(`${OIDC_ROUTES.interaction}/`)).toBe(true)
        expect(html).toContain('Allow access')
        expect(html).toContain('web asks for:')
        // Everything asked for is listed in its words — the apostrophe as HTML states it.
        for (const wanted of [
          'See the account&#39;s identity',
          'See the account&#39;s profile',
          'Stay signed in',
          'Read what the account may see on this host',
          'Write as the account on this host',
        ])
          expect(html).toContain(wanted)

        // Agreed: the client is given tokens for what it asked.
        const agreed = await signIn.session.post(
          new URL(`${asking.url.pathname}/consent`, h.origin),
          {},
        )
        const { tokens, refused } = await signIn.complete(agreed)
        expect(refused).toBeNull()
        expect(recordOf(await signIn.me(tokens.access_token))['account']).toMatchObject({
          handle: 'nick',
        })
      } finally {
        await h.close()
      }
    })

    it('is sent back with nothing it can use when the account refuses', async () => {
      const h = await openPublic({ bootstrap: true, firstParty: [] })
      try {
        const { signIn, asking } = await askedToConsent(h)
        const declined = await signIn.session.post(
          new URL(`${asking.url.pathname}/decline`, h.origin),
          {},
        )
        const end = await signIn.session.follow(declined, asking.url, { before: atClient })
        expect([declined.status, end.url.href]).toEqual([
          303,
          expect.stringContaining('error=access_denied'),
        ])
        expect(end.url.searchParams.has('code')).toBe(false)
        expect(h.failures).toEqual([])
      } finally {
        await h.close()
      }
    })
  })
})

describe('a host that has made an account for its own agent', () => {
  it('still opens the first person’s account with the secret', async () => {
    const h = await openPublic({ bootstrap: true })
    try {
      await h.store.repos.accounts.putAccount({
        ...NICK,
        account_id: 'acc_01HZX0AGNT0000000000000000',
        handle: 'coworker',
        display_name: 'CoWorker',
        kind: 'agent',
      })
      // Nobody can sign in yet, so the page offers the secret.
      const signIn = await begin(h)
      const opened = await signIn.session.post(
        new URL(`${signIn.page.url.pathname}/bootstrap`, h.origin),
        bootstrapForm(),
      )
      const done = await signIn.complete(opened)
      expect(done.refused).toBeNull()
      expect(
        recordOf(recordOf(await signIn.me(done.tokens.access_token))['account']),
      ).toMatchObject({
        handle: 'nick',
        kind: 'human',
      })
      // Two accounts: the agent's, and the person's.
      expect(await h.store.repos.accounts.countAccounts()).toBe(2)
      expect(await h.platform.accounts.hasHumanAccount(NODE)).toBe(true)
    } finally {
      await h.close()
    }
  })
})
