import { tr, type ConnectionSummary } from '@coworker/core'
import { TelegramChannel, type TelegramBotLike } from './telegram.js'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelStatusSnapshot,
  InboundHandler,
  OutboundChannelMessage,
} from './types.js'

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
}

interface ManagedBotInstance {
  instanceId: string
  botToken: string
  apiBaseUrl: string
  channel: TelegramChannel
  controller: AbortController
}

/**
 * Multi-bot Telegram manager matching Python's `TelegramRunner`:
 * supports simultaneous bot instances (`tg:{instance_id}:{chat_id}`)
 * and live hot-reload via `reconfigure(bots)`.
 */
export class TelegramChannelManager implements ChannelAdapter {
  readonly name = 'telegram'
  readonly participantPrefix = 'tg:'
  readonly requiresKnownParticipant = false

  private configuredBots: Record<string, TelegramBotEntry> = {}
  private readonly activeInstances = new Map<string, ManagedBotInstance>()
  private inboundHandler: InboundHandler | null = null
  private rootSignal: AbortSignal | null = null
  private started = false
  private readonly createBot?: (token: string, instanceId: string) => TelegramBotLike

  constructor(options: TelegramChannelManagerOptions = {}) {
    this.createBot = options.createBot
    this.configuredBots = normalizeBotMap(options.bots ?? {})
  }

  capabilitiesFor(): ChannelCapabilities {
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

  private async startInstance(instanceId: string, entry: TelegramBotEntry): Promise<void> {
    if (!this.inboundHandler) return
    const botToken = String(entry.bot_token ?? '').trim()
    if (entry.enabled === false || !botToken) return
    const controller = new AbortController()
    const onRootAbort = () => controller.abort()
    this.rootSignal?.addEventListener('abort', onRootAbort, { once: true })
    const channel = new TelegramChannel({
      botToken,
      instanceId,
      createBot: this.createBot ? (token) => this.createBot!(token, instanceId) : undefined,
    })
    await channel.start(this.inboundHandler, controller.signal)
    this.activeInstances.set(instanceId, {
      instanceId,
      botToken,
      apiBaseUrl: String(entry.api_base_url ?? 'https://api.telegram.org').trim(),
      channel,
      controller,
    })
  }

  private async stopInstance(instanceId: string): Promise<void> {
    const inst = this.activeInstances.get(instanceId)
    if (!inst) return
    this.activeInstances.delete(instanceId)
    inst.controller.abort(new Error(`Telegram instance ${instanceId} reconfigured`))
    await inst.channel.stop().catch(() => {})
  }

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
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
    this.started = false
    for (const instanceId of [...this.activeInstances.keys()]) {
      await this.stopInstance(instanceId)
    }
  }

  async reconfigure(bots: Record<string, TelegramBotEntry>): Promise<void> {
    this.configuredBots = normalizeBotMap(bots)
    if (!this.started || !this.inboundHandler) return

    const desiredIds = new Set(
      Object.entries(this.configuredBots)
        .filter(([, cfg]) => cfg.enabled !== false && Boolean(cfg.bot_token?.trim()))
        .map(([id]) => id),
    )

    for (const activeId of [...this.activeInstances.keys()]) {
      if (!desiredIds.has(activeId)) {
        await this.stopInstance(activeId)
      }
    }

    for (const instanceId of desiredIds) {
      const desired = this.configuredBots[instanceId]!
      const running = this.activeInstances.get(instanceId)
      const desiredToken = String(desired.bot_token ?? '').trim()
      const desiredBase = String(desired.api_base_url ?? 'https://api.telegram.org').trim()
      if (running && running.botToken === desiredToken && running.apiBaseUrl === desiredBase) {
        continue
      }
      if (running) {
        await this.stopInstance(instanceId)
      }
      await this.startInstance(instanceId, desired)
    }
  }

  private resolveTargetInstance(participantId: string): ManagedBotInstance | null {
    if (participantId.startsWith('tg:')) {
      const parts = participantId.split(':')
      if (parts.length >= 3 && parts[1]) {
        return this.activeInstances.get(parts[1]) ?? null
      }
    }
    if (this.activeInstances.has('default')) {
      return this.activeInstances.get('default') ?? null
    }
    const first = this.activeInstances.values().next().value
    return first ?? null
  }

  resolveParticipant(participantId: string): string | null {
    for (const inst of this.activeInstances.values()) {
      const resolved = inst.channel.resolveParticipant(participantId)
      if (resolved) return resolved
    }
    if (participantId.startsWith('telegram:')) {
      const firstId = this.activeInstances.has('default')
        ? 'default'
        : this.activeInstances.keys().next().value
      if (firstId) {
        return `tg:${firstId}:${participantId.slice('telegram:'.length)}`
      }
    }
    return null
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
    const inst = this.resolveTargetInstance(message.participant_id)
    if (!inst) {
      throw new Error('TelegramChannel is not configured or has no active bot instance')
    }
    return inst.channel.send(message)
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
