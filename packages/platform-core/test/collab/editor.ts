/**
 * An editor on the other end of `/ws/collab`, for the tests.
 *
 * It speaks the protocol itself — a token, then the sync steps — so that
 * what is checked is exactly what the server sends and takes, and nothing
 * of what a particular client library would make of it.
 */
import { IncomingMessage, MessageType } from '@hocuspocus/server'
import * as Y from 'yjs'
import WebSocket from 'ws'

/** The kinds of the authentication message, as every provider knows them. */
const AUTH_TOKEN = 0
const AUTH_AUTHENTICATED = 2

/** The two sync steps that carry an update: the answer to a sync step, and an update sent as it comes. */
const SYNC_STEP2 = 1
const SYNC_UPDATE = 2

const varUint = (value: number): number[] => {
  const out: number[] = []
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    out.push(rest < 128 ? rest : (rest & 127) | 128)
    if (rest < 128) return out
  }
}
const varBytes = (value: Uint8Array | string): number[] => {
  const raw = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  return [...varUint(raw.length), ...raw]
}
/** A frame of the protocol: the document's name, then what the message is. */
const frame = (name: string, ...parts: number[][]): Uint8Array =>
  new Uint8Array([...varBytes(name), ...parts.flat()])

export type Answer =
  | { kind: 'authenticated'; scope: string }
  | { kind: 'denied'; reason: string }
  | { kind: 'update'; update: Uint8Array }
  /** The server asks what the editor has that it does not. */
  | { kind: 'asked' }
  /** Whether an update the editor sent was applied. */
  | { kind: 'status'; saved: boolean }
  /** The server closed the connection, and said why. */
  | { kind: 'closed'; reason: string }
  /** A stateless message from the server. */
  | { kind: 'stateless'; payload: string }

/**
 * Reads one frame the server sent. What the tests do not read is ignored.
 * The server closes a connection by saying so in a frame; the editor then
 * closes its own side, as every provider does.
 */
const decode = (data: Buffer): Answer | null => {
  const message = new IncomingMessage(new Uint8Array(data))
  message.readVarString()
  switch (message.readVarUint()) {
    case MessageType.Auth:
      return message.readVarUint() === AUTH_AUTHENTICATED
        ? { kind: 'authenticated', scope: message.readVarString() }
        : { kind: 'denied', reason: message.readVarString() }
    case MessageType.Sync:
    case MessageType.SyncReply: {
      const step = message.readVarUint()
      return step === SYNC_STEP2 || step === SYNC_UPDATE
        ? { kind: 'update', update: message.readVarUint8Array() }
        : { kind: 'asked' }
    }
    case MessageType.SyncStatus:
      return { kind: 'status', saved: message.readVarUint() === 1 }
    case MessageType.CLOSE:
      return { kind: 'closed', reason: message.readVarString() }
    case MessageType.Stateless:
      return { kind: 'stateless', payload: message.readVarString() }
    default:
      return null
  }
}

export class Editor {
  readonly doc = new Y.Doc()
  private readonly arrived: Answer[] = []
  private readonly waiting: Array<(answer: Answer) => void> = []
  private lastWritten: Uint8Array | undefined

  private constructor(
    private readonly socket: WebSocket,
    readonly name: string,
  ) {
    socket.on('message', (data: Buffer) => {
      const answer = decode(data)
      if (!answer) return
      if (answer.kind === 'closed') this.socket.close()
      this.take(answer)
    })
    socket.on('close', () => this.take({ kind: 'closed', reason: 'the socket closed' }))
    socket.on('error', () => undefined)
    this.doc.on('update', (update: Uint8Array) => void (this.lastWritten = update))
  }

  private take(answer: Answer): void {
    const waiting = this.waiting.shift()
    if (waiting) waiting(answer)
    else this.arrived.push(answer)
  }

  /** The next thing the server said. */
  next(): Promise<Answer> {
    const ready = this.arrived.shift()
    return ready
      ? Promise.resolve(ready)
      : new Promise((resolve) => void this.waiting.push(resolve))
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN
  }

  /** Opens a connection, says who it is, and waits to be let in or refused. */
  static connect(
    address: string,
    name: string,
    token: string,
    schemaVersion?: number,
  ): Promise<Editor> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(
        schemaVersion === undefined
          ? address
          : `${address}${address.includes('?') ? '&' : '?'}doc_schema_version=${schemaVersion}`,
      )
      const editor = new Editor(socket, name)
      socket.once('error', reject)
      socket.once('open', () => {
        socket.removeListener('error', reject)
        socket.send(frame(name, [MessageType.Auth], [AUTH_TOKEN], varBytes(token)))
        resolve(editor)
      })
    })
  }

  /** Brings the document over: asks for what the server has that the editor does not. */
  async synced(): Promise<Editor> {
    this.socket.send(
      frame(this.name, [MessageType.Sync], [0], varBytes(Y.encodeStateVector(this.doc))),
    )
    await this.receive()
    return this
  }

  /** Changes the document as an editor would, and sends what that was. */
  write(change: (doc: Y.Doc) => void): void {
    this.lastWritten = undefined
    this.doc.transact(() => change(this.doc))
    if (!this.lastWritten) return
    this.socket.send(frame(this.name, [MessageType.Sync], [SYNC_STEP2], varBytes(this.lastWritten)))
  }

  /** Waits for the next update the server sends, and puts it on the document. */
  async receive(): Promise<Uint8Array> {
    for (;;) {
      const answer = await this.next()
      if (answer.kind === 'update') {
        Y.applyUpdate(this.doc, answer.update)
        return answer.update
      }
    }
  }

  /**
   * Waits until what the editor has satisfies `so`. What the server sends on
   * the way is taken: an editor is sent its own updates back too.
   */
  async syncedTo(so: (doc: Y.Doc) => boolean): Promise<void> {
    while (!so(this.doc)) await this.receive()
  }

  /** Waits until the server closes the connection, and says why. */
  async waitClosed(): Promise<string> {
    for (;;) {
      const answer = await this.next()
      if (answer.kind === 'closed') return answer.reason
    }
  }

  /** Waits for the next stateless message, letting other frames go by. */
  async waitStateless(): Promise<string> {
    for (;;) {
      const answer = await this.next()
      if (answer.kind === 'stateless') return answer.payload
    }
  }

  close(): void {
    this.socket.close()
  }
}

/** The words of a text block of a document, to change as an editor does. */
export const wordsOf = (doc: Y.Doc, block: number): Y.XmlText =>
  (doc.getXmlFragment('default').get(block) as Y.XmlElement).get(0) as Y.XmlText

/** Waits until `so` is true, and gives up after a while. */
export async function until(so: () => Promise<boolean> | boolean, ms = 4000): Promise<void> {
  const by = Date.now() + ms
  for (;;) {
    if (await so()) return
    if (Date.now() > by) throw new Error('Gave up waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
