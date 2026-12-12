/**
 * What a host attaches to its `http.Server`: the two WebSocket channels the
 * platform has, and nothing else.
 *
 *   `/ws/collab`  the live connection of an editor (see `CollabServer`)
 *   `/ws/events`  the one push channel (see `EventSocket`)
 *
 * One `upgrade` listener answers both, and lets everything else on the port
 * alone: a host that has other WebSocket channels keeps them. A host that
 * only its own client may reach it — a desktop application, on its own
 * machine — is asked of each handshake before it is answered, because a
 * token cannot be sent with a handshake and so is checked after it, by each
 * channel, in its first frame.
 *
 * The channels share one more thing with the kernel: what is written
 * anywhere is pushed at once, and only to whoever may see it.
 */
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import type { ActorContext } from '../account.js'
import { CollabServer } from '../collab/server.js'
import type { DocService } from '../collab/service.js'
import { EVENTS_PATH, EventSocket } from './events.js'
import { COLLAB_PATH } from '../collab/server.js'
import type { UnreadCounts } from '../kernel/inbox.js'
import type { ObjectAccess } from '../kernel/modules.js'
import type { DomainEventEnvelope } from '../kernel/events.js'
import type { SpaceMoving, SpaceReader } from '../permission/index.js'
import type { Platform } from './platform.js'

export interface PlatformHostOptions {
  docs: DocService
  /** Says who a token is for. A token that is nobody's is refused. */
  authenticate(token: string): Promise<ActorContext>
  spaces: SpaceReader
  /** What an account may see, asked again for every frame. */
  access: Pick<ObjectAccess, 'can'>
  /** The unread notices of an account, counted, to go with the news that they changed. */
  unread?(accountId: string): Promise<UnreadCounts>
  /** Asked of each handshake before it is answered. `false` cuts the socket. */
  mayUpgrade?(request: IncomingMessage): boolean
  /** How long an editor's last update waits before the document is asked to be kept. */
  debounce?: number
  maxDebounce?: number
  onError?: (error: unknown) => void
  /** Told when an account that may only suggest sent more than a suggestion. */
  onRefused?: (actor: ActorContext, docId: string, wrong: string) => void
}

export class PlatformHost {
  readonly collab: CollabServer
  readonly events: EventSocket

  constructor(private readonly options: PlatformHostOptions) {
    this.collab = new CollabServer({
      docs: options.docs,
      authenticate: options.authenticate,
      ...(options.debounce !== undefined ? { debounce: options.debounce } : {}),
      ...(options.maxDebounce !== undefined ? { maxDebounce: options.maxDebounce } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      ...(options.onRefused ? { onRefused: options.onRefused } : {}),
      ...(options.mayUpgrade ? { mayUpgrade: options.mayUpgrade } : {}),
    })
    this.events = new EventSocket({
      authenticate: options.authenticate,
      spaces: options.spaces,
      access: options.access,
      ...(options.unread ? { unread: options.unread } : {}),
      ...(options.mayUpgrade ? { mayUpgrade: options.mayUpgrade } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    })
  }

  /** Answers both channels on a shared HTTP server. Returns what stops it. */
  attach(httpServer: HttpServer): () => void {
    const stopCollab = this.collab.attach(httpServer)
    const stopEvents = this.events.attach(httpServer)
    return () => {
      stopCollab()
      stopEvents()
    }
  }

  /** Tells the push channel of one write. The editor channel is told by the document service. */
  publish(event: DomainEventEnvelope): Promise<void> {
    return this.events.publish(event)
  }

  /**
   * Looks again at everything open to a Space, as `im-proto` reports that
   * the Space changed: whoever may no longer see a document loses the
   * connection, and whoever left the Space stops being told of it.
   */
  async recheck(spaceId: string): Promise<void> {
    await Promise.all([this.collab.recheck(spaceId), this.events.recheck(spaceId)])
  }

  /** Immediately terminates all live WebSocket connections belonging to a revoked device. */
  disconnectDevice(deviceId: string): void {
    this.collab.disconnectDevice(deviceId)
    this.events.disconnectDevice(deviceId)
  }

  /**
   * Tells whoever follows a Space, over the push channel, that it stopped or
   * started being written to here — or that it is here no longer.
   */
  migrationChanged(spaceId: string, moving: SpaceMoving | undefined): Promise<void> {
    return this.events.migrationChanged(spaceId, moving)
  }

  connectionCount(): number {
    return this.collab.connectionCount() + this.events.connectionCount()
  }

  close(): void {
    this.collab.close()
    this.events.close()
  }
}

export { COLLAB_PATH, EVENTS_PATH }

/**
 * A `(req, res)` listener for the platform's HTTP surface alone, under
 * `/platform` as on every host, for a host whose server is its own and has
 * no provider on it — a desktop application's, on a loopback address.
 * Everything the host puts in front of it — asking who is calling — is the
 * host's.
 */
export function platformRequestListener(
  app: Pick<Platform, 'app'>['app'],
): (req: IncomingMessage, res: ServerResponse) => void {
  const listener = getRequestListener(new Hono().route('/platform', app).fetch)
  return (req, res) => void listener(req, res)
}
