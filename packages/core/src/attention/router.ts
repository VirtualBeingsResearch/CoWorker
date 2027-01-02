import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { shortLocalTime } from '../runtime/localTime.js'
import type { IncomingAttachment } from '../context/incomingContent.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import type { ShortTermMemory } from '../context/shortTerm.js'
import type { TaskStore } from '../runtime/taskStore.js'
import type { AttentionFeedbackScheduler } from './feedbackScheduler.js'
import {
  ATTENTION_UNREAD_PIN_ID,
  matchesOwnerMention,
  type MailboxMessage,
  type MailboxMessageInput,
  type MailboxStore,
  type ReadUnreadResult,
  type UnreadChannelSummary,
} from './mailbox.js'
import {
  routeForMode,
  type AttentionAttribution,
  type AttentionDecision,
  type AttentionInput,
  type AttentionMode,
  type AttentionRoute,
  type AttentionScorer,
  type SleepExitOutcome,
  type SleepState,
  type SleepTransitionEvent,
  type SleepTransitionSource,
} from './types.js'

export interface TrayInviteItem {
  id: string
  line: string
}

export interface TrayNoticeItem {
  id: string
  text: string
}

export interface AttentionTrayProvider {
  getInvites(ownerId: string): readonly TrayInviteItem[]
  getNotices(ownerId: string): readonly TrayNoticeItem[]
  consumeNotices(ownerId: string, ids: readonly string[]): void
}

export interface AttentionOwnerTarget {
  ownerId: string
  shortTerm: ShortTermMemory
  inbox: InboxWatcher
  scorer: AttentionScorer
  tasks?: TaskStore | null
  getIsSleeping?: () => boolean
  getSleepState?: () => SleepState | null
  onSleepStateChange?: (listener: (event: SleepTransitionEvent) => void) => () => void
  onBeforeCycle?: (listener: () => void) => () => void
  /** @deprecated Legacy flag kept optional for caller compatibility; routing keys on sleep state. */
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
  /** @deprecated Tray updates are append-only (`attention_tray`), no longer mutating short-term pins. */
  pin_updated: boolean
}

export interface AttentionRouterOptions {
  mailbox: MailboxStore
  feedbackScheduler?: AttentionFeedbackScheduler | null
  /** Digest window in milliseconds (default 30s). */
  digestWindowMs?: number
  /** Digest batch threshold (default 5 messages). */
  digestBatchSize?: number
  /**
   * Minimum cooldown between badge-driven `-> idle` wakeups (default 60s).
   * Prevents spin-loops when busy group chats keep growing during thinking turns;
   * cleared immediately for a channel when the owner calls `read_unread`.
   */
  trayIdleWakeCooldownMs?: number
  /** Max earlier unread messages bundled inline with an `immediate` wakeup (default 10). */
  immediateBacklogMaxCount?: number
  /** Max rendered characters of inline earlier unread messages on `immediate` wakeup (default 500). */
  immediateBacklogMaxChars?: number
  /** Max materialized attachments bundled inline from earlier unread messages (default 4). */
  immediateBacklogMaxAttachments?: number
  /** Convenience: register these owners immediately after construction. */
  owners?: AttentionOwnerTarget[]
  /** Current actor scoped membership and history floor for private channels. */
  getChannelAccess?: AttentionChannelAccess
  /** Optional structured tray provider (e.g. pending IM invites and one-shot notices). */
  trayProvider?: AttentionTrayProvider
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
  deferred: boolean
}

interface DeliveredChannelWatermark {
  latest_seq: number
  unread_count: number
  mention_count: number
}

interface OwnerTrayState {
  sleepState: SleepState | null
  sleepSource: SleepTransitionSource | null
  deliveredChannels: Map<string, DeliveredChannelWatermark>
  deliveredInviteIds: Set<string>
  /** Channels whose undelivered unread traffic arrived exclusively via `force_badge`. */
  forceBadgeOnlyChannels: Set<string>
  /** Channels that received a non-force_badge unread since last delivery. */
  normalBadgeSinceDelivery: Set<string>
  channelLastNotifiedAtMs: Map<string, number>
  lastBadgeIdleWakeAtMs: number | null
  /** Set when compression, clear, or recovery removes all tray messages from shortTerm. */
  needsFullTrayReinjection: boolean
}

interface DiffChannelItem {
  summary: UnreadChannelSummary
  added: number
  isNew: boolean
}

interface TrayDiff {
  channels: DiffChannelItem[]
  invites: TrayInviteItem[]
  notices: TrayNoticeItem[]
}

const DEFAULT_TRAY_IDLE_WAKE_COOLDOWN_MS = 60_000
const DEFAULT_IMMEDIATE_BACKLOG_MAX_COUNT = 10
const DEFAULT_IMMEDIATE_BACKLOG_MAX_CHARS = 500
const DEFAULT_IMMEDIATE_BACKLOG_MAX_ATTACHMENTS = 4
export const ATTENTION_TRAY_PARTICIPANT_ID = 'attention:tray'
export const ATTENTION_TRAY_SOURCE = 'attention_tray'

export function extractIncomingAttachments(raw: readonly unknown[]): IncomingAttachment[] {
  const out: IncomingAttachment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (
      typeof record['filename'] === 'string' &&
      record['filename'].length > 0 &&
      typeof record['media_type'] === 'string' &&
      record['media_type'].length > 0 &&
      typeof record['saved_path'] === 'string' &&
      record['saved_path'].length > 0
    ) {
      out.push({
        filename: record['filename'],
        media_type: record['media_type'],
        saved_path: record['saved_path'],
        ...(typeof record['data'] === 'string' || record['data'] === null
          ? { data: record['data'] }
          : {}),
      })
    }
  }
  return out
}

export function formatSavedAttachmentLines(attachments: readonly IncomingAttachment[]): string[] {
  return attachments.map((att) =>
    tr('incoming.saved_attachment', {
      kind: tr(
        att.media_type.startsWith('video/') ? 'incoming.video_attachment' : 'incoming.attachment',
      ),
      filename: att.filename,
      path: att.saved_path,
    }),
  )
}

function messageContainsText(content: unknown, needle: string): boolean {
  if (typeof content === 'string') return content.includes(needle)
  if (!Array.isArray(content)) return false
  return content.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      typeof (block as { text?: unknown }).text === 'string' &&
      (block as { text: string }).text.includes(needle),
  )
}

function formatChannelLabel(channelLabel: string, channelKey: string): string {
  const label = channelLabel.trim()
  return label && label !== channelKey ? `${label} (${channelKey})` : channelKey
}

function formatTrayChannel(summary: UnreadChannelSummary): string {
  return formatChannelLabel(summary.channel_label, summary.channel_key)
}

function isStoredMessage(value: MailboxMessageInput | MailboxMessage): value is MailboxMessage {
  const record = value as unknown as Record<string, unknown>
  return typeof record['seq'] === 'number' && typeof record['message_id'] === 'string'
}

function mentionForOwner(
  message: MailboxMessage,
  ownerId: string,
  localNodeId?: string | null,
): boolean {
  return (
    message.extra?.['mention_all'] === true ||
    matchesOwnerMention(message.mentions, ownerId, localNodeId)
  )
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
 * Unified attention delivery hub for the main line and every sprite.
 *
 * Combines stimulus routing (`immediate`, `digest`, `badge`) with the owner's
 * current attention state (`active`, `waiting`, `idle`):
 * - `immediate` delivers full content immediately across all states.
 * - `digest` batches by time or count, defers while `waiting`, and releases on
 *   returning to `active` or entering `idle`.
 * - `badge` and tray control items (`invite`, one-shot `notice`) are delivered
 *   strictly append-only — as item-level diffs (`attention_tray`) at `idle`
 *   boundaries, or as a live full snapshot after short-term compression sweeps
 *   earlier tray messages away.
 */
export class AttentionRouter {
  private readonly mailbox: MailboxStore
  private readonly feedbackScheduler: AttentionFeedbackScheduler | null
  private readonly digestWindowMs: number
  private readonly digestBatchSize: number
  private readonly trayIdleWakeCooldownMs: number
  private readonly immediateBacklogMaxCount: number
  private readonly immediateBacklogMaxChars: number
  private readonly immediateBacklogMaxAttachments: number
  private readonly now: () => number
  private readonly targets = new Map<string, AttentionOwnerTarget>()
  private readonly ownerStates = new Map<string, OwnerTrayState>()
  private readonly digests = new Map<string, DigestBatch>()
  private getChannelAccess: AttentionChannelAccess | undefined
  private trayProvider: AttentionTrayProvider | undefined
  private renderImMessage?: (owner: string, message: MailboxMessage) => string | undefined
  private readonly announcements = new Map<string, Map<string, number>>()
  private readonly ownerSubscriptions = new Map<string, Array<() => void>>()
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
    tray: AttentionTrayProvider,
    render: (owner: string, message: MailboxMessage) => string | undefined,
  ): () => void {
    this.getChannelAccess = access
    this.trayProvider = tray
    this.renderImMessage = render
    // Startup/bind housekeeping only reconciles state and never wakes passive owners.
    for (const target of this.targets.values()) {
      this.refreshTray(target.ownerId, { wakeOnControl: false })
    }
    return () => {
      if (this.getChannelAccess !== access) return
      this.getChannelAccess = undefined
      this.trayProvider = undefined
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
    return announcement ? [tr('attention.im.room_announcement', announcement)] : []
  }

  renderInbound(owner: string, message: MailboxMessage): string | undefined {
    return this.renderImMessage?.(owner, message)
  }

  private renderBacklogMessage(owner: string, message: MailboxMessage): string {
    return (
      this.renderInbound(owner, message) ??
      tr('attention.control.read_line', {
        seq: message.seq,
        time: shortLocalTime(message.created_at),
        speaker: message.speaker_name || message.speaker_id,
        content: message.recalled_at
          ? tr('attention.mailbox.message_recalled', { id: message.message_id })
          : message.content ||
            (message.attachments.length > 0 ? tr('attention.im.dm_attachment_only') : ''),
      })
    )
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
      throw new Error(tr('attention.im.channel_denied', { channel }))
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
    this.trayProvider = options.trayProvider
    this.digestWindowMs = Math.max(1, Math.trunc(options.digestWindowMs ?? 30_000))
    this.digestBatchSize = Math.max(1, Math.trunc(options.digestBatchSize ?? 5))
    this.trayIdleWakeCooldownMs = Math.max(
      0,
      Math.trunc(options.trayIdleWakeCooldownMs ?? DEFAULT_TRAY_IDLE_WAKE_COOLDOWN_MS),
    )
    this.immediateBacklogMaxCount = Math.max(
      0,
      Math.trunc(options.immediateBacklogMaxCount ?? DEFAULT_IMMEDIATE_BACKLOG_MAX_COUNT),
    )
    this.immediateBacklogMaxChars = Math.max(
      0,
      Math.trunc(options.immediateBacklogMaxChars ?? DEFAULT_IMMEDIATE_BACKLOG_MAX_CHARS),
    )
    this.immediateBacklogMaxAttachments = Math.max(
      0,
      Math.trunc(
        options.immediateBacklogMaxAttachments ?? DEFAULT_IMMEDIATE_BACKLOG_MAX_ATTACHMENTS,
      ),
    )
    this.now = options.now ?? (() => Date.now())
    for (const owner of options.owners ?? []) this.registerOwner(owner)
  }

  private resolveSleepState(
    target: AttentionOwnerTarget,
    state: OwnerTrayState,
  ): SleepState | null {
    if (state.sleepState !== null) return state.sleepState
    if (target.getSleepState) return target.getSleepState()
    if (target.getIsSleeping?.() === true) return 'idle'
    return null
  }

  registerOwner(target: AttentionOwnerTarget): void {
    const ownerId = target.ownerId.trim()
    if (!ownerId) throw new Error('attention owner_id is required')
    this.unregisterOwner(ownerId)
    const normalized: AttentionOwnerTarget = { ...target, ownerId }
    this.targets.set(ownerId, normalized)
    // Clean up any legacy unread tray pin restored from an older snapshot.
    normalized.shortTerm.unpin(ATTENTION_UNREAD_PIN_ID)
    const ownerState: OwnerTrayState = {
      sleepState: normalized.getSleepState?.() ?? null,
      sleepSource: null,
      deliveredChannels: new Map(),
      deliveredInviteIds: new Set(),
      forceBadgeOnlyChannels: new Set(),
      normalBadgeSinceDelivery: new Set(),
      channelLastNotifiedAtMs: new Map(),
      lastBadgeIdleWakeAtMs: null,
      needsFullTrayReinjection: false,
    }
    this.ownerStates.set(ownerId, ownerState)
    const unsubs: Array<() => void> = [
      normalized.shortTerm.onContextReset(() => {
        this.announcements.delete(ownerId)
        if (!this.hasTrayMessageInShortTerm(normalized)) {
          ownerState.needsFullTrayReinjection = true
        }
      }),
    ]
    if (normalized.onSleepStateChange) {
      unsubs.push(
        normalized.onSleepStateChange((event) => this.handleSleepTransition(ownerId, event)),
      )
    }
    if (normalized.onBeforeCycle) {
      unsubs.push(normalized.onBeforeCycle(() => this.syncTrayAfterCompression(ownerId)))
    }
    this.ownerSubscriptions.set(ownerId, unsubs)
    if (this.trayProvider) this.refreshTray(ownerId, { wakeOnControl: false })
    this.feedbackScheduler?.registerTarget(ownerId, {
      inbox: normalized.inbox,
      shortTerm: normalized.shortTerm,
      ...(normalized.getIsSleeping
        ? { getIsSleeping: normalized.getIsSleeping }
        : normalized.getSleepState
          ? { getIsSleeping: () => normalized.getSleepState?.() !== null }
          : {}),
    })
  }

  unregisterOwner(ownerId: string): void {
    const owner = ownerId.trim()
    this.targets.delete(owner)
    this.ownerStates.delete(owner)
    for (const stop of this.ownerSubscriptions.get(owner) ?? []) stop()
    this.ownerSubscriptions.delete(owner)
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

  private activeDigestChannels(ownerId: string): Set<string> {
    const active = new Set<string>()
    for (const batch of this.digests.values()) {
      if (batch.owner_id === ownerId && batch.entries.length > 0) {
        active.add(batch.channel_key)
      }
    }
    return active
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

  private pruneStaleDeliveredState(
    ownerState: OwnerTrayState,
    summaries: readonly UnreadChannelSummary[],
    invites: readonly TrayInviteItem[],
  ): void {
    const liveChannels = new Map(summaries.map((item) => [item.channel_key, item]))
    for (const [channelKey, prev] of [...ownerState.deliveredChannels]) {
      const live = liveChannels.get(channelKey)
      if (!live) {
        ownerState.deliveredChannels.delete(channelKey)
        ownerState.forceBadgeOnlyChannels.delete(channelKey)
        ownerState.normalBadgeSinceDelivery.delete(channelKey)
        ownerState.channelLastNotifiedAtMs.delete(channelKey)
      } else if (
        live.unread_count < prev.unread_count &&
        live.latest_seq <= prev.latest_seq &&
        live.mention_count <= prev.mention_count
      ) {
        ownerState.deliveredChannels.set(channelKey, {
          latest_seq: live.latest_seq,
          unread_count: live.unread_count,
          mention_count: live.mention_count,
        })
      }
    }
    for (const channelKey of [...ownerState.forceBadgeOnlyChannels]) {
      if (!liveChannels.has(channelKey)) ownerState.forceBadgeOnlyChannels.delete(channelKey)
    }
    for (const channelKey of [...ownerState.normalBadgeSinceDelivery]) {
      if (!liveChannels.has(channelKey)) ownerState.normalBadgeSinceDelivery.delete(channelKey)
    }
    for (const channelKey of [...ownerState.channelLastNotifiedAtMs.keys()]) {
      if (!liveChannels.has(channelKey)) ownerState.channelLastNotifiedAtMs.delete(channelKey)
    }
    const liveInviteIds = new Set(invites.map((invite) => invite.id))
    for (const inviteId of [...ownerState.deliveredInviteIds]) {
      if (!liveInviteIds.has(inviteId)) ownerState.deliveredInviteIds.delete(inviteId)
    }
  }

  private reconcileChannelAfterRead(
    ownerId: string,
    channelKey: string,
    options: { resetGlobalCooldown?: boolean } = {},
  ): void {
    const ownerState = this.ownerStates.get(ownerId)
    if (!ownerState) return
    ownerState.channelLastNotifiedAtMs.delete(channelKey)
    if (options.resetGlobalCooldown) {
      ownerState.lastBadgeIdleWakeAtMs = null
    }
    ownerState.forceBadgeOnlyChannels.delete(channelKey)
    ownerState.normalBadgeSinceDelivery.delete(channelKey)
    const remaining = this.listUnread(ownerId).find(
      (item) => item.channel_key === channelKey && item.unread_count > 0,
    )
    if (!remaining) {
      ownerState.deliveredChannels.delete(channelKey)
    } else {
      ownerState.deliveredChannels.set(channelKey, {
        latest_seq: remaining.latest_seq,
        unread_count: remaining.unread_count,
        mention_count: remaining.mention_count,
      })
    }
  }

  private buildTrayDiff(ownerId: string): TrayDiff {
    const ownerState = this.ownerStates.get(ownerId)
    if (!ownerState) return { channels: [], invites: [], notices: [] }
    const summaries = this.listUnread(ownerId).filter((summary) => summary.unread_count > 0)
    const invites = [...(this.trayProvider?.getInvites(ownerId) ?? [])]
    const notices = [...(this.trayProvider?.getNotices(ownerId) ?? [])]
    this.pruneStaleDeliveredState(ownerState, summaries, invites)

    const digestChannels = this.activeDigestChannels(ownerId)
    const channels: DiffChannelItem[] = []
    for (const summary of summaries) {
      if (digestChannels.has(summary.channel_key)) continue
      const prev = ownerState.deliveredChannels.get(summary.channel_key)
      const isNew = !prev || prev.unread_count === 0
      const hasNewSeq = prev ? summary.latest_seq > prev.latest_seq : true
      const hasNewMention = prev ? summary.mention_count > prev.mention_count : false
      if (!isNew && !hasNewSeq && !hasNewMention) continue
      const added = isNew
        ? summary.unread_count
        : Math.min(
            summary.unread_count,
            Math.max(summary.unread_count - prev.unread_count, hasNewSeq ? 1 : 0),
          )
      channels.push({ summary, added, isNew })
    }
    const diffInvites = invites.filter((invite) => !ownerState.deliveredInviteIds.has(invite.id))
    return { channels, invites: diffInvites, notices }
  }

  private renderTrayDiff(diff: TrayDiff, options: { includeReadHint: boolean }): string {
    const lines: string[] = [tr('attention.tray.update_header')]
    if (diff.invites.length > 0) {
      lines.push(tr('attention.tray.invites'))
      for (const invite of diff.invites) lines.push(invite.line)
      lines.push(tr('attention.tray.invite_hint'))
    }
    for (const notice of diff.notices) {
      lines.push(notice.text)
    }
    for (const item of diff.channels) {
      const { summary, added, isNew } = item
      const speakers = summary.latest_speakers.join(', ') || tr('attention.tray.unknown_speaker')
      const mention = summary.mention_count > 0 ? tr('attention.tray.mention_suffix') : ''
      const channel = formatTrayChannel(summary)
      if (isNew) {
        lines.push(
          tr('attention.tray.channel_added', {
            channel,
            added,
            speakers,
            mention,
          }),
        )
      } else if (added > 0) {
        lines.push(
          tr('attention.tray.channel_updated', {
            channel,
            added,
            unread: summary.unread_count,
            speakers,
            mention,
          }),
        )
      } else {
        lines.push(
          tr('attention.tray.channel_line', {
            channel,
            unread: summary.unread_count,
            speakers,
            mention,
          }),
        )
      }
    }
    if (diff.channels.length > 0 && options.includeReadHint) {
      lines.push(
        tr('attention.tray.read_hint', {
          participant: 'attention:control',
          channel_key:
            diff.channels.length === 1 ? diff.channels[0]!.summary.channel_key : '<channel_key>',
        }),
      )
    }
    return lines.join('\n')
  }

  private renderFullTraySnapshot(
    summaries: readonly UnreadChannelSummary[],
    invites: readonly TrayInviteItem[],
    notices: readonly TrayNoticeItem[],
    options: { includeReadHint: boolean },
  ): string {
    const lines: string[] = []
    if (summaries.length > 0) {
      lines.push(tr('attention.tray.header', { count: summaries.length }))
    }
    if (invites.length > 0) {
      lines.push(tr('attention.tray.invites'))
      for (const invite of invites) lines.push(invite.line)
      lines.push(tr('attention.tray.invite_hint'))
    }
    for (const notice of notices) {
      lines.push(notice.text)
    }
    for (const summary of summaries) {
      const speakers = summary.latest_speakers.join(', ') || tr('attention.tray.unknown_speaker')
      const mention = summary.mention_count > 0 ? tr('attention.tray.mention_suffix') : ''
      lines.push(
        tr('attention.tray.channel_line', {
          channel: formatTrayChannel(summary),
          unread: summary.unread_count,
          speakers,
          mention,
        }),
      )
    }
    if (summaries.length > 0 && options.includeReadHint) {
      lines.push(
        tr('attention.tray.read_hint', {
          participant: 'attention:control',
          channel_key: summaries.length === 1 ? summaries[0]!.channel_key : '<channel_key>',
        }),
      )
    }
    return lines.join('\n')
  }

  private commitDelivered(
    ownerId: string,
    delivered: {
      channels: readonly UnreadChannelSummary[]
      invites: readonly TrayInviteItem[]
      notices: readonly TrayNoticeItem[]
    },
    options: {
      stampChannelCooldown: boolean
      stampGlobalBadgeCooldown: boolean
      clearReinjectionFlag?: boolean
    },
  ): void {
    const target = this.targets.get(ownerId)
    const ownerState = this.ownerStates.get(ownerId)
    if (!target || !ownerState) return
    const now = this.now()
    for (const summary of delivered.channels) {
      ownerState.deliveredChannels.set(summary.channel_key, {
        latest_seq: summary.latest_seq,
        unread_count: summary.unread_count,
        mention_count: summary.mention_count,
      })
      ownerState.forceBadgeOnlyChannels.delete(summary.channel_key)
      ownerState.normalBadgeSinceDelivery.delete(summary.channel_key)
      if (options.stampChannelCooldown) {
        ownerState.channelLastNotifiedAtMs.set(summary.channel_key, now)
      }
    }
    if (options.stampGlobalBadgeCooldown) {
      ownerState.lastBadgeIdleWakeAtMs = now
    }
    for (const invite of delivered.invites) {
      ownerState.deliveredInviteIds.add(invite.id)
    }
    if (delivered.notices.length > 0) {
      this.trayProvider?.consumeNotices(
        ownerId,
        delivered.notices.map((notice) => notice.id),
      )
    }
    if (options.clearReinjectionFlag) {
      ownerState.needsFullTrayReinjection = false
    }
  }

  private hasTrayMessageInShortTerm(target: AttentionOwnerTarget): boolean {
    return target.shortTerm.all().some((msg) => msg.source === ATTENTION_TRAY_SOURCE)
  }

  private hasReadUnreadSyntaxInShortTerm(target: AttentionOwnerTarget): boolean {
    return target.shortTerm.all().some((msg) => messageContainsText(msg.content, '"read_unread"'))
  }

  private needsFullSnapshotAfterCompression(
    target: AttentionOwnerTarget,
    ownerState: OwnerTrayState,
  ): boolean {
    return ownerState.needsFullTrayReinjection && !this.hasTrayMessageInShortTerm(target)
  }

  private pushTrayDiff(
    ownerId: string,
    diff: TrayDiff,
    options: {
      wake: boolean
      stampChannelCooldown: boolean
      stampGlobalBadgeCooldown: boolean
    },
  ): boolean {
    const target = this.targets.get(ownerId)
    const ownerState = this.ownerStates.get(ownerId)
    if (!target || !ownerState) return false
    if (diff.channels.length === 0 && diff.invites.length === 0 && diff.notices.length === 0) {
      return false
    }
    if (this.needsFullSnapshotAfterCompression(target, ownerState)) {
      const digestChannels = this.activeDigestChannels(ownerId)
      const summaries = this.listUnread(ownerId).filter(
        (summary) => summary.unread_count > 0 && !digestChannels.has(summary.channel_key),
      )
      const invites = [...(this.trayProvider?.getInvites(ownerId) ?? [])]
      const notices = [...(this.trayProvider?.getNotices(ownerId) ?? [])]
      const body = this.renderFullTraySnapshot(summaries, invites, notices, {
        includeReadHint: !this.hasReadUnreadSyntaxInShortTerm(target),
      })
      target.inbox.push(
        {
          participant_id: ATTENTION_TRAY_PARTICIPANT_ID,
          content: `[${tr('attention.tray.pin_label')}]\n${body}`,
          conversation_id: null,
          source: ATTENTION_TRAY_SOURCE,
          raw: {
            attention_route: 'badge',
            full_snapshot: true,
            channels: summaries.map((item) => item.channel_key),
            invite_ids: invites.map((invite) => invite.id),
            notice_ids: notices.map((notice) => notice.id),
          },
        },
        { wake: options.wake },
      )
      this.commitDelivered(
        ownerId,
        { channels: summaries, invites, notices },
        {
          stampChannelCooldown: options.stampChannelCooldown,
          stampGlobalBadgeCooldown: options.stampGlobalBadgeCooldown,
          clearReinjectionFlag: true,
        },
      )
      return true
    }
    const content = this.renderTrayDiff(diff, {
      includeReadHint: !this.hasReadUnreadSyntaxInShortTerm(target),
    })
    target.inbox.push(
      {
        participant_id: ATTENTION_TRAY_PARTICIPANT_ID,
        content,
        conversation_id: null,
        source: ATTENTION_TRAY_SOURCE,
        raw: {
          attention_route: 'badge',
          channels: diff.channels.map((item) => item.summary.channel_key),
          invite_ids: diff.invites.map((invite) => invite.id),
          notice_ids: diff.notices.map((notice) => notice.id),
        },
      },
      { wake: options.wake },
    )
    this.commitDelivered(
      ownerId,
      {
        channels: diff.channels.map((item) => item.summary),
        invites: diff.invites,
        notices: diff.notices,
      },
      {
        stampChannelCooldown: options.stampChannelCooldown,
        stampGlobalBadgeCooldown: options.stampGlobalBadgeCooldown,
      },
    )
    return true
  }

  private releaseDeferredDigests(ownerId: string, wake: boolean): number {
    let released = 0
    for (const batch of [...this.digests.values()]) {
      if (batch.owner_id !== ownerId || !batch.deferred) continue
      if (this.flushDigest(ownerId, batch.channel_key, { wake, force: true })) {
        released += 1
      }
    }
    return released
  }

  handleSleepTransition(ownerId: string, event: SleepTransitionEvent): void {
    if (event.kind === 'enter') {
      this.notifySleepEnter(ownerId, event.state, event.source)
    } else {
      this.notifySleepExit(ownerId, event.previousState, event.outcome, event.source)
    }
  }

  /**
   * Called when an owner enters a sleep or rest state.
   *
   * Entering `idle` releases deferred digests, and when entered explicitly via
   * the `sleep` tool also flushes any accumulated tray diff (respecting the
   * badge idle-wake cooldown and excluding pure `force_badge` breaker items).
   */
  notifySleepEnter(
    ownerId: string,
    state: SleepState,
    source: SleepTransitionSource = 'sleep_tool',
  ): boolean {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const ownerState = this.ownerStates.get(owner)
    if (!target || !ownerState) return false
    ownerState.sleepState = state
    ownerState.sleepSource = source
    if (source === 'pause' || state !== 'idle') return false

    const hadPendingInbound = target.inbox.size > 0
    const releasedDigests = this.releaseDeferredDigests(owner, true)
    if (source !== 'sleep_tool' || hadPendingInbound) return releasedDigests > 0

    const diff = this.buildTrayDiff(owner)
    const hasControl = diff.invites.length > 0 || diff.notices.length > 0
    const now = this.now()
    const cooldown = this.trayIdleWakeCooldownMs
    const globalReady =
      cooldown <= 0 ||
      ownerState.lastBadgeIdleWakeAtMs === null ||
      now - ownerState.lastBadgeIdleWakeAtMs >= cooldown
    const hasEligibleBadge =
      globalReady &&
      diff.channels.some((item) => {
        const key = item.summary.channel_key
        if (ownerState.forceBadgeOnlyChannels.has(key)) return false
        if (cooldown <= 0) return true
        const last = ownerState.channelLastNotifiedAtMs.get(key)
        return last === undefined || now - last >= cooldown
      })
    if (!hasControl && !hasEligibleBadge) return releasedDigests > 0
    return (
      this.pushTrayDiff(owner, diff, {
        wake: true,
        stampChannelCooldown: diff.channels.length > 0,
        stampGlobalBadgeCooldown: hasEligibleBadge,
      }) || releasedDigests > 0
    )
  }

  /**
   * Called when an owner exits a sleep or rest state.
   *
   * Exiting `waiting` releases deferred digests back to the active loop without
   * injecting tray noise. Natural timeout of an `idle` sleep appends any pending
   * tray diff (including quiet room badges) at zero extra wakeup cost.
   */
  notifySleepExit(
    ownerId: string,
    previousState: SleepState,
    outcome: SleepExitOutcome,
    source: SleepTransitionSource = 'sleep_tool',
  ): boolean {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const ownerState = this.ownerStates.get(owner)
    if (!target || !ownerState) return false
    ownerState.sleepState = null
    ownerState.sleepSource = null
    if (source === 'pause') return false

    if (previousState === 'waiting') {
      return this.releaseDeferredDigests(owner, false) > 0
    }
    if (previousState === 'idle' && outcome === 'timeout') {
      const releasedDigests = this.releaseDeferredDigests(owner, false)
      const diff = this.buildTrayDiff(owner)
      const pushed = this.pushTrayDiff(owner, diff, {
        wake: false,
        stampChannelCooldown: diff.channels.length > 0,
        stampGlobalBadgeCooldown: diff.channels.length > 0,
      })
      return pushed || releasedDigests > 0
    }
    return false
  }

  /**
   * Post-compression / post-reset live full-tray reinjection.
   *
   * When compression, `clear()`, or emergency recovery removed all earlier
   * `attention_tray` messages from short-term memory, appends a fresh full
   * tray snapshot and atomically consumes any included one-shot notices.
   */
  syncTrayAfterCompression(ownerId: string): boolean {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const ownerState = this.ownerStates.get(owner)
    if (!target || !ownerState) return false
    if (!ownerState.needsFullTrayReinjection) return false
    if (this.hasTrayMessageInShortTerm(target)) {
      ownerState.needsFullTrayReinjection = false
      return false
    }

    const digestChannels = this.activeDigestChannels(owner)
    const summaries = this.listUnread(owner).filter(
      (summary) => summary.unread_count > 0 && !digestChannels.has(summary.channel_key),
    )
    const invites = [...(this.trayProvider?.getInvites(owner) ?? [])]
    const notices = [...(this.trayProvider?.getNotices(owner) ?? [])]
    this.pruneStaleDeliveredState(ownerState, summaries, invites)
    if (summaries.length === 0 && invites.length === 0 && notices.length === 0) {
      ownerState.needsFullTrayReinjection = false
      return false
    }
    const body = this.renderFullTraySnapshot(summaries, invites, notices, {
      includeReadHint: !this.hasReadUnreadSyntaxInShortTerm(target),
    })
    target.shortTerm.append({
      role: 'user',
      content: `[${tr('attention.tray.pin_label')}]\n${body}`,
      source: ATTENTION_TRAY_SOURCE,
    })
    this.commitDelivered(
      owner,
      { channels: summaries, invites, notices },
      {
        stampChannelCooldown: false,
        stampGlobalBadgeCooldown: false,
        clearReinjectionFlag: true,
      },
    )
    return true
  }

  async routeInbound(
    ownerId: string,
    inbound: MailboxMessageInput | MailboxMessage,
    context: RouteInboundContext = {},
  ): Promise<RouteInboundResult> {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const ownerState = this.ownerStates.get(owner)
    if (!target || !ownerState) throw new Error(`no attention target registered for ${ownerId}`)
    const message = isStoredMessage(inbound) ? inbound : this.mailbox.appendMessage(inbound)
    const access = this.requireAccess(target.ownerId, message.channel_key, message.seq)
    const isRoom = message.channel_key.startsWith('room:')
    const isMention =
      context.is_mention ??
      mentionForOwner(message, target.ownerId, this.mailbox.getLocalImNodeId())
    const sleepState = this.resolveSleepState(target, ownerState)
    const sleeping = sleepState !== null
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
      owner_sleep_state: sleepState,
      owner_active_tasks: this.taskKeywords(target),
      unread_count: snapshot.unread,
      oldest_unread_age_seconds: snapshot.oldestAgeSeconds,
      recent_burst_count: snapshot.burst,
    }
    const forcedBadge =
      context.force_badge === true || (isRoom && Boolean(message.thread_root_id) && !isMention)
    const scored = target.scorer.score(input)
    const { decision, route } = this.applyPolicyOverride(
      scored,
      input,
      forcedBadge ? { ...context, force_badge: true } : context,
    )
    const preview = truncate(message.content, 240)
    const inboxContent = context.render_content ?? message.content
    const source = context.source ?? 'attention'

    if (route === 'immediate') {
      const prior = this.mailbox.countUnreadBefore(
        target.ownerId,
        message.channel_key,
        message.seq,
        access.minSeq,
      )
      const triggerRendered = this.renderInbound(target.ownerId, message) ?? inboxContent
      let inlinedBacklog: MailboxMessage[] = []
      let inlinedAttachments: IncomingAttachment[] = []
      let backlogLines: string[] = []
      let deferredBacklogCount = 0

      if (prior.count > 0) {
        if (prior.count <= this.immediateBacklogMaxCount && this.immediateBacklogMaxChars > 0) {
          const candidates = this.mailbox
            .listMessages(message.channel_key, {
              ownerId: target.ownerId,
              afterSeq: prior.afterSeq,
              minSeq: access.minSeq,
              includeRecalled: false,
              limit: prior.count,
            })
            .filter((item) => item.seq < message.seq)
          if (candidates.length === prior.count) {
            const candidateAttachments = candidates.flatMap((item) =>
              extractIncomingAttachments(item.attachments),
            )
            const hasOpaqueAttachment = candidates.some(
              (item) =>
                item.attachments.length > extractIncomingAttachments(item.attachments).length,
            )
            const renderedBacklog = candidates.map((item) =>
              this.renderBacklogMessage(target.ownerId, item),
            )
            const combinedLength = [...renderedBacklog, triggerRendered].join('\n').length
            if (
              !hasOpaqueAttachment &&
              combinedLength <= this.immediateBacklogMaxChars &&
              candidateAttachments.length <= this.immediateBacklogMaxAttachments
            ) {
              inlinedBacklog = candidates
              inlinedAttachments = candidateAttachments
              backlogLines = renderedBacklog
            } else {
              deferredBacklogCount = prior.count
            }
          } else {
            deferredBacklogCount = prior.count
          }
        } else {
          deferredBacklogCount = prior.count
        }
      }

      const overflowPointerOnly = deferredBacklogCount > 0 && !input.is_system_alert
      const hasReadSyntax = this.hasReadUnreadSyntaxInShortTerm(target)
      const channelName = message.channel_label || message.channel_key
      const contentLines = overflowPointerOnly
        ? [
            tr(
              isMention
                ? hasReadSyntax
                  ? 'attention.immediate.mention_unread_notice_short'
                  : 'attention.immediate.mention_unread_notice'
                : hasReadSyntax
                  ? 'attention.immediate.unread_notice_short'
                  : 'attention.immediate.unread_notice',
              {
                channel: channelName,
                count: deferredBacklogCount + 1,
                channel_key: message.channel_key,
              },
            ),
          ]
        : [
            ...this.announcementLines(target.ownerId, message.channel_key, access),
            ...backlogLines,
            triggerRendered,
            ...(deferredBacklogCount > 0
              ? [
                  tr(
                    hasReadSyntax
                      ? 'attention.immediate.backlog_notice_short'
                      : 'attention.immediate.backlog_notice',
                    {
                      count: deferredBacklogCount,
                      channel_key: message.channel_key,
                    },
                  ),
                ]
              : []),
          ]
      const triggerAttachments = overflowPointerOnly
        ? []
        : extractIncomingAttachments(message.attachments)
      const combinedAttachments = [...inlinedAttachments, ...triggerAttachments]

      target.inbox.push(
        {
          participant_id: context.reply_participant_id ?? message.speaker_id,
          content: contentLines.join('\n'),
          conversation_id: null,
          source,
          attachments: combinedAttachments.length > 0 ? combinedAttachments : undefined,
          raw: {
            ...message.extra,
            channel_key: message.channel_key,
            room_id: context.room_id,
            mailbox_seq: message.seq,
            message_id: message.message_id,
            attention_route: 'immediate',
            ...(inlinedBacklog.length > 0
              ? {
                  inlined_backlog_count: inlinedBacklog.length,
                  inlined_backlog_seqs: inlinedBacklog.map((item) => item.seq),
                }
              : {}),
            ...(deferredBacklogCount > 0 ? { deferred_backlog_count: deferredBacklogCount } : {}),
          },
        },
        { wake: true },
      )
      if (deferredBacklogCount === 0) {
        this.mailbox.markRead(target.ownerId, message.channel_key, message.seq)
        await this.notifyDeliveredRead(target.ownerId, message.channel_key, [
          ...inlinedBacklog,
          message,
        ])
      }
      this.reconcileChannelAfterRead(target.ownerId, message.channel_key)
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
          deferred: false,
        }
        this.digests.set(key, batch)
        batch.timer = setTimeout(() => {
          this.flushDigest(target.ownerId, message.channel_key)
        }, this.digestWindowMs)
        batch.timer.unref?.()
      }
      batch.entries.push({ message, preview, inboxContent, source })
      if (batch.entries.length >= this.digestBatchSize) {
        this.flushDigest(target.ownerId, message.channel_key)
      }
      return {
        message,
        decision,
        delivery: 'digest',
        queued_for_digest: true,
        pin_updated: false,
      }
    }

    if (forcedBadge) {
      if (!ownerState.normalBadgeSinceDelivery.has(message.channel_key)) {
        ownerState.forceBadgeOnlyChannels.add(message.channel_key)
      }
    } else {
      ownerState.normalBadgeSinceDelivery.add(message.channel_key)
      ownerState.forceBadgeOnlyChannels.delete(message.channel_key)
    }
    return {
      message,
      decision,
      delivery: 'badge',
      queued_for_digest: false,
      pin_updated: false,
    }
  }

  flushDigest(
    ownerId: string,
    channelKey: string,
    options: { wake?: boolean; force?: boolean } = {},
  ): boolean {
    const owner = ownerId.trim()
    const channel = channelKey.trim()
    const key = this.digestKey(owner, channel)
    const batch = this.digests.get(key)
    if (!batch || batch.entries.length === 0) {
      if (batch?.timer) clearTimeout(batch.timer)
      this.digests.delete(key)
      return false
    }
    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }
    const target = this.targets.get(owner)
    const ownerState = this.ownerStates.get(owner)
    const access = this.access(owner, channel)
    if (!target || !ownerState || !access) {
      this.digests.delete(key)
      return false
    }
    if (!options.force && this.resolveSleepState(target, ownerState) === 'waiting') {
      batch.deferred = true
      return false
    }
    this.digests.delete(key)
    const cursor = this.mailbox.getCursor(owner, channel)
    const entries = batch.entries.flatMap((entry) => {
      if (entry.message.seq < access.minSeq || entry.message.seq <= cursor.last_read_seq) return []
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
    const first = entries[0]!.message
    const last = entries[entries.length - 1]!.message
    const priorBeforeDigest = this.mailbox.countUnreadBefore(
      owner,
      channel,
      first.seq,
      access.minSeq,
    )
    const hasReadSyntax = this.hasReadUnreadSyntaxInShortTerm(target)
    // A flush reads like an immediate delivery: batch plus any earlier unread
    // is inlined bare when everything fits the same inline budget; otherwise a
    // single read pointer stands in and the cursor stays untouched so
    // `read_unread` (and its deferred_read follow-ups) owns the catch-up.
    const priorMessages =
      priorBeforeDigest.count > 0
        ? this.mailbox
            .listMessages(channel, {
              ownerId: owner,
              afterSeq: priorBeforeDigest.afterSeq,
              minSeq: access.minSeq,
              includeRecalled: false,
              limit: priorBeforeDigest.count,
            })
            .filter((item) => item.seq < first.seq)
        : []
    const priorAttachments = priorMessages.flatMap((item) =>
      extractIncomingAttachments(item.attachments),
    )
    const batchAttachments = entries.flatMap((entry) =>
      extractIncomingAttachments(entry.message.attachments),
    )
    const hasOpaqueAttachment = [...priorMessages, ...entries.map((entry) => entry.message)].some(
      (item) => item.attachments.length > extractIncomingAttachments(item.attachments).length,
    )
    const renderedLines = [
      ...priorMessages.map((item) => [
        this.renderInbound(owner, item) ?? this.renderBacklogMessage(owner, item),
        ...formatSavedAttachmentLines(extractIncomingAttachments(item.attachments)),
      ]),
      ...entries.map((entry) => [
        this.renderInbound(owner, entry.message) ?? this.renderBacklogMessage(owner, entry.message),
        ...formatSavedAttachmentLines(extractIncomingAttachments(entry.message.attachments)),
      ]),
    ].flat()
    const combinedLength = renderedLines.join('\n').length
    const totalCount = priorMessages.length + entries.length
    const fitsInline =
      totalCount <= this.immediateBacklogMaxCount &&
      this.immediateBacklogMaxChars > 0 &&
      combinedLength <= this.immediateBacklogMaxChars &&
      priorAttachments.length + batchAttachments.length <= this.immediateBacklogMaxAttachments &&
      !hasOpaqueAttachment
    const channelName = last.channel_label || channel
    const lines = fitsInline
      ? [...this.announcementLines(owner, channel, access), ...renderedLines]
      : [
          tr(
            hasReadSyntax
              ? 'attention.immediate.unread_notice_short'
              : 'attention.immediate.unread_notice',
            {
              channel: channelName,
              count: totalCount,
              channel_key: channel,
            },
          ),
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
          inlined: fitsInline,
          ...(fitsInline ? {} : { deferred_backlog_count: totalCount }),
        },
      },
      { wake: options.wake ?? true },
    )
    if (fitsInline) {
      this.mailbox.markRead(owner, channel, last.seq)
      void this.notifyDeliveredRead(owner, channel, [
        ...priorMessages,
        ...entries.map((entry) => entry.message),
      ])
    }
    this.reconcileChannelAfterRead(owner, channel)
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
    return true
  }

  flushAll(): number {
    let count = 0
    for (const batch of [...this.digests.values()]) {
      if (this.flushDigest(batch.owner_id, batch.channel_key, { force: true })) count += 1
    }
    return count
  }

  /**
   * Advances a real read (e.g. `attention:control` read_unread), reconciles
   * tray watermarks and cooldowns, and queues `deferred_read` follow-ups.
   */
  readUnread(
    ownerId: string,
    channelKey: string,
    options: { limit?: number; markRead?: boolean; minSeq?: number } = {},
  ): ReadUnreadResult & { announcement?: { version: number; content: string } | null } {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const access = this.requireAccess(owner, channelKey)
    const markRead = options.markRead !== false
    const result = this.mailbox.readUnread(owner, channelKey, {
      ...options,
      minSeq: Math.max(access.minSeq, Number.isFinite(options.minSeq) ? Number(options.minSeq) : 0),
      markRead,
    })
    if (target && markRead) {
      this.reconcileChannelAfterRead(target.ownerId, channelKey.trim(), {
        resetGlobalCooldown: true,
      })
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
    const announcement = this.takeAnnouncement(owner, channelKey, access)
    return announcement ? { ...result, announcement } : result
  }

  /**
   * Reconciles tray state after control/membership changes (e.g. new room
   * invites, one-shot notices, room leave/kick). If the owner is currently
   * resting in `idle` (not paused) and new control items arrived, immediately
   * wakes it with an append-only item diff.
   */
  refreshTray(ownerId: string, options: { wakeOnControl?: boolean } = {}): boolean {
    const owner = ownerId.trim()
    const target = this.targets.get(owner)
    const ownerState = this.ownerStates.get(owner)
    if (!target || !ownerState) return false
    const summaries = this.listUnread(owner).filter((summary) => summary.unread_count > 0)
    const invites = [...(this.trayProvider?.getInvites(owner) ?? [])]
    this.pruneStaleDeliveredState(ownerState, summaries, invites)
    if (
      options.wakeOnControl === false ||
      this.resolveSleepState(target, ownerState) !== 'idle' ||
      ownerState.sleepSource === 'pause'
    ) {
      return false
    }
    const diff = this.buildTrayDiff(owner)
    if (diff.invites.length === 0 && diff.notices.length === 0) return false
    return this.pushTrayDiff(owner, diff, {
      wake: true,
      stampChannelCooldown: diff.channels.length > 0,
      stampGlobalBadgeCooldown: false,
    })
  }

  shutdown(): void {
    for (const batch of this.digests.values()) {
      if (batch.timer) clearTimeout(batch.timer)
    }
    this.digests.clear()
    for (const owner of [...this.targets.keys()]) this.unregisterOwner(owner)
  }
}
