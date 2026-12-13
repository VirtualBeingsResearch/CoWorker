/**
 * The server as it is started: one port, a real store, a real `im-proto`
 * node, the provider, and a browser that signs in (TC-HOST-01, in process —
 * the image that runs it is built and started by its own test).
 *
 * The PostgreSQL half runs where a database can be reached, and is skipped
 * where none can: `docker-compose.storage-test.yaml` starts one.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { request as httpRequest } from 'node:http'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tr, withLocale } from '@coworker/i18n'
import { readConfig, type ServerConfig } from '../src/config.js'
import { startPlatformServer, type PlatformServer } from '../src/server.js'
import {
  api,
  begin,
  openAccount,
  whoIs,
  type SignedIn,
} from '../../platform-core/test/host/browserSignIn.js'

/** Puts a file into a Space as its own bytes, not as JSON. */
function putFile(
  origin: string,
  spaceId: string,
  name: string,
  token: string,
  content: string,
): Promise<{ status: number; node: Record<string, unknown> }> {
  return fetch(`${origin}/platform/v1/spaces/${spaceId}/drive/files?name=${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
    body: content,
  }).then(async (response) => ({
    status: response.status,
    node: recordOf(recordOf(await response.json())['node']),
  }))
}

/** An object as a test reads it. */
function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('not an object')
  return value as Record<string, unknown>
}

const SECRET = 'a sealing secret that is long enough to seal with'
const TOKEN = 'a bootstrap token that is long enough not to be guessed'
const NICK = { handle: 'nick', display_name: 'Nick', kind: 'human', token: TOKEN }

interface Running {
  readonly config: ServerConfig
  readonly origin: string
  server: PlatformServer
  /** Starts it again on what it was started with: what was written stays. */
  restart(): Promise<void>
  close(): Promise<void>
}

/** Every server a test started and has not closed: closed when the file is done, whatever a test did. */
const leftover = new Set<Running>()
afterAll(async () => {
  for (const running of [...leftover]) await running.close()
})

/** A port nothing is listening on, asked of the system just before the server takes it. */
async function freePort(): Promise<number> {
  const probe: Server = createServer()
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((done) => probe.close(() => done()))
  return port
}

/** Starts the server the way it is started: from the environment, on a port of its own. */
async function start(extra: NodeJS.ProcessEnv = {}): Promise<Running> {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-server-'))
  const port = await freePort()
  const config = readConfig(
    {
      PLATFORM_PUBLIC_URL: `http://127.0.0.1:${port}`,
      PLATFORM_LISTEN: `127.0.0.1:${port}`,
      PLATFORM_DATA_DIR: path.join(dir, 'data'),
      PLATFORM_SEALING_SECRET: SECRET,
      PLATFORM_BOOTSTRAP_TOKEN: TOKEN,
      ...extra,
    },
    { cwd: dir },
  )
  let server: PlatformServer
  try {
    server = await startPlatformServer(config)
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  const stop = async (): Promise<void> => {
    if (!open) return
    open = false
    leftover.delete(running)
    await running.server.close()
  }
  let open = true
  const running: Running = {
    config,
    origin: server.url,
    server,
    restart: async () => {
      // Stopped, and nothing of what it wrote removed.
      await stop()
      running.server = await startPlatformServer(config)
      open = true
    },
    close: async () => {
      await stop()
      await rm(dir, { recursive: true, force: true })
    },
  }
  leftover.add(running)
  return running
}

const DATABASE = process.env['PLATFORM_TEST_DATABASE_URL']
const S3 = process.env['PLATFORM_TEST_S3_ENDPOINT']
// Continuous integration sets this: a suite that was skipped has verified nothing.
if (process.env['PLATFORM_TEST_REQUIRED'] === '1' && !DATABASE)
  throw new Error(
    'The PostgreSQL half of the platform server suite is required, and no database was named. Start "docker compose -f docker-compose.storage-test.yaml up -d", or set PLATFORM_TEST_DATABASE_URL.',
  )
/** A schema of this run's own, so that what an earlier run left in the shared database is never read as this one's. */
const SCHEMA = `platform_server_test_${process.pid.toString(36)}`

describe('the platform server', () => {
  it('signs in from another standalone platform and allows only configured API origins', async () => {
    const page = await start()
    const remote = await start({
      PLATFORM_CORS_ORIGINS: page.origin,
      PLATFORM_WEB_REDIRECT_URI: `${page.origin}/, ${page.origin}/platform-ui/`,
    })
    try {
      const { access_token, account_id } = await openAccount(remote.origin, NICK, {
        client_id: 'platform-web',
        redirect_uri: `${page.origin}/platform-ui/`,
      })
      const me = `${remote.origin}/platform/v1/me`
      const preflight = (origin: string) =>
        fetch(me, {
          method: 'OPTIONS',
          headers: {
            origin,
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'authorization',
          },
        })
      const allowed = await preflight(page.origin)
      expect(allowed.status).toBe(204)
      expect(allowed.headers.get('access-control-allow-origin')).toBe(page.origin)
      expect(allowed.headers.get('access-control-allow-headers')).toMatch(/authorization/i)
      expect(allowed.headers.has('access-control-allow-credentials')).toBe(false)
      expect(
        (await preflight('https://unlisted.example')).headers.has('access-control-allow-origin'),
      ).toBe(false)

      const answer = await fetch(me, {
        headers: { origin: page.origin, authorization: `Bearer ${access_token}` },
      })
      expect(answer.status).toBe(200)
      expect(answer.headers.get('access-control-allow-origin')).toBe(page.origin)
      expect(await answer.json()).toMatchObject({ account: { account_id } })
      expect((await fetch(me, { headers: { origin: page.origin } })).status).toBe(401)
    } finally {
      await Promise.all([page.close(), remote.close()])
    }
  })

  let running: Running
  let origin: string
  let nick: SignedIn
  let spaceId: string
  beforeAll(async () => {
    running = await start()
    origin = running.origin
  })

  it('answers on one port: how it is, who issues its tokens, and what it can do', async () => {
    const health = await fetch(`${origin}/platform/health`)
    expect([health.status, await health.json()]).toEqual([
      200,
      { status: 'ok', storage: { dialect: 'sqlite' } },
    ])
    expect(health.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
    // The provider is this host's own, and says so where any client looks.
    const discovery = (await (
      await fetch(`${origin}/.well-known/openid-configuration`)
    ).json()) as Record<string, unknown>
    expect(discovery['issuer']).toBe(origin)
    expect(discovery['jwks_uri']).toBe(`${origin}/.well-known/jwks.json`)
    expect(discovery['authorization_endpoint']).toBe(`${origin}/oauth/authorize`)
    expect(discovery['token_endpoint']).toBe(`${origin}/oauth/token`)
    expect(discovery['code_challenge_methods_supported']).toContain('S256')
    const jwks = (await (await fetch(`${origin}/.well-known/jwks.json`)).json()) as {
      keys: Array<Record<string, unknown>>
    }
    expect(jwks.keys.find((key) => key['kty'] === 'OKP')).toMatchObject({
      crv: 'Ed25519',
      use: 'sig',
      alg: 'EdDSA',
    })
    const capabilities = await api(origin, 'GET', '/host/capabilities')
    expect([capabilities.status, capabilities.body]).toEqual([
      200,
      {
        capabilities: {
          kind: 'standalone',
          public_webhooks: true,
          oauth_issuer: origin,
          external_login: true,
          host_admin_available: true,
          storage: { dialect: 'sqlite', blob: 'local' },
          limits: expect.any(Object),
        },
      },
    ])
    // The root of the address says what this is, in the language it is asked in.
    const asked = await fetch(`${origin}/`, { headers: { 'accept-language': 'en' } })
    expect([asked.status, asked.headers.get('content-type')]).toEqual([
      200,
      'text/plain; charset=utf-8',
    ])
    expect(await asked.text()).toContain('collaboration platform host')
    expect(await (await fetch(`${origin}/`)).text()).toContain('协作平台宿主')
  })

  it('opens the first account from the browser — and only the first', async () => {
    nick = await openAccount(origin, NICK)
    expect(nick.account_id).toMatch(/^acc_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(nick.refresh_token).toEqual(expect.any(String))
    const me = await whoIs(origin, nick.access_token)
    expect(me.body['account']).toMatchObject({
      account_id: nick.account_id,
      handle: 'nick',
      display_name: 'Nick',
      kind: 'human',
      home_platform_node_id: running.server.im.identity.node_id,
    })
    // The token is the provider's own, and says who issued it and for what.
    const claims = nick.access_token.split('.')[1]
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString('utf8'))).toMatchObject({
      iss: origin,
      aud: `${origin}/platform/v1`,
      sub: nick.account_id,
    })
    // The secret opens a host that has nobody. It opens nothing more.
    const second = await begin(origin)
    const refused = await second.submit('bootstrap', { ...NICK, handle: 'second' })
    expect([refused.status, refused.at.pathname === second.page.pathname]).toEqual([200, true])
    expect(refused.at.searchParams.get('error')).toBe('bootstrap_refused')
    expect(await refused.text()).toContain(
      withLocale('zh-CN', () => tr('platform.signin.error.bootstrap_refused')),
    )
    expect(await running.server.store.repos.accounts.countAccounts()).toBe(1)
  })

  it('makes the Space an account opens im-proto’s, owned by that account', async () => {
    expect((await api(origin, 'POST', '/spaces', { body: { name: 'Nope' } })).status).toBe(401)
    const made = await api(origin, 'POST', '/spaces', {
      token: nick.access_token,
      body: { name: 'Launch day' },
    })
    expect(made.status).toBe(201)
    spaceId = String((made.body['space'] as Record<string, unknown>)['space_id'])
    const owner = `${nick.account_id}@${running.server.im.identity.node_id}`
    expect(made.body['space']).toEqual({
      uri: `space:${spaceId}`,
      space_id: spaceId,
      name: 'Launch day',
      host_node_id: running.server.im.identity.node_id,
      host_domain: '127.0.0.1',
      role: 'owner',
      enabled_modules: ['im', 'doc', 'work', 'drive'],
    })
    // The record is im-proto's: one member, the account, as its owner.
    expect(running.server.im.rooms.hostedRoom(spaceId)).toMatchObject({
      kind: 'space',
      name: 'Launch day',
      owner_member_id: owner,
      members: [{ member_id: owner, actor: nick.account_id, role: 'owner' }],
    })
    // The platform's own record is the one light one, beside it.
    expect(
      JSON.parse(
        String((await running.server.store.repos.spaceConfigs.get(spaceId))?.enabled_modules_json),
      ),
    ).toEqual(['im', 'doc', 'work', 'drive'])
    expect((await whoIs(origin, nick.access_token)).body['spaces']).toEqual([made.body['space']])
  })

  it('governs the Space through im-proto, and writes down what was asked', async () => {
    const govern = (body: unknown) =>
      api(origin, 'POST', `/spaces/${spaceId}/governance`, {
        token: nick.access_token,
        body,
      })
    const tagged = await govern({
      action: 'space.tag.create',
      params: { tag_id: 'core', name: '核心研发' },
    })
    expect(tagged.status).toBe(200)
    expect(tagged.body['result']).toMatchObject({
      status: 'accepted',
      result: { tag_id: 'core' },
    })
    expect(tagged.body['space']).toMatchObject({
      room_state_version: 2,
      tags: [{ tag_id: 'core', name: '核心研发' }],
    })
    // A rename is `im-proto`'s too, and the Space is read from its record afterwards.
    expect(
      (await govern({ action: 'space.update_meta', params: { name: 'Launch week' } })).status,
    ).toBe(200)
    expect((await whoIs(origin, nick.access_token)).body['spaces']).toMatchObject([
      { space_id: spaceId, name: 'Launch week' },
    ])
    // What was asked is written down; a question is not.
    const listed = await govern({ action: 'space.tag.list' })
    expect(listed.body['result']).toMatchObject({ status: 'accepted', tags: [{ tag_id: 'core' }] })
    const audit = await running.server.store.repos.audit.list(spaceId)
    expect(
      audit
        .filter(({ action }) => action === 'space.govern')
        .map(({ actor_id, target_uri, after_summary }) => [actor_id, target_uri, after_summary]),
    ).toEqual([
      [nick.account_id, `space:${spaceId}`, JSON.stringify({ action: 'space.update_meta' })],
      [nick.account_id, `space:${spaceId}`, JSON.stringify({ action: 'space.tag.create' })],
    ])
    // What the platform carries out itself, and not one action at a time, is said to be unavailable here.
    const migrating = await govern({ action: 'space.migrate' })
    expect([migrating.status, migrating.body['error']]).toEqual([
      501,
      {
        code: 'host_capability_unavailable',
        message: expect.any(String),
        details: { capability: 'space_migration' },
      },
    ])
    for (const [body, parameter] of [
      [{}, 'action'],
      [{ action: 'room.tag.create' }, 'action'],
      [{ action: 'space.tag.create', params: 'core' }, 'params'],
    ] as const) {
      const wrong = await govern(body)
      expect([wrong.status, wrong.body['error']]).toEqual([
        400,
        {
          code: 'invalid_params',
          message: expect.any(String),
          details: { [parameter]: expect.any(String) },
        },
      ])
    }
    // A Space that is not here is not here to the caller either.
    expect(
      (
        await api(origin, 'POST', '/spaces/nowhere/governance', {
          token: nick.access_token,
          body: { action: 'space.tag.list' },
        })
      ).status,
    ).toBe(404)
  })

  it('keeps the account, the Space and its tokens across a restart', async () => {
    const nodeId = running.server.im.identity.node_id
    const files = await putFile(
      origin,
      spaceId,
      'kept.txt',
      nick.access_token,
      'kept across a restart',
    )
    expect(files.status).toBe(200)
    const file = String(files.node['node_id'])

    await running.restart()

    expect(running.server.im.identity.node_id).toBe(nodeId)
    // A token issued before the restart is still this account's: the key it was signed with was sealed, and unsealed again.
    const me = await whoIs(origin, nick.access_token)
    expect(me.status).toBe(200)
    expect(me.body['spaces']).toMatchObject([
      { space_id: spaceId, name: 'Launch week', role: 'owner' },
    ])
    const kept = await fetch(`${origin}/platform/v1/drive/${spaceId}/${file}/content`, {
      headers: { authorization: `Bearer ${nick.access_token}` },
    })
    expect([kept.status, await kept.text()]).toEqual([200, 'kept across a restart'])
    // The Space is still `im-proto`'s, with what was governed in it.
    expect(running.server.im.rooms.hostedRoom(spaceId)).toMatchObject({
      kind: 'space',
      name: 'Launch week',
      tags: [{ tag_id: 'core' }],
    })
    // And the account is still an actor of this node.
    const again = await api(origin, 'POST', `/spaces/${spaceId}/governance`, {
      token: nick.access_token,
      body: { action: 'space.tag.create', params: { tag_id: 'ship', name: 'Ship' } },
    })
    expect(again.status).toBe(200)
  })

  it('takes a frame from another node only as im-proto accepts it', async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
      fetch(`${origin}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      })
    for (const frame of ['not json', '{}', JSON.stringify({ type: 'peer.event' })]) {
      const answer = await post(frame)
      // Refused as a client's mistake, and said in words a peer can act on — never `im-proto`'s own.
      expect([answer.status, answer.headers.get('x-request-id') !== null]).toEqual([
        expect.any(Number),
        true,
      ])
      expect(answer.status).toBeGreaterThanOrEqual(400)
      expect(answer.status).toBeLessThan(500)
      expect(await answer.json()).toEqual({
        error: { code: expect.any(String), message: expect.any(String) },
      })
    }
    // What is past the limit is refused before any of it is read: the request is answered as soon as it is seen to be too large.
    const declared = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${origin}/a2a`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(21 * 1024 * 1024),
          },
        },
        (response) => {
          response.resume()
          resolve(response.statusCode)
        },
      )
      request.on('error', reject)
      request.end()
    })
    expect(declared).toBe(413)
    expect((await fetch(`${origin}/a2a`)).status).toBe(404)
  })

  it('is closed by whoever started it, and answers nothing after', async () => {
    const own = await start()
    expect((await fetch(`${own.origin}/platform/health`)).status).toBe(200)
    await own.close()
    await expect(fetch(`${own.origin}/platform/health`)).rejects.toThrow()
  })
})

describe('with a client it was built with', () => {
  it('serves it, and nothing from outside it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'platform-client-'))
    try {
      const web = path.join(dir, 'web')
      await mkdir(path.join(web, 'assets'), { recursive: true })
      const page = '<!doctype html><title>Spaces</title><p>page</p>'
      await writeFile(path.join(web, 'index.html'), page)
      await writeFile(path.join(web, 'assets', 'app-0f3a9c.js'), 'console.log("built")')
      await writeFile(path.join(dir, 'secret.txt'), 'outside the client')
      const running = await start({ PLATFORM_WEB_DIR: web })
      const { origin } = running
      try {
        const at = await fetch(`${origin}/`)
        expect([
          at.status,
          at.headers.get('content-type'),
          at.headers.get('cache-control'),
          await at.text(),
        ]).toEqual([200, 'text/html; charset=utf-8', 'no-cache', page])
        const port = new URL(origin).port
        expect(at.headers.get('content-security-policy')).toBe(
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws://127.0.0.1:PORT wss://127.0.0.1:PORT; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'".replaceAll(
            ':PORT',
            `:${port}`,
          ),
        )
        expect(at.headers.get('x-content-type-options')).toBe('nosniff')
        // An address the client routes itself gets the one page, so that a link to it opens it.
        const routed = await fetch(`${origin}/spaces/x`, { headers: { accept: 'text/html' } })
        expect([routed.status, await routed.text()]).toEqual([200, page])
        // What is named by what is in it is never asked for again.
        const script = await fetch(`${origin}/assets/app-0f3a9c.js`)
        expect([
          script.status,
          script.headers.get('content-type'),
          script.headers.get('cache-control'),
        ]).toEqual([200, 'text/javascript; charset=utf-8', 'public, max-age=31536000, immutable'])
        // A path is one file under the client's directory, and never a way out of it.
        for (const escape of [
          '/../secret.txt',
          '/%2e%2e/secret.txt',
          '/assets/..%2f..%2fsecret.txt',
          '/..%5csecret.txt',
          '/%00secret.txt',
        ])
          expect([escape, (await fetch(`${origin}${escape}`)).status]).toEqual([escape, 404])
        // An address of the host's own that is not there is never answered with the page.
        for (const [own, status] of [
          ['/platform/nothing', 404],
          ['/platform/v1/nothing', 401],
          ['/ws/nothing', 404],
          ['/a2a/nothing', 404],
          ['/.well-known/nothing', 404],
          ['/nothing.txt', 404],
        ] as const) {
          const answer = await fetch(`${origin}${own}`, { headers: { accept: 'text/html' } })
          expect([own, answer.status, (await answer.text()).includes(page)]).toEqual([
            own,
            status,
            false,
          ])
        }
        expect((await fetch(`${origin}/`, { method: 'POST' })).status).toBe(404)
        // A HEAD is answered with what a GET would send, and nothing after it.
        const head = await fetch(`${origin}/`, { method: 'HEAD' })
        expect([head.status, await head.text()]).toEqual([200, ''])
      } finally {
        await running.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(!DATABASE)('on PostgreSQL', () => {
  let running: Running | undefined
  afterAll(async () => {
    await running?.close()
    // What this run wrote is dropped with its schema.
    const pool = new Pool({ connectionString: DATABASE })
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`)
    } finally {
      await pool.end()
    }
  })

  it('keeps the Spaces, the accounts and — with S3 — the files in the store', async () => {
    const s3 = S3
      ? {
          PLATFORM_BLOB_DRIVER: 's3',
          PLATFORM_S3_ENDPOINT: S3,
          // A bucket of this run's own, made because the store starts with none.
          PLATFORM_S3_BUCKET: `coworker-platform-server-test-${process.pid.toString(36)}`,
          PLATFORM_S3_ACCESS_KEY:
            process.env['PLATFORM_TEST_S3_ACCESS_KEY'] ?? 'platform_test_only',
          PLATFORM_S3_SECRET_KEY:
            process.env['PLATFORM_TEST_S3_SECRET_KEY'] ?? 'platform_test_only',
          PLATFORM_S3_CREATE_BUCKET: '1',
        }
      : {}
    running = await start({
      PLATFORM_DATABASE_URL: DATABASE,
      PLATFORM_DATABASE_SCHEMA: SCHEMA,
      ...s3,
    })
    const { origin, server } = running
    expect(server.store.dialect).toBe('postgres')
    // A host that has nobody opens its first account, whatever else the shared database holds.
    expect(await server.store.repos.accounts.countAccounts()).toBe(0)
    expect(server.config.blobs.kind).toBe(S3 ? 's3' : 'local')
    const health = await fetch(`${origin}/platform/health`)
    expect(await health.json()).toEqual({ status: 'ok', storage: { dialect: 'postgres' } })
    const nick = await openAccount(origin, NICK)
    const made = await api(origin, 'POST', '/spaces', {
      token: nick.access_token,
      body: { name: 'Kept in PostgreSQL' },
    })
    expect(made.status).toBe(201)
    const spaceId = String((made.body['space'] as Record<string, unknown>)['space_id'])
    // The Space is in the same database as the platform's own record of it.
    expect(await server.store.kv.get(`rooms:v1:host:${spaceId}`)).toMatchObject({
      kind: 'space',
      owner_member_id: `${nick.account_id}@${server.im.identity.node_id}`,
    })
    expect((await whoIs(origin, nick.access_token)).body['spaces']).toMatchObject([
      { space_id: spaceId, role: 'owner' },
    ])
    const uploaded = await putFile(
      origin,
      spaceId,
      'kept.txt',
      nick.access_token,
      'kept in the store',
    )
    expect(uploaded.status).toBe(200)
    const file = String(uploaded.node['node_id'])
    const content = await fetch(`${origin}/platform/v1/drive/${spaceId}/${file}/content`, {
      headers: { authorization: `Bearer ${nick.access_token}` },
    })
    expect([content.status, await content.text()]).toEqual([200, 'kept in the store'])
  })
})
