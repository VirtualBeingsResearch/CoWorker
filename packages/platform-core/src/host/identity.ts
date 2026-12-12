/**
 * What proves, to a host, something it cannot see for itself: that a token
 * was written by the outside provider it names, and that whoever registers a
 * device holds the key they say is its.
 *
 * Both are proofs of possession. An email address that happens to match is
 * never one (see `AccountService.linkIdentity`), and a public key that is
 * merely named is not either: the one who names a key signs with it.
 */
import { createPublicKey, randomBytes, verify, type JsonWebKey } from 'node:crypto'
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from 'jose'
import { type ExternalIdentity } from '../auth/accounts.js'
import { createSafeGetFetch, discoverExternalProvider } from '../auth/oauth-client.js'
import { isPlatformError, PlatformError } from '../errors.js'
import type { SafeOutboundPolicy } from '../auth/addresses.js'
import type { OauthProviderStore } from '../storage/oauthProviders.js'

/** How long an account has to come back from an outside provider with its token. */
export const IDENTITY_CHALLENGE_TTL_MS = 10 * 60_000
/** How many challenges are kept before the ones that ran out are dropped. */
const CHALLENGES_MAX = 1000

/** The signature algorithms an outside token may be signed with. A shared secret proves nothing here. */
const SIGNATURE_ALGORITHMS = [
  'EdDSA',
  'ES256',
  'ES384',
  'ES512',
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
]

/**
 * A nonce given to a signed-in account before it leaves for an outside
 * provider. The provider is asked to write it into the token it issues, and a
 * token is read only for the account the nonce was given to. A token stolen
 * from one session therefore cannot be bound by another.
 */
export class IdentityChallenges {
  private readonly pending = new Map<string, { account_id: string; expires_at: number }>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Gives an account a nonce to leave with. */
  issue(accountId: string): string {
    if (this.pending.size >= CHALLENGES_MAX) this.sweep()
    let nonce = randomBytes(24).toString('base64url')
    while (this.pending.has(nonce)) nonce = randomBytes(24).toString('base64url')
    this.pending.set(nonce, {
      account_id: accountId,
      expires_at: this.now() + IDENTITY_CHALLENGE_TTL_MS,
    })
    return nonce
  }

  /** Whether a nonce is the one given to this account and still in time. It is forgotten either way. */
  take(nonce: unknown, accountId: string): boolean {
    const challenge = typeof nonce === 'string' ? this.pending.get(nonce) : undefined
    if (typeof nonce === 'string') this.pending.delete(nonce)
    return challenge?.account_id === accountId && challenge.expires_at > this.now()
  }

  private sweep(): void {
    const now = this.now()
    for (const [nonce, challenge] of this.pending)
      if (challenge.expires_at <= now) this.pending.delete(nonce)
  }
}

const withoutSlash = (url: string): string => url.replace(/\/+$/, '')

/** What a library wrapped a refusal of this platform's in: the refusal itself. */
const unwrapped = (error: unknown): unknown =>
  error instanceof Error && isPlatformError(error.cause) ? error.cause : error

/** Reads a token's `iss` without vouching for the token. */
const issuerOf = (token: string): string | undefined => {
  try {
    const issuer = decodeJwt(token)['iss']
    return typeof issuer === 'string' ? issuer : undefined
  } catch {
    return undefined
  }
}

export interface ExternalIdentityOptions {
  challenges?: IdentityChallenges
  /** Where a provider may be reached. A provider an administrator placed in a private network is named here, and nowhere else. */
  policy?: SafeOutboundPolicy
  /** Told of a provider that could not be reached. Nothing of it is said to the one who brought the token. */
  onError?: (error: unknown) => void
}

/**
 * Checks that a token was written by the outside provider it names, and
 * reads who it is for. Only providers this host is configured to trust are
 * asked, and nothing is fetched from an address that is not the provider's own.
 */
export class ExternalIdentities {
  /** The keys of each provider, by where they are published. */
  private readonly keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>()
  private readonly challenges: IdentityChallenges
  private readonly policy: SafeOutboundPolicy | undefined
  private readonly onError: ((error: unknown) => void) | undefined

  constructor(
    private readonly providers: OauthProviderStore,
    options: ExternalIdentityOptions = {},
  ) {
    this.challenges = options.challenges ?? new IdentityChallenges()
    this.policy = options.policy
    this.onError = options.onError
  }

  /** Gives an account a nonce to leave with, for linking a login or signing in. */
  challenge(accountId: string): string {
    return this.challenges.issue(accountId)
  }

  /** The outside providers an account may leave for here. */
  async issuers(): Promise<Array<{ slug: string; display_name: string; kind: string }>> {
    return (await this.providers.list({ enabledOnly: true })).map(
      ({ slug, display_name, kind }) => ({ slug, display_name, kind }),
    )
  }

  /** The provider a slug names, and what a client needs to leave for it. */
  async provider(slug: string): Promise<{
    slug: string
    issuer_url: string
    client_id: string
    scopes: string[]
  }> {
    const found = await this.providers.getBySlug(slug)
    // A provider that is not there and one that is turned off are the same to a caller.
    if (!found || !found.enabled) throw new PlatformError('not_found')
    return {
      slug: found.slug,
      issuer_url: found.issuer_url,
      client_id: found.client_id,
      scopes: found.scopes.split(/\s+/).filter(Boolean),
    }
  }

  /**
   * Proves a token for `accountId`, and reads the identity it vouches for.
   * Answers `unauthorized` without saying which check failed.
   */
  async prove(idToken: string, accountId: string): Promise<ExternalIdentity> {
    const issuer = issuerOf(idToken)
    if (!issuer) throw new PlatformError('unauthorized')
    const provider = (await this.providers.list({ enabledOnly: true })).find(
      ({ issuer_url }) => withoutSlash(issuer_url) === withoutSlash(issuer),
    )
    // An issuer this host was not told to trust vouches for nobody here.
    if (!provider) throw PlatformError.invalid('id_token', 'issuer_not_configured')
    // The provider's keys are read apart from the checks on the token: a token that fails is
    // refused without a word, and a provider that could not be reached is the host's to know.
    const keys = await this.keysOf(provider).catch((error: unknown) => {
      this.onError?.(unwrapped(error))
      return null
    })
    if (!keys) throw new PlatformError('unauthorized')
    let claims: Record<string, unknown>
    try {
      const { payload } = await jwtVerify(idToken, keys, {
        issuer: provider.issuer_url,
        audience: provider.client_id,
        algorithms: SIGNATURE_ALGORITHMS,
      })
      claims = payload as Record<string, unknown>
    } catch {
      throw new PlatformError('unauthorized')
    }
    // Read only for the account the nonce was given to, and only once.
    if (!this.challenges.take(claims['nonce'], accountId)) throw new PlatformError('unauthorized')
    const subject = claims['sub']
    if (typeof subject !== 'string' || !subject) throw new PlatformError('unauthorized')
    const email = typeof claims['email'] === 'string' ? (claims['email'] as string) : null
    return {
      issuer,
      subject,
      ...(email !== null ? { verified_email: email } : {}),
      email_verified: claims['email_verified'] === true,
    }
  }

  /** The keys the provider publishes, fetched the way every outbound request here is. */
  private async keysOf(provider: { issuer_url: string; client_id: string }) {
    const known = this.keys.get(provider.issuer_url)
    if (known) return known
    const config = await discoverExternalProvider({
      issuer_url: provider.issuer_url,
      client_id: provider.client_id,
      policy: this.policy,
    })
    const jwksUri = config.serverMetadata().jwks_uri
    if (!jwksUri) throw new PlatformError('unauthorized')
    const keys = createRemoteJWKSet(new URL(jwksUri), {
      [customFetch]: createSafeGetFetch(this.policy),
      cacheMaxAge: 10 * 60_000,
    })
    this.keys.set(provider.issuer_url, keys)
    return keys
  }
}

/**
 * A public key as a device states it: base64url of exactly `bytes` octets, and
 * written the one way. The same octets can be written with a last character
 * that says more than they hold; that is not the key, whatever it reads as.
 */
export function readKey(value: unknown, name: string, bytes: number): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw PlatformError.invalid(name, 'not_a_key')
  const raw = Buffer.from(value, 'base64url')
  if (raw.length !== bytes || raw.toString('base64url') !== value)
    throw PlatformError.invalid(name, 'not_a_key')
  return value
}

/** What a device signs to show it holds the key it registers: everything the registration says, and who it is for. */
export function deviceProofMessage(input: {
  account_id: string
  im_node_id: string
  ed25519_pub: string
  x25519_pub: string
  enc_key_binding: string
}): Uint8Array {
  return Buffer.from(
    [
      'coworker-platform-device-v1',
      input.account_id,
      input.im_node_id,
      input.ed25519_pub,
      input.x25519_pub,
      input.enc_key_binding,
    ].join('\n'),
    'utf8',
  )
}

/**
 * The order of the group Ed25519 signs in. A signature states a number below
 * it, and the same number with the order added is the same signature to
 * whoever checks it — unless the checker reads the number.
 */
const EDDSA_GROUP_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n

/** Whether a signature is written the one way: its number, read little-endian, is below the group order. */
const writtenOnce = (signature: Buffer): boolean => {
  let number = 0n
  for (let at = 63; at >= 32; at -= 1) number = (number << 8n) | BigInt(signature[at]!)
  return number < EDDSA_GROUP_ORDER
}

/**
 * Whether `proof` is the Ed25519 signature of `message` by the key `ed25519Pub`
 * names. A signature that is the twin of a valid one is refused here, whatever
 * the verifier underneath makes of it, so that one message has exactly one
 * acceptable signature.
 */
export function verifyDeviceProof(
  proof: unknown,
  message: Uint8Array,
  ed25519Pub: string,
): boolean {
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]+$/.test(proof)) return false
  const signature = Buffer.from(proof, 'base64url')
  if (signature.length !== 64 || !writtenOnce(signature)) return false
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: ed25519Pub } as JsonWebKey,
      format: 'jwk',
    })
    return verify(null, message, key, signature)
  } catch {
    return false
  }
}
