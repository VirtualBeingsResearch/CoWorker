/**
 * The platform as a server of its own: one port for everything.
 *
 *   `/.well-known/*`, `/oauth/*`   the provider, and the pages a browser signs in on
 *   `/platform/v1/*`               the API
 *   `/ws/collab`, `/ws/events`     the two channels
 *   `/a2a`                         where other `im-proto` nodes post their frames
 *   `/*`                           the single-page client, when it was built
 *
 * What is tied together here, because it is what makes this a host and not a
 * library:
 *
 *  - the database is one: the platform's tables and `im-proto`'s Spaces are
 *    written together, so a Space and what is kept beside it never disagree;
 *  - an account this host opens is an actor of its `im-proto` node at once,
 *    and of that node alone, so it opens and governs Spaces here and nowhere else;
 *  - every change `im-proto` reports to a Space reaches the editors and the
 *    event stream, and a Tag that is gone is forgotten by what held it;
 *  - the health check asks the store and `im-proto` both.
 */
import { mkdir } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { getLogger } from '@coworker/core'
import { createImRuntime, type ImRuntime } from '@coworker/core'
import {
  AccountService,
  createSpaceLifecycleHub,
  requestIdMiddleware,
} from '@coworker/platform-core'
import type { PlatformStore } from '@coworker/platform-core'
import type { SafeOutboundPolicy } from '@coworker/platform-core/oauth-client'
import {
  chatOf,
  followSpaceLifecycle,
  LocalActors,
  migrationHostOf,
  nodeSpaces,
  openPublicPlatform,
  recordProviders,
  type NodeSpaces,
  type PublicPlatform,
} from '@coworker/platform-core/host'
import { ensureS3Bucket, openPostgresStore } from '@coworker/platform-storage-pg'
import { openSqliteStore } from '@coworker/platform-storage-sqlite'
import type { Hono } from 'hono'
import type { ServerConfig } from './config.js'
import { mountFederation } from './federation.js'
import { mountLanding, mountWebClient } from './web.js'

const log = getLogger('platform-server')

export interface PlatformServer {
  readonly config: ServerConfig
  readonly store: PlatformStore
  readonly im: ImRuntime
  readonly platform: PublicPlatform
  /** Where the server listens, with the port it was given when it asked for any. */
  readonly url: string
  /** Where other `im-proto` nodes post their frames: the public address, and `/a2a`. */
  readonly a2aUrl: string
  close(): Promise<void>
}

/** Opens the store: the database, and where it keeps its files. */
async function openStore(config: ServerConfig): Promise<PlatformStore> {
  if (config.store.kind === 'sqlite') {
    // The database file is made with its directory; the files beside it.
    await mkdir(config.dataDir, { recursive: true })
    return openSqliteStore({
      path: config.store.file,
      blobDir: config.blobs.kind === 'local' ? config.blobs.dir : undefined,
    })
  }
  const database = {
    connectionString: config.store.url,
    // The schema is made when it does not exist, and nothing outside it is touched.
    ...(config.store.schema ? { schema: config.store.schema } : {}),
  }
  if (config.blobs.kind === 'local') {
    await mkdir(config.blobs.dir, { recursive: true })
    return openPostgresStore({
      ...database,
      blobs: { kind: 'local', dir: config.blobs.dir },
    })
  }
  const { create, ...s3 } = config.blobs
  // A self-hosted store starts with no bucket; the first file would fail on it.
  if (create) await ensureS3Bucket(s3)
  return openPostgresStore({ ...database, blobs: s3 })
}

/** What is opened, before anything listens. Closed by `stop`, in the order it was opened. */
export interface OpenedHost {
  store: PlatformStore
  im: ImRuntime
  platform: PublicPlatform
  stop(): Promise<void>
}

export async function openHost(config: ServerConfig): Promise<OpenedHost> {
  const store = await openStore(config)
  let im: ImRuntime | undefined
  let node: NodeSpaces | undefined
  // Closes what was opened, in the order it was opened, so that a host that did not start holds nothing.
  const close = async (): Promise<void> => {
    node?.stop()
    await im?.close().catch(() => undefined)
    await store.close().catch(() => undefined)
  }
  try {
    await recordProviders(store.repos, config.providers, config.sealingKey)

    // The node is asked who may act before anything can be asked of it, so its actors are kept apart and filled in below.
    const actors = new LocalActors()
    // One database: `im-proto` keeps its peers, rooms and outbox where the platform keeps the rest.
    const lifecycle = createSpaceLifecycleHub()
    im = await createImRuntime({
      dataDir: config.dataDir,
      storage: store.kv,
      lifecycle: lifecycle.hooks,
      endpoints: [config.publicUrl],
      actors: actors.list,
      name: config.hostDomain,
    })
    const runtime = im
    // Every account of this host is an actor of its node, and opens and governs Spaces on it.
    const accounts = new AccountService(store.repos.accounts)
    node = nodeSpaces(
      { rooms: runtime.rooms, node_id: runtime.identity.node_id },
      accounts,
      lifecycle,
      { actors, onError: (error) => log.error('The accounts could not be read again', error) },
    )
    await node.refresh()

    const outbound: SafeOutboundPolicy = {}
    if (config.outbound.allowedHosts.length) outbound.allowedHosts = config.outbound.allowedHosts
    if (config.outbound.ca) outbound.ca = config.outbound.ca

    const platform = await openPublicPlatform({
      store,
      spaces: node.spaces,
      kind: 'standalone',
      blob: config.blobs.kind,
      origin: config.publicUrl,
      hostDomain: config.hostDomain,
      homePlatformNodeId: runtime.identity.node_id,
      sealingKey: config.sealingKey,
      webClient: config.webClient,
      corsOrigins: config.corsOrigins,
      signup: config.signup,
      ...(config.bootstrapToken === undefined ? {} : { bootstrapToken: config.bootstrapToken }),
      ...(Object.keys(outbound).length ? { outbound } : {}),
      openSpace: node.openSpace,
      governSpace: node.governSpace,
      addLocalMember: node.addLocalMember,
      listSpaces: node.listSpaces,
      // What was said in the node's chats is the node's own: read from its rooms as the account
      // asking sees a chat, and said to them as that account.
      mount: {
        im: chatOf({ rooms: () => runtime.rooms, node_id: runtime.identity.node_id, accounts }),
      },
      // A Space moves from this host, and to it. A bundle is kept under the data directory while it is read or written.
      migration: {
        stageDir: path.join(config.dataDir, 'moves'),
        publicUrl: config.publicUrl,
        ...migrationHostOf({ rooms: runtime.rooms, node_id: runtime.identity.node_id }, node),
      },
      // Ready is the store answering, and `im-proto` able to say how it is.
      ready: async () => {
        await store.db.get('SELECT 1')
        await runtime.health()
      },
      limits: config.limits,
      onError: (error) => log.error('The platform host failed on its own', error),
      beside: (app: Hono) => {
        app.use('*', requestIdMiddleware())
        mountFederation(app, runtime)
        if (config.webDir)
          mountWebClient(app, {
            dir: config.webDir,
            origin: config.publicUrl,
            clientId: config.webClient.client_id,
          })
        else mountLanding(app)
      },
    })
    const unfollow = followSpaceLifecycle(platform, lifecycle)

    if (config.providers.length === 0 && config.bootstrapToken === undefined)
      log.warn(
        'Nobody can sign in to this host as it is configured: give PLATFORM_BOOTSTRAP_TOKEN, or an outside login provider',
      )

    return {
      store,
      im: runtime,
      platform,
      stop: async () => {
        node?.stop()
        unfollow()
        await platform.close()
        await runtime.close()
        await store.close()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Starts the server: opens the host and puts it on the address it was told. */
export async function startPlatformServer(config: ServerConfig): Promise<PlatformServer> {
  const opened = await openHost(config)
  const { host, port } = config.listen
  const server: Server = createServer(opened.platform.handle)
  // The two channels answer on upgrade, on the same port.
  const detach = opened.platform.host.attach(server)
  let address: AddressInfo
  try {
    address = await new Promise<AddressInfo>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve(server.address() as AddressInfo))
    })
  } catch (error) {
    detach()
    await opened.stop()
    throw error
  }
  server.on('error', (error) => log.error('The platform host’s server failed', error))
  const url = `${new URL(config.publicUrl).protocol}//${written(host, address.port)}`
  log.info('The platform host is listening', undefined, {
    url,
    node_id: opened.im.identity.node_id,
    storage: opened.store.dialect,
    blobs: config.blobs.kind,
  })
  return {
    config,
    store: opened.store,
    im: opened.im,
    platform: opened.platform,
    url,
    a2aUrl: `${config.publicUrl}/a2a`,
    close: async () => {
      detach()
      // What is idle is ended here; the channels' connections were the channels' to end.
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await opened.stop()
    },
  }
}

/** A listening address as it is written in a URL: an IPv6 one in brackets. */
const written = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`
