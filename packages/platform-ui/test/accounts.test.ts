/**
 * A page connected as several accounts at once: the one on its own host — or
 * the desktop's — and one on each other platform the person signed in to from
 * here. Each account has a session of its own, with a token of its own.
 *
 * What is asked of "the platform" is answered by the account that owns what
 * is asked about, with that account's token; what is every account's — the
 * inbox — is asked of all of them at once and brought together. One account
 * whose session ran out, or whose platform is not reached, is said of by
 * itself, and holds none of the others up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConnectedAccountRegistry,
  platformAt,
  RoutedClient,
  type ConnectedAccount,
  type KeptHost,
  type Session,
} from '../src/client/accounts.js'
import { API, PlatformFailure } from '../src/client/protocol.js'
import type { InboxItemView, InboxPageView, MeView, SpaceView } from '../src/types.js'

const TEAM = 'https://team-a.com'
const OSS = 'https://oss.org'
const THIRD = 'https://third.io'
const KEPT = 'coworker.platform.accounts'

const hostOf = (origin: string): string => new URL(origin).host
/** The Space an account is in on a platform: one, named after the platform. */
const spaceOn = (origin: string): string => `sp_${hostOf(origin)}`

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

/** A session as a test holds it: it says which platform's it is by its token, and counts what is done with it. */
interface Held extends Session {
  again: number
  ended: number
  read: number
  /** Whether a sign-in was begun for it and not come back from. */
  begun: boolean
  pending(): boolean
  resume(): Promise<boolean>
}

const sessionAt = (origin: string, kind: 'web' | 'desktop' = 'web'): Held => {
  const one: Held = {
    bearer: { origin, kind, token: async () => `tok@${origin}` },
    again: 0,
    ended: 0,
    read: 0,
    begun: false,
    signInAgain: async () => {
      one.again += 1
      one.begun = true
    },
    signOut: async () => {
      one.ended += 1
    },
    resume: async () => {
      one.read += 1
      const made = one.begun
      one.begun = false
      return made
    },
    pending: () => one.begun,
  }
  return one
}

/** What was asked of a platform: where, what, and as whom. */
interface Asked {
  origin: string
  method: string
  path: string
  query: URLSearchParams
  body: unknown
  token: string | null
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const meOn = (origin: string): MeView => ({
  account: {
    account_id: `acc_${hostOf(origin)}`,
    handle: 'nick',
    home_domain: hostOf(origin),
    kind: 'human',
    display_name: 'Nick',
    avatar_url: null,
    status: 'active',
  },
  identities: [],
  devices: [],
  spaces: [
    {
      uri: `space:${spaceOn(origin)}`,
      space_id: spaceOn(origin),
      name: hostOf(origin),
      host_node_id: `node_${hostOf(origin)}`,
      host_domain: hostOf(origin),
      role: 'member',
      enabled_modules: ['im', 'doc', 'work', 'drive'],
    } satisfies SpaceView,
  ],
})

/** A notice on a platform, `minutes` after the same moment on every platform; its id is that platform's own. */
const notice = (origin: string, minutes: number, at: number): InboxItemView => ({
  inbox_id: `in_${hostOf(origin)}_${at}`,
  space_id: spaceOn(origin),
  category: 'assign_mention',
  event_type: 'work.assigned',
  object_uri: `obj:work:${spaceOn(origin)}:w_${at}`,
  title: `于 ${hostOf(origin)}`,
  summary: '',
  actor_id: null,
  payload: {},
  read_at: null,
  created_at: new Date(1_760_000_000_000 + minutes * 60_000).toISOString(),
})

const inboxOn = (origin: string, ...minutes: number[]): InboxPageView => ({
  items: minutes.map((minute, index) => notice(origin, minute, index + 1)),
  unread: { total: minutes.length, approval: 0, assign_mention: minutes.length, invite_system: 0 },
})

type Say = (asked: Asked) => Response | Promise<Response | undefined> | undefined

/**
 * The platforms, as a test answers them: each knows who the account is on it
 * — by one Space of its own — and holds everything that was asked of it.
 * `say` speaks first, where a test has something of its own to say.
 */
function platforms(say?: Say): { asked: Asked[]; fetchImpl: typeof fetch } {
  const asked: Asked[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    const one: Asked = {
      origin: url.origin,
      method: init?.method ?? 'GET',
      path: url.pathname.slice(API.length),
      query: url.searchParams,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      token: new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? null,
    }
    asked.push(one)
    const own = await say?.(one)
    if (own) return own
    const space = /^\/spaces\/([^/]+)\/tree$/.exec(one.path)?.[1]
    if (one.path === '/me') return json(meOn(one.origin))
    if (one.path === '/inbox')
      return json(inboxOn(one.origin, ...(one.origin === TEAM ? [1, 12] : [2, 11])))
    if (space)
      return json({
        space_id: space,
        name: space,
        rooms: [],
        collections: [],
        pages: [],
        projects: [],
        drive: [],
      })
    if (one.path === '/objects/resolve-cards')
      return json({
        cards: (one.body as { uris: string[] }).uris.map((uri) => ({
          object_uri: uri,
          state: 'ok',
          title: `${one.origin} ${uri}`,
        })),
      })
    if (one.path === '/actions')
      return json({ result: { ...(one.body as object), by: one.origin } })
    if (one.path.startsWith('/inbox/')) return new Response(null, { status: 204 })
    return json({})
  }
  return { asked, fetchImpl }
}

/**
 * A page on `TEAM`, connected on the platforms it kept, with a browser's
 * `fetch` behind every account. `say` answers for the platforms;
 * `remote` makes the session opened on another platform, as the page would.
 */
async function openedOn(
  kept: readonly unknown[] = [],
  say?: Say,
  home: Held = sessionAt(TEAM),
  remote: (origin: string) => Held = sessionAt,
): Promise<{
  registry: ConnectedAccountRegistry
  keep: Keep
  asked: Asked[]
  told: ReturnType<typeof vi.fn>
  sessions: Map<string, Held>
  hosts: KeptHost[]
}> {
  const keep = new Keep()
  keep.setItem(KEPT, JSON.stringify(kept))
  const world = platforms(say)
  vi.stubGlobal('fetch', world.fetchImpl)
  const sessions = new Map<string, Held>([[TEAM, home]])
  const hosts: KeptHost[] = []
  const registry = new ConnectedAccountRegistry({
    keep,
    home,
    remote: (host) => {
      hosts.push(host)
      const made = remote(host.origin)
      sessions.set(host.origin, made)
      return made
    },
  })
  const told = vi.fn()
  registry.subscribe(told)
  return { registry, keep, asked: world.asked, told, sessions, hosts }
}

/** What was asked of one platform, as `METHOD /path`. */
const askedOn = (asked: Asked[], origin: string, what: string): Asked[] =>
  asked.filter((one) => one.origin === origin && `${one.method} ${one.path}` === what)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a platform’s address, as the person wrote it', () => {
  it.each([
    ['https://oss.org', 'https://oss.org'],
    ['  https://oss.org/  ', 'https://oss.org'],
    ['http://127.0.0.1:8443', 'http://127.0.0.1:8443'],
    ['http://localhost:5173', 'http://localhost:5173'],
    ['http://[::1]:8443', 'http://[::1]:8443'],
    // The platform, wherever on it the address was copied from.
    ['https://oss.org/platform-ui/', 'https://oss.org'],
  ])('is https, or this machine’s own http (%s)', (written, origin) => {
    expect(platformAt(written)).toBe(origin)
  })

  it.each([
    'oss.org',
    'http://oss.org',
    'ftp://oss.org',
    'https://nick:secret@oss.org',
    'https://oss.org?token=1',
    'https://oss.org#token',
    'file:///tmp/platform',
  ])('is nothing a token could be sent to (%s)', (written) => {
    expect(platformAt(written)).toBeUndefined()
  })
})

describe('the accounts a page is connected as', () => {
  it('holds the page’s own account first, and every platform it was connected on before, each with a session of its own', async () => {
    const { registry, sessions, hosts, keep } = await openedOn([
      { origin: OSS, client_id: 'my-web' },
    ])
    expect(hosts).toEqual([{ origin: OSS, client_id: 'my-web' }])
    expect(
      registry
        .all()
        .map((one) => [one.source, one.origin, one.session === sessions.get(one.origin)]),
    ).toEqual([
      ['page', TEAM, true],
      ['remote', OSS, true],
    ])
    expect(registry.home()).toBe(registry.all()[0])
    expect(registry.find(OSS)?.clientId).toBe('my-web')
    expect(registry.find('https://nowhere.io')).toBeUndefined()
    // Each account's client presents that account's token, on that account's platform.
    expect(await registry.find(OSS)?.client.bearer.token()).toBe(`tok@${OSS}`)
    expect(registry.find(OSS)?.client.api('/me')).toBe(`${OSS}${API}/me`)
    // Nothing is kept afresh for what was only read.
    expect(JSON.parse(keep.getItem(KEPT) ?? 'null')).toEqual([{ origin: OSS, client_id: 'my-web' }])
  })

  it('calls the account a desktop handed out the desktop’s', async () => {
    const { registry } = await openedOn(
      [],
      undefined,
      sessionAt('http://127.0.0.1:51234', 'desktop'),
    )
    expect(registry.home().source).toBe('desktop')
    expect(registry.home().id).toBe('http://127.0.0.1:51234')
  })

  it('passes over what was kept that is not a platform', async () => {
    for (const kept of [[null], [{ client_id: 'x' }], [{ origin: 7 }], ['https://oss.org']])
      expect((await openedOn(kept)).registry.all(), JSON.stringify(kept)).toHaveLength(1)
    const { registry } = await openedOn([
      {},
      { origin: 'https://one.io' },
      { origin: 'https://two.io' },
    ])
    expect(registry.all().map((one) => one.origin)).toEqual([
      TEAM,
      'https://one.io',
      'https://two.io',
    ])
  })

  it('says nothing of an account until it is read', async () => {
    const { registry, told } = await openedOn([{ origin: OSS }])
    expect(registry.all().map((one) => [one.state, one.me, one.failure])).toEqual([
      ['unread', null, null],
      ['unread', null, null],
    ])
    expect(told).toHaveBeenCalledTimes(0)
    expect(() => registry.me()).toThrow()
  })

  it('reads who the account is on every platform at once, and is told as each is read', async () => {
    const { registry, told, asked } = await openedOn([{ origin: OSS }])
    await registry.refresh()
    expect(registry.all().map((one) => one.state)).toEqual(['live', 'live'])
    expect(registry.home().me?.account.home_domain).toBe('team-a.com')
    expect(registry.find(OSS)?.me?.account.home_domain).toBe('oss.org')
    expect(askedOn(asked, TEAM, 'GET /me')[0]?.token).toBe(`tok@${TEAM}`)
    expect(askedOn(asked, OSS, 'GET /me')[0]?.token).toBe(`tok@${OSS}`)
    // Once as each account is read.
    expect(told).toHaveBeenCalledTimes(2)
    expect(registry.getSnapshot()).toBe(registry.all())
  })

  it('reads once however many asks to read arrive together', async () => {
    const { registry, asked } = await openedOn([{ origin: OSS }])
    await Promise.all([registry.refresh(), registry.refresh(), registry.refresh()])
    expect(asked.filter((one) => one.path === '/me')).toHaveLength(2)
    await registry.refresh()
    expect(asked.filter((one) => one.path === '/me')).toHaveLength(4)
  })

  it('says of an account whose session ran out, and of one that is not reached, and lets the others stand', async () => {
    let down = true
    const { registry, asked } = await openedOn([{ origin: OSS }, { origin: THIRD }], (asked) => {
      if (asked.origin === OSS)
        return json({ error: { code: 'invalid_token', message: 'run out' } }, 401)
      if (asked.origin === THIRD && down) throw new TypeError('fetch failed')
      return undefined
    })
    await registry.refresh()
    const [own, oss, third] = registry.all()
    expect(own?.state).toBe('live')
    expect([oss?.state, oss?.failure?.kind]).toEqual(['expired', 'auth'])
    expect([third?.state, third?.failure?.kind]).toEqual(['failed', 'offline'])
    // What is every account's is what could be read.
    expect(registry.me().spaces.map((one) => one.space_id)).toEqual([spaceOn(TEAM)])
    // A platform that was not reached is asked again, and stands when it answers.
    down = false
    await registry.refresh()
    expect(registry.find(THIRD)?.state).toBe('live')
    expect(registry.find(OSS)?.state).toBe('expired')
    expect(registry.me().spaces.map((one) => one.space_id)).toEqual([spaceOn(TEAM), spaceOn(THIRD)])
    expect(askedOn(asked, OSS, 'GET /me')).toHaveLength(2)
  })

  it('reads the answer a provider left for the one session a sign-in was begun for', async () => {
    const { registry, sessions, asked } = await openedOn([{ origin: OSS }])
    const home = sessions.get(TEAM)!
    const remote = sessions.get(OSS)!
    expect(await registry.resume()).toBe(false)
    expect([home.read, remote.read]).toEqual([0, 0])
    remote.begun = true
    expect(remote.pending()).toBe(true)
    expect(await registry.resume()).toBe(true)
    // Read for that session — the other platforms' were begun for nothing — and then who the account is again.
    expect([home.read, remote.read]).toEqual([0, 1])
    expect(remote.pending()).toBe(false)
    expect(asked.filter((one) => one.path === '/me')).toHaveLength(2)
  })

  it('only routes a Space through a known membership', async () => {
    const { registry } = await openedOn([{ origin: OSS }])
    expect(() => registry.forSpace(spaceOn(OSS))).toThrow('unresolved_space')
    await registry.refresh()
    expect(registry.inSpace(spaceOn(OSS))?.origin).toBe(OSS)
    expect(registry.inSpace(spaceOn(TEAM))?.origin).toBe(TEAM)
    expect(registry.inSpace('sp_other')).toBeUndefined()
    expect(registry.inSpace(null)).toBeUndefined()
    expect(() => registry.forSpace('sp_other')).toThrow('unresolved_space')
    expect(registry.forSpace(null)).toBe(registry.home())
    // An address is read by the Space it names, of whichever kind.
    for (const uri of [
      `space:${spaceOn(OSS)}`,
      `obj:doc:${spaceOn(OSS)}:d_1`,
      `project:${spaceOn(OSS)}:prj_1`,
    ]) {
      expect(registry.forUri(uri).origin, uri).toBe(OSS)
      expect(registry.ownerOfUri(uri)?.origin, uri).toBe(OSS)
    }
    for (const uri of [`space:${spaceOn(TEAM)}`, `obj:im:${spaceOn(TEAM)}:r_1`]) {
      expect(registry.forUri(uri).origin, uri).toBe(TEAM)
    }
    expect(registry.ownerOfUri('not an address')).toBeUndefined()
  })
})

describe('connecting another platform', () => {
  it('connects it by its address, keeps it, and leaves to sign in to it', async () => {
    const { registry, hosts, sessions, keep, told } = await openedOn()
    await registry.connect(' https://oss.org/ ', ' my-web ')
    expect(hosts).toEqual([{ origin: OSS, client_id: 'my-web' }])
    // Left for that platform's provider, and kept before: the page it comes back to knows it left.
    expect(sessions.get(OSS)?.again).toBe(1)
    expect(JSON.parse(keep.getItem(KEPT) ?? 'null')).toEqual([{ origin: OSS, client_id: 'my-web' }])
    expect(registry.all().map((one) => [one.source, one.origin, one.state])).toEqual([
      ['page', TEAM, 'unread'],
      ['remote', OSS, 'unread'],
    ])
    expect(told).toHaveBeenCalledTimes(1)
  })

  it('says the page is the platform’s own client where the person said nothing', async () => {
    const { registry, hosts, keep } = await openedOn()
    await registry.connect(OSS)
    expect(hosts).toEqual([{ origin: OSS }])
    expect(registry.find(OSS)?.clientId).toBeUndefined()
    expect(JSON.parse(keep.getItem(KEPT) ?? 'null')).toEqual([{ origin: OSS }])
  })

  it.each([
    ['http://oss.org', 'not_a_platform_address'],
    ['oss.org', 'not_a_platform_address'],
    ['', 'not_a_platform_address'],
    [TEAM, 'already_connected'],
  ])('refuses %s, and connects nothing', async (written, code) => {
    const { registry, hosts, keep, told } = await openedOn()
    await expect(registry.connect(written)).rejects.toMatchObject({ code })
    expect(registry.all()).toHaveLength(1)
    expect(hosts).toHaveLength(0)
    expect(keep.getItem(KEPT)).toBe('[]')
    expect(told).toHaveBeenCalledTimes(0)
  })

  it('does not keep a platform it did not leave for', async () => {
    const { registry, hosts, keep, told } = await openedOn(
      [],
      undefined,
      sessionAt(TEAM),
      (origin) => ({
        ...sessionAt(origin),
        signInAgain: async () => {
          throw new Error('the browser would not leave')
        },
      }),
    )
    await expect(registry.connect(OSS)).rejects.toThrow('the browser would not leave')
    // A session was opened for it, and is let go: the platform is not connected after all.
    expect(hosts).toEqual([{ origin: OSS }])
    expect(registry.all()).toHaveLength(1)
    expect(registry.find(OSS)).toBeUndefined()
    expect(keep.getItem(KEPT)).toBe('[]')
    expect(told).toHaveBeenCalledTimes(2)
  })

  it('signs out of one platform and forgets it, and touches none of the others', async () => {
    const { registry, sessions, asked, keep } = await openedOn([{ origin: OSS }, { origin: THIRD }])
    await registry.refresh()
    const page = await registry.inbox()
    await registry.disconnect(OSS)
    expect(sessions.get(OSS)?.ended).toBe(1)
    expect(sessions.get(TEAM)?.ended).toBe(0)
    expect(sessions.get(THIRD)?.ended).toBe(0)
    expect(registry.all().map((one) => one.origin)).toEqual([TEAM, THIRD])
    expect(JSON.parse(keep.getItem(KEPT) ?? 'null')).toEqual([{ origin: THIRD }])
    // A notice it brought is marked nowhere it is not connected any more.
    const fromOss = page.items.find((one) => one.title === '于 oss.org')!
    await expect(registry.inboxMark('read', [fromOss.inbox_id])).rejects.toThrow('unknown_notice')
    expect(asked.filter((one) => one.path === '/inbox/read')).toHaveLength(0)
  })

  it('keeps the page’s own account, asked to or not', async () => {
    const { registry, sessions } = await openedOn([{ origin: OSS }])
    await registry.disconnect(TEAM)
    expect(registry.all().map((one) => one.origin)).toEqual([TEAM, OSS])
    expect(sessions.get(TEAM)?.ended).toBe(0)
  })

  it('signs an account in again by its own session, and by no other', async () => {
    const { registry, sessions } = await openedOn([{ origin: OSS }])
    await registry.signInAgain(OSS)
    expect(sessions.get(OSS)?.again).toBe(1)
    expect(sessions.get(TEAM)?.again).toBe(0)
    await registry.signInAgain('https://nowhere.io')
    expect(sessions.get(OSS)?.again).toBe(1)
  })
})

describe('the inbox of every account', () => {
  /** A page on `TEAM` and on `OSS`, both read. */
  const connected = async (say?: Say) => {
    const world = await openedOn([{ origin: OSS }], say)
    await world.registry.refresh()
    return world
  }

  it('asks every account at once, and brings the notices together newest first', async () => {
    const { registry, asked } = await connected()
    const page = await registry.inbox()
    expect(askedOn(asked, TEAM, 'GET /inbox')[0]?.token).toBe(`tok@${TEAM}`)
    expect(askedOn(asked, OSS, 'GET /inbox')[0]?.token).toBe(`tok@${OSS}`)
    expect(page.items.map((one) => [one.title, one.inbox_id])).toEqual([
      ['于 team-a.com', 'in_team-a.com_2'],
      ['于 oss.org', 'in_oss.org_2'],
      ['于 oss.org', 'in_oss.org_1'],
      ['于 team-a.com', 'in_team-a.com_1'],
    ])
    expect(page.unread).toEqual({ total: 4, approval: 0, assign_mention: 4, invite_system: 0 })
    expect(registry.unreadable).toEqual([])
  })

  it('asks each for the same things', async () => {
    const { registry, asked } = await connected()
    await registry.inbox({ unread: true, limit: 5, category: 'approval' })
    for (const origin of [TEAM, OSS]) {
      const query = askedOn(asked, origin, 'GET /inbox')[0]?.query
      expect(query?.get('unread'), origin).toBe('true')
      expect(query?.get('limit'), origin).toBe('5')
      expect(query?.get('category'), origin).toBe('approval')
    }
  })

  it('says of an account whose inbox could not be read, and shows the others', async () => {
    let refusing = true
    const { registry } = await connected((asked) =>
      asked.origin === OSS && asked.path === '/inbox' && refusing
        ? json({ error: { code: 'forbidden', message: 'no' } }, 403)
        : undefined,
    )
    const page = await registry.inbox()
    expect(page.items.map((one) => one.title)).toEqual(['于 team-a.com', '于 team-a.com'])
    expect(registry.unreadable.map((one) => [one.account.origin, one.failure.kind])).toEqual([
      [OSS, 'forbidden'],
    ])
    // Said of only for as long as it is so.
    refusing = false
    await registry.inbox()
    expect(registry.unreadable).toEqual([])
  })

  it('marks a notice where it came from, as the account it came from', async () => {
    const { registry, asked } = await connected()
    const page = await registry.inbox()
    const fromOss = page.items.find((one) => one.title === '于 oss.org')!
    const fromTeam = page.items.find((one) => one.title === '于 team-a.com')!
    await expect(registry.inboxMark('read', ['in_nowhere_1'])).rejects.toThrow('unknown_notice')
    await registry.inboxMark('read', [fromOss.inbox_id, fromTeam.inbox_id])
    expect(askedOn(asked, OSS, 'POST /inbox/read').map((one) => [one.token, one.body])).toEqual([
      [`tok@${OSS}`, { inbox_ids: [fromOss.inbox_id] }],
    ])
    expect(askedOn(asked, TEAM, 'POST /inbox/read').map((one) => one.body)).toEqual([
      { inbox_ids: [fromTeam.inbox_id] },
    ])
  })

  it('with no notice named, marks every notice of every account whose session stands', async () => {
    const { registry, asked } = await connected()
    await registry.inboxMark('archive')
    expect(askedOn(asked, TEAM, 'POST /inbox/archive')[0]?.body).toEqual({})
    expect(askedOn(asked, OSS, 'POST /inbox/archive')[0]?.body).toEqual({})
  })

  it('does not mark anything on a platform whose session ran out', async () => {
    const { registry, asked } = await connected((asked) =>
      asked.origin === OSS
        ? json({ error: { code: 'invalid_token', message: 'run out' } }, 401)
        : undefined,
    )
    await registry.inboxMark('read')
    expect(askedOn(asked, TEAM, 'POST /inbox/read')).toHaveLength(1)
    expect(askedOn(asked, OSS, 'POST /inbox/read')).toHaveLength(0)
  })

  it('says when a platform refuses the mark, after asking the others all the same', async () => {
    const { registry, asked } = await connected((asked) =>
      asked.origin === OSS && asked.path === '/inbox/read'
        ? json({ error: { code: 'forbidden', message: 'no' } }, 403)
        : undefined,
    )
    const page = await registry.inbox()
    const fromOss = page.items.find((one) => one.title === '于 oss.org')!
    const fromTeam = page.items.find((one) => one.title === '于 team-a.com')!
    await expect(
      registry.inboxMark('read', [fromTeam.inbox_id, fromOss.inbox_id]),
    ).rejects.toMatchObject({
      kind: 'forbidden',
    })
    expect(askedOn(asked, TEAM, 'POST /inbox/read')).toHaveLength(1)
    expect(askedOn(asked, OSS, 'POST /inbox/read')).toHaveLength(1)
  })
})

describe('what is asked of the platform', () => {
  /** A page on `TEAM`, connected on `OSS`; both read, and a Space of the page's own being shown. */
  const connected = async () => {
    const world = await openedOn([{ origin: OSS }])
    await world.registry.refresh()
    const routed = new RoutedClient(world.registry)
    routed.show(spaceOn(TEAM))
    return { ...world, routed }
  }
  /** The tokens every ask of one kind went with. */
  const went = (asked: Asked[], what: string): (string | null)[] =>
    asked.filter((one) => `${one.method} ${one.path}` === what).map((one) => one.token)
  const on = (asked: Asked[], origin: string): Asked[] =>
    asked.filter((one) => one.origin === origin)

  it('requires an explicit member session for ambiguous sends and decisions and never substitutes another after disconnect', async () => {
    const id = spaceOn(TEAM)
    const { registry, asked } = await openedOn([{ origin: OSS }], (one) =>
      one.origin === OSS && one.path === '/me'
        ? json({ ...meOn(OSS), spaces: meOn(TEAM).spaces })
        : undefined,
    )
    await registry.refresh()
    const client = new RoutedClient(registry)
    const send = () => client.say(`obj:im:${id}:design`, 'hello')
    const approve = () => client.run(`proposal:${id}:p1`, 'proposal.approve')
    await expect(send()).rejects.toMatchObject({ code: 'choose_account' })
    await expect(approve()).rejects.toMatchObject({ code: 'choose_account' })
    await expect(client.say('obj:im:unknown:r', 'hello')).rejects.toMatchObject({
      code: 'unresolved_space',
    })
    expect(went(asked, 'POST /actions')).toEqual([])
    registry.select(id, registry.find(OSS)!)
    await send()
    await approve()
    await registry.disconnect(OSS)
    await expect(send()).rejects.toMatchObject({ code: 'choose_account' })
    await expect(approve()).rejects.toMatchObject({ code: 'choose_account' })
    expect(went(asked, 'POST /actions')).toEqual([`tok@${OSS}`, `tok@${OSS}`])
  })

  it('shows the first inbox before a slow host answers, and keeps colliding notice IDs separate', async () => {
    let finish!: () => void
    const slow = new Promise<void>((resolve) => {
      finish = resolve
    })
    const { registry, asked } = await openedOn([{ origin: OSS }], async (one) => {
      if (one.path !== '/inbox') return
      if (one.origin === OSS) await slow
      const page = inboxOn(one.origin, 1)
      page.items[0]!.inbox_id = 'shared'
      return json(page)
    })
    await registry.refresh()
    const pages: InboxPageView[] = []
    const pending = registry.inbox({}, (page) => pages.push(page))
    await vi.waitFor(() => expect(pages).toHaveLength(1))
    expect(registry.source(pages[0]!.items[0]!)?.origin).toBe(TEAM)
    finish()
    const all = await pending
    expect(all.items.map((item) => registry.source(item)?.origin)).toEqual([TEAM, OSS])
    await expect(registry.inboxMark('read', ['shared'])).rejects.toThrow('unknown_notice')
    expect(went(asked, 'POST /inbox/read')).toEqual([])
  })

  it('distinguishes a missing write acknowledgement from an unreadable history', async () => {
    const { registry, asked } = await openedOn([], (one) => {
      if (one.path === '/actions') throw new TypeError('connection lost')
      return undefined
    })
    await registry.refresh()
    const client = new RoutedClient(registry)
    const room = `obj:im:${spaceOn(TEAM)}:design`
    await expect(client.say(room, 'hello')).rejects.toMatchObject({ code: 'response_lost' })
    await registry.refresh()
    await expect(client.chat(room)).rejects.toMatchObject({ code: 'offline' })
    expect(went(asked, 'POST /actions')).toHaveLength(2)
  })

  it('is every account’s Spaces that the page says it is in, and the page’s own account', async () => {
    const { routed } = await connected()
    const me = await routed.me()
    expect(me.account.home_domain).toBe('team-a.com')
    expect(me.spaces.map((one) => one.space_id)).toEqual([spaceOn(TEAM), spaceOn(OSS)])
  })

  it('is asked of the account that owns the Space, read off the path', async () => {
    const { routed, asked } = await connected()
    const tree = await routed.call<{ space_id: string }>('GET', `/spaces/${spaceOn(OSS)}/tree`)
    expect(tree.space_id).toBe(spaceOn(OSS))
    expect(went(asked, `GET /spaces/${spaceOn(OSS)}/tree`)).toEqual([`tok@${OSS}`])
    await routed.call('GET', `/drive/${spaceOn(OSS)}/n_1/content`)
    expect(went(asked, `GET /drive/${spaceOn(OSS)}/n_1/content`)).toEqual([`tok@${OSS}`])
    await routed.fetchFile(spaceOn(OSS), 'n_1')
    expect(went(asked, `GET /drive/${spaceOn(OSS)}/n_1/content`)).toHaveLength(2)
    expect(routed.fileUrl(spaceOn(OSS), 'n_1')).toBe(
      `${OSS}${API}/drive/${spaceOn(OSS)}/n_1/content`,
    )
    // What names no Space goes to the page's own account.
    expect(routed.fileUrl(spaceOn(TEAM), 'n_1')).toBe(
      `${TEAM}${API}/drive/${spaceOn(TEAM)}/n_1/content`,
    )
  })

  it('— read off the query', async () => {
    const { routed, asked } = await connected()
    await routed.search(spaceOn(OSS), '巡检', 8)
    expect(went(asked, 'GET /search')).toEqual([`tok@${OSS}`])
    await routed.projection(`obj:doc:${spaceOn(OSS)}:d_1`)
    expect(went(asked, 'GET /objects/projection')).toEqual([`tok@${OSS}`])
    await routed.capabilities()
    expect(went(asked, 'GET /host/capabilities')).toEqual([`tok@${TEAM}`])
  })

  it('— read off the body', async () => {
    const { routed, asked } = await connected()
    await routed.call('POST', '/actions', {
      json: { target: `space:${spaceOn(OSS)}`, action: 'space.leave' },
    })
    expect(went(asked, 'POST /actions')).toEqual([`tok@${OSS}`])
    await routed.chat(`obj:im:${spaceOn(OSS)}:r_1`, 4, 5)
    expect(went(asked, 'POST /actions')).toEqual([`tok@${OSS}`, `tok@${OSS}`])
    expect(on(asked, OSS).at(-1)?.body).toEqual({
      target: `obj:im:${spaceOn(OSS)}:r_1`,
      action: 'im.messages',
      input: { since_seq: 4, limit: 5 },
    })
    await routed.say(`obj:im:${spaceOn(TEAM)}:r_1`, '好')
    expect(went(asked, 'POST /actions').at(-1)).toBe(`tok@${TEAM}`)
  })

  it('follows the Space being shown', async () => {
    const { routed, asked } = await connected()
    routed.show(spaceOn(OSS))
    await routed.tree(spaceOn(OSS))
    await routed.govern(spaceOn(OSS), 'space.rename', { name: 'OSS' })
    expect(went(asked, `GET /spaces/${spaceOn(OSS)}/tree`)).toEqual([`tok@${OSS}`])
    expect(went(asked, `POST /spaces/${spaceOn(OSS)}/governance`)).toEqual([`tok@${OSS}`])
    expect(on(asked, OSS).at(-1)?.body).toEqual({ action: 'space.rename', params: { name: 'OSS' } })
    // What names no Space is the account's whose Space is being shown.
    await routed.createSpace({ name: '新' })
    expect(went(asked, 'POST /spaces')).toEqual([`tok@${OSS}`])
    // An address is that account's that is in its Space, wherever the person is.
    await routed.help(`space:${spaceOn(TEAM)}`)
    expect(went(asked, 'GET /actions/help')).toEqual([`tok@${TEAM}`])
    await routed.links(`obj:work:${spaceOn(TEAM)}:w_1`)
    expect(went(asked, 'GET /objects/graph')).toEqual([`tok@${TEAM}`])
  })

  it('gives the editor the session of the account that owns the document', async () => {
    const { routed } = await connected()
    const own = routed.sessionOf(`obj:doc:${spaceOn(OSS)}:d_1`)
    expect(own.origin).toBe(OSS)
    expect(own.collabUrl()).toBe(`wss://${hostOf(OSS)}/ws/collab`)
    expect(await own.bearer.token()).toBe(`tok@${OSS}`)
    expect(() => routed.sessionOf('')).toThrow('unresolved_space')
    expect(() => routed.sessionOf('nonsense')).toThrow('unresolved_space')
  })

  it('asks for cards on each platform, and answers them in the order they were given', async () => {
    const { routed, asked } = await connected()
    const uris = [
      `obj:doc:${spaceOn(OSS)}:d_1`,
      `obj:doc:${spaceOn(TEAM)}:d_1`,
      `obj:work:${spaceOn(OSS)}:w_1`,
      `obj:doc:${spaceOn(TEAM)}:d_2`,
    ]
    const cards = await routed.cards(uris)
    expect(cards.map((one) => one.title)).toEqual([
      `${OSS} ${uris[0]}`,
      `${TEAM} ${uris[1]}`,
      `${OSS} ${uris[2]}`,
      `${TEAM} ${uris[3]}`,
    ])
    expect(went(asked, 'POST /objects/resolve-cards')).toEqual([`tok@${OSS}`, `tok@${TEAM}`])
    expect(
      asked
        .filter((one) => one.path === '/objects/resolve-cards')
        .map((one) => (one.body as { uris: string[] }).uris),
    ).toEqual([
      [uris[0], uris[2]],
      [uris[1], uris[3]],
    ])
    expect(await routed.cards([])).toEqual([])
  })

  it('keeps the rest of what is asked of a Space on the account that owns the Space', async () => {
    const { routed, asked } = await connected()
    await routed.upload(spaceOn(OSS), { name: 'a.txt', type: 'text/plain' }, new Blob(['a']))
    expect(went(asked, `POST /spaces/${spaceOn(OSS)}/drive/files`)).toEqual([`tok@${OSS}`])
    await routed.exportBundle(spaceOn(OSS))
    expect(went(asked, `POST /spaces/${spaceOn(OSS)}/export`)).toEqual([`tok@${OSS}`])
    await routed.importStatus(spaceOn(OSS))
    await routed.importCommit(spaceOn(OSS), {})
    await routed.importActivate(spaceOn(OSS))
    await routed.importDiscard(spaceOn(OSS))
    await routed.migration(spaceOn(OSS))
    await routed.migrationComplete(spaceOn(OSS), {})
    await routed.migrationCancel(spaceOn(OSS))
    // Not one of them was asked of the page's own platform.
    expect(on(asked, TEAM).map((one) => one.path)).toEqual(['/me'])
    expect(on(asked, OSS).filter((one) => one.path !== '/me')).toHaveLength(9)
  })
})

describe('what is learnt of an account while the page is open', () => {
  /** A page on `TEAM` and on `OSS`, both read; what `OSS` answers to anything but who the account is is the test's to say. */
  const connected = async (say: Say = () => undefined) => {
    const world = await openedOn([{ origin: OSS }], say)
    await world.registry.refresh()
    return { ...world, home: world.registry.home(), oss: world.registry.find(OSS)! }
  }
  const treeOf = (oss: ConnectedAccount): Promise<unknown> => oss.client.tree(spaceOn(OSS))

  it('a session that ran out is said of its own account, and of no other, as soon as the platform says so', async () => {
    let answer: 'forbidden' | 'run out' = 'forbidden'
    const { home, oss, told } = await connected((asked) => {
      if (asked.origin !== OSS || asked.path === '/me') return undefined
      return answer === 'run out'
        ? json({ error: { code: 'invalid_token', message: 'run out' } }, 401)
        : json({ error: { code: 'forbidden', message: 'no' } }, 403)
    })
    // A refusal of anything else says nothing of the session.
    await expect(treeOf(oss)).rejects.toMatchObject({ kind: 'forbidden' })
    expect(oss.state).toBe('live')
    answer = 'run out'
    await expect(treeOf(oss)).rejects.toMatchObject({ kind: 'auth' })
    expect([oss.state, oss.failure?.kind]).toEqual(['expired', 'auth'])
    expect(home.state).toBe('live')
    // Told once more, as it is said.
    expect(told).toHaveBeenCalledTimes(3)
  })

  it('a session that ran out is said of its account before anything is asked of the platform', async () => {
    const { oss, home, told } = await connected()
    // The session has nothing to present: as a session beside others refuses, and does not leave.
    ;(oss.session as Held).bearer.token = async () => {
      throw new PlatformFailure(401, 'session_run_out', 'session_run_out')
    }
    await expect(treeOf(oss)).rejects.toMatchObject({ code: 'session_run_out' })
    expect(oss.state).toBe('expired')
    expect(home.state).toBe('live')
    expect(told).toHaveBeenCalledTimes(3)
  })

  it('a platform that is not reached is said of, and stands again as soon as it answers', async () => {
    let down = false
    const { home, oss, told } = await connected((asked) => {
      if (asked.origin === OSS && down) throw new TypeError('fetch failed')
      return undefined
    })
    down = true
    await expect(treeOf(oss)).rejects.toMatchObject({ kind: 'offline' })
    expect([oss.state, oss.failure?.kind]).toEqual(['failed', 'offline'])
    expect(home.state).toBe('live')
    expect(told).toHaveBeenCalledTimes(3)
    // Asked again and refused the same way, it is not told of again.
    await expect(treeOf(oss)).rejects.toMatchObject({ kind: 'offline' })
    expect(told).toHaveBeenCalledTimes(3)
    down = false
    await treeOf(oss)
    expect([oss.state, oss.failure]).toEqual(['live', null])
    expect(told).toHaveBeenCalledTimes(4)
  })

  it('is told of what a platform says of the account’s own inbox, and marks only what stands', async () => {
    let refusing = false
    const { registry, oss, asked } = await connected((asked) =>
      asked.origin === OSS && refusing
        ? json({ error: { code: 'invalid_token', message: 'run out' } }, 401)
        : undefined,
    )
    refusing = true
    const page = await registry.inbox()
    // The inbox is every account's that could be read; the account that could not is said of, and now stands as run out.
    expect(page.items.map((one) => one.title)).toEqual(['于 team-a.com', '于 team-a.com'])
    expect(registry.unreadable.map((one) => one.account.origin)).toEqual([OSS])
    expect(oss.state).toBe('expired')
    await registry.inboxMark('read')
    expect(askedOn(asked, OSS, 'POST /inbox/read')).toHaveLength(0)
    expect(askedOn(asked, TEAM, 'POST /inbox/read')).toHaveLength(1)
  })
})

describe('what is asked before anything else is', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** A platform that says nothing at all. */
  const saying: Promise<Response> = new Promise<Response>(() => undefined)

  it('every account read once, whatever is asked of the platform after', async () => {
    const { registry, asked } = await openedOn([{ origin: OSS }], async (asked) => {
      if (asked.origin === OSS) await new Promise((done) => setTimeout(done, 20))
      return undefined
    })
    const once = registry.readOnce()
    // The same read, however many asks arrive while it is being made — and nothing more once it is made.
    expect(registry.readOnce()).toBe(once)
    expect(registry.all().map((one) => one.state)).toEqual(['unread', 'unread'])
    await once
    expect(registry.all().map((one) => one.state)).toEqual(['live', 'live'])
    expect(asked.filter((one) => one.path === '/me')).toHaveLength(2)
    await Promise.all([registry.readOnce(), registry.readOnce()])
    expect(asked.filter((one) => one.path === '/me')).toHaveLength(2)
  })

  it('not held up by a platform that says nothing: said of as not reached after a moment', async () => {
    vi.useFakeTimers()
    const { registry } = await openedOn([{ origin: OSS }], (asked) =>
      asked.origin === OSS ? saying : undefined,
    )
    const oss = registry.find(OSS)!
    const once = registry.readOnce()
    await vi.advanceTimersByTimeAsync(4_500)
    await once
    expect([registry.home().state, oss.state, oss.failure?.kind]).toEqual([
      'live',
      'failed',
      'offline',
    ])
  })

  it('every notice that was answered in time, where an inbox says nothing', async () => {
    let hanging = false
    const { registry } = await openedOn([{ origin: OSS }], (asked) =>
      asked.origin === OSS && asked.path === '/inbox' && hanging ? saying : undefined,
    )
    await registry.refresh()
    hanging = true
    vi.useFakeTimers()
    const read = registry.inbox()
    await vi.advanceTimersByTimeAsync(10_500)
    const page = await read
    expect(page.items.map((one) => one.title)).toEqual(['于 team-a.com', '于 team-a.com'])
    expect(registry.unreadable.map((one) => [one.account.origin, one.failure.kind])).toEqual([
      [OSS, 'offline'],
    ])
  })

  it('who the account is on a platform it was not read on, before the notices it brings are shown', async () => {
    let down = true
    const { registry } = await openedOn([{ origin: OSS }], (asked) => {
      if (asked.origin === OSS && down) throw new TypeError('fetch failed')
      return undefined
    })
    const oss = registry.find(OSS)!
    await registry.refresh()
    expect([oss.state, oss.me]).toEqual(['failed', null])
    // The platform answers by the time its inbox is asked for: who the account is there is read first,
    // so that what its notices name is asked of the account that owns it.
    down = false
    await registry.inbox()
    expect([oss.state, oss.me?.account.home_domain]).toEqual(['live', 'oss.org'])
  })
})
