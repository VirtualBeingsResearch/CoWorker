/**
 * How a page is somebody to a server with a public address: the browser's own
 * flow. It leaves for the provider with a PKCE challenge, comes back with a
 * code that is read once, and keeps a refresh token that turns over — the one
 * thing that lets anybody sign in that is kept where a page can read it.
 */
import { webcrypto as crypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { OAUTH, resourceOf } from '../src/client/protocol.js'
import {
  redirectUriOf,
  WebSignIn,
  type WebSignInOptions,
  type Where,
} from '../src/client/signIn.js'

const ORIGIN = 'https://team.example'
const NOW = 1_760_000_000_000
const KEPT = 'coworker.platform.session'
const PENDING = 'coworker.platform.signin'

/** Somewhere to keep something, as a browser's own storage is to a page. */
class Keep {
  private readonly said = new Map<string, string>()
  getItem(key: string): string | null {
    return this.said.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.said.set(key, value)
  }
  removeItem(key: string): void {
    this.said.delete(key)
  }
}

/** The page's own address, and what the page does with it. */
interface Page {
  origin: string
  pathname: string
  search: string
  went: string[]
  forgot: number
  assign(url: string): void
  forgetQuery(): void
}

const pageAt = (search = ''): Page => {
  const at: Page = {
    origin: ORIGIN,
    pathname: '/',
    search,
    went: [],
    forgot: 0,
    assign: (url) => {
      at.went.push(url)
    },
    forgetQuery: () => {
      at.forgot += 1
      at.search = ''
    },
  }
  return at
}

interface Asked {
  url: string
  method: string | undefined
  headers: Record<string, string>
  body: string
}

/** The provider, as a test answers it: it holds everything that was asked of it. */
function provider(answer: (form: URLSearchParams) => Response | Promise<Response>): {
  asked: Asked[]
  fetchImpl: typeof fetch
} {
  const asked: Asked[] = []
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const one: Asked = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method,
      headers: Object.fromEntries([...new Headers(init?.headers)]),
      body: typeof init?.body === 'string' ? init.body : '',
    }
    asked.push(one)
    return answer(new URLSearchParams(one.body))
  }
  return { asked, fetchImpl }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** "Random" bytes a test can predict: counting from a seed. */
const rolled = (seed: number): ((bytes: number) => Uint8Array) => {
  let last = seed
  return (bytes) => Uint8Array.from({ length: bytes }, () => (last = (last * 31 + 7) % 256))
}

const base64url = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** A session as it is kept, with `seconds` to live from now. */
const kept = (keep: Keep, seconds: number, refresh = 'refresh_1'): void =>
  keep.setItem(
    KEPT,
    JSON.stringify({
      access_token: 'kept_token',
      refresh_token: refresh,
      expires_at: NOW + seconds * 1000,
    }),
  )

const keptIn = (keep: Keep): Record<string, unknown> =>
  JSON.parse(keep.getItem(KEPT) ?? '{}') as Record<string, unknown>

const formOf = (asked: Asked): Record<string, string> =>
  Object.fromEntries(new URLSearchParams(asked.body))

/** A sign-in that came back to `search` with the provider's code. */
const backFrom = (
  search: string,
  places: { keep: Keep; pending: Keep; where: Where; fetchImpl: typeof fetch },
): WebSignIn =>
  new WebSignIn({
    where: places.where,
    keep: places.keep,
    pending: places.pending,
    clientId: 'platform-web',
    fetchImpl: places.fetchImpl,
    now: () => NOW,
  })

/** A lock as a browser's own is to its pages: one holder at a time, the others waiting in turn. */
function turns(): { lock: NonNullable<WebSignInOptions['lock']>; held: { count: number } } {
  const waiting: (() => void)[] = []
  const held = { count: 0 }
  let busy = false
  const lock = async <T>(_name: string, run: () => Promise<T>): Promise<T> => {
    while (busy) await new Promise<void>((done) => waiting.push(done))
    busy = true
    held.count += 1
    try {
      return await run()
    } finally {
      busy = false
      waiting.shift()?.()
    }
  }
  return { lock, held }
}

describe('where the provider sends the page back', () => {
  it.each([
    ['/', `${ORIGIN}/`],
    ['/index.html', `${ORIGIN}/`],
    ['/platform-ui/', `${ORIGIN}/platform-ui/`],
    ['/platform-ui/index.html', `${ORIGIN}/platform-ui/`],
    ['/platform-ui/space/spc_1', `${ORIGIN}/platform-ui/`],
    ['/console/', `${ORIGIN}/`],
  ])('is the page it left (%s), as %s', (pathname, back) => {
    expect(redirectUriOf({ origin: ORIGIN, pathname })).toBe(back)
  })
})

describe('signing in with a code', () => {
  it('leaves for the provider with a challenge, and nothing that could be used without it', async () => {
    const { asked, fetchImpl } = provider(() => json({}))
    const pending = new Keep()
    const at = pageAt('')
    const signIn = new WebSignIn({
      where: at,
      keep: new Keep(),
      pending,
      clientId: 'platform-web',
      fetchImpl,
      random: rolled(3),
    })
    await signIn.begin()
    expect(at.went).toHaveLength(1)
    const url = new URL(at.went[0]!)
    expect(`${url.origin}${url.pathname}`).toBe(`${ORIGIN}${OAUTH}/authorize`)
    const query = Object.fromEntries(url.searchParams)
    const { verifier, state } = JSON.parse(pending.getItem(PENDING) ?? '{}') as {
      verifier: string
      state: string
    }
    expect(query).toMatchObject({
      client_id: 'platform-web',
      response_type: 'code',
      redirect_uri: `${ORIGIN}/`,
      state,
      code_challenge_method: 'S256',
      resource: resourceOf(ORIGIN),
      prompt: 'consent',
    })
    expect(query['scope']?.split(' ')).toEqual(
      expect.arrayContaining([
        'openid',
        'profile',
        'offline_access',
        'platform:read',
        'platform:write',
      ]),
    )
    // The challenge is the verifier's digest. The verifier itself is kept by
    // this browser alone, and goes nowhere — not into the address it leaves for.
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
    )
    expect(query['code_challenge']).toBe(base64url(digest))
    expect(at.went[0]).not.toContain(verifier)
    expect(asked).toEqual([])
  })

  it('forces a fresh sign-in and asks for the consent needed for a refresh token', async () => {
    const at = pageAt('')
    const signIn = new WebSignIn({
      where: at,
      keep: new Keep(),
      pending: new Keep(),
      clientId: 'platform-web',
      random: rolled(3),
    })
    await signIn.begin('login')
    expect(new URL(at.went[0]!).searchParams.get('prompt')).toBe('login consent')
  })

  it('is signed in by the code, which is asked for with the verifier and with no secret', async () => {
    const { asked, fetchImpl } = provider((form) =>
      form.get('grant_type') === 'authorization_code'
        ? json({ access_token: 'tok_1', refresh_token: 'refresh_1', expires_in: 3600 })
        : json({ error: 'wrong grant' }, 400),
    )
    const keep = new Keep()
    const pending = new Keep()
    pending.setItem(PENDING, JSON.stringify({ verifier: 'v'.repeat(43), state: 'state_1' }))
    const at = pageAt('?code=code_1&state=state_1')
    const signIn = backFrom(at.search, { keep, pending, where: at, fetchImpl })
    expect(await signIn.resume()).toBe(true)
    expect(asked).toHaveLength(1)
    expect(asked[0]!.url).toBe(`${ORIGIN}${OAUTH}/token`)
    expect(asked[0]!.method).toBe('POST')
    expect(asked[0]!.headers).toMatchObject({
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    })
    expect(formOf(asked[0]!)).toEqual({
      grant_type: 'authorization_code',
      code: 'code_1',
      redirect_uri: `${ORIGIN}/`,
      client_id: 'platform-web',
      code_verifier: 'v'.repeat(43),
    })
    // The code is taken off the address, so that it is not left in a history entry to be read twice.
    expect(at.forgot).toBe(1)
    expect(pending.getItem(PENDING)).toBeNull()
    expect(keptIn(keep)).toEqual({
      access_token: 'tok_1',
      refresh_token: 'refresh_1',
      expires_at: NOW + 3_600_000,
    })
    // And is presented from then on, without being asked for again.
    expect(await signIn.token()).toBe('tok_1')
    expect(asked).toHaveLength(1)
  })

  it('is signed in by nobody else’s code', async () => {
    const cases: [string, boolean][] = [
      // Another page's state, and a code with no state at all.
      ['?code=code_1&state=not_what_this_page_left_with', true],
      ['?code=code_1', true],
      // The person turned the sign-in down at the provider.
      ['?error=access_denied&state=state_1', true],
      // The right state, but this page never left for the provider.
      ['?code=code_1&state=state_1', false],
    ]
    for (const [search, left] of cases) {
      const { asked, fetchImpl } = provider(() => json({ access_token: 'tok_x' }))
      const pending = new Keep()
      if (left)
        pending.setItem(PENDING, JSON.stringify({ verifier: 'v'.repeat(43), state: 'state_1' }))
      const at = pageAt(search)
      const signIn = backFrom(search, { keep: new Keep(), pending, where: at, fetchImpl })
      expect(await signIn.resume(), search).toBe(false)
      expect(asked, search).toEqual([])
      expect(pending.getItem(PENDING), search).toBeNull()
      expect(at.forgot, search).toBe(1)
      await expect(signIn.token(), search).rejects.toMatchObject({ code: 'sign_in_begun' })
    }
  })

  it('reads no code where there is none, and leaves the address alone', async () => {
    // Not even a state of its own means anything: the provider has not sent the page back.
    for (const [search, withState] of [
      ['', false],
      ['?foo=bar', false],
      ['?state=state_1', true],
    ] as const) {
      const { asked, fetchImpl } = provider(() => json({}))
      const at = pageAt(search)
      const pending = new Keep()
      if (withState)
        pending.setItem(PENDING, JSON.stringify({ verifier: 'v'.repeat(43), state: 'state_1' }))
      const signIn = backFrom(search, { keep: new Keep(), pending, where: at, fetchImpl })
      expect(await signIn.resume()).toBe(false)
      expect(at.forgot).toBe(0)
      expect(asked).toEqual([])
      expect(pending.getItem(PENDING) !== null).toBe(withState)
    }
  })

  it('is not signed in when the provider will not give a token for the code', async () => {
    const { fetchImpl } = provider(() =>
      json({ error: 'invalid_grant', error_description: 'code already used' }, 400),
    )
    const pending = new Keep()
    pending.setItem(PENDING, JSON.stringify({ verifier: 'v'.repeat(43), state: 'state_1' }))
    const signIn = backFrom('?code=code_1&state=state_1', {
      keep: new Keep(),
      pending,
      where: pageAt('?code=code_1&state=state_1'),
      fetchImpl,
    })
    await expect(signIn.resume()).rejects.toMatchObject({
      status: 400,
      code: 'invalid_grant',
      message: 'code already used',
      kind: 'invalid',
    })
  })
})

describe('a kept session', () => {
  /** A provider that turns its refresh token over, as the platform's does: one spent is no good a second time. */
  const turning = (): ReturnType<typeof provider> =>
    provider(async (form) => {
      await new Promise((done) => setTimeout(done, 5))
      return form.get('refresh_token') === 'refresh_1'
        ? json({ access_token: 'tok_2', refresh_token: 'refresh_2', expires_in: 3600 })
        : json({ error: 'invalid_grant', error_description: 'refresh token was turned over' }, 400)
    })

  it('is renewed once for every ask that comes together', async () => {
    const { asked, fetchImpl } = turning()
    const keep = new Keep()
    const at = pageAt('')
    kept(keep, 30)
    const signIn = backFrom('', { keep, pending: new Keep(), where: at, fetchImpl })
    // A page asks for several things at once, at the moment the token is close to running out.
    expect(await Promise.all([signIn.token(), signIn.token(), signIn.token()])).toEqual([
      'tok_2',
      'tok_2',
      'tok_2',
    ])
    // The refresh token was spent once, and nobody was sent to sign in again.
    expect(asked).toHaveLength(1)
    expect(at.went).toEqual([])
    expect(keptIn(keep)).toMatchObject({ access_token: 'tok_2', refresh_token: 'refresh_2' })
  })

  it('is renewed once among the pages of a browser, each of which had read the same session', async () => {
    const { asked, fetchImpl } = turning()
    const keep = new Keep()
    kept(keep, 30)
    const { lock, held } = turns()
    const pages = [pageAt(''), pageAt(''), pageAt('')]
    const signs = pages.map(
      (where) =>
        new WebSignIn({
          where,
          keep,
          pending: new Keep(),
          clientId: 'platform-web',
          fetchImpl,
          now: () => NOW,
          lock,
        }),
    )
    expect(await Promise.all(signs.map((one) => one.token()))).toEqual(['tok_2', 'tok_2', 'tok_2'])
    // Each page waited for its turn and read again what was kept, so the one
    // the first page was given was taken by the others, and nothing was spent twice.
    expect(held.count).toBe(3)
    expect(asked).toHaveLength(1)
    for (const where of pages) expect(where.went).toEqual([])
  })

  it('leaves to sign in once, for every ask that finds nothing to renew with', async () => {
    const { asked, fetchImpl } = provider(() =>
      json({ error: 'invalid_grant', error_description: 'withdrawn' }, 400),
    )
    const keep = new Keep()
    const at = pageAt('')
    kept(keep, 0)
    const signIn = backFrom('', { keep, pending: new Keep(), where: at, fetchImpl })
    const refused = {
      status: 'rejected',
      reason: expect.objectContaining({ code: 'sign_in_begun' }),
    }
    // Each ask is answered the same way: the page is leaving to sign in, once.
    expect(await Promise.allSettled([signIn.token(), signIn.token(), signIn.token()])).toEqual([
      refused,
      refused,
      refused,
    ])
    expect(asked).toHaveLength(1)
    expect(at.went).toHaveLength(1)
    expect(keep.getItem(KEPT)).toBeNull()
  })

  it('is presented as it is until it is close to running out', async () => {
    const { asked, fetchImpl } = provider(() => json({ access_token: 'tok_new', expires_in: 3600 }))
    const keep = new Keep()
    kept(keep, 120)
    const signIn = backFrom('', { keep, pending: new Keep(), where: pageAt(''), fetchImpl })
    expect(await signIn.token()).toBe('kept_token')
    expect(asked).toEqual([])
  })

  it('turns its refresh token over, and keeps the one spent when none comes back', async () => {
    const { asked, fetchImpl } = provider((form) =>
      form.get('refresh_token') === 'refresh_1'
        ? json({ access_token: 'tok_2', refresh_token: 'refresh_2', expires_in: 3600 })
        : json({ access_token: 'tok_3', expires_in: 3600 }),
    )
    const keep = new Keep()
    const at = pageAt('')
    kept(keep, 30)
    const signIn = backFrom('', { keep, pending: new Keep(), where: at, fetchImpl })
    expect(await signIn.token()).toBe('tok_2')
    expect(asked).toHaveLength(1)
    expect(formOf(asked[0]!)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh_1',
      client_id: 'platform-web',
      resource: resourceOf(ORIGIN),
    })
    expect(keptIn(keep)).toMatchObject({ refresh_token: 'refresh_2' })
    // The next time — the page was loaded again, and the token turned over is
    // spent — nothing comes back for it: the one spent still stands.
    kept(keep, 30, 'refresh_2')
    const again = backFrom('', { keep, pending: new Keep(), where: at, fetchImpl })
    expect(await again.token()).toBe('tok_3')
    expect(formOf(asked[1]!)).toMatchObject({ refresh_token: 'refresh_2' })
    expect(keptIn(keep)).toMatchObject({ refresh_token: 'refresh_2' })
  })

  it('reads when a token runs out off the token itself, when the provider did not say', async () => {
    const tokenOf = (claims: unknown): string =>
      `${base64url(new TextEncoder().encode('{"alg":"EdDSA"}'))}.${base64url(
        new TextEncoder().encode(JSON.stringify(claims)),
      )}.sig`
    // A token that says when it runs out is read again before then; one that
    // says nothing is read again in five minutes; one that is not a token at all too.
    for (const token of [
      tokenOf({ exp: NOW / 1000 + 120 }),
      tokenOf({ sub: 'acc_1' }),
      'not-a-token',
    ]) {
      const { fetchImpl } = provider(() => json({ access_token: token }))
      const pending = new Keep()
      pending.setItem(PENDING, JSON.stringify({ verifier: 'v', state: 'state_1' }))
      const signIn = backFrom('?code=code_1&state=state_1', {
        keep: new Keep(),
        pending,
        where: pageAt('?code=code_1&state=state_1'),
        fetchImpl,
      })
      await signIn.resume()
      expect(await signIn.token(), token).toBe(token)
    }
    // A token that runs out in half a minute is asked for again.
    const short = tokenOf({ exp: NOW / 1000 + 30 })
    const { asked, fetchImpl } = provider(() => json({ access_token: short }))
    const pending = new Keep()
    pending.setItem(PENDING, JSON.stringify({ verifier: 'v', state: 'state_1' }))
    const at = pageAt('?code=code_1&state=state_1')
    const signIn = backFrom(at.search, { keep: new Keep(), pending, where: at, fetchImpl })
    await signIn.resume()
    await expect(signIn.token()).rejects.toMatchObject({ code: 'sign_in_begun' })
    expect(asked).toHaveLength(1)
    expect(at.went).toHaveLength(1)
  })

  it('signs in again when the refresh token is no longer any good', async () => {
    const { asked, fetchImpl } = provider(() =>
      json({ error: 'invalid_grant', error_description: 'refresh token was turned over' }, 400),
    )
    const keep = new Keep()
    const at = pageAt('')
    kept(keep, 0)
    const signIn = backFrom('', { keep, pending: new Keep(), where: at, fetchImpl })
    // The page is leaving to sign in; what it shows meanwhile is not an error.
    await expect(signIn.token()).rejects.toMatchObject({
      status: 401,
      code: 'sign_in_begun',
      kind: 'auth',
    })
    expect(new URL(at.went[0]!).pathname).toBe(`${OAUTH}/authorize`)
    // What was kept is dropped: it is not tried again.
    expect(keep.getItem(KEPT)).toBeNull()
    expect(asked).toHaveLength(1)
  })

  it('keeps what it has when the provider is only unreachable', async () => {
    for (const answer of [
      (): Response => json({ error: 'server_error' }, 500),
      (): Response => {
        throw new TypeError('the network is down')
      },
    ]) {
      const { fetchImpl } = provider(answer)
      const keep = new Keep()
      const at = pageAt('')
      kept(keep, 0)
      const signIn = backFrom('', { keep, pending: new Keep(), where: at, fetchImpl })
      await expect(signIn.token()).rejects.toBeInstanceOf(Error)
      expect(at.went).toEqual([])
      expect(keptIn(keep)).toMatchObject({ refresh_token: 'refresh_1' })
    }
  })
})

describe('ending a session', () => {
  it('takes the refresh token back, and drops what was kept', async () => {
    const { asked, fetchImpl } = provider(() => new Response(null, { status: 200 }))
    const keep = new Keep()
    kept(keep, 3600)
    const signIn = backFrom('', { keep, pending: new Keep(), where: pageAt(''), fetchImpl })
    await signIn.signOut()
    expect(asked).toHaveLength(1)
    expect(asked[0]!.url).toBe(`${ORIGIN}${OAUTH}/revoke`)
    expect(asked[0]!.method).toBe('POST')
    expect(formOf(asked[0]!)).toEqual({ token: 'refresh_1', client_id: 'platform-web' })
    expect(keep.getItem(KEPT)).toBeNull()
    // Nothing is kept, so nothing is asked for again.
    await signIn.signOut()
    expect(asked).toHaveLength(1)
  })

  it('is ended on this page when the provider cannot be reached to be told', async () => {
    const { fetchImpl } = provider(() => {
      throw new TypeError('the network is down')
    })
    const keep = new Keep()
    kept(keep, 3600)
    const signIn = backFrom('', { keep, pending: new Keep(), where: pageAt(''), fetchImpl })
    await expect(signIn.signOut()).resolves.toBeUndefined()
    expect(keep.getItem(KEPT)).toBeNull()
  })
})

describe('asking the provider', () => {
  it('is done as the page itself, and not as a method of the sign-in', async () => {
    // A browser refuses its `fetch` when it is asked by anything but the page
    // ("Illegal invocation"): every token would be refused, and nobody could ever sign in.
    vi.stubGlobal('fetch', function (this: unknown): Promise<Response> {
      if (this !== undefined) return Promise.reject(new TypeError('Illegal invocation'))
      return Promise.resolve(
        json({ access_token: 'tok_page', refresh_token: 'refresh_2', expires_in: 3600 }),
      )
    })
    try {
      const keep = new Keep()
      kept(keep, 0)
      const signIn = new WebSignIn({
        where: pageAt(''),
        keep,
        pending: new Keep(),
        clientId: 'platform-web',
        now: () => NOW,
      })
      expect(await signIn.token()).toBe('tok_page')
      await signIn.signOut()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
