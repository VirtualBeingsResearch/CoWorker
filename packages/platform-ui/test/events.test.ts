/**
 * The event channel: one socket a page keeps to its host. The token is the
 * first frame and never the address; nothing is asked of the host before it
 * has said who this is; and the page is told only of what changed in the
 * Spaces it is looking at.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EventsChannel,
  eventsUrlOf,
  frameOf,
  noticeOf,
  type EventFrame,
  type Notice,
  type SocketLike,
  type SocketMaker,
} from '../src/client/events.js'
import {
  bearerProtocol,
  EVENTS_PATH,
  PLATFORM_PROTOCOL,
  PlatformFailure,
} from '../src/client/protocol.js'
import type { Bearer } from '../src/client/signIn.js'

const URL_ = 'wss://team.example/ws/events'
const OPEN = 1
/** Answered when who this is was not said: the token is asked for again. */
const UNAUTHORIZED = 4401

/** The host's end of a line, as a test holds it. */
class Line implements SocketLike {
  static readonly all: Line[] = []
  readyState = 0
  binaryType = ''
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  readonly sent: string[] = []
  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    Line.all.push(this)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
  /** The host takes the line. */
  open(): void {
    this.readyState = OPEN
    this.onopen?.({})
  }
  /** The host says something down it. */
  say(text: string): void {
    this.onmessage?.({ data: text })
  }
  /** The host lets it go. */
  drop(code: number): void {
    this.readyState = 3
    this.onclose?.({ code })
  }
}

const Make: SocketMaker = Line

/** Lets what was begun finish: a token is asked for, and a line is made. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
}

const last = (): Line => Line.all.at(-1)!

const said = (...notices: unknown[]): string =>
  notices.map((notice) => JSON.stringify(notice)).join('')

/** An account as far as the channel knows it: where the platform is, and a token for each time it is asked. */
const onA = (kind: 'web' | 'desktop', tokens: string[] = []): Bearer & { asks: number } => {
  const bearer: Bearer & { asks: number } = {
    origin: 'https://team.example',
    kind,
    asks: 0,
    token: async () => {
      bearer.asks += 1
      return tokens.length ? (tokens.shift() ?? 'tok') : `tok_${bearer.asks}`
    },
  }
  return bearer
}

interface Watch {
  frames: EventFrame[]
  notices: Notice[]
  states: [string, string | undefined][]
}

/** A channel opened with its lines watched, as a page watches them. */
function watched(bearer: Bearer, againIn?: (attempt: number) => number): EventsChannel & Watch {
  const watch: Watch = { frames: [], notices: [], states: [] }
  const channel = new EventsChannel({
    bearer,
    url: URL_,
    make: Make,
    againIn,
    onFrame: (frame) => void watch.frames.push(frame),
    onNotice: (notice) => void watch.notices.push(notice),
    onState: (state, failure) => void watch.states.push([state, failure]),
  })
  return Object.assign(channel, watch)
}

const FRAME = {
  seq: 7,
  space_id: 'spc_1',
  event_type: 'doc.updated',
  object_uri: 'obj:doc:spc_1:d_1',
  actor_id: 'acc_2',
  payload: { version: 4 },
  occurred_at: '2026-01-01T00:00:00.000Z',
}

/** Opens a channel to a server, and has the host say it heard who this is. */
const opened = async (tokens: string[] = ['tok_1']): Promise<ReturnType<typeof watched>> => {
  const channel = watched(onA('web', tokens))
  channel.open()
  await settle()
  last().open()
  return channel
}

const READY = said({ type: 'ready', account_id: 'acc_1' })

beforeEach(() => {
  Line.all.length = 0
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the address of the channel', () => {
  it('is the host’s own, by the scheme of a socket', () => {
    expect(EVENTS_PATH).toBe('/ws/events')
    expect(eventsUrlOf('https://team.example')).toBe(URL_)
    expect(eventsUrlOf('http://127.0.0.1:8080')).toBe('ws://127.0.0.1:8080/ws/events')
  })
})

describe('saying who this is', () => {
  it('is the first frame on a server, and nothing is asked before the host says it heard', async () => {
    const channel = watched(onA('web', ['tok_1']))
    // Told what it is looking at before there is anything to tell it over.
    channel.setSpaces(['spc_1'])
    channel.open()
    await settle()
    const line = last()
    expect(line.url).toBe(URL_)
    expect(line.protocols).toBeUndefined()
    // The token is in no address.
    expect(line.url).not.toContain('tok_1')
    expect(line.sent).toEqual([])
    channel.setSpaces(['spc_1', 'spc_2'])
    line.open()
    // The host has taken the line, but has not said it heard who this is: the token goes first, and alone.
    expect(line.sent).toEqual([said({ type: 'auth', token: 'tok_1' })])
    line.say(READY)
    expect(channel.notices).toEqual([{ type: 'ready', account_id: 'acc_1' }])
    expect(line.sent).toEqual([
      said({ type: 'auth', token: 'tok_1' }),
      said({ type: 'subscribe', space_ids: ['spc_1', 'spc_2'] }),
    ])
    expect(channel.states).toEqual([
      ['opening', undefined],
      ['open', undefined],
    ])
  })

  it('is in the handshake on a desktop, and is said again as the first frame: the channel behind the handshake asks like any other', async () => {
    const channel = watched(onA('desktop', ['tok_d']))
    channel.setSpaces(['spc_1'])
    channel.open()
    await settle()
    const line = last()
    // There the handshake itself is what is let in or refused, so the token is offered a step earlier.
    expect(line.protocols).toEqual([PLATFORM_PROTOCOL, bearerProtocol('tok_d')])
    expect(PLATFORM_PROTOCOL).toBe('coworker-platform')
    expect(line.url).not.toContain('tok_d')
    line.open()
    // …and the channel still reads who this is from the first frame. Sent a
    // subscribe first instead, it is closed as having been told nothing, and
    // the page — making the line again at once — would never be told a thing.
    expect(line.sent).toEqual([said({ type: 'auth', token: 'tok_d' })])
    line.say(READY)
    expect(line.sent).toEqual([
      said({ type: 'auth', token: 'tok_d' }),
      said({ type: 'subscribe', space_ids: ['spc_1'] }),
    ])
    expect(channel.notices).toEqual([{ type: 'ready', account_id: 'acc_1' }])
    expect(channel.states).toEqual([
      ['opening', undefined],
      ['open', undefined],
    ])
  })
})

describe('what the page is looking at', () => {
  it('is told as what changed in it, and as nothing when nothing did', async () => {
    const channel = await opened()
    const line = last()
    line.say(READY)
    line.sent.length = 0
    const subscribe = (...space_ids: string[]): string => said({ type: 'subscribe', space_ids })
    const unsubscribe = (...space_ids: string[]): string => said({ type: 'unsubscribe', space_ids })
    channel.setSpaces(['spc_1', 'spc_2'])
    expect(line.sent).toEqual([subscribe('spc_1', 'spc_2')])
    channel.setSpaces(['spc_2', 'spc_3'])
    expect(line.sent).toEqual([
      subscribe('spc_1', 'spc_2'),
      unsubscribe('spc_1'),
      subscribe('spc_3'),
    ])
    // The same Spaces, in another order, are the same Spaces.
    channel.setSpaces(['spc_3', 'spc_2'])
    channel.setSpaces(['spc_3', 'spc_2'])
    expect(line.sent).toHaveLength(3)
    // The order is never relied on for what leaves and what joins.
    channel.setSpaces([])
    expect(line.sent.slice(3)).toEqual([unsubscribe('spc_2', 'spc_3')])
  })

  it('is told again after the line was taken and made again', async () => {
    const channel = await opened(['tok_1', 'tok_2'])
    channel.setSpaces(['spc_1'])
    last().say(READY)
    last().drop(UNAUTHORIZED)
    await settle()
    const again = last()
    expect(again).not.toBe(Line.all[0])
    expect(Line.all).toHaveLength(2)
    again.open()
    expect(again.sent).toEqual([said({ type: 'auth', token: 'tok_2' })])
    again.say(READY)
    expect(again.sent[1]).toBe(said({ type: 'subscribe', space_ids: ['spc_1'] }))
  })
})

describe('what comes down the line', () => {
  it('is given to the page as it came, when it is an event', async () => {
    const channel = await opened()
    last().say(READY)
    last().say(JSON.stringify(FRAME))
    expect(channel.frames).toEqual([FRAME])
    expect(channel.notices).toEqual([{ type: 'ready', account_id: 'acc_1' }])
  })

  it('is given to nobody when it is not one', async () => {
    const channel = await opened()
    const line = last()
    line.say(READY)
    for (const not of [
      'not json',
      '[]',
      '"a string"',
      'null',
      '{"type":1}',
      '{"type":"elsewhere"}',
      '{"seq":1}',
    ]) {
      line.say(not)
      expect(channel.frames, not).toEqual([])
      expect(channel.notices, not).toEqual([{ type: 'ready', account_id: 'acc_1' }])
    }
    // Or not text.
    line.onmessage?.({ data: new Uint8Array([1, 2]) })
    line.onmessage?.({ data: undefined })
    expect(channel.frames).toEqual([])
  })

  it('is nothing when it comes down a line that was replaced', async () => {
    const channel = await opened(['tok_1', 'tok_2'])
    const first = last()
    first.open()
    first.say(READY)
    channel.close()
    await settle()
    expect(Line.all).toHaveLength(1)
    channel.open()
    await settle()
    expect(Line.all).toHaveLength(2)
    // The old line's end of it is still held by the page; what comes down it is nobody's now.
    first.say(JSON.stringify(FRAME))
    first.say(READY)
    first.drop(1006)
    expect(channel.frames).toEqual([])
    expect(channel.notices).toEqual([{ type: 'ready', account_id: 'acc_1' }])
    expect(Line.all).toHaveLength(2)
  })
})

describe('a line that closes', () => {
  const soon = (attempt: number): number => [100, 200, 400][attempt] ?? 1000

  it('is made again at once, with a token asked for again, when the host asks for one', async () => {
    vi.useFakeTimers()
    const bearer = onA('web')
    const channel = watched(bearer)
    channel.open()
    await settle()
    last().open()
    channel.states.splice(0)
    last().drop(UNAUTHORIZED)
    await settle()
    expect(bearer.asks).toBe(2)
    // Not "closed" for the page to see: the line is being made again before anything is shown.
    expect(channel.states).toEqual([['opening', undefined]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is made again a little later each time it closes unasked', async () => {
    vi.useFakeTimers()
    const channel = watched(onA('web'), soon)
    channel.open()
    await settle()
    last().open()
    channel.states.splice(0)
    last().drop(1006)
    expect(channel.states).toEqual([['closed', undefined]])
    await vi.advanceTimersByTimeAsync(99)
    expect(Line.all).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(Line.all).toHaveLength(2)
    // A line that is closed again without ever being taken is waited for longer each time.
    last().drop(1006)
    await vi.advanceTimersByTimeAsync(199)
    expect(Line.all).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(Line.all).toHaveLength(3)
    last().drop(1006)
    await vi.advanceTimersByTimeAsync(399)
    expect(Line.all).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(Line.all).toHaveLength(4)
  })

  it('is not made again when the page closed it, whatever it is told meanwhile', async () => {
    vi.useFakeTimers()
    const bearer = onA('web')
    const channel = watched(bearer, soon)
    channel.open()
    await settle()
    const line = last()
    line.open()
    line.say(READY)
    const asks = bearer.asks
    const made = Line.all.length
    channel.close()
    channel.setSpaces(['spc_9'])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(Line.all).toHaveLength(made)
    expect(bearer.asks).toBe(asks)
    expect(line.sent.filter((frame) => frame.includes('spc_9'))).toEqual([])
    expect(channel.states.at(-1)).toEqual(['closed', undefined])
    // Until the page opens it again.
    channel.open()
    await settle()
    expect(Line.all).toHaveLength(made + 1)
  })

  it('is not made again at once when what it closed with was the page’s own asking', async () => {
    const channel = await opened()
    last().drop(1000)
    expect(channel.states.at(-1)).toEqual(['closed', undefined])
  })

  it('is closed when it errors while open, and made again afterwards', async () => {
    vi.useFakeTimers()
    const channel = watched(onA('web'), soon)
    channel.open()
    await settle()
    const line = last()
    line.open()
    line.onerror?.({})
    expect(channel.states.at(-1)).toEqual(['closed', undefined])
    await vi.advanceTimersByTimeAsync(100)
    expect(Line.all).toHaveLength(2)
  })

  it('is tried again when no token could be had', async () => {
    vi.useFakeTimers()
    // The page is signing in again; a token is had the next time it is asked for.
    let had = false
    const bearer: Bearer & { asks: number } = {
      origin: 'https://team.example',
      kind: 'web',
      asks: 0,
      token: async () => {
        bearer.asks += 1
        if (!had) throw new PlatformFailure(401, 'sign_in_begun', 'sign_in_begun')
        return 'tok'
      },
    }
    had = false
    const channel = watched(bearer, soon)
    channel.open()
    await settle()
    expect(Line.all).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(1)
    had = true
    await vi.advanceTimersByTimeAsync(500)
    expect(Line.all).toHaveLength(1)
    expect(bearer.asks).toBe(2)
  })
})

describe('what a frame of the channel is', () => {
  it('is a notice, or an event, or nothing', () => {
    expect(noticeOf(READY)).toEqual({ type: 'ready', account_id: 'acc_1' })
    expect(noticeOf(said({ type: 'ready' }))).toBeNull()
    expect(noticeOf(said({ type: 'subscribed', space_ids: ['spc_1', 2, 'spc_2'] }))).toEqual({
      type: 'subscribed',
      space_ids: ['spc_1', 'spc_2'],
    })
    expect(noticeOf(said({ type: 'unsubscribed', space_ids: 'spc_1' }))).toEqual({
      type: 'unsubscribed',
      space_ids: [],
    })
    expect(noticeOf(said({ type: 'revoked', space_ids: ['spc_1'] }))).toEqual({
      type: 'revoked',
      space_ids: ['spc_1'],
    })
    expect(
      noticeOf(
        said({ type: 'migration', space_ids: ['spc_1'], state: 'gone', moved: { to: 'b.test' } }),
      ),
    ).toEqual({ type: 'migration', space_ids: ['spc_1'], state: 'gone', moved: { to: 'b.test' } })
    expect(
      noticeOf(said({ type: 'migration', space_ids: ['spc_1'], state: 'elsewhere' })),
    ).toBeNull()
    expect(
      noticeOf(
        said({
          type: 'error',
          error: {
            code: 'space_migration_pending',
            message: 'Moving.',
            details: { by: 'acc_1' },
            extra: 1,
          },
          space_ids: ['spc_1'],
        }),
      ),
    ).toEqual({
      type: 'error',
      error: { code: 'space_migration_pending', message: 'Moving.', details: { by: 'acc_1' } },
      space_ids: ['spc_1'],
    })
    expect(noticeOf(said({ type: 'error', error: { code: 'x' } }))).toEqual({
      type: 'error',
      error: { code: 'x' },
    })
    expect(noticeOf(said({ type: 'error', error: 'not an error' }))).toBeNull()
    expect(noticeOf('[]')).toBeNull()
    expect(noticeOf('not json')).toBeNull()

    expect(frameOf(JSON.stringify(FRAME))).toEqual(FRAME)
    // What a frame does not say is empty, and not made up.
    expect(frameOf(said({ seq: 1, space_id: 'spc_1', event_type: 'doc.updated' }))).toEqual({
      seq: 1,
      space_id: 'spc_1',
      event_type: 'doc.updated',
      object_uri: '',
      actor_id: null,
      payload: {},
      occurred_at: '',
    })
    for (const not of [
      said({ space_id: 'spc_1', event_type: 'doc.updated' }),
      said({ seq: '1', space_id: 'spc_1', event_type: 'doc.updated' }),
      said({ seq: 1, event_type: 'doc.updated' }),
      said({ seq: 1, space_id: 'spc_1' }),
      said({ type: 'ready' }),
      'not json',
    ])
      expect(frameOf(not), not).toBeNull()
  })
})
