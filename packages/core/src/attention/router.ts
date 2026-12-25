import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import type { ShortTermMemory } from '../context/shortTerm.js'
import type { TaskStore } from '../runtime/taskStore.js'
import type { AttentionFeedbackScheduler } from './feedbackScheduler.js'
import {
  ATTENTION_UNREAD_PIN_ID,
  type MailboxMessage,
  type MailboxMessageInput,
  type MailboxStore,
  type ReadUnreadResult,
} from './mailbox.js'
import {
  routeForMode,
  type AttentionAttribution,
  type AttentionDecision,
  type AttentionInput,
  type AttentionMode,
  type AttentionRoute,
  type AttentionScorer,
} from './types.js'

export interface AttentionOwnerTarget {
  ownerId: string
  shortTerm: ShortTermMemory
  inbox: InboxWatcher
  scorer: AttentionScorer
  tasks?: TaskStore | null
  getIsSleeping?: () => boolean
  /** Passive owners rest until an external event; a tray refresh counts as one. */
  getIsPassive?: () => boolean
}

export interface RouteInboundContext {
  is_mention?: boolean
  is_direct?: boolean
  is_system_alert?: boolean
  /** Room/member policy decided by the caller. L0 human locks still win. */
  attention_mode?: AttentionMode | 'mention_only'
  /** The room auto-hop breaker force-demotes a message to a silent badge. */
  force_badge?: boolean
  /** Model-facing text when the raw mailbox content needs room/speaker framing. */
  render_content?: string
  /** Address the model should pass to communicate when replying to an immediate wakeup. */
  reply_participant_id?: string
  source?: string
  person_id?: string
  room_id?: string
}

export interface RouteInboundResult {
  message: MailboxMessage
  decision: AttentionDecision
  delivery: AttentionRoute
  queued_for_digest: boolean
  pin_updated: boolean
}

export interface AttentionRouterOptions {
  mailbox: MailboxStore
  feedbackScheduler?: AttentionFeedbackScheduler | null
  /** Digest window in milliseconds (default 30s). */
  digestWindowMs?: number
  /** Digest batch threshold (default 5 messages). */
  digestBatchSize?: number
  /** Convenience: register these owners immediately after construction. */
  owners?: AttentionOwnerTarget[]
  /** Current actor scoped membership and history floor for private channels. */
  getChannelAccess?: AttentionChannelAccess
  /** Optional actor scoped lines for the unread tray (e.g. pending IM invites). */
  getTrayLines?: (ownerId: string) => string[]
  now?: () => number
}

interface DigestEntry {
  message: MailboxMessage
  preview: string
  inboxContent: string
  source: string
}

interface DigestBatch {
  owner_id: string
  channel_key: string
  channel_label: string
  entries: DigestEntry[]
  timer: NodeJS.Timeout | null
}

function isStoredMessage(value: MailboxMessageInput | MailboxMessage): value is MailboxMessage {
  const record = value as unknown as Record<string, unknown>
  return typeof record['seq'] === 'number' && typeof record['message_id'] === 'string'
}

function mentionForOwner(message: MailboxMessage, ownerId: string): boolean {
  const wanted = new Set([ownerId.toLowerCase()])
  if (ownerId.startsWith('sprite:')) wanted.add(ownerId.slice('sprite:'.length).toLowerCase())
  return message.mentions.some((mention) => {
    const normalized = mention.trim().replace(/^@/, '').toLowerCase()
    return wanted.has(normalized)
  })
}

function truncate(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > max ? `${compact.slice(0, max - 3)}...` : compact
}

function modePolicyRoute(mode: AttentionMode | 'mention_only', isMention: boolean): AttentionRoute {
  if (mode === 'mention_only') return isMention ? 'immediate' : 'badge'
  return routeForMode(mode, isMention)
}

export interface AttentionRoomAccess {
  minSeq: number
  room?: {
    announcement?: { version: number; content: string } | null
    read_receipts_enabled?: boolean
  }
}

export type AttentionChannelAccess = (
  ownerId: string,
  channelKey: string,
  publicSummary?: boolean,
) => AttentionRoomAccess | null

/** Communication-token callers may query only channels permitted by this resolver. */
export function getPublicUnreadSummaries(
  mailbox: MailboxStore,
  ownerId: string,
  getAccess?: AttentionChannelAccess,
) {
  return mailbox.getUnreadSummaries(ownerId, (channel) =>
    /^(room|room_dm|peer|space|im):/.test(channel)
      ? (getAccess?.(ownerId, channel, true)?.minSeq ?? null)
      : 0,
  )
}

export type AttentionDeliveredReadListener = (
  ownerId: string,
  channel: string,
  messages: readonly MailboxMessage[],
) => Promise<void> | void

const log = getLogger('core.attention.router')

/**
 * Four-mode attention delivery hub for the main line and every sprite.
 *
 * `immediate` wakes the inbox with the full message, `digest` batches by time
 * or count, and `badge` updates only the system-managed unread tray pin.
 * `mention_or_badge` selects one of the latter two from the mention flag. The
 * L0 lock remains authoritative over all room/member policy overrides.
 */
export class AttentionRouter {
  private readonly mailbox: MailboxStore
  private readonly feedbackScheduler: AttentionFeedbackScheduler | null
  private readonly digestWindowMs: number
  private readonly digestBatchSize: number
  private readonly now: () => number
  private readonly targets = new Map<string, AttentionOwnerTarget>()
  private readonly digests = new Map<string, DigestBatch>()
  private getChannelAccess: AttentionChannelAccess | undefined
  private getTrayLines: ((ownerId: string) => string[]) | undefined
  private renderImMessage?: (owner: string, message: MailboxMessage) => string | undefined
  private readonly announcements = new Map<string, Map<string, number>>()
  private readonly resetSubscriptions = new Map<string, () => void>()
  private readonly deliveredReadListeners = new Set<AttentionDeliveredReadListener>()

  /**
   * Subscribes to mailbox reads triggered automatically when `immediate` or
   * `digest` delivery pushes messages straight into an owner's inbox.
   */
  onDeliveredRead(listener: AttentionDeliveredReadListener): () => void {
    this.deliveredReadListeners.add(listener)
    return () => {
      this.deliveredReadListeners.delete(listener)
    }
  }

  private async notifyDeliveredRead(
    ownerId: string,
    channel: string,
    messages: readonly MailboxMessage[],
  ): Promise<void> {
    if (messages.length === 0 || this.deliveredReadListeners.size === 0) return
    for (const listener of [...this.deliveredReadListeners]) {
      try {
        await listener(ownerId, channel, messages)
      } catch (error) {
        log.warn(`Delivered read sync failed for ${channel}`, error)
      }
    }
  }

  bindIm(
    access: AttentionChannelAccess,
    tray: (owner: string) => string[],
    render: (owner: string, message: MailboxMessage) => string | undefined,
  ): () => void {
    this.getChannelAccess = access
    this.getTrayLines = tray
    this.renderImMessage = render
    for (const target of this.targets.values()) this.refreshTray(target.ownerId)
    return () => {
      if (this.getChannelAccess !== access) return
      this.getChannelAccess = undefined
      this.getTrayLines = undefined
      this.renderImMessage = undefined
      this.announcements.clear()
    }
  }

  private takeAnnouncement(owner: string, channel: string, access: AttentionRoomAccess) {
    const announcement = access.room?.announcement
    if (!announcement?.content) return undefined
    const seen = this.announcements.get(owner) ?? new Map<string, number>()
    if (seen.get(channel) === announcement.version) return undefined
    seen.set(channel, announcement.version)
    this.announcements.set(owner, seen)
    return announcement
  }

  private announcementLines(owner: string, channel: string, access: AttentionRoomAccess): string[] {
    const announcement = this.takeAnnouncement(owner, channel, access)
    return announcement ? [tr('im.room_announcement', announcement)] : []
  }

  renderInbound(owner: string, message: MailboxMessage): string | undefined {
    return this.renderImMessage?.(owner, message)
  }

  private access(ownerId: string, channel: string): AttentionRoomAccess | null {
    const key = channel.trim()
    const privateChannel =
      key.startsWith('room:') || key.startsWith('room_dm:') || key.startsWith('peer:')
    if (!privateChannel) return { minSeq: 0 }
    if (this.getChannelAccess) return this.getChannelAccess(ownerId.trim(), key)
    if (
      key.startsWith('peer:') ||
      key.startsWith('room_dm:') ||
      (key.startsWith('room:') && key.includes('@'))
    ) {
      const minSeq = this.mailbox.getRecipientVisibilityFloor(ownerId.trim(), key)
      return minSeq === null ? null : { minSeq }
    }
    return null
  }

  private requireAccess(ownerId: string, channel: string, seq?: number): AttentionRoomAccess {
    const access = this.access(ownerId, channel)
    if (!access || (seq !== undefined && seq < access.minSeq)) {
      throw new Error(tr('im.channel_denied', { channel }))
    }
    return access
  }

  listUnread(ownerId: string) {
    return this.mailbox.getUnreadSummaries(
      ownerId,
      (channel) => this.access(ownerId, channel)?.minSeq ?? null,
    )
  }

  constructor(options: AttentionRouterOptions) {
    this.mailbox = options.mailbox
    this.feedbackScheduler = options.feedbackScheduler ?? null
    this.getChannelAccess = options.getChannelAccess
    this.getTrayLines = options.getTrayLines
    this.digestWindowMs = Math.max(1, Math.trunc(options.digestWindowMs ?? 30_000))
    this.digestBatchSize = Math.max(1, Math.trunc(options.digestBatchSize ?? 5))
    this.now = options.now ?? (() => Date.now())
    for (const owner of options.owners ?? []) this.registerOwner(owner)
  }

  registerOwner(target: AttentionOwnerTarget): void {
    const ownerId = target.ownerId.trim()
    if (!ownerId) throw new Error('attention owner_id is required')
    this.unregisterOwner(ownerId)
    this.targets.set(ownerId, { ...target, ownerId })
    this.resetSubscriptions.set(
      ownerId,
      target.shortTerm.onContextReset(() => this.announcements.delete(ownerId)),
    )
    if (this.getTrayLines) this.refreshTray(ownerId)
    this.feedbackScheduler?.registerTarget(ownerId, {
      inbox: target.inbox,
      shortTerm: target.shortTerm,
      ...(target.getIsSleeping ? { getIsSleeping: target.getIsSleeping } : {}),
    })
  }

  unregisterOwner(ownerId: string): void {
    const owner = ownerId.trim()
    this.targets.delete(owner)
    this.resetSubscriptions.get(owner)?.()
    this.resetSubscriptions.delete(owner)
    this.announcements.delete(owner)
    this.feedbackScheduler?.unregisterTarget(owner)
    for (const [key, batch] of [...this.digests]) {
      if (batch.owner_id !== owner) continue
      if (batch.timer) clearTimeout(batch.timer)
      this.digests.delete(key)
    }
  }

  getOwner(ownerId: string): AttentionOwnerTarget | null {
    return this.targets.get(ownerId.trim()) ?? null
  }

  listOwners(): AttentionOwnerTarget[] {
    return [...this.targets.values()]
  }

  private digestKey(ownerId: string, channelKey: string): string {
    return `${ownerId}\u0000${channelKey}`
  }

  private taskKeywords(target: AttentionOwnerTarget): string[] {
    if (!target.tasks) return []
    return target.tasks
      .list()
      .filter((task) => task.status === 'pending' || task.status === 'in_progress')
      .map((task) => task.description.trim())
      .filter(Boolean)
      .slice(0, 20)
  }

  private scoringSnapshot(
    ownerId: string,
    channelKey: string,
    minSeq: number,
  ): { unread: number; oldestAgeSeconds: number; burst: number } {
    const [summary] = this.mailbox.getUnreadSummaries(ownerId, (channel) =>
      channel === channelKey ? minSeq : null,
    )
    const cursor = this.mailbox.getCursor(ownerId, channelKey)
    const unread = summary?.unread_count ?? 0
    let oldestAgeSeconds = 0
    if (unread > 0) {
      const first = this.mailbox.listMessages(channelKey, {
        afterSeq: cursor.last_read_seq,
        minSeq,
        limit: 1,
      })[0]
      if (first) {
        const created = Date.parse(first.created_at)
        if (Number.isFinite(created)) {
          oldestAgeSeconds = Math.max(0, Math.trunc((this.now() - created) / 1000))
        }
      }
    }
    const cutoff = this.now() - 60_000
    const burst = this.mailbox
      .listMessages(channelKey, { minSeq, limit: 200 })
      .filter((message) => {
        const created = Date.parse(message.created_at)
        return Number.isFinite(created) && created >= cutoff
      }).length
    return { unread, oldestAgeSeconds, burst }
  }

  private applyPolicyOverride(
    decision: AttentionDecision,
    input: AttentionInput,
    context: RouteInboundContext,
  ): { decision: AttentionDecision; route: AttentionRoute } {
    let route = decision.route
    const reasons: AttentionAttribution[] = [...decision.reasons]
    if (context.force_badge) {
      route = 'badge'
      reasons.push({
        factor: 'force_badge',
        delta: 0,
        detail: tr('attention.reason.force_badge'),
      })
    } else if (!decision.locked_by_l0 && context.attention_mode) {
      const target = input.is_system_alert
        ? 'immediate'
        : modePolicyRoute(context.attention_mode, input.is_mention)
      if (target !== route) {
        reasons.push({
          factor: 'room_policy',
          delta: 0,
          detail: tr('attention.reason.room_policy', { mode: context.attention_mode }),
        })
        route = target
      }
    }
    return {
      decision: { ...decision, route, reasons },
      route,
    }
  }

  async routeInbound(
    ownerId: string,
    inbound: MailboxMessageInput | MailboxMessage,
    context: RouteInboundContext = {},
  ): Promise<RouteInboundResult> {
    const target = this.targets.get(ownerId.trim())
    if (!target) throw new Error(`no attention target registered for ${ownerId}`)
    const message = isStoredMessage(inbound) ? inbound : this.mailbox.appendMessage(inbound)
    const access = this.requireAccess(target.ownerId, message.channel_key, message.seq)
    const isRoom = message.channel_key.startsWith('room:')
    const isMention = context.is_mention ?? mentionForOwner(message, target.ownerId)
    const sleeping = target.getIsSleeping?.() ?? false
    const snapshot = this.scoringSnapshot(target.ownerId, message.channel_key, access.minSeq)
    const input: AttentionInput = {
      event_id: message.message_id,
      owner_id: target.ownerId,
      channel_key: message.channel_key,
      channel_label: message.channel_label,
      speaker_kind: message.speaker_kind,
      speaker_id: message.speaker_id,
      speaker_name: message.speaker_name,
      ...(context.person_id ? { person_id: context.person_id } : {}),
      content: message.content,
      is_mention: isMention,
      is_direct: context.is_direct ?? false,
      is_system_alert: context.is_system_alert ?? message.speaker_kind === 'system',
      owner_is_sleeping: sleeping,
      owner_active_tasks: this.taskKeywords(target),
      unread_count: snapshot.unread,
      oldest_unread_age_seconds: snapshot.oldestAgeSeconds,
      recent_burst_count: snapshot.burst,
    }
    const scored = target.scorer.score(input)
    const { decision, route } = this.applyPolicyOverride(
      scored,
      input,
      isRoom && message.thread_root_id && !isMention ? { ...context, force_badge: true } : context,
    )
    const preview = truncate(message.content, 240)
    const inboxContent = context.render_content ?? message.content
    const source = context.source ?? 'attention'

    if (route === 'immediate') {
      target.inbox.push(
        {
          participant_id: context.reply_participant_id ?? message.speaker_id,
          content: [
            ...this.announcementLines(target.ownerId, message.channel_key, access),
            this.renderInbound(target.ownerId, message) ?? inboxContent,
          ].join('\n'),
          conversation_id: null,
          source,
          attachments:
            message.attachments.length > 0
              ? (message.attachments as NonNullable<
                  Parameters<InboxWatcher['push']>[0]['attachments']
                >)
              : undefined,
          raw: {
            ...message.extra,
            channel_key: message.channel_key,
            room_id: context.room_id,
            mailbox_seq: message.seq,
            message_id: message.message_id,
            attention_route: 'immediate',
          },
        },
        { wake: true },
      )
      this.mailbox.markRead(target.ownerId, message.channel_key, message.seq)
      await this.notifyDeliveredRead(target.ownerId, message.channel_key, [message])
      this.refreshTray(target.ownerId)
      this.feedbackScheduler?.schedule({
        event_id: message.message_id,
        owner_id: target.ownerId,
        channel_key: message.channel_key,
        channel_label: message.channel_label,
        kind: 'wake',
        preview,
        compress_generation: target.shortTerm.compressGeneration,
      })
      return {
        message,
        decision,
        delivery: 'immediate',
        queued_for_digest: false,
        pin_updated: false,
      }
    }

    if (route === 'digest') {
      const key = this.digestKey(target.ownerId, message.channel_key)
      let batch = this.digests.get(key)
      if (!batch) {
        batch = {
          owner_id: target.ownerId,
          channel_key: message.channel_key,
          channel_label: message.channel_label,
          entries: [],
          timer: null,
        }
        this.digests.set(key, batch)
        batch.timer = setTimeout(() => {
          this.flushDigest(target.ownerId, message.channel_key)
        }, this.digestWindowMs)
        batch.timer.unref?.()
      }
      batch.entries.push({ message, preview, inboxContent, source })
      const shouldFlush = batch.entries.length >= this.digestBatchSize
      if (shouldFlush) {
        this.flushDigest(target.ownerId, message.channel_key)
      } else {
        this.refreshTray(target.ownerId)
      }
      return {
        message,
        decision,
        delivery: 'digest',
        queued_for_digest: true,
        pin_updated: true,
      }
    }

    const pinUpdated = this.refreshTray(
      target.ownerId,
      !isRoom && !message.channel_key.startsWith('room_dm:'),
    )
    return {
      message,
      decision,
      delivery: 'badge',
      queued_for_digest: false,
      pin_updated: pinUpdated,
    }
  }

  flushDigest(ownerId: string, channelKey: string): boolean {
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    const key = this.digestKey(owner, channel)
    const batch = this.digests.get(key)
    if (!batch || batch.entries.length === 0) {
      if (batch?.timer) clearTimeout(batch.timer)
      this.digests.delete(key)
      return false
    }
    if (batch.timer) clearTimeout(batch.timer)
    const target = this.targets.get(owner)
    const access = this.access(owner, channel)
    this.digests.delete(key)
    if (!target || !access) return false
    const entries = batch.entries.flatMap((entry) => {
      if (entry.message.seq < access.minSeq) return []
      const message = this.mailbox.getMessage(entry.message.message_id)
      if (
        !message ||
        message.recalled_at ||
        message.channel_key !== channel ||
        message.seq !== entry.message.seq
      )
        return []
      return [{ message, preview: truncate(message.content, 240) }]
    })
    if (!entries.length) return false
    const last = entries[entries.length - 1]!.message
    const lines = [
      ...this.announcementLines(owner, channel, access),
      tr('attention.digest.header', {
        channel: last.channel_label,
        count: entries.length,
      }),
      ...entries.map(
        (entry) =>
          this.renderInbound(owner, entry.message) ??
          tr('attention.digest.line', {
            speaker: entry.message.speaker_name,
            content: truncate(entry.message.content, 300),
          }),
      ),
      tr('attention.digest.footer', { channel_key: channel }),
    ]
    target.inbox.push(
      {
        participant_id: 'attention:digest',
        content: lines.join('\n'),
        conversation_id: null,
        source: 'attention_digest',
        raw: {
          channel_key: channel,
          message_ids: entries.map((entry) => entry.message.message_id),
          mailbox_seqs: entries.map((entry) => entry.message.seq),
          attention_route: 'digest',
        },
      },
      { wake: true },
    )
    this.mailbox.markRead(owner, channel, last.seq)
    void this.notifyDeliveredRead(
      owner,
      channel,
      entries.map((entry) => entry.message),
    )
    this.refreshTray(owner)
    for (const entry of entries) {
      this.feedbackScheduler?.schedule({
        event_id: entry.message.message_id,
        owner_id: owner,
        channel_key: channel,
        channel_label: entry.message.channel_label,
        kind: 'wake',
        preview: entry.preview,
        compress_generation: target.shortTerm.compressGeneration,
      })
    }
    this.digests.delete(key)
    return true
  }

  flushAll(): number {
    let count = 0
    for (const batch of [...this.digests.values()]) {
      if (this.flushDigest(batch.owner_id, batch.channel_key)) count += 1
    }
    return count
  }

  /**
   * Advances a real read (e.g. `attention:control` read_unread), refreshes the
   * tray, and queues `deferred_read` follow-ups for the messages just read.
   */
  readUnread(
    ownerId: string,
    channelKey: string,
    options: { limit?: number; markRead?: boolean; minSeq?: number } = {},
  ): ReadUnreadResult & { announcement?: { version: number; content: string } | null } {
    const target = this.targets.get(ownerId.trim())
    const access = this.requireAccess(ownerId, channelKey)
    const markRead = options.markRead !== false
    const result = this.mailbox.readUnread(ownerId, channelKey, {
      ...options,
      minSeq: Math.max(access.minSeq, Number.isFinite(options.minSeq) ? Number(options.minSeq) : 0),
      markRead,
    })
    if (target && markRead) {
      this.refreshTray(target.ownerId)
      for (const message of result.messages) {
        this.feedbackScheduler?.schedule({
          event_id: message.message_id,
          owner_id: target.ownerId,
          channel_key: message.channel_key,
          channel_label: message.channel_label,
          kind: 'deferred_read',
          preview: truncate(message.content, 240),
          compress_generation: target.shortTerm.compressGeneration,
        })
      }
    }
    const announcement = this.takeAnnouncement(ownerId, channelKey, access)
    return announcement ? { ...result, announcement } : result
  }

  /** Refreshes the system-managed unread tray pin; unpins when everything is read. */
  refreshTray(ownerId: string, wakePassive = false): boolean {
    const target = this.targets.get(ownerId.trim())
    if (!target) return false
    const summaries = this.listUnread(target.ownerId).filter((summary) => summary.unread_count > 0)
    const extraLines = this.getTrayLines?.(target.ownerId) ?? []
    if (summaries.length === 0 && extraLines.length === 0) {
      return target.shortTerm.unpin(ATTENTION_UNREAD_PIN_ID)
    }
    const lines = [tr('attention.tray.header', { count: summaries.length }), ...extraLines]
    for (const summary of summaries) {
      const speakers = summary.latest_speakers.join(', ') || tr('attention.tray.unknown_speaker')
      const mention = summary.mention_count > 0 ? tr('attention.tray.mention_suffix') : ''
      lines.push(
        tr('attention.tray.channel_line', {
          channel: summary.channel_label || summary.channel_key,
          unread: summary.unread_count,
          speakers,
          mention,
        }),
      )
      lines.push(
        tr('attention.tray.read_hint', {
          participant: 'attention:control',
          channel_key: summary.channel_key,
        }),
      )
    }
    target.shortTerm.pin(
      ATTENTION_UNREAD_PIN_ID,
      tr('attention.tray.pin_label'),
      lines.join('\n'),
      { systemManaged: true, refreshInjected: true },
    )
    // External badges can notify a passive owner. A room badge or a housekeeping
    // refresh only updates the pin; it must not open another AI turn.
    if (wakePassive && target.getIsPassive?.() === true && target.getIsSleeping?.() === true) {
      target.inbox.wake()
    }
    return true
  }

  shutdown(): void {
    for (const batch of this.digests.values()) {
      if (batch.timer) clearTimeout(batch.timer)
    }
    this.digests.clear()
    for (const owner of [...this.targets.keys()]) this.unregisterOwner(owner)
  }
}
