/**
 * A client of `/ws/events` for the tests: it connects, says who it is, and
 * reads what it is told frame by frame.
 */
import { once } from 'node:events'
import WebSocket from 'ws'
import { recordOf, type Json } from './harness.js'

/** A client of the channel, reading what it is told frame by frame. */
export class Listener {
  readonly told: Json[] = []
  closed: { code: number; reason: string } | null = null
  private readonly waiting: Array<(frame: Json) => void> = []
  private readonly unsettled: Array<() => void> = []

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw: Buffer) => {
      const frame = recordOf(JSON.parse(raw.toString('utf8')))
      const next = this.waiting.shift()
      if (next) next(frame)
      else this.told.push(frame)
    })
    socket.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() }
      for (const settle of this.unsettled.splice(0)) settle()
    })
    socket.on('error', () => {
      // A connection that failed is closed; the close says so.
    })
  }

  /** Connects and says who it is. Refused, it is closed instead. */
  static async enter(
    url: string,
    token: string,
  ): Promise<{ listener: Listener; ready: Json | null }> {
    const socket = new WebSocket(`${url}/ws/events`)
    const listener = new Listener(socket)
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'auth', token }))
    const first = await listener.next()
    return { listener, ready: first['type'] === 'ready' ? first : null }
  }

  /** Connects and says nothing yet. */
  static async knock(url: string): Promise<{ listener: Listener; socket: WebSocket }> {
    const socket = new WebSocket(`${url}/ws/events`)
    const listener = new Listener(socket)
    await once(socket, 'open')
    return { listener, socket }
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message))
  }

  /** The next frame told, or `null` when the connection closes first. */
  next(): Promise<Json> {
    const frame = this.told.shift()
    if (frame) return Promise.resolve(frame)
    return new Promise<Json>((resolve) => {
      this.unsettled.push(() => resolve(recordOf({ type: 'closed' })))
      this.waiting.push(resolve)
    })
  }

  /** Waits until the server has closed the connection. */
  async shut(): Promise<{ code: number; reason: string }> {
    for (let waited = 0; !this.closed && waited < 200; waited++)
      await new Promise((done) => setTimeout(done, 5))
    if (!this.closed) throw new Error('the connection was not closed')
    return this.closed
  }

  /** What the channel has told so far that it has not been asked for. */
  drain(): Json[] {
    return this.told.splice(0)
  }

  close(): void {
    this.socket.close()
  }
}
