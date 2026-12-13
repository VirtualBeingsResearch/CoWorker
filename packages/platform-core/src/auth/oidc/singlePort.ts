/**
 * Serves the OIDC provider and the platform's Hono app from one Node
 * `http.Server`, by path:
 *
 *   `/.well-known/*`, `/oauth/*`   the provider
 *   anything else                  the Hono app
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import type { Provider } from 'oidc-provider'
import { tr } from '@coworker/i18n'
import { OIDC_ROUTES } from './provider.js'
import type { OidcAdapterHooks } from './payloadStore.js'

/** A proof that was already used and is being presented again. */
export interface ReplayedProofs {
  /** A proof bound to a `jti`, such as a client assertion. */
  assertion: boolean
  /** A refresh token. */
  refreshToken: boolean
}

type RequestScope = ReplayedProofs

export interface OidcRequestScope {
  /** Runs `fn` with a fresh scope for one request. */
  run<T>(fn: () => T): T
  /** Which already-used proofs were presented in the current request. */
  replayed(): ReplayedProofs
  /** Hand this to `createOidcAdapter`: it records what the adapter sees in the current request. */
  readonly hooks: OidcAdapterHooks
}

const NOTHING_REPLAYED: ReplayedProofs = { assertion: false, refreshToken: false }

/**
 * Carries what the adapter observes to the response of the same request. The
 * provider is the one that detects a replay and rejects the request; this only
 * lets the response say that a replay was the reason.
 */
export function createOidcRequestScope(): OidcRequestScope {
  const storage = new AsyncLocalStorage<RequestScope>()
  return {
    run: (fn) => storage.run({ ...NOTHING_REPLAYED }, fn),
    replayed: () => storage.getStore() ?? NOTHING_REPLAYED,
    hooks: {
      onAssertionReplay: () => {
        const scope = storage.getStore()
        if (scope) scope.assertion = true
      },
      onRefreshTokenReplay: () => {
        const scope = storage.getStore()
        if (scope) scope.refreshToken = true
      },
    },
  }
}

/** The provider's OAuth error, with the platform's code for a replayed proof added as RFC 6749 permits. */
export function replayedJtiBody(): string {
  return JSON.stringify({
    error: 'invalid_client',
    error_description: tr('platform.error.oauth_jti_replayed'),
    code: 'oauth_jti_replayed',
  })
}

/** The provider's OAuth error for a used refresh token, with the platform's code for the ended family. */
export function revokedFamilyBody(): string {
  return JSON.stringify({
    error: 'invalid_grant',
    error_description: tr('platform.error.auth_token_family_revoked'),
    code: 'auth_token_family_revoked',
  })
}

type End = (chunk?: unknown, encoding?: unknown, callback?: unknown) => unknown

/**
 * Swaps the body of the request's failure for one that names the replay as
 * the reason, with the status the platform's clients are told to expect.
 */
function nameReplayOnFailure(res: ServerResponse, replayed: () => ReplayedProofs): void {
  const original: End = res.end as unknown as End
  const replacement: End = (chunk, encoding, callback) => {
    const seen = replayed()
    const body =
      res.statusCode === 401 && seen.assertion
        ? replayedJtiBody()
        : res.statusCode === 400 && seen.refreshToken
          ? revokedFamilyBody()
          : undefined
    if (body === undefined) return original.call(res, chunk, encoding, callback)
    res.statusCode = 401
    res.removeHeader('content-encoding')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('content-length', Buffer.byteLength(body))
    return original.call(res, body)
  }
  res.end = replacement as unknown as ServerResponse['end']
}

const pathnameOf = (url = '/'): string => {
  const query = url.indexOf('?')
  return query < 0 ? url : url.slice(0, query)
}

export interface SinglePortOptions {
  provider: Provider
  /** The Hono app's `fetch`. */
  fetch: (request: Request) => Response | Promise<Response>
  /** Observes the provider's adapter. Without it a replay is still rejected, only without its code. */
  scope?: OidcRequestScope
  /**
   * Serves the login and consent pages the provider sends the browser to. It is
   * given the raw request because only the provider's own interaction calls,
   * which need it, can finish one.
   */
  interaction?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** Where the interaction pages live. It is matched before the provider and the app. */
  interactionPrefix?: string
}

/**
 * A `(req, res)` listener for one `http.Server` that serves the provider, its
 * interaction pages and the app.
 */
export function createSinglePortHandler(options: SinglePortOptions) {
  const provider = options.provider.callback()
  const app = getRequestListener(options.fetch)
  const interactionPrefix = options.interactionPrefix ?? `${OIDC_ROUTES.interaction}/`
  return (req: IncomingMessage, res: ServerResponse): void => {
    const path = pathnameOf(req.url)
    if (
      options.interaction &&
      (path.startsWith(interactionPrefix) ||
        path.startsWith('/oauth/invite/') ||
        path.startsWith('/oauth/handoff/'))
    )
      return void options.interaction(req, res)
    if (path.startsWith('/.well-known/') || path.startsWith('/oauth/')) {
      const { scope } = options
      if (!scope) return void provider(req, res)
      return scope.run(() => {
        nameReplayOnFailure(res, scope.replayed)
        void provider(req, res)
      })
    }
    app(req, res)
  }
}
