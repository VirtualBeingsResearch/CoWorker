import { describe, expect, it } from 'vitest'
import { createLocalJWKSet, jwtVerify } from 'jose'
import { AccountService, InMemoryAccountStore } from '../../src/auth/accounts.js'
import {
  InMemorySigningKeyStore,
  deriveSealingKey,
  openSecret,
  sealSecret,
} from '../../src/auth/keyRing.js'
import { LOCAL_TOKEN_AUDIENCE, LocalJwtAuthority, localIssuer } from '../../src/auth/localJwt.js'
import { PLATFORM_READ, TokenAuthenticator, tokenVerifier } from '../../src/auth/tokenAuth.js'
import { isPlatformError } from '../../src/errors.js'

const NODE = 'im_9xK2mPqR7vLw'
const NICK = {
  account_id: 'acc_01JFK9AAAAAAAAAAAAAAAA',
  handle: 'nick',
  home_domain: `${NODE}.local`,
  kind: 'human' as const,
}

const codeOf = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'resolved'
  } catch (error) {
    return isPlatformError(error) ? error.code : 'not a platform error'
  }
}

describe('the local JWT authority of a host without a public domain', () => {
  it('issues under a urn: issuer, which node-oidc-provider would refuse', async () => {
    const authority = await LocalJwtAuthority.open({ im_node_id: NODE })
    const { access_token, token_type, expires_in, claims } = await authority.issueAccessToken(NICK)
    expect(authority.issuer).toBe(`urn:virtualbeings:platform:local:${NODE}`)
    expect(localIssuer(NODE)).toBe(authority.issuer)
    expect(token_type).toBe('Bearer')
    expect(expires_in).toBe(900)
    expect(claims).toMatchObject({
      iss: authority.issuer,
      sub: NICK.account_id,
      aud: LOCAL_TOKEN_AUDIENCE,
      handle: 'nick',
      home_domain: `${NODE}.local`,
      kind: 'human',
    })
    // The claims can be read back from outside, with the published key alone.
    const { payload, protectedHeader } = await jwtVerify(
      access_token,
      createLocalJWKSet(authority.jwks()),
    )
    expect(protectedHeader).toMatchObject({ alg: 'EdDSA' })
    expect(payload.sub).toBe(NICK.account_id)
  })

  it('carries the scope, the device and the node it was issued for', async () => {
    const authority = await LocalJwtAuthority.open({ im_node_id: NODE })
    const issued = await authority.issueAccessToken(NICK, {
      scope: 'platform:read',
      device_id: 'dev_01JFK',
      im_node_id: NODE,
    })
    expect(issued.claims).toMatchObject({
      scope: 'platform:read',
      device_id: 'dev_01JFK',
      im_node_id: NODE,
    })
    expect(await authority.verifyAccessToken(issued.access_token)).toEqual(issued.claims)
  })

  it('tells an expired token from one that was never issued here', async () => {
    let now = new Date('2026-12-11T14:00:00.000Z')
    const authority = await LocalJwtAuthority.open({ im_node_id: NODE, now: () => now })
    const { access_token } = await authority.issueAccessToken(NICK)
    now = new Date('2026-12-11T15:00:00.000Z')
    expect(await codeOf(() => authority.verifyAccessToken(access_token))).toBe('auth_token_expired')

    const [head, body, signature] = access_token.split('.') as [string, string, string]
    // Always change actual signature bits; a constant suffix can match the generated token.
    const tampered = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
    expect(await codeOf(() => authority.verifyAccessToken(`${head}.${body}.${tampered}`))).toBe(
      'unauthorized',
    )
    expect(await codeOf(() => authority.verifyAccessToken('not a token at all'))).toBe(
      'unauthorized',
    )
    // A token of another device's authority is not accepted here.
    const other = await LocalJwtAuthority.open({ im_node_id: 'im_OtherNode000' })
    const foreign = (await other.issueAccessToken(NICK)).access_token
    expect(await codeOf(() => authority.verifyAccessToken(foreign))).toBe('unauthorized')
  })

  it('keeps signing the same key across restarts when it is given a store and a secret', async () => {
    const store = new InMemorySigningKeyStore()
    const sealingKey = deriveSealingKey('a platform sealing secret of at least 32 bytes')
    const first = await LocalJwtAuthority.open({ im_node_id: NODE, store, sealingKey })
    const { access_token } = await first.issueAccessToken(NICK)
    const restarted = await LocalJwtAuthority.open({ im_node_id: NODE, store, sealingKey })
    expect((await restarted.verifyAccessToken(access_token)).sub).toBe(NICK.account_id)
    // Only one key was ever made, and it is stored sealed.
    const keys = await store.list()
    expect(keys).toHaveLength(1)
    expect(JSON.stringify(keys)).not.toContain('"d"')
    expect(JSON.parse(openSecret(keys[0]!.private_jwk_enc, sealingKey))).toMatchObject({
      kty: 'OKP',
      crv: 'Ed25519',
    })
  })

  it('signs with a new key on every start without a store, so old tokens die with the process', async () => {
    const first = await LocalJwtAuthority.open({ im_node_id: NODE })
    const { access_token } = await first.issueAccessToken(NICK)
    const restarted = await LocalJwtAuthority.open({ im_node_id: NODE })
    expect(await codeOf(() => restarted.verifyAccessToken(access_token))).toBe('unauthorized')
  })

  it('refuses a node id that is not an im-proto one', async () => {
    expect(await codeOf(() => LocalJwtAuthority.open({ im_node_id: 'laptop' }))).toBe(
      'invalid_params',
    )
  })
})

describe('sealed secrets', () => {
  it('opens only with the key that sealed it', () => {
    const key = deriveSealingKey('a platform sealing secret of at least 32 bytes')
    const sealed = sealSecret('{"kty":"OKP","d":"secret"}', key)
    expect(sealed).not.toContain('secret')
    expect(sealed.split('.')[0]).toBe('v1')
    expect(openSecret(sealed, key)).toBe('{"kty":"OKP","d":"secret"}')
    expect(() =>
      openSecret(sealed, deriveSealingKey('another secret of at least 32 bytes long')),
    ).toThrow()
    expect(() => openSecret('v1.only-two', key)).toThrow('Malformed')
    // The same text is sealed differently every time.
    expect(sealSecret('x', key)).not.toBe(sealSecret('x', key))
    expect(() => deriveSealingKey('too short')).toThrow('at least 32')
  })
})

describe('authenticating a request', () => {
  async function fixture() {
    const store = new InMemoryAccountStore()
    const accounts = new AccountService(store)
    const authority = await LocalJwtAuthority.open({ im_node_id: NODE })
    const authenticator = new TokenAuthenticator({
      accounts,
      verifiers: [tokenVerifier('local', (token) => authority.verifyAccessToken(token))],
    })
    const account = await accounts.createLocalAccount({ im_node_id: NODE, handle: 'nick' })
    return { store, accounts, authority, authenticator, account }
  }
  const bearer = (token: string) => `Bearer ${token}`

  it('turns a valid token into the account it names', async () => {
    const { authenticator, authority, account } = await fixture()
    const { access_token } = await authority.issueAccessToken(account)
    const caller = await authenticator.authenticate(bearer(access_token))
    expect(caller).toMatchObject({
      account: { account_id: account.account_id, handle: 'nick' },
      scope: ['platform:read', 'platform:write'],
      issuer: 'local',
    })
    expect(caller.actor).toEqual({
      account_id: account.account_id,
      home_platform_node_id: NODE,
      kind: 'human',
    })
    expect(() => authenticator.requireScope(caller, PLATFORM_READ)).not.toThrow()
  })

  it('refuses a request with no usable credential', async () => {
    const { authenticator, authority, account } = await fixture()
    const token = (await authority.issueAccessToken(account)).access_token
    for (const header of [
      undefined,
      '',
      'Bearer',
      'Basic abc',
      'Bearer short',
      `Token ${token}`,
      `bearer ${token}`,
    ])
      expect(await codeOf(() => authenticator.authenticate(header)), String(header)).toBe(
        'unauthorized',
      )
  })

  it('ends the session of a suspended account, and of a revoked device, and no other', async () => {
    const { store, accounts, authenticator, authority, account } = await fixture()
    const device = await accounts.registerDevice({
      account_id: account.account_id,
      im_node_id: NODE,
      device_name: 'This laptop',
      device_kind: 'dsh_desktop',
      ed25519_pub: 'dGVzdC1lZDI1NTE5LXB1YmxpYy1rZXktMDAx',
      x25519_pub: 'dGVzdC1lZDI1NTE5LXB1YmxpYy1rZXktMDAx',
      enc_key_binding: 'dGVzdC1lZDI1NTE5LWtleS1iaW5kaW5nLTAwMQ',
    })
    const issued = await authority.issueAccessToken(account, { device_id: device.device_id })
    expect((await authenticator.authenticate(bearer(issued.access_token))).account.account_id).toBe(
      account.account_id,
    )

    await accounts.revokeDevice(account.account_id, device.device_id)
    expect(await codeOf(() => authenticator.authenticate(bearer(issued.access_token)))).toBe(
      'auth_token_family_revoked',
    )

    const other = await accounts.createLocalAccount({ im_node_id: NODE, handle: 'second' })
    const otherToken = (await authority.issueAccessToken(other)).access_token
    expect((await authenticator.authenticate(bearer(otherToken))).account.account_id).toBe(
      other.account_id,
    )

    await store.putAccount({ ...account, status: 'suspended' })
    const fresh = (await authority.issueAccessToken(account)).access_token
    expect(await codeOf(() => authenticator.authenticate(bearer(fresh)))).toBe(
      'auth_token_family_revoked',
    )
    // The other account on the same node is untouched.
    expect((await authenticator.authenticate(bearer(otherToken))).account.account_id).toBe(
      other.account_id,
    )
  })

  it('follows a merged account to the one that absorbed it', async () => {
    const { accounts, authenticator, authority, account } = await fixture()
    const target = await accounts.createLocalAccount({ im_node_id: NODE, handle: 'main' })
    const { access_token } = await authority.issueAccessToken(account)
    await accounts.mergeAccounts(account.account_id, target.account_id)
    expect((await authenticator.authenticate(bearer(access_token))).account.account_id).toBe(
      target.account_id,
    )
  })

  it('refuses a token whose account no longer exists', async () => {
    const { authenticator, authority } = await fixture()
    // Signed correctly, for an account this host does not have.
    const ghost = await authority.issueAccessToken(NICK)
    expect(await codeOf(() => authenticator.authenticate(bearer(ghost.access_token)))).toBe(
      'unauthorized',
    )
  })

  it('answers permission_denied when the token lacks the scope an action needs', async () => {
    const { accounts, authenticator, authority } = await fixture()
    const account = await accounts.createLocalAccount({ im_node_id: NODE, handle: 'reader' })
    const reader = await authenticator.authenticate(
      bearer((await authority.issueAccessToken(account, { scope: 'platform:read' })).access_token),
    )
    expect(() => authenticator.requireScope(reader, 'platform:write')).toThrow(
      expect.objectContaining({ code: 'permission_denied', details: { scope: 'platform:write' } }),
    )
  })
})
