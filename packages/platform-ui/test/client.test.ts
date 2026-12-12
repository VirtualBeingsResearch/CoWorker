/**
 * Everything the interface asks of a host: under `/platform/v1`, as the
 * account — with a token that is in a header and never in an address — and
 * with what went wrong read as the host said it, or as nothing having answered.
 */
import { describe, expect, it, vi } from 'vitest'
import { PlatformClient, refusalOf } from '../src/client/client.js'
import { API, COLLAB_PATH, EVENTS_PATH, kindOf, resourceOf } from '../src/client/protocol.js'

const ORIGIN = 'https://team.example'

interface Asked {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
  /** The body as text, when it was sent as text. */
  text: string
}

/** The host, as a test answers it: it holds everything that was asked of it. */
function host(answer: (asked: Asked) => Response | Promise<Response> = () => json({})): {
  asked: Asked[]
  fetchImpl: typeof fetch
} {
  const asked: Asked[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const one: Asked = {
      method: init?.method ?? 'GET',
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: Object.fromEntries([...new Headers(init?.headers)]),
      body: init?.body ?? null,
      text: typeof init?.body === 'string' ? init.body : '',
    }
    asked.push(one)
    return answer(one)
  }
  return { asked, fetchImpl }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

/** The account as far as a client knows it: where the platform is, and a token for each ask. */
interface Whose {
  origin: string
  kind: 'web'
  asks: number
  token(): Promise<string>
}

function bearerOf(origin = ORIGIN, tokens: string[] = []): Whose {
  const bearer: Whose = {
    origin,
    kind: 'web',
    asks: 0,
    async token() {
      bearer.asks += 1
      return tokens.shift() ?? 'tok'
    },
  }
  return bearer
}

const at = (one: Asked): string => `${one.method} ${one.url.replace(`${ORIGIN}${API}`, '')}`

describe('where the platform answers', () => {
  it('is under /platform/v1 of the host, and its channels are sockets of it', () => {
    expect(API).toBe('/platform/v1')
    expect(EVENTS_PATH).toBe('/ws/events')
    expect(COLLAB_PATH).toBe('/ws/collab')
    expect(resourceOf(ORIGIN)).toBe(`${ORIGIN}${API}`)
    const client = new PlatformClient(bearerOf(ORIGIN))
    expect(client.api('/me')).toBe(`${ORIGIN}${API}/me`)
    expect(client.eventsUrl()).toBe(`wss://team.example${EVENTS_PATH}`)
    expect(client.collabUrl()).toBe(`wss://team.example${COLLAB_PATH}`)
    const desktop = new PlatformClient(bearerOf('http://127.0.0.1:51234'))
    expect(desktop.eventsUrl()).toBe(`ws://127.0.0.1:51234${EVENTS_PATH}`)
  })

  it('follows a desktop host to where it says it is, each time it is asked', () => {
    const bearer = bearerOf('http://127.0.0.1:1')
    const client = new PlatformClient(bearer)
    expect(client.api('/me')).toBe(`http://127.0.0.1:1${API}/me`)
    bearer.origin = 'http://127.0.0.1:2'
    expect(client.api('/me')).toBe(`http://127.0.0.1:2${API}/me`)
  })

  it('asks as the account, and with a new token each time', async () => {
    const { asked, fetchImpl } = host()
    const bearer = bearerOf(ORIGIN, ['tok_1', 'tok_2'])
    const client = new PlatformClient(bearer, { fetchImpl, locale: () => 'zh-CN' })
    await client.call('GET', '/me')
    await client.call('GET', '/me')
    expect(asked.map((one) => one.headers['authorization'])).toEqual([
      'Bearer tok_1',
      'Bearer tok_2',
    ])
    expect(bearer.asks).toBe(2)
    for (const one of asked) {
      // The token is in a header, and in no address.
      expect(one.url).not.toContain('tok')
      expect(one.headers['accept']).toBe('application/json')
      expect(one.headers['accept-language']).toBe('zh-CN')
      expect(one.headers['x-request-id']).toMatch(/^ui_[0-9a-f]{16}$/)
      expect(one.headers['content-type']).toBeUndefined()
    }
    expect(asked[0]!.headers['x-request-id']).not.toBe(asked[1]!.headers['x-request-id'])
  })

  it('is asked as the page itself, and not as a method of the client', async () => {
    // A browser refuses its `fetch` when it is asked by anything but the page
    // ("Illegal invocation"), and every request would then read as offline.
    vi.stubGlobal('fetch', function (this: unknown): Promise<Response> {
      if (this !== undefined) return Promise.reject(new TypeError('Illegal invocation'))
      return Promise.resolve(json({ account: { display_name: 'Nick' } }))
    })
    try {
      const client = new PlatformClient(bearerOf(ORIGIN))
      await expect(client.me()).resolves.toMatchObject({ account: { display_name: 'Nick' } })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('carries a query only for what was given, and a language only where one is read', async () => {
    const { asked, fetchImpl } = host()
    const client = new PlatformClient(bearerOf(ORIGIN), { fetchImpl })
    await client.call('GET', '/inbox', {
      query: { limit: 20, unread: true, category: undefined, archived: false },
    })
    const url = new URL(asked[0]!.url)
    expect(url.pathname).toBe(`${API}/inbox`)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '20',
      unread: 'true',
      archived: 'false',
    })
    expect(asked[0]!.headers['accept-language']).toBeUndefined()
  })

  it('sends what is given as it was given', async () => {
    const { asked, fetchImpl } = host()
    const client = new PlatformClient(bearerOf(ORIGIN), { fetchImpl })
    await client.call('POST', '/actions', {
      json: { target: 'space:spc_1', action: 'space.doc.create' },
    })
    expect(asked[0]!.method).toBe('POST')
    expect(asked[0]!.headers['content-type']).toBe('application/json')
    expect(JSON.parse(asked[0]!.text)).toEqual({
      target: 'space:spc_1',
      action: 'space.doc.create',
    })
    await client.call('POST', '/x', {
      body: 'abc',
      headers: { 'content-type': 'text/plain', accept: 'text/plain' },
    })
    expect(asked[1]!.text).toBe('abc')
    expect(asked[1]!.headers['content-type']).toBe('text/plain')
    expect(asked[1]!.headers['accept']).toBe('text/plain')
    // What was given says what the body is; whose it is stays the account's.
    expect(asked[1]!.headers['authorization']).toBe('Bearer tok')
  })
})

describe('what came back', () => {
  it('is read as JSON, or as nothing when nothing was said', async () => {
    for (const answer of [
      (): Response => new Response(null, { status: 204 }),
      (): Response => new Response('', { status: 200 }),
      (): Response => new Response('not json', { status: 200 }),
    ]) {
      const { fetchImpl } = host(answer)
      await expect(
        new PlatformClient(bearerOf(ORIGIN), { fetchImpl }).call('POST', '/x'),
      ).resolves.toBeUndefined()
    }
  })

  it('says only that nothing answered, when nothing did', async () => {
    const { asked, fetchImpl } = host(() => {
      throw new TypeError('Failed to fetch')
    })
    const client = new PlatformClient(bearerOf(ORIGIN), { fetchImpl })
    await expect(client.call('GET', '/me')).rejects.toMatchObject({
      status: 0,
      code: 'offline',
      kind: 'offline',
    })
    expect(asked).toHaveLength(1)
  })

  it('reads a refusal as the host said it', async () => {
    const { asked, fetchImpl } = host(() =>
      json(
        {
          error: { code: 'space_migration_pending', message: 'Moving.', details: { by: 'acc_1' } },
        },
        409,
        { 'x-request-id': 'req_7' },
      ),
    )
    const client = new PlatformClient(bearerOf(ORIGIN), { fetchImpl })
    const refusal = await client.call('GET', '/spaces/spc_1/tree').catch((error: unknown) => error)
    expect(refusal).toMatchObject({
      name: 'PlatformFailure',
      status: 409,
      code: 'space_migration_pending',
      message: 'Moving.',
      details: { by: 'acc_1' },
      requestId: 'req_7',
      kind: 'moving',
    })
    expect(asked).toHaveLength(1)
  })

  it('reads a refusal that is not in the envelope by its status alone', async () => {
    const cases: [Response, Record<string, unknown>][] = [
      [
        new Response('<html>502</html>', { status: 502 }),
        { status: 502, code: 'not_answered', kind: 'refused' },
      ],
      [json({ error: 'nope' }, 403), { status: 403, code: 'not_answered', kind: 'forbidden' }],
      [
        json({ error: { code: 403, details: 'no' } }, 403),
        { status: 403, code: 'not_answered', details: {} },
      ],
      [
        json({ error: { code: 'no', message: 1 } }, 500),
        { status: 500, code: 'no', message: 'not_answered' },
      ],
    ]
    for (const [answer, read] of cases) {
      const { fetchImpl } = host(() => answer)
      await expect(
        new PlatformClient(bearerOf(ORIGIN), { fetchImpl }).call('GET', '/me'),
      ).rejects.toMatchObject(read)
    }
    expect(refusalOf(418, 'not an envelope', 'req_1')).toMatchObject({
      status: 418,
      code: 'not_answered',
      requestId: 'req_1',
    })
  })

  it.each([
    [0, 'anything', 'offline'],
    [401, 'token_expired', 'auth'],
    [403, 'forbidden', 'forbidden'],
    [404, 'not_found', 'missing'],
    [409, 'space_migration_pending', 'moving'],
    [200, 'space_migration_pending', 'moving'],
    [404, 'space_host_mismatch', 'missing'],
    [410, 'space_host_mismatch', 'gone'],
    [409, 'version_conflict', 'conflict'],
    [412, 'x', 'conflict'],
    [428, 'x', 'conflict'],
    [400, 'x', 'invalid'],
    [413, 'x', 'invalid'],
    [422, 'x', 'invalid'],
    [429, 'rate_limited', 'refused'],
    [500, 'x', 'refused'],
  ] as const)('%i %s is read as %s', (status, code, kind) => {
    expect(kindOf(status, code)).toBe(kind)
  })
})

describe('the asks', () => {
  it('each goes to its own address, in its own way', async () => {
    const CAPABILITIES = {
      kind: 'coworker',
      public_webhooks: true,
      oauth_issuer: null,
      external_login: false,
      storage: { dialect: 'sqlite', blob: 'local' },
      limits: { maxFileBytes: 1, maxSpaceBytes: 2 },
    }
    const CARD = { object_uri: 'obj:doc:spc_1:d_1', state: 'forbidden' }
    const byAddress: Record<string, () => Response> = {
      'GET /host/capabilities': () => json({ capabilities: CAPABILITIES }),
      'POST /objects/resolve-cards': () => json({ cards: [CARD] }),
      'POST /spaces/spc_1/export': () =>
        new Response(new Blob(['bundle']), { headers: { 'x-space-bundle-sha256': 'sha' } }),
      'POST /actions': () => json({ result: { uri: 'obj:doc:spc_1:d_1' } }),
      'POST /spaces': () => json({ space: { space_id: 'spc_2' } }),
      'POST /spaces/spc%201/drive/files': () => json({ node: { node_id: 'n_1' } }),
      'POST /spaces/spc_1/migration/complete': () => json({ state: 'gone' }),
      'POST /spaces/imports': () => json({ space_id: 'spc_9', stage: 'staged' }),
    }
    const { asked, fetchImpl } = host((one) => {
      const path = new URL(one.url).pathname.slice(API.length)
      return (byAddress[`${one.method} ${path}`] ?? (() => json({})))()
    })
    const client = new PlatformClient(bearerOf(ORIGIN), { fetchImpl })
    const uri = 'obj:doc:spc_1:d_1'

    await client.me()
    await client.revokeDevice('dev 1')
    expect(await client.capabilities()).toEqual(CAPABILITIES)
    await client.inbox({ category: 'approval', limit: 5 })
    await client.inboxMark('read', ['in_1'])
    await client.inboxMark('archive')
    await client.help('space:spc_1')
    expect(await client.run('space:spc_1', 'space.doc.create', { title: 'x' })).toEqual({ uri })
    await client.run('space:spc_1', 'space.info')
    await client.govern('spc_1', 'space.member.add', { account_id: 'acc_2' })
    await client.tree('spc/1')
    await client.projection(uri, ['comments', 'links'])
    await client.links(uri)
    expect(await client.cards([])).toEqual([])
    expect(await client.cards([uri])).toEqual([CARD])
    expect(await client.createSpace({ name: 'Design' })).toEqual({ space: { space_id: 'spc_2' } })
    expect(
      await client.upload('spc 1', { name: 'a.txt', type: 'text/plain' }, new Blob(['abc'])),
    ).toEqual({
      node: { node_id: 'n_1' },
    })
    expect(await client.fetchFile('spc 1', 'n 1')).toBeInstanceOf(Response)
    expect(await client.exportBundle('spc_1')).toMatchObject({ sha256: 'sha' })
    await client.importBundle(new Blob(['bundle']))
    await client.importStatus('spc_1')
    await client.importCommit('spc_1', { acc_old: 'acc_new' })
    await client.importActivate('spc_1')
    await client.importDiscard('spc_1')
    await client.migration('spc_1')
    expect(await client.migrationComplete('spc_1', { receipt: 'r' })).toEqual({ state: 'gone' })
    await client.migrationCancel('spc_1')

    expect(asked.map(at)).toEqual([
      'GET /me',
      'POST /me/devices/dev%201/revoke',
      'GET /host/capabilities',
      'GET /inbox?category=approval&limit=5',
      'POST /inbox/read',
      'POST /inbox/archive',
      'GET /actions/help?target=space%3Aspc_1',
      'POST /actions',
      'POST /actions',
      'POST /spaces/spc_1/governance',
      'GET /spaces/spc%2F1/tree',
      'GET /objects/projection?uri=obj%3Adoc%3Aspc_1%3Ad_1&include=comments%2Clinks',
      'GET /objects/graph?uri=obj%3Adoc%3Aspc_1%3Ad_1',
      'POST /objects/resolve-cards',
      'POST /spaces',
      'POST /spaces/spc%201/drive/files?name=a.txt',
      'GET /drive/spc%201/n%201/content',
      'POST /spaces/spc_1/export',
      'POST /spaces/imports',
      'GET /spaces/imports/spc_1',
      'POST /spaces/imports/spc_1/commit',
      'POST /spaces/imports/spc_1/activate',
      'DELETE /spaces/imports/spc_1',
      'GET /spaces/spc_1/migration',
      'POST /spaces/spc_1/migration/complete',
      'POST /spaces/spc_1/migration/cancel',
    ])
    const said = (index: number): Record<string, unknown> =>
      JSON.parse(asked[index]!.text) as Record<string, unknown>
    expect(said(4)).toEqual({ inbox_ids: ['in_1'] })
    expect(said(5)).toEqual({})
    expect(said(7)).toEqual({
      target: 'space:spc_1',
      action: 'space.doc.create',
      input: { title: 'x' },
    })
    expect(said(8)).toEqual({ target: 'space:spc_1', action: 'space.info' })
    expect(said(9)).toEqual({ action: 'space.member.add', params: { account_id: 'acc_2' } })
    expect(said(13)).toEqual({ uris: [uri] })
    expect(said(20)).toEqual({ accounts: { acc_old: 'acc_new' } })
    expect(said(24)).toEqual({ receipt: 'r' })
    // A file is sent as its bytes, with what it is and nothing else.
    expect(asked[15]!.body).toBeInstanceOf(Blob)
    expect(asked[15]!.headers['content-type']).toBe('text/plain')
    expect(asked[15]!.headers['content-type']).not.toContain('json')
    expect(asked[16]!.headers['accept']).toBe('*/*')
    expect(asked[17]!.headers['accept']).toBe('application/x-tar+zstd')
    expect(asked[18]!.headers['content-type']).toBe('application/x-tar+zstd')
    expect(asked[18]!.body).toBeInstanceOf(Blob)
  })

  it('names a file without putting the account in the name', () => {
    const client = new PlatformClient(bearerOf(ORIGIN, ['tok_secret']))
    const url = client.fileUrl('spc_1', 'n_1')
    expect(url).toBe(`${ORIGIN}${API}/drive/spc_1/n_1/content`)
    expect(url).not.toContain('tok_secret')
  })

  it('reads a bundle as it was given, and a refusal to give it as the host said it', async () => {
    const bytes = new Blob(['bundle'])
    const { fetchImpl } = host(
      () => new Response(bytes, { headers: { 'x-space-bundle-sha256': 'sha' } }),
    )
    const given = await new PlatformClient(bearerOf(ORIGIN), { fetchImpl }).exportBundle('spc_1')
    expect(given.sha256).toBe('sha')
    expect(await given.bytes.text()).toBe('bundle')
    const { fetchImpl: refused } = host(() =>
      json({ error: { code: 'space_migration_pending', message: 'Moving.' } }, 409),
    )
    await expect(
      new PlatformClient(bearerOf(ORIGIN), { fetchImpl: refused }).exportBundle('spc_1'),
    ).rejects.toMatchObject({ status: 409, code: 'space_migration_pending', kind: 'moving' })
    const { fetchImpl: broken } = host(() => new Response('not an envelope', { status: 500 }))
    await expect(
      new PlatformClient(bearerOf(ORIGIN), { fetchImpl: broken }).exportBundle('spc_1'),
    ).rejects.toMatchObject({ status: 500, code: 'not_answered' })
  })
})
