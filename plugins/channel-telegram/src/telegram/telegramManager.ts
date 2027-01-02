import { getLogger } from '@coworker/logging'
import { trTelegram as tr } from '../i18n.js'
import {
  type ChannelAdapter,
  type ChannelRuntimeContext,
  type ConnectionSummary,
  type InboundChannelMessage,
  type OpaqueProgressHandle,
  type OutboundChannelMessage,
} from '@coworker/channel-contracts'
import { TelegramChannel, parseTelegramParticipant, type TelegramBotLike } from './telegram.js'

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
 * and live hot-reload via `reconfigure(bots)`. The runtime context (inbound
 * pipeline, access policy, activity, attachments) comes from the host through
 * `start(ctx)`; the manager owns only its Bot instances.
 */
export class TelegramChannelManager implements ChannelAdapter {
  readonly id = 'telegram'

  private configuredBots: Record<string, TelegramBotEntry> = {}
  private readonly activeInstances = new Map<string, ManagedBotInstance>()
  private context: ChannelRuntimeContext | null = null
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
  }

  capabilitiesFor(participantId?: string): {
    conversation_id: boolean
    attachments: boolean
    extra: boolean
    progress?: boolean
  } {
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

  knownParticipantIds(): string[] {
    const out: string[] = []
    for (const inst of this.activeInstances.values()) {
      out.push(...inst.channel.knownParticipantIds())
    }
    return out
  }

  private stopPromise: Promise<void> | null = null

  private async startInstance(instanceId: string, entry: TelegramBotEntry): Promise<void> {
    if (!this.started || !this.context || this.rootSignal?.aborted) return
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
      context: this.context,
      botToken,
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
    })
    try {
      await channel.start((msg) => this.context!.publishInbound(msg), controller.signal)
    } catch (error) {
      removeRootAbort()
      throw error
    }
    if (!this.started || !this.context || rootSig?.aborted) {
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

  private publishHealth(): void {
    if (!this.context) return
    const accounts = Object.keys(this.configuredBots).length
    const configuredActive = Object.values(this.configuredBots).filter(
      (entry) => entry.enabled !== false && Boolean(entry.bot_token?.trim()),
    ).length
    const active = this.activeInstances.size
    const state =
      !this.started || active === 0 ? 'stopped' : active < configuredActive ? 'degraded' : 'healthy'
    this.context.reportHealth({
      state,
      metrics: { accounts, active },
    })
  }

  async start(context: ChannelRuntimeContext): Promise<void> {
    this.stopPromise = null
    this.context = context
    this.rootSignal = context.signal
    this.started = true
    context.signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    for (const [instanceId, entry] of Object.entries(this.configuredBots)) {
      await this.startInstance(instanceId, entry)
    }
    this.publishHealth()
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    const run = (async () => {
      const ctx = this.context
      this.started = false
      this.context = null
      this.rootSignal = null
      for (const instanceId of [...this.activeInstances.keys()]) {
        await this.stopInstance(instanceId)
      }
      ctx?.reportHealth({
        state: 'stopped',
        metrics: { accounts: Object.keys(this.configuredBots).length, active: 0 },
      })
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
    if (!this.started || !this.context) return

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
        if (!this.started || !this.context || this.rootSignal?.aborted) return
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
      this.publishHealth()
    } catch (error) {
      this.configuredBots = prevBots
      this.publishHealth()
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

  /** The per-instance channel behind a participant, for the progress handlers. */
  private progressChannel(participantId: string): TelegramChannel | null {
    return this.resolveTargetInstance(participantId)?.channel ?? null
  }

  readonly progress = {
    open: async (
      event: InboundChannelMessage,
      text: string,
    ): Promise<OpaqueProgressHandle | null> => {
      return (await this.progressChannel(event.participant_id)?.openProgress(event, text)) ?? null
    },
    overwrite: async (
      handle: OpaqueProgressHandle,
      message: OutboundChannelMessage,
    ): Promise<{ ok: boolean; result?: string }> => {
      const channel = this.progressChannel(handle.participant_id)
      if (!channel) return { ok: false }
      return channel.overwriteProgress(handle, message)
    },
    update: async (handle: OpaqueProgressHandle, text: string): Promise<void> => {
      const channel = this.progressChannel(handle.participant_id)
      if (!channel) throw new Error('telegram instance is gone')
      await channel.updateProgress(handle, text)
    },
    close: async (handle: OpaqueProgressHandle, text: string): Promise<void> => {
      await this.progressChannel(handle.participant_id)?.closeProgress(handle, text)
    },
  }

  getInstanceConfig(instanceId: string) {
    return this.activeInstances.get(instanceId)?.channel.configSnapshot ?? null
  }

  status(): {
    name: string
    running: boolean
    health: 'healthy' | 'stopped'
    details?: Record<string, unknown>
  } {
    const accounts = Object.keys(this.configuredBots).length
    const active = this.activeInstances.size
    return {
      name: this.id,
      running: this.started && active > 0,
      health: this.started && active > 0 ? 'healthy' : 'stopped',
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
