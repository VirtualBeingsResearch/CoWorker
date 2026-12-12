/**
 * The collaboration platform on this device, inside the DSH Host (TC-HOST-03).
 *
 * The platform answers on a loopback address of its own — `127.0.0.1`, at a
 * port drawn at random — and nowhere else:
 *
 *   `/platform/v1/*`              the API, the same one the standalone server answers
 *   `/ws/collab`, `/ws/events`    the two channels
 *
 * What is tied together here, because it is what makes this a host and not a
 * library:
 *
 *  - the Spaces are the node's, read from `HumanRooms` and from nowhere else.
 *    A peer's frame — verified by `im-proto`, arrived through `/a2a` — that
 *    changes a Space reaches the editors and the event stream at once, and a
 *    Tag that is gone is forgotten by what held it;
 *  - the person at the device is an account, `@<handle>@<node>.local`, the
 *    same one on every start; the node's `default` actor is that account;
 *  - there is no provider and no sign-in page. The DSH client asks its host
 *    for a session token over the owner's own channel, and is, from there,
 *    that account to the platform.
 *
 * The address is a secret to everyone but that client. Any page in a browser
 * on this machine could try the port, so every request and every handshake is
 * asked three things before anything else is read of it (TC-SEC-02), by the
 * platform's own loopback guard: that it is for this address, that it comes
 * from a page the client was served from — or from no page — and that it
 * carries a token nobody else could have: a session token the host handed its
 * client, or an access token the node's own authority signed for the account
 * of a partner paired with it, such as the CoWorker on this machine. A request
 * that fails any of them is answered `403` and nothing else.
 */
import { mkdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import path from 'node:path'
import type { RoomService } from '@virtualbeings/im-proto/node'
import {
  accountHandle,
  AccountService,
  createSpaceLifecycleHub,
  LOCAL_TOKEN_AUDIENCE,
  localIssuer,
  type AccountRecord,
  type PlatformStore,
  type SpaceLifecycleHub,
  type SpaceNaming,
} from '@coworker/platform-core'
import {
  bearerOf,
  chatOf,
  desktopHost,
  firstHeader,
  fromOwnClient,
  followSpaceLifecycle,
  headOf,
  isOrigin,
  LocalActors,
  migrationHostOf,
  nodeSpaces,
  openPlatform,
  PLATFORM_PROTOCOL,
  platformRequestListener,
  refuseUpgrade,
  SESSION_TOKEN_TTL_MS,
  SessionTokens,
  sessionVerifier,
  tokenOfProtocols,
  type NodeSpaces,
  type Platform,
} from '@coworker/platform-core/local'
import { openSqliteStore } from '@coworker/platform-storage-sqlite'
import { HUMAN_ACTOR } from './im/identity.js'

/**
 * What the platform needs of the node it is on, and nothing more of it. The
 * `HumanImRuntime` gives it; anything else that keeps rooms may.
 */
export interface PlatformNode {
  node_id: string
  /** What the person at the device is called. */
  name: string
  /** The rooms the node hosts, which are its Spaces. */
  rooms: () => RoomService
  /** A key for something of the node's own to seal with. Drawn from the node's signing key, which itself is never given out. */
  secret(label: string): Uint8Array
}

/** The platform's sealing key: a key only this node could have made, and the same on every start. */
export const platformSealingKey = (node: PlatformNode): Uint8Array => node.secret('sealing')

/**
 * What a host opens before its node starts, so that the node is told of the
 * platform from its first moment: who may act on it for the platform, and
 * every change `im-proto` reports to a Space.
 */
export interface PlatformOpening {
  readonly actors: LocalActors
  readonly lifecycle: SpaceLifecycleHub
}

export const platformOpening = (): PlatformOpening => ({
  actors: new LocalActors(),
  lifecycle: createSpaceLifecycleHub(),
})

/** For the node's `RoomService`, when it is started: the platform's actors beside the person's, and the platform's ear. */
export const platformHooksOf = (opening: PlatformOpening) => ({
  actors: opening.actors.list,
  lifecycle: opening.lifecycle.hooks,
})

/** What the DSH client is told when it asks for the platform: where, as whom, and with what. */
export interface PlatformSession {
  /** Where the platform answers: `http://127.0.0.1:<port>`. */
  url: string
  /** Presented as `Authorization: Bearer <session_token>`, or named in a WebSocket handshake's subprotocols. */
  session_token: string
  /** How long the token lives, in seconds. */
  expires_in: number
  /** The subprotocol to offer beside `bearer.<session_token>` in a WebSocket handshake. */
  protocol: typeof PLATFORM_PROTOCOL
  /** Who the client is to the platform: the person at the device. */
  account: {
    account_id: string
    handle: string
    display_name: string
    /** `@<handle>@<node>.local`: an address that names nobody on any other device. */
    address: string
    kind: 'human' | 'agent'
  }
}

type Upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void

/**
 * Stands between the server and the platform's two channels: a handshake
 * reaches them only once the guard has let it, so a refused one is answered
 * by the guard alone and the channels never see it.
 */
class AdmittedUpgrades {
  private readonly listeners = new Set<Upgrade>()

  /** What the channels attach to, in place of the server. */
  readonly at = {
    on: (_event: 'upgrade', listener: Upgrade): void => {
      this.listeners.add(listener)
    },
    off: (_event: 'upgrade', listener: Upgrade): void => {
      this.listeners.delete(listener)
    },
  }

  forward(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    for (const listener of this.listeners) listener(request, socket, head)
  }
}

/**
 * The addresses of the pages the DSH client is served from, as the owner's
 * own page asked from them. It is served from another address than the
 * platform's, and that address is not fixed.
 */
class ClientPages {
  private readonly origins = new Set<string>()

  get addresses(): ReadonlySet<string> {
    return this.origins
  }

  has(origin: string | undefined): boolean {
    return origin !== undefined && this.origins.has(origin)
  }

  allow(origin: string): boolean {
    if (!isOrigin(origin)) return false
    // An address remembered from an earlier run of the client is of no use once it is gone.
    if (!this.origins.has(origin) && this.origins.size >= 8) this.origins.clear()
    this.origins.add(origin)
    return true
  }
}

const LOOPBACK = '127.0.0.1'
const CORS_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
const CORS_HEADERS = 'authorization, content-type, x-request-id'

const listen = (server: Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: LOOPBACK, port: 0, exclusive: true }, () => {
      server.off('error', reject)
      resolve((server.address() as AddressInfo).port)
    })
  })

/** `403`, and one word that helps nobody. */
const REFUSED = JSON.stringify({ error: { code: 'forbidden', message: 'forbidden', details: {} } })
const refuse = (response: ServerResponse): void => {
  response.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(REFUSED)),
    'cache-control': 'no-store',
    connection: 'close',
  })
  response.end(REFUSED)
}

export interface LocalPlatformOptions {
  node: PlatformNode
  opening: PlatformOpening
  /** Where the platform keeps what it keeps: `<directory>/platform.db`, and its files beside it. */
  directory: string
  onError?: (error: unknown) => void
}

export class LocalPlatformHost {
  private closing?: Promise<void>

  private constructor(
    readonly platform: Platform,
    readonly spaces: NodeSpaces,
    /** The account of the person at the device. */
    readonly account: AccountRecord,
    /** Where the platform answers: `http://127.0.0.1:<port>`. */
    readonly url: string,
    private readonly sessions: SessionTokens,
    private readonly pages: ClientPages,
    private readonly store: PlatformStore,
    private readonly server: Server,
    private readonly detach: () => void,
    private readonly unfollow: () => void,
  ) {}

  static async open(options: LocalPlatformOptions): Promise<LocalPlatformHost> {
    const { node, opening } = options
    const nodeId = node.node_id
    const onError = (error: unknown): void => options.onError?.(error)
    await mkdir(options.directory, { recursive: true, mode: 0o700 })
    const store = await openSqliteStore({
      path: path.join(options.directory, 'platform.db'),
      blobDir: path.join(options.directory, 'blobs'),
    })
    let spaces: NodeSpaces | undefined
    let platform: Platform | undefined
    let unfollow: (() => void) | undefined
    let server: Server | undefined
    let detach: (() => void) | undefined
    // Closes what was opened, in the order it was opened, so that a host that did not start holds nothing.
    const abandon = async (): Promise<void> => {
      detach?.()
      if (server) {
        server.closeAllConnections()
        await new Promise<void>((done) => server!.close(() => done()))
      }
      unfollow?.()
      spaces?.stop()
      await platform?.close().catch(() => undefined)
      await store.close().catch(() => undefined)
    }
    try {
      const accounts = new AccountService(store.repos.accounts)
      const account = await accounts.sovereignAccount({
        im_node_id: nodeId,
        display_name: node.name,
      })
      // The node has always called the person at the device `default`; to the platform that is their account.
      const naming: SpaceNaming = {
        node_id: nodeId,
        accountOf: (actor) => (actor === HUMAN_ACTOR ? account.account_id : actor),
        actorOf: (accountId) => (accountId === account.account_id ? HUMAN_ACTOR : accountId),
      }
      opening.actors.readWith(async () =>
        (await accounts.listAccountIds(nodeId)).filter((id) => id !== account.account_id),
      )
      spaces = nodeSpaces(
        { rooms: node.rooms(), node_id: nodeId, naming },
        accounts,
        opening.lifecycle,
        { actors: opening.actors, onError },
      )
      await spaces.refresh()

      // No provider here: a session token is the client's bearer, and is answered as this account.
      const sessions = new SessionTokens()
      const pages = new ClientPages()
      const opened = await openPlatform({
        store,
        spaces: spaces.spaces,
        capabilities: desktopHost({}),
        hostDomain: `${nodeId}.local`,
        sealingKey: platformSealingKey(node),
        im_node_id: nodeId,
        verifiers: [
          sessionVerifier(sessions, {
            issuer: localIssuer(nodeId),
            audience: LOCAL_TOKEN_AUDIENCE,
          }),
        ],
        openSpace: spaces.openSpace,
        governSpace: spaces.governSpace,
        listSpaces: spaces.listSpaces,
        // What was said in the node's chats is the node's own: read from its rooms as the account
        // asking sees a chat, and said to them as that account.
        mount: { im: chatOf({ rooms: node.rooms, node_id: nodeId, naming, accounts }) },
        // A Space moves from this device, and to it. A bundle is kept under the platform's directory while it is read
        // or written; the device has no public address, so a receipt names it by its node alone.
        migration: {
          stageDir: path.join(options.directory, 'moves'),
          ...migrationHostOf({ rooms: node.rooms(), node_id: nodeId, naming }, spaces),
        },
        ready: async () => {
          await store.db.get('SELECT 1')
          node.rooms()
        },
        onError,
      })
      platform = opened
      unfollow = followSpaceLifecycle(opened, opening.lifecycle)

      // The port is known once the server listens; until then nothing is for this address, and nothing can arrive.
      let host = ''
      const own = (request: IncomingMessage): boolean =>
        fromOwnClient(headOf(request), {
          origins: () => pages.addresses,
          hosts: () => new Set([host]),
        })
      const tokenOf = (request: IncomingMessage, place: 'http' | 'ws'): string | undefined =>
        place === 'http'
          ? bearerOf(request.headers.authorization)
          : tokenOfProtocols(request.headers['sec-websocket-protocol'])
      /**
       * Whether the node's own authority signed a token. It says yes only to
       * one it signed, for an account of this node, that has not run out; a
       * token of any other node's authority is refused as a token nobody signed.
       */
      const signed = async (token: string): Promise<boolean> =>
        (await opened.localJwt?.verifyAccessToken(token).then(
          () => true,
          () => false,
        )) ?? false
      const admitted = async (request: IncomingMessage, place: 'http' | 'ws'): Promise<boolean> => {
        try {
          // Where it says it comes from is asked of every request alike, whatever it carries.
          if (!own(request)) return false
          const token = tokenOf(request, place)
          return token !== undefined && (sessions.admits(token) || (await signed(token)))
        } catch {
          // A question that could not be answered lets nobody in, and leaves nobody waiting.
          return false
        }
      }

      const listener = platformRequestListener(opened.app)
      const upgrades = new AdmittedUpgrades()
      server = createServer({ maxHeaderSize: 16_384, headersTimeout: 10_000 })
      server.on('request', (request, response) => {
        // The client's page may read the answer; no other page may, not even by a header.
        const origin = firstHeader(request.headers.origin)
        if (origin && pages.has(origin)) {
          response.setHeader('access-control-allow-origin', origin)
          response.setHeader('vary', 'Origin')
          response.setHeader('access-control-allow-methods', CORS_METHODS)
          response.setHeader('access-control-allow-headers', CORS_HEADERS)
          response.setHeader(
            'access-control-expose-headers',
            'x-request-id, etag, x-space-bundle-sha256',
          )
          response.setHeader('access-control-max-age', '600')
        }
        // What a browser asks before it sends a request with a token in it carries no token itself.
        if (
          request.method === 'OPTIONS' &&
          firstHeader(request.headers['access-control-request-method'])
        ) {
          if (!own(request)) return refuse(response)
          response.writeHead(204, { 'content-length': '0' })
          response.end()
          return
        }
        void admitted(request, 'http').then((letIn) => {
          if (!letIn) return refuse(response)
          listener(request, response)
        })
      })
      // The guard's ear is the only one on the server: a handshake it refuses never reaches a channel.
      server.on('upgrade', (request, socket, head) => {
        void admitted(request, 'ws').then((letIn) => {
          if (letIn) upgrades.forward(request, socket, head)
          else refuseUpgrade(socket)
        })
      })
      detach = opened.host.attach(upgrades.at as unknown as Server)
      host = `${LOOPBACK}:${await listen(server)}`
      return new LocalPlatformHost(
        opened,
        spaces,
        account,
        `http://${host}`,
        sessions,
        pages,
        store,
        server,
        detach,
        unfollow,
      )
    } catch (error) {
      await abandon()
      throw error
    }
  }

  /**
   * For the DSH client, served from `origin`: the address, a token to present,
   * and who it is there. Every call issues a new token; the ones the client
   * asked for before stay alive until they expire, or until the host closes.
   */
  session(origin: string | null | undefined): PlatformSession {
    if (origin && !this.pages.allow(origin)) throw new Error('platform_origin_invalid')
    return {
      url: this.url,
      session_token: this.sessions.issue(this.account).token,
      expires_in: SESSION_TOKEN_TTL_MS / 1000,
      protocol: PLATFORM_PROTOCOL,
      account: {
        account_id: this.account.account_id,
        handle: this.account.handle,
        display_name: this.account.display_name,
        address: accountHandle(this.account),
        kind: this.account.kind,
      },
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.stop())
  }

  private async stop(): Promise<void> {
    // Nobody is let in with a token asked for before, whatever is still listening.
    this.sessions.clear()
    this.detach()
    this.server.closeAllConnections()
    await new Promise<void>((done) => this.server.close(() => done()))
    this.unfollow()
    this.spaces.stop()
    await this.platform.close().catch(() => undefined)
    await this.store.close().catch(() => undefined)
  }
}
