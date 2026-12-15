/**
 * The live connection of an editor: `/ws/collab`, one Yjs document for each
 * platform document, named by the document's canonical URI.
 *
 * What a connection sees is a copy of the document the server keeps. What an
 * editor sends goes to the server's copy, and from there to everyone else and,
 * a moment later, to the database. What the server changes goes the other way
 * only once the change is kept (see `DocService`).
 *
 * Who may do what over a connection is what the permission model says, read
 * again whenever the Space changes:
 *
 *  - an account that may not see the document is refused;
 *  - one that may read or comment has the document and changes nothing;
 *  - one that may suggest sends suggestions and nothing else: an update that
 *    changes the document as it stands, or another account's suggestion,
 *    closes the connection and is not applied;
 *  - one that may edit writes freely.
 *
 * The server's copy is where an update is checked, and where it is refused.
 * Nothing rests on the editor.
 */
import type { IncomingMessage as HttpRequest, Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ActorContext } from '../account.js'
import type {
  afterLoadDocumentPayload,
  afterUnloadDocumentPayload,
  beforeHandleMessagePayload,
  beforeUnloadDocumentPayload,
  connectedPayload,
  Document,
  onAuthenticatePayload,
  onLoadDocumentPayload,
  onStoreDocumentPayload,
} from '@hocuspocus/server'
import { Hocuspocus, IncomingMessage, MessageType, isTransactionOrigin } from '@hocuspocus/server'
import { PlatformError } from '../errors.js'
import { objectUri, parseObjectUri } from '../uri.js'
import * as Y from 'yjs'
import { WebSocketServer, type RawData } from 'ws'
import { SERVER_ORIGIN, type DocAccess, type DocService } from './service.js'
import { SCHEMA_UPGRADE_CODE, SCHEMA_UPGRADE_REQUIRED, SCHEMA_VERSION_PARAM } from './schema.js'
import { suggestionOnlyViolation } from './transform.js'

export const COLLAB_PATH = '/ws/collab'

/** The name of a platform document's Yjs document. */
export const collabDocumentName = (spaceId: string, docId: string): string =>
  objectUri('doc', spaceId, docId)

/** Hocuspocus 4 hands hooks a web-standard Request; the upgrade request arrives as Node's. */
function webRequestOf(request: HttpRequest): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const each of value) headers.append(name, each)
    } else if (value !== undefined) {
      headers.set(name, value)
    }
  }
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
  return new Request(url, { method: request.method, headers })
}

function bytesOf(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

/** The two sync messages that carry an update: the answer to a sync step, and an update. */
const SYNC_STEP2 = 1
const SYNC_UPDATE = 2

/** Why the server closed a connection, in the codes every provider knows. */
const REVOKED = { code: 4403, reason: 'Forbidden' }

/** Who is on a connection, and what they may do with the document it is for. */
interface Who {
  actor: ActorContext
  access: DocAccess
  docId: string
  spaceId: string
  /** The schema the client said it reads with; one that says nothing is read as schema 1. */
  clientVersion: number
  schemaUpgradeRequired?: boolean
  requiredVersion?: number
}

const whoOf = (context: unknown): Who | null =>
  typeof context === 'object' && context !== null && 'actor' in context && 'access' in context
    ? (context as Who)
    : null

/** The schema version a handshake asks for: absent or unreadable counts as schema 1. */
export function schemaVersionOf(params: URLSearchParams | null | undefined): number {
  const raw = params?.get(SCHEMA_VERSION_PARAM)
  if (raw === null || raw === undefined || raw === '') return 1
  const version = Number(raw)
  return Number.isSafeInteger(version) && version >= 1 ? version : 1
}

interface Named {
  docId: string
  spaceId: string
}

export interface CollabServerOptions {
  docs: DocService
  /** Says who a token is for. A token that is nobody's is refused. */
  authenticate(token: string): Promise<ActorContext>
  /** How long the server waits after the last update before it asks for the document to be kept. */
  debounce?: number
  /** Kept at the latest this long after the first update of a burst, however long the burst goes on. */
  maxDebounce?: number
  onError?: (error: unknown, documentName: string) => void
  /** Told when an account that may only suggest sent more than a suggestion. */
  onRefused?: (actor: ActorContext, docId: string, wrong: string) => void
  /**
   * Asked of a handshake for `/ws/collab` before it is answered, on a host
   * that lets only its own client reach it. `false` and the socket is cut.
   */
  mayUpgrade?(request: HttpRequest): boolean
}

export class CollabServer {
  private readonly sockets = new WebSocketServer({ noServer: true })
  private readonly hocuspocus: Hocuspocus
  /** The copy of each document that connections have, by the document's id. */
  private readonly mirrors = new Map<string, Document>()

  constructor(private readonly options: CollabServerOptions) {
    this.hocuspocus = new Hocuspocus({
      name: 'platform-doc',
      quiet: true,
      debounce: options.debounce ?? 1000,
      maxDebounce: options.maxDebounce ?? 5000,
      extensions: [
        {
          onAuthenticate: (payload: onAuthenticatePayload) => this.authenticate(payload),
          onLoadDocument: (payload: onLoadDocumentPayload) => this.load(payload),
          afterLoadDocument: (payload: afterLoadDocumentPayload) => this.loaded(payload),
          connected: (payload: connectedPayload) => this.connected(payload),
          beforeUnloadDocument: (payload: beforeUnloadDocumentPayload) => this.unloading(payload),
          afterUnloadDocument: (payload: afterUnloadDocumentPayload) => this.unloaded(payload),
          beforeHandleMessage: (payload: beforeHandleMessagePayload) => this.beforeMessage(payload),
          onStoreDocument: (payload: onStoreDocumentPayload) => this.store(payload),
        },
      ],
    })
    options.docs.live = {
      // Kept: now it can be shown.
      onKept: (docId, update) => {
        const mirror = this.mirrors.get(docId)
        if (mirror) Y.applyUpdate(mirror, update, SERVER_ORIGIN)
      },
      onDropped: (docId) => {
        const mirror = this.mirrors.get(docId)
        if (mirror) this.hocuspocus.closeConnections(mirror.name)
      },
      onAccessChanged: (spaceId) => void this.recheck(spaceId),
      onSchemaUpgraded: (docId, schemaVersion) => {
        const mirror = this.mirrors.get(docId)
        if (!mirror) return
        for (const connection of mirror.getConnections()) {
          const who = whoOf(connection.context)
          if (!who || who.clientVersion >= schemaVersion) continue
          connection.close({ code: SCHEMA_UPGRADE_CODE, reason: SCHEMA_UPGRADE_REQUIRED })
        }
      },
    }
  }

  /** Tells a connection whose client reads an older schema that it may read but not write. */
  private async connected(payload: connectedPayload): Promise<void> {
    const who = whoOf(payload.context)
    if (!who?.schemaUpgradeRequired) return
    payload.connection.readOnly = true
    payload.connection.sendStateless(
      JSON.stringify({
        type: SCHEMA_UPGRADE_REQUIRED,
        required: who.requiredVersion,
        current: who.clientVersion,
      }),
    )
  }

  private named(documentName: string): Named | null {
    const object = parseObjectUri(documentName)
    // A document of another module, or no document at all, has no connection here.
    return object && object.module === 'doc'
      ? { docId: object.object_id, spaceId: object.space_id }
      : null
  }

  private report(error: unknown, documentName: string): void {
    this.options.onError?.(error, documentName)
  }

  /** Says who is connecting and what they may do, or refuses them. */
  private async authenticate(payload: onAuthenticatePayload): Promise<Who> {
    // Every refusal says the same thing: whether a document is there is not told to whoever may not see it.
    // The error carries no message, which keeps the server from writing one for every stranger who knocks.
    const refused = (): never => {
      throw Object.assign(new Error(), { reason: REVOKED.reason })
    }
    let actor: ActorContext
    try {
      actor = await this.options.authenticate(payload.token)
    } catch {
      return refused()
    }
    const named = this.named(payload.documentName)
    const record = named ? await this.options.docs.get(named.docId) : undefined
    if (!named || !record || record.space_id !== named.spaceId) return refused()
    const access = await this.accessOf(actor, record)
    if (access === 'none') return refused()
    // Whoever may only read or comment has the document, and the server itself lets nothing of theirs in.
    const clientVersion = schemaVersionOf(payload.requestParameters)
    const schemaUpgradeRequired = record.schema_version > clientVersion
    payload.connectionConfig.readOnly = access === 'read' || schemaUpgradeRequired
    return {
      actor,
      access,
      docId: named.docId,
      spaceId: named.spaceId,
      clientVersion,
      ...(schemaUpgradeRequired
        ? { schemaUpgradeRequired, requiredVersion: record.schema_version }
        : {}),
    }
  }

  /**
   * What the account may do with the document over a connection. A document
   * whose Space is not asked of — one that has moved away, or is not here
   * yet — is refused like one the account may not see. Anything else that
   * went wrong is not hidden behind a refusal.
   */
  private async accessOf(
    actor: ActorContext,
    record: Parameters<DocService['accessOf']>[1],
  ): Promise<DocAccess | 'none'> {
    try {
      return await this.options.docs.accessOf(actor, record)
    } catch (error) {
      if (!(error instanceof PlatformError)) {
        this.report(error, record.doc_id)
        throw error
      }
      return 'none'
    }
  }

  /** The document as the server has it, for the copy connections are given. */
  private async load(payload: onLoadDocumentPayload): Promise<Y.Doc> {
    const named = this.named(payload.documentName)
    if (!named) throw new Error('Not a document')
    const mirror = new Y.Doc()
    Y.applyUpdate(mirror, await this.options.docs.stateOf(named.docId))
    return mirror
  }

  private loaded(payload: afterLoadDocumentPayload): Promise<void> {
    const named = this.named(payload.documentName)
    if (!named) return Promise.resolve()
    const { document } = payload
    this.mirrors.set(named.docId, document)
    this.options.docs.show(named.docId)
    document.on('update', (update: Uint8Array, origin: unknown) => {
      // What the server put on the copy is kept already. It is not an editor's.
      if (origin === SERVER_ORIGIN) return
      const who =
        isTransactionOrigin(origin) && origin.source === 'connection'
          ? whoOf(origin.connection.context)
          : null
      this.options.docs.changed(named.docId, update, who?.actor)
    })
    return Promise.resolve()
  }

  private unloading(payload: beforeUnloadDocumentPayload): Promise<void> {
    const named = this.named(payload.documentName)
    return named ? this.options.docs.flush(named.docId).then(() => undefined) : Promise.resolve()
  }

  private async unloaded(payload: afterUnloadDocumentPayload): Promise<void> {
    const named = this.named(payload.documentName)
    if (!named) return
    this.mirrors.delete(named.docId)
    await this.options.docs.unshow(named.docId)
  }

  private async store(payload: onStoreDocumentPayload): Promise<void> {
    const named = this.named(payload.documentName)
    if (!named) return
    try {
      await this.options.docs.flush(named.docId)
    } catch (error) {
      // The server that asked would only log it and go on with a document it believes kept. It is told here instead.
      this.report(error, payload.documentName)
    }
  }

  /** Looks at every update an account that may only suggest sends, before it is applied. */
  private async beforeMessage(payload: beforeHandleMessagePayload): Promise<void> {
    const who = whoOf(payload.connection.context)
    // Whoever may edit writes freely. Whoever may only read is seen to by the server itself.
    if (!who || who.access !== 'suggest') return
    const message = new IncomingMessage(payload.update)
    message.readVarString()
    if (message.readVarUint() !== MessageType.Sync) return
    const step = message.readVarUint()
    if (step !== SYNC_STEP2 && step !== SYNC_UPDATE) return
    const wrong = suggestionOnlyViolation(
      payload.connection.document,
      message.readVarUint8Array(),
      who.actor.account_id,
    )
    if (!wrong) return
    this.options.onRefused?.(who.actor, who.docId, wrong)
    // Thrown, so that the connection is closed and the update is not applied.
    throw new Error(`more than a suggestion: ${wrong}`)
  }

  /** Answers connections that ask for a document on a shared HTTP server. Returns what stops it. */
  attach(httpServer: HttpServer): () => void {
    const upgrade = (request: HttpRequest, socket: Duplex, head: Buffer): void => {
      let path: string | null
      try {
        path = new URL(request.url ?? '/', 'http://localhost').pathname
      } catch {
        path = null
      }
      // Anything else on this port is someone else's to answer.
      if (path !== COLLAB_PATH) return
      if (this.options.mayUpgrade && !this.options.mayUpgrade(request)) return void socket.destroy()
      this.sockets.handleUpgrade(request, socket, head, (ws) => {
        const connection = this.hocuspocus.handleConnection(ws, webRequestOf(request))
        ws.on('message', (data) => connection.handleMessage(bytesOf(data)))
        ws.on('close', (code, reason) =>
          connection.handleClose({ code, reason: reason.toString() }),
        )
        ws.on('pong', () => connection.touch())
      })
    }
    httpServer.on('upgrade', upgrade)
    return () => {
      httpServer.off('upgrade', upgrade)
      this.close()
    }
  }

  /**
   * Looks again at every open connection to a Space's documents — or to all
   * documents — and cuts off whoever may no longer see one. An account that
   * may no longer edit keeps its connection and writes nothing from now on.
   */
  async recheck(spaceId?: string): Promise<void> {
    for (const document of [...this.hocuspocus.documents.values()]) {
      const named = this.named(document.name)
      if (!named || (spaceId !== undefined && named.spaceId !== spaceId)) continue
      for (const connection of document.getConnections()) {
        const who = whoOf(connection.context)
        if (!who) continue
        const record = await this.options.docs.get(named.docId)
        const access = record ? await this.accessOf(who.actor, record) : 'none'
        if (access === 'none') {
          connection.close(REVOKED)
          continue
        }
        connection.readOnly =
          access === 'read' || (!!record && record.schema_version > who.clientVersion)
        who.access = access
      }
    }
  }

  /** Closes every open connection authenticated by a revoked device. */
  disconnectDevice(deviceId: string): void {
    for (const document of [...this.hocuspocus.documents.values()]) {
      for (const connection of document.getConnections()) {
        const who = whoOf(connection.context)
        if (who?.actor.device_id === deviceId) connection.close(REVOKED)
      }
    }
  }

  /** Cuts every connection to a document, keeps what was written, and lets go of it. */
  async evict(docId: string): Promise<void> {
    await this.options.docs.evict(docId)
    const mirror = this.mirrors.get(docId)
    if (mirror) {
      this.hocuspocus.closeConnections(mirror.name)
      await this.hocuspocus.unloadDocument(mirror)
    }
  }

  /** The documents that have a connection open. */
  openDocuments(): string[] {
    return [...this.hocuspocus.documents.values()].map((document) => document.name)
  }

  connectionCount(): number {
    return this.hocuspocus.getConnectionsCount()
  }

  close(): void {
    for (const document of this.hocuspocus.documents.values())
      this.hocuspocus.closeConnections(document.name)
    for (const socket of this.sockets.clients) socket.close()
    this.sockets.close()
  }
}
