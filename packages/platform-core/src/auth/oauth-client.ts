/**
 * The relying party's side: signing in with an external OIDC or OAuth provider
 * through `openid-client`.
 *
 * A provider's address comes from configuration, and the URLs it leads to come
 * from that provider. Neither may send the host's own requests into its private
 * network, so every request is checked first (see `addresses.ts`) and then made
 * to the address that was checked.
 */
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import * as client from 'openid-client'
import { PlatformError } from '../errors.js'
import {
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  resolveOutboundTarget,
  type SafeOutboundPolicy,
} from './addresses.js'

export {
  isPrivateAddress,
  resolveOutboundTarget,
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  type AddressLookup,
  type OutboundTarget,
  type SafeOutboundPolicy,
} from './addresses.js'

export const OAUTH_PROVIDER_KINDS = ['oidc', 'github', 'gitlab', 'feishu', 'wecom'] as const
export type OauthProviderKind = (typeof OAUTH_PROVIDER_KINDS)[number]

/** One row of `oauth_providers`: an external login source this host trusts. */
export interface OauthProviderRecord {
  provider_id: string
  slug: string
  display_name: string
  kind: OauthProviderKind
  issuer_url: string
  client_id: string
  /** Sealed with `sealSecret`; never stored in the open. */
  client_secret_enc: string
  scopes: string
  enabled: boolean
  created_at: string
  updated_at: string
}

const MAX_REDIRECTS = 4

function bodyOf(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  // A token request's form, as `openid-client` sends one.
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body))
    return Buffer.from(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength)
  // openid-client sends streams only for requests this host never makes.
  throw new PlatformError('internal_error', { message: 'Unsupported outbound body' })
}

/** The response as the fetch interface the client reads, cut off at `maxBytes`. */
function responseFrom(incoming: IncomingMessage, maxBytes: number): Response {
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  const tooLarge = new Error('The response is larger than the outbound limit')
  const source = Readable.toWeb(incoming) as ReadableStream<Uint8Array>
  const declared = Number(incoming.headers['content-length'])
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (Number.isFinite(declared) && declared > maxBytes) {
        await source.cancel()
        controller.error(tooLarge)
        return
      }
      const reader = source.getReader()
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.byteLength
        if (received > maxBytes) {
          await reader.cancel()
          controller.error(tooLarge)
          return
        }
        controller.enqueue(value)
      }
      controller.close()
    },
  })
  return new Response(body, { status: incoming.statusCode ?? 502, headers })
}

function send(
  url: string,
  init: client.CustomFetchOptions,
  policy: SafeOutboundPolicy,
): Promise<Response> {
  const timeoutMs = policy.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS
  const maxBytes = policy.maxBytes ?? DEFAULT_OUTBOUND_MAX_BYTES
  return new Promise((resolve, reject) => {
    void resolveOutboundTarget(url, policy).then(({ url: target, address, family }) => {
      const request = httpsRequest(
        target,
        {
          method: init.method,
          headers: init.headers,
          // The name was checked before this request; the socket connects to the
          // checked address only, whichever address family Node asks for.
          lookup: (_hostname, options, callback) => {
            if (options.all) callback(null, [{ address, family }])
            else callback(null, address, family)
          },
          ...(policy.ca ? { ca: policy.ca } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        },
        (incoming) => resolve(responseFrom(incoming, maxBytes)),
      )
      request.on('error', reject)
      // A body that cannot be sent fails the request; it never leaves one open.
      try {
        request.end(bodyOf(init.body))
      } catch (error) {
        request.destroy()
        reject(error)
      }
    }, reject)
  })
}

/**
 * A fetch that goes only where `resolveOutboundTarget` allows, over the very
 * address it checked. A redirect is a new destination and is checked the same
 * way before it is followed.
 */
export function createSafeFetch(policy: SafeOutboundPolicy = {}): client.CustomFetch {
  return async (input, init) => {
    let url = input
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await send(url, init, policy)
      const location = response.headers.get('location')
      if (response.status < 300 || response.status >= 400 || !location) return response
      await response.body?.cancel()
      url = new URL(location, url).toString()
    }
    throw new PlatformError('ssrf_target_blocked')
  }
}

/**
 * The same fetch, in the shape a library that only reads takes: a plain
 * `fetch` with no body. Where it may go is checked the same way.
 */
export function createSafeGetFetch(
  policy: SafeOutboundPolicy = {},
): (url: string | URL, options?: RequestInit) => Promise<Response> {
  const safe = createSafeFetch(policy)
  return (url, options) =>
    safe(url.toString(), {
      body: undefined,
      headers: Object.fromEntries(new Headers(options?.headers).entries()),
      method: 'GET',
      redirect: 'manual',
      signal: options?.signal ?? new AbortController().signal,
    })
}

export interface ExternalProviderConfig {
  issuer_url: string
  client_id: string
  clientAuthentication?: client.ClientAuth
  policy?: SafeOutboundPolicy
}

/** Reads a provider's discovery document and the keys it signs with. */
export function discoverExternalProvider(
  config: ExternalProviderConfig,
): Promise<client.Configuration> {
  return client.discovery(
    new URL(config.issuer_url),
    config.client_id,
    undefined,
    config.clientAuthentication,
    {
      [client.customFetch]: createSafeFetch(config.policy),
      timeout: config.policy?.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS,
    },
  )
}

/** What a pending login carries between the redirect out and the redirect back. */
export interface PendingAuthorization {
  url: URL
  code_verifier: string
  state: string
  nonce: string
}

/** Step one of a login: where the browser is sent, bound to a PKCE challenge, a state and a nonce. */
export async function beginAuthorization(
  config: client.Configuration,
  input: { redirect_uri: string; scope: string; resource?: string },
): Promise<PendingAuthorization> {
  const code_verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const nonce = client.randomNonce()
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: input.redirect_uri,
    scope: input.scope,
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(code_verifier),
    code_challenge_method: 'S256',
    ...(input.resource ? { resource: input.resource } : {}),
  })
  return { url, code_verifier, state, nonce }
}

/** Step two: exchanges the code the browser came back with. A state or a nonce that is not ours is refused. */
export function finishAuthorization(
  config: client.Configuration,
  callbackUrl: URL,
  pending: PendingAuthorization,
  parameters?: Record<string, string>,
): Promise<client.TokenEndpointResponse & client.TokenEndpointResponseHelpers> {
  return client.authorizationCodeGrant(
    config,
    callbackUrl,
    {
      pkceCodeVerifier: pending.code_verifier,
      expectedState: pending.state,
      expectedNonce: pending.nonce,
    },
    parameters,
  )
}
