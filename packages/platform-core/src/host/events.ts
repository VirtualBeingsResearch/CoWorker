/**
 * `/ws/events`, the one push channel of a platform host.
 *
 * The sidebar tree, a board being dragged, the unread badge and the progress
 * of work are all told of by the same channel: one frame for everything that
 * is written anywhere, in one shape.
 *
 * A browser cannot put a header on a WebSocket, so the token is not in the
 * handshake and never in the URL. The first frame a client sends says who it
 * is; until then it is told nothing. From then on it subscribes to Spaces it
 * is in, and is sent what is written in them — only what it may see, decided
 * again for every frame, so that an account loses sight of an object before
 * the change that took it away has returned.
 *
 * `seq` counts up from 1 on each connection. A client that sees a gap knows
 * it missed a frame while it was away, and reads again.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ActorContext } from '../account.js'
import { isPlatformError, PlatformError } from '../errors.js'
import { PLATFORM_EVENT } from '../events.js'
import {
  parseWsEventCommand,
  WS_EVENT_MAX_FRAME_BYTES,
  type PlatformEventFrame,
  type WsEventCommand,
  type WsEventReply,
} from '../events.js'
import type { DomainEventEnvelope } from '../kernel/events.js'
import type { InboxChange, UnreadCounts } from '../kernel/inbox.js'
import type { ObjectAccess } from '../kernel/modules.js'
import { findSpaceMember, spaceMoved, type SpaceMoving } from '../permission/index.js'
import type { SpaceReader } from '../permission/spaceSource.js'
import { parseCanonicalUri } from '../uri.js'
import { WebSocket, WebSocketServer } from 'ws'

export const EVENTS_PATH = '/ws/events'

/** How long a connection has to say who it is before it is closed. */
export const EVENTS_AUTH_TIMEOUT_MS = 10_000
/** A connection that has not taken this much off the wire is let go of, so one slow client holds nobody back. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024

/** Why the server closed a connection. The codes are the WebSocket range for an application's own. */
const CLOSED = {
  unauthorized: { code: 4401, reason: 'Unauthorized' },
  malformed: { code: 4400, reason: 'Bad request' },
} as const

export interface EventSocketOptions {
  /** Says who a token is for. A token that is nobody's is refused. */
  authenticate(token: string): Promise<ActorContext>
  spaces: SpaceReader
  /** What an account may see, asked again for every frame. */
  access: Pick<ObjectAccess, 'can'>
  /** The unread notices of an account, counted, to go with the news that they changed. */
  unread?(accountId: string): Promise<UnreadCounts>
  /** Asked of each handshake before it is answered. `false` cuts the socket. */
  mayUpgrade?(request: IncomingMessage): boolean
  onError?: (error: unknown) => void
}

interface Client {
  readonly socket: WebSocket
  /** Set once the client has said who it is. */
  actor?: ActorContext
  readonly subscribed: Set<string>
  seq: number
  authTimer?: NodeJS.Timeout
}

/**
 * What a client is told of the channel itself, beside the events. The last
 * says that a Space it follows stopped or started being written to here, or
 * is here no longer — and then where it went, when that is known.
 */
export type EventsNotice =
  | { type: 'ready'; account_id: string }
  | { type: 'revoked'; space_ids: string[] }
  | {
      type: 'migration'
      space_ids: string[]
      state: 'here' | 'leaving' | 'gone'
      moved?: Pick<Extract<SpaceMoving, { state: 'gone' }>, 'to' | 'from' | 'moved_at'>
    }

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const pathname = (request: IncomingMessage): string | null => {
  try {
    return new URL(request.url ?? '/', 'http://localhost').pathname
  } catch {
    return null
  }
}

/** Reads the first frame a client sends: its token, and nothing else of it. */
export function parseEventsAuth(raw: string | Uint8Array): string {
  const bytes = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength
  if (bytes > WS_EVENT_MAX_FRAME_BYTES) throw new PlatformError('payload_too_large')
  let value: unknown
  try {
    value = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
  } catch {
    throw PlatformError.invalid('frame', 'not_json')
  }
  if (!record(value) || value['type'] !== 'auth' || typeof value['token'] !== 'string')
    throw PlatformError.invalid('frame', 'not_an_auth_frame')
  return value['token']
}

export class EventSocket {
  private readonly server = new WebSocketServer({
    noServer: true,
    maxPayload: WS_EVENT_MAX_FRAME_BYTES,
  })
  private readonly clients = new Set<Client>()
  /** Frames go out one at a time, in the order they were told of. */
  private sending: Promise<void> = Promise.resolve()

  constructor(private readonly options: EventSocketOptions) {}

  /** Answers connections on a shared HTTP server. Returns what stops it. */
  attach(httpServer: HttpServer): () => void {
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      // Anything else on this port is someone else's to answer.
      if (pathname(request) !== EVENTS_PATH) return
      if (this.options.mayUpgrade && !this.options.mayUpgrade(request)) return void socket.destroy()
      this.server.handleUpgrade(request, socket, head, (ws) => this.opened(ws))
    }
    httpServer.on('upgrade', upgrade)
    return () => {
      httpServer.off('upgrade', upgrade)
      this.close()
    }
  }

  private opened(socket: WebSocket): void {
    const client: Client = { socket, subscribed: new Set(), seq: 0 }
    this.clients.add(client)
    // Until the client says who it is, it has this long.
    client.authTimer = setTimeout(() => {
      if (!client.actor) this.shut(client, CLOSED.unauthorized)
    }, EVENTS_AUTH_TIMEOUT_MS)
    client.authTimer.unref?.()
    // Frames are read one at a time, in the order they came. A client may say
    // who it is and what it follows in one breath — a page's does — and the
    // second must not be read as though it were the first, before the first
    // has been answered.
    let reading: Promise<void> = Promise.resolve()
    socket.on('message', (raw: Buffer, isBinary: boolean) => {
      if (isBinary) return this.shut(client, CLOSED.malformed)
      reading = reading
        .then(() => this.received(client, raw))
        .catch((error: unknown) => {
          this.options.onError?.(error)
          this.shut(client, CLOSED.malformed)
        })
    })
    socket.on('close', () => {
      clearTimeout(client.authTimer)
      this.clients.delete(client)
    })
    // A connection that failed is closed by `ws`; there is nothing of anyone's to report in it.
    socket.on('error', () => {})
  }

  /** Reads one frame a client sent. The first has to say who the client is. */
  private async received(client: Client, raw: Buffer): Promise<void> {
    if (!client.actor) {
      let token: string
      let actor: ActorContext
      try {
        token = parseEventsAuth(raw)
        // Every refusal says the same thing: a token that is nobody's closes the connection.
        actor = await this.options.authenticate(token)
      } catch {
        return this.shut(client, CLOSED.unauthorized)
      }
      clearTimeout(client.authTimer)
      client.actor = actor
      return this.reply(client, { type: 'ready', account_id: actor.account_id })
    }
    let command: WsEventCommand
    try {
      command = parseWsEventCommand(raw)
    } catch (error) {
      // A command that cannot be read is answered, and the connection stays.
      return this.refused(client, error)
    }
    if (command.type === 'ping') return this.reply(client, { type: 'pong' })
    if (command.type === 'unsubscribe') {
      for (const id of command.space_ids) client.subscribed.delete(id)
      return this.reply(client, { type: 'unsubscribed', space_ids: command.space_ids })
    }
    // An account may follow only the Spaces it is in. One it may not is refused like one that is not here.
    const accepted: string[] = []
    const refused: string[] = []
    const moved: string[] = []
    let where: Extract<SpaceMoving, { state: 'gone' }> | undefined
    for (const spaceId of command.space_ids) {
      const space = await this.options.spaces.space(spaceId)
      const moving = space?.moving
      const gone = moving?.state === 'gone' ? moving : undefined
      if (gone && (await this.isIn(client.actor, spaceId))) {
        // A Space that has moved is not followed here any more: whoever is in it is told where it went.
        moved.push(spaceId)
        where = gone
      } else if (await this.isIn(client.actor, spaceId)) accepted.push(spaceId)
      else refused.push(spaceId)
    }
    for (const id of accepted) client.subscribed.add(id)
    if (accepted.length) this.reply(client, { type: 'subscribed', space_ids: accepted })
    if (refused.length)
      this.reply(client, {
        type: 'error',
        error: { code: 'permission_denied', message: 'permission_denied' },
        space_ids: refused,
      })
    if (moved.length && where) {
      const { details } = spaceMoved(moved[0]!, where)
      this.reply(client, {
        type: 'error',
        error: { code: 'space_host_mismatch', message: 'space_host_mismatch', details },
        space_ids: moved,
      })
    }
  }

  private async isIn(actor: ActorContext, spaceId: string): Promise<boolean> {
    const space = await this.options.spaces.space(spaceId)
    return !!space && !space.deleted && !!findSpaceMember(space, actor)
  }

  private shut(client: Client, why: { code: number; reason: string }): void {
    clearTimeout(client.authTimer)
    if (client.socket.readyState === WebSocket.OPEN) client.socket.close(why.code, why.reason)
    else client.socket.terminate()
  }

  /** Says a command was refused, in the platform's own code for it. */
  private refused(client: Client, error: unknown): void {
    const code = isPlatformError(error) ? error.code : 'invalid_params'
    this.reply(client, { type: 'error', error: { code, message: code } })
  }

  private reply(client: Client, message: WsEventReply | EventsNotice): void {
    if (client.socket.readyState !== WebSocket.OPEN) return
    if (client.socket.bufferedAmount > MAX_BUFFERED_BYTES) return client.socket.terminate()
    client.socket.send(JSON.stringify(message))
  }

  /** Sends one event frame to a client, numbered after everything it was sent before. */
  private push(client: Client, frame: Omit<PlatformEventFrame, 'seq'>): void {
    if (client.socket.readyState !== WebSocket.OPEN) return
    if (client.socket.bufferedAmount > MAX_BUFFERED_BYTES) return client.socket.terminate()
    client.seq += 1
    client.socket.send(JSON.stringify({ seq: client.seq, ...frame } satisfies PlatformEventFrame))
  }

  /**
   * Tells the clients of one write, in the order it was told of. A client is
   * told only of what it may see, and a frame it may not see is not sent at
   * all — not even that there was one.
   */
  publish(event: DomainEventEnvelope): Promise<void> {
    return this.enqueue(async () => {
      for (const client of [...this.clients]) {
        if (!client.actor || !client.subscribed.has(event.space_id)) continue
        // Asked again for every frame: what the account may see may have changed since the last one.
        const parsed = parseCanonicalUri(event.object_uri)
        const seen =
          parsed?.kind === 'space'
            ? await this.isIn(client.actor, event.space_id)
            : await this.options.access
                .can(client.actor, event.object_uri, 'view')
                .catch(() => false)
        if (!seen) continue
        this.push(client, {
          space_id: event.space_id,
          event_type: event.event_type,
          object_uri: event.object_uri,
          actor_id: event.actor_id,
          payload: { ...event.payload },
          occurred_at: event.occurred_at,
        })
      }
    })
  }

  /** Tells an account's connections that its notices changed, wherever each of them is. */
  inboxChanged(change: InboxChange): Promise<void> {
    return this.enqueue(async () => {
      const unread = await this.options.unread?.(change.recipient_id).catch(() => undefined)
      for (const client of [...this.clients]) {
        if (client.actor?.account_id !== change.recipient_id) continue
        this.push(client, {
          // A notice belongs to the account and to no one Space, so this names none.
          space_id: '',
          event_type: PLATFORM_EVENT.INBOX_UPDATED,
          object_uri: '',
          actor_id: change.recipient_id,
          payload: {
            inbox_ids: change.inbox_ids === undefined ? null : [...change.inbox_ids],
            read: change.read,
            unread: unread ?? null,
          },
          occurred_at: new Date().toISOString(),
        })
      }
    })
  }

  /** Runs pushes one after another, so that each client is told in the order things happened. */
  private enqueue(work: () => Promise<void>): Promise<void> {
    this.sending = this.sending
      .then(work)
      .catch((error: unknown) => {
        this.options.onError?.(error)
      })
      .then(() => undefined)
    return this.sending
  }

  /**
   * Looks again at every connection that follows one Space, and takes the
   * Space away from whoever is no longer in it. Called as `im-proto` reports
   * that a member was removed.
   */
  async recheck(spaceId: string): Promise<void> {
    for (const client of [...this.clients]) {
      if (!client.actor || !client.subscribed.has(spaceId)) continue
      if (await this.isIn(client.actor, spaceId)) continue
      client.subscribed.delete(spaceId)
      this.reply(client, { type: 'revoked', space_ids: [spaceId] })
    }
  }

  /** Closes every open event connection authenticated by a revoked device. */
  disconnectDevice(deviceId: string): void {
    for (const client of [...this.clients]) {
      if (client.actor?.device_id === deviceId) this.shut(client, CLOSED.unauthorized)
    }
  }

  /**
   * Tells whoever follows a Space that it stopped or started being written to
   * here — or that it is here no longer, when they stop following it.
   */
  migrationChanged(spaceId: string, moving: SpaceMoving | undefined): Promise<void> {
    return this.enqueue(async () => {
      for (const client of [...this.clients]) {
        if (!client.subscribed.has(spaceId)) continue
        const gone = moving?.state === 'gone' ? moving : undefined
        if (gone) client.subscribed.delete(spaceId)
        this.reply(client, {
          type: 'migration',
          space_ids: [spaceId],
          state: moving?.state === 'leaving' ? 'leaving' : gone ? 'gone' : 'here',
          ...(gone?.to && gone.from && gone.moved_at
            ? { moved: { to: gone.to, from: gone.from, moved_at: gone.moved_at } }
            : {}),
        })
      }
    })
  }

  connectionCount(): number {
    return this.server.clients.size
  }

  close(): void {
    for (const client of this.clients) this.shut(client, { code: 1001, reason: 'Going away' })
    this.clients.clear()
    this.server.close()
  }
}
