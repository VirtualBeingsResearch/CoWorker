import type { ServerResponse } from 'node:http'
import { rmSync } from 'node:fs'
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
import { createRpcHandler } from './rpc/endpoints.js'
import type { CoworkerTransport } from './transport/types.js'
import { HumanImActions } from './im/actions.js'
import { HumanImIdentityStore } from './im/identity.js'
import { createHumanImRuntime, type HumanImRuntime } from './im/runtime.js'

const A2A_PATH = '/a2a'
const A2A_BODY_LIMIT_BYTES = 16 * 1024 * 1024
const EVENT_PATH = '/coworker/events'
const HEARTBEAT_MS = 15_000
/** Body cap for the fallback `/coworker` RPC envelope. */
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
  /** Test seam: inject an initialized HumanImNode identity store. */
  readonly humanImIdentity?: HumanImIdentityStore
  /** Test seam: inject a fully initialized HumanImNode runtime. */
  readonly humanImRuntime?: HumanImRuntime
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
  private readonly humanImIdentity: HumanImIdentityStore
  private humanImRuntime: HumanImRuntime | null = null
  private humanActions?: ReturnType<typeof HumanImActions>
  private readonly ownedTransports = new Map<string, { id: string; transport: CoworkerTransport }>()
  private unsubscribeHumanImEvents: (() => void) | null = null
  private readonly clients = new Set<ServerResponse>()
  private secrets: CoworkerSecrets = { tokens: {}, adminTokens: {} }
  private ready: Promise<void>
  private readonly disposers: Array<() => void | Promise<void>> = []
  private disposed = false

  constructor(ctx: DshContext, rawConfig: unknown, runtime: CoworkerHostRuntimeOptions = {}) {
    this.ctx = ctx
    this.logger = loggerOf(ctx)
    this.configValue = resolveInitialConfig(rawConfig)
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
      onOwnedConnection: async (card, register, transport, id) => {
        const im = this.humanImRuntime
        if (!im || this.disposed) return
        await register(await im.pairingCode())
        // Name the peer after the teammate so lists never show a bare node id.
        const name =
          this.pool.list().find((item) => item.id === id)?.displayName ?? `coworker:${id}`
        const peer = await im.addPeer(card, name)
        for (const [node, route] of this.ownedTransports) {
          if (route.id === id) this.ownedTransports.delete(node)
        }
        this.ownedTransports.set(peer.node_id, { id, transport })
      },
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
    this.humanImIdentity =
      runtime.humanImIdentity ??
      new HumanImIdentityStore({ ctx, dshHome: this.configValue.dshHome })
    this.humanImRuntime = runtime.humanImRuntime ?? null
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
      this.registerA2a(scope)
      this.registerSse(scope)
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

  private async openHumanImRuntime(): Promise<HumanImRuntime> {
    const publicUrl = process.env['DSH_IM_PUBLIC_URL']?.trim()
    return createHumanImRuntime({
      dataDir: this.configValue.dshHome,
      identity: this.humanImIdentity,
      name: this.configValue.userProfile.name,
      endpoints: publicUrl ? [publicUrl] : [],
      transport: async (peer, request) => {
        const owned = this.ownedTransports.get(peer.node_id)
        if (!owned || !this.pool.statusOf(owned.id)?.online) return false
        const headers: Record<string, string> = {}
        request.headers.forEach((value, key) => {
          headers[key] = value
        })
        const response = await owned.transport.fetch('/a2a', {
          method: 'POST',
          headers,
          body: request.body,
        })
        if (response.status < 200 || response.status >= 300)
          throw new Error(`im_transport_http_${response.status}`)
      },
    })
  }

  private watchHumanImRuntime(runtime: HumanImRuntime): void {
    this.humanActions = HumanImActions(runtime)
    this.unsubscribeHumanImEvents?.()
    this.unsubscribeHumanImEvents = runtime.onEnvelope((envelope) => {
      for (const client of this.clients) writeEvent(client, { type: 'im.event', data: envelope })
    })
  }

  /** Public IM ingress; the raw bytes are authenticated before JSON parsing. */
  private registerA2a(scope: DshContext): void {
    const webServer = serviceOf<DshWebServer>(scope, 'webServer')
    if (!webServer) return
    const dispose = webServer.register({
      kind: 'exact',
      path: A2A_PATH,
      handler: async (req, res) => {
        const runtime = this.humanImRuntime
        if (!runtime) {
          res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'human_im_unavailable' }))
          return
        }
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          res.writeHead(405, { allow: 'POST' })
          res.end()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        try {
          for await (const value of req) {
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
            size += chunk.byteLength
            if (size > A2A_BODY_LIMIT_BYTES) {
              res.writeHead(413)
              res.end()
              req.destroy()
              return
            }
            chunks.push(chunk)
          }
          const raw = Buffer.concat(chunks, size)
          const headers = new Headers()
          for (const name of ['x-im-node-id', 'x-im-timestamp', 'x-im-signature']) {
            const value = req.headers[name]
            if (typeof value === 'string') headers.set(name, value)
          }
          const result = await runtime.receive(raw, headers)
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(JSON.stringify(result))
        } catch (error) {
          const status = Number((error as { status?: unknown })?.status)
          const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
          res.writeHead(code, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(
            JSON.stringify({ error: code === 500 ? 'im_receive_failed' : 'invalid_im_request' }),
          )
        }
      },
    })
    this.disposers.push(dispose)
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

  private async callImRpc(endpoint: string, payload: Record<string, unknown>): Promise<unknown> {
    let runtime = this.humanImRuntime
    if (!runtime) throw new Error('human_im_unavailable')
    const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
    switch (endpoint) {
      case 'im.getNode':
        return {
          ...this.humanImIdentity.getPublicInfo(),
          ...runtime.publicIdentity,
          settings: runtime.settings(),
        }
      case 'im.getSettings':
        return runtime.settings()
      case 'im.updateSettings': {
        const settings = (payload['settings'] ?? payload) as Record<string, unknown>
        const updated = await runtime.configure(settings)
        await this.humanImIdentity.updateCapabilities(updated.capabilities)
        return updated
      }
      case 'im.exportPairing':
      case 'im.pairingCode':
        return { pairing_code: await runtime.pairingCode(), card: await runtime.card() }
      case 'im.exportIdentity': {
        const passphrase = text(payload['passphrase'])
        if (!passphrase) throw new Error('identity_passphrase_required')
        return this.humanImIdentity.exportEncrypted(passphrase)
      }
      case 'im.importIdentity': {
        const bundle = text(payload['bundle'])
        const passphrase = text(payload['passphrase'])
        if (!bundle || !passphrase) throw new Error('identity_bundle_and_passphrase_required')
        const identity = await this.humanImIdentity.importEncrypted(bundle, passphrase)
        await runtime.close()
        this.humanImRuntime = runtime = await this.openHumanImRuntime()
        this.watchHumanImRuntime(runtime)
        return { identity, settings: runtime.settings() }
      }
      case 'im.listPeers':
        return runtime.listPeers()
      case 'im.probePeer': {
        const nodeId = text(payload['node_id'])
        if (!nodeId) throw new Error('im_peer_node_id_required')
        return runtime.probePeer(nodeId)
      }
      case 'im.addPeer': {
        const pairingCode = text(payload['pairing_code'])
        const card = payload['card']
        if (pairingCode) return runtime.addPeer(pairingCode, text(payload['name']))
        if (card && typeof card === 'object' && !Array.isArray(card)) {
          return runtime.addPeer(card as Record<string, unknown>, text(payload['name']))
        }
        throw new Error('im_pairing_code_or_card_required')
      }
      case 'im.updatePeer': {
        const nodeId = text(payload['node_id'])
        if (!nodeId) throw new Error('im_peer_node_id_required')
        const patch: Parameters<HumanImRuntime['updatePeer']>[1] = {}
        if (typeof payload['enabled'] === 'boolean') patch.enabled = payload['enabled']
        if (typeof payload['allow_relay'] === 'boolean') patch.allow_relay = payload['allow_relay']
        if (typeof payload['endpoint'] === 'string') patch.endpoint = payload['endpoint']
        if (typeof payload['relay_url'] === 'string') patch.relay_url = payload['relay_url']
        if (typeof payload['relay_token'] === 'string' || payload['relay_token'] === null) {
          patch.relay_token = payload['relay_token'] as string | null
        }
        return runtime.updatePeer(nodeId, patch)
      }
      case 'im.removePeer': {
        const nodeId = text(payload['node_id'])
        this.ownedTransports.delete(nodeId)
        return runtime.removePeer(nodeId)
      }
      case 'im.resetLocalData': {
        const includeIdentity = payload['include_identity'] === true
        const previous = this.humanImRuntime
        this.humanImRuntime = null
        if (previous) await previous.close()
        // Runtime data: rooms, messages, invites, attachments per node id.
        rmSync(path.join(this.configValue.dshHome, 'im'), {
          recursive: true,
          force: true,
        })
        if (includeIdentity) await this.humanImIdentity.reset()
        await this.humanImIdentity.initialize()
        const fresh = await this.openHumanImRuntime()
        this.humanImRuntime = fresh
        this.watchHumanImRuntime(fresh)
        // The old node id is gone; paired peers must pair again from scratch.
        this.ownedTransports.clear()
        return {
          node_id: fresh.publicIdentity.node_id,
          identity_reset: includeIdentity,
        }
      }
      default:
        if (this.humanActions) return this.humanActions.call(endpoint, payload)
        throw new Error(`unknown_im_rpc_endpoint:${endpoint}`)
    }
  }

  private registerRpc(scope: DshContext): void {
    const connection = serviceOf<DshConnection>(scope, 'connection')
    if (!connection) return
    const handler = createRpcHandler({
      ctx: this.ctx,
      getConfig: () => this.configValue,
      pool: this.pool,
      orchestrator: this.orchestrator,
      imRpc: (endpoint, payload) => this.callImRpc(endpoint, payload),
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
      try {
        await this.humanImIdentity.initialize()
        this.humanImRuntime ??= await this.openHumanImRuntime()
        this.watchHumanImRuntime(this.humanImRuntime)
      } catch (error) {
        this.logger.error(
          `Human IM runtime initialization failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      this.secrets = await loadSecrets(this.ctx)
      await this.pool.refreshSecrets(this.secrets)
      await this.pool.start()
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
    this.unsubscribeHumanImEvents?.()
    this.unsubscribeHumanImEvents = null
    this.orchestrator.dispose()
    this.humanActions = undefined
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
    await Promise.all([
      this.pool.stopAll().catch(() => undefined),
      this.humanImRuntime?.close().catch(() => undefined),
      ...pendingAsyncDisposers,
    ])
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
