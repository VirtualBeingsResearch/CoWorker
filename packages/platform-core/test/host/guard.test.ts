/**
 * The guard of a host that only its own client may reach: a request is
 * answered only when it names the port as its host, comes from the
 * application's own pages, and carries a token the application handed out.
 */
import { once } from 'node:events'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Hono } from 'hono'
import { AccountService, InMemoryAccountStore } from '../../src/auth/accounts.js'
import { LOCAL_TOKEN_AUDIENCE, localIssuer } from '../../src/auth/localJwt.js'
import { TokenAuthenticator } from '../../src/auth/tokenAuth.js'
import {
  bearerOf,
  fromOwnClient,
  isOrigin,
  loopbackGuard,
  PLATFORM_PROTOCOL,
  refuseUpgrade,
  SESSION_TOKEN_TTL_MS,
  SessionTokens,
  sessionVerifier,
  tokenOfProtocols,
} from '../../src/host/guard.js'
import { openHost, recordOf } from './harness.js'

/** The code an error answer was refused with. */
const codeOf = (body: string): unknown => recordOf(recordOf(JSON.parse(body))['error'])['code']

const ORIGIN = 'https://desktop.local'
const HOST = '127.0.0.1:53112'

/** A surface with the guard in front of it. */
const guarded = (tokens: SessionTokens, host = HOST): Hono => {
  const app = new Hono()
  app.use(
    '*',
    loopbackGuard({
      tokens: () => tokens.live(),
      origins: () => new Set([ORIGIN]),
      hosts: () => new Set([host]),
    }),
  )
  app.get('/platform/health', (c) => c.text('well'))
  return app
}

const ask = (app: Hono, headers: Record<string, string>) =>
  Promise.resolve(app.request('/platform/health', { headers })).then(async (response) => ({
    status: response.status,
    text: await response.text(),
    headers: response.headers,
  }))

/** Sends a request to a real port with exactly the headers a test names. */
const send = (
  port: number,
  headers: IncomingHttpHeaders,
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const asked = httpRequest(
      { host: '127.0.0.1', port, path: '/platform/health', method: 'GET', headers },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => (body += chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
      },
    )
    asked.on('error', reject)
    asked.end()
  })

describe('the guard', () => {
  it('answers the application’s own client, and keeps nothing of the answer', async () => {
    const tokens = new SessionTokens()
    const answer = await ask(guarded(tokens), {
      host: HOST,
      authorization: `Bearer ${tokens.issue().token}`,
    })
    expect([answer.status, answer.text]).toEqual([200, 'well'])
    expect(answer.headers.get('cache-control')).toBe('no-store')
    expect(answer.headers.get('x-content-type-options')).toBe('nosniff')
    expect(answer.headers.get('referrer-policy')).toBe('no-referrer')
    // The application's pages are the same origin as the host: no other is ever told it may read.
    expect(answer.headers.get('access-control-allow-origin')).toBeNull()
    expect(answer.headers.get('vary')).toBe('Origin')
  })

  it('refuses a request that names another host, whoever it says it is', async () => {
    const tokens = new SessionTokens()
    const live = tokens.issue().token
    const app = guarded(tokens)
    for (const host of [
      'evil.example.test:53112',
      '127.0.0.1:9999',
      'localhost:53112',
      '127.0.0.1',
    ]) {
      const answer = await ask(app, { host, authorization: `Bearer ${live}` })
      expect([answer.status, recordOf(JSON.parse(answer.text))['error']], host).toEqual([
        403,
        { code: 'permission_denied', message: expect.any(String), details: { action: 'origin' } },
      ])
    }
  })

  it('refuses a request that a page elsewhere made, whoever it says it is', async () => {
    const tokens = new SessionTokens()
    const live = tokens.issue().token
    const app = guarded(tokens)
    const refused: Record<string, string>[] = [
      { origin: 'https://evil.example.test' },
      { origin: 'https://desktop.local.evil.test' },
      // A page opened from a file, or from a frame, says so with `null`.
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
    ]
    for (const headers of refused) {
      const answer = await ask(app, { host: HOST, authorization: `Bearer ${live}`, ...headers })
      expect([answer.status, codeOf(answer.text)], JSON.stringify(headers)).toEqual([
        403,
        'permission_denied',
      ])
    }
    // The application's own page is allowed, and so is the application itself, which comes from no page.
    const allowed: Record<string, string>[] = [
      { origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
      { 'sec-fetch-site': 'none' },
      {},
    ]
    for (const headers of allowed) {
      const answer = await ask(app, { host: HOST, authorization: `Bearer ${live}`, ...headers })
      expect(answer.status, JSON.stringify(headers)).toBe(200)
    }
  })

  it('refuses a request without a live token, and does not say which token would do', async () => {
    const tokens = new SessionTokens()
    const live = tokens.issue().token
    const app = guarded(tokens)
    for (const authorization of [
      undefined,
      'Bearer',
      'Bearer too.short',
      `Bearer ${live.slice(0, -4)}AAAA`,
      `Basic ${live}`,
      live,
    ]) {
      const answer = await ask(app, { host: HOST, ...(authorization ? { authorization } : {}) })
      // Every refusal from outside looks the same.
      expect(answer.text, String(authorization)).toMatch(
        /^\{"error":\{"code":"unauthorized","message":"[^"]*"\}\}$/,
      )
      expect(answer.status).toBe(401)
    }
  })
})

describe('the session tokens', () => {
  it('live for a sitting, no more than the application keeps, and end when revoked', () => {
    let now = 1_000_000
    const tokens = new SessionTokens({ now: () => now, max: 3 })
    const first = tokens.issue()
    const second = tokens.issue()
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(first.expires_in).toBe(SESSION_TOKEN_TTL_MS / 1000)
    expect(first.expires_at).toBe(new Date(now + SESSION_TOKEN_TTL_MS).toISOString())
    expect(tokens.live()).toEqual(new Set([first.token, second.token]))

    // The fourth drops the oldest: the application keeps three surfaces.
    const third = tokens.issue()
    const fourth = tokens.issue()
    expect(tokens.live()).toEqual(new Set([second.token, third.token, fourth.token]))
    expect(tokens.revoke(fourth.token)).toBe(true)
    expect(tokens.revoke(fourth.token)).toBe(false)
    expect(tokens.live()).toEqual(new Set([second.token, third.token]))

    // One that ran out is not alive, and is not kept.
    tokens.issue()
    now += SESSION_TOKEN_TTL_MS
    expect(tokens.live()).toEqual(new Set())
    tokens.clear()
    expect(tokens.live()).toEqual(new Set())
  })
})

describe('a desktop host on its own port', () => {
  it('is reached only by its own client', async () => {
    const tokens = new SessionTokens()
    let port = 0
    const origins = () => new Set([ORIGIN])
    const hosts = () => new Set([`127.0.0.1:${port}`])
    const h = await openHost({ mayUpgrade: (head) => fromOwnClient(head, { origins, hosts }) })
    const server = await h.listen({
      guard: loopbackGuard({ tokens: () => tokens.live(), origins, hosts }),
    })
    port = (server.server.address() as AddressInfo).port
    const live = tokens.issue().token
    try {
      const own = await send(port, { host: `127.0.0.1:${port}`, authorization: `Bearer ${live}` })
      expect([own.status, own.body]).toEqual([
        200,
        '{"status":"ok","storage":{"dialect":"sqlite"}}',
      ])

      // A page that was made to point at this machine by name.
      const rebound = await send(port, {
        host: 'evil.example.test',
        authorization: `Bearer ${live}`,
      })
      expect([rebound.status, codeOf(rebound.body)]).toEqual([403, 'permission_denied'])
      const foreign = await send(port, {
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.example.test',
        authorization: `Bearer ${live}`,
      })
      expect([foreign.status, codeOf(foreign.body)]).toEqual([403, 'permission_denied'])
      const none = await send(port, { host: `127.0.0.1:${port}` })
      expect([none.status, codeOf(none.body)]).toEqual([401, 'unauthorized'])
    } finally {
      await server.close()
      await h.close()
    }
  })

  it('is not answered to a WebSocket handshake from another page, and is to its own', async () => {
    let port = 0
    const origins = () => new Set([ORIGIN])
    const hosts = () => new Set([`127.0.0.1:${port}`])
    const h = await openHost({ mayUpgrade: (head) => fromOwnClient(head, { origins, hosts }) })
    const server = await h.listen()
    port = server.port
    try {
      const refused = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, {
        origin: 'https://evil.example.test',
      })
      await once(refused, 'error')
      expect(refused.readyState).toBe(WebSocket.CLOSED)

      const own = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, { origin: ORIGIN })
      await once(own, 'open')
      own.close()
    } finally {
      await server.close()
      await h.close()
    }
  })
})

describe('where a handshake says it comes from', () => {
  const own = {
    origins: () => new Set([ORIGIN]),
    hosts: () => new Set([HOST]),
  }

  it('is the application’s own client only with its host, and its origin or none', () => {
    expect(fromOwnClient({ host: HOST }, own)).toBe(true)
    expect(fromOwnClient({ host: HOST.toUpperCase(), origin: ORIGIN }, own)).toBe(true)
    expect(fromOwnClient({ host: HOST, origin: ORIGIN, fetchSite: 'same-origin' }, own)).toBe(true)
    expect(fromOwnClient({ host: HOST, fetchSite: 'none' }, own)).toBe(true)
    for (const head of [
      {},
      { host: 'evil.example.test:53112' },
      { host: HOST, origin: 'null' },
      { host: HOST, origin: 'https://evil.example.test' },
      { host: HOST, origin: ORIGIN, fetchSite: 'cross-site' },
      { host: HOST, fetchSite: 'same-site' },
    ])
      expect(fromOwnClient(head, own), JSON.stringify(head)).toBe(false)
  })
})

describe('a client served from another address', () => {
  const own = {
    origins: () => new Set([ORIGIN]),
    hosts: () => new Set([HOST]),
  }

  it('is the application’s own when the host allowed its address, though it is same-site', () => {
    expect(fromOwnClient({ host: HOST, origin: ORIGIN, fetchSite: 'same-site' }, own)).toBe(true)
    // Same-site is not enough by itself: the page still has to be one the host allowed, and to say so.
    for (const head of [
      { host: HOST, fetchSite: 'same-site' },
      { host: HOST, origin: 'https://other.local', fetchSite: 'same-site' },
      { host: HOST, origin: ORIGIN, fetchSite: 'cross-site' },
    ])
      expect(fromOwnClient(head, own), JSON.stringify(head)).toBe(false)
  })

  it('names its token in a bearer, or in the subprotocols of a handshake, and nowhere else is one read', () => {
    const token = 'a'.repeat(43)
    expect(bearerOf(`Bearer ${token}`)).toBe(token)
    expect(bearerOf(`bearer ${token}`)).toBeUndefined()
    expect(bearerOf(`Basic ${token}`)).toBeUndefined()
    expect(bearerOf([`Bearer ${token}`])).toBe(token)
    expect(tokenOfProtocols(`${PLATFORM_PROTOCOL}, bearer.${token}`)).toBe(token)
    expect(tokenOfProtocols([`bearer.${token}`])).toBe(token)
    expect(tokenOfProtocols('bearer.https://evil.test')).toBeUndefined()
    expect(tokenOfProtocols(`bearer.${'a'.repeat(8)}`)).toBeUndefined()
    expect(tokenOfProtocols(PLATFORM_PROTOCOL)).toBeUndefined()
    expect(tokenOfProtocols(undefined)).toBeUndefined()
  })

  it('is refused by the handshake with 403, said once, and the socket is closed after it', () => {
    const said: string[] = []
    let closed = 0
    refuseUpgrade({
      end: (data: string) => {
        said.push(data)
        closed += 1
      },
    })
    expect(closed).toBe(1)
    expect(said[0]).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/)
    expect(said[0]).toContain('Cache-Control: no-store')
  })

  it('has an address, or is nobody', () => {
    expect(isOrigin('http://127.0.0.1:5173')).toBe(true)
    expect(isOrigin('https://desktop.local')).toBe(true)
    // The `null` of a page that has no address, a path, a query, and what is not an address at all.
    for (const notAnOrigin of [
      'null',
      'https://evil.test/',
      'https://evil.test/a?b',
      'not an address',
      '',
    ])
      expect(isOrigin(notAnOrigin), notAnOrigin).toBe(false)
  })
})

describe('a session token issued for an account', () => {
  const codeOfError = (error: unknown): string =>
    error && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : 'not a platform error'

  it('is that account to the platform, on every channel, for as long as it is alive', async () => {
    const accounts = new AccountService(new InMemoryAccountStore())
    const nick = await accounts.createLocalAccount({
      im_node_id: 'im_AAAAAAAAAAAA',
      handle: 'nick',
    })
    const tokens = new SessionTokens()
    const { token } = tokens.issue(nick)
    // Another token, for nobody, opens no account.
    const nobodys = tokens.issue().token
    const auth = new TokenAuthenticator({
      accounts,
      verifiers: [
        sessionVerifier(tokens, {
          issuer: localIssuer('im_AAAAAAAAAAAA'),
          audience: LOCAL_TOKEN_AUDIENCE,
        }),
      ],
    })
    const caller = await auth.authenticate(`Bearer ${token}`)
    expect(caller).toMatchObject({
      actor: { account_id: nick.account_id, kind: 'human' },
      account: { handle: 'nick' },
      issuer: 'local',
    })
    auth.requireScope(caller, 'platform:write')
    expect(caller.claims).toMatchObject({
      iss: localIssuer('im_AAAAAAAAAAAA'),
      aud: LOCAL_TOKEN_AUDIENCE,
      sub: nick.account_id,
    })
    for (const nobody of [nobodys, 'a'.repeat(43)]) {
      let refused = ''
      try {
        await auth.authenticate(`Bearer ${nobody}`)
      } catch (error) {
        refused = codeOfError(error)
      }
      expect(refused).toBe('unauthorized')
    }
    // Ended, it lets nobody in.
    tokens.clear()
    let refused = ''
    try {
      await auth.authenticate(`Bearer ${token}`)
    } catch (error) {
      refused = codeOfError(error)
    }
    expect(refused).toBe('unauthorized')
  })

  it('is not read back, and not found by anything but itself', () => {
    const tokens = new SessionTokens()
    const { token } = tokens.issue({
      account_id: 'acc_a',
      handle: 'a',
      home_domain: 'd',
      kind: 'human',
    })
    expect([...tokens.live()]).toEqual([token])
    expect(
      tokens.sittingOf(`${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`),
    ).toBeUndefined()
    expect(tokens.sittingOf(token)?.account?.account_id).toBe('acc_a')
    expect(tokens.sittingOf('a'.repeat(43))).toBeUndefined()
  })
})
