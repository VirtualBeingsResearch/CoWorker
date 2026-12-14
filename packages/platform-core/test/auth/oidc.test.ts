import { createPublicKey } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import * as client from 'openid-client'
import { decodeJwt, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose'
import type { AdapterConstructor, ClientMetadata } from 'oidc-provider'
import type Provider from 'oidc-provider'
import { AccountService, InMemoryAccountStore } from '../../src/auth/accounts.js'
import {
  InMemorySigningKeyStore,
  SigningKeyRing,
  deriveSealingKey,
} from '../../src/auth/keyRing.js'
import { TokenAuthenticator, tokenVerifier } from '../../src/auth/tokenAuth.js'
import {
  createDeviceClientAdapter,
  deviceKeysOf,
  ed25519Jwk,
  InMemoryOidcPayloadStore,
  OIDC_ACCESS_TOKEN_TTL_SECONDS,
  OIDC_ROUTES,
  createOidcAdapter,
  createOidcRequestScope,
  createPlatformOidcProvider,
  createSinglePortHandler,
  type OidcAdapterHooks,
  webPublicClient,
} from '../../src/auth/oidc/index.js'
import { platformOnError, requestIdMiddleware } from '../../src/http.js'

const HOST = '127.0.0.1'
const REDIRECT = 'http://127.0.0.1:4000/callback'
const SCOPES = 'openid profile offline_access platform:read platform:write'

interface StartOptions {
  /**
   * The provider's storage contract, given the accounts the host keeps.
   * Without it the plain payload adapter.
   */
  adapter?: (
    payloadStore: InMemoryOidcPayloadStore,
    hooks: OidcAdapterHooks,
    accounts: AccountService,
  ) => AdapterConstructor
  /** The clients the host configured by hand. Without it the web client and one static partner. */
  clients?: (agent: { account_id: string }) => ClientMetadata[]
}

interface Harness {
  baseUrl: string
  resource: string
  provider: Provider
  accounts: AccountService
  nick: { account_id: string }
  agent: { account_id: string }
  agentKey: CryptoKey
  agentKid: string
  /** The partner's public key, as a key set states it. */
  agentJwk: Record<string, unknown>
  payloadStore: InMemoryOidcPayloadStore
  close: () => Promise<void>
}

/**
 * One Node `http.Server` carrying the OIDC provider, its interaction pages
 * and the platform's Hono app, exactly as a host with a public address runs them.
 */
async function start(options: StartOptions = {}): Promise<Harness> {
  const accounts = new AccountService(new InMemoryAccountStore())
  const base = {
    home_platform_node_id: 'im_9xK2mPqR7vLw',
    display_name: 'Someone',
  }
  const nick = await accounts.createAccount({
    ...base,
    handle: 'nick',
    home_domain: 'team-a.com',
    kind: 'human',
  })
  const agent = await accounts.createAccount({
    ...base,
    handle: 'coworker-01',
    home_domain: 'team-a.com',
    kind: 'agent',
    display_name: 'CoWorker',
  })

  const payloadStore = new InMemoryOidcPayloadStore()
  const scope = createOidcRequestScope()
  const keys = await SigningKeyRing.open({
    store: new InMemorySigningKeyStore(),
    sealingKey: deriveSealingKey('a platform sealing secret of at least 32 bytes'),
  })
  const agentKeys = await generateKeyPair('EdDSA', { extractable: true })
  const agentJwk = await exportJWK(agentKeys.publicKey)
  const agentKid = 'partner-ed25519-1'

  let listener: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.statusCode = 503
    res.end()
  }
  const server: Server = createServer((req, res) => listener(req, res))
  await new Promise<void>((resolve) => server.listen(0, HOST, resolve))
  const baseUrl = `http://${HOST}:${(server.address() as AddressInfo).port}`
  const resource = `${baseUrl}/platform/v1`

  const provider = createPlatformOidcProvider({
    issuer: baseUrl,
    adapter: options.adapter
      ? options.adapter(payloadStore, scope.hooks, accounts)
      : createOidcAdapter(payloadStore, scope.hooks),
    keys: keys.signingJwks(),
    cookieKeys: ['a cookie signing key of at least thirty-two characters'],
    clients: options.clients
      ? options.clients(agent)
      : [
          webPublicClient('web-spa-public', [REDIRECT]),
          // A partner that signs in with its own key is registered under its account id.
          {
            client_id: agent.account_id,
            client_name: 'CoWorker partner',
            token_endpoint_auth_method: 'private_key_jwt',
            grant_types: ['client_credentials'],
            response_types: [],
            jwks: { keys: [{ ...agentJwk, kid: agentKid, use: 'sig' }] },
          },
        ],
    account: (id) => accounts.resolve(id).catch(() => undefined),
    resource,
    interactionUrl: (uid) => `${OIDC_ROUTES.interaction}/${uid}`,
  })

  const authenticator = new TokenAuthenticator({
    accounts,
    verifiers: [
      tokenVerifier('oidc', (token) => keys.verify(token, { issuer: baseUrl, audience: resource })),
    ],
  })
  const app = new Hono()
  app.use('*', requestIdMiddleware())
  app.onError(platformOnError())
  app.get('/platform/v1/health', (c) => c.json({ ok: true }))
  app.get('/platform/v1/me', async (c) => {
    const caller = await authenticator.authenticate(c.req.header('authorization'))
    return c.json({
      account_id: caller.account.account_id,
      handle: caller.account.handle,
      kind: caller.account.kind,
      scope: caller.scope,
      issuer: caller.issuer,
    })
  })

  listener = createSinglePortHandler({
    provider,
    fetch: app.fetch,
    scope,
    // Stands in for the host's login and consent pages: it signs everyone in as nick and consents.
    interaction: async (req, res) => {
      try {
        const details = await provider.interactionDetails(req, res)
        if (details.prompt.name === 'login') {
          await provider.interactionFinished(
            req,
            res,
            { login: { accountId: nick.account_id } },
            { mergeWithLastSubmission: false },
          )
          return
        }
        const grant = details.grantId
          ? await provider.Grant.find(details.grantId)
          : new provider.Grant({
              accountId: details.session?.accountId ?? nick.account_id,
              clientId: String(details.params.client_id),
            })
        if (!grant) throw new Error('grant not found')
        const missingOIDC = details.prompt.details.missingOIDCScope as string[] | undefined
        if (missingOIDC) grant.addOIDCScope(missingOIDC.join(' '))
        const missingResource = details.prompt.details.missingResourceScopes as
          Record<string, string[]> | undefined
        if (missingResource)
          for (const [indicator, scopes] of Object.entries(missingResource))
            grant.addResourceScope(indicator, scopes.join(' '))
        await provider.interactionFinished(
          req,
          res,
          { consent: { grantId: await grant.save() } },
          { mergeWithLastSubmission: true },
        )
      } catch (error) {
        res.statusCode = 500
        res.end(String(error))
      }
    },
  })

  return {
    baseUrl,
    resource,
    provider,
    accounts,
    nick,
    agent,
    agentKey: agentKeys.privateKey as CryptoKey,
    agentKid,
    agentJwk: agentJwk as Record<string, unknown>,
    payloadStore,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** One stored cookie. A browser keeps cookies apart by name *and* path, and so does this. */
interface JarCookie {
  name: string
  value: string
  path: string
}

/** Follows the redirects of a login by hand, keeping the cookies the provider sets. */
async function signIn(url: URL): Promise<URL> {
  // The provider scopes its interaction cookies to a path and, when one login
  // step gives way to the next, deletes the old cookie under its old path while
  // setting a new one under another. Only a jar that honours paths keeps both straight.
  const jar: JarCookie[] = []
  let current = url
  for (let hop = 0; hop < 10; hop += 1) {
    const header = jar
      .filter(
        ({ path }) =>
          current.pathname === path || current.pathname.startsWith(`${path.replace(/\/$/, '')}/`),
      )
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ')
    const response = await fetch(current, {
      redirect: 'manual',
      headers: header ? { cookie: header } : {},
    })
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = cookie.split(';')
      const at = pair.indexOf('=')
      const name = pair.slice(0, at).trim()
      const pathAttribute = attributes
        .map((attribute) => attribute.trim())
        .find((a) => /^path=/i.test(a))
      // Without a Path attribute a cookie belongs to the directory it was set from.
      const path = pathAttribute
        ? pathAttribute.slice(5)
        : current.pathname.replace(/\/[^/]*$/, '') || '/'
      const stored = jar.findIndex((entry) => entry.name === name && entry.path === path)
      if (stored >= 0) jar.splice(stored, 1)
      const value = pair.slice(at + 1).trim()
      // An empty value is how a cookie is deleted.
      if (value) jar.push({ name, value, path })
    }
    const location = response.headers.get('location')
    if (!location)
      throw new Error(`Expected a redirect, got ${response.status} ${await response.text()}`)
    current = new URL(location, current)
    if (current.origin === new URL(REDIRECT).origin) return current
  }
  throw new Error('Too many redirects')
}

/** A client assertion: a short-lived JWT signed with the partner's own Ed25519 key. */
const assertion = (h: Harness, jti: string, key = h.agentKey, kid = h.agentKid) =>
  new SignJWT({})
    .setProtectedHeader({ alg: 'EdDSA', kid })
    .setIssuer(h.agent.account_id)
    .setSubject(h.agent.account_id)
    .setAudience(`${h.baseUrl}${OIDC_ROUTES.token}`)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(key)

/** Asks for tokens with a client assertion, the way a node that signs in with its key does. */
const tokenRequest = (h: Harness, assertion: string) =>
  fetch(`${h.baseUrl}${OIDC_ROUTES.token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'platform:read platform:write',
      resource: h.resource,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    }),
  })

/** What a refused token request said, with its status. */
const refusal = async (response: Response): Promise<[number, Record<string, unknown>]> => [
  response.status,
  (await response.json()) as Record<string, unknown>,
]

const discover = (baseUrl: string, clientId: string, auth?: client.ClientAuth) =>
  client.discovery(new URL(baseUrl), clientId, undefined, auth, {
    execute: [client.allowInsecureRequests],
  })

describe('the built-in OIDC provider on one port', () => {
  let h: Harness
  beforeAll(async () => {
    h = await start()
  })
  afterAll(async () => {
    await h.close()
  })

  /** What a token says about itself, without vouching for it: the claims of its JWT. */
  const decode = (token: string) =>
    decodeJwt(token) as { aud?: string; exp: number; iss: string; scope?: string; sub?: string }

  /** Signs nick in through the browser, asking for exactly what is given, and exchanges the code. */
  const grantFor = async (
    scope: string,
    { resource, prompt }: { resource?: string; prompt?: 'consent' } = {},
  ) => {
    const config = await discover(h.baseUrl, 'web-spa-public', client.None())
    const verifier = client.randomPKCECodeVerifier()
    const state = client.randomState()
    const callback = await signIn(
      client.buildAuthorizationUrl(config, {
        redirect_uri: REDIRECT,
        scope,
        state,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        ...(resource ? { resource } : {}),
        ...(prompt ? { prompt } : {}),
      }),
    )
    return client.authorizationCodeGrant(config, callback, {
      pkceCodeVerifier: verifier,
      expectedState: state,
    })
  }

  /** Presents a refresh token at the token endpoint, as a client that stored one would. */
  const refreshWith = (refresh_token: string) =>
    fetch(`${h.baseUrl}${OIDC_ROUTES.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token,
        client_id: 'web-spa-public',
      }),
    })

  it('publishes its discovery document and EdDSA keys, and serves the app beside them', async () => {
    const discovery = (await (await fetch(`${h.baseUrl}${OIDC_ROUTES.discovery}`)).json()) as {
      issuer: string
      jwks_uri: string
    }
    expect(discovery).toMatchObject({
      issuer: h.baseUrl,
      authorization_endpoint: `${h.baseUrl}/oauth/authorize`,
      token_endpoint: `${h.baseUrl}/oauth/token`,
      jwks_uri: `${h.baseUrl}/.well-known/jwks.json`,
      userinfo_endpoint: `${h.baseUrl}/oauth/userinfo`,
      revocation_endpoint: `${h.baseUrl}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      id_token_signing_alg_values_supported: ['EdDSA'],
    })
    const jwks = (await (await fetch(discovery.jwks_uri)).json()) as {
      keys: Record<string, unknown>[]
    }
    expect(jwks.keys).toHaveLength(1)
    expect(jwks.keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig' })
    expect(JSON.stringify(jwks)).not.toContain('"d"')

    // The Hono app answers on the same port, with the shared request id.
    const health = await fetch(`${h.baseUrl}/platform/v1/health`)
    expect(health.status).toBe(200)
    expect(health.headers.get('x-request-id')).toMatch(/^[\da-f-]{36}$/)
    const anonymous = await fetch(`${h.baseUrl}/platform/v1/me`)
    expect(anonymous.status).toBe(401)
    expect(await anonymous.json()).toMatchObject({ error: { code: 'unauthorized' } })
  })

  it('TC-AUTH-01: signs in with PKCE, issues a short-lived token, and ends a replayed refresh family', async () => {
    // A refresh token is issued for a consent the user saw, never for one merely implied.
    const first = await grantFor(SCOPES, { resource: h.resource, prompt: 'consent' })
    expect(first.expires_in).toBe(OIDC_ACCESS_TOKEN_TTL_SECONDS)
    // The scheme name is case-insensitive, and the provider spells it in lower case.
    expect(first.token_type?.toLowerCase()).toBe('bearer')
    expect(first.refresh_token).toBeTruthy()

    // The token is a JWT the platform verifies offline with the published key.
    const me = await fetch(`${h.baseUrl}/platform/v1/me`, {
      headers: { authorization: `Bearer ${first.access_token}` },
    })
    expect(await me.json()).toEqual({
      account_id: h.nick.account_id,
      handle: 'nick',
      kind: 'human',
      scope: ['platform:read', 'platform:write'],
      issuer: 'oidc',
    })
    expect(decode(first.access_token as string)).toMatchObject({
      sub: h.nick.account_id,
      aud: h.resource,
      iss: h.baseUrl,
    })

    // The refresh names no resource: the token is issued for the one the grant was made for.
    const rotated = await refreshWith(first.refresh_token!)
    expect(rotated.status).toBe(200)
    const second = (await rotated.json()) as { access_token: string; refresh_token: string }
    expect(second.refresh_token).not.toBe(first.refresh_token)
    expect(decode(second.access_token).aud).toBe(h.resource)
    const again = await fetch(`${h.baseUrl}/platform/v1/me`, {
      headers: { authorization: `Bearer ${second.access_token}` },
    })
    expect(again.status).toBe(200)

    // Presenting the used refresh token again is refused by name, and ends the whole family.
    const replay = await refreshWith(first.refresh_token!)
    expect(replay.status).toBe(401)
    expect(await replay.json()).toMatchObject({
      error: 'invalid_grant',
      code: 'auth_token_family_revoked',
    })
    // So the token issued in its place is worth nothing either.
    const dead = await refreshWith(second.refresh_token)
    expect(dead.status).toBe(400)
    expect(await dead.json()).toMatchObject({ error: 'invalid_grant' })
  })

  it('issues a refresh token only for a consent to offline access', async () => {
    // The scope is asked for, but the request did not prompt for the consent it needs.
    const consentless = await grantFor(SCOPES, { resource: h.resource })
    expect(consentless.refresh_token).toBeUndefined()
    // A consent to everything but offline access gives none either.
    const online = await grantFor('openid profile platform:read', {
      resource: h.resource,
      prompt: 'consent',
    })
    expect(online.refresh_token).toBeUndefined()
    // A plain sign-in that consented to offline access goes on without the browser session.
    const offline = await grantFor('openid profile offline_access', { prompt: 'consent' })
    expect(offline.refresh_token).toBeTruthy()
    expect((await refreshWith(offline.refresh_token!)).status).toBe(200)
  })

  it('refuses an authorization that comes without a PKCE verifier', async () => {
    const config = await discover(h.baseUrl, 'web-spa-public', client.None())
    const state = client.randomState()
    const authorize = client.buildAuthorizationUrl(config, {
      redirect_uri: REDIRECT,
      scope: SCOPES,
      state,
      resource: h.resource,
    })
    const callback = await signIn(authorize)
    await expect(
      client.authorizationCodeGrant(config, callback, { expectedState: state }),
    ).rejects.toThrow()
  })

  it('refuses a state that is not ours', async () => {
    const config = await discover(h.baseUrl, 'web-spa-public', client.None())
    const verifier = client.randomPKCECodeVerifier()
    const authorize = client.buildAuthorizationUrl(config, {
      redirect_uri: REDIRECT,
      scope: SCOPES,
      state: client.randomState(),
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      resource: h.resource,
    })
    const callback = await signIn(authorize)
    await expect(
      client.authorizationCodeGrant(config, callback, {
        pkceCodeVerifier: verifier,
        expectedState: 'forged',
      }),
    ).rejects.toThrow()
  })

  it('answers userinfo for a sign-in, and keeps each token to its own audience', async () => {
    // A sign-in that asks for identity alone gets a token for the provider itself.
    const identity = await grantFor('openid profile')
    const userinfo = await fetch(`${h.baseUrl}${OIDC_ROUTES.userinfo}`, {
      headers: { authorization: `Bearer ${identity.access_token}` },
    })
    expect(userinfo.status).toBe(200)
    expect(await userinfo.json()).toMatchObject({
      sub: h.nick.account_id,
      preferred_username: 'nick',
      name: 'Someone',
      home_domain: 'team-a.com',
    })
    // It carries no platform scope, so it opens nothing on the platform API.
    const stranger = await fetch(`${h.baseUrl}/platform/v1/me`, {
      headers: { authorization: `Bearer ${identity.access_token}` },
    })
    expect(stranger.status).toBe(401)

    // A token for the platform API is bound to that audience, and is refused by userinfo.
    const api = await grantFor(SCOPES, { resource: h.resource })
    const mixed = await fetch(`${h.baseUrl}${OIDC_ROUTES.userinfo}`, {
      headers: { authorization: `Bearer ${api.access_token}` },
    })
    expect(mixed.status).toBe(401)
    expect(await mixed.json()).toMatchObject({ error: 'invalid_token' })
    // Asking for a platform scope binds the token to the platform API, named or not.
    const unnamed = await grantFor('openid profile platform:read')
    expect(decode(unnamed.access_token).aud).toBe(h.resource)
  })

  it('TC-AUTH-02: authenticates a partner by a private-key JWT and names the account in the token', async () => {
    const config = await discover(
      h.baseUrl,
      h.agent.account_id,
      client.PrivateKeyJwt({ key: h.agentKey, kid: h.agentKid }),
    )
    const tokens = await client.clientCredentialsGrant(config, {
      scope: 'platform:read platform:write',
      resource: h.resource,
    })
    const me = await fetch(`${h.baseUrl}/platform/v1/me`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
    // The partner is an account like any other, registered under its own id.
    expect(await me.json()).toMatchObject({ account_id: h.agent.account_id, kind: 'agent' })
  })

  it('TC-AUTH-02: refuses a client assertion that is used twice, and says why', async () => {
    const first = await tokenRequest(h, await assertion(h, 'jti_replay_probe_0001'))
    expect(first.status).toBe(200)

    const replay = await tokenRequest(h, await assertion(h, 'jti_replay_probe_0001'))
    expect(replay.status).toBe(401)
    const body = (await replay.json()) as { error: string; code?: string }
    expect(body.error).toBe('invalid_client')
    expect(body.code).toBe('oauth_jti_replayed')
  })

  it('TC-AUTH-02: refuses a tampered assertion as an unknown client, without calling it a replay', async () => {
    const impostor = await generateKeyPair('EdDSA', { extractable: true })
    const forged = await tokenRequest(
      h,
      await assertion(h, 'jti_forged_0001', impostor.privateKey as CryptoKey),
    )
    expect(forged.status).toBe(401)
    const body = (await forged.json()) as { error: string; code?: string }
    expect(body.error).toBe('invalid_client')
    expect(body.code).toBeUndefined()
  })

  it('keeps its state in the payload store, so a store can be any platform database', () => {
    // The grant behind the tokens issued above lives in the store, not in the provider.
    expect(h.payloadStore.size()).toBeGreaterThan(0)
  })
})

describe('an account’s devices as its OAuth client', () => {
  let h: Harness
  beforeAll(async () => {
    h = await start({
      // No partner is configured by hand: the web client alone.
      clients: () => [webPublicClient('web-spa-public', [REDIRECT])],
      adapter: (payloadStore, hooks, accounts) =>
        createDeviceClientAdapter(payloadStore, deviceKeysOf(accounts), hooks),
    })
  })
  afterAll(async () => {
    await h.close()
  })

  const register = (im_node_id: string) =>
    h.accounts.registerDevice({
      account_id: h.agent.account_id,
      im_node_id,
      device_name: 'CoWorker node',
      device_kind: 'coworker_runtime',
      ed25519_pub: String(h.agentJwk['x']),
      x25519_pub: Buffer.alloc(32, 1).toString('base64url'),
      enc_key_binding: Buffer.alloc(32, 2).toString('base64url'),
    })

  it('is nobody to the provider until a key is registered', async () => {
    const nobody = await tokenRequest(
      h,
      await assertion(h, 'device_nobody_0001', h.agentKey, 'im_7Rq2mPxW9kLb'),
    )
    expect(await refusal(nobody)).toMatchObject([401, { error: 'invalid_client' }])
  })

  it('is read from the devices the account has mounted, in the one shape a key set states', async () => {
    const keys = deviceKeysOf(h.accounts)
    expect(await keys.keys(h.agent.account_id)).toBeUndefined()
    await register('im_7Rq2mPxW9kLb')
    const x = String(h.agentJwk['x'])
    const stated = { kty: 'OKP', crv: 'Ed25519', x, kid: 'im_7Rq2mPxW9kLb' }
    expect(await keys.keys(h.agent.account_id)).toEqual({ keys: [stated] })

    // The same key written as PEM is the same key.
    const pem = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
      .export({ type: 'spki', format: 'pem' })
      .toString()
    expect(ed25519Jwk(pem, 'pem')).toEqual({ kty: 'OKP', crv: 'Ed25519', x, kid: 'pem' })
    // A key that is not one is left out, and an account that is not there has none.
    for (const wrong of [
      '',
      'not a key',
      Buffer.alloc(31, 1).toString('base64url'),
      '-----BEGIN PUBLIC KEY-----\nnope',
    ])
      expect(ed25519Jwk(wrong, 'x'), wrong).toBeUndefined()
    expect(await keys.keys('acc_nobody')).toBeUndefined()

    // A device that was withdrawn is no longer among them.
    const second = await register('im_7Rq2mPxW9kLc')
    expect((await keys.keys(h.agent.account_id))!.keys).toHaveLength(2)
    await h.accounts.revokeDevice(h.agent.account_id, second.device_id)
    expect(await keys.keys(h.agent.account_id)).toEqual({ keys: [stated] })
  })

  it('TC-AUTH-02: signs in by a private-key JWT once a device is registered', async () => {
    const KID = 'im_7Rq2mPxW9kLb'
    const signed = (jti: string, key = h.agentKey) => assertion(h, jti, key, KID)
    const config = await discover(
      h.baseUrl,
      h.agent.account_id,
      client.PrivateKeyJwt({ key: h.agentKey, kid: KID }),
    )
    const tokens = await client.clientCredentialsGrant(config, {
      scope: 'platform:read platform:write',
      resource: h.resource,
    })
    const me = await fetch(`${h.baseUrl}/platform/v1/me`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
    // The device is the account, as a partner registered by hand would be.
    expect(await me.json()).toMatchObject({ account_id: h.agent.account_id, kind: 'agent' })

    // An assertion that is sent twice is refused by name...
    const first = await tokenRequest(h, await signed('device_replay_0001'))
    expect(first.status).toBe(200)
    expect(await refusal(await tokenRequest(h, await signed('device_replay_0001')))).toMatchObject([
      401,
      { error: 'invalid_client', code: 'oauth_jti_replayed' },
    ])
    // ...and one signed with a key that was never registered is not a replay.
    const impostor = await generateKeyPair('EdDSA', { extractable: true })
    const forged = await refusal(
      await tokenRequest(h, await signed('device_forged_0001', impostor.privateKey as CryptoKey)),
    )
    expect(forged).toMatchObject([401, { error: 'invalid_client' }])
    expect(forged[1]['code']).toBeUndefined()
  })

  it('stops signing in with the request that withdraws it', async () => {
    const KID = 'im_7Rq2mPxW9kLd'
    const device = await register(KID)
    const signed = (jti: string) => assertion(h, jti, h.agentKey, KID)
    expect((await tokenRequest(h, await signed('device_live_0001'))).status).toBe(200)

    await h.accounts.revokeDevice(h.agent.account_id, device.device_id)
    expect(
      await refusal(await tokenRequest(h, await signed('device_withdrawn_0001'))),
    ).toMatchObject([401, { error: 'invalid_client' }])
  })

  it('restricts OAuth CORS to the issuer, configured origins, and client redirect origins', async () => {
    const allowedOrigin = new URL(REDIRECT).origin
    const ok = await fetch(`${h.baseUrl}${OIDC_ROUTES.revoke}`, {
      method: 'POST',
      headers: {
        origin: allowedOrigin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        token: 'not-a-real-token',
        client_id: 'web-spa-public',
      }),
    })
    expect(ok.headers.get('access-control-allow-origin')).toBe(allowedOrigin)

    const blocked = await fetch(`${h.baseUrl}${OIDC_ROUTES.revoke}`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        token: 'not-a-real-token',
        client_id: 'web-spa-public',
      }),
    })
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull()
  })
})
