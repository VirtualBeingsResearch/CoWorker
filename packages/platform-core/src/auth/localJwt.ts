/**
 * Access tokens of a host without a public domain, such as a desktop client.
 *
 * `node-oidc-provider` only issues under an `http(s)://` issuer, so a host like
 * this signs its own short-lived EdDSA tokens with `jose`. They serve the local
 * loopback client and a paired partner, and are not an identity for the open web.
 */
import { randomBytes } from 'node:crypto'
import { errors, type JSONWebKeySet } from 'jose'
import { IM_NODE_ID_PATTERN } from '@virtualbeings/im-proto'
import type { AccountKind, AccountRecord } from '../account.js'
import { ulid } from '../ids.js'
import { PlatformError } from '../errors.js'
import {
  InMemorySigningKeyStore,
  SEALING_KEY_BYTES,
  SigningKeyRing,
  type SigningKeyStore,
} from './keyRing.js'

export const LOCAL_ISSUER_PREFIX = 'urn:virtualbeings:platform:local:'
export const localIssuer = (imNodeId: string): string => `${LOCAL_ISSUER_PREFIX}${imNodeId}`
export const LOCAL_TOKEN_AUDIENCE = 'coworker-platform-local'
/** An access token lives long enough for a request burst and no longer. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60

/** The claims every platform access token carries, whoever issued it. */
export interface AccessTokenClaims {
  iss: string
  /** The account id. */
  sub: string
  aud: string
  handle: string
  home_domain: string
  kind: AccountKind
  scope: string
  jti: string
  iat: number
  exp: number
  device_id?: string
  im_node_id?: string
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isAccessTokenClaims(value: unknown): value is AccessTokenClaims {
  if (!record(value)) return false
  return (
    typeof value['iss'] === 'string' &&
    typeof value['sub'] === 'string' &&
    typeof value['aud'] === 'string' &&
    typeof value['handle'] === 'string' &&
    typeof value['home_domain'] === 'string' &&
    (value['kind'] === 'human' || value['kind'] === 'agent') &&
    typeof value['scope'] === 'string' &&
    typeof value['jti'] === 'string' &&
    Number.isSafeInteger(value['iat']) &&
    Number.isSafeInteger(value['exp'])
  )
}

export function parseScope(scope: string): string[] {
  return [...new Set(scope.split(/\s+/).filter(Boolean))]
}

/** Builds the claims of one access token. `device_id` and `im_node_id` are added only when known. */
export function accessTokenClaims(input: {
  issuer: string
  audience: string
  account: Pick<AccountRecord, 'account_id' | 'handle' | 'home_domain' | 'kind'>
  scope: string
  issuedAt: Date
  ttlSeconds: number
  device_id?: string
  im_node_id?: string
}): AccessTokenClaims {
  const iat = Math.floor(input.issuedAt.getTime() / 1000)
  return {
    iss: input.issuer,
    sub: input.account.account_id,
    aud: input.audience,
    handle: input.account.handle,
    home_domain: input.account.home_domain,
    kind: input.account.kind,
    scope: input.scope,
    jti: ulid(),
    iat,
    exp: iat + input.ttlSeconds,
    ...(input.device_id ? { device_id: input.device_id } : {}),
    ...(input.im_node_id ? { im_node_id: input.im_node_id } : {}),
  }
}

export interface IssuedToken {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  claims: AccessTokenClaims
}

export class LocalJwtAuthority {
  private constructor(
    readonly im_node_id: string,
    private readonly keys: SigningKeyRing,
    private readonly ttlSeconds: number,
    private readonly now: () => Date,
  ) {}

  /**
   * Opens the authority of one physical node. Without a store and a sealing key
   * the signing key lives in memory, and every token dies with the process.
   */
  static async open(options: {
    im_node_id: string
    store?: SigningKeyStore
    sealingKey?: Uint8Array
    ttlSeconds?: number
    now?: () => Date
  }): Promise<LocalJwtAuthority> {
    if (!IM_NODE_ID_PATTERN.test(options.im_node_id))
      throw PlatformError.invalid('im_node_id', 'invalid_node_id')
    const keys = await SigningKeyRing.open({
      store: options.store ?? new InMemorySigningKeyStore(),
      sealingKey: options.sealingKey ?? new Uint8Array(randomBytes(SEALING_KEY_BYTES)),
      now: options.now,
    })
    return new LocalJwtAuthority(
      options.im_node_id,
      keys,
      options.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS,
      options.now ?? ((): Date => new Date()),
    )
  }

  get issuer(): string {
    return localIssuer(this.im_node_id)
  }

  jwks(): JSONWebKeySet {
    return this.keys.jwks()
  }

  async issueAccessToken(
    account: Pick<AccountRecord, 'account_id' | 'handle' | 'home_domain' | 'kind'>,
    extra: { scope?: string; device_id?: string; im_node_id?: string } = {},
  ): Promise<IssuedToken> {
    const claims = accessTokenClaims({
      issuer: this.issuer,
      audience: LOCAL_TOKEN_AUDIENCE,
      account,
      scope: extra.scope ?? 'platform:read platform:write',
      issuedAt: this.now(),
      ttlSeconds: this.ttlSeconds,
      ...(extra.device_id ? { device_id: extra.device_id } : {}),
      ...(extra.im_node_id ? { im_node_id: extra.im_node_id } : {}),
    })
    return {
      access_token: await this.keys.sign({ ...claims }),
      token_type: 'Bearer',
      expires_in: this.ttlSeconds,
      claims,
    }
  }

  /** Verifies a token and answers why it failed: expired, or not one of ours. */
  async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    let claims: unknown
    try {
      claims = await this.keys.verify(token, {
        issuer: this.issuer,
        audience: LOCAL_TOKEN_AUDIENCE,
      })
    } catch (error) {
      if (error instanceof errors.JWTExpired) throw new PlatformError('auth_token_expired')
      throw new PlatformError('unauthorized', { cause: error })
    }
    if (!isAccessTokenClaims(claims)) throw new PlatformError('unauthorized')
    return claims
  }
}
