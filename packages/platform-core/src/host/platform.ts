/**
 * The platform, put together: what a host opens, and nothing of what the
 * host is.
 *
 * A host opens a store and says where the `im-proto` Spaces are read from.
 * It gets the kernel with its four modules, the action catalog, the HTTP
 * surface and the two WebSocket channels — all sharing one token check, one
 * inbox and one event bus, so that a write made over REST is pushed to the
 * editors and the trays exactly as a write made over `communicate` is.
 *
 * Three things are wired here rather than left to the host, because
 * forgetting any would be felt only much later:
 *
 *  - every event the bus tells of is pushed on `/ws/events`;
 *  - every change to an account's notices is pushed to that account;
 *  - a token is answered by one authenticator for every channel;
 *  - what is written down of a move of a Space is told to every check of what
 *    an account may do in it, so that a Space that is moving out is read and
 *    not written to, and one that has moved is not here.
 */
import type { IncomingMessage } from 'node:http'
import type { Hono } from 'hono'
import { AccountService } from '../auth/accounts.js'
import type { SafeOutboundPolicy } from '../auth/addresses.js'
import { SigningKeyRing } from '../auth/keyRing.js'
import { LocalJwtAuthority } from '../auth/localJwt.js'
import { TokenAuthenticator, tokenVerifier, type TokenVerifier } from '../auth/tokenAuth.js'
import { PlatformError } from '../errors.js'
import { createKernel, type InboxChange, type Kernel, type LoopTrip } from '../kernel/index.js'
import { mountModules, type MountedModules, type MountOptions } from '../modules/index.js'
import type { PlatformStore } from '../storage/index.js'
import type { SpaceSnapshot } from '../permission/index.js'
import type { SpaceReader, SpaceLifecycleHub } from '../permission/spaceSource.js'
import { SpaceMigrations, type PlatformMigrationOptions } from './migration/index.js'
import { WebhookService } from '../work/webhook.js'
import { platformActions, type ActionCatalog, type ActionScope } from './actions.js'
import { createPlatformApp, type PlatformEnv } from './app.js'
import type { HostCapabilities } from './capabilities.js'
import { PlatformHost } from './host.js'
import { ExternalIdentities } from './identity.js'
import type { SpaceGovernor, SpaceOpener } from './spaces.js'

/** A sealing key is at least this long, because it is never stretched. */
export const SEALING_KEY_MIN_BYTES = 32

export interface OpenPlatformOptions {
  store: PlatformStore
  spaces: SpaceReader
  capabilities: HostCapabilities
  /** The domain this host is the authority under, as every Space's configuration records it. */
  hostDomain: string
  /** Public origin of this host (e.g. `https://team.example.com`) for generating invite links. */
  origin?: string
  /** Adds another local account hosted on this node to a Space. */
  addLocalMember?: (
    spaceId: string,
    inviterAccountId: string,
    memberAccountId: string,
    role?: 'admin' | 'member',
  ) => Promise<void>
  /** CoWorker's own account ID on an embedded CoWorker host, for one-click Space onboarding. */
  coworkerAccountId?: string
  /** Seals what is kept sealed — webhook secrets, signing keys. At least 32 bytes. */
  sealingKey: Uint8Array
  /**
   * The `im-proto` node whose local authority signs this host's own tokens.
   * A host without a public domain gives it; a host behind one leaves it out
   * and takes tokens from its OIDC provider instead.
   */
  im_node_id?: string
  /** Verifiers of tokens that other issuers wrote, such as this host's OIDC provider. */
  verifiers?: readonly TokenVerifier[]
  mount?: MountOptions
  /**
   * Where an outside provider may be reached for its keys. A provider an
   * administrator placed in a private network is named here, and nowhere else.
   */
  outbound?: SafeOutboundPolicy
  /** Every Space this host has. Without it, `GET /platform/v1/me` lists no Spaces. */
  listSpaces?(): Promise<readonly SpaceSnapshot[]>
  /** Origins a browser may call the API from, when the interface is served from another address. */
  corsOrigins?: readonly string[]
  /** Says whether the host is ready, as `/platform/health` asks. Without it, the store is asked. */
  ready?: () => Promise<void>
  /** Asked of each WebSocket handshake before it is answered. `false` cuts the socket. */
  mayUpgrade?(request: IncomingMessage): boolean
  /** Opens a Space on this host for an account whose platform it is. Without it, a client cannot open one here. */
  openSpace?: SpaceOpener['open']
  /** Carries out `im-proto`'s `space.*` actions on this host as the account that asked. Without it, none is carried out here. */
  governSpace?: SpaceGovernor['act']
  /**
   * Lets a Space move from this host to another, and from another to this
   * one. Without it no Space moves, and nothing of a move is asked of anything.
   */
  migration?: PlatformMigrationOptions
  /**
   * The host's own signing key ring, when it has one open already. A move
   * signs a bundle and a receipt with the host's key; without a ring here, one
   * is opened for it.
   */
  signing?: SigningKeyRing
  now?: () => Date
  /**
   * Told when an account's notices were read or marked unread, beside the
   * connections of that account. A host that keeps an account's tray
   * somewhere else hears of it here. A failure of the host's is told, and
   * the read stands.
   */
  onInboxChange?: (change: InboxChange) => void | Promise<void>
  /** Told of a chain the loop breaker cut, once its notice is in the inbox of whoever governs the Space. */
  onChainCut?: (trip: LoopTrip) => void | Promise<void>
  /** Told of every failure the platform did not raise itself, and of every listener that failed. */
  onError?: (error: unknown) => void
}

export interface Platform {
  readonly store: PlatformStore
  readonly kernel: Kernel
  readonly modules: MountedModules
  readonly webhooks: WebhookService
  readonly accounts: AccountService
  readonly auth: TokenAuthenticator
  readonly actions: ActionCatalog
  readonly capabilities: HostCapabilities
  readonly hostDomain: string
  /** The local authority of this host, when it has one. */
  readonly localJwt: LocalJwtAuthority | null
  /** What goes under `/platform` on the host's server. */
  readonly app: Hono<PlatformEnv>
  /** The two WebSocket channels. */
  readonly host: PlatformHost
  /** The scope every action runs in. */
  readonly scope: ActionScope
  /** Moves of a Space on this host. `null` when the host lets none. */
  readonly migrations: SpaceMigrations | null
  /** Whether the store answers. */
  ready(): Promise<void>
  /** Looks again at everything open to a Space, as `im-proto` reports that it changed. */
  recheck(spaceId: string): Promise<void>
  /** Stops the channels and what the modules listen for. What was written stays; the store is the host's to close. */
  close(): Promise<void>
}

/**
 * Tells the platform of every change `im-proto` reports to a Space it reads:
 * the channels look again at who may still be in the editors and the event
 * stream, and a Tag that is gone is forgotten by what held it.
 *
 * `ImSpaceSource` forgets its own copy on the same notifications. A host that
 * leaves this out keeps an editor open for a member `im-proto` has removed,
 * so every host that reads Spaces from `im-proto` calls it.
 */
export function followSpaceLifecycle(
  platform: Pick<Platform, 'recheck' | 'kernel'>,
  lifecycle: SpaceLifecycleHub,
): () => void {
  return lifecycle.subscribe({
    onSpaceStateChanged: (spaceId) => platform.recheck(spaceId),
    onSpaceMemberRemoved: (spaceId) => platform.recheck(spaceId),
    onSpaceTagDeleted: async (spaceId, tagId) => {
      await platform.kernel.forgetTag(spaceId, tagId)
    },
  })
}

export async function openPlatform(options: OpenPlatformOptions): Promise<Platform> {
  const { store, spaces, capabilities } = options
  if (options.sealingKey.byteLength < SEALING_KEY_MIN_BYTES)
    throw PlatformError.invalid('sealingKey', 'too_short')
  const onError = (error: unknown): void => options.onError?.(error)
  // The channels are made after the kernel, which tells them of writes.
  const live: { host: PlatformHost | null } = { host: null }
  // Asked by the health check: whether the store answers, unless the host says it another way.
  const ready = options.ready ?? (async (): Promise<void> => void (await store.db.get('SELECT 1')))
  const now = options.now ?? ((): Date => new Date())

  // The kernel reads Spaces as the host keeps them, with one thing added: what
  // is written down of a move. Every check of what an account may do reads it
  // (see `effectivePermissions`), whichever channel asked. It is made before
  // the kernel and filled in after, once there is a kernel to read from.
  let migrations: SpaceMigrations | null = null
  const read: SpaceReader = {
    space: async (spaceId) => {
      const snapshot = await spaces.space(spaceId)
      if (!snapshot || !migrations) return snapshot
      const moving = await migrations.moving(spaceId)
      return moving ? { ...snapshot, moving } : snapshot
    },
  }

  const kernel = createKernel({
    db: store.db,
    repos: store.repos,
    spaces: read,
    now: options.now,
    onListenerError: (failure) => onError(failure.error),
    onEffectError: onError,
    onModuleError: onError,
    onAfterCommitError: onError,
    // Told as soon as the notices changed; the channel is open by then, and asked nothing before.
    onInboxChange: (change) => {
      void live.host?.events.inboxChanged(change)
      Promise.resolve(options.onInboxChange?.(change)).catch(onError)
    },
    ...(options.onChainCut ? { onChainCut: options.onChainCut } : {}),
  })
  const modules = mountModules(kernel, options.mount)
  const webhooks = new WebhookService(kernel, modules.work.items, {
    sealingKey: options.sealingKey,
    runs: kernel.runs,
    ...(options.now ? { now: options.now } : {}),
  })
  const accounts = new AccountService(store.repos.accounts, options.now)

  const localJwt = options.im_node_id
    ? await LocalJwtAuthority.open({
        im_node_id: options.im_node_id,
        store: store.repos.signingKeys,
        sealingKey: options.sealingKey,
        ...(options.now ? { now: options.now } : {}),
      })
    : null
  const verifiers: TokenVerifier[] = [
    ...(localJwt ? [tokenVerifier('local', (token) => localJwt.verifyAccessToken(token))] : []),
    ...(options.verifiers ?? []),
  ]
  const auth = new TokenAuthenticator({ accounts, verifiers })
  const authenticate = (token: string) => auth.authenticate(`Bearer ${token}`).then((c) => c.actor)
  const signing =
    options.signing ??
    (options.migration
      ? await SigningKeyRing.open({
          store: store.repos.signingKeys,
          sealingKey: options.sealingKey,
          ...(options.now ? { now: options.now } : {}),
        })
      : undefined)

  const attached = new PlatformHost({
    docs: modules.doc.docs,
    authenticate,
    spaces: read,
    access: kernel.modules,
    unread: (accountId) => kernel.inbox.unreadCount(accountId),
    ...(options.mayUpgrade ? { mayUpgrade: options.mayUpgrade } : {}),
    onError,
  })
  live.host = attached
  kernel.events.on({ name: 'push', listener: (event) => attached.publish(event) })

  if (options.migration && signing)
    migrations = new SpaceMigrations(
      {
        kernel,
        accounts,
        signing,
        hostDomain: options.hostDomain,
        ...options.migration,
        // What the platform does itself when a Space moves: writes down what was written to it, and
        // looks again at whatever has it open — editors first, so that nothing more is written.
        settle: (spaceId) => modules.doc.docs.settle(spaceId),
        recheck: (spaceId) => attached.recheck(spaceId),
        notify: (spaceId, moving) => attached.migrationChanged(spaceId, moving),
      },
      now,
    )

  const actions = platformActions()
  const scope: ActionScope = {
    kernel,
    modules,
    webhooks,
    publicWebhooks: capabilities.public_webhooks,
    hostDomain: options.hostDomain,
    migrations,
  }
  const app = createPlatformApp({
    auth,
    accounts,
    kernel,
    modules,
    webhooks,
    actions,
    capabilities,
    hostDomain: options.hostDomain,
    ...(options.origin ? { origin: options.origin } : {}),
    invites: store.repos.hostInvites,
    ...(options.addLocalMember ? { addLocalMember: options.addLocalMember } : {}),
    ...(options.coworkerAccountId ? { coworkerAccountId: options.coworkerAccountId } : {}),
    now,
    ready,
    migrations,
    ...(options.listSpaces ? { listSpaces: options.listSpaces } : {}),
    ...(capabilities.external_login
      ? {
          identities: new ExternalIdentities(store.repos.oauthProviders, {
            policy: options.outbound,
            onError,
          }),
        }
      : {}),
    ...(options.corsOrigins?.length ? { corsOrigins: options.corsOrigins } : {}),
    ...(options.openSpace ? { openSpace: options.openSpace } : {}),
    ...(options.governSpace ? { governSpace: options.governSpace } : {}),
    onDeviceRevoked: (deviceId) => attached.disconnectDevice(deviceId),
    onUnexpected: onError,
  })

  return {
    store,
    kernel,
    modules,
    webhooks,
    accounts,
    auth,
    actions,
    capabilities,
    hostDomain: options.hostDomain,
    localJwt,
    app,
    host: attached,
    scope,
    migrations,
    ready,
    recheck: (spaceId) => attached.recheck(spaceId),
    close: async () => {
      attached.close()
      await modules.close()
    },
  }
}
