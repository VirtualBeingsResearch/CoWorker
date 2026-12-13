/**
 * End-to-end tests for the MVP authentication & invitation loop:
 * - bootstrap with optional local password + automatic `host_role = 'admin'`
 * - returning login via local password + rate limiting
 * - `POST /v1/me/password` self-service password change
 * - `GET/POST/DELETE /v1/host-admin/invites` + `/oauth/invite/:token` signup & auto-signin
 * - `/oauth/handoff/:nonce` one-click bootstrap handoff from Coworker admin
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as client from 'openid-client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import { deriveSealingKey } from '../../src/auth/keyRing.js'
import { LoginRateLimiter, hashPassword, verifyPassword } from '../../src/auth/password.js'
import { openPublicPlatform, type PublicPlatform } from '../../src/host/index.js'
import type { PlatformStore } from '../../src/storage/index.js'
import { firstSpace } from '../modules/harness.js'
import { CookieJar, atInteraction, walk } from './browser.js'
import { NODE } from './harness.js'

const REDIRECT = 'http://127.0.0.1:4100/callback'
const SCOPES = 'openid profile offline_access platform:read platform:write'
const BOOTSTRAP_TOKEN = 'mvp-auth-test-bootstrap-token-at-least-32-chars'
const SEALING = deriveSealingKey('mvp-auth-test-sealing-secret-0123456789abcdef')

class Browser {
  readonly jar = new CookieJar()
  constructor(readonly origin: string) {}

  private headers(to: URL): Record<string, string> {
    const cookie = this.jar.header(to)
    return cookie ? { cookie } : {}
  }

  async get(url: URL): Promise<Response> {
    const res = await fetch(url, { redirect: 'manual', headers: this.headers(url) })
    this.jar.take(res, url)
    return res
  }

  async post(url: URL, fields: Record<string, string>): Promise<Response> {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...this.headers(url),
        origin: this.origin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
    })
    this.jar.take(res, url)
    return res
  }

  followUntil(start: URL, options: { at?: (url: URL) => boolean; before?: (url: URL) => boolean }) {
    return walk(start, this.jar, options)
  }
}

const uidOf = (url: URL): string => url.pathname.slice('/oauth/interaction/'.length)

async function startPkce(origin: string) {
  const config = await client.discovery(new URL(origin), 'web', undefined, client.None(), {
    execute: [client.allowInsecureRequests],
  })
  const verifier = client.randomPKCECodeVerifier()
  const challenge = await client.calculatePKCECodeChallenge(verifier)
  const state = client.randomState()
  const authUrl = client.buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT,
    scope: SCOPES,
    resource: `${origin}/platform/v1`,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    prompt: 'consent',
  })
  return { config, verifier, state, authUrl }
}

async function finishPkce(
  pkce: Awaited<ReturnType<typeof startPkce>>,
  callbackUrl: URL,
): Promise<string> {
  const tokens = await client.authorizationCodeGrant(pkce.config, callbackUrl, {
    pkceCodeVerifier: pkce.verifier,
    expectedState: pkce.state,
  })
  if (!tokens.access_token) throw new Error('missing access_token')
  return tokens.access_token
}

describe('MVP local password, invitations, and bootstrap handoff', () => {
  let dir: string
  let store: PlatformStore
  let platform: PublicPlatform
  let server: Server
  let origin: string
  const addedMembers: Array<{ spaceId: string; inviter: string; member: string; role?: string }> =
    []

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'coworker-mvp-auth-'))
    store = await openSqliteStore({
      path: path.join(dir, 'platform.db'),
      blobDir: path.join(dir, 'blobs'),
    })
    const space = firstSpace()
    server = createServer((req, res) => platform.handle(req, res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as AddressInfo
    origin = `http://127.0.0.1:${port}`
    platform = await openPublicPlatform({
      store,
      spaces: { space: async (id) => (id === space.space_id ? space : undefined) },
      kind: 'standalone',
      blob: 'local',
      origin,
      hostDomain: 'team-mvp.test',
      homePlatformNodeId: NODE,
      sealingKey: SEALING,
      webClient: { client_id: 'web', redirect_uris: [REDIRECT] },
      signup: 'closed',
      bootstrapToken: BOOTSTRAP_TOKEN,
      addLocalMember: async (spaceId, inviter, member, role) => {
        addedMembers.push({ spaceId, inviter, member, role })
      },
      webEntryPath: '/',
      onError: (err) => console.error('PLATFORM_ERR:', err),
    })
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await platform.close()
    await store.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('hashes and verifies scrypt passwords and enforces rate limits', async () => {
    const hash = await hashPassword('correct-horse-battery')
    expect(await verifyPassword('correct-horse-battery', hash)).toBe(true)
    expect(await verifyPassword('wrong-password-attempt', hash)).toBe(false)

    let now = 1_000
    const limiter = new LoginRateLimiter({
      windowMs: 60_000,
      maxPerKey: 2,
      maxPerIp: 4,
      now: () => now,
    })
    expect(limiter.isLimited('1.2.3.4', 'alice')).toBe(false)
    limiter.recordFailure('1.2.3.4', 'alice')
    limiter.recordFailure('1.2.3.4', 'alice')
    expect(limiter.isLimited('1.2.3.4', 'alice')).toBe(true)
    expect(limiter.isLimited('1.2.3.4', 'bob')).toBe(false)
    limiter.recordSuccess('1.2.3.4', 'alice')
    expect(limiter.isLimited('1.2.3.4', 'alice')).toBe(false)
    now += 61_000
    expect(limiter.isLimited('1.2.3.4', 'alice')).toBe(false)
  })

  it('bootstraps the first admin via one-click handoff with local password, signs in again, and invites a member', async () => {
    // 1. One-click bootstrap handoff (no manual 48-char token copy required!)
    const browserA = new Browser(origin)
    const handoffNonce = platform.signIn.issueBootstrapHandoff()
    const handoffRes = await browserA.get(new URL(`/oauth/handoff/${handoffNonce}`, origin))
    expect(handoffRes.status).toBe(302)

    const pkce1 = await startPkce(origin)
    const landed1 = await browserA.followUntil(pkce1.authUrl, { at: atInteraction })
    const uid1 = uidOf(landed1.url)
    expect(landed1.response.status).toBe(200)
    expect(await landed1.text()).not.toContain('name="token"')

    const bootRes = await browserA.post(new URL(`/oauth/interaction/${uid1}/bootstrap`, origin), {
      handle: 'alice',
      display_name: 'Alice Admin',
      kind: 'human',
      password: 'alice-initial-password',
      password_confirm: 'alice-initial-password',
    })
    const bootBody = await bootRes.text()
    expect(bootRes.status, bootBody).toBe(303)
    const back1 = await browserA.followUntil(new URL(bootRes.headers.get('location')!, origin), {
      before: (url) => url.origin === new URL(REDIRECT).origin,
    })
    const adminToken = await finishPkce(pkce1, back1.url)

    // Verify /v1/me reports host_role='admin' and has_local_password=true
    const meRes = await fetch(`${origin}/platform/v1/me`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })
    expect(meRes.status).toBe(200)
    const meJson = (await meRes.json()) as {
      account: { account_id: string; host_role: string }
      has_local_password: boolean
    }
    expect(meJson.account.host_role).toBe('admin')
    expect(meJson.has_local_password).toBe(true)

    // 2. Returning login on a brand-new browser with local password
    const browserA2 = new Browser(origin)
    const pkce2 = await startPkce(origin)
    const landed2 = await browserA2.followUntil(pkce2.authUrl, { at: atInteraction })
    const uid2 = uidOf(landed2.url)

    const badLogin = await browserA2.post(new URL(`/oauth/interaction/${uid2}/password`, origin), {
      handle: 'alice',
      password: 'wrong-password-12345',
    })
    expect(badLogin.status).toBe(303)
    expect(badLogin.headers.get('location')).toContain('error=invalid_credentials')

    const goodLogin = await browserA2.post(new URL(`/oauth/interaction/${uid2}/password`, origin), {
      handle: '@alice@team-mvp.test',
      password: 'alice-initial-password',
    })
    expect(goodLogin.status).toBe(303)
    const back2 = await browserA2.followUntil(new URL(goodLogin.headers.get('location')!, origin), {
      before: (url) => url.origin === new URL(REDIRECT).origin,
    })
    expect(await finishPkce(pkce2, back2.url)).toBeTruthy()

    // 3. Self-service password change via POST /v1/me/password
    const badChange = await fetch(`${origin}/platform/v1/me/password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        current_password: 'wrong-password',
        new_password: 'alice-updated-password',
      }),
    })
    expect(badChange.status).toBe(401)

    const okChange = await fetch(`${origin}/platform/v1/me/password`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        current_password: 'alice-initial-password',
        new_password: 'alice-updated-password',
      }),
    })
    expect(okChange.status).toBe(200)

    // 4. Admin creates a one-time invite link
    const inviteRes = await fetch(`${origin}/platform/v1/host-admin/invites`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        host_role: 'member',
        note: 'For Bob',
        max_uses: 1,
        expires_in_hours: 24,
      }),
    })
    expect(inviteRes.status).toBe(201)
    const invitePayload = (await inviteRes.json()) as {
      invite: { invite_id: string; used_count: number; max_uses: number }
      invite_url: string
    }
    expect(invitePayload.invite_url).toMatch(new RegExp(`^${origin}/oauth/invite/inv_`))

    const listRes = await fetch(`${origin}/platform/v1/host-admin/invites`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as { invites: Array<Record<string, unknown>> }
    expect(listed.invites).toHaveLength(1)
    expect(listed.invites[0]!['token_hash']).toBeUndefined()

    // 5. Bob accepts the invite link and lands signed in via single-use auto-signin cookie
    const browserB = new Browser(origin)
    const invitePage = await browserB.get(new URL(invitePayload.invite_url))
    expect(invitePage.status).toBe(200)

    const acceptRes = await browserB.post(new URL(invitePayload.invite_url), {
      handle: 'bob',
      display_name: 'Bob Member',
      password: 'bob-secret-password',
      password_confirm: 'bob-secret-password',
    })
    expect(acceptRes.status).toBe(303)
    expect(acceptRes.headers.get('location')).toBe('/')

    // Next PKCE flow consumes Bob's single-use auto-signin cookie without asking for password again!
    const pkceBob = await startPkce(origin)
    const backBob = await browserB.followUntil(pkceBob.authUrl, {
      before: (url) => url.origin === new URL(REDIRECT).origin,
    })
    const bobToken = await finishPkce(pkceBob, backBob.url)

    // Bob is a regular member and cannot call /v1/host-admin/invites
    const bobForbidden = await fetch(`${origin}/platform/v1/host-admin/invites`, {
      headers: { authorization: `Bearer ${bobToken}` },
    })
    expect(bobForbidden.status).toBe(403)

    // Reusing the one-time invite link is rejected
    const reused = await browserB.get(new URL(invitePayload.invite_url))
    expect(reused.status).toBe(400)

    // Revoking another invite works
    const invite2Res = await fetch(`${origin}/platform/v1/host-admin/invites`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ host_role: 'member', max_uses: 2 }),
    })
    const invite2 = (await invite2Res.json()) as {
      invite: { invite_id: string }
      invite_url: string
    }
    const delRes = await fetch(
      `${origin}/platform/v1/host-admin/invites/${invite2.invite.invite_id}`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${adminToken}` },
      },
    )
    expect(delRes.status).toBe(200)
    const revokedPage = await browserB.get(new URL(invite2.invite_url))
    expect(revokedPage.status).toBe(400)
  })
})
