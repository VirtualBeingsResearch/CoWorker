/**
 * Turns a `Bearer` header into the account that made a request.
 *
 * A host may accept tokens from two places: its own local authority and its
 * OIDC provider. Both are tried in turn. A valid signature is not enough: the
 * account must still be active and, when the token was issued for a device,
 * that device must still be mounted.
 */
import { actorOf, type AccountRecord, type ActorContext } from '../account.js'
import { PlatformError, isPlatformError } from '../errors.js'
import { errors } from 'jose'
import type { AccountService } from './accounts.js'
import { isAccessTokenClaims, parseScope, type AccessTokenClaims } from './localJwt.js'

export type TokenIssuer = 'local' | 'oidc'

export interface TokenVerifier {
  readonly issuer: TokenIssuer
  /**
   * Verifies a token. Rejects with `auth_token_expired` for a token of this
   * host that ran out of time and with `unauthorized` for anything else.
   */
  verify(token: string): Promise<AccessTokenClaims>
}

export interface AuthenticatedCaller {
  actor: ActorContext
  /** The account the token's account is today, after any merge into another. */
  account: AccountRecord
  scope: string[]
  claims: AccessTokenClaims
  issuer: TokenIssuer
}

export const PLATFORM_READ = 'platform:read'
export const PLATFORM_WRITE = 'platform:write'
export const PLATFORM_SCOPES = [PLATFORM_READ, PLATFORM_WRITE] as const

const BEARER = /^Bearer ([A-Za-z0-9._~-]{16,8192})$/

/** Wraps a signature check so it rejects the way the authenticator expects. */
export function tokenVerifier(
  issuer: TokenIssuer,
  verify: (token: string) => Promise<unknown>,
): TokenVerifier {
  return {
    issuer,
    async verify(token) {
      let claims: unknown
      try {
        claims = await verify(token)
      } catch (error) {
        if (error instanceof errors.JWTExpired) throw new PlatformError('auth_token_expired')
        throw new PlatformError('unauthorized', { cause: error })
      }
      if (!isAccessTokenClaims(claims)) throw new PlatformError('unauthorized')
      return claims
    },
  }
}

export class TokenAuthenticator {
  constructor(
    private readonly options: { accounts: AccountService; verifiers: readonly TokenVerifier[] },
  ) {}

  /** Answers `unauthorized` without saying which check failed. */
  async authenticate(authorization: string | undefined): Promise<AuthenticatedCaller> {
    const match = authorization ? BEARER.exec(authorization.trim()) : null
    if (!match) throw new PlatformError('unauthorized')
    const token = match[1]!
    let found: { claims: AccessTokenClaims; issuer: TokenIssuer } | undefined
    for (const verifier of this.options.verifiers) {
      try {
        found = { claims: await verifier.verify(token), issuer: verifier.issuer }
        break
      } catch (error) {
        if (isPlatformError(error) && error.code === 'auth_token_expired') throw error
      }
    }
    const { claims, issuer } = found ?? {}
    if (!claims || !issuer) throw new PlatformError('unauthorized')

    let account: AccountRecord
    try {
      account = await this.options.accounts.resolve(claims.sub)
    } catch {
      throw new PlatformError('unauthorized')
    }
    // A suspended account, a revoked device or a replayed refresh token ends the
    // session of this account alone. Other accounts on the node are untouched.
    if (account.status !== 'active') throw new PlatformError('auth_token_family_revoked')
    if (
      claims.device_id &&
      !(await this.options.accounts.liveDevice(claims.device_id, account.account_id))
    )
      throw new PlatformError('auth_token_family_revoked')
    return {
      actor: actorOf(account, { ...(claims.device_id ? { device_id: claims.device_id } : {}) }),
      account,
      scope: parseScope(claims.scope),
      claims,
      issuer,
    }
  }

  /** Answers `permission_denied` when the token was not issued for `scope`. */
  requireScope(caller: AuthenticatedCaller, scope: string): void {
    if (!caller.scope.includes(scope))
      throw new PlatformError('permission_denied', {
        params: { action: scope },
        details: { scope },
      })
  }
}
