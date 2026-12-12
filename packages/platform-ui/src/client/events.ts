/*
 * The event channel: one socket a page keeps to its host, told which Spaces
 * the page is looking at, and told by the host of whatever changed in them.
 *
 * The token is the first frame and never the address, so that it is in no
 * log and in no history. A desktop host asks for it one step earlier still —
 * in the handshake's subprotocols — because there the handshake itself is
 * what is let in or refused; and the channel behind it is asked like any
 * other.
 *
 * The socket is kept by the surface and not by any one page, so that going
 * from one page to another opens nothing and closes nothing.
 */
import type { Bearer } from './signIn.js'
import { bearerProtocol, EVENTS_PATH, PLATFORM_PROTOCOL, type FailureKind } from './protocol.js'
import type { Json } from '../types.js'

/** What the host pushes: something changed in a Space the page is looking at. */
export interface EventFrame {
  seq: number
  space_id: string
  event_type: string
  object_uri: string
  actor_id: string | null
  payload: Json
  occurred_at: string
}

export type ChannelState = 'closed' | 'opening' | 'open'

export type Notice =
  | { type: 'ready'; account_id: string }
  | { type: 'subscribed' | 'unsubscribed'; space_ids: string[] }
  | { type: 'revoked'; space_ids: string[] }
  | {
      type: 'migration'
      space_ids: string[]
      state: 'here' | 'leaving' | 'gone'
      moved?: Json
    }
  | {
      type: 'error'
      error: { code: string; message?: string; details?: Json }
      space_ids?: string[]
    }

export interface ChannelEvents {
  onFrame?: (frame: EventFrame) => void
  onNotice?: (notice: Notice) => void
  onState?: (state: ChannelState, failure?: FailureKind) => void
}

/** The least of a WebSocket that the channel uses, so that it can be read without a network. */
export interface SocketLike {
  readonly readyState: number
  binaryType: string
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export type SocketMaker = new (url: string, protocols?: string | string[]) => SocketLike

export interface EventsChannelOptions extends ChannelEvents {
  bearer: Bearer
  url: string
  make?: SocketMaker
  /** How long to wait before opening again, after the nth time in a row that it closed unasked. */
  againIn?: (attempt: number) => number
}

const OPEN = 1
/** Answered to a handshake or a first frame that did not say who it was: the token is asked for again. */
const UNAUTHORIZED = 4401
const AGAIN = (attempt: number): number => Math.min(30_000, 500 * 2 ** Math.min(attempt, 6))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const idsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []

/** Reads a frame as the channel's own, or `null` for anything else. */
export function noticeOf(text: string): Notice | null {
  let read: unknown
  try {
    read = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(read) || typeof read['type'] !== 'string') return null
  switch (read['type']) {
    case 'ready':
      return typeof read['account_id'] === 'string'
        ? { type: 'ready', account_id: read['account_id'] }
        : null
    case 'subscribed':
    case 'unsubscribed':
    case 'revoked':
      return { type: read['type'], space_ids: idsOf(read['space_ids']) }
    case 'migration':
      return read['state'] === 'here' || read['state'] === 'leaving' || read['state'] === 'gone'
        ? {
            type: 'migration',
            space_ids: idsOf(read['space_ids']),
            state: read['state'],
            ...(isRecord(read['moved']) ? { moved: read['moved'] } : {}),
          }
        : null
    case 'error':
      return isRecord(read['error']) && typeof read['error']['code'] === 'string'
        ? {
            type: 'error',
            error: {
              code: read['error']['code'],
              ...(typeof read['error']['message'] === 'string'
                ? { message: read['error']['message'] }
                : {}),
              ...(isRecord(read['error']['details'])
                ? { details: read['error']['details'] as Json }
                : {}),
            },
            ...(idsOf(read['space_ids']).length ? { space_ids: idsOf(read['space_ids']) } : {}),
          }
        : null
    default:
      return null
  }
}

/** An event frame, or `null`: a frame has a Space, a type and a place, or it is not one. */
export function frameOf(text: string): EventFrame | null {
  let read: unknown
  try {
    read = JSON.parse(text)
  } catch {
    return null
  }
  if (
    !isRecord(read) ||
    typeof read['seq'] !== 'number' ||
    typeof read['space_id'] !== 'string' ||
    typeof read['event_type'] !== 'string'
  )
    return null
  return {
    seq: read['seq'],
    space_id: read['space_id'],
    event_type: read['event_type'],
    object_uri: typeof read['object_uri'] === 'string' ? read['object_uri'] : '',
    actor_id: typeof read['actor_id'] === 'string' ? read['actor_id'] : null,
    payload: isRecord(read['payload']) ? (read['payload'] as Json) : {},
    occurred_at: typeof read['occurred_at'] === 'string' ? read['occurred_at'] : '',
  }
}

export class EventsChannel {
  private socket?: SocketLike
  private wanted = new Set<string>()
  private told = new Set<string>()
  /** Whether the host has answered who this is. Nothing is asked of it before. */
  private answered = false
  private attempt = 0
  private timer?: ReturnType<typeof setTimeout>
  private shutting = false
  private state: ChannelState = 'closed'

  constructor(private readonly options: EventsChannelOptions) {}

  /** The Spaces whose changes the page is told of. Sent as what changed, and sent again after every reopening. */
  setSpaces(spaceIds: readonly string[]): void {
    const next = new Set(spaceIds)
    if (same(next, this.wanted)) return
    this.wanted = next
    this.tell()
  }

  /** What is open to the host, from now on. Opens it if it is not. */
  open(): void {
    this.shutting = false
    if (this.socket) return
    this.connect().catch(() => this.again())
  }

  /** Closes it, and opens nothing again until asked. */
  close(): void {
    this.shutting = true
    clearTimeout(this.timer)
    this.socket?.close(1000, 'page closed')
    this.socket = undefined
    this.answered = false
    this.told.clear()
    this.setState('closed')
  }

  private setState(state: ChannelState, failure?: FailureKind): void {
    if (this.state === state) return
    this.state = state
    this.options.onState?.(state, failure)
  }

  private async connect(): Promise<void> {
    this.setState('opening')
    // A token that has not run out, for a socket that will outlive the one the page opened with.
    const token = await this.options.bearer.token()
    const Make = this.options.make ?? (globalThis.WebSocket as unknown as SocketMaker)
    const desktop = this.options.bearer.kind === 'desktop'
    const socket: SocketLike = desktop
      ? new Make(this.options.url, [PLATFORM_PROTOCOL, bearerProtocol(token)])
      : new Make(this.options.url)
    socket.binaryType = 'blob'
    this.socket = socket
    this.answered = false
    socket.onopen = () => {
      if (this.socket !== socket) return socket.close(1000, 'replaced')
      this.attempt = 0
      this.setState('open')
      // Every host reads who it is from the first frame, and says so before it
      // is asked for anything. A desktop host asked a step earlier still — at
      // its handshake, which is what is let in or refused there — and the
      // channel behind it asks again like any other: a subscribe sent first
      // is read as an answer that says nothing, and the socket is closed.
      socket.send(JSON.stringify({ type: 'auth', token }))
      this.tell()
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket || typeof event.data !== 'string') return
      const notice = noticeOf(event.data)
      if (notice) {
        if (notice.type === 'ready') {
          this.answered = true
          this.tell()
        }
        return void this.options.onNotice?.(notice)
      }
      const frame = frameOf(event.data)
      if (frame) this.options.onFrame?.(frame)
    }
    socket.onerror = () => {
      if (this.socket === socket && socket.readyState === OPEN) socket.close(4000, 'errored')
    }
    socket.onclose = (event) => {
      if (this.socket !== socket) return
      this.socket = undefined
      this.answered = false
      this.told.clear()
      // Asked for a token it was not given again, it is opened at once with one that was.
      if (!this.shutting && event.code === UNAUTHORIZED) {
        this.socket = undefined
        this.connect().catch(() => this.again(UNAUTHORIZED))
        return
      }
      this.setState('closed', event.code === UNAUTHORIZED ? 'auth' : undefined)
      if (!this.shutting) this.again()
    }
  }

  /** Opens it again, a little later each time it closed unasked. */
  private again(failure?: number): void {
    clearTimeout(this.timer)
    const wait = failure === UNAUTHORIZED ? 250 : (this.options.againIn ?? AGAIN)(this.attempt++)
    this.timer = setTimeout(() => {
      if (!this.shutting && !this.socket) this.connect().catch(() => this.again())
    }, wait)
  }

  /** Says which Spaces are wanted and not yet told of, and which were told of and are not wanted. */
  private tell(): void {
    const socket = this.socket
    // Nothing is asked of a host that has not said who it is.
    if (!socket || socket.readyState !== OPEN || !this.answered) return
    const join = [...this.wanted].filter((id) => !this.told.has(id))
    const leave = [...this.told].filter((id) => !this.wanted.has(id))
    if (leave.length) socket.send(JSON.stringify({ type: 'unsubscribe', space_ids: leave }))
    if (join.length) socket.send(JSON.stringify({ type: 'subscribe', space_ids: join }))
    for (const id of leave) this.told.delete(id)
    for (const id of join) this.told.add(id)
  }
}

const same = (a: Set<string>, b: Set<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id))

/** The channel's address on a host: `ws://` where the host is `http://`, and `wss://` where it is `https://`. */
export const eventsUrlOf = (origin: string): string =>
  `${origin.replace(/^http/, 'ws')}${EVENTS_PATH}`
