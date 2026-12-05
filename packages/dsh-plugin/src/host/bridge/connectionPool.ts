import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createTransport } from '../transport/index.js'
import {
  TransportError,
  TransportHttpError,
  type CoworkerTransport,
  type TransportDiagnosis,
  type TransportResponse,
} from '../transport/types.js'
import type { DshContext } from '../dsh/types.js'
import type { CoworkerConfig, CoworkerPluginConfig, CoworkerSecrets } from '../config.js'
import type { LlmAdapter } from '../local/llmBridge.js'
import {
  LocalCoworkerManager,
  type LocalCoworkerDiagnosis,
  type LocalCoworkerLauncher,
} from '../local/processManager.js'
import type { ProactiveMessage, ProactiveHub, HubStatus } from './proactiveHub.js'

const RECONNECT_INTERVAL_MS = 30_000
const MAX_ATTACHMENTS = 5
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const WORKBENCH_PROTOCOL_VERSION = 2

export interface CoworkerConnectionStatus {
  readonly id: string
  readonly displayName: string
  readonly mode: CoworkerConfig['mode']
  readonly baseUrl: string
  readonly enabled: boolean
  readonly online: boolean
  readonly status: HubStatus
  readonly participantId: string | null
  readonly registrationId: string | null
  readonly latencyMs: number | null
  readonly detail: string | null
  readonly permissionsMode: CoworkerConfig['permissionsMode']
  readonly approvalsReviewer: CoworkerConfig['approvalsReviewer']
  readonly actorId: string
  readonly local: LocalCoworkerDiagnosis | null
}

export interface CoworkerAttachment {
  readonly filename: string
  readonly media_type: string
  readonly data: string
}

export interface DshModelEntry {
  readonly id: string
  readonly name: string
}

export interface DshProviderCatalog {
  readonly id: string
  readonly name: string
  readonly models: readonly DshModelEntry[]
}

/** Live provider/model catalog used by Settings to pick a local child's model. */
export interface DshModelsCatalog {
  readonly defaultModel: { readonly provider: string; readonly model: string } | null
  readonly providers: readonly DshProviderCatalog[]
}

export interface SendTextInput {
  readonly text: string
  readonly channelId: string
  readonly attachments?: readonly CoworkerAttachment[]
  readonly quote?: string
}

export interface ConnectionPoolOptions {
  readonly config: CoworkerPluginConfig
  readonly ctx: DshContext
  readonly hub: ProactiveHub
  readonly secrets: CoworkerSecrets
  readonly workspaceRoot?: string
  readonly llm?: LlmAdapter
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
  readonly createTransport?: (options: {
    baseUrl: string
    token: string
    mode: 'direct' | 'relay' | 'local'
    developmentMode: boolean
  }) => CoworkerTransport
  readonly launcher?: LocalCoworkerLauncher
  readonly now?: () => Date
}

interface RuntimeConnection {
  config: CoworkerConfig
  transport: CoworkerTransport | null
  local: LocalCoworkerManager | null
  participantId: string | null
  registrationId: string | null
  spriteAlias: string | null
  sse: { close(): void } | null
  spriteSse: { close(): void } | null
  spriteAbort: AbortController | null
  status: HubStatus
  latencyMs: number | null
  detail: string | null
  adminToken: string | null
  token: string | null
  unsubscribeLocal: (() => void) | null
  /** Human-readable identity reported by the teammate's `/status` endpoint. */
  identityName: string | null
  /** Default model reported by the teammate, when it exposes one. */
  modelName: string | null
}

function adminTokenOf(secrets: CoworkerSecrets, id: string): string | null {
  return secrets.adminTokens[id] ?? null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether saving this teammate requires dropping the existing transport.
 * Permission and approval changes stay in effect without a reconnect; identity
 * and endpoint changes need a fresh registration.
 */
function connectionTargetChanged(previous: CoworkerConfig, next: CoworkerConfig): boolean {
  if (previous.mode !== next.mode) return true
  if (previous.displayName !== next.displayName || previous.actorId !== next.actorId) return true
  if (next.mode === 'local') {
    return (
      previous.dataDir !== next.dataDir ||
      previous.autoStart !== next.autoStart ||
      previous.localPort !== next.localPort
    )
  }
  return previous.baseUrl !== next.baseUrl || previous.developmentMode !== next.developmentMode
}

/** Owns every enabled teammate connection and its one long-lived SSE stream. */
export class ConnectionPool {
  private readonly options: ConnectionPoolOptions
  private config: CoworkerPluginConfig
  private readonly connections = new Map<string, RuntimeConnection>()
  private readonly enabled = new Set<string>()
  private retryTimer: NodeJS.Timeout | null = null
  private stopped = false
  private applyQueue: Promise<void> = Promise.resolve()

  constructor(options: ConnectionPoolOptions) {
    this.options = options
    this.config = options.config
    for (const coworker of options.config.coworkers) {
      if (coworker.enabled) this.enabled.add(coworker.id)
    }
  }

  private get hub(): ProactiveHub {
    return this.options.hub
  }

  private conn(id: string): RuntimeConnection | undefined {
    return this.connections.get(id)
  }

  /** Human sender name shown in rooms and used as the optimistic chat author. */
  userDisplayName(): string {
    return this.config.userProfile.name.trim() || this.config.displayName.trim() || 'You'
  }

  /** Cached identity/model metadata for one teammate, or nulls when unknown. */
  identityInfo(id: string): { identityName: string | null; modelName: string | null } {
    const conn = this.conn(id)
    return {
      identityName: conn?.identityName ?? null,
      modelName: conn?.modelName ?? null,
    }
  }

  /**
   * Best-effort refresh of the teammate's `/status` identity and default model.
   * Failures keep the connection alive and simply leave the previous metadata.
   */
  async refreshIdentity(
    id: string,
  ): Promise<{ identityName: string | null; modelName: string | null }> {
    const conn = this.conn(id)
    const transport = conn?.transport
    if (!conn || !transport) return this.identityInfo(id)
    try {
      const response = await transport.fetch('/status')
      if (response.status < 200 || response.status > 299) return this.identityInfo(id)
      let body: Record<string, unknown> = {}
      try {
        body = response.json<Record<string, unknown>>()
      } catch {
        return this.identityInfo(id)
      }
      if (!isRecord(body)) return this.identityInfo(id)
      const identity = isRecord(body['identity']) ? body['identity'] : {}
      const modelConfig = isRecord(body['model_config']) ? body['model_config'] : {}
      const identityName =
        (typeof identity['name'] === 'string' && identity['name'].trim()) ||
        (typeof body['name'] === 'string' && body['name'].trim()) ||
        ''
      const modelName =
        (typeof body['model'] === 'string' && body['model'].trim()) ||
        (typeof modelConfig['default_model'] === 'string' && modelConfig['default_model'].trim()) ||
        ''
      conn.identityName = identityName || null
      conn.modelName = modelName || null
    } catch {
      // `/status` is optional metadata; never fail or delay the connection for it.
    }
    return this.identityInfo(id)
  }

  list(): CoworkerConnectionStatus[] {
    return this.config.coworkers
      .map((config) => this.statusOf(config.id) ?? this.statusFor(config))
      .filter((item): item is CoworkerConnectionStatus => item !== null)
  }

  private statusFor(config: CoworkerConfig): CoworkerConnectionStatus {
    const conn = this.conn(config.id)
    return {
      id: config.id,
      displayName: config.displayName,
      mode: config.mode,
      baseUrl: config.baseUrl,
      enabled: this.enabled.has(config.id),
      online: conn?.status === 'online',
      status: conn?.status ?? 'offline',
      participantId: conn?.participantId ?? null,
      registrationId: conn?.registrationId ?? null,
      latencyMs: conn?.latencyMs ?? null,
      detail: conn?.detail ?? null,
      permissionsMode: config.permissionsMode,
      approvalsReviewer: config.approvalsReviewer,
      actorId: config.actorId,
      local: conn?.local?.diagnose() ?? null,
    }
  }

  statusOf(id: string): CoworkerConnectionStatus | null {
    const config = this.config.coworkers.find((item) => item.id === id)
    if (!config) return null
    return this.statusFor(config)
  }

  async start(): Promise<void> {
    this.stopped = false
    const tasks = this.config.coworkers
      .filter((coworker) => this.enabled.has(coworker.id))
      .map((coworker) => this.connect(coworker.id).catch(() => {}))
    await Promise.all(tasks)
    this.retryTimer = setInterval(() => {
      if (this.stopped) return
      for (const coworker of this.config.coworkers) {
        if (!this.enabled.has(coworker.id)) continue
        const conn = this.conn(coworker.id)
        if (conn && conn.status === 'online') continue
        void this.connect(coworker.id).catch(() => {})
      }
    }, RECONNECT_INTERVAL_MS)
    this.retryTimer.unref?.()
  }

  /**
   * Apply a freshly saved configuration without restarting the Host.
   *
   * Removed teammates are stopped, changed teammates reconnect with the new
   * endpoint/credentials, new remote teammates connect immediately, and new
   * local teammates become ready for `local.start` without an eager spawn.
   * Untouched online teammates keep their existing stream.
   */
  applyConfig(nextConfig: CoworkerPluginConfig, secrets: CoworkerSecrets): Promise<void> {
    // Serialize rapid saves: each config is applied completely before the next.
    const run = this.applyQueue.then(() => this.applyConfigNow(nextConfig, secrets))
    this.applyQueue = run.catch(() => undefined)
    return run
  }

  private async applyConfigNow(
    nextConfig: CoworkerPluginConfig,
    secrets: CoworkerSecrets,
  ): Promise<void> {
    this.config = nextConfig
    this.options.secrets.tokens = { ...secrets.tokens }
    this.options.secrets.adminTokens = { ...secrets.adminTokens }
    const nextById = new Map(nextConfig.coworkers.map((coworker) => [coworker.id, coworker]))

    for (const [id, conn] of [...this.connections]) {
      if (nextById.has(id)) continue
      this.enabled.delete(id)
      await this.closeConnection(conn)
      await conn.local?.stop().catch(() => undefined)
      conn.unsubscribeLocal?.()
      conn.unsubscribeLocal = null
      this.connections.delete(id)
      this.hub.setStatus(id, 'offline', 'removed')
    }

    for (const config of nextConfig.coworkers) {
      const token = secrets.tokens[config.id] ?? null
      const adminToken = secrets.adminTokens[config.id] ?? null
      const existing = this.connections.get(config.id)
      if (!existing) {
        if (!config.enabled) {
          this.enabled.delete(config.id)
          continue
        }
        this.enabled.add(config.id)
        const conn = this.ensureConnection(config)
        conn.token = token
        conn.adminToken = adminToken
        if (config.mode === 'local') {
          this.ensureLocal(conn)
          conn.status = 'offline'
          conn.detail = 'local teammate is ready to start'
          this.hub.setStatus(config.id, 'offline', conn.detail)
        } else {
          await this.connect(config.id)
        }
        continue
      }

      const previous = existing.config
      const targetChanged = connectionTargetChanged(previous, config)
      // A local child generates its own admin token at launch; it is never part
      // of the saved secret record, so comparing it would reconnect every save.
      const tokenChanged =
        existing.token !== token || (config.mode !== 'local' && existing.adminToken !== adminToken)
      const enabledChanged = previous.enabled !== config.enabled
      const localModelChanged =
        previous.mode === 'local' &&
        config.mode === 'local' &&
        (previous.localModel ?? 'dsh-default') !== (config.localModel ?? 'dsh-default')
      const localStructureChanged =
        previous.mode !== config.mode ||
        previous.dataDir !== config.dataDir ||
        previous.autoStart !== config.autoStart ||
        previous.localPort !== config.localPort
      existing.config = config
      existing.token = token
      if (config.mode !== 'local') existing.adminToken = adminToken

      if (!config.enabled) {
        this.enabled.delete(config.id)
        if (previous.enabled || existing.status !== 'offline' || existing.local) {
          await this.closeConnection(existing)
          await existing.local?.stop().catch(() => undefined)
          existing.unsubscribeLocal?.()
          existing.unsubscribeLocal = null
          existing.local = null
          existing.detail = 'disabled'
          this.hub.setStatus(config.id, 'offline', existing.detail)
        }
        continue
      }

      // A model edit on an otherwise unchanged local teammate must take effect
      // immediately: hot-switch the running child and restart only when the
      // loopback admin call is unavailable or fails. Structural changes below
      // already restart the child, so they only need the stored option updated.
      if (localModelChanged && !localStructureChanged) {
        await this.applyLocalModelChange(existing, config.localModel ?? 'dsh-default')
      }

      if (!targetChanged && !tokenChanged && !enabledChanged) {
        // Unchanged teammate: keep the live stream and its registration.
        continue
      }

      const wasActive =
        existing.status === 'online' ||
        existing.status === 'connecting' ||
        existing.local?.state === 'running' ||
        existing.local?.state === 'starting'
      await this.closeConnection(existing)
      if (
        previous.mode !== config.mode ||
        previous.dataDir !== config.dataDir ||
        previous.autoStart !== config.autoStart ||
        previous.localPort !== config.localPort
      ) {
        await existing.local?.stop().catch(() => undefined)
        existing.unsubscribeLocal?.()
        existing.unsubscribeLocal = null
        existing.local = null
      }
      this.enabled.add(config.id)
      if (config.mode === 'local') {
        this.ensureLocal(existing)
        if (wasActive) {
          await this.connect(config.id)
        } else {
          existing.status = 'offline'
          existing.detail = 'local teammate is ready to start'
          this.hub.setStatus(config.id, 'offline', existing.detail)
        }
      } else {
        await this.connect(config.id)
      }
    }
  }

  private ensureConnection(config: CoworkerConfig): RuntimeConnection {
    const existing = this.connections.get(config.id)
    if (existing) {
      return existing
    }
    const created: RuntimeConnection = {
      config,
      transport: null,
      local: null,
      participantId: null,
      registrationId: null,
      spriteAlias: null,
      sse: null,
      spriteSse: null,
      spriteAbort: null,
      status: 'offline',
      latencyMs: null,
      detail: null,
      adminToken: adminTokenOf(this.options.secrets, config.id),
      token: this.options.secrets.tokens[config.id] ?? null,
      unsubscribeLocal: null,
      identityName: null,
      modelName: null,
    }
    this.connections.set(config.id, created)
    return created
  }

  private newTransport(
    baseUrl: string,
    token: string,
    mode: CoworkerConfig['mode'],
    developmentMode: boolean,
  ): CoworkerTransport {
    if (this.options.createTransport) {
      return this.options.createTransport({ baseUrl, token, mode, developmentMode })
    }
    return createTransport({ baseUrl, token, mode, developmentMode })
  }

  async connect(
    id: string,
    options: { startLocal?: boolean } = {},
  ): Promise<CoworkerConnectionStatus> {
    if (this.stopped) throw new TransportError('connection pool is stopped', 'closed')
    const config = this.config.coworkers.find((item) => item.id === id)
    if (!config) throw new TransportError(`unknown coworker ${id}`, 'unknown_coworker')
    const conn = this.ensureConnection(config)
    if (conn.status === 'online') return this.statusFor(config)
    if (conn.status === 'connecting' && conn.transport) return this.statusFor(config)
    this.enabled.add(id)
    conn.status = 'connecting'
    this.hub.setStatus(id, 'connecting')
    try {
      if (config.mode === 'local') {
        await this.connectLocal(conn, options.startLocal === true)
      } else {
        await this.connectRemote(conn)
      }
      return this.statusFor(config)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      conn.status = 'error'
      conn.detail = message
      this.hub.setStatus(id, 'error', message)
      this.options.logger?.warn(`Coworker ${id} connection failed: ${message}`)
      return this.statusFor(config)
    }
  }

  private async connectRemote(conn: RuntimeConnection): Promise<void> {
    const token = conn.token ?? this.options.secrets.tokens[conn.config.id] ?? ''
    if (!token) {
      throw new TransportError(
        `communication token is not configured for ${conn.config.id}`,
        'missing_token',
      )
    }
    conn.transport ??= this.newTransport(
      conn.config.baseUrl,
      token,
      conn.config.mode,
      conn.config.developmentMode,
    )
    await this.openStream(conn)
  }

  /** Create the child-process manager for a local teammate without spawning it. */
  private ensureLocal(conn: RuntimeConnection): LocalCoworkerManager {
    if (conn.local) {
      // A model edit may arrive together with a change that restarts the child;
      // keep the stored launch option current either way.
      conn.local.setModel(conn.config.localModel ?? 'dsh-default')
      return conn.local
    }
    const manager = new LocalCoworkerManager({
      dshHome: this.config.dshHome,
      instanceId: conn.config.id,
      dataDir:
        conn.config.dataDir ??
        path.join(this.config.localDataRoot, conn.config.id.replace(/[^A-Za-z0-9._-]+/g, '-')),
      ...(conn.config.localPort !== undefined ? { port: conn.config.localPort } : {}),
      ...(conn.config.localModel ? { model: conn.config.localModel } : {}),
      ...(this.options.workspaceRoot ? { workspaceRoot: this.options.workspaceRoot } : {}),
      autoRestart: conn.config.autoStart,
      ...(this.options.llm ? { llm: this.options.llm } : {}),
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      ...(this.options.launcher ? { launcher: this.options.launcher } : {}),
    })
    conn.local = manager
    conn.unsubscribeLocal = manager.onStatus((state) => {
      if (state === 'error') {
        conn.status = 'error'
        this.hub.setStatus(conn.config.id, 'error', manager.diagnose().lastError ?? undefined)
      } else if (state === 'starting') {
        conn.status = 'connecting'
        this.hub.setStatus(conn.config.id, 'connecting')
      } else if (state === 'stopped' && conn.status !== 'offline') {
        conn.status = 'offline'
        this.hub.setStatus(conn.config.id, 'offline')
      }
    })
    return manager
  }

  /**
   * Apply a new model to a running local child.
   *
   * Preferred path: `POST /api/admin/model/switch` on the loopback child with
   * its generated admin token, which updates the child's `dsh-bridge` model
   * without dropping the stream. If that call is unavailable or fails, the
   * child is restarted so the new launch option takes effect.
   */
  private async applyLocalModelChange(conn: RuntimeConnection, nextModel: string): Promise<void> {
    const manager = conn.local
    const model = nextModel.trim() || 'dsh-default'
    manager?.setModel(model)
    if (!manager || manager.state !== 'running') return
    if (await this.hotSwitchLocalModel(conn, model)) {
      this.options.logger?.info(`Coworker ${conn.config.id} switched its local model to ${model}`)
      return
    }
    this.options.logger?.warn(
      `Coworker ${conn.config.id} could not hot-switch to ${model}; restarting its local child`,
    )
    const shouldReconnect = this.enabled.has(conn.config.id) && !this.stopped
    await this.closeConnection(conn)
    await manager.stop().catch(() => undefined)
    // Force a spawn: `autoStart` controls eager starts, but this child was
    // already running and must come back on the new model.
    if (shouldReconnect) await this.connect(conn.config.id, { startLocal: true })
  }

  private async hotSwitchLocalModel(conn: RuntimeConnection, model: string): Promise<boolean> {
    const adminToken = conn.local?.adminToken ?? conn.adminToken
    const transport = conn.transport
    if (!adminToken || !transport) return false
    try {
      const response = await transport.fetch('/api/admin/model/switch', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ provider: 'dsh-bridge', model_id: model }),
      })
      return response.status >= 200 && response.status <= 299
    } catch {
      return false
    }
  }

  /**
   * Live DSH provider/model catalog for Settings. A failing provider is kept in
   * the result with an empty model list so the UI can still show its name.
   */
  async listDshModels(): Promise<DshModelsCatalog> {
    const llm = this.options.llm
    if (!llm) return { defaultModel: null, providers: [] }
    const providers = await Promise.all(
      llm.listProviders().map(async (provider) => {
        const id = provider.id
        const name = provider.name || id
        try {
          const models = await llm.listModels(id)
          return {
            id,
            name,
            models: models.map((model) => ({
              id: model.id,
              name: model.name || model.id,
            })),
          }
        } catch (error) {
          this.options.logger?.warn(
            `DSH listModels(${id}) failed for the Settings catalog: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
          return { id, name, models: [] }
        }
      }),
    )
    let defaultModel: { provider: string; model: string } | null = null
    try {
      defaultModel = (await llm.defaultModel?.()) ?? null
    } catch {
      // The catalog is still useful without a resolved default.
    }
    if (!defaultModel) {
      const first = providers.find((provider) => provider.models.length > 0)
      if (first) {
        const model = first.models[0]
        if (model) defaultModel = { provider: first.id, model: model.id }
      }
    }
    return { defaultModel, providers }
  }

  private async connectLocal(conn: RuntimeConnection, forceStart: boolean): Promise<void> {
    const manager = this.ensureLocal(conn)
    if (manager.state !== 'running') {
      // `autoStart` controls eager start/restart only; an explicit local.start
      // must always spawn the child, even when the user disabled auto-start.
      if (!forceStart && !conn.config.autoStart) {
        conn.detail = 'local teammate is stopped'
        conn.status = 'offline'
        this.hub.setStatus(conn.config.id, 'offline', conn.detail)
        return
      }
      await manager.start()
    }
    const url = manager.url
    const token = manager.communicationToken
    if (!url || !token) {
      throw new TransportError(
        manager.diagnose().lastError ?? 'local Coworker is not running',
        'local_unavailable',
      )
    }
    conn.adminToken = manager.adminToken
    conn.transport ??= this.newTransport(url, token, 'direct', true)
    await this.openStream(conn)
  }

  private async openStream(conn: RuntimeConnection): Promise<void> {
    const transport = conn.transport
    if (!transport) throw new TransportError('transport is unavailable', 'transport_unavailable')
    const registration = await this.register(conn, transport)
    conn.participantId = registration.participantId
    conn.registrationId = registration.registrationId
    conn.status = 'connecting'
    this.hub.setStatus(conn.config.id, 'connecting', undefined, registration.participantId)
    // Identity metadata only decorates channel labels; a teammate that does not
    // expose `/status` must still connect normally.
    await this.refreshIdentity(conn.config.id)
    const abort = new AbortController()
    conn.sse?.close()
    conn.sse = await transport.openSse(
      `/sse/${encodeURIComponent(registration.participantId)}`,
      (event) => {
        if (event.event === 'message' || event.event === '') {
          let payload: unknown
          try {
            payload = JSON.parse(event.data)
          } catch {
            return
          }
          void this.hub.ingest(conn.config.id, payload)
        }
      },
      abort.signal,
      (status) => {
        if (status === 'open') {
          conn.status = 'online'
          conn.detail = null
          this.hub.setStatus(conn.config.id, 'online', undefined, registration.participantId)
        } else if (status === 'connecting') {
          if (conn.status !== 'online') {
            conn.status = 'connecting'
            this.hub.setStatus(conn.config.id, 'connecting')
          }
        } else if (status === 'error') {
          conn.status = 'error'
          this.hub.setStatus(conn.config.id, 'error')
        } else if (status === 'closed' && conn.status === 'online') {
          conn.status = 'offline'
          this.hub.setStatus(conn.config.id, 'offline')
        }
      },
    )
    const diagnosis = await transport.diagnose().catch(() => null)
    conn.latencyMs = diagnosis?.latencyMs ?? null
    if (diagnosis?.reachable && conn.status === 'connecting') {
      conn.status = 'online'
      this.hub.setStatus(conn.config.id, 'online', undefined, registration.participantId)
    }
    await this.openSpriteStream(conn, transport).catch((error: unknown) => {
      conn.spriteSse = null
      conn.spriteAlias = null
      this.options.logger?.warn(
        `sprite stream for ${conn.config.id} is unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    })
  }

  /**
   * Sprites speak to a Web Chat participant, and the Desktop participant kind
   * is rejected on the sprite REST branch. Keep a second authenticated stream
   * under a plain Web Chat alias so the same teammate can address sprites.
   */
  private async openSpriteStream(
    conn: RuntimeConnection,
    transport: CoworkerTransport,
  ): Promise<void> {
    if (conn.spriteSse) return
    const alias = `web:dsh:${conn.config.actorId}:${conn.config.id}`
    conn.spriteAlias = alias
    const abort = new AbortController()
    conn.spriteAbort = abort
    conn.spriteSse = await transport.openSse(
      `/sse/${encodeURIComponent(alias)}`,
      (event) => {
        if (event.event !== 'message' && event.event !== '') return
        let payload: unknown
        try {
          payload = JSON.parse(event.data)
        } catch {
          return
        }
        void this.hub.ingest(conn.config.id, payload)
      },
      abort.signal,
      (status) => {
        if (status === 'error') {
          this.options.logger?.warn(`sprite stream for ${conn.config.id} reported an error`)
        }
      },
    )
  }

  private async register(
    conn: RuntimeConnection,
    transport: CoworkerTransport,
  ): Promise<{ participantId: string; registrationId: string }> {
    const response = await transport.fetch('/api/communicate/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'coworker-dsh',
        client_id: `dsh:${conn.config.actorId}`,
        display_name: conn.config.displayName,
        metadata: {
          protocol_versions: [WORKBENCH_PROTOCOL_VERSION],
          client_kind: 'dsh',
          actor_id: conn.config.actorId,
          display_label: conn.config.displayName,
          capabilities: {
            local_agents: true,
            rooms: true,
            attention: true,
            proactive_chat: true,
          },
        },
      }),
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text().slice(0, 500),
        `Coworker registration failed with HTTP ${response.status}`,
      )
    }
    const body = response.json<Record<string, unknown>>()
    const participantId = String(body['participant_id'] ?? '')
    const registrationId = String(body['registration_id'] ?? '')
    if (!participantId || !registrationId) {
      throw new TransportError('registration response is incomplete', 'registration_invalid')
    }
    return { participantId, registrationId }
  }

  async reconnect(id: string): Promise<CoworkerConnectionStatus> {
    const conn = this.conn(id)
    if (!conn) return this.connect(id)
    await this.closeConnection(conn)
    return this.connect(id)
  }

  private async closeConnection(conn: RuntimeConnection): Promise<void> {
    conn.sse?.close()
    conn.sse = null
    conn.spriteSse?.close()
    conn.spriteSse = null
    conn.spriteAbort?.abort()
    conn.spriteAbort = null
    conn.spriteAlias = null
    if (conn.transport && conn.registrationId && conn.participantId) {
      await conn.transport
        .fetch(`/api/communicate/register/${conn.registrationId}`, { method: 'DELETE' })
        .catch(() => undefined)
    }
    conn.registrationId = null
    conn.participantId = null
    await conn.transport?.close().catch(() => {})
    conn.transport = null
    conn.status = 'offline'
  }

  async stop(id: string): Promise<CoworkerConnectionStatus> {
    const config = this.config.coworkers.find((item) => item.id === id)
    if (!config) throw new TransportError(`unknown coworker ${id}`, 'unknown_coworker')
    this.enabled.delete(id)
    const conn = this.conn(id)
    if (conn) {
      await this.closeConnection(conn)
      await conn.local?.stop().catch(() => undefined)
      conn.unsubscribeLocal?.()
      conn.unsubscribeLocal = null
      this.hub.setStatus(id, 'offline', 'stopped')
    }
    return this.statusFor(config)
  }

  async startLocal(id: string): Promise<CoworkerConnectionStatus> {
    const config = this.config.coworkers.find((item) => item.id === id)
    if (!config || config.mode !== 'local') {
      throw new TransportError(`coworker ${id} is not a local teammate`, 'not_local')
    }
    this.enabled.add(id)
    return this.connect(id, { startLocal: true })
  }

  async stopLocal(id: string): Promise<CoworkerConnectionStatus> {
    const config = this.config.coworkers.find((item) => item.id === id)
    if (!config || config.mode !== 'local') {
      throw new TransportError(`coworker ${id} is not a local teammate`, 'not_local')
    }
    const conn = this.conn(id)
    if (conn) {
      await this.closeConnection(conn)
      await conn.local?.stop().catch(() => undefined)
      conn.status = 'offline'
      this.hub.setStatus(id, 'offline', 'stopped')
    }
    return this.statusFor(config)
  }

  async stopAll(): Promise<void> {
    this.stopped = true
    if (this.retryTimer) {
      clearInterval(this.retryTimer)
      this.retryTimer = null
    }
    const conns = [...this.connections.values()]
    await Promise.all(
      conns.map(async (conn) => {
        await this.closeConnection(conn)
        await conn.local?.stop().catch(() => undefined)
        conn.unsubscribeLocal?.()
      }),
    )
    this.connections.clear()
  }

  private transportOf(id: string): CoworkerTransport {
    const conn = this.conn(id)
    if (!conn?.transport) {
      throw new TransportError(`coworker ${id} is not connected`, 'offline')
    }
    return conn.transport
  }

  private participantOf(id: string): string {
    const conn = this.conn(id)
    if (!conn?.participantId) {
      throw new TransportError(`coworker ${id} is not registered`, 'offline')
    }
    return conn.participantId
  }

  private async ensureOnline(id: string): Promise<void> {
    const conn = this.conn(id)
    if (conn?.status === 'online') return
    const config = this.config.coworkers.find((item) => item.id === id)
    if (!config) throw new TransportError(`unknown coworker ${id}`, 'unknown_coworker')
    await this.connect(id)
    if (this.conn(id)?.status !== 'online') {
      throw new TransportError(this.conn(id)?.detail ?? `coworker ${id} is offline`, 'offline')
    }
  }

  async sendText(id: string, input: SendTextInput): Promise<ProactiveMessage> {
    await this.ensureOnline(id)
    const conn = this.conn(id)
    if (!conn) throw new TransportError(`unknown coworker ${id}`, 'unknown_coworker')
    const participantId = this.participantOf(id)
    const attachments = (input.attachments ?? []).slice(0, MAX_ATTACHMENTS)
    for (const attachment of attachments) {
      const bytes = Buffer.from(attachment.data, 'base64')
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new TransportError(
          `attachment ${attachment.filename} is too large`,
          'attachment_too_large',
        )
      }
    }
    const channelId = input.channelId || 'main'
    const spriteTarget = channelId.startsWith('sprite:') ? channelId : null
    const body: Record<string, unknown> = spriteTarget
      ? {
          // The sprite Web Chat branch rejects Desktop participant kinds, so a
          // companion Web Chat alias carries this conversation.
          sender_id: conn.spriteAlias ?? participantId,
          content: input.text,
          target: spriteTarget,
          conversation_id: spriteTarget,
          ...(attachments.length > 0 ? { attachments } : {}),
        }
      : {
          // Workbench participants must speak the Workbench v2 envelope; a bare
          // `content` POST is rejected with 422.
          protocol_version: WORKBENCH_PROTOCOL_VERSION,
          sender_id: participantId,
          message_id: `dsh_${randomUUID()}`,
          type: 'desktop.thread.event',
          conversation_id: channelId,
          payload: {
            message: input.text,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(input.quote ? { quote: input.quote } : {}),
          },
          ...(attachments.length > 0 ? { attachments } : {}),
        }
    const response = await conn.transport!.fetch('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text().slice(0, 500),
        `Coworker message failed with HTTP ${response.status}`,
      )
    }
    return this.hub.recordOutgoing(id, channelId, {
      text: input.text,
      attachments,
      actor: 'user',
    })
  }

  async listRooms(id: string): Promise<readonly Record<string, unknown>[]> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch('/api/rooms')
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), `list rooms failed`)
    }
    const body = response.json<Record<string, unknown>>()
    const rooms = Array.isArray(body['rooms']) ? body['rooms'] : []
    this.hub.ingestRooms(id, rooms)
    return rooms.filter(isRecord)
  }

  /**
   * Every room written through the Host includes the human seat. Server-side
   * rooms created before this change may not have one, so the Host patches them
   * before speaking (see `sendRoomMessage`).
   */
  private membersWithUser(id: string, members: readonly unknown[]): Array<Record<string, unknown>> {
    // Copying each member keeps caller-supplied `role` and attention metadata.
    const list = members.filter(isRecord).map((member) => ({ ...member }))
    if (list.some((member) => member['kind'] === 'user')) return list
    const participantId = this.conn(id)?.participantId
    const hasOwner = list.some((member) => member['role'] === 'owner')
    const user: Record<string, unknown> = {
      id: 'user',
      kind: 'user',
      role: hasOwner ? 'admin' : 'owner',
      display_name: this.userDisplayName(),
      ...(participantId ? { participant_id: participantId } : {}),
    }
    return [...list, user]
  }

  async createRoom(
    id: string,
    input: {
      name: string
      description?: string
      members?: readonly Record<string, unknown>[]
      defaultUnmentionedPolicy?: 'main_only' | 'member_modes'
      maxAutoHops?: number
    },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const members = input.members ? this.membersWithUser(id, input.members) : undefined
    const response = await this.transportOf(id).fetch('/api/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        ...(members ? { members } : {}),
        ...(input.defaultUnmentionedPolicy
          ? { default_unmentioned_policy: input.defaultUnmentionedPolicy }
          : {}),
        ...(input.maxAutoHops !== undefined ? { max_auto_hops: input.maxAutoHops } : {}),
      }),
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'create room failed')
    }
    const room = response.json<Record<string, unknown>>()
    this.hub.ingestRooms(id, [room])
    return room
  }

  async updateRoom(
    id: string,
    roomId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const patch: Record<string, unknown> = { ...input }
    if (Array.isArray(input['members'])) {
      patch['members'] = this.membersWithUser(id, input['members'])
    }
    const response = await this.transportOf(id).fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'update room failed')
    }
    const room = response.json<Record<string, unknown>>()
    this.hub.ingestRooms(id, [room])
    return room
  }

  /** Delete one room on the teammate and drop it from the Host cache. */
  async deleteRoom(id: string, roomId: string): Promise<{ deleted: boolean; id: string }> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE',
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'delete room failed')
    }
    const body = response.json<Record<string, unknown>>()
    this.hub.removeRoom(id, roomId)
    return { deleted: body['deleted'] !== false, id: String(body['id'] ?? roomId) }
  }

  async roomMessages(
    id: string,
    roomId: string,
    options: { afterSeq?: number; limit?: number; tail?: number } = {},
  ): Promise<readonly Record<string, unknown>[]> {
    await this.ensureOnline(id)
    const query = new URLSearchParams()
    if (options.afterSeq !== undefined) query.set('after_seq', String(options.afterSeq))
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    if (options.tail !== undefined) query.set('tail', String(options.tail))
    const suffix = query.size > 0 ? `?${query.toString()}` : ''
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/messages${suffix}`,
    )
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'list room messages failed')
    }
    const body = response.json<Record<string, unknown>>()
    return Array.isArray(body['messages']) ? body['messages'].filter(isRecord) : []
  }

  /** Cached or freshly-listed room snapshot, including an empty legacy room. */
  private async roomSnapshotFor(
    id: string,
    roomId: string,
  ): Promise<{ found: boolean; members: readonly Record<string, unknown>[] }> {
    const cached = this.hub.rooms(id).find((room) => room.id === roomId)
    if (cached) return { found: true, members: cached.members }
    try {
      const rooms = await this.listRooms(id)
      const room = rooms.find((item) => String(item['id'] ?? '') === roomId)
      if (!room) return { found: false, members: [] }
      return {
        found: true,
        members: Array.isArray(room['members'])
          ? (room['members'] as Record<string, unknown>[])
          : [],
      }
    } catch {
      return { found: false, members: [] }
    }
  }

  async sendRoomMessage(
    id: string,
    roomId: string,
    input: {
      text: string
      mentions?: readonly string[]
      attachments?: readonly CoworkerAttachment[]
    },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const attachments = (input.attachments ?? []).slice(0, MAX_ATTACHMENTS)
    for (const attachment of attachments) {
      const bytes = Buffer.from(attachment.data, 'base64')
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new TransportError(
          `attachment ${attachment.filename} is too large`,
          'attachment_too_large',
        )
      }
    }
    const participantId = this.participantOf(id)
    const snapshot = await this.roomSnapshotFor(id, roomId)
    const members = snapshot.members
    const participantMember = members.find(
      (member) =>
        String(member['participant_id'] ?? '') === participantId ||
        String(member['id'] ?? '') === participantId,
    )
    const userMember = members.find((member) => member['kind'] === 'user')
    let senderId = String(participantMember?.['id'] ?? userMember?.['id'] ?? '').trim()
    if (!senderId) {
      // Legacy room on an older remote server: append the human member before
      // speaking so later messages and member lists agree on who the user is.
      senderId = 'user'
      if (snapshot.found) {
        const nextMembers = [
          ...members.map((member) => ({ ...member })),
          {
            id: 'user',
            kind: 'user',
            role: 'owner',
            display_name: this.userDisplayName(),
            participant_id: participantId,
          },
        ]
        const patched = await this.transportOf(id)
          .fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ members: nextMembers }),
          })
          .catch(() => null)
        if (patched && patched.status >= 200 && patched.status <= 299) {
          try {
            this.hub.ingestRooms(id, [patched.json<Record<string, unknown>>()])
          } catch {
            // The PATCH already succeeded; a bad echo must not block sending.
          }
        }
      }
    }
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sender_id: senderId,
          // The human's profile name, never the teammate's displayName.
          sender_name: this.userDisplayName(),
          content: input.text,
          ...(input.mentions && input.mentions.length > 0 ? { mentions: input.mentions } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      },
    )
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'send room message failed')
    }
    return response.json<Record<string, unknown>>()
  }

  async sprites(id: string): Promise<readonly Record<string, unknown>[]> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch('/api/chat/sprites')
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'list sprites failed')
    }
    const body = response.json<Record<string, unknown>>()
    return Array.isArray(body['sprites']) ? body['sprites'].filter(isRecord) : []
  }

  async attention(id: string): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch('/api/attention/snapshot')
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'attention snapshot failed')
    }
    const body = response.json<Record<string, unknown>>()
    this.hub.setAttention(id, body)
    return body
  }

  async mailboxUnread(id: string, owner = 'main'): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(
      `/api/mailbox/unread?owner=${encodeURIComponent(owner)}`,
    )
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'mailbox unread failed')
    }
    return response.json<Record<string, unknown>>()
  }

  async adminAttention(
    id: string,
    ownerId: string,
    action: 'lock' | 'policy' | 'rollback',
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const conn = this.conn(id)
    const adminToken = conn?.adminToken ?? null
    if (!adminToken) {
      throw new TransportError(
        `attention administration requires an admin token for ${id}`,
        'admin_required',
      )
    }
    const response = await this.transportOf(id).fetch(
      `/api/admin/attention/${encodeURIComponent(ownerId)}/${action}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(body),
      },
    )
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), `attention ${action} failed`)
    }
    const result = response.json<Record<string, unknown>>()
    return result
  }

  async postDesktopEvent(
    id: string,
    type: string,
    payload: Record<string, unknown>,
    conversationId?: string,
  ): Promise<string> {
    await this.ensureOnline(id)
    const participantId = this.participantOf(id)
    const messageId = `dsh_${randomUUID()}`
    const response = await this.transportOf(id).fetch('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        protocol_version: WORKBENCH_PROTOCOL_VERSION,
        sender_id: participantId,
        message_id: messageId,
        type,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        payload,
      }),
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text().slice(0, 500),
        `desktop event ${type} failed`,
      )
    }
    return messageId
  }

  async diagnose(id: string): Promise<TransportDiagnosis> {
    const conn = this.conn(id)
    if (!conn) {
      const config = this.config.coworkers.find((item) => item.id === id)
      return {
        mode: config?.mode === 'relay' ? 'relay-e2ee' : 'direct',
        baseUrl: config?.baseUrl ?? '',
        reachable: false,
        latencyMs: null,
        detail: 'not connected',
      }
    }
    if (conn.local) {
      const diagnosis = conn.local.diagnose()
      return {
        mode: 'direct',
        baseUrl: diagnosis.url ?? '',
        reachable: diagnosis.state === 'running',
        latencyMs: conn.latencyMs,
        status: diagnosis.state,
        ...(diagnosis.lastError ? { detail: diagnosis.lastError } : {}),
      }
    }
    if (!conn.transport) {
      return {
        mode: conn.config.mode === 'relay' ? 'relay-e2ee' : 'direct',
        baseUrl: conn.config.baseUrl,
        reachable: false,
        latencyMs: null,
        detail: conn.detail ?? 'not connected',
      }
    }
    const diagnosis = await conn.transport.diagnose()
    conn.latencyMs = diagnosis.latencyMs
    return diagnosis
  }

  localDiagnose(id: string): LocalCoworkerDiagnosis | null {
    return this.conn(id)?.local?.diagnose() ?? null
  }

  /**
   * Loopback URL and generated tokens of a running local child.
   * Fetched on demand so baseline snapshots never carry the credential.
   */
  localAdmin(id: string): {
    url: string
    adminToken: string
    communicationToken: string | null
  } | null {
    const local = this.conn(id)?.local
    const url = local?.url
    const adminToken = local?.adminToken
    if (!url || !adminToken) return null
    return {
      url: url.replace(/\/+$/, ''),
      adminToken,
      communicationToken: local?.communicationToken ?? null,
    }
  }

  /**
   * On-demand credentials for one teammate, local or remote.
   * Never included in baseline/list/settings payloads.
   */
  credentialsFor(id: string): {
    url: string | null
    adminToken: string | null
    communicationToken: string | null
  } | null {
    const conn = this.conn(id)
    if (!conn) return null
    if (conn.local) {
      return {
        url: conn.local.url?.replace(/\/+$/, '') ?? null,
        adminToken: conn.local.adminToken ?? null,
        communicationToken: conn.local.communicationToken ?? null,
      }
    }
    return {
      url: conn.config.baseUrl || null,
      adminToken: conn.adminToken ?? null,
      communicationToken: conn.token ?? null,
    }
  }

  async refreshSecrets(secrets: CoworkerSecrets): Promise<void> {
    this.options.secrets.tokens = { ...secrets.tokens }
    this.options.secrets.adminTokens = { ...secrets.adminTokens }
    for (const [id, conn] of this.connections) {
      // A local child owns its generated credentials; the saved record never
      // contains them and must not trigger a reconnect on every RPC.
      if (conn.config.mode === 'local') continue
      const nextToken = secrets.tokens[id] ?? null
      const nextAdmin = adminTokenOf(secrets, id)
      if (nextToken !== conn.token || nextAdmin !== conn.adminToken) {
        conn.token = nextToken
        conn.adminToken = nextAdmin
        if (conn.transport) {
          await this.reconnect(id)
        }
      }
    }
  }
}

export function httpErrorResponse(error: unknown): TransportResponse | null {
  return error instanceof TransportHttpError
    ? {
        status: error.status ?? 500,
        headers: new Headers(),
        body: Buffer.from(error.bodyText),
        text: () => error.bodyText,
        json: <T>(): T => JSON.parse(error.bodyText) as T,
      }
    : null
}
