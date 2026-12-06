import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createTransport } from '../transport/index.js'
import {
  TransportError,
  TransportHttpError,
  type CoworkerTransport,
  type TransportDiagnosis,
} from '../transport/types.js'
import type { DshContext } from '../dsh/types.js'
import type { CoworkerConfig, CoworkerPluginConfig, CoworkerSecrets } from '../config.js'
import type { LlmAdapter } from '../local/llmBridge.js'
import {
  LocalCoworkerManager,
  type LocalCoworkerDiagnosis,
  type LocalCoworkerLauncher,
} from '../local/processManager.js'
import type { ProactiveHub, HubStatus } from './proactiveHub.js'

const RECONNECT_INTERVAL_MS = 30_000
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
  readonly onOwnedConnection?: (
    card: Record<string, unknown>,
    register: (pairingCode: string) => Promise<void>,
    transport: CoworkerTransport,
    id: string,
  ) => Promise<void>
  readonly now?: () => Date
}

interface RuntimeConnection {
  config: CoworkerConfig
  transport: CoworkerTransport | null
  local: LocalCoworkerManager | null
  participantId: string | null
  registrationId: string | null
  sse: { close(): void } | null
  status: HubStatus
  latencyMs: number | null
  detail: string | null
  adminToken: string | null
  token: string | null
  unsubscribeLocal: (() => void) | null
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
      sse: null,
      status: 'offline',
      latencyMs: null,
      detail: null,
      adminToken: adminTokenOf(this.options.secrets, config.id),
      token: this.options.secrets.tokens[config.id] ?? null,
      unsubscribeLocal: null,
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
    const abort = new AbortController()
    conn.sse?.close()
    let pairingStarted = false
    const ready = (): void => {
      if (conn.transport !== transport || conn.registrationId !== registration.registrationId)
        return
      conn.status = 'online'
      conn.detail = null
      this.hub.setStatus(conn.config.id, 'online', undefined, registration.participantId)
      if (pairingStarted || !this.options.onOwnedConnection || !conn.adminToken) return
      pairingStarted = true
      void this.registerOwnedPeer(conn, transport, registration.registrationId).catch(() => {
        // Pairing is optional and may fail on older servers. Never log the code.
        this.options.logger?.warn(`IM pairing unavailable for ${conn.config.id}`)
      })
    }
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
          ready()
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
      ready()
    }
  }

  private async registerOwnedPeer(
    conn: RuntimeConnection,
    transport: CoworkerTransport,
    registrationId: string,
  ): Promise<void> {
    const adminToken = conn.adminToken
    if (!adminToken || !this.options.onOwnedConnection) return
    // A communication token (or a merely configured but invalid admin token)
    // is not proof of ownership. The authenticated pairing route verifies it.
    const response = await transport.fetch('/api/admin/im/pairing', {
      headers: { authorization: `Bearer ${adminToken}` },
    })
    const current = () =>
      !this.stopped &&
      conn.registrationId === registrationId &&
      conn.transport === transport &&
      conn.status === 'online' &&
      conn.adminToken === adminToken
    if (!current() || response.status < 200 || response.status > 299) return
    const body = response.json<unknown>()
    if (!isRecord(body) || !isRecord(body.card)) return
    const register = async (pairingCode: string): Promise<void> => {
      if (!current()) throw new TransportError('connection closed', 'closed')
      const result = await transport.fetch('/api/admin/im/peers', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ pairing_code: pairingCode }),
      })
      if (result.status < 200 || result.status > 299) {
        throw new TransportHttpError(result.status, '', 'register owned IM peer failed')
      }
    }
    await this.options.onOwnedConnection(body.card, register, transport, conn.config.id)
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
            attention: true,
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

  async attention(id: string): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch('/api/attention/snapshot')
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'attention snapshot failed')
    }
    const body = response.json<Record<string, unknown>>()
    return body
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
