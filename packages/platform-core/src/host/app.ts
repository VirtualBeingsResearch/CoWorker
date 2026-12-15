/**
 * The platform's HTTP surface, written once for every host.
 *
 * A host mounts this under `/platform` and answers, on one port:
 *
 *   `/platform/health`            whether the host is ready — asked by nobody in particular
 *   `/platform/v1/host/capabilities`  what this host can do — asked before anyone is signed in
 *   `/platform/v1/*`              the API, each request signed with a `Bearer` token
 *
 * Everything under `/v1` answers the same way. A failure is the one error
 * envelope, with the `X-Request-Id` of its response. A token says who sent a
 * request and what it was issued for: a read token (`platform:read`) may ask
 * and may not change, and a write (`platform:write`) may. A browser cannot
 * attach a bearer token to a request it did not mean to make, so nothing here
 * rests on a cookie and nothing here can be sent on an account's behalf by a
 * page the account merely opened.
 *
 * Most of the surface is one thing: an action, asked of an address. The
 * routes that are not are the few that are about the caller itself — its
 * account, its devices, its inbox — and the two that carry bytes.
 */
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import type { JWK } from 'jose'
import { HOST_ROLES, type ActorContext, type DeviceKind, type HostRole } from '../account.js'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AccountService } from '../auth/accounts.js'
import { LOCAL_PASSWORD_ISSUER, validatePassword } from '../auth/password.js'
import type { AuthenticatedCaller, TokenAuthenticator } from '../auth/tokenAuth.js'
import { PLATFORM_READ, PLATFORM_WRITE } from '../auth/tokenAuth.js'
import { newInviteId } from '../ids.js'
import type { UnreadCounts } from '../kernel/inbox.js'
import type { Kernel } from '../kernel/index.js'
import type { CanonicalProjection } from '../kernel/modules.js'
import type { HostInviteRecord, HostInviteStore, InviteSpaceRole } from '../storage/hostInvites.js'
import type { InboxCategory, InboxItem } from '../storage/kernel.js'
import type { MountedModules } from '../modules/index.js'
import {
  findSpaceMember,
  movingRefusal,
  type SpaceMoving,
  type SpaceSnapshot,
} from '../permission/index.js'
import { formatCanonicalUri, parseCanonicalUri, spaceUri, withoutRoutingHint } from '../uri.js'
import type { PlatformModule } from '../uri.js'
import { IMAGE_MIME_TYPES } from '../collab/schema.js'
import type { WebhookService } from '../work/webhook.js'
import { errorEnvelope, PlatformError, X_REQUEST_ID } from '../errors.js'
import { readJsonBody, requestIdMiddleware } from '../http.js'
import { administersSpace, HELP, type ActionScope } from './actions.js'
import { enablePlatformFor, modulesAsked } from './enablePlatform.js'
import type { ActionCatalog } from './actions.js'
import type { HostCapabilities } from './capabilities.js'
import {
  deviceProofMessage,
  readKey,
  verifyDeviceProof,
  type ExternalIdentities,
} from './identity.js'
import { objectRoutes, webhookRoutes } from '../kernel/routes.js'
import type { SpacePlatformConfig } from '../storage/spaceConfigs.js'
import {
  BUNDLE_MEDIA_TYPE,
  BUNDLE_SUFFIX,
  readableOf,
  tarOf,
  zstdOf,
  type SpaceMigrations,
} from './migration/index.js'
import {
  SPACE_ACTION,
  SPACE_READ_ACTIONS,
  type OpenSpaceInput,
  type SpaceGovernor,
  type SpaceOpener,
} from './spaces.js'

/** A JSON body is at most this large; a file has a limit of its own. */
export const JSON_BODY_MAX_BYTES = 1024 * 1024

const WRITING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const CATEGORIES: readonly InboxCategory[] = ['approval', 'assign_mention', 'invite_system']
const INBOX_IDS_MAX = 500
/** How many accounts a bundle may name, which bounds the account mapping a client sends with one. */
const ACCOUNTS_MAX = 10_000
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export interface PlatformAppDependencies {
  auth: TokenAuthenticator
  accounts: AccountService
  kernel: Kernel
  modules: MountedModules
  webhooks: WebhookService
  actions: ActionCatalog
  capabilities: HostCapabilities
  /** Says the store answers. A failure here means the host is not ready. */
  ready(): Promise<void>
  /** The domain this host is the authority under, as a Space's configuration records it. */
  hostDomain: string
  /** Public origin of this host (e.g. `https://team.example.com`) for generating invitation URLs. */
  origin?: string
  /** Host invitation repository for `/v1/host-admin/invites`. */
  invites?: HostInviteStore
  /** Adds another local account hosted on this node into a Space (used by invite/coworker onboarding). */
  addLocalMember?: (
    spaceId: string,
    inviterAccountId: string,
    memberAccountId: string,
    role?: 'admin' | 'member',
  ) => Promise<void>
  /** CoWorker's own account ID on an embedded CoWorker host, for one-click Space onboarding. */
  coworkerAccountId?: string
  /** Current clock, for testing and invitation expiry. */
  now?: () => Date
  /** Every Space this host has. Without it, `GET /v1/me` lists no Spaces. */
  listSpaces?(): Promise<readonly SpaceSnapshot[]>
  /** Checks the tokens of outside providers before an identity is bound. */
  identities?: ExternalIdentities
  /** Opens a Space on this host for an account whose platform it is. Without it, no Space is opened here. */
  openSpace?: SpaceOpener['open']
  /** Carries out an action of `im-proto`'s on a Space this host has, as the account that asked. */
  governSpace?: SpaceGovernor['act']
  /** Moves of a Space on this host. Without it, a client is told that none moves here before it sends anything. */
  migrations?: SpaceMigrations | null
  /** Origins a browser may call this API from, when the interface is served from another address. */
  corsOrigins?: readonly string[]
  /** Told when a device is revoked so live channels can disconnect its sessions immediately. */
  onDeviceRevoked?: (deviceId: string) => void
  onUnexpected?: (error: unknown) => void
}

/** A Space as its member is told of it: where it is, what it is called, what is on in it, and whether it is moving. */
function describeSpace(
  space: SpaceSnapshot,
  config: SpacePlatformConfig | undefined,
  actor: ActorContext,
  hostDomain: string,
  moving?: SpaceMoving,
) {
  return {
    uri: spaceUri(space.space_id),
    space_id: space.space_id,
    name: space.name,
    host_node_id: space.host_node_id,
    host_domain: config?.host_domain ?? hostDomain,
    role: findSpaceMember(space, actor)?.role ?? null,
    enabled_modules: config ? (JSON.parse(config.enabled_modules_json) as PlatformModule[]) : [],
    ...(moving ? { moving } : {}),
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The object a body is, when the request has one: an empty object when it has none. */
async function optionalJson(c: Context): Promise<Record<string, unknown>> {
  return c.req.raw.body === null ? {} : readJsonBody(c)
}

/** Reads a field a client left out, or sent as `null`, as absent. */
function present<T>(value: T | null | undefined): T | undefined {
  return value === null ? undefined : value
}

/** The parameters of a query that are numbers, read as such. */
function numbersOf(
  query: Record<string, string | undefined>,
  names: readonly string[],
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const name of names) {
    const value = present(query[name])
    if (value === undefined) continue
    // A number that is not one is refused, and never read as the text it is.
    if (!/^[0-9]{1,15}$/.test(value)) throw PlatformError.invalid(name, 'not_a_number')
    out[name] = Number(value)
  }
  return out
}

/** The parameters of a query that are lists, written as names separated by commas. */
function listsOf(
  query: Record<string, string | undefined>,
  names: readonly string[],
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const name of names) {
    const value = present(query[name])
    if (value === undefined) continue
    out[name] = value
      .split(',')
      .map((each) => each.trim())
      .filter(Boolean)
  }
  return out
}

/** The inbox ids a body names: a list of short ids, or none for every one of the account's. */
function inboxIdsOf(body: Record<string, unknown>): readonly string[] | undefined {
  const ids = present(body['inbox_ids'])
  if (ids === undefined) return undefined
  if (
    !Array.isArray(ids) ||
    ids.length > INBOX_IDS_MAX ||
    !ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id))
  )
    throw PlatformError.invalid('inbox_ids', 'not_a_list_of_inbox_ids')
  return ids as string[]
}

/** What a request carries while it is answered: who sent it, said once. */
export interface PlatformEnv {
  Variables: { platformCaller: AuthenticatedCaller }
}

/** The API, to be mounted under `/platform`. */
export function createPlatformApp(deps: PlatformAppDependencies): Hono<PlatformEnv> {
  const app = new Hono<PlatformEnv>()
  app.use('*', requestIdMiddleware())
  if (deps.corsOrigins?.length) {
    const allowed = new Set(deps.corsOrigins)
    app.use(
      '*',
      cors({
        // Only an origin the host named is answered, and it is answered with its own name.
        origin: (origin) => (allowed.has(origin) ? origin : undefined),
        allowHeaders: ['Authorization', 'Content-Type', X_REQUEST_ID],
        exposeHeaders: [X_REQUEST_ID, 'ETag', 'X-Space-Bundle-Sha256'],
        // Nothing here is read from a cookie, so a browser is not asked to send one.
        credentials: false,
      }),
    )
  }

  // ---- Asked by anyone ----------------------------------------------------

  app.get('/health', async (c) => {
    try {
      await deps.ready()
    } catch {
      // What is wrong is the host's to read in its own log, and nobody else's to read here.
      return c.json({ status: 'unavailable' }, 503)
    }
    return c.json({
      status: 'ok',
      storage: { dialect: deps.capabilities.storage.dialect },
    })
  })

  /** The refusal of what is past a limit, before it is read. */
  const tooLarge = (limit: 'body' | 'file', maxBytes?: number) =>
    new PlatformError('payload_too_large', {
      details: { limit, ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}) },
    })
  /** Answers a body that was cut off at a limit. */
  const cutOff = (limit: 'body' | 'file') => (failed: Context) =>
    failed.json(errorEnvelope(tooLarge(limit)), 413)

  /** The paths that carry a file rather than JSON, matched by their end so that the mount point does not matter. */
  const CARRYING_BYTES = /\/drive\/(files|[^/]+\/[^/]+\/versions)$/

  app.get('/v1/host/capabilities', (c) => c.json({ capabilities: deps.capabilities }))

  // The two that anyone may ask come before anyone is asked who they are: a
  // handler that answers ends the request, and the check below is never reached.
  app.use('/v1/webhooks/*', bodyLimit({ maxSize: 1024 * 1024, onError: cutOff('body') }))
  app.route(
    '/v1',
    webhookRoutes({
      receive: (receipt) => deps.webhooks.receive(receipt),
      onUnexpected: deps.onUnexpected,
    }),
  )

  // ---- Signed in ----------------------------------------------------------

  /** POST endpoints whose scope depends on the route/action rather than HTTP method alone. */
  const ACTIONS_POST = /\/v1\/actions$/
  const RESOLVE_CARDS_POST = /\/v1\/objects\/resolve-cards$/

  /** Who sent a request, and whether the token was issued for what the request does. */
  const callerOf = async (c: Context<PlatformEnv>): Promise<AuthenticatedCaller> => {
    const kept = c.get('platformCaller')
    if (kept) return kept
    const caller = await deps.auth.authenticate(c.req.header('authorization'))
    if (!(c.req.method === 'POST' && ACTIONS_POST.test(c.req.path))) {
      const requiredScope =
        c.req.method === 'POST' && RESOLVE_CARDS_POST.test(c.req.path)
          ? PLATFORM_READ
          : WRITING.has(c.req.method)
            ? PLATFORM_WRITE
            : PLATFORM_READ
      deps.auth.requireScope(caller, requiredScope)
    }
    return caller
  }

  const scope = (): ActionScope => ({
    kernel: deps.kernel,
    modules: deps.modules,
    webhooks: deps.webhooks,
    publicWebhooks: deps.capabilities.public_webhooks,
    hostDomain: deps.hostDomain,
    migrations: deps.migrations ?? null,
  })

  app.use('/v1/*', async (c, next) => {
    // Nothing of the API is kept by a browser or by anything between it and the host.
    c.header('Cache-Control', 'no-store')
    const caller = await callerOf(c)
    c.set('platformCaller', caller)
    await next()
  })
  app.use('/v1/*', async (c, next) => {
    if (c.req.method === 'GET' || CARRYING_BYTES.test(c.req.path)) return next()
    // A bundle is as large as the limits of a move say, and is checked as it arrives rather than held.
    if (/\/spaces\/imports$/.test(c.req.path)) return next()
    return bodyLimit({ maxSize: JSON_BODY_MAX_BYTES, onError: cutOff('body') })(c, next)
  })

  /** The account of the request, as the modules and the services are given it. */
  const actorOf = async (c: Context<PlatformEnv>): Promise<ActorContext> => {
    // Said once by the check above, and not asked of the token again for each route.
    const kept: AuthenticatedCaller | undefined = c.get('platformCaller')
    return kept ? kept.actor : (await callerOf(c)).actor
  }
  /** Carries out one action for the account of the request. */
  const run = (c: Context<PlatformEnv>, target: string, action: string, input?: unknown) =>
    actorOf(c).then((actor) => deps.actions.run(scope(), actor, { target, action, input }))
  const act = async (c: Context<PlatformEnv>, target: string, action: string, input?: unknown) =>
    c.json(await run(c, target, action, input))

  /** What was done to an account, which is no Space's. */
  const auditAccount = (
    actor: ActorContext,
    action: string,
    target: string,
    after: Record<string, unknown>,
  ) =>
    deps.kernel.audit.record({
      actor,
      space_id: '',
      action,
      target_uri: target,
      after: JSON.stringify(after),
    })

  app.route(
    '/v1',
    objectRoutes({
      modules: deps.kernel.modules,
      graph: deps.kernel.graph,
      access: deps.kernel.modules,
      authenticate: actorOf,
      onUnexpected: deps.onUnexpected,
    }),
  )

  app.onError((error, c) => {
    // A failure the platform did not raise carries internals: it is reported, and not sent.
    if (!(error instanceof PlatformError)) deps.onUnexpected?.(error)
    return c.json(
      errorEnvelope(error),
      (error instanceof PlatformError ? error.status : 500) as ContentfulStatusCode,
    )
  })

  // ---- The caller --------------------------------------------------------

  /** What an account is called in the audit trail, which knows objects by address. */
  const accountUri = (accountId: string): string => `account:${accountId}`

  /** The Spaces this host has that the account is in. */
  const spacesOf = async (actor: ActorContext): Promise<SpaceSnapshot[]> => {
    const hosted = (await deps.listSpaces?.()) ?? []
    const inIt = await Promise.all(
      hosted.map(async (space) => !space.deleted && !!findSpaceMember(space, actor)),
    )
    return hosted.filter((_, at) => inIt[at])
  }

  /** Whether this host lets an account bring an outside identity in. */
  const needExternalLogin = (): ExternalIdentities => {
    // A host that nothing on the public web reaches has no address for an outside provider to come back to.
    if (!deps.identities || !deps.capabilities.external_login)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'external_login' },
      })
    return deps.identities
  }

  app.get('/v1/me', async (c) => {
    const caller = await callerOf(c)
    const { account, actor } = caller
    const [identities, devices, configured, spaces] = await Promise.all([
      deps.accounts.listIdentities(account.account_id),
      deps.accounts.listDevices(account.account_id),
      deps.kernel.repos.spaceConfigs.listByHost(deps.hostDomain),
      spacesOf(actor),
    ])
    const configs = new Map(configured.map((config) => [config.space_id, config]))
    return c.json({
      account,
      has_local_password: identities.some((item) => item.issuer === LOCAL_PASSWORD_ISSUER),
      // How an identity was proved is nobody's to read back.
      identities: identities.map(
        ({ identity_id, issuer, subject, verified_email, email_verified, created_at }) => ({
          identity_id,
          issuer,
          subject,
          verified_email,
          email_verified,
          created_at,
        }),
      ),
      devices,
      // Of a Space that is moving, or has moved, the member is told it here, to ask nothing more of it.
      spaces: await Promise.all(
        spaces.map(async (space) =>
          describeSpace(
            space,
            configs.get(space.space_id),
            actor,
            deps.hostDomain,
            await deps.migrations?.moving(space.space_id),
          ),
        ),
      ),
    })
  })

  app.post('/v1/me/password', async (c) => {
    const caller = await callerOf(c)
    if (deps.capabilities.kind === 'desktop')
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'local_password' },
      })
    const body = await readJsonBody(c)
    const newPassword = validatePassword(body['new_password'])
    const alreadyHas = await deps.accounts.hasLocalPassword(caller.account.account_id)
    if (alreadyHas) {
      const currentPassword = body['current_password']
      if (typeof currentPassword !== 'string' || !currentPassword)
        throw PlatformError.invalid('current_password', 'required')
      const verified = await deps.accounts.verifyLocalPassword(
        caller.account.handle,
        caller.account.home_domain,
        currentPassword,
      )
      if (!verified || verified.account_id !== caller.account.account_id)
        throw new PlatformError('unauthorized')
    }
    await deps.accounts.setLocalPassword(caller.account.account_id, newPassword)
    await auditAccount(
      caller.actor,
      'account.password.set',
      accountUri(caller.account.account_id),
      { replaced: alreadyHas },
    )
    return c.json({ ok: true, has_local_password: true })
  })

  // ---- Host admin (MVP invitations) ---------------------------------------

  const requireHostAdmin = (caller: AuthenticatedCaller): HostInviteStore => {
    if (!deps.capabilities.host_admin_available || !deps.invites)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'host_admin' },
      })
    if ((caller.account.host_role ?? 'member') !== 'admin') throw PlatformError.denied('host.admin')
    return deps.invites
  }

  const publicInvite = (invite: HostInviteRecord) => ({
    invite_id: invite.invite_id,
    host_role: invite.host_role,
    note: invite.note,
    space_id: invite.space_id,
    space_role: invite.space_role,
    max_uses: invite.max_uses,
    used_count: invite.used_count,
    expires_at: invite.expires_at,
    revoked_at: invite.revoked_at,
    created_by: invite.created_by,
    created_at: invite.created_at,
  })

  app.get('/v1/host-admin/invites', async (c) => {
    const caller = await callerOf(c)
    const store = requireHostAdmin(caller)
    const invites = await store.list(100)
    return c.json({ invites: invites.map(publicInvite) })
  })

  app.post('/v1/host-admin/invites', async (c) => {
    const caller = await callerOf(c)
    const store = requireHostAdmin(caller)
    const body = await optionalJson(c)
    const hostRoleRaw = present(body['host_role']) ?? 'member'
    if (typeof hostRoleRaw !== 'string' || !(HOST_ROLES as readonly string[]).includes(hostRoleRaw))
      throw PlatformError.invalid('host_role', 'invalid_host_role')
    const host_role = hostRoleRaw as HostRole
    const noteRaw = present(body['note'])
    if (noteRaw !== undefined && (typeof noteRaw !== 'string' || noteRaw.trim().length > 120))
      throw PlatformError.invalid('note', 'invalid_note')
    const note = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim() : null

    const spaceIdRaw = present(body['space_id'])
    let space_id: string | null = null
    let space_role: InviteSpaceRole | null = null
    if (spaceIdRaw !== undefined && spaceIdRaw !== '') {
      if (typeof spaceIdRaw !== 'string')
        throw PlatformError.invalid('space_id', 'invalid_space_id')
      const space = await deps.kernel.spaces.space(spaceIdRaw)
      if (!space || space.deleted) throw new PlatformError('not_found')
      if (!administersSpace(caller.actor, space)) throw PlatformError.denied('space.invite')
      space_id = space.space_id
      const spaceRoleRaw = present(body['space_role']) ?? 'member'
      if (spaceRoleRaw !== 'admin' && spaceRoleRaw !== 'member')
        throw PlatformError.invalid('space_role', 'invalid_space_role')
      space_role = spaceRoleRaw
    }

    const maxUsesRaw = present(body['max_uses']) ?? 1
    if (
      typeof maxUsesRaw !== 'number' ||
      !Number.isSafeInteger(maxUsesRaw) ||
      maxUsesRaw < 1 ||
      maxUsesRaw > 100
    )
      throw PlatformError.invalid('max_uses', 'out_of_range')

    const expiresRaw = present(body['expires_in_hours']) ?? 168
    if (
      typeof expiresRaw !== 'number' ||
      !Number.isFinite(expiresRaw) ||
      expiresRaw < 1 ||
      expiresRaw > 720
    )
      throw PlatformError.invalid('expires_in_hours', 'out_of_range')

    const now = (deps.now ?? (() => new Date()))()
    const rawToken = `inv_${randomBytes(24).toString('base64url')}`
    const token_hash = createHash('sha256').update(rawToken, 'utf8').digest('base64url')
    const invite: HostInviteRecord = {
      invite_id: newInviteId(),
      token_hash,
      host_role,
      note,
      space_id,
      space_role,
      max_uses: maxUsesRaw,
      used_count: 0,
      expires_at: new Date(now.getTime() + expiresRaw * 3_600_000).toISOString(),
      revoked_at: null,
      created_by: caller.account.account_id,
      created_at: now.toISOString(),
    }
    await store.create(invite)
    await auditAccount(caller.actor, 'host.invite.create', `invite:${invite.invite_id}`, {
      host_role,
      max_uses: maxUsesRaw,
      ...(space_id ? { space_id, space_role } : {}),
    })
    const invitePath = `/oauth/invite/${rawToken}`
    const invite_url = deps.origin ? `${deps.origin.replace(/\/+$/, '')}${invitePath}` : invitePath
    return c.json({ invite: publicInvite(invite), invite_url }, 201)
  })

  app.delete('/v1/host-admin/invites/:inviteId', async (c) => {
    const caller = await callerOf(c)
    const store = requireHostAdmin(caller)
    const inviteId = c.req.param('inviteId')
    const now = (deps.now ?? (() => new Date()))()
    const revoked = await store.revoke(inviteId, now.toISOString())
    if (!revoked) throw new PlatformError('not_found')
    await auditAccount(caller.actor, 'host.invite.revoke', `invite:${revoked.invite_id}`, {})
    return c.json({ invite: publicInvite(revoked) })
  })

  app.post('/v1/me/identities/challenge', async (c) => {
    const { account } = await callerOf(c)
    const identities = needExternalLogin()
    return c.json({
      nonce: identities.challenge(account.account_id),
      providers: await identities.issuers(),
    })
  })

  app.post('/v1/me/identities/link', async (c) => {
    const caller = await callerOf(c)
    const identities = needExternalLogin()
    const body = await readJsonBody(c)
    if (typeof body['id_token'] !== 'string' || !body['id_token'])
      throw PlatformError.invalid('id_token', 'not_a_token')
    // Proved before anything is bound: an email that matches is not a login.
    const identity = await identities.prove(body['id_token'], caller.account.account_id)
    const linked = await deps.accounts.linkIdentity(caller.account.account_id, identity)
    await auditAccount(
      caller.actor,
      'account.identity.link',
      accountUri(caller.account.account_id),
      { issuer: identity.issuer, identity_id: linked.identity_id },
    )
    return c.json({ identity: linked })
  })

  app.post('/v1/me/merge', async (c) => {
    const caller = await callerOf(c)
    const body = await readJsonBody(c)
    const token = body['account_token']
    if (typeof token !== 'string' || !token)
      throw PlatformError.invalid('account_token', 'not_a_token')
    // The other account is proven by its own token. Knowing an account's id proves nothing.
    const other = await deps.auth.authenticate(`Bearer ${token}`).catch(() => {
      throw new PlatformError('unauthorized')
    })
    const merged = await deps.accounts.mergeAccounts(
      other.account.account_id,
      caller.account.account_id,
    )
    await auditAccount(caller.actor, 'account.merge', accountUri(merged.account_id), {
      merged_account_id: other.account.account_id,
    })
    return c.json({ account: merged, merged_account_id: other.account.account_id })
  })

  app.post('/v1/me/devices/register', async (c) => {
    const caller = await callerOf(c)
    const body = await readJsonBody(c)
    const account_id = caller.account.account_id
    const im_node_id = body['im_node_id']
    if (typeof im_node_id !== 'string' || !im_node_id)
      throw PlatformError.invalid('im_node_id', 'invalid_node_id')
    const ed25519_pub = readKey(body['ed25519_pub'], 'ed25519_pub', 32)
    const x25519_pub = readKey(body['x25519_pub'], 'x25519_pub', 32)
    const enc_key_binding = body['enc_key_binding']
    if (typeof enc_key_binding !== 'string' || !/^[A-Za-z0-9_-]{16,512}$/.test(enc_key_binding))
      throw PlatformError.invalid('enc_key_binding', 'invalid_key')
    // Whoever names a key signs with it, or the key is not theirs.
    if (
      !verifyDeviceProof(
        body['proof'],
        deviceProofMessage({ account_id, im_node_id, ed25519_pub, x25519_pub, enc_key_binding }),
        ed25519_pub,
      )
    )
      throw new PlatformError('unauthorized')
    const device_name = body['device_name']
    if (typeof device_name !== 'string') throw PlatformError.invalid('device_name', 'required')
    const device = await deps.accounts.registerDevice({
      account_id,
      im_node_id,
      device_name,
      device_kind: body['device_kind'] as DeviceKind,
      ed25519_pub,
      x25519_pub,
      enc_key_binding,
      ...(record(body['capabilities']) ? { capabilities: body['capabilities'] } : {}),
    })
    await auditAccount(caller.actor, 'account.device.register', accountUri(account_id), {
      device_id: device.device_id,
      im_node_id,
      device_kind: device.device_kind,
    })
    return c.json({ device })
  })

  app.post('/v1/me/devices/:deviceId/revoke', async (c) => {
    const caller = await callerOf(c)
    const device = await deps.accounts.revokeDevice(
      caller.account.account_id,
      c.req.param('deviceId'),
    )
    await auditAccount(
      caller.actor,
      'account.device.revoke',
      accountUri(caller.account.account_id),
      { device_id: device.device_id, im_node_id: device.im_node_id },
    )
    deps.onDeviceRevoked?.(device.device_id)
    return c.json({ device })
  })

  // ---- Spaces -------------------------------------------------------------

  /** Turns the platform on for a Space one of its governors asked it for. Nothing is written when it already is. */
  const enablePlatform = (
    caller: Awaited<ReturnType<typeof callerOf>>,
    spaceId: string,
    asked: unknown,
  ) => enablePlatformFor(deps.kernel, caller.actor, spaceId, asked, deps.hostDomain)

  /** Opens a Space on this host, owned by whoever asks, with the platform on in it. */
  app.post('/v1/spaces', async (c) => {
    const caller = await callerOf(c)
    const body = await optionalJson(c)
    if (!deps.openSpace)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'open_space' },
      })
    // The whole body is read before anything is made: a Space is not left behind by a request that cannot be answered.
    const name = body['name']
    if (typeof name !== 'string' || !name.trim()) throw PlatformError.invalid('name', 'required')
    const members_visible = present(body['members_visible'])
    if (members_visible !== undefined && typeof members_visible !== 'boolean')
      throw PlatformError.invalid('members_visible', 'not_a_boolean')
    const invite_coworker = present(body['invite_coworker'])
    if (invite_coworker !== undefined && typeof invite_coworker !== 'boolean')
      throw PlatformError.invalid('invite_coworker', 'not_a_boolean')
    modulesAsked(present(body['modules']))
    const input: OpenSpaceInput = { name }
    if (members_visible !== undefined) input.members_visible = members_visible
    const space = await deps.openSpace(caller.actor, input)
    await deps.kernel.audit.record({
      actor: caller.actor,
      space_id: space.space_id,
      action: 'space.open',
      target_uri: spaceUri(space.space_id),
    })
    const { config } = await enablePlatform(caller, space.space_id, present(body['modules']))
    let coworker_invited = false
    if (
      invite_coworker &&
      deps.coworkerAccountId &&
      deps.addLocalMember &&
      deps.coworkerAccountId !== caller.account.account_id
    ) {
      await deps.addLocalMember(
        space.space_id,
        caller.account.account_id,
        deps.coworkerAccountId,
        'member',
      )
      coworker_invited = true
    }
    return c.json(
      {
        space: describeSpace(space, config, caller.actor, deps.hostDomain),
        config,
        ...(invite_coworker ? { coworker_invited } : {}),
      },
      201,
    )
  })

  /**
   * Carries out one of `im-proto`'s own `space.*` actions as the account —
   * who is invited, who holds which Tag, which chats a Tag opens. `im-proto`
   * asks whether this account may, as it does for every Space; the platform
   * only carries the question, writes down that it was asked, and tells the
   * account's editors and sidebars that the Space is not what it was.
   */
  app.post('/v1/spaces/:spaceId/governance', async (c) => {
    const caller = await callerOf(c)
    const spaceId = c.req.param('spaceId')
    const space = await deps.kernel.spaces.space(spaceId)
    // A Space that is not here is not here to the caller either.
    if (!space || space.deleted || !findSpaceMember(space, caller.actor))
      throw new PlatformError('not_found')
    if (!deps.governSpace)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'govern_space' },
      })
    const body = await optionalJson(c)
    const action = body['action']
    if (typeof action !== 'string' || !SPACE_ACTION.test(action))
      throw PlatformError.invalid('action', 'not_a_space_action')
    // A Space that is moving out is still asked what it is, and nothing else; one that has moved is not here.
    const moving = movingRefusal(space, !SPACE_READ_ACTIONS.has(action))
    if (moving) throw moving
    const params = present(body['params'])
    if (params !== undefined && !record(params))
      throw PlatformError.invalid('params', 'not_an_object')
    const done = await deps.governSpace(caller.actor, spaceId, action, params ?? {})
    if (done.changed_to !== null) {
      await deps.kernel.audit.record({
        actor: caller.actor,
        space_id: spaceId,
        action: 'space.govern',
        target_uri: spaceUri(spaceId),
        after: JSON.stringify({ action }),
      })
      await deps.kernel.events.emit({
        event_type: 'space.state_changed',
        actor: caller.actor,
        space_id: spaceId,
        object_uri: spaceUri(spaceId),
        payload: { action, room_state_version: done.changed_to },
      })
    }
    // What `im-proto` gave the account, and the Space as it is now.
    return c.json({ result: done.result, space: done.space })
  })

  // ---- Moves of a Space --------------------------------------------------------------------

  /** Says that this host moves no Space, as a client is told before it sends anything. */
  const needMoves = (): SpaceMigrations => {
    if (!deps.migrations)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'space_migration' },
      })
    return deps.migrations
  }
  const spaceOfMove = (c: Context): string => c.req.param('spaceId') ?? ''

  /**
   * The bundle of a Space, sent as it is read. From the moment the reading
   * begins nothing more is written in the Space on this host, until the move
   * is given up or is completed.
   */
  app.post('/v1/spaces/:spaceId/export', async (c) => {
    const caller = await callerOf(c)
    const spaceId = spaceOfMove(c)
    const exported = await needMoves().exportSpace(caller.actor, spaceId)
    c.header('Content-Type', BUNDLE_MEDIA_TYPE)
    c.header('Content-Disposition', `attachment; filename="${spaceId}${BUNDLE_SUFFIX}"`)
    c.header('X-Space-Bundle-Sha256', exported.bundle_sha256)
    return c.body(Readable.toWeb(Readable.from(zstdOf(tarOf(exported.files())))) as ReadableStream)
  })

  /** What is going on with a move of a Space, for whoever owns it. */
  app.get('/v1/spaces/:spaceId/migration', async (c) => {
    const caller = await callerOf(c)
    return c.json(await needMoves().status(caller.actor, spaceOfMove(c)))
  })

  /** Gives a move up before it happened: the Space is written to again. */
  app.post('/v1/spaces/:spaceId/migration/cancel', async (c) => {
    const caller = await callerOf(c)
    const moves = needMoves()
    await moves.cancelExport(caller.actor, spaceOfMove(c))
    return c.json(await moves.status(caller.actor, spaceOfMove(c)))
  })

  /**
   * Marks the Space as having moved, on the word — a signed receipt, with the
   * key it was signed with — of the host that has it. From then on whoever
   * asks for the Space here is told where it went.
   */
  app.post('/v1/spaces/:spaceId/migration/complete', async (c) => {
    const caller = await callerOf(c)
    const body = await readJsonBody(c)
    const signature = body['signature']
    const kid = body['kid']
    if (typeof signature !== 'string' || !signature || signature.length > 16_384)
      throw PlatformError.invalid('signature', 'not_a_token')
    if (typeof kid !== 'string' || !kid || kid.length > 128)
      throw PlatformError.invalid('kid', 'required')
    // Only a public key is taken here: a key with a private half in it is refused, not kept.
    const key = body['key']
    if (!record(key) || 'd' in key) throw PlatformError.invalid('key', 'not_a_signing_key')
    const note = await needMoves().completeExport(caller.actor, spaceOfMove(c), {
      signature,
      key: key as unknown as JWK,
      kid,
    })
    return c.json({
      space_id: note.space_id,
      state: 'gone',
      to: note.to,
      from: note.from,
      moved_at: note.issued_at,
    })
  })

  /** Reads a bundle into this host as it arrives. Nothing of it is in the platform's tables until it is committed. */
  app.post('/v1/spaces/imports', async (c) => {
    const caller = await callerOf(c)
    const body = c.req.raw.body
    if (!body)
      throw new PlatformError('space_migration_bundle_invalid', {
        details: { reason: 'not_an_archive' },
      })
    return c.json(await needMoves().importSpace(caller.actor, readableOf(body)), 201)
  })

  /** How the taking in of a Space stands, for the account that is taking it in. */
  app.get('/v1/spaces/imports/:spaceId', async (c) =>
    c.json(await needMoves().importStatus((await callerOf(c)).actor, spaceOfMove(c))),
  )

  /**
   * Puts the Space's accounts and rows on this host. `accounts` says, for an
   * account of the bundle, which account of this host it is here; one it says
   * nothing of keeps its id.
   */
  app.post('/v1/spaces/imports/:spaceId/commit', async (c) => {
    const caller = await callerOf(c)
    const body = await optionalJson(c)
    const mapping: Record<string, string> = {}
    const asked = present(body['accounts'])
    if (asked !== undefined) {
      if (!record(asked) || Object.keys(asked).length > ACCOUNTS_MAX)
        throw PlatformError.invalid('accounts', 'not_a_mapping')
      for (const [from, to] of Object.entries(asked)) {
        if (typeof to !== 'string' || !ACCOUNT_ID.test(from) || !ACCOUNT_ID.test(to))
          throw PlatformError.invalid('accounts', 'not_a_mapping')
        mapping[from] = to
      }
    }
    return c.json(await needMoves().commitImport(caller.actor, spaceOfMove(c), mapping))
  })

  /** Makes the Space this host's, and gives the receipt to bring to the host it left. */
  app.post('/v1/spaces/imports/:spaceId/activate', async (c) =>
    c.json(await needMoves().activateImport((await callerOf(c)).actor, spaceOfMove(c))),
  )

  /** Gives up a Space that was taken in and not activated. Every row, every account made for it and every file goes. */
  app.delete('/v1/spaces/imports/:spaceId', async (c) => {
    const caller = await callerOf(c)
    await needMoves().discardImport(caller.actor, spaceOfMove(c))
    return c.body(null, 204)
  })

  app.post('/v1/spaces/:spaceId/enable-platform', async (c) => {
    const caller = await callerOf(c)
    const spaceId = c.req.param('spaceId')
    const space = await deps.kernel.spaces.space(spaceId)
    // A Space that is not here is not here to the caller either.
    if (!space || space.deleted || !findSpaceMember(space, caller.actor))
      throw new PlatformError('not_found')
    if (!administersSpace(caller.actor, space)) throw PlatformError.denied('admin')
    const body = await optionalJson(c)
    return c.json(await enablePlatform(caller, spaceId, present(body['modules'])))
  })

  app.get('/v1/spaces/:spaceId/tree', (c) => act(c, spaceUri(c.req.param('spaceId')), 'space.tree'))
  app.get('/v1/spaces/:spaceId/preview', (c) =>
    act(c, spaceUri(c.req.param('spaceId')), 'space.preview_by_tags', {
      ...listsOf(c.req.query(), ['tag_ids']),
    }),
  )
  app.get('/v1/spaces/:spaceId/grants', (c) => {
    const uri = present(c.req.query()['object_uri'])
    return act(c, spaceUri(c.req.param('spaceId')), 'space.grant.list', {
      ...(uri !== undefined ? { object_uri: uri } : {}),
    })
  })
  app.post('/v1/spaces/:spaceId/grants', async (c) =>
    act(c, spaceUri(c.req.param('spaceId')), 'space.grant.set', await readJsonBody(c)),
  )
  app.post('/v1/spaces/:spaceId/webhooks', async (c) =>
    act(c, spaceUri(c.req.param('spaceId')), 'space.webhook.register', await readJsonBody(c)),
  )
  app.delete('/v1/spaces/:spaceId/webhooks/:provider', (c) =>
    act(c, spaceUri(c.req.param('spaceId')), 'space.webhook.unregister', {
      provider: c.req.param('provider'),
    }),
  )

  // ---- Objects ------------------------------------------------------------

  app.get('/v1/objects/projection', async (c) => {
    const query = c.req.query()
    const uri = query['uri'] ?? ''
    const object = uri.length <= 512 ? parseCanonicalUri(withoutRoutingHint(uri)) : null
    if (!object || object.kind !== 'object') throw PlatformError.invalid('uri', 'not_an_object_uri')
    const projection = (await run(c, formatCanonicalUri(object), `${object.module}.read`, {
      ...numbersOf(query, ['since_version', 'offset', 'limit']),
      ...listsOf(query, ['include']),
      ...(query['section_block_id'] ? { section_block_id: query['section_block_id'] } : {}),
    })) as CanonicalProjection
    // A page is identified by the object's version, so a client can ask whether its copy still is.
    c.header('ETag', `"${projection.etag}"`)
    return c.json(projection)
  })

  app.get('/v1/search', (c) => {
    const query = c.req.query()
    return act(c, spaceUri(query['space_id'] ?? ''), 'space.search', {
      q: query['q'],
      ...listsOf(query, ['modules']),
      ...numbersOf(query, ['limit']),
      ...(query['prefix_last'] ? { prefix_last: query['prefix_last'] === 'true' } : {}),
    })
  })

  // ---- The inbox ----------------------------------------------------------

  /** Whether the account may still read what a notice is about. One it may not is not shown, as the object would not be. */
  const mayRead = async (actor: ActorContext, item: InboxItem): Promise<boolean> => {
    const uri = parseCanonicalUri(item.object_uri)
    if (!uri || uri.kind === 'space') return true
    return deps.kernel.access.can(actor, formatCanonicalUri(uri), 'view').catch(() => false)
  }

  /** Counts the notices the account may read, as the badge shows them. */
  const unreadOf = async (actor: ActorContext): Promise<UnreadCounts> => {
    const unread = await deps.kernel.inbox.list({
      recipient_id: actor.account_id,
      unread_only: true,
    })
    const may = await Promise.all(unread.map((item) => mayRead(actor, item)))
    const seen = unread.filter((_, at) => may[at])
    const count = (category?: InboxCategory) =>
      seen.filter((item) => category === undefined || item.category === category).length
    return {
      total: seen.length,
      approval: count('approval'),
      assign_mention: count('assign_mention'),
      invite_system: count('invite_system'),
    }
  }

  /** Reads a query flag that says `true` or `false`. Anything else is refused. */
  const flagOf = (query: Record<string, string | undefined>, name: string): boolean | undefined => {
    const value = present(query[name])
    if (value === undefined) return undefined
    if (value !== 'true' && value !== 'false') throw PlatformError.invalid(name, 'not_a_boolean')
    return value === 'true'
  }

  app.get('/v1/inbox', async (c) => {
    const { actor } = await callerOf(c)
    const query = c.req.query()
    const category = present(query['category'])
    if (category !== undefined && !CATEGORIES.includes(category as InboxCategory))
      throw PlatformError.invalid('category', 'unknown_value')
    const unread_only = flagOf(query, 'unread')
    const archived = flagOf(query, 'archived')
    const { limit } = numbersOf(query, ['limit'])
    const before = present(query['before'])
    const [listed, unread] = await Promise.all([
      deps.kernel.inbox.list({
        recipient_id: actor.account_id,
        ...(category !== undefined ? { category: category as InboxCategory } : {}),
        ...(unread_only !== undefined ? { unread_only } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit: Math.min(limit, 200) } : {}),
      }),
      unreadOf(actor),
    ])
    const may = await Promise.all(listed.map((item) => mayRead(actor, item)))
    return c.json({ items: listed.filter((_, at) => may[at]), unread })
  })

  /** Marks the notices a body names — or every one of the account's when it names none. */
  const marking = async (
    c: Context,
    change: (recipientId: string, inboxIds: readonly string[] | undefined) => Promise<number>,
  ) => {
    const caller = await callerOf(c)
    const changed = await change(caller.account.account_id, inboxIdsOf(await readJsonBody(c)))
    return c.json({ changed, unread: await unreadOf(caller.actor) })
  }
  /** A change that is asked of notices one by one, and never of every one at once. */
  const named = (
    c: Context,
    change: (recipientId: string, inboxIds: readonly string[]) => Promise<number>,
  ) =>
    marking(c, (recipientId, inboxIds) => {
      if (!inboxIds) throw PlatformError.invalid('inbox_ids', 'required')
      return change(recipientId, inboxIds)
    })

  app.post('/v1/inbox/read', (c) => marking(c, (id, ids) => deps.kernel.inbox.markRead(id, ids)))
  app.post('/v1/inbox/unread', (c) => named(c, (id, ids) => deps.kernel.inbox.markUnread(id, ids)))
  app.post('/v1/inbox/archive', (c) => named(c, (id, ids) => deps.kernel.inbox.archive(id, ids)))

  // ---- Actions ------------------------------------------------------------

  app.get('/v1/actions/help', async (c) => {
    const target = c.req.query('target') ?? ''
    if (!target) throw PlatformError.invalid('target', 'required')
    return act(c, target, HELP)
  })

  app.post('/v1/actions', async (c) => {
    const caller = await callerOf(c)
    const body = await readJsonBody(c)
    if (typeof body['action'] !== 'string' || !body['action'])
      throw PlatformError.invalid('action', 'required')
    if (typeof body['target'] !== 'string' || !body['target'])
      throw PlatformError.invalid('target', 'required')
    const catalogAction = deps.actions.get(body['action'])
    deps.auth.requireScope(caller, catalogAction?.writes ? PLATFORM_WRITE : PLATFORM_READ)
    return c.json({ result: await run(c, body['target'], body['action'], body['input']) })
  })

  // ---- Files --------------------------------------------------------------

  /** Reads the body of a request that carries a file, refusing one past the host's limit before it is read. */
  const bytesOf = async (c: Context, maxBytes: number): Promise<Uint8Array> => {
    const declared = Number(c.req.header('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge('file', maxBytes)
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    if (bytes.byteLength > maxBytes) throw tooLarge('file', maxBytes)
    return bytes
  }

  app.post('/v1/spaces/:spaceId/drive/files', async (c) => {
    const caller = await callerOf(c)
    const name = c.req.query('name')
    if (!name) throw PlatformError.invalid('name', 'required')
    const node = await deps.modules.drive.drive.upload(caller.actor, {
      space_id: c.req.param('spaceId'),
      ...(c.req.query('parent_id') ? { parent_id: c.req.query('parent_id') } : {}),
      name,
      data: await bytesOf(c, deps.capabilities.limits.maxFileBytes),
      mime_type: c.req.header('content-type')?.split(';')[0] || undefined,
    })
    return c.json({ node })
  })

  /** A picture put in a document's drive: whoever may edit the document, and a picture the page can draw. */
  app.post('/v1/docs/images', async (c) => {
    const caller = await callerOf(c)
    const docUri = c.req.query('doc_uri')
    const name = c.req.query('name')
    if (!docUri) throw PlatformError.invalid('doc_uri', 'required')
    if (!name) throw PlatformError.invalid('name', 'required')
    const parsed = parseCanonicalUri(docUri)
    if (!parsed || parsed.kind !== 'object' || parsed.module !== 'doc' || parsed.anchor)
      throw PlatformError.invalid('doc_uri', 'not_a_document')
    const record = await deps.modules.doc.docs.requireEdit(caller.actor, parsed.object_id)
    const mime = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (!(IMAGE_MIME_TYPES as readonly string[]).includes(mime))
      throw PlatformError.invalid('mime_type', 'not_an_image_type')
    const node = await deps.modules.drive.drive.upload(caller.actor, {
      space_id: record.space_id,
      name,
      data: await bytesOf(c, 10 * 1024 * 1024),
      mime_type: mime,
    })
    return c.json({
      node: { ...node, uri: `obj:drive:${node.space_id}:${node.node_id}` },
    })
  })

  app.put('/v1/drive/:spaceId/:nodeId/versions', async (c) => {
    const caller = await callerOf(c)
    const spaceId = c.req.param('spaceId')
    const node = await deps.modules.drive.drive.newVersion(caller.actor, c.req.param('nodeId'), {
      space_id: spaceId,
      data: await bytesOf(c, deps.capabilities.limits.maxFileBytes),
      mime_type: c.req.header('content-type')?.split(';')[0] || undefined,
    })
    return c.json({ node })
  })

  app.get('/v1/drive/:spaceId/:nodeId/content', async (c) => {
    const caller = await callerOf(c)
    const { node, bytes } = await deps.modules.drive.drive.content(
      caller.actor,
      c.req.param('nodeId'),
    )
    if (node.space_id !== c.req.param('spaceId') || !bytes) throw new PlatformError('not_found')
    const etag = `"${node.latest_sha256}"`
    if (c.req.header('if-none-match') === etag) return c.body(null, 304)
    // A file is shown as what it says it is, and as nothing else; and it runs nowhere.
    c.header('ETag', etag)
    c.header('Cache-Control', 'private, no-cache')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Security-Policy', 'sandbox')
    c.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(node.name)}`)
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      'Content-Type': node.mime_type ?? 'application/octet-stream',
    })
  })

  return app
}
