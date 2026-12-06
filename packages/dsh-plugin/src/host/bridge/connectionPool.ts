import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { A2aAgentCard } from '@virtualbeings/im-proto/wire'
import type { PeerRecordView, PeerSettingsView, PendingInviteView } from '../../client/types.js'
import { deriveNodeIdFromPublicKey } from '../storage/humanIdentityCrypto.js'
import { createTransport } from '../transport/index.js'
import {
  TransportError,
  TransportHttpError,
  type CoworkerTransport,
  type TransportDiagnosis,
  type TransportRequest,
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
/** 4 MiB binary chunks keep each Relay E2EE frame comfortably small. */
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024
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
  /** Ed25519-derived peer node id reported by `/api/peer/card`, when known. */
  readonly nodeId: string | null
}

export interface CoworkerAttachment {
  readonly filename: string
  readonly media_type: string
  /** Inline base64 payload; absent once the file lives in the room CAS. */
  readonly data?: string
  /** Room attachment id returned by `rooms.attachments.upload`. */
  readonly attachment_id?: string
  /** Byte size reported by the upload record. */
  readonly size?: number
  readonly kind?: string
  /** Sticker collection id; stickers travel by reference, not by bytes. */
  readonly sticker_id?: string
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

export interface PeerCardResult {
  readonly supported: boolean
  readonly card: A2aAgentCard | null
  readonly nodeId: string | null
}

export interface PeerAdminOverview {
  readonly supported: boolean
  readonly adminAuthorized: boolean
  readonly node_id: string | null
  readonly settings: PeerSettingsView | null
  readonly peers: readonly PeerRecordView[]
  readonly invites: readonly PendingInviteView[]
}

export interface PairingBundleResult {
  readonly bundle: string
  readonly card: A2aAgentCard | null
  readonly nodeId: string | null
}

export interface PeerInvitesResult {
  readonly supported: boolean
  readonly invites: readonly PendingInviteView[]
}

export interface PeerMutationResult {
  readonly supported: boolean
  readonly peer: Record<string, unknown> | null
}

export interface PeerInviteActionResult {
  readonly supported: boolean
  readonly invite: Record<string, unknown> | null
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
  /** Cached F2F node id reported by `/api/peer/card`. */
  nodeId: string | null
}

function adminTokenOf(secrets: CoworkerSecrets, id: string): string | null {
  return secrets.adminTokens[id] ?? null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function peerNodeIdFromCard(card: A2aAgentCard | null): string | null {
  for (const extension of card?.capabilities?.extensions ?? []) {
    if (extension.uri !== 'urn:coworker:a2a:peer:v1' || !isRecord(extension.params)) continue
    const nodeId = stringField(extension.params['node_id'])
    const publicKey = stringField(extension.params['public_key'])
    try {
      if (nodeId && publicKey && deriveNodeIdFromPublicKey(publicKey) === nodeId) return nodeId
    } catch {
      // Invalid key encodings are ignored for this best-effort identity cache.
    }
  }
  return null
}

const COWORKER_PAIRING_PREFIX = 'coworker-card:v1:'

function decodeCoworkerPairingBundle(value: string): A2aAgentCard {
  const text = value.trim()
  const parsed: unknown = text.startsWith(COWORKER_PAIRING_PREFIX)
    ? JSON.parse(
        Buffer.from(text.slice(COWORKER_PAIRING_PREFIX.length), 'base64url').toString('utf8'),
      )
    : JSON.parse(text)
  if (!isRecord(parsed)) throw new TypeError('invalid pairing bundle')
  const card = isRecord(parsed['card']) ? parsed['card'] : parsed
  if (typeof card['name'] !== 'string' || !card['name'].trim())
    throw new TypeError('invalid A2A card')
  return card as unknown as A2aAgentCard
}

function encodeCoworkerPairingBundle(card: A2aAgentCard): string {
  return (
    COWORKER_PAIRING_PREFIX + Buffer.from(JSON.stringify({ card }), 'utf8').toString('base64url')
  )
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 503
}

/** Extract the assistant text from any common synchronous chat response shape. */
function replyTextFromValue(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (!isRecord(value) || depth > 3) return null
  for (const key of ['reply', 'text', 'content', 'message', 'response', 'answer']) {
    const item = value[key]
    if (typeof item === 'string' && item.trim()) return item.trim()
    if (isRecord(item)) {
      const nested = replyTextFromValue(item, depth + 1)
      if (nested) return nested
    }
  }
  for (const key of ['data', 'result']) {
    const nested = replyTextFromValue(value[key], depth + 1)
    if (nested) return nested
  }
  return null
}

function replyTextOf(response: TransportResponse): string | null {
  try {
    return replyTextFromValue(response.json())
  } catch {
    return null
  }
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

  /**
   * Best-effort F2F node id for one connected teammate.
   *
   * `/api/peer/card` works over Direct, Local, and Relay because it accepts
   * communication auth. Older servers answer 404/405/503; the connection stays
   * healthy and `nodeId` simply remains unknown.
   */
  async refreshPeerIdentity(id: string): Promise<string | null> {
    const conn = this.conn(id)
    const transport = conn?.transport
    if (!conn || !transport) return conn?.nodeId ?? null
    try {
      const response = await transport.fetch('/api/peer/card')
      if (response.status < 200 || response.status > 299) return conn.nodeId ?? null
      const card = response.json<A2aAgentCard>()
      const nodeId = peerNodeIdFromCard(card)
      if (nodeId) conn.nodeId = nodeId
    } catch {
      // Peer metadata decorates the UI; it must never break an older connection.
    }
    return conn.nodeId ?? null
  }

  /**
   * Translate an inbound peer/room invite frame into the shared hub event.
   *
   * The teammate's stream is the only push transport for pending F2F invites;
   * the Client subscribes to one unified event instead of a second SSE route.
   */
  private forwardPeerEvent(coworkerId: string, payload: unknown): void {
    if (!isRecord(payload)) return
    const type = stringField(payload['type'])
    if (type !== 'peer.invite' && type !== 'room.invite') return
    const data = isRecord(payload['data']) ? payload['data'] : {}
    const invite = isRecord(data['invite']) ? data['invite'] : data
    this.hub.emitPeerInvite(coworkerId, invite)
  }

  /**
   * Route host-migration stream frames into the hub.
   *
   * `room.migrated` carries the full room plus its tombstone; a third-party
   * `peer.migration.request` must surface as a pending request that requires
   * explicit human acceptance. Returns `true` when the frame was consumed.
   */
  private forwardMigrationEvent(coworkerId: string, payload: unknown): boolean {
    if (!isRecord(payload)) return false
    const type = stringField(payload['type'])
    const data = isRecord(payload['data']) ? payload['data'] : {}
    if (type === 'room.migrated') {
      const room = isRecord(data['room']) ? data['room'] : null
      const tombstone = isRecord(data['tombstone']) ? data['tombstone'] : null
      if (room && tombstone) this.hub.applyRoomMigrated(coworkerId, room, tombstone)
      return true
    }
    if (type === 'peer.migration.request') {
      const request = isRecord(data['request']) ? data['request'] : null
      if (request) this.hub.emitMigrationRequest(coworkerId, request)
      return true
    }
    return false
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
      nodeId: conn?.nodeId ?? null,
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
      nodeId: null,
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
          this.forwardPeerEvent(conn.config.id, payload)
          if (!this.forwardMigrationEvent(conn.config.id, payload)) {
            void this.hub.ingest(conn.config.id, payload)
          }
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
    // F2F metadata is decoration: fetch it after the connection is usable and
    // never let an older server delay or fail the registration.
    void this.refreshPeerIdentity(conn.config.id).catch(() => undefined)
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
        this.forwardPeerEvent(conn.config.id, payload)
        if (!this.forwardMigrationEvent(conn.config.id, payload)) {
          void this.hub.ingest(conn.config.id, payload)
        }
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

  private adminTokenOf(id: string): string | null {
    return this.conn(id)?.adminToken ?? null
  }

  /** One admin-authenticated request, or `null` when no admin token is configured. */
  private async adminFetch(
    id: string,
    pathname: string,
    init: TransportRequest = {},
  ): Promise<TransportResponse | null> {
    const adminToken = this.adminTokenOf(id)
    if (!adminToken) return null
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
      authorization: `Bearer ${adminToken}`,
    }
    return this.transportOf(id).fetch(pathname, { ...init, headers })
  }

  /**
   * `GET /api/peer/card` with communication auth.
   *
   * This is the one peer endpoint that works over Direct, Local, and Relay, so
   * it is also the identity fallback when an older server has no admin token.
   */
  async getPeerCard(id: string): Promise<PeerCardResult> {
    await this.ensureOnline(id)
    const conn = this.conn(id)
    try {
      const response = await this.transportOf(id).fetch('/api/peer/card')
      if (isUnsupportedStatus(response.status)) {
        return { supported: false, card: null, nodeId: conn?.nodeId ?? null }
      }
      if (response.status < 200 || response.status > 299) {
        throw new TransportHttpError(response.status, response.text(), 'fetch peer card failed')
      }
      const card = response.json<A2aAgentCard>()
      const nodeId = peerNodeIdFromCard(card)
      if (conn && nodeId) conn.nodeId = nodeId
      return { supported: true, card, nodeId }
    } catch (error) {
      if (error instanceof TransportHttpError) throw error
      return { supported: false, card: null, nodeId: conn?.nodeId ?? null }
    }
  }

  /**
   * Admin overview when possible; otherwise a communication-auth fallback that
   * still exposes the node id and pending invites.
   */
  async getPeerAdminOverview(id: string): Promise<PeerAdminOverview> {
    await this.ensureOnline(id)
    const adminToken = this.adminTokenOf(id)
    if (adminToken) {
      try {
        const response = await this.adminFetch(id, '/api/admin/peers')
        if (response && response.status >= 200 && response.status <= 299) {
          const body = response.json<Record<string, unknown>>()
          const nodeId = stringField(body['node_id']) || this.conn(id)?.nodeId || null
          if (this.conn(id) && nodeId) this.conn(id)!.nodeId = nodeId
          return {
            supported: true,
            adminAuthorized: true,
            node_id: nodeId,
            settings: isRecord(body['settings'])
              ? (body['settings'] as unknown as PeerSettingsView)
              : null,
            peers: Array.isArray(body['peers'])
              ? (body['peers'].filter(isRecord) as unknown as PeerRecordView[])
              : [],
            invites: Array.isArray(body['invites'])
              ? (body['invites'].filter(isRecord) as unknown as PendingInviteView[])
              : [],
          }
        }
      } catch {
        // A 401/403/404 or a transport hiccup falls back to communication auth.
      }
    }
    const [cardResult, invites] = await Promise.all([
      this.getPeerCard(id).catch(() => ({
        supported: false,
        card: null,
        nodeId: this.conn(id)?.nodeId ?? null,
      })),
      this.listInvites(id).catch(() => ({ supported: false, invites: [] })),
    ])
    return {
      supported: cardResult.supported,
      adminAuthorized: false,
      node_id: cardResult.nodeId,
      settings: null,
      peers: [],
      invites: [...invites.invites],
    }
  }

  /**
   * Out-of-band `pairing` bundle for pairing.
   *
   * Admin tokens produce the node's canonical bundle; without one, the private
   * communication card is encoded locally with the shared IM codec.
   */
  async getPairingBundle(id: string): Promise<PairingBundleResult> {
    await this.ensureOnline(id)
    const adminToken = this.adminTokenOf(id)
    if (adminToken) {
      try {
        const response = await this.adminFetch(id, '/api/admin/peers/card')
        if (response && response.status >= 200 && response.status <= 299) {
          const body = response.json<Record<string, unknown>>()
          const bundle = stringField(body['pairing_bundle']) || stringField(body['bundle'])
          let card = isRecord(body['card']) ? (body['card'] as unknown as A2aAgentCard) : null
          if (!card && bundle) {
            try {
              card = decodeCoworkerPairingBundle(bundle)
            } catch {
              card = null
            }
          }
          const nodeId = peerNodeIdFromCard(card) ?? this.conn(id)?.nodeId ?? null
          if (this.conn(id) && nodeId) this.conn(id)!.nodeId = nodeId
          if (bundle) return { bundle, card, nodeId }
        }
      } catch {
        // Fall through to the communication-auth card.
      }
    }
    const cardResult = await this.getPeerCard(id)
    if (!cardResult.supported || !cardResult.card) {
      return { bundle: '', card: null, nodeId: cardResult.nodeId }
    }
    return {
      bundle: encodeCoworkerPairingBundle(cardResult.card),
      card: cardResult.card,
      nodeId: cardResult.nodeId,
    }
  }

  /** `PATCH /api/admin/peers/settings`; requires a configured admin token. */
  async updatePeerSettings(
    id: string,
    patch: { public_card_enabled?: boolean; default_exposed_sprites?: 'all' | 'none' | string[] },
  ): Promise<{ settings: PeerSettingsView | null }> {
    await this.ensureOnline(id)
    const response = await this.adminFetch(id, '/api/admin/peers/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(patch.public_card_enabled !== undefined
          ? { public_card_enabled: patch.public_card_enabled }
          : {}),
        ...(patch.default_exposed_sprites !== undefined
          ? { default_exposed_sprites: patch.default_exposed_sprites }
          : {}),
      }),
    })
    if (!response) {
      throw new TransportError(`peer settings require an admin token for ${id}`, 'admin_required')
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'update peer settings failed')
    }
    const body = response.json<Record<string, unknown>>()
    const settings = isRecord(body['settings'])
      ? (body['settings'] as unknown as PeerSettingsView)
      : isRecord(body)
        ? (body as unknown as PeerSettingsView)
        : null
    return { settings }
  }

  /** `POST /api/admin/peers`; accepts a bundle or a raw A2A card object. */
  async upsertPeer(
    id: string,
    input: {
      cardOrBundle: string | Record<string, unknown>
      displayName?: string
      authToken?: string
      exposedSprites?: 'all' | 'none' | string[]
      allowAutoJoinRooms?: boolean
    },
  ): Promise<PeerMutationResult> {
    await this.ensureOnline(id)
    let cardOrBundle: string | Record<string, unknown> = input.cardOrBundle
    if (typeof cardOrBundle === 'string') {
      const trimmed = cardOrBundle.trim()
      if (trimmed.startsWith('{')) {
        // A pasted raw A2A card is sent as an object so the server can exercise
        // its normal card validation instead of bundle decoding.
        cardOrBundle = JSON.parse(trimmed) as Record<string, unknown>
      } else {
        cardOrBundle = trimmed
      }
    }
    const body = {
      ...(typeof cardOrBundle === 'string'
        ? { pairing_bundle: cardOrBundle }
        : { card: cardOrBundle }),
      ...(input.displayName !== undefined ? { display_name: input.displayName } : {}),
      ...(input.authToken !== undefined ? { auth_token: input.authToken } : {}),
      ...(input.exposedSprites !== undefined ? { exposed_sprites: input.exposedSprites } : {}),
      ...(input.allowAutoJoinRooms !== undefined
        ? { allow_auto_join_rooms: input.allowAutoJoinRooms }
        : {}),
    }
    const response = await this.adminFetch(id, '/api/admin/peers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response) {
      throw new TransportError(`adding a peer requires an admin token for ${id}`, 'admin_required')
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'add peer failed')
    }
    const result = response.json<Record<string, unknown>>()
    return { supported: true, peer: isRecord(result) ? result : null }
  }

  /** `PATCH /api/admin/peers/:node_id`. */
  async updatePeer(
    id: string,
    peerNodeId: string,
    patch: {
      enabled?: boolean
      display_name?: string
      exposed_sprites?: 'all' | 'none' | string[]
      allow_auto_join_rooms?: boolean
      auth_token?: string | null
    },
  ): Promise<PeerMutationResult> {
    await this.ensureOnline(id)
    const response = await this.adminFetch(
      id,
      `/api/admin/peers/${encodeURIComponent(peerNodeId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.display_name !== undefined ? { display_name: patch.display_name } : {}),
          ...(patch.exposed_sprites !== undefined
            ? { exposed_sprites: patch.exposed_sprites }
            : {}),
          ...(patch.allow_auto_join_rooms !== undefined
            ? { allow_auto_join_rooms: patch.allow_auto_join_rooms }
            : {}),
          ...(patch.auth_token !== undefined ? { auth_token: patch.auth_token } : {}),
        }),
      },
    )
    if (!response) {
      throw new TransportError(
        `updating a peer requires an admin token for ${id}`,
        'admin_required',
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'update peer failed')
    }
    const result = response.json<Record<string, unknown>>()
    return { supported: true, peer: isRecord(result) ? result : null }
  }

  /** `DELETE /api/admin/peers/:node_id`. A 404 is reported, not retried. */
  async removePeer(id: string, peerNodeId: string): Promise<{ deleted: boolean; node_id: string }> {
    await this.ensureOnline(id)
    const response = await this.adminFetch(
      id,
      `/api/admin/peers/${encodeURIComponent(peerNodeId)}`,
      { method: 'DELETE' },
    )
    if (!response) {
      throw new TransportError(
        `removing a peer requires an admin token for ${id}`,
        'admin_required',
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'remove peer failed')
    }
    const body = response.json<Record<string, unknown>>()
    return {
      deleted: body['deleted'] !== false,
      node_id: stringField(body['node_id']) || peerNodeId,
    }
  }

  /** `GET /api/peer/invites` with communication auth. */
  async listInvites(id: string): Promise<PeerInvitesResult> {
    await this.ensureOnline(id)
    try {
      const response = await this.transportOf(id).fetch('/api/peer/invites')
      if (isUnsupportedStatus(response.status)) return { supported: false, invites: [] }
      if (response.status < 200 || response.status > 299) {
        throw new TransportHttpError(response.status, response.text(), 'list peer invites failed')
      }
      const body = response.json<Record<string, unknown>>()
      return {
        supported: true,
        invites: Array.isArray(body['invites'])
          ? (body['invites'].filter(isRecord) as unknown as PendingInviteView[])
          : [],
      }
    } catch (error) {
      if (error instanceof TransportHttpError) throw error
      return { supported: false, invites: [] }
    }
  }

  private async inviteAction(
    id: string,
    inviteId: string,
    action: 'accept' | 'decline',
  ): Promise<PeerInviteActionResult> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(
      `/api/peer/invites/${encodeURIComponent(inviteId)}/${action}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    )
    if (isUnsupportedStatus(response.status)) return { supported: false, invite: null }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), `${action} peer invite failed`)
    }
    const body = response.json<Record<string, unknown>>()
    return {
      supported: true,
      invite: isRecord(body['invite']) ? (body['invite'] as Record<string, unknown>) : null,
    }
  }

  async acceptInvite(id: string, inviteId: string): Promise<PeerInviteActionResult> {
    return this.inviteAction(id, inviteId, 'accept')
  }

  async declineInvite(id: string, inviteId: string): Promise<PeerInviteActionResult> {
    return this.inviteAction(id, inviteId, 'decline')
  }

  /** `POST /api/rooms/:room_id/member-dm` with communication auth. */
  async sendRoomMemberDm(
    id: string,
    roomId: string,
    input: { targetMemberId: string; content: string; senderId?: string },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const senderId = input.senderId?.trim() || this.conn(id)?.participantId || ''
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/member-dm`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target_member_id: input.targetMemberId,
          content: input.content,
          ...(senderId ? { sender_id: senderId } : {}),
        }),
      },
    )
    if (response.status === 404 || response.status === 405) {
      throw new TransportError(
        'member direct messages are not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'send member DM failed')
    }
    return response.json<Record<string, unknown>>()
  }

  /**
   * Deliver one bridged room turn to another online CoWorker without touching
   * the user's private DM channel.
   *
   * Main actors use `POST /v1/chat/completions` (synchronous OpenAI-compatible
   * surface exposed over both Direct and Relay E2EE, completely isolated from
   * the DSH user's `main` DM). Sprites — and servers without `/v1/chat/completions`
   * — use `POST /messages` with a `dsh-bridge:` `conversation_id`, which
   * `ProactiveHub` intercepts before DM ingestion and hands back to
   * `CrossNodeBridge` to post into the host room.
   */
  async sendBridgedPrompt(
    targetCoworkerId: string,
    input: {
      remoteActor: string
      prompt: string
      senderName: string
      conversationId: string
      roomName?: string
    },
  ): Promise<string | null> {
    await this.ensureOnline(targetCoworkerId)
    const actor = input.remoteActor.trim() || 'main'
    const sprite = actor.startsWith('sprite:') ? actor.slice('sprite:'.length) : ''
    const roomPrefix = input.roomName?.trim()
      ? `[Room "${input.roomName.trim()}"] ${input.senderName}: `
      : `[Room] ${input.senderName}: `
    const framedPrompt = `${roomPrefix}${input.prompt}`

    if (!sprite) {
      let openaiResponse: TransportResponse | null
      try {
        openaiResponse = await this.transportOf(targetCoworkerId).fetch('/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'coworker',
            stream: false,
            user: input.conversationId,
            messages: [{ role: 'user', content: framedPrompt }],
          }),
        })
      } catch {
        openaiResponse = null
      }
      if (openaiResponse && openaiResponse.status >= 200 && openaiResponse.status <= 299) {
        try {
          const parsed = openaiResponse.json<Record<string, unknown>>()
          const choices = Array.isArray(parsed['choices']) ? parsed['choices'] : []
          const first = isRecord(choices[0]) ? choices[0] : {}
          const msg = isRecord(first['message']) ? first['message'] : {}
          if (typeof msg['content'] === 'string' && msg['content'].trim()) {
            return msg['content'].trim()
          }
        } catch {
          // Fall through to legacy replyTextOf extraction.
        }
        return replyTextOf(openaiResponse)
      }
      if (
        openaiResponse &&
        openaiResponse.status !== 404 &&
        openaiResponse.status !== 405 &&
        openaiResponse.status !== 503
      ) {
        throw new TransportHttpError(
          openaiResponse.status,
          openaiResponse.text(),
          'bridged prompt failed',
        )
      }
    }

    // Deliver to a sprite (or fallback when `/v1/chat/completions` is absent)
    // via `POST /messages` carrying the `dsh-bridge:` conversation ID. Never
    // fall back to `sendText({ channelId: 'main' })`, which leaks into DM.
    const senderId = this.participantOf(targetCoworkerId)
    const response = await this.transportOf(targetCoworkerId).fetch('/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sender_id: senderId,
        content: framedPrompt,
        conversation_id: input.conversationId,
        ...(sprite ? { target: `sprite:${sprite}` } : {}),
      }),
    })
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'bridged prompt failed')
    }
    return replyTextOf(response)
  }

  /** Post an assistant reply back into the host node's room transcript. */
  async postBridgedRoomReply(
    hostCoworkerId: string,
    roomId: string,
    input: {
      senderId: string
      senderName: string
      content: string
      originNodeId: string
      originActor: string
      bridgeEventId: string
    },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(hostCoworkerId)
    const response = await this.transportOf(hostCoworkerId).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sender_id: input.senderId,
          sender_name: input.senderName,
          content: input.content,
          extra: {
            bridged_by_dsh: true,
            origin_node_id: input.originNodeId,
            origin_actor: input.originActor,
            bridge_event_id: input.bridgeEventId,
          },
        }),
      },
    )
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'post bridged reply failed')
    }
    const result = response.json<Record<string, unknown>>()
    const room = isRecord(result['room']) ? result['room'] : null
    const message = isRecord(result['message']) ? result['message'] : null
    if (room && message) {
      this.hub.applyRoomMessage(hostCoworkerId, room, message, [])
    }
    return result
  }

  async sendText(id: string, input: SendTextInput): Promise<ProactiveMessage> {
    await this.ensureOnline(id)
    const conn = this.conn(id)
    if (!conn) throw new TransportError(`unknown coworker ${id}`, 'unknown_coworker')
    const participantId = this.participantOf(id)
    // Direct chats and sprites carry inline bytes only; a room CAS reference
    // means nothing outside the room that issued it.
    const attachments = (input.attachments ?? [])
      .filter((attachment) => Boolean(attachment.data))
      .slice(0, MAX_ATTACHMENTS)
    for (const attachment of attachments) {
      const bytes = Buffer.from(attachment.data ?? '', 'base64')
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
      kind?: 'group' | 'channel' | 'space'
      spaceId?: string | null
      childRoomIds?: readonly string[]
      channelPostPolicy?: 'all' | 'admins_only'
      allowComments?: boolean
      allowMemberDm?: boolean
      readReceiptsEnabled?: boolean
      analyticsVisibility?: 'owner_only' | 'admins'
      maxAttachmentBytes?: number
      maxRoomStorageBytes?: number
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
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.spaceId !== undefined ? { space_id: input.spaceId } : {}),
        ...(input.childRoomIds ? { child_room_ids: [...input.childRoomIds] } : {}),
        ...(input.channelPostPolicy ? { channel_post_policy: input.channelPostPolicy } : {}),
        ...(input.allowComments !== undefined ? { allow_comments: input.allowComments } : {}),
        ...(input.allowMemberDm !== undefined ? { allow_member_dm: input.allowMemberDm } : {}),
        ...(input.readReceiptsEnabled !== undefined
          ? { read_receipts_enabled: input.readReceiptsEnabled }
          : {}),
        ...(input.analyticsVisibility ? { analytics_visibility: input.analyticsVisibility } : {}),
        ...(input.maxAttachmentBytes !== undefined
          ? { max_attachment_bytes: input.maxAttachmentBytes }
          : {}),
        ...(input.maxRoomStorageBytes !== undefined
          ? { max_room_storage_bytes: input.maxRoomStorageBytes }
          : {}),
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
    // The Client may speak camelCase for legacy fields; the server only reads
    // snake_case. Translate both spellings without overriding an explicit one.
    const aliases: Array<[string, string]> = [
      ['defaultUnmentionedPolicy', 'default_unmentioned_policy'],
      ['maxAutoHops', 'max_auto_hops'],
      ['spaceId', 'space_id'],
      ['childRoomIds', 'child_room_ids'],
      ['channelPostPolicy', 'channel_post_policy'],
      ['allowComments', 'allow_comments'],
      ['allowMemberDm', 'allow_member_dm'],
      ['readReceiptsEnabled', 'read_receipts_enabled'],
      ['analyticsVisibility', 'analytics_visibility'],
      ['maxAttachmentBytes', 'max_attachment_bytes'],
      ['maxRoomStorageBytes', 'max_room_storage_bytes'],
    ]
    for (const [camel, snake] of aliases) {
      if (input[camel] !== undefined && patch[snake] === undefined) patch[snake] = input[camel]
      delete patch[camel]
    }
    if (Array.isArray(input['members'])) {
      patch['members'] = this.membersWithUser(id, input['members'])
    }
    const response = await this.transportOf(id).fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (response.status < 200 || response.status > 299) {
      this.applyRoomGoneTombstone(id, roomId, response)
      throw new TransportHttpError(response.status, response.text(), 'update room failed')
    }
    const room = response.json<Record<string, unknown>>()
    this.hub.applyRoomUpdate(id, room)
    return room
  }

  /** Delete one room on the teammate and drop it from the Host cache. */
  async deleteRoom(id: string, roomId: string): Promise<{ deleted: boolean; id: string }> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(`/api/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE',
    })
    if (response.status < 200 || response.status > 299) {
      this.applyRoomGoneTombstone(id, roomId, response)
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

  /**
   * GET a read-only Phase 1B endpoint. A legacy teammate that never mounted the
   * route returns 404/405; that is a capability answer, not an error, so the
   * caller receives its fallback and the UI can hide unsupported controls.
   */
  private async optionalRoomGet(
    id: string,
    path: string,
    fallback: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(path)
    if (response.status === 404 || response.status === 405) return fallback
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'room request failed')
    }
    try {
      return response.json<Record<string, unknown>>()
    } catch {
      return fallback
    }
  }

  private applyRoomGoneTombstone(id: string, roomId: string, response: TransportResponse): void {
    if (response.status !== 410) return
    let body: Record<string, unknown>
    try {
      body = response.json<Record<string, unknown>>()
    } catch {
      return
    }
    const tombstone = body['migrated_to']
    if (!isRecord(tombstone)) return
    const room = this.hub.rooms(id).find((candidate) => candidate.id === roomId)
    if (room) this.hub.applyRoomMigrated(id, room, tombstone)
  }

  /**
   * POST/PATCH/DELETE a room action and merge the returned room snapshot.
   * Legacy 404/405 is reported as an explicit `unsupported` transport error so
   * the Client can show a capability message instead of a raw HTTP failure.
   */
  private async roomAction(
    id: string,
    path: string,
    init: TransportRequest,
    context: string,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(path, init)
    if (response.status === 404 || response.status === 405) {
      throw new TransportError(`${context} is not supported by this teammate`, 'unsupported', 404)
    }
    if (response.status < 200 || response.status > 299) {
      const roomPath = /^\/api\/rooms\/([^/?]+)/.exec(path)
      const roomId = roomPath?.[1]
      if (roomId) {
        try {
          this.applyRoomGoneTombstone(id, decodeURIComponent(roomId), response)
        } catch {
          // Malformed percent-encoding must not replace the original HTTP error.
        }
      }
      throw new TransportHttpError(response.status, response.text(), `${context} failed`)
    }
    const body = response.json<Record<string, unknown>>()
    const room = isRecord(body['room']) ? body['room'] : body
    if (typeof room['id'] === 'string' && room['id'].trim()) this.hub.applyRoomUpdate(id, room)
    return body
  }

  /** POST JSON helper for the governance/announcement/board routes. */
  private async roomActionJson(
    id: string,
    roomId: string,
    suffix: string,
    method: string,
    body: Record<string, unknown>,
    context: string,
  ): Promise<Record<string, unknown>> {
    return this.roomAction(
      id,
      `/api/rooms/${encodeURIComponent(roomId)}${suffix}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      context,
    )
  }

  async inviteRoomMember(
    id: string,
    roomId: string,
    input: { member: Record<string, unknown>; historyMode?: 'since_joined' | 'recent_20' | 'all' },
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      '/members/invite',
      'POST',
      {
        member: input.member,
        ...(input.historyMode ? { history_mode: input.historyMode } : {}),
      },
      'invite room member',
    )
  }

  async kickRoomMember(
    id: string,
    roomId: string,
    memberId: string,
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      `/members/${encodeURIComponent(memberId)}/kick`,
      'POST',
      {},
      'kick room member',
    )
  }

  async setRoomMemberRole(
    id: string,
    roomId: string,
    memberId: string,
    role: 'admin' | 'member',
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      `/members/${encodeURIComponent(memberId)}/role`,
      'PATCH',
      { role },
      'set room member role',
    )
  }

  async transferRoomOwner(
    id: string,
    roomId: string,
    targetMemberId: string,
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      '/transfer-owner',
      'POST',
      { target_member_id: targetMemberId },
      'transfer room owner',
    )
  }

  /** Leave a room and keep its local transcript as a read-only archive. */
  async leaveRoom(id: string, roomId: string): Promise<Record<string, unknown>> {
    const body = await this.roomActionJson(id, roomId, '/leave', 'POST', {}, 'leave room')
    this.hub.archiveRoom(id, roomId, 'left')
    return body
  }

  async setRoomAnnouncement(
    id: string,
    roomId: string,
    input: { content: string; mentionAll?: boolean },
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      '/announcement',
      'PUT',
      { content: input.content, mention_all: input.mentionAll === true },
      'set room announcement',
    )
  }

  async clearRoomAnnouncement(id: string, roomId: string): Promise<Record<string, unknown>> {
    return this.roomAction(
      id,
      `/api/rooms/${encodeURIComponent(roomId)}/announcement`,
      { method: 'DELETE' },
      'clear room announcement',
    )
  }

  async listRoomBoard(id: string, roomId: string): Promise<readonly Record<string, unknown>[]> {
    const body = await this.optionalRoomGet(id, `/api/rooms/${encodeURIComponent(roomId)}/board`, {
      board: [],
    })
    return Array.isArray(body['board']) ? body['board'].filter(isRecord) : []
  }

  async upsertRoomBoardItem(
    id: string,
    roomId: string,
    item: {
      id?: string
      title: string
      content?: string
      status?: 'todo' | 'in_progress' | 'done' | null
      assigneeId?: string
      pinnedMessageId?: string
    },
  ): Promise<readonly Record<string, unknown>[]> {
    const body = await this.roomActionJson(
      id,
      roomId,
      '/board',
      'POST',
      {
        title: item.title,
        ...(item.id ? { id: item.id } : {}),
        ...(item.content !== undefined ? { content: item.content } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.assigneeId ? { assignee_id: item.assigneeId } : {}),
        ...(item.pinnedMessageId ? { pinned_message_id: item.pinnedMessageId } : {}),
      },
      'update room board',
    )
    return Array.isArray(body['board']) ? body['board'].filter(isRecord) : []
  }

  async deleteRoomBoardItem(
    id: string,
    roomId: string,
    itemId: string,
  ): Promise<readonly Record<string, unknown>[]> {
    const body = await this.roomAction(
      id,
      `/api/rooms/${encodeURIComponent(roomId)}/board/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
      'delete room board item',
    )
    return Array.isArray(body['board']) ? body['board'].filter(isRecord) : []
  }

  async editRoomMessage(
    id: string,
    roomId: string,
    messageId: string,
    content: string,
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      `/messages/${encodeURIComponent(messageId)}`,
      'PATCH',
      { content },
      'edit room message',
    )
  }

  async recallRoomMessage(
    id: string,
    roomId: string,
    messageId: string,
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      `/messages/${encodeURIComponent(messageId)}/recall`,
      'POST',
      {},
      'recall room message',
    )
  }

  async toggleRoomReaction(
    id: string,
    roomId: string,
    messageId: string,
    emoji: string,
    mode: 'add' | 'remove' | 'toggle' = 'toggle',
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      `/messages/${encodeURIComponent(messageId)}/reactions`,
      'POST',
      { emoji, mode },
      'react to room message',
    )
  }

  async forwardRoomMessages(
    id: string,
    roomId: string,
    input: {
      sourceRoomId: string
      messageIds: readonly string[]
      note?: string
    },
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      '/forward',
      'POST',
      {
        source_room_id: input.sourceRoomId,
        message_ids: [...input.messageIds],
        ...(input.note ? { note: input.note } : {}),
      },
      'forward room messages',
    )
  }

  async searchRoomMessages(
    id: string,
    roomId: string,
    query: {
      q?: string
      speakerId?: string
      hasAttachments?: boolean
      limit?: number
    } = {},
  ): Promise<readonly Record<string, unknown>[]> {
    await this.ensureOnline(id)
    const params = new URLSearchParams()
    if (query.q !== undefined) params.set('q', query.q)
    if (query.speakerId) params.set('speaker_id', query.speakerId)
    if (query.hasAttachments !== undefined) {
      params.set('has_attachments', query.hasAttachments ? 'true' : 'false')
    }
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const suffix = params.size > 0 ? `?${params.toString()}` : ''
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/search${suffix}`,
    )
    if (response.status === 404 || response.status === 405) return []
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'search room messages failed')
    }
    const body = response.json<Record<string, unknown>>()
    return Array.isArray(body['messages']) ? body['messages'].filter(isRecord) : []
  }

  async roomThreadMessages(
    id: string,
    roomId: string,
    threadRootId: string,
    limit = 100,
  ): Promise<readonly Record<string, unknown>[]> {
    await this.ensureOnline(id)
    const params = new URLSearchParams({
      thread_root_id: threadRootId,
      limit: String(Math.min(Math.max(1, Math.trunc(limit)), 500)),
    })
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/messages?${params.toString()}`,
    )
    if (response.status === 404 || response.status === 405) return []
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'load room thread failed')
    }
    const body = response.json<Record<string, unknown>>()
    return Array.isArray(body['messages']) ? body['messages'].filter(isRecord) : []
  }

  async getRoomReadReceipts(
    id: string,
    roomId: string,
  ): Promise<{ enabled: boolean; cursors: readonly Record<string, unknown>[] }> {
    const body = await this.optionalRoomGet(
      id,
      `/api/rooms/${encodeURIComponent(roomId)}/read-receipts`,
      { enabled: false, cursors: [] },
    )
    return {
      enabled: body['enabled'] === true,
      cursors: Array.isArray(body['cursors']) ? body['cursors'].filter(isRecord) : [],
    }
  }

  async markRoomRead(
    id: string,
    roomId: string,
    upToSeq?: number,
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      '/read',
      'POST',
      upToSeq !== undefined ? { up_to_seq: upToSeq } : {},
      'mark room read',
    )
  }

  async sendRoomTyping(
    id: string,
    roomId: string,
    active = true,
  ): Promise<Record<string, unknown>> {
    return this.roomActionJson(
      id,
      roomId,
      '/typing',
      'POST',
      {
        actor_id: 'user',
        actor_name: this.userDisplayName(),
        active,
      },
      'send room typing',
    )
  }

  /** HATEOAS capability document; legacy servers answer with an empty v0 doc. */
  async getRoomOperations(id: string, roomId: string): Promise<Record<string, unknown>> {
    const body = await this.optionalRoomGet(
      id,
      `/api/rooms/${encodeURIComponent(roomId)}/operations`,
      { protocol_version: 0, operations: [] },
    )
    return {
      ...body,
      protocol_version: Number(body['protocol_version'] ?? 0) || 0,
      operations: Array.isArray(body['operations']) ? body['operations'].filter(isRecord) : [],
    }
  }

  /**
   * Chunked attachment upload through the teammate's CAS-backed endpoint.
   *
   * A legacy server that predates the route answers 404/405 for `init`; the
   * caller reports `supported: false` and the Composer falls back to inline
   * attachments instead of surfacing an HTTP error.
   */
  async uploadRoomAttachment(
    id: string,
    roomId: string,
    input: { filename: string; mediaType: string; data: Buffer; kind?: string },
  ): Promise<{ supported: boolean; attachment?: Record<string, unknown>; reason?: string }> {
    await this.ensureOnline(id)
    const transport = this.transportOf(id)
    const base = `/api/rooms/${encodeURIComponent(roomId)}/attachments`
    const init = await transport.fetch(`${base}/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: input.filename,
        expected_size: input.data.byteLength,
        media_type: input.mediaType,
        ...(input.kind ? { kind: input.kind } : {}),
      }),
    })
    if (init.status === 404 || init.status === 405) {
      return { supported: false, reason: 'attachments are not supported by this teammate' }
    }
    if (init.status < 200 || init.status > 299) {
      throw new TransportHttpError(init.status, init.text(), 'start attachment upload failed')
    }
    const upload = init.json<Record<string, unknown>>()
    const uploadId = String(upload['upload_id'] ?? '')
    if (!uploadId) {
      return { supported: false, reason: 'the teammate did not return an upload id' }
    }
    for (let offset = 0; offset < input.data.byteLength; offset += UPLOAD_CHUNK_BYTES) {
      const chunk = input.data.subarray(offset, offset + UPLOAD_CHUNK_BYTES)
      const response = await transport.fetch(
        `${base}/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: chunk,
        },
      )
      if (response.status === 404 || response.status === 405) {
        return { supported: false, reason: 'attachment chunk upload is not supported' }
      }
      if (response.status < 200 || response.status > 299) {
        throw new TransportHttpError(
          response.status,
          response.text(),
          `attachment chunk at offset ${offset} failed`,
        )
      }
    }
    const complete = await transport.fetch(`${base}/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    if (complete.status === 404 || complete.status === 405) {
      return { supported: false, reason: 'attachment completion is not supported' }
    }
    if (complete.status < 200 || complete.status > 299) {
      throw new TransportHttpError(
        complete.status,
        complete.text(),
        'complete attachment upload failed',
      )
    }
    return { supported: true, attachment: complete.json<Record<string, unknown>>() }
  }

  /** Fetch one attachment binary, forwarding a `Range` header when present. */
  async fetchRoomAttachment(
    id: string,
    roomId: string,
    attachmentId: string,
    rangeHeader?: string,
  ): Promise<{ supported: boolean; response?: TransportResponse }> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(attachmentId)}`,
      {
        ...(rangeHeader ? { headers: { range: rangeHeader } } : {}),
      },
    )
    if (response.status === 404 || response.status === 405) {
      return { supported: false, response }
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text().slice(0, 500),
        `download attachment failed with HTTP ${response.status}`,
      )
    }
    return { supported: true, response }
  }

  /**
   * `GET /api/rooms/:room_id/snapshot` with admin auth when available, and the
   * transport's communication auth otherwise.
   */
  async exportRoomSnapshot(coworkerId: string, roomId: string): Promise<Record<string, unknown>> {
    await this.ensureOnline(coworkerId)
    const adminToken = this.adminTokenOf(coworkerId)
    const response = await this.transportOf(coworkerId).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/snapshot`,
      adminToken ? { headers: { authorization: `Bearer ${adminToken}` } } : {},
    )
    if (response.status === 404 || response.status === 405) {
      throw new TransportError(
        'room snapshots are not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'export room snapshot failed')
    }
    return response.json<Record<string, unknown>>()
  }

  /** `POST /api/rooms/import` onto another teammate. */
  async importRoomSnapshot(
    coworkerId: string,
    input: {
      snapshot: Record<string, unknown>
      newRoomId?: string
      newHostNodeId?: string
      addressMappings?: ReadonlyArray<{ from: string; to: string }>
      remapMembers?: boolean
    },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(coworkerId)
    const currentConn = this.conn(coworkerId)
    const response = await this.transportOf(coworkerId).fetch('/api/rooms/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        snapshot: input.snapshot,
        ...(input.newRoomId ? { new_room_id: input.newRoomId } : {}),
        ...(input.newHostNodeId ? { new_host_node_id: input.newHostNodeId } : {}),
        ...(input.addressMappings ? { address_mappings: [...input.addressMappings] } : {}),
        ...(input.remapMembers !== undefined ? { remap_members: input.remapMembers } : {}),
      }),
    })
    if (response.status === 404 || response.status === 405) {
      throw new TransportError('room import is not supported by this teammate', 'unsupported', 404)
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'import room snapshot failed')
    }
    const result = response.json<Record<string, unknown>>()
    if (currentConn && isRecord(result['room'])) this.hub.ingestRooms(coworkerId, [result['room']])
    return result
  }

  /**
   * Stream one room attachment from a source host into the target's CAS.
   *
   * Binary chunks are 4 MiB so a Relay E2EE frame stays bounded. The original
   * `attachment_id` (and optional sequencing metadata) is preserved through the
   * target's init payload, which is what makes migrated messages resolve.
   */
  async transferRoomAttachment(
    sourceCoworkerId: string,
    sourceRoomId: string,
    targetCoworkerId: string,
    targetRoomId: string,
    meta: {
      attachment_id: string
      filename: string
      media_type: string
      size: number
      sha256?: string
      kind?: string
      message_seq?: number | null
      created_at?: string
    },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(sourceCoworkerId)
    await this.ensureOnline(targetCoworkerId)
    if (meta.size === 0) {
      // The server forbids zero-byte attachment uploads; avoid creating an
      // upload session that can only fail because its required chunk is empty.
      throw new TransportError(
        'zero-byte attachments cannot be transferred',
        'attachment_invalid_size',
      )
    }
    const targetTransport = this.transportOf(targetCoworkerId)
    const base = `/api/rooms/${encodeURIComponent(targetRoomId)}/attachments`
    const init = await targetTransport.fetch(`${base}/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: meta.filename,
        media_type: meta.media_type,
        expected_size: meta.size,
        ...(meta.sha256 ? { sha256: meta.sha256 } : {}),
        ...(meta.kind ? { kind: meta.kind } : {}),
        attachment_id: meta.attachment_id,
        ...(meta.message_seq !== undefined ? { message_seq: meta.message_seq } : {}),
        ...(meta.created_at ? { created_at: meta.created_at } : {}),
      }),
    })
    if (init.status === 404 || init.status === 405) {
      throw new TransportError(
        'attachment transfer is not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (init.status < 200 || init.status > 299) {
      throw new TransportHttpError(init.status, init.text(), 'start attachment transfer failed')
    }
    const upload = init.json<Record<string, unknown>>()
    const uploadId = stringField(upload['upload_id'])
    if (!uploadId)
      throw new TransportError('transfer init returned no upload id', 'invalid_response')
    const putChunk = async (bytes: Buffer, offset: number): Promise<void> => {
      const response = await targetTransport.fetch(
        `${base}/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: bytes,
        },
      )
      if (response.status === 404 || response.status === 405) {
        throw new TransportError(
          'attachment chunks are not supported by this teammate',
          'unsupported',
        )
      }
      if (response.status < 200 || response.status > 299) {
        throw new TransportHttpError(
          response.status,
          response.text(),
          `attachment transfer chunk at offset ${offset} failed`,
        )
      }
    }

    if (meta.size <= UPLOAD_CHUNK_BYTES) {
      const source = await this.fetchRoomAttachment(
        sourceCoworkerId,
        sourceRoomId,
        meta.attachment_id,
      )
      if (!source.supported || !source.response) {
        throw new TransportError('the source attachment is unavailable', 'attachment_missing', 404)
      }
      if (source.response.status !== 200 || source.response.body.byteLength !== meta.size) {
        throw new TransportError(
          `source attachment response ${source.response.status} with size ${source.response.body.byteLength} does not match expected 200 with size ${meta.size}`,
          'attachment_incomplete',
          502,
        )
      }
      await putChunk(source.response.body, 0)
    } else {
      for (let offset = 0; offset < meta.size; offset += UPLOAD_CHUNK_BYTES) {
        const end = Math.min(meta.size - 1, offset + UPLOAD_CHUNK_BYTES - 1)
        const source = await this.fetchRoomAttachment(
          sourceCoworkerId,
          sourceRoomId,
          meta.attachment_id,
          `bytes=${offset}-${end}`,
        )
        if (!source.supported || !source.response) {
          throw new TransportError(
            'the source attachment is unavailable',
            'attachment_missing',
            404,
          )
        }
        const expected = end - offset + 1
        let body: Buffer
        if (source.response.status === 206) {
          const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
            source.response.headers.get('content-range') ?? '',
          )
          if (
            !contentRange ||
            Number(contentRange[1]) !== offset ||
            Number(contentRange[2]) !== end ||
            Number(contentRange[3]) !== meta.size ||
            source.response.body.byteLength !== expected
          ) {
            throw new TransportError(
              `source attachment range at offset ${offset} does not match the requested bytes`,
              'attachment_incomplete',
              502,
            )
          }
          body = source.response.body
        } else if (source.response.status === 200) {
          if (source.response.body.byteLength !== meta.size) {
            throw new TransportError(
              `source attachment size ${source.response.body.byteLength} does not match expected ${meta.size}`,
              'attachment_incomplete',
              502,
            )
          }
          body = source.response.body.subarray(offset, end + 1)
        } else {
          throw new TransportError(
            `source attachment returned unexpected HTTP ${source.response.status}`,
            'attachment_incomplete',
            502,
          )
        }
        await putChunk(body, offset)
      }
    }

    const complete = await targetTransport.fetch(
      `${base}/${encodeURIComponent(uploadId)}/complete`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    )
    if (complete.status === 404 || complete.status === 405) {
      throw new TransportError(
        'attachment completion is not supported by this teammate',
        'unsupported',
      )
    }
    if (complete.status < 200 || complete.status > 299) {
      throw new TransportHttpError(
        complete.status,
        complete.text(),
        'complete attachment transfer failed',
      )
    }
    return complete.json<Record<string, unknown>>()
  }

  /** `POST /api/rooms/:room_id/migrate/preflight` with communication auth. */
  async preflightRoomMigration(
    sourceCoworkerId: string,
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(sourceCoworkerId)
    const response = await this.transportOf(sourceCoworkerId).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/migrate/preflight`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    if (response.status === 404 || response.status === 405 || response.status === 503) {
      throw new TransportError(
        'room migration preflight is not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text(),
        'room migration preflight failed',
      )
    }
    return response.json<Record<string, unknown>>()
  }

  /**
   * `POST /api/rooms/:room_id/migrate/mark-migrated`.
   *
   * On success the host cache adopts the returned tombstone immediately so the
   * UI does not have to wait for the SSE echo.
   */
  async markRoomMigrated(
    sourceCoworkerId: string,
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(sourceCoworkerId)
    const adminToken = this.adminTokenOf(sourceCoworkerId)
    const response = await this.transportOf(sourceCoworkerId).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/migrate/mark-migrated`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
    )
    if (response.status === 404 || response.status === 405 || response.status === 503) {
      throw new TransportError(
        'room migration is not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'mark room migrated failed')
    }
    const result = response.json<Record<string, unknown>>()
    if (isRecord(result['room']) && isRecord(result['tombstone'])) {
      this.hub.applyRoomMigrated(sourceCoworkerId, result['room'], result['tombstone'])
    }
    return result
  }

  /** Ask a third-party peer to explicitly consent to a new room host. */
  async requestPeerMigrationTrust(
    sourceCoworkerId: string,
    roomId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(sourceCoworkerId)
    const response = await this.transportOf(sourceCoworkerId).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/migrate/request-peer-trust`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    if (response.status === 404 || response.status === 405 || response.status === 503) {
      throw new TransportError(
        'peer migration requests are not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text(),
        'request peer migration trust failed',
      )
    }
    return response.json<Record<string, unknown>>()
  }

  /**
   * `GET /api/peer/migration-requests`; an older server reports unsupported
   * instead of failing the peer overview.
   */
  async listMigrationRequests(
    coworkerId: string,
  ): Promise<{ supported: boolean; requests: Record<string, unknown>[] }> {
    await this.ensureOnline(coworkerId)
    const response = await this.transportOf(coworkerId).fetch('/api/peer/migration-requests')
    if (isUnsupportedStatus(response.status)) return { supported: false, requests: [] }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text(),
        'list migration requests failed',
      )
    }
    const body = response.json<Record<string, unknown>>()
    return {
      supported: true,
      requests: Array.isArray(body['requests']) ? body['requests'].filter(isRecord) : [],
    }
  }

  private async migrationRequestAction(
    coworkerId: string,
    requestId: string,
    action: 'accept' | 'decline',
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(coworkerId)
    const response = await this.transportOf(coworkerId).fetch(
      `/api/peer/migration-requests/${encodeURIComponent(requestId)}/${action}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    )
    if (isUnsupportedStatus(response.status)) {
      throw new TransportError(
        'migration requests are not supported by this teammate',
        'unsupported',
        404,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(
        response.status,
        response.text(),
        `${action} migration request failed`,
      )
    }
    return response.json<Record<string, unknown>>()
  }

  async acceptMigrationRequest(
    coworkerId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    return this.migrationRequestAction(coworkerId, requestId, 'accept')
  }

  async declineMigrationRequest(
    coworkerId: string,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    return this.migrationRequestAction(coworkerId, requestId, 'decline')
  }

  async pruneRoomAttachments(
    id: string,
    roomId: string,
    options: { maxBytes?: number; olderThanIso?: string; excludeIds?: readonly string[] } = {},
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const response = await this.transportOf(id).fetch(
      `/api/rooms/${encodeURIComponent(roomId)}/attachments/prune`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(options.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}),
          ...(options.olderThanIso ? { older_than_iso: options.olderThanIso } : {}),
          ...(options.excludeIds ? { exclude_ids: [...options.excludeIds] } : {}),
        }),
      },
    )
    if (response.status === 404 || response.status === 405) {
      return { supported: false, removed_count: 0, freed_bytes: 0 }
    }
    if (response.status < 200 || response.status > 299) {
      throw new TransportHttpError(response.status, response.text(), 'prune attachments failed')
    }
    return { supported: true, ...response.json<Record<string, unknown>>() }
  }

  /** Room analytics report, or `null` on a teammate that does not provide it. */
  async getRoomAnalytics(
    id: string,
    roomId: string,
    days = 14,
  ): Promise<Record<string, unknown> | null> {
    try {
      const body = await this.optionalRoomGet(
        id,
        `/api/rooms/${encodeURIComponent(roomId)}/analytics?days=${Math.trunc(days)}`,
        {},
      )
      return Object.keys(body).length > 0 ? body : null
    } catch (error) {
      // 403 is a real authorization answer and must reach the UI; a missing
      // analytics backend (503) is a capability gap and stays quiet.
      if (error instanceof TransportHttpError && error.status === 503) return null
      throw error
    }
  }

  /** Node-private analytics summary; `null` when unavailable or unauthorized. */
  async getNodeAnalytics(id: string, days = 14): Promise<Record<string, unknown> | null> {
    await this.ensureOnline(id)
    const conn = this.conn(id)
    const adminToken = conn?.adminToken ?? null
    if (!adminToken) return null
    const response = await this.transportOf(id).fetch(
      `/api/admin/analytics/summary?days=${Math.trunc(days)}`,
      {
        headers: { authorization: `Bearer ${adminToken}` },
      },
    )
    if (response.status < 200 || response.status > 299) return null
    try {
      const body = response.json<Record<string, unknown>>()
      return Object.keys(body).length > 0 ? body : null
    } catch {
      return null
    }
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
      replyToId?: string | null
      threadRootId?: string | null
      forwardedItems?: readonly Record<string, unknown>[]
    },
  ): Promise<Record<string, unknown>> {
    await this.ensureOnline(id)
    const attachments = (input.attachments ?? []).slice(0, MAX_ATTACHMENTS)
    for (const attachment of attachments) {
      // Uploaded files are already in the room CAS; only inline bytes need the
      // per-message size guard.
      if (!attachment.data) continue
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
          ...(input.replyToId ? { reply_to_id: input.replyToId } : {}),
          ...(input.threadRootId ? { thread_root_id: input.threadRootId } : {}),
          ...(input.forwardedItems && input.forwardedItems.length > 0
            ? { forwarded_items: input.forwardedItems }
            : {}),
        }),
      },
    )
    if (response.status < 200 || response.status > 299) {
      this.applyRoomGoneTombstone(id, roomId, response)
      throw new TransportHttpError(response.status, response.text(), 'send room message failed')
    }
    const result = response.json<Record<string, unknown>>()
    // Apply the response immediately so a server without a live SSE stream (or
    // a relay with a delayed broadcast) still updates the local transcript.
    const room = isRecord(result['room']) ? result['room'] : null
    const rawMessage = isRecord(result['message']) ? result['message'] : null
    if (room && rawMessage) {
      this.hub.applyRoomMessage(id, room, rawMessage, input.mentions ?? [])
    }
    return result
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
