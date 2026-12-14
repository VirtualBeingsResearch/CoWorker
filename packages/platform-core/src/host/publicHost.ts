/**
 * A host with a public address: the platform, its own OIDC provider and the
 * pages a browser signs in on, answering on one `http.Server`.
 *
 * This is what a standalone server is, and what a node behind a reverse proxy
 * adds to itself. Both run exactly this, so that a browser, a CoWorker and a
 * partner with a key of its own are let in the same way wherever they arrive.
 *
 * What is tied together here, because leaving any of it out would only be
 * felt by whoever signs in:
 *
 *  - the provider signs with the host's signing key ring, and the platform
 *    accepts exactly what that ring verifies — one issuer, one audience;
 *  - a partner is an OAuth client made of the devices it registered
 *    (see `deviceClients`), so no key is kept twice;
 *  - the provider's sign-in pages are answered under its interaction route,
 *    where its cookie is sent, beside the platform's own HTTP surface.
 *
 * A host without a public address does not run this (see `LocalJwtAuthority`).
 */
import { createHmac } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Hono } from 'hono'
import type Provider from 'oidc-provider'
import type { SafeOutboundPolicy } from '../auth/addresses.js'
import { openSecret, SigningKeyRing } from '../auth/keyRing.js'
import {
  createDeviceClientAdapter,
  createOidcRequestScope,
  createPlatformOidcProvider,
  createSinglePortHandler,
  deviceKeysOf,
  OIDC_ROUTES,
  webPublicClient,
} from '../auth/oidc/index.js'
import { tokenVerifier } from '../auth/tokenAuth.js'
import type { MountOptions } from '../modules/index.js'
import type { SpaceSnapshot } from '../permission/index.js'
import type { SpaceReader } from '../permission/spaceSource.js'
import type { PlatformStore } from '../storage/index.js'
import { publicHost, type HostCapabilitiesInput, type HostKind } from './capabilities.js'
import { openPlatform, type OpenPlatformOptions, type Platform } from './platform.js'
import { SignInPages } from './signin.js'
import type { SpaceGovernor, SpaceOpener } from './spaces.js'

export interface PublicHostOptions {
  store: PlatformStore
  spaces: SpaceReader
  kind: HostKind
  /** Where blobs are kept, as clients are told. */
  blob: 'local' | 's3'
  /** The `http(s)://` address this host is reached at, with nothing after the host. It is the issuer of its tokens. */
  origin: string
  /** The domain accounts opened here are named by. */
  hostDomain: string
  /** The `im-proto` node this host is: the platform node of every account it opens. */
  homePlatformNodeId: string
  /** Seals what is kept sealed, and signs the provider's cookies. At least 32 bytes. */
  sealingKey: Uint8Array
  /** The single-page client of this host. It authenticates with PKCE alone. */
  webClient: { client_id: string; redirect_uris: readonly string[] }
  /** Clients of this host itself, which are granted what they ask for without a consent page. The web client, by default. */
  firstParty?: readonly string[]
  /** Whether an outside login that matches nobody opens an account. */
  signup: 'open' | 'closed'
  /** Whether systems on the public web may post reports here. Of a host behind a public address, by default. */
  publicWebhooks?: boolean
  /** Whether an outside login is offered here. Offered, by default; a host that was told no provider says `false`. */
  externalLogin?: boolean
  /** The secret that opens the first account on a host that has none. */
  bootstrapToken?: string
  /** Where an outside provider may be reached. */
  outbound?: SafeOutboundPolicy
  /** Opens a Space on this host for an account whose platform it is. */
  openSpace?: SpaceOpener['open']
  /** Carries out `im-proto`'s `space.*` actions on this host as the account that asked. */
  governSpace?: SpaceGovernor['act']
  /** Adds another local account hosted on this node to a Space (invite & coworker onboarding). */
  addLocalMember?: (
    spaceId: string,
    inviterAccountId: string,
    memberAccountId: string,
    role?: 'admin' | 'member',
  ) => Promise<void>
  /** CoWorker's own account ID on an embedded CoWorker host. */
  coworkerAccountId?: string
  /** Where to send a browser after invite registration or one-click handoff (e.g. `/` or `/platform-ui/`). */
  webEntryPath?: string
  listSpaces?(): Promise<readonly SpaceSnapshot[]>
  /** Lets a Space move from this host to another, and from another to this one. Without it, no Space moves. */
  migration?: OpenPlatformOptions['migration']
  /** Told when an account's notices were read or marked unread, beside the connections of that account. */
  onInboxChange?: OpenPlatformOptions['onInboxChange']
  /** Told of a chain the loop breaker cut, once its notice is in the inbox of whoever governs the Space. */
  onChainCut?: OpenPlatformOptions['onChainCut']
  /**
   * Adds to what the port answers beside the provider and the platform: the
   * host's own routes — its federation entry, its client. Called with the app
   * `/platform` is mounted on, after it is mounted.
   */
  beside?: (app: Hono) => void
  mount?: MountOptions
  ready?(): Promise<void>
  corsOrigins?: readonly string[]
  mayUpgrade?(request: IncomingMessage): boolean
  limits?: HostCapabilitiesInput['limits']
  now?: () => Date
  onError?: (error: unknown) => void
}

export interface PublicPlatform extends Platform {
  /** The built-in OIDC provider. */
  readonly provider: Provider
  /** The pages a browser signs in and consents on. */
  readonly signIn: SignInPages
  /** The `http(s)://` address this host is reached at, without a trailing slash. */
  readonly origin: string
  /**
   * For the host's `http.Server`: the provider, its sign-in pages and the
   * platform's HTTP surface, by path. The two WebSocket channels are attached
   * separately, with `host.attach`.
   */
  readonly handle: (req: IncomingMessage, res: ServerResponse) => void
}

/** The keys that sign the provider's cookies, drawn from the sealing key: long, and never configured apart from it. */
const cookieKeysOf = (sealingKey: Uint8Array): string[] =>
  ['cookies/1', 'cookies/2'].map((label) =>
    createHmac('sha256', sealingKey).update(label).digest('base64url'),
  )

export async function openPublicPlatform(options: PublicHostOptions): Promise<PublicPlatform> {
  const origin = options.origin.replace(/\/+$/, '')
  const { store, sealingKey } = options
  const keyRing = await SigningKeyRing.open({
    store: store.repos.signingKeys,
    sealingKey,
    ...(options.now ? { now: options.now } : {}),
  })
  // The platform API is the one audience a token is issued for.
  const resource = `${origin}/platform/v1`
  const platform = await openPlatform({
    store,
    spaces: options.spaces,
    capabilities: publicHost({
      kind: options.kind,
      storage: { dialect: store.dialect, blob: options.blob },
      publicUrl: origin,
      ...(options.limits ? { limits: options.limits } : {}),
      ...(options.publicWebhooks === undefined ? {} : { publicWebhooks: options.publicWebhooks }),
      ...(options.externalLogin === undefined ? {} : { externalLogin: options.externalLogin }),
    }),
    hostDomain: options.hostDomain,
    origin,
    ...(options.addLocalMember ? { addLocalMember: options.addLocalMember } : {}),
    ...(options.coworkerAccountId ? { coworkerAccountId: options.coworkerAccountId } : {}),
    sealingKey,
    // The provider and a move of a Space sign with the one key ring.
    signing: keyRing,
    verifiers: [
      tokenVerifier('oidc', (token) =>
        keyRing.verify(token, { issuer: origin, audience: resource }),
      ),
    ],
    ...(options.listSpaces ? { listSpaces: options.listSpaces } : {}),
    ...(options.migration ? { migration: options.migration } : {}),
    ...(options.outbound ? { outbound: options.outbound } : {}),
    ...(options.openSpace ? { openSpace: options.openSpace } : {}),
    ...(options.governSpace ? { governSpace: options.governSpace } : {}),
    ...(options.mount ? { mount: options.mount } : {}),
    ...(options.ready ? { ready: options.ready } : {}),
    ...(options.corsOrigins?.length ? { corsOrigins: options.corsOrigins } : {}),
    ...(options.mayUpgrade ? { mayUpgrade: options.mayUpgrade } : {}),
    ...(options.onInboxChange ? { onInboxChange: options.onInboxChange } : {}),
    ...(options.onChainCut ? { onChainCut: options.onChainCut } : {}),
    ...(options.now ? { now: options.now } : {}),
    onError: options.onError,
  })
  const onError = (error: unknown): void => options.onError?.(error)
  const scope = createOidcRequestScope()
  const provider = createPlatformOidcProvider({
    issuer: origin,
    adapter: createDeviceClientAdapter(
      store.repos.oidcPayloads,
      deviceKeysOf(platform.accounts),
      scope.hooks,
    ),
    keys: keyRing.signingJwks(),
    cookieKeys: cookieKeysOf(sealingKey),
    clients: [webPublicClient(options.webClient.client_id, options.webClient.redirect_uris)],
    account: (id) => platform.accounts.resolve(id).catch(() => undefined),
    resource,
    interactionUrl: (uid) => `${OIDC_ROUTES.interaction}/${uid}`,
    ...(options.corsOrigins?.length ? { corsOrigins: options.corsOrigins } : {}),
  })
  const signIn = new SignInPages({
    provider,
    accounts: platform.accounts,
    providers: store.repos.oauthProviders,
    unseal: (sealed) => openSecret(sealed, sealingKey),
    origin,
    home: { domain: options.hostDomain, node_id: options.homePlatformNodeId },
    signup: options.signup,
    ...(options.bootstrapToken !== undefined ? { bootstrapToken: options.bootstrapToken } : {}),
    invites: store.repos.hostInvites,
    ...(options.addLocalMember ? { addSpaceMember: options.addLocalMember } : {}),
    spaceName: async (spaceId) => (await options.spaces.space(spaceId))?.name,
    webEntryPath: options.webEntryPath ?? (options.kind === 'coworker' ? '/platform-ui/' : '/'),
    firstParty: options.firstParty ?? [options.webClient.client_id],
    audit: platform.kernel.audit,
    ...(options.outbound ? { outbound: options.outbound } : {}),
    ...(options.now ? { now: () => options.now!().getTime() } : {}),
    onError,
  })
  // Everything of the platform's own is under `/platform`; the rest of the port is the provider's.
  const app = new Hono().route('/platform', platform.app)
  options.beside?.(app)
  const handle = createSinglePortHandler({
    provider,
    fetch: app.fetch,
    scope,
    interactionPrefix: `${OIDC_ROUTES.interaction}/`,
    interaction: (req, res) => signIn.handle(req, res),
  })
  return {
    ...platform,
    provider,
    signIn,
    origin,
    handle,
    close: async () => {
      signIn.close()
      await platform.close()
    },
  }
}
