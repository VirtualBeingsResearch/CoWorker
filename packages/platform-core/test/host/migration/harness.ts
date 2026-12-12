/**
 * Two hosts between which a Space moves, each the way a real one is: a store,
 * an `im-proto` node with a `RoomService` of its own, and the platform opened
 * on both (TC-HOST-05).
 *
 * A host here keeps its Spaces in `im-proto` and nowhere else, as every host
 * does, so a Space put back on the second host is put back by `im-proto`
 * itself, under the id it had on the first. What the stores are is the test's
 * to say: SQLite is always there, and PostgreSQL where a database can be
 * reached (`PLATFORM_TEST_DATABASE_URL`, started by
 * `docker-compose.storage-test.yaml`).
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { getRequestListener } from '@hono/node-server'
import { RoomService } from '@virtualbeings/im-proto/node'
import { MemoryStorage } from '@virtualbeings/im-proto/storage-memory'
import { createImNodeIdentity } from '@virtualbeings/im-proto/wire'
import { openPostgresStore } from '../../../../platform-storage-pg/src/index.js'
import { openSqliteStore } from '../../../../platform-storage-sqlite/src/index.js'
import { actorOf, type AccountRecord, type ActorContext } from '../../../src/account.js'
import { AccountService } from '../../../src/auth/accounts.js'
import { deriveSealingKey } from '../../../src/auth/keyRing.js'
import { newAccountId } from '../../../src/ids.js'
import { createSpaceLifecycleHub, type SpaceSnapshot } from '../../../src/permission/index.js'
import {
  chatOf,
  desktopHost,
  LocalActors,
  migrationHostOf,
  nodeSpaces,
  openPlatform,
  type NodeSpaces,
  type Platform,
  type SpaceHost,
} from '../../../src/host/index.js'
import type { PlatformStore } from '../../../src/storage/index.js'
import { read, type Answer } from '../harness.js'

/** A PostgreSQL a test may use, or none. */
export const DATABASE = process.env['PLATFORM_TEST_DATABASE_URL']

/** Continuous integration sets this: a suite that was skipped has verified nothing. */
if (process.env['PLATFORM_TEST_REQUIRED'] === '1' && !DATABASE)
  throw new Error(
    'The PostgreSQL half of the space migration suite is required, and no database was named. Start "docker compose -f docker-compose.storage-test.yaml up -d", or set PLATFORM_TEST_DATABASE_URL.',
  )

/** Whether the PostgreSQL half of the suite has a database to run on. */
export const HAS_POSTGRES = DATABASE !== undefined && DATABASE !== ''

const SEALING = deriveSealingKey('space-migration-test-sealing-secret-0123456789abcdef')

export type StoreKind = 'sqlite' | 'postgres'

/**
 * A request: JSON, or a body sent as it is — bytes, text, or a stream. (Typed
 * loosely: the tests are checked without the DOM's own names for these.)
 */
export interface Ask {
  token?: string
  json?: unknown
  body?: unknown
  headers?: Record<string, string>
}

export interface MoveHost {
  readonly platform: Platform
  readonly store: PlatformStore
  readonly storeKind: StoreKind
  /** The host's `im-proto` node, as its accounts are tied to it. */
  readonly node: NodeSpaces
  readonly host: SpaceHost
  /** The domain the host is the authority under. */
  readonly domain: string
  /** Where bundles are kept while they are read or written. */
  readonly moves: string
  /** Every failure the platform did not raise itself. */
  readonly failures: unknown[]
  /** An account of this host's node, by handle. Made when there is none. */
  account(handle: string, kind?: 'human' | 'agent'): Promise<AccountRecord>
  /** A token for an account, as a desktop host hands its client one. */
  token(account: AccountRecord): Promise<string>
  /** Carries out one action as the account, through the catalog. */
  run(
    who: AccountRecord | ActorContext,
    target: string,
    action: string,
    input?: unknown,
  ): Promise<Record<string, unknown>>
  /** Opens a Space owned by the account, with the platform on in it. */
  openSpace(owner: AccountRecord, name: string): Promise<SpaceSnapshot>
  /** Sends a request to the surface under `/platform`, without a server. */
  fetch(method: string, path: string, ask?: Ask): Promise<Response>
  /** The same, read as JSON. */
  call(method: string, path: string, ask?: Ask): Promise<Answer>
  /** Every file under the moves directory, each with the path it is at below it. */
  leftBehind(): Promise<string[]>
  /** Answers on a real port, with the event channel and the editors' channel on it. */
  listen(): Promise<Listening>
  close(): Promise<void>
}

export interface MoveHostOptions {
  store?: StoreKind
  /** The domain this host is the authority under. `a.test` when left out. */
  domain?: string
  /** The public address this host is reached at, to go in its receipts. */
  publicUrl?: string
  /** `false` for a host that is asked to move no Space. */
  moves?: boolean
  /** `false` for a host that keeps no plain words of its chats, as one whose chats are sealed is. */
  chats?: boolean
  /** Origins a page may ask of this host from, as a page served by another host is. */
  corsOrigins?: readonly string[]
}

/** The host answering on a real port, as the channels need one. */
export interface Listening {
  readonly url: string
  readonly port: number
  close(): Promise<void>
}

/** A store, and what drops it when the test is over — a PostgreSQL schema of this store's own. */
interface Opened {
  readonly store: PlatformStore
  /** Run before the store is closed, while its connections are the schema's own. */
  drop(): Promise<void>
}

const openStore = async (kind: StoreKind, dir: string): Promise<Opened> => {
  if (kind === 'postgres') {
    if (!HAS_POSTGRES)
      throw new Error('No PostgreSQL was named for this test (PLATFORM_TEST_DATABASE_URL)')
    // A schema of this store's own, so that what an earlier run left in the shared database is never read as this one's.
    const schema = `platform_move_${process.pid.toString(36)}_${newAccountId().slice(4).toLowerCase()}`
    const store = await openPostgresStore({
      connectionString: DATABASE,
      schema,
      blobs: { kind: 'local', dir: path.join(dir, 'blobs') },
    })
    return {
      store,
      drop: () => store.db.run(`DROP SCHEMA ${schema} CASCADE`).then(() => undefined),
    }
  }
  const store = await openSqliteStore({
    path: path.join(dir, 'platform.db'),
    blobDir: path.join(dir, 'blobs'),
  })
  return { store, drop: () => Promise.resolve() }
}

const filesUnder = async (at: string): Promise<string[]> =>
  (
    await Promise.all(
      (await readdir(at, { withFileTypes: true })).map(async (entry) =>
        entry.isDirectory()
          ? (await filesUnder(path.join(at, entry.name))).map((name) => `${entry.name}/${name}`)
          : [entry.name],
      ),
    )
  ).flat()

/** An account as the platform is asked for it: an account record, or the context one was already made into. */
const actorAgain = (who: AccountRecord | ActorContext): ActorContext =>
  'handle' in who ? actorOf(who) : who

const objectOf = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('An action answered something that is not an object')
  return value as Record<string, unknown>
}

export async function openMoveHost(options: MoveHostOptions = {}): Promise<MoveHost> {
  const storeKind = options.store ?? 'sqlite'
  const domain = options.domain ?? 'a.test'
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-move-'))
  const { store, drop } = await openStore(storeKind, dir)
  const failures: unknown[] = []
  const onError = (error: unknown): void => void failures.push(error)
  // What has to be closed, in the order it was opened, for a host that did not finish opening.
  let node: NodeSpaces | undefined
  let platform: Platform | undefined
  try {
    // The node is given no actors of its own: whoever the host opens an account for becomes one, as on a real host.
    const identity = await createImNodeIdentity({
      capabilities: { host: true, relay: false, participant: true },
    })
    const lifecycle = createSpaceLifecycleHub()
    const accounts = new AccountService(store.repos.accounts)
    const actors = new LocalActors()
    actors.readWith(async () => accounts.listAccountIds(identity.node_id))
    const rooms = new RoomService({
      identity,
      storage: new MemoryStorage(),
      lifecycle: lifecycle.hooks,
      sendEvent: async () => ({ event_id: 'evt_unused', status: 'sent' }),
      actors: actors.list,
    })
    const host: SpaceHost = { rooms, node_id: identity.node_id }
    node = nodeSpaces(host, accounts, lifecycle, { actors, onError })
    await node.refresh()
    const moves = path.join(dir, 'moves')
    platform = await openPlatform({
      store,
      spaces: node.spaces,
      capabilities: desktopHost({}),
      hostDomain: domain,
      sealingKey: SEALING,
      im_node_id: identity.node_id,
      openSpace: node.openSpace,
      governSpace: node.governSpace,
      listSpaces: node.listSpaces,
      // What was said in the node's chats is the node's own, as on a host that keeps rooms.
      ...(options.chats === false
        ? {}
        : { mount: { im: chatOf({ rooms: () => rooms, node_id: identity.node_id, accounts }) } }),
      ...(options.moves === false
        ? {}
        : {
            migration: {
              stageDir: moves,
              ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
              ...migrationHostOf(host, node),
            },
          }),
      // A page served from another address — another host's — may ask of this host.
      ...(options.corsOrigins?.length ? { corsOrigins: options.corsOrigins } : {}),
      onError,
    })
    const surface = new Hono().route('/platform', platform.app)
    const localJwt = platform.localJwt!
    const accountsOf = new Map<string, AccountRecord>()

    // A request carries JSON (`json`), or bytes, a stream or text as they are (`body`).
    const fetch = (method: string, path: string, ask: Ask = {}): Promise<Response> => {
      const headers = new Headers(ask.headers)
      if (ask.token) headers.set('authorization', `Bearer ${ask.token}`)
      const init: RequestInit = { method, headers }
      if (ask.json !== undefined) {
        headers.set('content-type', 'application/json')
        init.body = JSON.stringify(ask.json)
      } else if (ask.body !== undefined) {
        init.body = ask.body as RequestInit['body']
        // A stream is read while the answer is being sent.
        if (
          typeof ask.body === 'object' &&
          ask.body !== null &&
          'getReader' in ask.body &&
          typeof ask.body.getReader === 'function'
        )
          Object.assign(init, { duplex: 'half' })
      }
      return Promise.resolve(surface.request(path, init))
    }

    const close = async (): Promise<void> => {
      node?.stop()
      await platform?.close().catch(() => undefined)
      await drop().catch(() => undefined)
      await store.close().catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    }

    return {
      platform,
      store,
      storeKind,
      node,
      host,
      domain,
      moves,
      failures,
      account: async (handle, kind = 'human') => {
        const kept = accountsOf.get(handle)
        if (kept) return kept
        const made = await accounts.localAccount({
          im_node_id: identity.node_id,
          handle,
          display_name: handle,
          kind,
        })
        // Whoever was made is an actor of the node by the next time anyone asks.
        await node!.refresh()
        accountsOf.set(handle, made)
        return made
      },
      token: (account) => localJwt.issueAccessToken(account).then((issued) => issued.access_token),
      run: (who, target, action, input) =>
        platform!.actions
          .run(platform!.scope, actorAgain(who), { target, action, input })
          .then(objectOf),
      openSpace: async (owner, name) => {
        const space = await node!.openSpace(actorOf(owner), { name })
        await platform!.actions.run(platform!.scope, actorOf(owner), {
          target: `space:${space.space_id}`,
          action: 'space.enable_platform',
        })
        return space
      },
      fetch,
      call: async (method, path, init) => read(await fetch(method, path, init)),
      leftBehind: () => filesUnder(moves).catch(() => []),
      listen: () =>
        new Promise<Listening>((resolve, reject) => {
          const server: Server = createServer(getRequestListener(surface.fetch))
          server.on('error', reject)
          const detach = platform!.host.attach(server)
          server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo
            resolve({
              url: `http://127.0.0.1:${port}`,
              port,
              // The channels' connections are the channels' to end: the server does not wait for one.
              close: () =>
                new Promise<void>((done) => {
                  detach()
                  server.closeAllConnections()
                  server.close(() => done())
                }),
            })
          })
        }),
      close,
    }
  } catch (thrown) {
    await drop().catch(() => undefined)
    node?.stop()
    await platform?.close().catch(() => undefined)
    await store.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
    throw thrown
  }
}

/** What a refusal says — its code and its details — or that there was none. */
export const refusalOf = async (work: () => Promise<unknown>): Promise<unknown> => {
  try {
    await work()
    return 'allowed'
  } catch (thrown) {
    return thrown
  }
}

/** The body of an answer, as an object. */
export const recordOf = (value: unknown): Record<string, unknown> => objectOf(value)
