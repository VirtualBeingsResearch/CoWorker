/**
 * What a host cannot see for itself: that a token was written by the outside
 * provider it names, and that whoever registers a device holds the key they
 * say is its.
 *
 * The provider here is a fixture on this machine, reached by the name on its
 * certificate. No name is looked up for real, and the host is told, as an
 * administrator tells it, which name it may reach on a private address.
 */
import { generateKeyPairSync, sign, type JsonWebKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import type { OauthProviderRecord, SafeOutboundPolicy } from '../../src/auth/oauth-client.js'
import { isPlatformError } from '../../src/errors.js'
import type { OauthProviderStore } from '../../src/storage/oauthProviders.js'
import {
  deviceProofMessage,
  ExternalIdentities,
  type ExternalIdentityOptions,
  IDENTITY_CHALLENGE_TTL_MS,
  IdentityChallenges,
  readKey,
  verifyDeviceProof,
} from '../../src/host/identity.js'
import { ADMIN, NODE, OTHER, listOf, openHost, recordOf } from './harness.js'

/** What a token is signed with here: a key, or the bytes of a shared secret. */
type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'] | Uint8Array

/** How a call was refused — its code and what it says of the cause — or `taken` when it was not. */
const refusalOf = (error: unknown): unknown =>
  isPlatformError(error) ? [error.code, error.details ?? {}] : 'not a platform error'
const refusedWith = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
    return 'taken'
  } catch (error) {
    return refusalOf(error)
  }
}
const refusal = (run: () => unknown): unknown => {
  try {
    run()
    return 'taken'
  } catch (error) {
    return refusalOf(error)
  }
}

describe('a nonce given before leaving for a provider', () => {
  it('is read only for the account it was given to, only once, and only in time', () => {
    let now = 1_000_000
    const challenges = new IdentityChallenges(() => now)
    const nonce = challenges.issue('acct_nick')
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{32}$/)
    // Brought back for another account: not read, and spent on the attempt.
    expect(challenges.take(nonce, 'acct_other')).toBe(false)
    expect(challenges.take(nonce, 'acct_nick')).toBe(false)

    const once = challenges.issue('acct_nick')
    expect(challenges.take(once, 'acct_nick')).toBe(true)
    expect(challenges.take(once, 'acct_nick')).toBe(false)
    // Two challenges are never the same one.
    expect(challenges.issue('acct_nick')).not.toBe(nonce)

    const late = challenges.issue('acct_nick')
    now += IDENTITY_CHALLENGE_TTL_MS
    expect(challenges.take(late, 'acct_nick')).toBe(false)
    // Anything that is not a nonce is not one.
    for (const notANonce of [undefined, null, 42, '', {}, ['x']])
      expect(challenges.take(notANonce, 'acct_nick')).toBe(false)
  })

  it('lets an account leave more than once, and keeps each leaving apart', () => {
    const challenges = new IdentityChallenges(() => 0)
    const first = challenges.issue('acct_nick')
    const second = challenges.issue('acct_nick')
    expect(first).not.toBe(second)
    // The second is read, and the first still is.
    expect(challenges.take(second, 'acct_nick')).toBe(true)
    expect(challenges.take(first, 'acct_nick')).toBe(true)
  })
})

describe('a key as a device states it', () => {
  it('is read only as it is written: base64url, of exactly the length the key has', () => {
    const key = Buffer.alloc(32, 7).toString('base64url')
    expect(readKey(key, 'ed25519_pub', 32)).toBe(key)
    expect(readKey(key, 'x25519_pub', 32)).toBe(key)
    const wrong: unknown[] = [
      undefined,
      42,
      '',
      'has+padding==',
      'has/slash',
      `${key.slice(0, -1)}B`,
      `${key}x`,
      Buffer.alloc(31, 7).toString('base64url'),
      Buffer.alloc(33, 7).toString('base64url'),
    ]
    for (const value of wrong)
      expect(
        refusal(() => readKey(value, 'ed25519_pub', 32)),
        String(value),
      ).toEqual(['invalid_params', { ed25519_pub: 'not_a_key' }])
  })
})

describe('a device registering its key', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const ed25519 = (publicKey.export({ format: 'jwk' }) as JsonWebKey)['x']!
  const registration = {
    account_id: OTHER.account_id,
    im_node_id: NODE,
    ed25519_pub: ed25519,
    x25519_pub: Buffer.alloc(32, 1).toString('base64url'),
    enc_key_binding: Buffer.alloc(32, 2).toString('base64url'),
  }
  const message = deviceProofMessage(registration)
  const proof = sign(null, message, privateKey).toString('base64url')

  it('signs everything the registration says, and who it is for', () => {
    expect(Buffer.from(message).toString('utf8')).toBe(
      [
        'coworker-platform-device-v1',
        OTHER.account_id,
        NODE,
        ed25519,
        registration.x25519_pub,
        registration.enc_key_binding,
      ].join('\n'),
    )
    expect(verifyDeviceProof(proof, message, ed25519)).toBe(true)
  })

  it('is refused when anything of it was changed after it was signed', () => {
    const another = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as JsonWebKey
    // For another account, another node, or with another key bound.
    for (const changed of [
      { ...registration, account_id: ADMIN.account_id },
      { ...registration, im_node_id: 'im_0123456789ab' },
      { ...registration, x25519_pub: Buffer.alloc(32, 9).toString('base64url') },
      { ...registration, enc_key_binding: Buffer.alloc(32, 9).toString('base64url') },
    ])
      expect(verifyDeviceProof(proof, deviceProofMessage(changed), ed25519)).toBe(false)
    // Made with a key that is not the one registered.
    expect(verifyDeviceProof(proof, message, another['x']!)).toBe(false)
    expect(
      verifyDeviceProof(
        sign(null, message, generateKeyPairSync('ed25519').privateKey).toString('base64url'),
        message,
        ed25519,
      ),
    ).toBe(false)
    // Changed by a byte.
    const tampered = Buffer.from(proof, 'base64url')
    tampered[3] = tampered[3]! ^ 0x10
    expect(verifyDeviceProof(tampered.toString('base64url'), message, ed25519)).toBe(false)
    // Not a signature, or not one of this length, or for a key that is not a key.
    const notAProof: unknown[] = [
      undefined,
      42,
      '',
      'not a signature!',
      Buffer.alloc(63, 1).toString('base64url'),
      Buffer.alloc(65, 1).toString('base64url'),
    ]
    for (const value of notAProof) expect(verifyDeviceProof(value, message, ed25519)).toBe(false)
    expect(verifyDeviceProof(proof, message, Buffer.alloc(32, 9).toString('base64url'))).toBe(false)
    expect(verifyDeviceProof(proof, Buffer.from('something else'), ed25519)).toBe(false)
  })

  it('is refused as the twin of a valid signature: one message, one signature', () => {
    // Ed25519 states a number that is checked modulo the order of its group.
    // With the order added — once, or many times over — it is the same
    // signature to the mathematics. It is not one here, whatever the verifier
    // underneath would have made of it.
    const order = 2n ** 252n + 27742317777372353535851937790883648493n
    const twin = (added: bigint): Buffer => {
      const bytes = Buffer.from(proof, 'base64url')
      let number = 0n
      for (let at = 63; at >= 32; at -= 1) number = (number << 8n) | BigInt(bytes[at]!)
      number += added
      for (let at = 32; at < 64; at += 1) {
        bytes[at] = Number(number & 0xffn)
        number >>= 8n
      }
      return bytes
    }
    for (const added of [order, order * 2n, order * 8n, order * 100n])
      expect(verifyDeviceProof(twin(added).toString('base64url'), message, ed25519)).toBe(false)
    // The signature itself is read again, as many times as it is asked.
    expect(verifyDeviceProof(proof, message, ed25519)).toBe(true)
  })
})

/** The providers a host was told to trust, as it keeps them. */
const providersOf = (records: OauthProviderRecord[]): OauthProviderStore => ({
  list: async ({ enabledOnly } = {}) => records.filter(({ enabled }) => !enabledOnly || enabled),
  getBySlug: async (slug) => records.find(({ slug: known }) => known === slug),
  put: () => Promise.resolve(),
  delete: async () => false,
})

describe('a token from an outside provider', () => {
  const tls = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/tls')
  const ca = readFileSync(path.join(tls, 'ca-cert.pem'))
  const CLIENT_ID = 'coworker-test'
  const KID = 'fixture-1'
  /** The fixture's name resolves to this machine, and the host is told it may reach it there. */
  const policy: SafeOutboundPolicy = {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    allowedHosts: ['idp.example.test'],
    ca,
  }

  let server: HttpsServer
  /** Where the fixture is, as an issuer is written. */
  let issuer: string
  let port: number
  let signing: SigningKey
  /** A key the fixture signs with and does not publish. */
  let stray: SigningKey
  let record: OauthProviderRecord
  let store: OauthProviderStore
  /** Every request the fixture was asked, by the host it was asked of. */
  const asked: string[] = []

  interface Writing {
    key?: Uint8Array | SigningKey
    alg?: string
    iss?: string
    aud?: string
    /** Seconds from now. Negative for a token that already ran out. */
    exp?: number
  }

  /** A token as the provider writes one. Everything about it may be replaced. */
  const written = (payload: Record<string, unknown>, writing: Writing = {}) =>
    new SignJWT(payload)
      .setProtectedHeader(
        writing.alg === 'EdDSA' || writing.alg === undefined
          ? { alg: 'EdDSA', kid: KID }
          : { alg: writing.alg },
      )
      .setIssuer(writing.iss ?? issuer)
      .setAudience(writing.aud ?? CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + (writing.exp ?? 600))
      .sign(writing.key ?? signing)

  /** The token for an account that left with `nonce`: who it is at the provider. */
  const mint = (nonce: string, writing: Writing = {}) =>
    written(
      { nonce, sub: 'other-at-the-provider', email: 'other@example.test', email_verified: true },
      writing,
    )

  const fresh = (providers = store, options: ExternalIdentityOptions = { policy }) =>
    new ExternalIdentities(providers, options)

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true })
    signing = pair.privateKey
    const x = (await exportJWK(pair.publicKey))['x']!
    stray = (await generateKeyPair('EdDSA')).privateKey
    server = createHttpsServer(
      {
        key: readFileSync(path.join(tls, 'server-key.pem')),
        cert: readFileSync(path.join(tls, 'server-cert.pem')),
      },
      (request, response) => {
        asked.push(`${request.headers.host} ${request.url}`)
        const reply = (document: unknown) => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(document))
        }
        if (request.url === '/.well-known/openid-configuration')
          return void reply({
            issuer,
            jwks_uri: `${issuer}/jwks`,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            userinfo_endpoint: `${issuer}/userinfo`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['EdDSA'],
            token_endpoint_auth_methods_supported: ['none'],
            code_challenge_methods_supported: ['S256'],
          })
        if (request.url === '/jwks')
          return void reply({ keys: [{ kty: 'OKP', crv: 'Ed25519', kid: KID, x }] })
        response.writeHead(404)
        response.end()
      },
    )
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    port = (server.address() as AddressInfo).port
    issuer = `https://idp.example.test:${port}`
    record = {
      provider_id: 'op_fixture',
      slug: 'fixture',
      display_name: 'The fixture',
      kind: 'oidc',
      issuer_url: issuer,
      client_id: CLIENT_ID,
      client_secret_enc: '',
      scopes: 'openid email',
      enabled: true,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }
    store = providersOf([record])
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  })

  it('is read for the identity it vouches for, when it was written for this account', async () => {
    const identities = fresh()
    const nonce = identities.challenge(OTHER.account_id)
    expect(await identities.prove(await mint(nonce), OTHER.account_id)).toEqual({
      issuer,
      subject: 'other-at-the-provider',
      verified_email: 'other@example.test',
      email_verified: true,
    })
    // The provider was asked where it publishes its keys, and then for them. Nothing else.
    expect(asked.slice(-2)).toEqual([
      `idp.example.test:${port} /.well-known/openid-configuration`,
      `idp.example.test:${port} /jwks`,
    ])
  })

  it('is refused unless this account left with its nonce, and is read only once', async () => {
    const refused = ['unauthorized', {}]
    // No nonce was given to anyone.
    const nobody = fresh()
    const unasked = await mint('nobody gave this')
    expect(await refusedWith(() => nobody.prove(unasked, OTHER.account_id))).toEqual(refused)
    // Given to another account, who alone may bring it back.
    const theirs = fresh()
    const theirsToken = await mint(theirs.challenge(ADMIN.account_id))
    expect(await refusedWith(() => theirs.prove(theirsToken, OTHER.account_id))).toEqual(refused)
    // The same token again says nothing: the nonce was spent on the first reading.
    const once = fresh()
    const token = await mint(once.challenge(OTHER.account_id))
    expect((await once.prove(token, OTHER.account_id)).subject).toBe('other-at-the-provider')
    expect(await refusedWith(() => once.prove(token, OTHER.account_id))).toEqual(refused)
  })

  it('is refused when it says nothing of who it is for', async () => {
    const identities = fresh()
    const nameless = await written({
      nonce: identities.challenge(OTHER.account_id),
      email: 'x@example.test',
    })
    expect(await refusedWith(() => identities.prove(nameless, OTHER.account_id))).toEqual([
      'unauthorized',
      {},
    ])
  })

  it('is refused when it was changed, or was not written the way this host reads', async () => {
    /** How a token is written other than the one way. Each is given the nonce it was asked with. */
    const others: Record<string, (nonce: string) => Promise<string>> = {
      'for another client': (nonce) => mint(nonce, { aud: 'another-client' }),
      'naming its issuer another way': (nonce) => mint(nonce, { iss: `${issuer}/` }),
      'after it ran out': (nonce) => mint(nonce, { exp: -60 }),
      'with a key the provider does not publish': (nonce) => mint(nonce, { key: stray }),
      'with a shared secret': (nonce) =>
        mint(nonce, { alg: 'HS256', key: new TextEncoder().encode(CLIENT_ID) }),
      'changed after it was signed': async (nonce) => {
        const [header = '', payload = '', signature = ''] = (await mint(nonce)).split('.')
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
          string,
          unknown
        >
        const forged = Buffer.from(
          JSON.stringify({ ...claims, email: 'nick@example.test' }),
        ).toString('base64url')
        return [header, forged, signature].join('.')
      },
    }
    for (const [how, write] of Object.entries(others)) {
      const identities = fresh()
      const token = await write(identities.challenge(OTHER.account_id))
      // Refused the same way, whichever check it failed: nothing of the token is said.
      expect(await refusedWith(() => identities.prove(token, OTHER.account_id)), how).toEqual([
        'unauthorized',
        {},
      ])
    }
  })

  it('vouches for nobody when its provider is not one this host was told to trust', async () => {
    // Written by a provider this host has no record of. Nothing is asked of it.
    const identities = fresh()
    const stranger = await mint(identities.challenge(OTHER.account_id), {
      iss: `https://other.example.test:${port}`,
    })
    const before = asked.length
    const notConfigured = ['invalid_params', { id_token: 'issuer_not_configured' }]
    expect(await refusedWith(() => identities.prove(stranger, OTHER.account_id))).toEqual(
      notConfigured,
    )
    // A provider that was turned off is not there either.
    const off = fresh(providersOf([{ ...record, enabled: false }]))
    const offToken = await mint(off.challenge(OTHER.account_id))
    expect(await refusedWith(() => off.prove(offToken, OTHER.account_id))).toEqual(notConfigured)
    // Not a token at all.
    expect(await refusedWith(() => fresh().prove('not.a.token', OTHER.account_id))).toEqual([
      'unauthorized',
      {},
    ])
    expect(asked.length).toBe(before)
  })

  it('is asked of the provider only where the host is allowed to go', async () => {
    // The same provider, on an address this host was not told it may reach: it is not asked,
    // the one who brought the token is told nothing, and the host is told why.
    const failures: unknown[] = []
    const closed = fresh(store, {
      policy: { lookup: policy.lookup },
      onError: (error) => void failures.push(error),
    })
    const token = await mint(closed.challenge(OTHER.account_id))
    const before = asked.length
    expect(await refusedWith(() => closed.prove(token, OTHER.account_id))).toEqual([
      'unauthorized',
      {},
    ])
    expect(asked.length).toBe(before)
    expect(failures.map(refusalOf)).toEqual([['ssrf_target_blocked', {}]])
  })

  it('names to an account only the providers that are on', async () => {
    const identities = fresh(
      providersOf([
        record,
        { ...record, provider_id: 'op_off', slug: 'off', display_name: 'Off', enabled: false },
      ]),
    )
    expect(await identities.issuers()).toEqual([
      { slug: 'fixture', display_name: 'The fixture', kind: 'oidc' },
    ])
    expect(await identities.provider('fixture')).toEqual({
      slug: 'fixture',
      issuer_url: issuer,
      client_id: CLIENT_ID,
      scopes: ['openid', 'email'],
    })
    // A provider that is off and one that is not there are the same to an account.
    for (const slug of ['off', 'nowhere'])
      expect(await refusedWith(() => identities.provider(slug)), slug).toEqual(['not_found', {}])
  })

  it('binds to an account only what was proved, through the host’s own surface', async () => {
    const h = await openHost({ outbound: policy })
    try {
      await h.store.repos.oauthProviders.put(record)
      const token = await h.token(OTHER)
      const link = (id_token: string, who = token) =>
        h.call('POST', '/platform/v1/me/identities/link', { token: who, body: { id_token } })
      const identities = async (who = token) =>
        listOf(
          recordOf((await h.call('GET', '/platform/v1/me', { token: who })).body)['identities'],
        )

      const left = await h.call('POST', '/platform/v1/me/identities/challenge', { token })
      expect(left.status).toBe(200)
      const nonce = recordOf(left.body)['nonce']
      expect(typeof nonce).toBe('string')
      expect(listOf(recordOf(left.body)['providers'])).toEqual([
        { slug: 'fixture', display_name: 'The fixture', kind: 'oidc' },
      ])
      if (typeof nonce !== 'string') throw new Error('no nonce was given')

      // A token that was not written for this leaving binds nothing.
      const stranger = await link(await mint('a nonce nobody gave'))
      expect([stranger.status, recordOf(recordOf(stranger.body)['error'])['code']]).toEqual([
        401,
        'unauthorized',
      ])
      expect(await identities()).toEqual([])

      const bound = await link(await mint(nonce))
      expect(bound.status).toBe(200)
      const of = ({
        issuer: from,
        subject,
        verified_email,
        email_verified,
      }: Record<string, unknown>) => ({
        issuer: from,
        subject,
        verified_email,
        email_verified,
      })
      expect(of(recordOf(recordOf(bound.body)['identity']))).toEqual({
        issuer,
        subject: 'other-at-the-provider',
        verified_email: 'other@example.test',
        email_verified: true,
      })
      // What the account is shown is the same, and nothing more of how it was proved.
      const [shown] = await identities()
      expect(shown && of(shown)).toEqual({
        issuer,
        subject: 'other-at-the-provider',
        verified_email: 'other@example.test',
        email_verified: true,
      })
      expect(Object.keys(shown ?? {}).sort()).toEqual(
        [
          'created_at',
          'email_verified',
          'identity_id',
          'issuer',
          'subject',
          'verified_email',
        ].sort(),
      )

      // The same identity is one account's. Another account leaves for the provider with its own
      // nonce, is handed the same token there, and does not take it.
      const admin = await h.token(ADMIN)
      const adminLeft = await h.call('POST', '/platform/v1/me/identities/challenge', {
        token: admin,
      })
      const adminNonce = recordOf(adminLeft.body)['nonce']
      if (typeof adminNonce !== 'string') throw new Error('no nonce was given')
      const taken = await link(await mint(adminNonce), admin)
      expect(recordOf(recordOf(taken.body)['error'])['code']).toBe('oauth_identity_conflict')
      expect(await identities(admin)).toEqual([])
      expect(h.failures).toEqual([])
    } finally {
      await h.close()
    }
  })
})
