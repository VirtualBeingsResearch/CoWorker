/**
 * The built-in OAuth 2.1 / OpenID Connect provider of a host that has an
 * `http(s)://` address.
 *
 * The provider runs the protocol. This file only states the host's policy:
 * EdDSA everywhere, PKCE on every authorization, refresh tokens that rotate,
 * and access tokens issued for the platform's own resource.
 */
import Provider, {
  type AdapterConstructor,
  type ClientMetadata,
  type Configuration,
  type ResourceServer,
} from 'oidc-provider'
import type { JSONWebKeySet } from 'jose'
import type { AccountRecord } from '../../account.js'
import { PlatformError } from '../../errors.js'
import { PLATFORM_READ, PLATFORM_WRITE } from '../tokenAuth.js'

export const OIDC_ROUTES = {
  discovery: '/.well-known/openid-configuration',
  jwks: '/.well-known/jwks.json',
  authorize: '/oauth/authorize',
  token: '/oauth/token',
  revoke: '/oauth/revoke',
  userinfo: '/oauth/userinfo',
  introspect: '/oauth/token/introspect',
  interaction: '/oauth/interaction',
} as const

export const OIDC_ACCESS_TOKEN_TTL_SECONDS = 15 * 60
export const OIDC_INTERACTION_TTL_SECONDS = 10 * 60
export const OIDC_ID_TOKEN_TTL_SECONDS = 60 * 60
export const OIDC_SESSION_TTL_SECONDS = 14 * 24 * 60 * 60
export const OIDC_REFRESH_SCOPE = 'offline_access'

export type OidcAccountLookup = (accountId: string) => Promise<AccountRecord | undefined>

export interface PlatformOidcOptions {
  /** The `http(s)://` address the provider is reached at. It is also the issuer of its tokens. */
  issuer: string
  adapter: AdapterConstructor
  /** The signing keys, private halves included. */
  keys: JSONWebKeySet
  /** Secrets that sign the provider's cookies. Rotate by listing a new one first. */
  cookieKeys: readonly string[]
  /** The statically configured clients. Clients may also be registered through the adapter. */
  clients?: readonly ClientMetadata[]
  /** Resolves the account a `sub` names, following any merge. */
  account: OidcAccountLookup
  /** The platform REST API, as a resource indicator. It is the tokens' audience. */
  resource: string
  /** Where the browser is sent to log in and to consent. */
  interactionUrl: (uid: string) => string
  /** Extra browser origins allowed to call CORS-enabled OAuth endpoints (e.g. multi-host web clients). */
  corsOrigins?: readonly string[]
}

/** The public client of the single-page web app. It authenticates with PKCE alone. */
export function webPublicClient(clientId: string, redirectUris: readonly string[]): ClientMetadata {
  return {
    client_id: clientId,
    client_name: 'Coworker Platform Web',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    redirect_uris: [...redirectUris],
  }
}

export function createPlatformOidcProvider(options: PlatformOidcOptions): Provider {
  const issuer = options.issuer.replace(/\/+$/, '')
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(issuer))
    // `node-oidc-provider` refuses any other issuer, a `urn:` included.
    throw PlatformError.invalid('issuer', 'issuer_must_be_an_http_url')
  if (!options.cookieKeys.some((key) => key.length >= 32))
    throw PlatformError.invalid('cookieKeys', 'cookie_keys_must_be_at_least_32_characters')

  const resourceServer = (): ResourceServer => ({
    scope: `${PLATFORM_READ} ${PLATFORM_WRITE}`,
    audience: options.resource,
    accessTokenTTL: OIDC_ACCESS_TOKEN_TTL_SECONDS,
    accessTokenFormat: 'jwt',
    jwt: { sign: { alg: 'EdDSA' } },
  })
  /** The account a `sub` names, in the shape the provider reads claims from. */
  const account = async (sub: string) => {
    const found = await options.account(sub)
    if (!found) return undefined
    return {
      accountId: found.account_id,
      claims: () => ({
        sub: found.account_id,
        preferred_username: found.handle,
        name: found.display_name,
        ...(found.avatar_url ? { picture: found.avatar_url } : {}),
        home_domain: found.home_domain,
      }),
    }
  }

  const issuerOrigin = new URL(issuer).origin
  const allowedCorsOrigins = new Set<string>([issuerOrigin])
  for (const raw of options.corsOrigins ?? []) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowedCorsOrigins.add(parsed.origin)
      }
    } catch {
      // Ignore malformed entries; strict origin matching only.
    }
  }
  const originOfUri = (uri: string): string | null => {
    try {
      const parsed = new URL(uri)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
    } catch {
      return null
    }
  }

  const config: Configuration = {
    adapter: options.adapter,
    jwks: { keys: [...options.keys.keys] },
    cookies: { keys: [...options.cookieKeys] },
    ...(options.clients ? { clients: [...options.clients] } : {}),
    ttl: {
      Interaction: OIDC_INTERACTION_TTL_SECONDS,
      AuthorizationCode: OIDC_INTERACTION_TTL_SECONDS,
      AccessToken: OIDC_ACCESS_TOKEN_TTL_SECONDS,
      ClientCredentials: OIDC_ACCESS_TOKEN_TTL_SECONDS,
      IdToken: OIDC_ID_TOKEN_TTL_SECONDS,
      RefreshToken: OIDC_SESSION_TTL_SECONDS,
      Session: OIDC_SESSION_TTL_SECONDS,
      Grant: OIDC_SESSION_TTL_SECONDS,
    },
    clientBasedCORS: (_ctx, origin, client) => {
      if (allowedCorsOrigins.has(origin)) return true
      const redirectUris = Array.isArray(client.redirectUris) ? client.redirectUris : []
      return redirectUris.some((uri) => originOfUri(uri) === origin)
    },
    routes: {
      authorization: OIDC_ROUTES.authorize,
      token: OIDC_ROUTES.token,
      jwks: OIDC_ROUTES.jwks,
      userinfo: OIDC_ROUTES.userinfo,
      revocation: OIDC_ROUTES.revoke,
      introspection: OIDC_ROUTES.introspect,
    },
    // An authorization code is worthless without its verifier, on every client.
    pkce: { required: () => true },
    // A refresh token is issued for offline access alone, and only for a consent
    // the user actually saw: a request must ask for the `offline_access` scope
    // together with `prompt=consent` (OpenID Connect Core, section 11). The
    // token is bound to the resource the grant was made for.
    rotateRefreshToken: true,
    issueRefreshToken: async (_ctx, _client, code) => code.scopes.has(OIDC_REFRESH_SCOPE),
    clientDefaults: { id_token_signed_response_alg: 'EdDSA' },
    // `openid-client` v6 signs Ed25519 client assertions as `Ed25519`; both
    // spellings are accepted so a partner's client need not pin either.
    enabledJWA: {
      idTokenSigningAlgValues: ['EdDSA'],
      clientAuthSigningAlgValues: ['Ed25519', 'EdDSA'],
    },
    claims: { openid: ['sub'], profile: ['name', 'picture', 'preferred_username', 'home_domain'] },
    findAccount: async (_ctx, sub) => account(sub),
    extraTokenClaims: async (_ctx, token) => {
      // A client-credentials token has no account of its own. A partner that
      // signs in with a private key is registered under its account id.
      const accountId = 'accountId' in token ? token.accountId : token.clientId
      if (!accountId) return undefined
      const found = await options.account(accountId)
      if (!found) return undefined
      return {
        sub: found.account_id,
        handle: found.handle,
        home_domain: found.home_domain,
        kind: found.kind,
      }
    },
    interactions: { url: (_ctx, interaction) => options.interactionUrl(interaction.uid) },
    features: {
      devInteractions: { enabled: false },
      clientCredentials: { enabled: true },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        // A request for a platform scope gets a token bound to the platform API,
        // and to nothing else. A plain sign-in gets a token without an audience,
        // which is the only kind the userinfo endpoint accepts.
        defaultResource: (ctx) => {
          const scope = String(ctx.oidc?.params?.scope ?? '').split(' ')
          return scope.includes(PLATFORM_READ) || scope.includes(PLATFORM_WRITE)
            ? options.resource
            : undefined
        },
        // A token is issued for the resource the grant was authorized for.
        useGrantedResource: () => true,
        getResourceServerInfo: () => resourceServer(),
      },
    },
  }
  return new Provider(issuer, config)
}
