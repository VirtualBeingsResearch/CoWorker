import { createReadStream, mkdirSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type {
  ApprovalWaterfall,
  DshAttachments,
  DshConnection,
  DshContext,
  DshLlm,
  DshSessionController,
  DshTools,
  DshWebServer,
  UserQuestionWaterfall,
} from './dsh/types.js'
import { serviceOf } from './dsh/service.js'
import {
  configForRpc,
  loadSecrets,
  normalizeConfig,
  persistConfig,
  resolveInitialConfig,
  setCoworkerToken,
  type CoworkerPluginConfig,
  type CoworkerSecrets,
} from './config.js'
import { createDshLlmAdapter } from './local/llmBridge.js'
import type { LocalCoworkerLauncher } from './local/processManager.js'
import { ProactiveHub, type HubEvent } from './bridge/proactiveHub.js'
import { ConnectionPool, type ConnectionPoolOptions } from './bridge/connectionPool.js'
import { CoworkerAgentOrchestrator } from './bridge/agentOrchestrator.js'
import { CrossNodeBridge } from './bridge/crossNodeBridge.js'
import { RoomMigrationOrchestrator } from './bridge/roomMigration.js'
import { createRpcHandler } from './rpc/endpoints.js'
import { ClientMessageStore } from './storage/clientStore.js'
import { MediaCache } from './storage/mediaCache.js'
import { StickerStore } from './storage/stickerStore.js'
import { HumanIdentityStore } from './storage/humanIdentity.js'

const EVENT_PATH = '/coworker/events'
const MEDIA_PATH = '/coworker/media'
const STICKER_PATH = '/coworker/stickers'
const HEARTBEAT_MS = 15_000
/** Files up to this size are cached automatically; larger ones stream through. */
const AUTO_CACHE_MAX_BYTES = 25 * 1024 * 1024
/**
 * Body cap for the fallback `/coworker` route.
 *
 * Attachments reach the Host as base64 inside one JSON envelope (the chunked
 * upload itself is Host→teammate traffic), so a 1 MiB cap would reject any
 * real photo or document. This matches the 20 MiB inline attachment limit
 * after base64 expansion, with envelope headroom.
 */
const FALLBACK_RPC_BODY_LIMIT_BYTES = 32 * 1024 * 1024

interface PluginLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

function loggerOf(ctx: DshContext): PluginLogger {
  const logger = ctx.logger
  if (logger) {
    return {
      info: (...args) => logger.info(...args),
      warn: (...args) => logger.warn(...args),
      error: (...args) => logger.error(...args),
    }
  }
  return { info: () => {}, warn: () => {}, error: () => {} }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function filenameFromDisposition(value: string | null): string {
  if (!value) return ''
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)
  if (extended?.[1]) {
    try {
      return decodeURIComponent(extended[1].trim())
    } catch {
      return extended[1].trim()
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"/i.exec(value) ?? /filename\s*=\s*([^;]+)/i.exec(value)
  return plain?.[1]?.trim() ?? ''
}

/**
 * Parse one RFC 7233 byte-range. Multi-range requests are rejected with 416,
 * which is the documented response for an unsatisfiable range.
 */
function parseByteRange(
  header: string,
  size: number,
): { start: number; end: number } | 'invalid' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return 'invalid'
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (!startRaw && !endRaw) return 'invalid'
  if (!startRaw) {
    const suffix = Number(endRaw)
    if (!Number.isFinite(suffix) || suffix <= 0 || size <= 0) return 'invalid'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(startRaw)
  const end = endRaw ? Number(endRaw) : size - 1
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return 'invalid'
  }
  return { start, end: Math.min(end, size - 1) }
}

function writeEvent(res: ServerResponse, event: HubEvent | { type: string; data?: unknown }): void {
  if (res.writableEnded || res.destroyed) return
  const data = 'data' in event ? event.data : undefined
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(data ?? {})}\n\n`)
}

export interface CoworkerHostRuntimeOptions {
  /** Test seam: use a deterministic transport factory instead of the network. */
  readonly createTransport?: ConnectionPoolOptions['createTransport']
  /** Test seam: use a fake local child launcher. */
  readonly launcher?: LocalCoworkerLauncher
  /** Test seam: inject an in-memory Client cache instead of the SQLite file. */
  readonly clientStore?: ClientMessageStore
  /** Test seam: inject an isolated media cache directory. */
  readonly mediaCache?: MediaCache
  /** Test seam: inject an isolated sticker collection. */
  readonly stickerStore?: StickerStore
  /** Test seam: inject an initialized human identity store. */
  readonly humanIdentity?: HumanIdentityStore
}

/**
 * Mount the Coworker Host: transports, local child, proactive fan-out, RPC,
 * client SSE, tools, and approval hooks.
 */
export class CoworkerHost {
  private configValue: CoworkerPluginConfig
  private readonly ctx: DshContext
  private readonly logger: PluginLogger
  private readonly hub: ProactiveHub
  private readonly pool: ConnectionPool
  private readonly orchestrator: CoworkerAgentOrchestrator
  private readonly humanIdentity: HumanIdentityStore
  private readonly crossNodeBridge: CrossNodeBridge
  private readonly roomMigration: RoomMigrationOrchestrator
  private readonly clientStore: ClientMessageStore
  private readonly mediaCache: MediaCache
  private readonly stickerStore: StickerStore
  private readonly clients = new Set<ServerResponse>()
  private secrets: CoworkerSecrets = { tokens: {}, adminTokens: {} }
  private ready: Promise<void>
  private readonly disposers: Array<() => void | Promise<void>> = []
  private disposed = false

  constructor(ctx: DshContext, rawConfig: unknown, runtime: CoworkerHostRuntimeOptions = {}) {
    this.ctx = ctx
    this.logger = loggerOf(ctx)
    this.configValue = resolveInitialConfig(rawConfig)
    const cacheRoot = path.join(this.configValue.dshHome, 'coworker', 'cache')
    mkdirSync(cacheRoot, { recursive: true })
    this.clientStore =
      runtime.clientStore ?? new ClientMessageStore(path.join(cacheRoot, 'client.sqlite'))
    this.mediaCache =
      runtime.mediaCache ?? new MediaCache({ cacheDir: path.join(cacheRoot, 'media') })
    this.stickerStore =
      runtime.stickerStore ?? new StickerStore({ directory: path.join(cacheRoot, 'stickers') })
    const workspaceRoot = process.cwd()
    const llm = createDshLlmAdapter({
      get llm() {
        return serviceOf<DshLlm>(ctx, 'llm')
      },
      get attachments() {
        return serviceOf<DshAttachments>(ctx, 'attachments')
      },
      get sessionController() {
        return serviceOf<DshSessionController>(ctx, 'sessionController')
      },
    })
    this.hub = new ProactiveHub({
      displayName: (id) =>
        this.configValue.coworkers.find((coworker) => coworker.id === id)?.displayName ?? id,
      toast: this.configValue.notifications.toast,
      channelNotifications: this.configValue.channelNotifications,
      silentMentionAll: this.configValue.silentMentionAll,
      userName: this.configValue.userProfile.name,
      store: this.clientStore,
      onCommand: (coworkerId, payload) => this.orchestrator.handleCommand(coworkerId, payload),
      onSessionMessage: (coworkerId, payload) =>
        this.orchestrator.handleSessionMessage(coworkerId, payload),
      onMessage: (message) => this.orchestrator.handleIncomingMessage(message),
    })
    this.pool = new ConnectionPool({
      config: this.configValue,
      ctx,
      hub: this.hub,
      secrets: this.secrets,
      workspaceRoot,
      ...(llm ? { llm } : {}),
      logger: this.logger,
      ...(runtime.createTransport ? { createTransport: runtime.createTransport } : {}),
      ...(runtime.launcher ? { launcher: runtime.launcher } : {}),
    })
    this.orchestrator = new CoworkerAgentOrchestrator({
      ctx,
      config: this.configValue,
      pool: this.pool,
      hub: this.hub,
      logger: this.logger,
    })
    this.humanIdentity =
      runtime.humanIdentity ?? new HumanIdentityStore({ ctx, dshHome: this.configValue.dshHome })
    this.crossNodeBridge = new CrossNodeBridge({
      pool: this.pool,
      hub: this.hub,
      logger: this.logger,
    })
    this.roomMigration = new RoomMigrationOrchestrator({
      pool: this.pool,
      bridge: this.crossNodeBridge,
      hub: this.hub,
      logger: this.logger,
    })
    this.registerInfrastructure()
    this.ready = this.initialize()
  }

  /** Current in-memory configuration (hot-updated after every save). */
  get config(): CoworkerPluginConfig {
    return this.configValue
  }

  /**
   * Persist one config patch and immediately adopt it across every runtime
   * component: no DSH restart is needed for a new or edited teammate.
   */
  private async saveConfig(
    next: Record<string, unknown>,
  ): Promise<{ persisted: boolean; restartRequired: boolean }> {
    const normalized = normalizeConfig({ ...next, dshHome: this.configValue.dshHome })
    const result = await persistConfig(this.ctx, configForRpc(normalized), this.configValue.dshHome)
    await this.applyConfig(normalized)
    return { persisted: result.persisted, restartRequired: false }
  }

  private async applyConfig(next: CoworkerPluginConfig): Promise<void> {
    this.configValue = next
    this.hub.applyConfig({
      displayName: (id) =>
        this.configValue.coworkers.find((coworker) => coworker.id === id)?.displayName ?? id,
      toast: next.notifications.toast,
      channelNotifications: next.channelNotifications,
      silentMentionAll: next.silentMentionAll,
      userName: next.userProfile.name,
    })
    try {
      await this.pool.applyConfig(next, this.secrets)
    } catch (error) {
      this.logger.error(
        `Coworker hot config apply failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    this.orchestrator.applyConfig(next)
  }

  private registerInfrastructure(): void {
    this.orchestrator.attachHooks()
    this.withService('tools', (scope) => {
      this.orchestrator.registerTools(serviceOf<DshTools>(scope, 'tools'))
    })
    this.withService('webServer', (scope) => {
      this.registerSse(scope)
      this.registerMedia(scope)
      this.registerStickers(scope)
    })
    // The RPC registry registers its physical route through the caller's
    // webServer, so the injected scope must carry both services.
    this.withServices(['connection', 'webServer'], (scope) => this.registerRpc(scope))
  }

  /**
   * Run once the named services are available. Cordis delays `inject` callbacks
   * until activation order satisfies them; profiles without the capability
   * simply never run the callback.
   */
  private withService(name: string, run: (scope: DshContext) => void): void {
    this.withServices([name], run)
  }

  private withServices(names: readonly string[], run: (scope: DshContext) => void): void {
    if (typeof this.ctx.inject === 'function') {
      this.disposers.push(
        this.ctx.inject(names, (scope) => {
          if (!names.every((name) => serviceOf(scope, name) !== undefined)) return
          run(scope)
        }),
      )
      return
    }
    if (names.every((name) => serviceOf(this.ctx, name) !== undefined)) run(this.ctx)
  }

  private registerSse(scope: DshContext): void {
    const webServer = serviceOf<DshWebServer>(scope, 'webServer')
    if (!webServer) return
    const dispose = webServer.register({
      kind: 'prefix',
      path: EVENT_PATH,
      handler: (req, res) => {
        const rejection = serviceOf<DshConnection>(this.ctx, 'connection')?.requestRejection({
          headers: req.headers,
        })
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')
        this.clients.add(res)
        writeEvent(res, { type: 'coworker.ready', data: { at: new Date().toISOString() } })
        const unsubscribe = this.hub.subscribe((event) => writeEvent(res, event))
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, HEARTBEAT_MS)
        heartbeat.unref?.()
        const close = (): void => {
          clearInterval(heartbeat)
          unsubscribe()
          this.clients.delete(res)
          if (!res.writableEnded) res.end()
        }
        req.on('close', close)
        req.on('error', close)
      },
    })
    this.disposers.push(dispose)
  }

  /** Browser-trust admission shared by the SSE and binary routes. */
  private rejected(req: IncomingMessage, res: ServerResponse): boolean {
    const rejection = serviceOf<DshConnection>(this.ctx, 'connection')?.requestRejection({
      headers: req.headers,
    })
    if (rejection === undefined) return false
    res.writeHead(rejection)
    res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
    return true
  }

  private registerMedia(scope: DshContext): void {
    const webServer = serviceOf<DshWebServer>(scope, 'webServer')
    if (!webServer) return
    const dispose = webServer.register({
      kind: 'prefix',
      path: MEDIA_PATH,
      handler: (req, res) => this.handleMedia(req, res),
    })
    this.disposers.push(dispose)
  }

  private registerStickers(scope: DshContext): void {
    const webServer = serviceOf<DshWebServer>(scope, 'webServer')
    if (!webServer) return
    const dispose = webServer.register({
      kind: 'prefix',
      path: STICKER_PATH,
      handler: (req, res) => this.handleSticker(req, res),
    })
    this.disposers.push(dispose)
  }

  private handleSticker(req: IncomingMessage, res: ServerResponse): void {
    if (this.rejected(req, res)) return
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const stickerId = safeDecode(
      pathname.slice(STICKER_PATH.length).replace(/^\/+/, '').split('/')[0] ?? '',
    )
    const binary = stickerId ? this.stickerStore.readBinary(stickerId) : null
    if (!binary) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('sticker not found')
      return
    }
    res.writeHead(200, {
      'content-type': binary.record.mediaType,
      'content-length': String(binary.data.byteLength),
      // Sticker ids are immutable, so a browser may cache them indefinitely.
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    })
    if (method === 'HEAD') res.end()
    else res.end(binary.data)
    return
  }

  /**
   * `GET /coworker/media/:coworkerId/:roomId/:attachmentId`
   *
   * Cached files are streamed from disk with full `Range` support. Uncached
   * files are fetched from the teammate and cached when small. An archived
   * (left/kicked) room may only serve files that were downloaded before the
   * archive; everything else is `410 Gone`, matching the local-first policy.
   */
  private async handleMedia(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.rejected(req, res)) return
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const segments = pathname
      .slice(MEDIA_PATH.length)
      .replace(/^\/+/, '')
      .split('/')
      .map((segment) => safeDecode(segment))
    const [coworkerId, roomId, attachmentId] = segments
    if (!coworkerId || !roomId || !attachmentId) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('attachment not found')
      return
    }
    const key = this.mediaCache.keyFor(coworkerId, roomId, attachmentId)
    const cached = this.mediaCache.get(key)
    if (cached) {
      this.serveFile(req, res, cached.localPath, cached.mediaType, cached.filename)
      return
    }
    const archived = this.clientStore.isArchived(coworkerId, `room:${roomId}`)
    if (archived) {
      res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('attachment is not available in this archived room')
      return
    }
    const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
    let fetched: Awaited<ReturnType<ConnectionPool['fetchRoomAttachment']>>
    try {
      fetched = await this.pool.fetchRoomAttachment(coworkerId, roomId, attachmentId, range)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.warn(`media proxy ${coworkerId}/${roomId}/${attachmentId} failed: ${message}`)
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('media fetch failed')
      return
    }
    if (!fetched.supported || !fetched.response) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('attachment is unavailable')
      return
    }
    const response = fetched.response
    const mediaType =
      response.headers.get('content-type')?.split(';', 1)[0]?.trim() || 'application/octet-stream'
    const filename =
      filenameFromDisposition(response.headers.get('content-disposition')) || attachmentId
    const body = Buffer.from(response.body)
    // A remote 206 is already a partial response; forward it without caching
    // so a large video starts immediately.
    if (response.status === 206 && range) {
      this.sendBuffer(req, res, body, 206, mediaType, filename, {
        'content-range': response.headers.get('content-range') ?? undefined,
      })
      return
    }
    if (body.byteLength <= AUTO_CACHE_MAX_BYTES) {
      const entry = this.mediaCache.putBuffer(
        { coworkerId, roomId, attachmentId, filename, mediaType },
        body,
      )
      this.serveFile(req, res, entry.localPath, entry.mediaType, entry.filename)
      return
    }
    this.sendBuffer(req, res, body, 200, mediaType, filename, {})
  }

  private serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    mediaType: string,
    filename: string,
  ): void {
    let size: number
    try {
      size = statSync(filePath).size
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('attachment is unavailable')
      return
    }
    const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
    const parsed = range ? parseByteRange(range, size) : null
    if (parsed === 'invalid') {
      res.writeHead(416, {
        'content-range': `bytes */${size}`,
        'accept-ranges': 'bytes',
      })
      res.end()
      return
    }
    const headers: Record<string, string> = {
      'content-type': mediaType,
      'accept-ranges': 'bytes',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    }
    if (parsed) {
      headers['content-range'] = `bytes ${parsed.start}-${parsed.end}/${size}`
      headers['content-length'] = String(parsed.end - parsed.start + 1)
    } else {
      headers['content-length'] = String(size)
    }
    res.writeHead(parsed ? 206 : 200, headers)
    if ((req.method ?? 'GET').toUpperCase() === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(
      filePath,
      parsed ? { start: parsed.start, end: parsed.end } : {},
    )
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy()
    })
    stream.pipe(res)
  }

  private sendBuffer(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
    status: number,
    mediaType: string,
    filename: string,
    extra: Record<string, string | undefined>,
  ): void {
    const headers: Record<string, string> = {
      'content-type': mediaType,
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'x-content-type-options': 'nosniff',
      ...(status === 206 ? { 'accept-ranges': 'bytes' } : {}),
    }
    if (status !== 206) headers['accept-ranges'] = 'bytes'
    for (const [name, value] of Object.entries(extra)) {
      if (value) headers[name] = value
    }
    headers['content-length'] = String(body.byteLength)
    res.writeHead(status, headers)
    if ((req.method ?? 'GET').toUpperCase() === 'HEAD') res.end()
    else res.end(body)
  }

  private registerRpc(scope: DshContext): void {
    const connection = serviceOf<DshConnection>(scope, 'connection')
    if (!connection) return
    const handler = createRpcHandler({
      ctx: this.ctx,
      getConfig: () => this.configValue,
      pool: this.pool,
      hub: this.hub,
      orchestrator: this.orchestrator,
      clientStore: this.clientStore,
      mediaCache: this.mediaCache,
      stickerStore: this.stickerStore,
      humanIdentity: this.humanIdentity,
      crossNodeBridge: this.crossNodeBridge,
      roomMigration: this.roomMigration,
      tokenConfigured: (id) => Boolean(this.secrets.tokens[id]),
      adminTokenConfigured: (id) => Boolean(this.secrets.adminTokens[id]),
      saveConfig: (next) => this.saveConfig(next),
      saveToken: async (id, token, kind) => {
        await setCoworkerToken(this.ctx, id, token, kind)
        this.secrets = await loadSecrets(this.ctx)
        await this.pool.refreshSecrets(this.secrets)
      },
      refreshSecrets: async () => {
        this.secrets = await loadSecrets(this.ctx)
        await this.pool.refreshSecrets(this.secrets)
      },
      logger: this.logger,
    })
    let dispose: () => void | Promise<void>
    try {
      dispose = connection.rpc.handle('/coworker', async (endpoint, payload, signal, peer) => {
        await this.ready.catch(() => undefined)
        return handler(endpoint, payload, signal, peer)
      })
    } catch {
      // Some DSH compositions bind the Connection service to a context that
      // cannot read `webServer`; mount the same JSON envelope route directly.
      this.registerManualRpc(scope, connection, handler)
      return
    }
    this.disposers.push(() => Promise.resolve(dispose()).then(() => undefined))
  }

  /**
   * Compatible fallback for the generic Connection RPC route.
   *
   * It applies the same browser-trust admission and client-request envelope as
   * `connection.rpc.handle`, so the Client transport sees no difference.
   */
  private registerManualRpc(
    scope: DshContext,
    connection: DshConnection,
    handler: ReturnType<typeof createRpcHandler>,
  ): void {
    const webServer = serviceOf<DshWebServer>(scope, 'webServer')
    if (!webServer) return
    const dispose = webServer.register({
      kind: 'prefix',
      path: '/coworker',
      handler: async (req, res) => {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(404)
          res.end()
          return
        }
        const endpoint = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.slice(
          '/coworker/'.length,
        )
        if (!endpoint || endpoint.includes('/')) {
          res.writeHead(404)
          res.end()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
          size += buffer.byteLength
          if (size > FALLBACK_RPC_BODY_LIMIT_BYTES) {
            res.writeHead(413)
            res.end()
            return
          }
          chunks.push(buffer)
        }
        let body: Record<string, unknown>
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        } catch {
          res.writeHead(400)
          res.end('body is not JSON')
          return
        }
        const rpcId = typeof body['rpcId'] === 'string' ? body['rpcId'] : 'invalid-request'
        const method = typeof body['method'] === 'string' ? body['method'] : ''
        if (body['type'] !== 'client-request' || method !== endpoint) {
          const payload = JSON.stringify({
            type: 'server-response',
            rpcId,
            result: {
              ok: false,
              error: {
                code: 'gateway/bad-request',
                message: 'invalid client-request message',
                details: {},
              },
            },
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(payload)
          return
        }
        await this.ready.catch(() => undefined)
        const result = await handler(endpoint, body['payload'], new AbortController().signal)
        const payload = JSON.stringify({ type: 'server-response', rpcId, result })
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(payload)
      },
    })
    this.disposers.push(dispose)
  }

  private async initialize(): Promise<void> {
    try {
      await this.humanIdentity.initialize().catch((error: unknown) => {
        this.logger.error(
          `Human identity initialization failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
      this.secrets = await loadSecrets(this.ctx)
      await this.pool.refreshSecrets(this.secrets)
      await this.pool.start()
      // Peer metadata only decorates federation badges; a slow or legacy
      // teammate must not delay Host readiness.
      void this.crossNodeBridge.refreshPeersCache().catch(() => undefined)
      // Credentials may be mounted after this plugin (activation order); adopt
      // the record as soon as the service becomes available.
      this.withService('credentials', () => {
        void loadSecrets(this.ctx).then(async (secrets) => {
          this.secrets = secrets
          await this.pool.refreshSecrets(secrets)
        })
      })
      this.logger.info(
        `Coworker plugin ready: ${this.pool.list().filter((item) => item.online).length} online teammate(s)`,
      )
    } catch (error) {
      this.logger.error(
        `Coworker plugin initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** Read-only snapshot for tests and diagnostics. */
  async snapshot(): Promise<Record<string, unknown>> {
    await this.ready.catch(() => undefined)
    return {
      config: configForRpc(this.config),
      coworkers: this.pool.list(),
      hub: this.hub.baseline(),
      stickers: this.stickerStore.list(),
      cacheStats: this.mediaCache.stats(),
      capabilities: await this.orchestrator.capabilities().catch(() => ({
        presets: [],
        subagents: [],
      })),
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    // Release HTTP/RPC routes, hooks, and Cordis scopes synchronously BEFORE
    // awaiting async child teardown so a Cordis hot-reload never collides on
    // duplicate `/coworker` routes or tears down the replacement instance's routes.
    for (const client of [...this.clients]) {
      if (!client.writableEnded) client.end()
    }
    this.clients.clear()
    this.orchestrator.dispose()
    this.crossNodeBridge.dispose()
    const pendingAsyncDisposers: Array<Promise<unknown>> = []
    for (const dispose of this.disposers.splice(0)) {
      try {
        const result = dispose()
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          pendingAsyncDisposers.push(Promise.resolve(result).catch(() => undefined))
        }
      } catch {
        // A disposer that already ran is harmless.
      }
    }
    await Promise.all([this.pool.stopAll().catch(() => undefined), ...pendingAsyncDisposers])
    try {
      this.clientStore.close()
    } catch {
      // A store that closed during a failed migration is harmless on teardown.
    }
  }
}

export interface AppliedCoworkerPlugin {
  readonly dispose: () => Promise<void>
  readonly snapshot: () => Promise<Record<string, unknown>>
}

/** Apply the Host half and return the runtime handle (used by the package entry). */
export function applyCoworkerHost(ctx: DshContext, config: unknown): AppliedCoworkerPlugin {
  const host = new CoworkerHost(ctx, config)
  const dispose = (): Promise<void> => host.dispose()
  ctx.effect(
    () => () => {
      void host.dispose()
    },
    'coworker: host',
  )
  // A Cordis dispose hook is registered as well; dispose() is idempotent.
  try {
    ctx.on('dispose', (() => {
      void host.dispose()
    }) as never)
  } catch {
    // Older Cordis surfaces may not expose a generic dispose listener.
  }
  return { dispose, snapshot: () => host.snapshot() }
}

export type { ApprovalWaterfall, UserQuestionWaterfall }
