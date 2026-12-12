/**
 * A server that is already running — the one `Dockerfile.platform` builds and
 * `docker-compose.platform.yaml` starts — asked over HTTP, as a browser and a
 * client ask it (TC-HOST-01).
 *
 * Skipped unless `PLATFORM_TEST_SERVER_URL` names a server. What it keeps and
 * where is whatever that server was told: with the compose file it is
 * PostgreSQL and, with the `s3` profile, a bucket.
 *
 *     docker compose -p coworker-platform -f docker-compose.platform.yaml --profile s3 up -d --wait
 *     PLATFORM_TEST_SERVER_URL=http://127.0.0.1:3000 \
 *     PLATFORM_TEST_BOOTSTRAP_TOKEN=<the token the server was given> \
 *     pnpm test packages/platform-server/test/container.test.ts
 */
import { describe, expect, it } from 'vitest'
import { api, begin, openAccount, whoIs } from '../../platform-core/test/host/browserSignIn.js'

const SERVER = process.env['PLATFORM_TEST_SERVER_URL']
const TOKEN = process.env['PLATFORM_TEST_BOOTSTRAP_TOKEN']

describe.skipIf(!SERVER || !TOKEN)('a server that is already running', () => {
  it('answers how it is, who issues its tokens, and what it keeps', async () => {
    const origin = SERVER!
    const health = await fetch(`${origin}/platform/health`)
    expect([health.status, await health.json()]).toMatchObject([
      200,
      { status: 'ok', storage: { dialect: expect.any(String) } },
    ])
    const discovery = (await (
      await fetch(`${origin}/.well-known/openid-configuration`)
    ).json()) as Record<string, unknown>
    expect(discovery['issuer']).toBe(origin)
    const capabilities = (await api(origin, 'GET', '/host/capabilities')).body
    expect(capabilities).toMatchObject({
      capabilities: {
        kind: 'standalone',
        public_webhooks: true,
        oauth_issuer: origin,
        storage: { dialect: expect.any(String), blob: expect.any(String) },
      },
    })
  })

  it('serves the single-page client it was built with, and nothing from outside it', async () => {
    const origin = SERVER!
    const page = await fetch(`${origin}/`, { headers: { accept: 'text/html' } })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    const html = await page.text()
    expect(html).toContain('<div id="platform-ui"></div>')
    expect(html).toContain('<script type="module" src="./app.js">')
    // An address the client routes itself is the one page, so that a link to it opens it.
    const routed = await fetch(`${origin}/space/spc_1/inbox`, { headers: { accept: 'text/html' } })
    expect([routed.status, await routed.text()]).toEqual([200, html])
    // Its script and its stylesheet are answered as what they are, and its script asks of this host.
    const script = await fetch(`${origin}/app.js`)
    expect([
      script.status,
      script.headers.get('content-type'),
      script.headers.get('cache-control'),
    ]).toEqual([200, 'text/javascript; charset=utf-8', 'no-cache'])
    expect(await script.text()).toContain('/platform/v1')
    const style = await fetch(`${origin}/app.css`)
    expect([style.status, style.headers.get('content-type')]).toEqual([
      200,
      'text/css; charset=utf-8',
    ])
    // A path is never a way out of the client's directory, and an address of
    // the host's own is never answered with the page.
    for (const escape of ['/..%2f..%2fpackage.json', '/%2e%2e/package.json', '/..%5cpackage.json'])
      expect([escape, (await fetch(`${origin}${escape}`)).status]).toEqual([escape, 404])
    const own = await fetch(`${origin}/platform/v1/nothing`, { headers: { accept: 'text/html' } })
    expect([own.status, (await own.text()).includes(html)]).toEqual([401, false])
  })

  it('signs a browser in, and the account opens a Space, keeps a file in it and governs it', async () => {
    const origin = SERVER!
    const nick = await openAccount(origin, {
      handle: 'nick',
      display_name: 'Nick',
      kind: 'human',
      token: TOKEN!,
    })
    const me = await whoIs(origin, nick.access_token)
    expect(me.status).toBe(200)

    const made = await api(origin, 'POST', '/spaces', {
      token: nick.access_token,
      body: { name: 'Kept by the server' },
    })
    expect(made.status).toBe(201)
    const spaceId = String((made.body['space'] as Record<string, unknown>)['space_id'])

    const governed = await api(origin, 'POST', `/spaces/${spaceId}/governance`, {
      token: nick.access_token,
      body: { action: 'space.tag.create', params: { tag_id: 'core', name: '核心研发' } },
    })
    expect(governed.status).toBe(200)
    expect((await whoIs(origin, nick.access_token)).body['spaces']).toMatchObject([
      { space_id: spaceId, role: 'owner' },
    ])

    const put = await fetch(`${origin}/platform/v1/spaces/${spaceId}/drive/files?name=kept.txt`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${nick.access_token}`,
        'content-type': 'text/plain',
      },
      body: 'kept by the server',
    })
    expect(put.status).toBe(200)
    const node = (await put.json()) as { node: { node_id: unknown } }
    const file = String(node.node['node_id'])
    const content = await fetch(`${origin}/platform/v1/drive/${spaceId}/${file}/content`, {
      headers: { authorization: `Bearer ${nick.access_token}` },
    })
    expect([content.status, await content.text()]).toEqual([200, 'kept by the server'])
  })

  it('does not open a second account with the token, and does not take a frame that is not one', async () => {
    const origin = SERVER!
    const second = await begin(origin)
    const refused = await second.submit('bootstrap', {
      handle: 'second',
      display_name: 'Second',
      kind: 'human',
      token: TOKEN!,
    })
    expect(refused.at.searchParams.get('error')).toBe('bootstrap_refused')
    const frame = await fetch(`${origin}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not a frame',
    })
    expect(frame.status).toBeGreaterThanOrEqual(400)
    expect(frame.status).toBeLessThan(500)
    expect((await fetch(`${origin}/`)).status).toBe(200)
  })
})
