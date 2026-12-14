/**
 * The collaboration platform inside a CoWorker server (TC-HOST-02).
 *
 * The server keeps its port, its API and its console. The platform answers
 * beside them, by path:
 *
 *   `/platform`, `/platform/v1/*`   the API, and what tells a client what kind of host this is
 *   `/platform-ui/*`               the platform's single-page client, when one was built
 *   `/oauth/*`, `/.well-known/*`    the provider, and the pages a browser signs in on
 *   `/ws/collab`, `/ws/events`      the two channels, beside the console's own `/ws/*`
 *   `/a2a`                         where other `im-proto` nodes post their frames, as before
 *
 * What is tied together here, because it is what makes this a host and not a
 * library:
 *
 *  - one database. With SQLite the platform's tables are made in the file the
 *    node has always kept its Spaces in, so turning the platform on moves
 *    nothing; with PostgreSQL the node's state is carried there, once;
 *  - an account this server is the platform of is an actor of its `im-proto`
 *    node at once, so it opens and governs Spaces here and nowhere else;
 *  - the CoWorker itself is an account — `coworker`, an agent beside the
 *    people, with the rights they have and no others — so that a Space may
 *    list it as a member and a Tag may name it;
 *  - every change `im-proto` reports to a Space reaches the editors and the
 *    event stream, and a Tag that is gone is forgotten by what held it.
 *
 * The CoWorker reaches the platform from inside this process as its own
 * account — the action catalog asked directly, its notices read from the
 * inbox — so that what it asks of a Space is what any other member may, and
 * is answered as any other member's is (see `coworkerPlatformTransport`
 * and `coworkerInboxPort`).
 *
 * Nothing of the console's API changes. The console's token is not an account:
 * whoever reaches the platform authenticates as one.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import path from 'node:path'
import {
  getLogger,
  raisedRefusal,
  tr,
  type ImRuntime,
  type PlatformInboxPort,
  type PlatformSpaceSummary,
  type PlatformTransport,
  type RuntimeConfig,
  withLocale,
} from '@coworker/core'
import {
  AccountService,
  actorOf,
  createSpaceLifecycleHub,
  deriveSealingKey,
  isPlatformError,
  type AccountRecord,
} from '@coworker/platform-core'
import type { PlatformStore, SpaceLifecycleHub, SpaceNaming } from '@coworker/platform-core'
import type { SafeOutboundPolicy } from '@coworker/platform-core/oauth-client'
import {
  BOOTSTRAP_TOKEN_MIN_LENGTH,
  chatOf,
  followSpaceLifecycle,
  LocalActors,
  migrationHostOf,
  nodeSpaces,
  isUnderWebPrefix,
  localeAskedBy,
  openPublicPlatform,
  parseOutsideProviders,
  recordProviders,
  type NodeSpaces,
  type OutsideProvider,
  type PublicPlatform,
  webClientOf,
} from '@coworker/platform-core/host'
import { openPostgresStore } from '@coworker/platform-storage-pg'
import { openSqliteStore } from '@coworker/platform-storage-sqlite'
import { carryImState, imStateFile, PlatformHostError, stateCarriedAway } from './platformState.js'
export { PlatformHostError } from './platformState.js'

/** The handle of the CoWorker's own account. It never changes, whatever the CoWorker is renamed to. */
export const COWORKER_HANDLE = 'coworker'

/** The name `im-proto` has always given the CoWorker itself, on its own node. */
export const COWORKER_ACTOR = 'main'

const log = getLogger('server.platform')

/** What a request to the platform looks like, by path. Everything else is the console's. */
const PLATFORM_PATHS = ['/platform', '/oauth', '/.well-known', '/platform-ui']

/** Where the platform's client is looked for when no directory was named: the workspace's own build. */
const BUILT_CLIENT = ['packages/platform-ui/dist/web', 'platform-ui/dist/web']

/** The client this server was told about, or `null`: nothing was named, or nothing was built there. */
function webClientOfTold(
  said: Pick<RuntimeConfig['platform'], 'webDir'>,
  cwd: string,
  origin: string,
) {
  const dir =
    said.webDir ||
    BUILT_CLIENT.map((at) => path.join(cwd, at)).find((at) =>
      existsSync(path.join(at, 'index.html')),
    )
  if (!dir) return null
  return webClientOf(
    { dir, origin, clientId: COWORKER_WEB_CLIENT },
    {
      notFound: (accept) =>
        withLocale(localeAskedBy(accept), () => tr('platform.server.not_found')),
    },
  )
}

/** The client this server tells its provider about: the platform's pages, under the console's. */
export const COWORKER_WEB_CLIENT = 'coworker-web'

/**
 * Whether a request is the platform's, read off its request-target alone: no
 * parsing that could fail on whatever a client sent.
 */
export const isPlatformRequest = (url: string): boolean =>
  PLATFORM_PATHS.some((at) => url === at || url.startsWith(`${at}/`) || url.startsWith(`${at}?`))

/** What is opened before the node starts, because the node keeps its state there. */
export interface PlatformOpening {
  readonly store: PlatformStore
  readonly lifecycle: SpaceLifecycleHub
  readonly actors: LocalActors
  /** The outside login providers the server was told of, as it read them. */
  readonly providers: readonly OutsideProvider[]
  /** The `http(s)://` address the platform is reached at, without a trailing slash. */
  readonly origin: string
}

export interface CoworkerPlatformHost {
  readonly platform: PublicPlatform
  /** The account of the CoWorker itself. */
  readonly account: AccountRecord
  /** Every Space the node hosts, as the platform reads them. */
  readonly spaces: NodeSpaces
  /** The `http(s)://` address the platform is reached at, without a trailing slash. */
  readonly origin: string
  /** Whether this host also serves the single-page platform client under `/platform-ui/`. */
  readonly hasWebUi: boolean
  /** Operational status summary (read-only counts; never exposes Space business data). */
  summary(): Promise<{
    account_count: number
    human_account_count: number
    bootstrapped: boolean
    space_count: number
    storage: 'sqlite' | 'postgres'
    origin: string
    host_domain: string
    web_ui_available: boolean
  }>
  /** Issues a single-use 2-minute handoff nonce for first-admin bootstrap from `/admin`. */
  issueBootstrapHandoff(): string
  /** Answers a request that is the platform's, and says whether it was. */
  answer(request: IncomingMessage, response: ServerResponse): boolean
  /**
   * Told when a notice may have been left for an account of this server, or
   * read or marked unread anywhere. Returns what stops the telling.
   */
  onNotices(listener: () => void): () => void
  /** Puts the two channels on the server everything else answers on. */
  attach(server: Server): () => void
  /** Stops the platform, and closes what it kept. */
  close(): Promise<void>
}

/**
 * The address the platform is reached at: the one it was told, or the server's
 * own. It is the issuer of every token, so one that is not an address stops
 * the server here rather than in a token.
 */
export function platformOrigin(
  said: Pick<RuntimeConfig['platform'], 'publicUrl'>,
  host: string,
  port: number,
): string {
  if (said.publicUrl) {
    let url: URL | undefined
    try {
      url = new URL(said.publicUrl)
    } catch {
      url = undefined
    }
    if (!url || !['http:', 'https:'].includes(url.protocol))
      throw new PlatformHostError([
        'PLATFORM__PUBLIC_URL is an http:// or https:// address, with a host in it.',
      ])
    return url.origin
  }
  // Every interface is reached at this machine's own address; anything else is what it is, in brackets when it has to be.
  const here = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  try {
    return new URL(`http://${here.includes(':') ? `[${here}]` : here}:${port}`).origin
  } catch {
    throw new PlatformHostError([
      `The server listens at ${JSON.stringify(host)}, which is not an address a browser can be sent to: give PLATFORM__PUBLIC_URL.`,
    ])
  }
}

/** Reads what the server was told, and says everything that is wrong with it. */
function readTold(config: RuntimeConfig): { problems: string[]; providers: OutsideProvider[] } {
  const said = config.platform
  const problems: string[] = []
  const providers = parseOutsideProviders(said.providers, (problem) => {
    problems.push(`PLATFORM__OAUTH_PROVIDERS: ${problem}`)
  })
  if (said.storage === 'postgres') {
    if (!said.databaseUrl)
      problems.push('PLATFORM__DATABASE_URL is required when PLATFORM__STORAGE is postgres.')
    else if (!/^postgres(?:ql)?:\/\/\S+$/.test(said.databaseUrl))
      problems.push('PLATFORM__DATABASE_URL is a postgres:// address.')
  } else if (said.databaseUrl)
    problems.push(
      'PLATFORM__DATABASE_URL is set, but PLATFORM__STORAGE is not postgres. The platform would keep its state in a file while it was told of a database.',
    )
  if (said.bootstrapToken && said.bootstrapToken.length < BOOTSTRAP_TOKEN_MIN_LENGTH)
    problems.push(
      `PLATFORM__BOOTSTRAP_TOKEN is at least ${BOOTSTRAP_TOKEN_MIN_LENGTH} characters, or left out.`,
    )
  // An embedded Coworker host can always be bootstrapped through /admin's
  // one-click bootstrap handoff (POST /api/admin/platform/bootstrap-handoff)
  // and signed into afterward via local passwords or host invite links, so
  // neither PLATFORM__BOOTSTRAP_TOKEN nor external OAuth providers are
  // required to boot.
  if (said.outboundCaFile && !existsSync(said.outboundCaFile))
    problems.push(
      `PLATFORM__OUTBOUND_CA_FILE names a file that is not there: ${said.outboundCaFile}`,
    )
  return { problems, providers }
}

/**
 * Opens what the platform keeps, before the node starts: the database the
 * node will keep its Spaces in, and the hub every change `im-proto` reports
 * to a Space goes through.
 *
 * Wrong settings stop the server here, with everything wrong said at once —
 * a platform that is half-configured is not one to run with.
 */
export async function openPlatformStore(
  config: RuntimeConfig,
  dataDir: string,
  address: { host: string; port: number },
): Promise<PlatformOpening> {
  const said = config.platform
  const { problems, providers } = readTold(config)
  if (problems.length) throw new PlatformHostError(problems)
  // A start on a file would begin with nothing, and say nothing of it.
  if (said.storage !== 'postgres' && (await stateCarriedAway(dataDir)))
    throw new PlatformHostError([
      'The node’s state was carried to PostgreSQL on an earlier start. Move it back to im/im.sqlite before using a file again (see docs/operations/collaboration-platform.md).',
    ])
  const origin = platformOrigin(config.platform, address.host, address.port)

  const lifecycle = createSpaceLifecycleHub()
  const actors = new LocalActors()
  const blobs = path.join(dataDir, 'platform', 'blobs')

  if (said.storage === 'postgres') {
    await mkdir(blobs, { recursive: true })
    const store = await openPostgresStore({
      connectionString: said.databaseUrl,
      // The schema is made when it does not exist, and nothing outside it is touched.
      ...(said.databaseSchema ? { schema: said.databaseSchema } : {}),
      blobs: { kind: 'local', dir: blobs },
    })
    try {
      const carried = await carryImState(store, dataDir)
      if (carried === 'carried')
        log.info(
          'The node’s state was carried to PostgreSQL; the file it was in is kept beside where it was',
        )
    } catch (error) {
      await store.close().catch(() => undefined)
      throw error
    }
    return { store, lifecycle, actors, providers, origin }
  }

  // With SQLite the platform is at home in the file the node has always kept: nothing moves when it is turned on or off.
  const store = await openSqliteStore({ path: imStateFile(dataDir), blobDir: blobs })
  return { store, lifecycle, actors, providers, origin }
}

export interface CoworkerPlatformOptions {
  config: RuntimeConfig
  dataDir: string
  im: ImRuntime
  opening: PlatformOpening
  onError?: (error: unknown) => void
}

/**
 * Puts the platform on a CoWorker server whose node is already running.
 *
 * The CoWorker is an account from here on — found again under its handle on
 * every start, and named as it is named today — and every account of this
 * server is an actor of the node.
 */
export async function openCoworkerPlatform(
  options: CoworkerPlatformOptions,
): Promise<CoworkerPlatformHost> {
  const { config, im, opening } = options
  const said = config.platform
  const nodeId = im.identity.node_id
  const onError = (error: unknown): void => options.onError?.(error)
  const providers = opening.providers
  // Sealed with a key drawn from the node's own: never configured, and the same on every start.
  const sealingKey = deriveSealingKey(`coworker-platform\n${nodeId}\n${im.identity.private_key}`)

  let own: AccountRecord | undefined
  const accounts = new AccountService(opening.store.repos.accounts)
  // The node knows the CoWorker as it always has, and every other account under its own id.
  // Its sprites are the node's to name, and to expose or not: not the platform's.
  opening.actors.readWith(async () =>
    (await accounts.listAccountIds(nodeId)).filter((id) => id !== own?.account_id),
  )
  const naming: SpaceNaming = {
    node_id: nodeId,
    accountOf: (actor) => (actor === COWORKER_ACTOR && own ? own.account_id : actor),
    actorOf: (accountId) => (accountId === own?.account_id ? COWORKER_ACTOR : accountId),
  }

  // Whoever keeps a tray of an account's notices is told here, as the platform's own connections are.
  const told = new Set<() => void>()
  const tellNotices = (): void => {
    for (const listener of [...told]) {
      try {
        listener()
      } catch (error) {
        onError(error)
      }
    }
  }
  let node: ReturnType<typeof nodeSpaces> | undefined
  let platform: PublicPlatform | undefined
  let unfollow: (() => void) | undefined
  const close = async (): Promise<void> => {
    node?.stop()
    unfollow?.()
    await platform?.close().catch(() => undefined)
    await opening.store.close()
  }
  try {
    await recordProviders(opening.store.repos, providers, sealingKey)
    own = await accounts.localAccount({
      im_node_id: nodeId,
      handle: COWORKER_HANDLE,
      display_name: im.name,
      kind: 'agent',
    })
    own = await accounts.renameAccount(own.account_id, im.name)

    const spaces = nodeSpaces(
      { rooms: im.rooms, node_id: nodeId, naming },
      accounts,
      opening.lifecycle,
      {
        actors: opening.actors,
        onError,
      },
    )
    node = spaces
    await spaces.refresh()

    const outbound: SafeOutboundPolicy = {}
    if (said.outboundAllowedHosts.length) outbound.allowedHosts = said.outboundAllowedHosts
    if (said.outboundCaFile) outbound.ca = await readFile(said.outboundCaFile)
    const origin = opening.origin
    const opened = await openPublicPlatform({
      store: opening.store,
      spaces: spaces.spaces,
      kind: 'coworker',
      blob: 'local',
      origin,
      homePlatformNodeId: nodeId,
      sealingKey,
      hostDomain: said.hostDomain || new URL(origin).hostname,
      webClient: { client_id: COWORKER_WEB_CLIENT, redirect_uris: [`${origin}/platform-ui/`] },
      signup: said.signup,
      // Told no public address, nothing on the public web posts reports here; told no provider, no outside login is offered.
      publicWebhooks: said.publicUrl !== '',
      externalLogin: providers.length > 0,
      ...(said.bootstrapToken ? { bootstrapToken: said.bootstrapToken } : {}),
      ...(Object.keys(outbound).length ? { outbound } : {}),
      openSpace: spaces.openSpace,
      governSpace: spaces.governSpace,
      addLocalMember: spaces.addLocalMember,
      coworkerAccountId: own.account_id,
      listSpaces: spaces.listSpaces,
      // What was said in the node's chats is the node's own: read from its rooms as the account
      // asking sees a chat, and said to them as that account.
      mount: { im: chatOf({ rooms: () => im.rooms, node_id: nodeId, naming, accounts }) },
      // A Space moves from this host, and to it. A bundle is kept under the platform's directory while it is read or
      // written; the receipt carries the public address when the host has one.
      migration: {
        stageDir: path.join(options.dataDir, 'platform', 'moves'),
        ...(said.publicUrl ? { publicUrl: said.publicUrl } : {}),
        ...migrationHostOf({ rooms: im.rooms, node_id: nodeId, naming }, spaces),
      },
      // Beside the platform's own connections: whoever else keeps a tray of an account's notices is told.
      onInboxChange: () => tellNotices(),
      // A chain the loop breaker cut leaves a notice that no event tells of.
      onChainCut: () => tellNotices(),
      // Ready is the store answering, and `im-proto` able to say how it is.
      ready: async () => {
        await opening.store.db.get('SELECT 1')
        await im.health()
      },
      onError,
    })
    platform = opened
    unfollow = followSpaceLifecycle(opened, opening.lifecycle)
    const thePlatform = opened
    const web = webClientOfTold(said, process.cwd(), origin)
    const account = own
    return {
      platform: thePlatform,
      account,
      spaces,
      origin,
      hasWebUi: web !== null,
      summary: async () => {
        const counts = await accounts.countNodeAccounts(nodeId)
        const hostedSpaces = await spaces.listSpaces()
        return {
          account_count: counts.total,
          human_account_count: counts.human,
          bootstrapped: counts.human > 0,
          space_count: hostedSpaces.filter((s) => !s.deleted).length,
          storage: opening.store.dialect,
          origin,
          host_domain: said.hostDomain || new URL(origin).hostname,
          web_ui_available: web !== null,
        }
      },
      issueBootstrapHandoff: () => thePlatform.signIn.issueBootstrapHandoff(),
      onNotices: (listener) => {
        told.add(listener)
        return () => {
          told.delete(listener)
        }
      },
      answer: (request, response) => {
        const url = request.url ?? '/'
        if (!isPlatformRequest(url)) return false
        // The client's files are the server's to send; everything else under `/platform` is the platform's.
        if (isUnderWebPrefix(url) && web) {
          void web.answer(request, response).catch(() => response.destroy())
          return true
        }
        thePlatform.handle(request, response)
        return true
      },
      attach: (server) => thePlatform.host.attach(server),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
/** A failure of the platform as a caller of the catalog reads it: its code, the status it is answered with, what it added. */
const readPlatformError = (
  error: unknown,
): { code: string; status: number; details?: unknown } | undefined =>
  isPlatformError(error)
    ? {
        code: error.code,
        status: error.status,
        ...(error.details ? { details: error.details } : {}),
      }
    : undefined

/** The platform as the CoWorker asks it from inside this process: the action catalog, asked as its own account. */
export function coworkerPlatformTransport(
  host: Pick<CoworkerPlatformHost, 'platform' | 'account'>,
): PlatformTransport {
  const { actions, scope } = host.platform
  const actor = actorOf(host.account)
  return {
    where: 'local',
    async run(call) {
      try {
        return await actions.run(scope, actor, {
          target: call.target,
          action: call.action ?? 'help',
          ...(call.input === undefined ? {} : { input: call.input }),
        })
      } catch (error) {
        throw raisedRefusal(error, readPlatformError)
      }
    },
  }
}

/** The Spaces the CoWorker's account is in, for `list_connections`. */
export async function coworkerSpaces(
  host: Pick<CoworkerPlatformHost, 'platform' | 'spaces' | 'account'>,
): Promise<PlatformSpaceSummary[]> {
  const own = host.account.account_id
  const spaces: PlatformSpaceSummary[] = []
  for (const space of await host.spaces.listSpaces()) {
    if (space.deleted) continue
    const member = space.members.find((candidate) => candidate.actor === own)
    if (!member) continue
    // Which modules a Space has is one row of its own, and says what there is to ask of it.
    const config = await host.platform.kernel.repos.spaceConfigs.get(space.space_id)
    const enabled: unknown = config ? JSON.parse(config.enabled_modules_json) : []
    spaces.push({
      space_id: space.space_id,
      name: space.name,
      role: member.role,
      ...(Array.isArray(enabled)
        ? { modules: enabled.filter((module): module is string => typeof module === 'string') }
        : {}),
    })
  }
  return spaces
}

/** The CoWorker's account's inbox, as its tray reads it and marks it read. */
export function coworkerInboxPort(host: CoworkerPlatformHost): PlatformInboxPort {
  const { kernel } = host.platform
  return {
    list: (recipientId, { unreadOnly, limit }) =>
      kernel.inbox.list({
        recipient_id: recipientId,
        limit,
        ...(unreadOnly ? { unread_only: true } : {}),
      }),
    markRead: async (recipientId, inboxIds) => {
      await kernel.inbox.markRead(recipientId, inboxIds)
    },
    subscribe: (listener) => {
      const stopTold = host.onNotices(listener)
      // A notice is written with the write it is about, and every write is told of once it stands.
      // Its event is not named after the notice — an assignment is told of as `work.updated` — so every
      // event has the tray look, which is one small read.
      const stopEvents = kernel.events.on({ name: 'coworker_tray', listener: () => listener() })
      return () => {
        stopTold()
        stopEvents()
      }
    },
    nameOf: async (accountId) =>
      (await host.platform.store.repos.accounts.getAccount(accountId))?.display_name,
    spaceName: async (spaceId) => (await host.spaces.spaces.space(spaceId))?.name,
  }
}
