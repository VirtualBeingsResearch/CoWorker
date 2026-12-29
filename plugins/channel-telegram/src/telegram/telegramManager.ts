import { getLogger, tr, type ConnectionSummary } from '@coworker/core'
import { ChannelActivityStore, channelActivityPath } from '@coworker/channels'
import { TelegramChannel, parseTelegramParticipant, type TelegramBotLike } from './telegram.js'
import type {
  ChannelAccessController,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundChannelMessage,
  InboundHandler,
  OutboundChannelMessage,
  ProgressTransport,
} from '@coworker/channels'

const log = getLogger('channels.telegramManager')

export interface TelegramBotEntry {
  enabled?: boolean
  display_name?: string
  bot_token?: string
  api_base_url?: string
  local_mode?: boolean
  max_download_mb?: number
  max_upload_mb?: number
  upload_timeout_seconds?: number
  poll_timeout_seconds?: number
}

export interface TelegramChannelManagerOptions {
  dataDir?: string
  /** Directory for channel state files; `<dataDir>/memory` unless set. */
  stateDir?: string
  workspaceRoot?: string
  bots?: Record<string, TelegramBotEntry>
  createBot?: (token: string, instanceId: string) => TelegramBotLike
  fetchImpl?: typeof fetch
}

interface ManagedBotInstance {
  instanceId: string
  botToken: string
  apiBaseUrl: string
  displayName: string
  localMode: boolean
  maxDownloadMb: number
  maxUploadMb: number
  uploadTimeoutSeconds: number
  pollTimeoutSeconds: number
  channel: TelegramChannel
  controller: AbortController
  removeRootAbort?: () => void
}

/**
 * Multi-bot Telegram manager matching Python's `TelegramRunner`:
 * supports simultaneous bot instances (`tg:{instance_id}:{chat_id}`)
 * and live hot-reload via `reconfigure(bots)`.
 */
export class TelegramChannelManager implements ChannelAdapter {
  readonly name = 'telegram'
  readonly participantPrefix = 'tg:'
  /**
   * Only a chat one of the configured Bots has already heard from may be
   * written to (Python `TelegramChannel.requires_known_participant`): a mistyped
   * or never-seen address is refused with a hint instead of being delivered
   * somewhere unintended.
   */
  readonly requiresKnownParticipant = true

  private configuredBots: Record<string, TelegramBotEntry> = {}
  private readonly activeInstances = new Map<string, ManagedBotInstance>()
  private inboundHandler: InboundHandler | null = null
  private access: ChannelAccessController | null = null
  private readonly activity: ChannelActivityStore
  private rootSignal: AbortSignal | null = null
  private started = false
  private readonly createBot?: (token: string, instanceId: string) => TelegramBotLike

  constructor(private readonly options: TelegramChannelManagerOptions = {}) {
    this.createBot = options.createBot
    this.configuredBots = normalizeBotMap(options.bots ?? {})
    // Said once when the runtime is created (Python `create_telegram_module`).
    const enabled = Object.values(this.configuredBots).filter(
      (entry) => entry.enabled !== false && Boolean(entry.bot_token?.trim()),
    ).length
    if (enabled > 0) log.info(tr('channel.telegram.prepared', { count: enabled }))
    // One time-keeping store for every Bot instance of this manager.
    const dataDir = options.dataDir?.trim()
    this.activity = new ChannelActivityStore(
      dataDir ? channelActivityPath(dataDir, options.stateDir) : null,
    )
  }

  setAccessController(access: ChannelAccessController): void {
    this.access = access
  }

  capabilitiesFor(participantId?: string): ChannelCapabilities {
    if (participantId) {
      const inst = this.resolveTargetInstance(participantId)
      if (inst) return inst.channel.capabilitiesFor(participantId)
    }
    return {
      conversation_id: true,
      attachments: true,
      extra: false,
      progress: true,
    }
  }

  agentInstructions(): string {
    return tr('prompt.channel.telegram')
  }

  knownParticipantIds(): string[] {
    const out: string[] = []
    for (const inst of this.activeInstances.values()) {
      out.push(...inst.channel.knownParticipantIds())
    }
    return out
  }

  private stopPromise: Promise<void> | null = null

  private async startInstance(instanceId: string, entry: TelegramBotEntry): Promise<void> {
    if (!this.started || !this.inboundHandler || this.rootSignal?.aborted) return
    const botToken = String(entry.bot_token ?? '').trim()
    if (entry.enabled === false || !botToken) return
    const apiBaseUrl = String(entry.api_base_url ?? 'https://api.telegram.org').trim()
    const displayName = String(entry.display_name ?? '').trim()
    const localMode = Boolean(entry.local_mode)
    const maxDownloadMb = typeof entry.max_download_mb === 'number' ? entry.max_download_mb : 20
    const maxUploadMb = typeof entry.max_upload_mb === 'number' ? entry.max_upload_mb : 50
    const uploadTimeoutSeconds =
      typeof entry.upload_timeout_seconds === 'number' ? entry.upload_timeout_seconds : 60
    const pollTimeoutSeconds =
      typeof entry.poll_timeout_seconds === 'number' ? entry.poll_timeout_seconds : 30

    const controller = new AbortController()
    const onRootAbort = () => controller.abort()
    const rootSig = this.rootSignal
    rootSig?.addEventListener('abort', onRootAbort, { once: true })
    const removeRootAbort = () => rootSig?.removeEventListener('abort', onRootAbort)
    const channel = new TelegramChannel({
      botToken,
      dataDir: this.options.dataDir,
      stateDir: this.options.stateDir,
      workspaceRoot: this.options.workspaceRoot,
      instanceId,
      displayName,
      apiBaseUrl,
      localMode,
      maxDownloadMb,
      maxUploadMb,
      uploadTimeoutSeconds,
      pollTimeoutSeconds,
      fetchImpl: this.options.fetchImpl,
      createBot: this.createBot ? (token) => this.createBot!(token, instanceId) : undefined,
      accessController: this.access ?? undefined,
      activity: this.activity,
    })
    try {
      await channel.start(this.inboundHandler, controller.signal)
    } catch (error) {
      removeRootAbort()
      throw error
    }
    if (!this.started || !this.inboundHandler || rootSig?.aborted) {
      removeRootAbort()
      controller.abort()
      await channel.stop().catch(() => {})
      return
    }
    this.activeInstances.set(instanceId, {
      instanceId,
      botToken,
      apiBaseUrl,
      displayName,
      localMode,
      maxDownloadMb,
      maxUploadMb,
      uploadTimeoutSeconds,
      pollTimeoutSeconds,
      channel,
      controller,
      removeRootAbort,
    })
  }

  private async stopInstance(instanceId: string): Promise<void> {
    const inst = this.activeInstances.get(instanceId)
    if (!inst) return
    this.activeInstances.delete(instanceId)
    inst.removeRootAbort?.()
    inst.controller.abort(new Error(`Telegram instance ${instanceId} reconfigured`))
    await inst.channel.stop().catch(() => {})
  }

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    this.stopPromise = null
    this.inboundHandler = onInbound
    this.rootSignal = signal
    this.started = true
    signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    for (const [instanceId, entry] of Object.entries(this.configuredBots)) {
      await this.startInstance(instanceId, entry)
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    const run = (async () => {
      this.started = false
      this.inboundHandler = null
      this.rootSignal = null
      for (const instanceId of [...this.activeInstances.keys()]) {
        await this.stopInstance(instanceId)
      }
    })()
    const tracked = run.finally(() => {
      if (this.stopPromise === tracked) {
        this.stopPromise = null
      }
    })
    this.stopPromise = tracked
    return tracked
  }

  async drainUploads(): Promise<void> {
    await Promise.all([...this.activeInstances.values()].map((inst) => inst.channel.drainUploads()))
  }

  async reconfigure(bots: Record<string, TelegramBotEntry>): Promise<void> {
    const prevBots = this.configuredBots
    this.configuredBots = normalizeBotMap(bots)
    if (!this.started || !this.inboundHandler) return

    const desiredIds = new Set(
      Object.entries(this.configuredBots)
        .filter(([, cfg]) => cfg.enabled !== false && Boolean(cfg.bot_token?.trim()))
        .map(([id]) => id),
    )

    try {
      for (const activeId of [...this.activeInstances.keys()]) {
        if (!desiredIds.has(activeId)) {
          await this.stopInstance(activeId)
        }
      }

      for (const instanceId of desiredIds) {
        if (!this.started || !this.inboundHandler || this.rootSignal?.aborted) return
        const desired = this.configuredBots[instanceId]!
        const running = this.activeInstances.get(instanceId)
        const desiredToken = String(desired.bot_token ?? '').trim()
        const desiredBase = String(desired.api_base_url ?? 'https://api.telegram.org').trim()
        const desiredDisplay = String(desired.display_name ?? '').trim()
        const desiredLocal = Boolean(desired.local_mode)
        const desiredMaxDl =
          typeof desired.max_download_mb === 'number' ? desired.max_download_mb : 20
        const desiredMaxUl = typeof desired.max_upload_mb === 'number' ? desired.max_upload_mb : 50
        const desiredUlTimeout =
          typeof desired.upload_timeout_seconds === 'number' ? desired.upload_timeout_seconds : 60
        const desiredPollTimeout =
          typeof desired.poll_timeout_seconds === 'number' ? desired.poll_timeout_seconds : 30
        if (
          running &&
          running.botToken === desiredToken &&
          running.apiBaseUrl === desiredBase &&
          running.displayName === desiredDisplay &&
          running.localMode === desiredLocal &&
          running.maxDownloadMb === desiredMaxDl &&
          running.maxUploadMb === desiredMaxUl &&
          running.uploadTimeoutSeconds === desiredUlTimeout &&
          running.pollTimeoutSeconds === desiredPollTimeout
        ) {
          continue
        }
        if (running) {
          await this.stopInstance(instanceId)
        }
        await this.startInstance(instanceId, desired)
      }
    } catch (error) {
      this.configuredBots = prevBots
      throw error
    }
  }

  /**
   * The running instance a `tg:{instance}:{chat_id}` address names, or `null`
   * when that instance is not running. An address always names exactly one Bot:
   * it is never answered by another instance (Python `TelegramRunner.send`).
   */
  private resolveTargetInstance(participantId: string): ManagedBotInstance | null {
    try {
      const { instanceId } = parseTelegramParticipant(participantId)
      return this.activeInstances.get(instanceId) ?? null
    } catch {
      return null
    }
  }

  /** A shorthand resolves only when exactly one Bot knows that chat. */
  resolveParticipant(participantId: string): string | null {
    const matches: string[] = []
    for (const inst of this.activeInstances.values()) {
      const resolved = inst.channel.resolveParticipant(participantId)
      if (resolved) matches.push(resolved)
    }
    return matches.length === 1 ? (matches[0] ?? null) : null
  }

  recordReceived(participantId: string): void {
    const inst = this.resolveTargetInstance(participantId)
    inst?.channel.recordReceived(participantId)
  }

  listConnections(): ConnectionSummary[] {
    const out: ConnectionSummary[] = []
    for (const inst of this.activeInstances.values()) {
      out.push(...inst.channel.listConnections())
    }
    return out
  }

  async send(message: OutboundChannelMessage): Promise<string> {
    const { instanceId } = parseTelegramParticipant(message.participant_id)
    const inst = this.activeInstances.get(instanceId)
    if (!inst) {
      throw new Error(tr('channel.telegram.instance_unknown', { instance: instanceId }))
    }
    return inst.channel.send(message)
  }

  async openProgress(
    event: InboundChannelMessage,
    text: string,
  ): Promise<ProgressTransport | null> {
    const inst = this.resolveTargetInstance(event.participant_id)
    if (!inst) return null
    return inst.channel.openProgress(event, text)
  }

  async overwriteProgress(
    transport: ProgressTransport,
    message: OutboundChannelMessage,
  ): Promise<{ ok: boolean; result?: string }> {
    const inst = this.resolveTargetInstance(transport.participant_id)
    if (!inst) return { ok: false }
    return inst.channel.overwriteProgress(transport, message)
  }

  async closeProgress(transport: ProgressTransport, text: string): Promise<void> {
    const inst = this.resolveTargetInstance(transport.participant_id)
    if (!inst) return
    await inst.channel.closeProgress(transport, text)
  }

  async updateProgress(transport: ProgressTransport, text: string): Promise<void> {
    const inst = this.resolveTargetInstance(transport.participant_id)
    if (!inst) throw new Error('telegram instance is gone')
    await inst.channel.updateProgress(transport, text)
  }

  getInstanceConfig(instanceId: string) {
    return this.activeInstances.get(instanceId)?.channel.configSnapshot ?? null
  }

  status(): ChannelStatusSnapshot {
    const accounts = Object.keys(this.configuredBots).length
    const active = this.activeInstances.size
    return {
      name: this.name,
      running: this.started && active > 0,
      details: {
        accounts,
        active,
        instances: [...this.activeInstances.keys()],
      },
    }
  }
}

function normalizeBotMap(raw: Record<string, TelegramBotEntry>): Record<string, TelegramBotEntry> {
  const out: Record<string, TelegramBotEntry> = {}
  for (const [id, entry] of Object.entries(raw)) {
    const key = id.trim()
    if (!key || !entry || typeof entry !== 'object') continue
    out[key] = { ...entry }
  }
  return out
}
