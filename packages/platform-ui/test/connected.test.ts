/**
 * How a page holds several accounts: its own host's session, and one on each
 * other platform the person signs in to from here.
 *
 * Another platform's sign-in is the browser's own flow, with one thing
 * different: it starts from this page, goes to that platform's provider, and
 * comes back to this page. So that platform is asked to send the browser back
 * here, and the session it gives is kept under that platform's own key — the
 * page's own session is kept where it always was, and neither touches the
 * other. A session that runs out beside others is not signed in again behind
 * the person's back: the page stays where it is, and says so.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageAccounts, remoteSession, sessionKey, type Page } from '../src/client/connected.js'
import { OAUTH } from '../src/client/protocol.js'
import { redirectUriOf, type Where } from '../src/client/signIn.js'

const PAGE = 'https://console.test'
const OSS = 'https://oss.org'
const KEPT = 'coworker.platform.accounts'
const HOME_SESSION = 'coworker.platform.session'
const HOME_SIGNIN = 'coworker.platform.signin'
const OSS_SIGNIN = 'coworker.platform.signin:https://oss.org'
const OSS_HOST = { origin: OSS, client_id: 'oss-web' }
const CLIENT = 'the-console-client'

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
  keys(): string[] {
    return [...this.said.keys()].sort()
  }
}

/** The page's own address, and what the page does with it. */
interface Place extends Where {
  /** Where the page was told to go, in order. */
  went: string[]
  /** How many times the query was taken off its address. */
  forgot: number
}

function placeAt(search = '', pathname = '/'): Place {
  let query = search
  const at: Place = {
    origin: PAGE,
    pathname,
    get search(): string {
      return query
    },
    went: [],
    forgot: 0,
    assign: (url) => {
      at.went.push(url)
    },
    forgetQuery: () => {
      at.forgot += 1
      query = ''
    },
  }
  return at
}

interface Asked {
  url: URL
  form: URLSearchParams
}

/** The providers, as a test answers them: they hold everything that was asked of them. */
function provider(answer: (asked: Asked) => Response | Promise<Response> = () => json({})): {
  asked: Asked[]
  fetchImpl: typeof fetch
} {
  const asked: Asked[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const one: Asked = {
      url: new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      ),
      form: new URLSearchParams(typeof init?.body === 'string' ? init.body : ''),
    }
    asked.push(one)
    return answer(one)
  }
  return { asked, fetchImpl }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/** A session as a browser kept it, with an hour to live from now. */
const keptSession = (access: string, refresh: string | null): string =>
  JSON.stringify({
    access_token: access,
    refresh_token: refresh,
    expires_at: Date.now() + 3_600_000,
  })

/** A page with a browser's providers behind it; `kept` is what its browser kept before. */
function atPage(
  search = '',
  kept: Record<string, string> = {},
): {
  page: Page
  where: Place
  keep: Keep
  pending: Keep
  asked: Asked[]
} {
  const world = provider()
  vi.stubGlobal('fetch', world.fetchImpl)
  const keep = new Keep()
  for (const [key, value] of Object.entries(kept)) keep.setItem(key, value)
  const where = placeAt(search)
  const pending = new Keep()
  return {
    page: { where, keep, pending, clientId: CLIENT },
    where,
    keep,
    pending,
    asked: world.asked,
  }
}

const queryOf = (url: string): Record<string, string> =>
  Object.fromEntries(new URL(url).searchParams)
const pathOf = (one: Asked): string => `${one.url.origin}${one.url.pathname}`

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the page’s own session', () => {
  it('is kept where it always was, and is signed in to on the page’s own host, as the client the host was told of', async () => {
    const { page, where, keep, pending } = atPage()
    const registry = pageAccounts(page)
    expect(registry.home().origin).toBe(PAGE)
    expect(registry.home().source).toBe('page')
    await registry.home().session.signInAgain?.()
    const left = new URL(where.went[0]!)
    expect(`${left.origin}${left.pathname}`).toBe(`${PAGE}${OAUTH}/authorize`)
    expect(queryOf(where.went[0]!)).toMatchObject({
      client_id: CLIENT,
      redirect_uri: `${PAGE}/`,
      resource: `${PAGE}/platform/v1`,
    })
    // A sign-in begun is kept for this visit only; a session, across visits.
    expect(pending.keys()).toEqual([HOME_SIGNIN])
    expect(keep.keys()).toEqual([])
    expect(registry.all()).toHaveLength(1)
  })
})

describe('a session on another platform', () => {
  it('is signed in to on that platform, from this page', async () => {
    const { page, where, keep, pending } = atPage()
    const registry = pageAccounts(page)
    await registry.connect(OSS, 'oss-web')
    // Asked of that platform's provider, as the client the page says it is there…
    expect(where.went).toHaveLength(1)
    const left = new URL(where.went[0]!)
    expect(`${left.origin}${left.pathname}`).toBe(`${OSS}${OAUTH}/authorize`)
    expect(queryOf(where.went[0]!)).toMatchObject({
      client_id: 'oss-web',
      redirect_uri: `${PAGE}/`,
      resource: `${OSS}/platform/v1`,
      response_type: 'code',
      code_challenge_method: 'S256',
    })
    // …and said to come back to this page. The platform is kept, and the sign-in is begun for it alone.
    expect(JSON.parse(keep.getItem(KEPT) ?? 'null')).toEqual([OSS_HOST])
    const account = registry.find(OSS)!
    expect(account.source).toBe('remote')
    expect(account.session.pending?.()).toBe(true)
    expect(registry.home().session.pending?.()).toBe(false)
    expect(keep.keys()).toEqual([KEPT])
    expect(pending.keys()).toEqual([OSS_SIGNIN])
  })

  it('says the page is the platform’s own client where the person said nothing', async () => {
    const { page, where } = atPage()
    await pageAccounts(page).connect(OSS)
    expect(queryOf(where.went[0]!)).toMatchObject({ client_id: 'platform-web' })
  })

  it('is opened again as it was kept, by the next page of this browser', async () => {
    const { page, where } = atPage('', {
      [KEPT]: JSON.stringify([OSS_HOST]),
      [sessionKey(OSS)]: keptSession('oss_token', 'oss_refresh'),
    })
    const registry = pageAccounts(page)
    const account = registry.all().find((one) => one.origin === OSS)!
    expect(account.source).toBe('remote')
    expect(account.clientId).toBe('oss-web')
    expect(account.session.pending?.()).toBe(false)
    expect(await account.session.bearer.token()).toBe('oss_token')
    await account.session.signInAgain?.()
    expect(queryOf(where.went[0]!)).toMatchObject({
      client_id: 'oss-web',
      redirect_uri: `${PAGE}/`,
    })
  })

  it('is had when the provider sends the page back, and kept under that platform’s own key', async () => {
    const left = atPage('', { [HOME_SESSION]: keptSession('home_token', 'home_refresh') })
    await pageAccounts(left.page).connect(OSS, 'oss-web')
    const { state } = JSON.parse(left.pending.getItem(OSS_SIGNIN) ?? '{}') as { state: string }
    // The page the browser comes back to: the same place, with the provider's answer in its address.
    const back = placeAt(`?code=c_1&state=${encodeURIComponent(state)}`)
    const world = provider((one) =>
      one.url.pathname === `${OAUTH}/token`
        ? json({ access_token: 'oss_token', refresh_token: 'oss_refresh', expires_in: 3600 })
        : json({}),
    )
    vi.stubGlobal('fetch', world.fetchImpl)
    const returned = pageAccounts({ ...left.page, where: back })
    expect(await returned.resume()).toBe(true)
    const token = world.asked.find((one) => one.url.pathname === `${OAUTH}/token`)!
    expect(token.url.origin).toBe(OSS)
    expect(Object.fromEntries(token.form)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'c_1',
      redirect_uri: `${PAGE}/`,
      client_id: 'oss-web',
    })
    expect(token.form.get('code_verifier')).toBeTruthy()
    // The answer is read once: the code is taken off the page's address, and the begun sign-in is gone.
    expect(back.forgot).toBe(1)
    expect(left.pending.keys()).toEqual([])
    expect(back.went).toEqual([])
    expect(await returned.find(OSS)!.session.bearer.token()).toBe('oss_token')
    expect(returned.find(OSS)!.session.pending?.()).toBe(false)
    expect(JSON.parse(left.keep.getItem(sessionKey(OSS)) ?? '{}')).toMatchObject({
      access_token: 'oss_token',
    })
    // The page's own session is not this one's, and nothing of it was touched.
    expect(JSON.parse(left.keep.getItem(HOME_SESSION) ?? '{}')).toMatchObject({
      access_token: 'home_token',
      refresh_token: 'home_refresh',
    })
  })

  it('is not had where the answer in the address is another sign-in’s', async () => {
    const left = atPage()
    await pageAccounts(left.page).connect(OSS, 'oss-web')
    const back = placeAt('?code=c_1&state=somebody-elses')
    expect(await pageAccounts({ ...left.page, where: back }).resume()).toBe(false)
    expect(back.forgot).toBe(1)
    expect(left.keep.getItem(sessionKey(OSS))).toBeNull()
  })

  it('is renewed on that platform when it runs out', async () => {
    const world = provider((one) =>
      one.url.pathname === `${OAUTH}/token`
        ? json({ access_token: 'new_token', refresh_token: 'oss_refresh_2', expires_in: 3600 })
        : json({}),
    )
    const { page, keep } = atPage('', {
      [KEPT]: JSON.stringify([OSS_HOST]),
      [sessionKey(OSS)]: JSON.stringify({
        access_token: 'old_token',
        refresh_token: 'oss_refresh',
        expires_at: Date.now() - 1000,
      }),
    })
    vi.stubGlobal('fetch', world.fetchImpl)
    const account = pageAccounts(page).find(OSS)!
    expect(await account.session.bearer.token()).toBe('new_token')
    expect(world.asked.map(pathOf)).toEqual([`${OSS}${OAUTH}/token`])
    expect(Object.fromEntries(world.asked[0]!.form)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'oss_refresh',
      client_id: 'oss-web',
    })
    expect(JSON.parse(keep.getItem(sessionKey(OSS)) ?? '{}')).toMatchObject({
      refresh_token: 'oss_refresh_2',
    })
  })

  it('is refused where it has run out and cannot be renewed — the page is not left to sign in again', async () => {
    const { page, where, keep } = atPage('', {
      [KEPT]: JSON.stringify([OSS_HOST]),
      [sessionKey(OSS)]: JSON.stringify({
        access_token: 'old_token',
        refresh_token: null,
        expires_at: 1,
      }),
    })
    const account = pageAccounts(page).find(OSS)!
    await expect(account.session.bearer.token()).rejects.toMatchObject({
      status: 401,
      code: 'session_run_out',
    })
    expect(where.went).toEqual([])
    expect(where.forgot).toBe(0)
    // Said again on the next ask, and still not signed in behind the person's back.
    await expect(account.session.bearer.token()).rejects.toMatchObject({
      code: 'session_run_out',
    })
    expect(where.went).toEqual([])
    // Still refused on the page that comes next: what ran out is where it was.
    expect(keep.keys()).toEqual([KEPT, sessionKey(OSS)])
  })

  it('is given up on its platform when it is signed out of, and the page’s own is not asked', async () => {
    const world = provider()
    const { page, keep } = atPage('', {
      [KEPT]: JSON.stringify([OSS_HOST]),
      [sessionKey(OSS)]: keptSession('oss_token', 'oss_refresh'),
      [HOME_SESSION]: keptSession('home_token', 'home_refresh'),
    })
    vi.stubGlobal('fetch', world.fetchImpl)
    await remoteSession(page, OSS_HOST).signOut()
    expect(world.asked.map(pathOf)).toEqual([`${OSS}${OAUTH}/revoke`])
    expect(Object.fromEntries(world.asked[0]!.form)).toEqual({
      token: 'oss_refresh',
      client_id: 'oss-web',
    })
    expect(keep.getItem(sessionKey(OSS))).toBeNull()
    expect(JSON.parse(keep.getItem(HOME_SESSION) ?? '{}')).toMatchObject({
      access_token: 'home_token',
    })
  })
})

describe('a page that lives under /platform-ui', () => {
  it('is sent back to that directory, and nowhere else', () => {
    expect(redirectUriOf({ origin: PAGE, pathname: '/platform-ui/index.html' })).toBe(
      `${PAGE}/platform-ui/`,
    )
    expect(redirectUriOf({ origin: PAGE, pathname: '/console/' })).toBe(`${PAGE}/`)
  })

  it('is sent back to that directory from another platform’s provider', async () => {
    const { page } = atPage()
    const under = placeAt('', '/platform-ui/index.html')
    await remoteSession({ ...page, where: under }, OSS_HOST).signInAgain?.()
    expect(queryOf(under.went[0]!)).toMatchObject({ redirect_uri: `${PAGE}/platform-ui/` })
  })
})
