import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WeComWsConnection,
  WECOM_WS_CMD,
  type WeComWsFrame,
  type WeComWebSocketLike,
} from '../src/index.js'

/** One end of the connection: what the client sent, and a way to fire its events. */
class FakeSocket implements WeComWebSocketLike {
  readyState = 0
  readonly sent: WeComWsFrame[] = []
  private readonly listeners = new Map<string, Array<(ev: never) => void>>()

  addEventListener(type: string, listener: (ev: never) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev as never)
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as WeComWsFrame)
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3
    this.emit('close', { code, reason })
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

/** A connection whose sockets are made by the test instead of dialed. */
function createConnection() {
  const sockets: FakeSocket[] = []
  const errors: Error[] = []
  const disconnects: string[] = []
  let authenticated = 0
  const conn = new WeComWsConnection({
    instanceId: 'corp',
    botId: 'bot',
    secret: 'secret',
    reconnectBaseDelayMs: 1000,
    createWebSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
    onAuthenticated: () => {
      authenticated += 1
    },
    onDisconnected: (reason) => {
      disconnects.push(reason)
    },
    onError: (err) => {
      errors.push(err)
    },
  })
  conn.connect()
  return { conn, sockets, errors, disconnects, authenticated: () => authenticated }
}

/** The socket opens and WeCom answers its subscribe with `errcode`. */
function answerSubscribe(socket: FakeSocket, errcode = 0): void {
  socket.readyState = 1
  socket.emit('open', {})
  const reqId = String(socket.sent.at(-1)?.headers?.req_id ?? '')
  socket.emit('message', {
    data: JSON.stringify({
      headers: { req_id: reqId },
      errcode,
      errmsg: errcode === 0 ? 'ok' : 'invalid credential',
    }),
  })
}

/** The socket goes away the way an unreachable network takes it. */
function drop(socket: FakeSocket): void {
  socket.emit('close', { code: 1006 })
}

describe('WeCom reconnect', () => {
  it('keeps reconnecting past ten lost connections, backs off to 30s, and starts over after a recovery', async () => {
    const h = createConnection()
    answerSubscribe(h.sockets[0]!)
    drop(h.sockets[0]!)

    // Every attempt fails until well past the old limit of ten. Each wait is
    // twice the one before it, and none is longer than 30 seconds.
    const waits = [
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000,
    ]
    for (const [attempt, wait] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(h.sockets).toHaveLength(attempt + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(h.sockets).toHaveLength(attempt + 2)
      drop(h.sockets.at(-1)!)
    }
    expect(h.disconnects).toEqual(Array<string>(13).fill('code=1006'))
    // Giving up used to be reported as an error. Nothing is given up now.
    expect(h.errors).toEqual([])

    // WeCom is reachable again: the next attempt authenticates, and the wait
    // after its drop starts over from the base delay instead of staying at 30s.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.sockets).toHaveLength(14)
    answerSubscribe(h.sockets.at(-1)!)
    expect(h.authenticated()).toBe(2)
    drop(h.sockets.at(-1)!)
    await vi.advanceTimersByTimeAsync(999)
    expect(h.sockets).toHaveLength(14)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.sockets).toHaveLength(15)
  })

  it('keeps retrying a subscription WeCom rejects, as it does a lost connection', () => {
    const h = createConnection()
    // Five refusals in a row used to be the end of it.
    for (let refusal = 1; refusal <= 7; refusal += 1) {
      answerSubscribe(h.sockets.at(-1)!, 40001)
      expect(h.authenticated()).toBe(0)
      vi.advanceTimersByTime(Math.min(1000 * 2 ** (refusal - 1), 30_000))
      expect(h.sockets).toHaveLength(refusal + 1)
    }
    expect(h.errors.map((err) => err.message)).toEqual(
      Array<string>(7).fill('WeCom auth failed (code=40001): invalid credential'),
    )
    // It is back as soon as WeCom accepts the Bot again.
    answerSubscribe(h.sockets.at(-1)!)
    expect(h.authenticated()).toBe(1)
  })

  it('stops only when closed by hand or displaced by a newer connection', () => {
    const closed = createConnection()
    drop(closed.sockets[0]!)
    closed.conn.disconnect()
    vi.advanceTimersByTime(24 * 60 * 60 * 1000)
    expect(closed.sockets).toHaveLength(1)

    const displaced = createConnection()
    answerSubscribe(displaced.sockets[0]!)
    displaced.sockets[0]!.emit('message', {
      data: JSON.stringify({
        cmd: WECOM_WS_CMD.EVENT_CALLBACK,
        body: { event: { eventtype: 'disconnected_event' } },
      }),
    })
    expect(displaced.conn.isKicked).toBe(true)
    vi.advanceTimersByTime(24 * 60 * 60 * 1000)
    expect(displaced.sockets).toHaveLength(1)
  })
})
