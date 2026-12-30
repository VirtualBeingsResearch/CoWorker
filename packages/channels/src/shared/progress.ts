import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getLogger, tr } from '@coworker/core'
import type {
  ChannelAdapter,
  OpaqueProgressHandle,
  OutboundChannelMessage,
} from '@coworker/channel-contracts'
import { ChannelDeliveryError } from './delivery.js'
import type { ChannelRegistry } from './registry.js'
import type { InboundChannelMessage } from '@coworker/channel-contracts'

const log = getLogger('channels.progress')

const OPEN_TIMEOUT_MS = 10_000
/** Bounded wait for closing one placeholder when its channel is stopping. */
const CHANNEL_CLOSE_TIMEOUT_MS = 3_000
const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000
const NO_PLACEHOLDER_SOURCES = new Set(['channel_upload', 'progress_reminder', 'progress_expired'])
/** Version of the on-disk record of unanswered placeholders. */
const PROGRESS_STATE_VERSION = 2

export type ClosePlaceholdersReason = 'shutdown' | 'restart' | 'channel_stopped'

export interface ClosePlaceholdersOptions {
  /**
   * Why placeholders are closing; `'restart'` uses the restarting notice,
   * `'channel_stopped'` the channel-stopped notice, everything else the
   * generic expiry notice.
   */
  reason?: ClosePlaceholdersReason
  /** Explicit replacement text; overrides the reason-based default when provided. */
  notice?: string
}

export interface ChannelProgressConfig {
  enabled: boolean
  replyReminderSeconds: number
  timeoutSeconds: number
}

export interface ProgressPlaceholder {
  participant_id: string
  conversation_id: string | null
  openedAtMs: number
  /**
   * The channel-private handle addressing the placeholder. `null` for a
   * placeholder a restart restored when its channel could not address it again.
   */
  handle: OpaqueProgressHandle | null
  reminded: boolean
  /** Text shown while someone else handles the conversation, e.g. a handoff. */
  handler: string | null
}

export interface ChannelProgressCoordinatorOptions {
  registry: ChannelRegistry
  config?: Partial<ChannelProgressConfig>
  isPaused?: () => boolean
  isSetup?: () => boolean
  onNotice?: (event: InboundChannelMessage) => Promise<void> | void
  maintenanceIntervalMs?: number
  clock?: () => number
  /**
   * File that keeps the placeholders nobody answered yet. Without it they
   * live in memory only and a restart loses both the reminder and the record.
   */
  statePath?: string
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('channel progress timeout')), timeoutMs)
    timer.unref?.()
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * Inbound thinking placeholders and reply-timeout reminders aligned with
 * Python's `src/coworker/channels/progress.py`. A placeholder is addressed by
 * an opaque, channel-private handle (`OpaqueProgressHandle`): the base never
 * interprets the state, it persists and hands it back verbatim.
 */
export class ChannelProgressCoordinator {
  private readonly registry: ChannelRegistry
  private config: ChannelProgressConfig
  private readonly isPaused: () => boolean
  private readonly isSetup: () => boolean
  private readonly onNotice?: (event: InboundChannelMessage) => Promise<void> | void
  private readonly maintenanceIntervalMs: number
  private readonly clock: () => number
  private readonly statePath: string | null

  private readonly placeholders = new Map<string, ProgressPlaceholder>()
  /** Who handles a participant right now, for placeholders opened from now on. */
  private readonly handlers = new Map<string, string>()
  private readonly locks = new Map<string, Promise<void>>()
  private maintenanceTimer: NodeJS.Timeout | null = null
  /** The unanswered placeholders of a previous process are restored once. */
  private restored = false
  private restoring: Promise<void> = Promise.resolve()

  constructor(options: ChannelProgressCoordinatorOptions) {
    this.registry = options.registry
    this.statePath = options.statePath?.trim() || null
    this.config = {
      enabled: options.config?.enabled ?? false,
      replyReminderSeconds:
        typeof options.config?.replyReminderSeconds === 'number' &&
        options.config.replyReminderSeconds >= 0
          ? Math.trunc(options.config.replyReminderSeconds)
          : 60,
      timeoutSeconds:
        typeof options.config?.timeoutSeconds === 'number' && options.config.timeoutSeconds >= 0
          ? Math.trunc(options.config.timeoutSeconds)
          : 600,
    }
    this.isPaused = options.isPaused ?? (() => false)
    this.isSetup = options.isSetup ?? (() => false)
    this.onNotice = options.onNotice
    this.maintenanceIntervalMs = options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS
    this.clock = options.clock ?? (() => Date.now())
  }

  getConfig(): ChannelProgressConfig {
    return { ...this.config }
  }

  configure(patch: Partial<ChannelProgressConfig>): void {
    if (typeof patch.enabled === 'boolean') {
      this.config.enabled = patch.enabled
    }
    if (
      typeof patch.replyReminderSeconds === 'number' &&
      Number.isFinite(patch.replyReminderSeconds) &&
      patch.replyReminderSeconds >= 0
    ) {
      this.config.replyReminderSeconds = Math.trunc(patch.replyReminderSeconds)
    }
    if (
      typeof patch.timeoutSeconds === 'number' &&
      Number.isFinite(patch.timeoutSeconds) &&
      patch.timeoutSeconds >= 0
    ) {
      this.config.timeoutSeconds = Math.trunc(patch.timeoutSeconds)
    }
  }

  start(): void {
    if (this.maintenanceTimer) return
    this.maintenanceTimer = setInterval(() => {
      void this.maintain().catch((err) => {
        log.warn('maintenance failed:', err)
      })
    }, this.maintenanceIntervalMs)
    this.maintenanceTimer.unref?.()
    this.restoring = this.restoreUnanswered().catch((err) => {
      log.warn('restoring unanswered placeholders failed:', err)
    })
  }

  stop(): void {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = null
    }
  }

  livePlaceholders(): ProgressPlaceholder[] {
    return [...this.placeholders.values()]
  }

  private isProgressAllowed(): boolean {
    return this.config.enabled && !this.isPaused() && !this.isSetup()
  }

  private serializeFor<T>(participantId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(participantId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
      () => {
        if (this.locks.get(participantId) === cleanup) {
          this.locks.delete(participantId)
        }
      },
      () => {
        if (this.locks.get(participantId) === cleanup) {
          this.locks.delete(participantId)
        }
      },
    )
    this.locks.set(participantId, cleanup)
    return next
  }

  async flush(participantId?: string): Promise<void> {
    if (participantId) {
      const { canonical } = this.registry.resolveParticipant(participantId)
      const pending = this.locks.get(canonical)
      if (pending) await pending
      return
    }
    await this.restoring
    const all = [...this.locks.values()]
    if (all.length > 0) await Promise.allSettled(all)
  }

  async onInbound(event: InboundChannelMessage): Promise<void> {
    if (NO_PLACEHOLDER_SOURCES.has(event.source ?? event.channel)) return
    if (!this.isProgressAllowed()) return
    const { canonical } = this.registry.resolveParticipant(event.participant_id)
    try {
      await this.serializeFor(canonical, async () => {
        await this.openPlaceholder(event)
      })
    } catch (err) {
      log.warn(`skipped participant=${event.participant_id}:`, err)
    }
  }

  private async openPlaceholder(event: InboundChannelMessage): Promise<void> {
    const { canonical, adapter } = this.registry.resolveParticipant(event.participant_id)
    const target = adapter ?? this.registry.fallbackChannel
    if (!target || !target.progress) return
    const caps = target.capabilitiesFor?.(canonical)
    if (!caps?.progress) return

    const existing = this.placeholders.get(canonical)
    if (existing) {
      await this.closeTransport(existing, target, tr('channel.progress.replaced'))
      this.discard(existing)
    }

    // A participant handed to someone else keeps showing that, so the user
    // reads who is thinking rather than a generic placeholder again.
    const handler = this.handlers.get(canonical) ?? null
    const text = handler ?? tr('channel.progress.thinking')
    let handle: OpaqueProgressHandle | null
    try {
      handle = await withTimeout(
        target.progress.open({ ...event, participant_id: canonical }, text),
        OPEN_TIMEOUT_MS,
      )
    } catch (err) {
      log.warn(`open failed participant=${canonical}:`, err)
      return
    }
    if (!handle) return
    this.placeholders.set(canonical, {
      participant_id: canonical,
      conversation_id: event.conversation_id ?? null,
      openedAtMs: this.clock(),
      handle,
      reminded: false,
      handler,
    })
    this.persistState()
  }

  /**
   * Names who handles a participant from now on, e.g. "handed to X; X is
   * thinking". A live placeholder is reworded in place and stays open for the
   * reply; a placeholder opened later starts with the same text. `null`
   * returns to the ordinary placeholder. Resolves to `true` when a live
   * placeholder was reworded.
   */
  async setHandler(participantId: string, text: string | null): Promise<boolean> {
    const { canonical } = this.registry.resolveParticipant(participantId)
    return this.serializeFor(canonical, async () => {
      if (text === null) this.handlers.delete(canonical)
      else this.handlers.set(canonical, text)
      const placeholder = this.placeholders.get(canonical)
      if (!placeholder?.handle) {
        this.persistState()
        return false
      }
      if (placeholder.handler === text) return true
      const reworded = await this.retitle(placeholder, text ?? tr('channel.progress.thinking'))
      if (reworded) placeholder.handler = text
      this.persistState()
      return reworded
    })
  }

  private async retitle(placeholder: ProgressPlaceholder, text: string): Promise<boolean> {
    if (!placeholder.handle) return false
    try {
      const { adapter } = this.registry.resolveParticipant(placeholder.participant_id)
      const target = adapter ?? this.registry.fallbackChannel
      if (!target?.progress?.update) return false
      await withTimeout(target.progress.update(placeholder.handle, text), OPEN_TIMEOUT_MS)
      return true
    } catch (err) {
      log.warn(`retitle failed participant=${placeholder.participant_id}:`, err)
      return false
    }
  }

  /** Writes the unanswered placeholders down, so a restart can still remind. */
  private persistState(): void {
    if (!this.statePath) return
    const temporary = `${this.statePath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`
    try {
      mkdirSync(path.dirname(this.statePath), { recursive: true })
      writeFileSync(
        temporary,
        JSON.stringify(
          {
            version: PROGRESS_STATE_VERSION,
            pending: [...this.placeholders.values()].map((placeholder) => ({
              participant_id: placeholder.participant_id,
              conversation_id: placeholder.conversation_id,
              opened_at_ms: placeholder.openedAtMs,
              reminded: placeholder.reminded,
              handler: placeholder.handler,
              // Only a restorable handle survives a restart; the channel
              // re-addresses it through its own private state.
              handle: restorableHandle(placeholder.handle),
            })),
          },
          null,
          2,
        ),
      )
      renameSync(temporary, this.statePath)
    } catch (err) {
      rmSync(temporary, { force: true })
      log.warn('failed to persist channel progress state:', err)
    }
  }

  /**
   * Brings back the placeholders a previous process left unanswered and
   * reminds the agent about each one at once: a restart is itself an
   * interruption, whatever the reminder timer would have said.
   */
  private async restoreUnanswered(): Promise<void> {
    if (!this.statePath || this.restored) return
    this.restored = true
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.statePath, 'utf8'))
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const state = parsed as { version?: unknown; pending?: unknown }
    if (!Array.isArray(state.pending)) return

    // Version 1 stored channel-specific transport fields; upgrade in place so
    // a restart across the format change loses no unanswered placeholder.
    const pending: unknown[] =
      state.version === 1 ? state.pending.map(upgradeV1Record) : state.pending
    if (state.version !== PROGRESS_STATE_VERSION && state.version !== 1) return

    for (const item of pending) {
      const record = item as Record<string, unknown> | null
      if (!record || typeof record !== 'object') continue
      const participantId =
        typeof record['participant_id'] === 'string' ? record['participant_id'] : ''
      if (!participantId || this.placeholders.has(participantId)) continue
      const openedAtMs =
        typeof record['opened_at_ms'] === 'number' && Number.isFinite(record['opened_at_ms'])
          ? record['opened_at_ms']
          : this.clock()
      const handleState = record['handle'] as
        { channel?: unknown; participant_id?: unknown; state?: unknown } | null | undefined
      let handle: OpaqueProgressHandle | null = null
      if (
        handleState &&
        typeof handleState.channel === 'string' &&
        typeof handleState.participant_id === 'string' &&
        handleState.state &&
        typeof handleState.state === 'object'
      ) {
        const adapter = this.registry.get(handleState.channel)
        const progress = adapter?.progress
        const restoredState = handleState.state as Readonly<Record<string, unknown>>
        if (!progress || progress.validateRestoredState?.(restoredState) !== false) {
          handle = {
            channel: handleState.channel,
            participant_id: handleState.participant_id,
            state: restoredState,
            restorable: true,
          }
        }
      }
      const placeholder: ProgressPlaceholder = {
        participant_id: participantId,
        conversation_id:
          typeof record['conversation_id'] === 'string' ? record['conversation_id'] : null,
        openedAtMs,
        handle,
        reminded: record['reminded'] === true,
        // Whoever handled the conversation did not survive the restart; a
        // resumed handler names itself again.
        handler: null,
      }
      this.placeholders.set(participantId, placeholder)
      if (placeholder.reminded || !this.isProgressAllowed()) continue
      placeholder.reminded = true
      await this.announce(
        placeholder,
        tr('loop.reply_reminder_restart', {
          participant: participantId,
          seconds: Math.max(0, Math.floor((this.clock() - openedAtMs) / 1000)),
        }),
        'progress_reminder',
      )
    }
    this.persistState()
  }

  async overwriteOrSend(
    canonical: string,
    adapter: ChannelAdapter,
    outbound: OutboundChannelMessage,
  ): Promise<string | void> {
    return this.serializeFor(canonical, async () => {
      const placeholder = this.placeholders.get(canonical)
      const progress = adapter.progress
      if (!placeholder?.handle || !progress) {
        const result = await adapter.send(outbound)
        // Sent as a new message, the reply still answers the participant.
        if (placeholder) this.discard(placeholder)
        return result
      }
      try {
        const outcome = await progress.overwrite(placeholder.handle, outbound)
        this.discard(placeholder)
        if (outcome.ok) {
          return outcome.result
        }
        // The channel could not put the reply into the placeholder and tidied
        // it up itself: send normally.
        return adapter.send(outbound)
      } catch (err) {
        this.discard(placeholder)
        // A send the channel has already reported (a delivery failure, or a
        // reply that went out only in part) is passed on as is. Sending again
        // would repeat what did reach the recipient.
        if (err instanceof ChannelDeliveryError) throw err
        log.warn(`overwrite failed participant=${canonical}:`, err)
        return adapter.send(outbound)
      }
    })
  }

  async maintain(): Promise<void> {
    await this.expireUnanswered()
    await this.emitReplyReminders()
  }

  async emitReplyReminders(): Promise<string[]> {
    const reminderSec = this.config.replyReminderSeconds
    if (!this.config.enabled || reminderSec <= 0) return []
    const now = this.clock()
    const emitted: string[] = []
    for (const placeholder of this.placeholders.values()) {
      if (placeholder.reminded) continue
      const elapsed = Math.floor((now - placeholder.openedAtMs) / 1000)
      if (elapsed < reminderSec) continue
      placeholder.reminded = true
      const content = tr('loop.reply_reminder', {
        participant: placeholder.participant_id,
        seconds: elapsed,
      })
      await this.announce(placeholder, content, 'progress_reminder')
      emitted.push(content)
    }
    return emitted
  }

  async expireUnanswered(): Promise<string[]> {
    const timeoutSec = this.config.timeoutSeconds
    if (!this.config.enabled || timeoutSec <= 0) return []
    const now = this.clock()
    const due: ProgressPlaceholder[] = []
    for (const [pid, placeholder] of [...this.placeholders.entries()]) {
      if ((now - placeholder.openedAtMs) / 1000 < timeoutSec) continue
      this.placeholders.delete(pid)
      due.push(placeholder)
    }
    const expired: string[] = []
    for (const placeholder of due) {
      if (!placeholder.handle) {
        // A restart restored this one without its channel message; the agent
        // was told then, and there is nothing on the channel to close.
        continue
      }
      const notice = tr('channel.progress.expired')
      await this.closePlaceholder(placeholder, notice)
      const seconds = Math.floor((this.clock() - placeholder.openedAtMs) / 1000)
      const content = tr('loop.placeholder_expired', {
        participant: placeholder.participant_id,
        seconds,
        notice,
      })
      await this.announce(placeholder, content, 'progress_expired')
      expired.push(content)
    }
    this.persistState()
    return expired
  }

  /**
   * Ends every placeholder on its channel for a shutdown or restart. The
   * records stay: nobody answered yet, so the next process still has to remind
   * the agent.
   */
  async closeAllPlaceholders(options: ClosePlaceholdersOptions = {}): Promise<void> {
    await this.flush()
    const live = [...this.placeholders.values()]
    if (live.length === 0) return
    const notice = closeNotice(options, 'shutdown')
    await Promise.allSettled(
      live.map(async (placeholder) => {
        if (!placeholder.handle) return
        try {
          await this.closeOnChannel(placeholder, notice)
        } finally {
          placeholder.handle = null
        }
      }),
    )
    this.persistState()
  }

  /**
   * Ends every placeholder that belongs to one channel, before its adapter
   * stops (Python has no equivalent: channels there are process-long). The
   * records stay: nobody answered yet, so the agent is still on the hook.
   */
  async closeChannelPlaceholders(
    channelId: string,
    options: ClosePlaceholdersOptions = {},
  ): Promise<void> {
    await this.flush()
    const targets = [...this.placeholders.values()].filter(
      (placeholder) => this.placeholderChannelId(placeholder) === channelId,
    )
    if (targets.length === 0) return
    const notice = closeNotice(options, 'channel_stopped')
    const adapter = this.registry.get(channelId) ?? null
    await Promise.allSettled(
      targets.map(async (placeholder) => {
        if (!placeholder.handle) return
        try {
          if (adapter?.progress) {
            await withTimeout(
              this.closeWithHandler(placeholder, adapter, notice),
              CHANNEL_CLOSE_TIMEOUT_MS,
            )
          }
        } catch (err) {
          log.warn(`channel close failed participant=${placeholder.participant_id}:`, err)
        } finally {
          placeholder.handle = null
        }
      }),
    )
    this.persistState()
  }

  /** Which registered channel a placeholder belongs to (`null` when unknown). */
  private placeholderChannelId(placeholder: ProgressPlaceholder): string | null {
    try {
      const { channelId } = this.registry.resolveParticipant(placeholder.participant_id)
      if (channelId) return channelId
    } catch {
      // Fall through to the handle's own channel marker.
    }
    return placeholder.handle?.channel ?? null
  }

  private async closePlaceholder(placeholder: ProgressPlaceholder, text: string): Promise<void> {
    await this.closeOnChannel(placeholder, text)
    this.discard(placeholder)
  }

  /** Closes the placeholder on its channel; the record is left to the caller. */
  private async closeOnChannel(placeholder: ProgressPlaceholder, text: string): Promise<void> {
    let target: ChannelAdapter | null
    try {
      const { adapter } = this.registry.resolveParticipant(placeholder.participant_id)
      target = adapter ?? this.registry.fallbackChannel
    } catch (err) {
      log.warn(`expiry could not resolve participant=${placeholder.participant_id}:`, err)
      throw err
    }
    if (target) {
      await withTimeout(this.closeTransport(placeholder, target, text), OPEN_TIMEOUT_MS).catch(
        (err) => {
          log.warn(`expiry close failed participant=${placeholder.participant_id}:`, err)
        },
      )
    }
  }

  private async closeWithHandler(
    placeholder: ProgressPlaceholder,
    adapter: ChannelAdapter,
    text: string,
  ): Promise<void> {
    if (!placeholder.handle || !adapter.progress) return
    try {
      await adapter.progress.close(placeholder.handle, text)
    } catch (err) {
      log.warn(`close failed participant=${placeholder.participant_id}:`, err)
    }
  }

  private async closeTransport(
    placeholder: ProgressPlaceholder,
    adapter: ChannelAdapter,
    text: string,
  ): Promise<void> {
    if (!placeholder.handle || !adapter.progress) return
    try {
      await adapter.progress.close(placeholder.handle, text)
    } catch (err) {
      log.warn(`close failed participant=${placeholder.participant_id}:`, err)
    }
  }

  private async announce(
    placeholder: ProgressPlaceholder,
    content: string,
    source: 'progress_reminder' | 'progress_expired',
  ): Promise<void> {
    if (!this.onNotice) {
      log.warn(`notice dropped (no inbound sink) participant=${placeholder.participant_id}`)
      return
    }
    try {
      await this.onNotice({
        channel: source,
        participant_id: placeholder.participant_id,
        conversation_id: placeholder.conversation_id,
        content,
      })
    } catch (err) {
      log.warn(`notice failed participant=${placeholder.participant_id}:`, err)
    }
  }

  private discard(placeholder: ProgressPlaceholder): void {
    if (this.placeholders.get(placeholder.participant_id) === placeholder) {
      this.placeholders.delete(placeholder.participant_id)
      this.persistState()
    }
  }
}

function closeNotice(
  options: ClosePlaceholdersOptions,
  defaultReason: ClosePlaceholdersReason,
): string {
  // Closing one channel's placeholders is what "this channel stopped" means;
  // callers may still downgrade to the restart/shutdown wording.
  const reason = options.reason ?? defaultReason
  return (
    options.notice ??
    tr(
      reason === 'restart'
        ? 'channel.progress.restarting'
        : reason === 'channel_stopped'
          ? 'channel.progress.channel_stopped'
          : 'channel.progress.expired',
    )
  )
}

/** A handle a restart can address again; anything else is dropped. */
function restorableHandle(
  handle: OpaqueProgressHandle | null,
): { channel: string; participant_id: string; state: Readonly<Record<string, unknown>> } | null {
  if (!handle || handle.restorable !== true) return null
  return {
    channel: handle.channel,
    participant_id: handle.participant_id,
    state: handle.state,
  }
}

/**
 * Version 1 stored Telegram placeholders as flat transport fields. Lift them
 * into the opaque-handle shape so a restart across the format change still
 * re-addresses the same message (upgrade-in-place, zero loss).
 */
function upgradeV1Record(record: unknown): unknown {
  if (!record || typeof record !== 'object') return record
  const raw = record as Record<string, unknown>
  const transport = raw['transport'] as Record<string, unknown> | null | undefined
  if (!transport || typeof transport !== 'object') return { ...raw, handle: null }
  const chatId = transport['telegram_chat_id']
  const messageId = transport['telegram_message_id']
  if (chatId == null || messageId == null) return { ...raw, handle: null }
  return {
    ...raw,
    handle: {
      channel: typeof transport['channel'] === 'string' ? transport['channel'] : 'telegram',
      participant_id:
        typeof transport['participant_id'] === 'string' ? transport['participant_id'] : '',
      state: { chat_id: chatId, message_id: messageId },
      restorable: true,
    },
  }
}
