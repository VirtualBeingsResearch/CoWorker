/**
 * The platform on a real store, opened the way a desktop host opens it, for
 * the tests of the HTTP surface, the actions and the two channels.
 *
 * The Space is the one the kernel's own harness has — an owner, an admin,
 * members, an outsider — and, as a Space has, two chats among its children
 * (see `modules/harness.ts`). The host here has a local authority, so a test
 * is handed the tokens a desktop client would be handed.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Hono, type MiddlewareHandler } from 'hono'
import { getRequestListener } from '@hono/node-server'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import type { AccountRecord, ActorContext } from '../../src/account.js'
import type { SafeOutboundPolicy } from '../../src/auth/oauth-client.js'
import { deriveSealingKey } from '../../src/auth/keyRing.js'
import {
  desktopHost,
  headOf,
  openPlatform,
  type HostCapabilities,
  type Platform,
  type RequestHead,
  type SpaceGovernor,
  type SpaceOpener,
} from '../../src/host/index.js'
import type { ImMessage } from '../../src/im/index.js'
import type { MountOptions } from '../../src/modules/index.js'
import type { PlatformStore } from '../../src/storage/index.js'
import type { SpaceSnapshot } from '../../src/permission/index.js'
import {
  ADMIN,
  AGENT,
  AGENT2,
  NODE,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
} from '../kernel/harness.js'
import { CORE_ROOM, firstSpace, GENERAL } from '../modules/harness.js'

export { ADMIN, AGENT, AGENT2, CORE_ROOM, GENERAL, NODE, NICK, OTHER, OUTSIDER, SPACE, actor }

const SEALING = deriveSealingKey('platform-host-test-sealing-secret-0123456789abcdef')

/** JSON as a test reads it: a record whose fields are read one by one. */
export type Json = Record<string, unknown>

/** What a host answered: the status, the headers, and the body — JSON when it was JSON. */
export interface Answer {
  status: number
  body: unknown
  headers: Headers
}

export interface Listening {
  url: string
  port: number
  /** The server itself, for a test that adds a listener of its own to it. */
  server: Server
  close(): Promise<void>
}

export interface HostHarness {
  platform: Platform
  store: PlatformStore
  /** The Space as the permission model reads it. A test changes it in place. */
  space: SpaceSnapshot
  /** Spaces opened on the host besides the first. */
  opened: Map<string, SpaceSnapshot>
  /** Every failure the platform did not raise itself, and every listener that failed. */
  failures: unknown[]
  /** What was said in each chat, as the host keeps it. A test writes to it. */
  chat: Map<string, ImMessage[]>
  /** A token for an account, as the desktop host hands its client one. */
  token(account: AccountRecord, scope?: string): Promise<string>
  /** The owner turns the rest of the platform on for the Space, as a Space starts. */
  enable(): Promise<Answer>
  /** Sends a request to the surface under `/platform`, without a server. */
  fetch(
    method: string,
    path: string,
    options?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ): Promise<Response>
  /** The same, read as JSON. */
  call(
    method: string,
    path: string,
    options?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ): Promise<Answer>
  /**
   * Starts a real server: the surface under `/platform`, and both channels on
   * upgrade. A `guard` is put in front of the surface, as a desktop host does.
   */
  listen(options?: { guard?: MiddlewareHandler }): Promise<Listening>
  close(): Promise<void>
}

export interface HostHarnessOptions {
  capabilities?: Partial<HostCapabilities>
  /** Says whether the host is ready. A test makes it fail to see the health check say so. */
  ready?: () => Promise<void>
  corsOrigins?: readonly string[]
  /** The host's own check of a handshake, read from where the request says it comes from. */
  mayUpgrade?: (head: RequestHead) => boolean
  /** `false` for a host that keeps no plain words of its chats. */
  chatHistory?: boolean
  /** `false` for a host that lets nothing be said in a chat through it. */
  chatWrite?: boolean
  /** The modules, as a host mounts them. */
  mount?: MountOptions
  /** What the host answers when asked for its Spaces. */
  listSpaces?: () => Promise<readonly SpaceSnapshot[]>
  /**
   * Spaces the host has besides the first. A test adds to it as the host
   * opens them, and the host then reads them everywhere.
   */
  opened?: Map<string, SpaceSnapshot>
  /** Opens a Space on the host for an account whose platform it is. */
  openSpace?: SpaceOpener['open']
  /** Carries out an action of `im-proto`'s on a Space, as the account that asked. */
  governSpace?: SpaceGovernor['act']
  /** Where an outside provider may be reached. A test names its fixture by name. */
  outbound?: SafeOutboundPolicy
}

/** The host's answer: the status, and the body as JSON when it was JSON. */
export async function read(response: Response): Promise<Answer> {
  const text = await response.text()
  let body: unknown
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, body, headers: response.headers }
}

/** Reads a value as an object, or fails the test saying so. */
export function recordOf(value: unknown): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('not an object')
  return value as Json
}

/** Reads a value as a list of objects. */
export function listOf(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error('not a list')
  return value.map(recordOf)
}

/** The field of an object, or `undefined`. */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Json)[key] : undefined
}

export async function openHost(options: HostHarnessOptions = {}): Promise<HostHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-host-'))
  const store = await openSqliteStore({
    path: path.join(dir, 'platform.db'),
    blobDir: path.join(dir, 'blobs'),
  })
  for (const account of [NICK, ADMIN, OTHER, AGENT, AGENT2, OUTSIDER])
    await store.repos.accounts.putAccount(account)
  const space = firstSpace()
  // Spaces opened as the test goes, read by the host as the first one is.
  const opened = options.opened ?? new Map<string, SpaceSnapshot>()
  const failures: unknown[] = []
  const chat = new Map<string, ImMessage[]>()
  const platform = await openPlatform({
    store,
    spaces: {
      space: (spaceId) => Promise.resolve(spaceId === SPACE ? space : opened.get(spaceId)),
    },
    capabilities: {
      ...desktopHost({}),
      public_webhooks: true,
      external_login: true,
      ...options.capabilities,
    },
    hostDomain: `${NODE}.local`,
    sealingKey: SEALING,
    im_node_id: NODE,
    listSpaces: options.listSpaces ?? (async () => [space, ...opened.values()]),
    ...(options.openSpace ? { openSpace: options.openSpace } : {}),
    ...(options.governSpace ? { governSpace: options.governSpace } : {}),
    // The host keeps the history of a chat, and tells it as it is kept; what is said through the platform it keeps too.
    mount:
      options.chatHistory === false
        ? options.mount
        : {
            ...options.mount,
            im: {
              ...options.mount?.im,
              history: async (_spaceId, roomId, { since_seq, limit }) => {
                // What was taken back is not kept, and still stands in the chat.
                const kept = chat.get(roomId) ?? []
                const all = kept.filter(({ recalled_at }) => !recalled_at)
                // As a host that keeps rooms answers: the newest of a chat asked of from the start, and
                // the first of what came after a message.
                const after =
                  since_seq === null ? all.slice(-limit) : all.filter(({ seq }) => seq > since_seq)
                return {
                  messages: structuredClone(after.slice(0, limit)),
                  latest_seq: kept.at(-1)?.seq ?? null,
                }
              },
              ...(options.mount?.im?.send || options.chatWrite === false
                ? {}
                : {
                    send: async (
                      _spaceId: string,
                      roomId: string,
                      who: ActorContext,
                      { text }: { text: string },
                    ): Promise<ImMessage> => {
                      const all = chat.get(roomId) ?? []
                      const message: ImMessage = {
                        seq: (all.at(-1)?.seq ?? 0) + 1,
                        at: new Date().toISOString(),
                        actor_id: who.account_id,
                        text,
                      }
                      all.push(message)
                      chat.set(roomId, all)
                      return message
                    },
                  }),
            },
          },
    ...(options.corsOrigins ? { corsOrigins: options.corsOrigins } : {}),
    ...(options.outbound ? { outbound: options.outbound } : {}),
    ...(options.ready ? { ready: options.ready } : {}),
    ...(options.mayUpgrade
      ? { mayUpgrade: (request) => options.mayUpgrade!(headOf(request)) }
      : {}),
    onError: (error) => void failures.push(error),
  })
  const surface = new Hono().route('/platform', platform.app)
  const localJwt = platform.localJwt!

  const fetch = (
    method: string,
    path: string,
    init: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers)
    if (init.token) headers.set('authorization', `Bearer ${init.token}`)
    const json =
      init.body !== undefined && typeof init.body !== 'string' && !(init.body instanceof Uint8Array)
    if (json) headers.set('content-type', 'application/json')
    return Promise.resolve(
      surface.request(path, {
        method,
        headers,
        ...(init.body === undefined
          ? {}
          : { body: json ? JSON.stringify(init.body) : (init.body as string) }),
      }),
    )
  }

  const call = async (
    method: string,
    path: string,
    init: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Answer> => read(await fetch(method, path, init))

  return {
    platform,
    store,
    space,
    opened,
    failures,
    chat,
    token: (account, scope) =>
      localJwt
        .issueAccessToken(account, scope ? { scope } : {})
        .then((issued) => issued.access_token),
    enable: async () =>
      call('POST', `/platform/v1/spaces/${SPACE}/enable-platform`, {
        token: (await localJwt.issueAccessToken(NICK)).access_token,
      }),
    fetch,
    call,
    listen: ({ guard } = {}) =>
      new Promise<Listening>((resolve, reject) => {
        const guarded = guard
          ? new Hono().use('/platform/*', guard).route('/platform', platform.app)
          : surface
        const server: Server = createServer(getRequestListener(guarded.fetch))
        server.on('error', reject)
        const detach = platform.host.attach(server)
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address() as AddressInfo
          resolve({
            url: `http://127.0.0.1:${port}`,
            port,
            server,
            close: () =>
              new Promise<void>((done) => {
                // The channels' connections are the channels' to end: the server does not wait for one.
                detach()
                server.closeAllConnections()
                server.close(() => done())
              }),
          })
        })
      }),
    close: async () => {
      await platform.close()
      await store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
