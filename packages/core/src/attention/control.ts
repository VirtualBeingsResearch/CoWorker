import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { CommunicateDispatchRequest } from '../tools/communicateTools.js'
import { formatRotationStamp, getLogger } from '../logger.js'
import { shortLocalTime } from '../runtime/localTime.js'
import type { AttentionFeedbackScheduler } from './feedbackScheduler.js'
import type { MailboxMessage, MailboxStore, UnreadChannelSummary } from './mailbox.js'
import {
  extractIncomingAttachments,
  formatSavedAttachmentLines,
  type AttentionRouter,
} from './router.js'
import type { AttentionRuleInput } from './heuristicScorer.js'
import {
  isAttentionFeedbackVerdict,
  isAttentionMode,
  isAttentionRoute,
  type AttentionInspection,
  type AttentionMode,
  type AttentionScorer,
} from './types.js'

interface MutableAttentionScorer extends AttentionScorer {
  setL0Lock?(channelKey: string, mode: AttentionMode, reason?: string): AttentionInspection
  clearL0Lock?(channelKey: string): AttentionInspection
  setChannelDefault?(channelKey: string, mode: AttentionMode): AttentionInspection
  setActiveFocus?(focus: readonly string[]): AttentionInspection
  upsertRule?(rule: AttentionRuleInput): AttentionInspection
  removeRule?(ruleId: string): boolean
}

function mutableScorer(scorer: AttentionScorer): MutableAttentionScorer {
  return scorer as MutableAttentionScorer
}

export interface AttentionControlOptions {
  mailbox: MailboxStore
  router: AttentionRouter
  scheduler?: AttentionFeedbackScheduler | null
  /** Directory that receives oversized `read_unread` dumps; inline only without it. */
  dumpDir?: string | null
  now?: () => Date
  /**
   * Told after `read_unread` read a channel, with what it read. A channel
   * whose messages are kept somewhere else as well is marked read there.
   */
  /**
   * How a channel's message is shown when it is read, when the channel keeps
   * its own way of saying it. `undefined` leaves it to the usual line.
   */
  renderMessage?: (ownerId: string, message: MailboxMessage) => string | undefined
  onRead?: (
    ownerId: string,
    channel: string,
    messages: readonly MailboxMessage[],
  ) => Promise<void> | void
}

export type AttentionReadListener = (
  ownerId: string,
  channel: string,
  messages: readonly MailboxMessage[],
) => Promise<void> | void

/** Inline budget for one read; a longer record is written to a file instead. */
const log = getLogger('core.attention.control')

const MAX_INLINE_READ_CHARS = 4_000
/** Message lines kept inline when a read is dumped to a file. */
const READ_PREVIEW_LINES = 10
/** Characters of one previewed line; a single huge message stays readable. */
const READ_PREVIEW_LINE_CHARS = 240

function actionOf(request: CommunicateDispatchRequest): string {
  const action = request.extra?.['action']
  return typeof action === 'string' ? action.trim() : ''
}

function joinedFocus(focus: readonly string[]): string {
  return focus.length > 0 ? focus.join(', ') : tr('attention.control.none_value')
}

/**
 * Per-owner `attention:control` implementation. Main and sprite communicate
 * adapters both resolve the owner id themselves, so this service never needs to
 * know which channel bus (if any) is configured.
 */
export class AttentionControl {
  private readonly mailbox: MailboxStore
  private readonly router: AttentionRouter
  private readonly scheduler: AttentionFeedbackScheduler | null
  private readonly dumpDir: string | null
  private readonly now: () => Date
  private readonly onReadCallback: AttentionControlOptions['onRead']
  private readonly renderMessage: AttentionControlOptions['renderMessage']
  private readonly readListeners = new Set<AttentionReadListener>()

  constructor(options: AttentionControlOptions) {
    this.mailbox = options.mailbox
    this.router = options.router
    this.scheduler = options.scheduler ?? null
    const dumpDir = options.dumpDir?.trim()
    this.dumpDir = dumpDir ? path.resolve(dumpDir) : null
    this.now = options.now ?? (() => new Date())
    this.onReadCallback = options.onRead
    this.renderMessage = options.renderMessage
  }

  /**
   * Subscribes to completed `read_unread` operations. Channel integrations
   * (e.g. the IM plugin) use this to sync read receipts; the returned
   * disposer unsubscribes.
   */
  onRead(listener: AttentionReadListener): () => void {
    this.readListeners.add(listener)
    return () => {
      this.readListeners.delete(listener)
    }
  }

  private inspection(ownerId: string): AttentionInspection {
    const target = this.router.getOwner(ownerId)
    if (!target) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    return target.scorer.inspect()
  }

  inspectOwner(ownerId: string): AttentionInspection {
    return this.inspection(ownerId)
  }

  listUnread(ownerId: string): UnreadChannelSummary[] {
    this.inspection(ownerId)
    return this.router.listUnread(ownerId)
  }

  snapshot(): AttentionInspection[] {
    return this.router
      .listOwners()
      .map((owner) => owner.scorer.inspect())
      .sort((a, b) => a.owner_id.localeCompare(b.owner_id))
  }

  async handle(ownerId: string, request: CommunicateDispatchRequest): Promise<string> {
    const owner = ownerId.trim()
    this.inspection(owner)
    const action = actionOf(request)
    const extra = request.extra ?? {}
    switch (action) {
      case 'read_unread': {
        // With a channel, its unread messages are read, and so leave the tray. With none, the tray is listed.
        const channel = typeof extra['channel_key'] === 'string' ? extra['channel_key'].trim() : ''
        if (!channel) return this.handleListUnread(owner)
        const rawLimit = Number(extra['limit'])
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(200, Math.trunc(rawLimit)))
          : 20
        return this.handleReadUnread(owner, channel, limit)
      }
      case 'set_attention':
        return this.handleSetAttention(owner, extra)
      case 'feedback':
        return this.handleFeedback(owner, extra)
      case 'inspect':
        return this.handleInspect(owner)
      case 'rollback':
        return this.handleRollback(owner, extra)
      default:
        throw new Error(tr('attention.control.unknown_action', { action }))
    }
  }

  /** The tray, as `read_unread` lists it when no channel is named: every channel that waits, and how one is read. */
  private handleListUnread(ownerId: string): string {
    const summaries = this.listUnread(ownerId).filter((summary) => summary.unread_count > 0)
    if (summaries.length === 0) return tr('attention.control.list_empty')
    const lines = [tr('attention.control.list_header', { count: summaries.length })]
    for (const summary of summaries) {
      lines.push(this.summaryLine(summary))
    }
    lines.push(tr('attention.control.list_read_hint', { participant: 'attention:control' }))
    return lines.join('\n')
  }

  private summaryLine(summary: UnreadChannelSummary): string {
    return tr('attention.control.list_line', {
      channel: summary.channel_key,
      label: summary.channel_label,
      unread: summary.unread_count,
      mentions: summary.mention_count,
      mode: summary.attention_mode,
      locked: summary.locked ? tr('attention.control.locked_suffix') : '',
      speakers: summary.latest_speakers.join(', ') || tr('attention.control.none_value'),
    })
  }

  private async handleReadUnread(ownerId: string, channel: string, limit: number): Promise<string> {
    let untold = false
    const result = this.router.readUnread(ownerId, channel, { limit, markRead: true })
    // The read stands, wherever else the channel is kept. What could not be told
    // of it there is said here, and the read is not taken back: the owner has read these.
    if (result.messages.length > 0) {
      if (this.onReadCallback) {
        try {
          await this.onReadCallback(ownerId, channel, result.messages)
        } catch (error) {
          log.warn(`The read of ${channel} could not be told of where the channel is kept`, error)
          untold = true
        }
      }
      for (const listener of this.readListeners) {
        try {
          await listener(ownerId, channel, result.messages)
        } catch (error) {
          log.warn(`The read of ${channel} could not be told of where the channel is kept`, error)
          untold = true
        }
      }
    }
    const announcement = result.announcement
    if (result.messages.length === 0) {
      const empty = tr('attention.control.read_empty', { channel })
      if (!announcement?.content) return empty
      return [
        tr('attention.im.room_announcement', {
          version: announcement.version,
          content: announcement.content,
        }),
        empty,
      ].join('\n')
    }
    const lines = [tr('attention.control.read_header', { count: result.messages.length, channel })]
    if (announcement?.content) {
      lines.push(
        tr('attention.im.room_announcement', {
          version: announcement.version,
          content: announcement.content,
        }),
      )
    }
    for (const message of result.messages) {
      lines.push(
        this.renderMessage?.(ownerId, message) ??
          this.router.renderInbound(ownerId, message) ??
          tr('attention.control.read_line', {
            seq: message.seq,
            time: shortLocalTime(message.created_at),
            speaker: this.speakerLabel(ownerId, message),
            content:
              message.content ||
              (message.attachments.length > 0 ? tr('attention.im.dm_attachment_only') : ''),
          }),
      )
      for (const attLine of formatSavedAttachmentLines(
        extractIncomingAttachments(message.attachments),
      )) {
        lines.push(attLine)
      }
    }
    if (untold) lines.push(tr('attention.control.read_sync_failed', { channel }))
    const summary = this.router.listUnread(ownerId).find((item) => item.channel_key === channel)
    const remaining = summary?.unread_count ?? 0
    if (remaining > 0) {
      lines.push(tr('attention.control.read_footer', { remaining }))
    }
    // A long read would crowd the turn out of context, so the full record goes
    // to a file the agent can open; the preview keeps the newest lines readable.
    if (lines.join('\n').length > MAX_INLINE_READ_CHARS) {
      const dumped = this.dumpRead(channel, lines)
      if (dumped) {
        const head = lines
          .slice(0, 1 + READ_PREVIEW_LINES)
          .map((line, index) =>
            index > 0 && line.length > READ_PREVIEW_LINE_CHARS
              ? `${line.slice(0, READ_PREVIEW_LINE_CHARS)}…`
              : line,
          )
        head.push(
          tr('attention.control.read_dumped', { path: dumped, count: result.messages.length }),
        )
        if (remaining > 0) head.push(tr('attention.control.read_footer', { remaining }))
        return head.join('\n')
      }
    }
    return lines.join('\n')
  }

  /** Address a speaker by name, with the participant id when the name is not unique to it. */
  private speakerLabel(ownerId: string, message: MailboxMessage): string {
    const id = message.speaker_id.trim()
    const name = message.speaker_name.trim() || id
    if (!id || id === name || id === ownerId) return name
    return `${name} (${id})`
  }

  /** Writes one oversized read to `<dumpDir>/attention-<channel>-<stamp>.md`. */
  private dumpRead(channel: string, lines: readonly string[]): string | null {
    if (!this.dumpDir) return null
    try {
      mkdirSync(this.dumpDir, { recursive: true })
      const slug =
        channel
          .replace(/[^A-Za-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .toLowerCase() || 'read'
      const file = path.join(
        this.dumpDir,
        `attention-${slug}-${formatRotationStamp(this.now())}.md`,
      )
      writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
      return file
    } catch {
      return null
    }
  }

  private handleSetAttention(ownerId: string, extra: Record<string, unknown>): string {
    const target = this.router.getOwner(ownerId)
    if (!target) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    const scorer = mutableScorer(target.scorer)
    const messages: string[] = []
    const rawChannel = typeof extra['channel_key'] === 'string' ? extra['channel_key'].trim() : ''
    const rawMode = extra['mode']
    if (rawMode !== undefined) {
      if (!rawChannel) throw new Error(tr('attention.control.mode_needs_channel'))
      if (!isAttentionMode(rawMode)) throw new Error(tr('attention.control.mode_invalid'))
      const lock = scorer.inspect().l0_locks[rawChannel]
      if (lock) {
        throw new Error(
          tr('attention.control.set_locked', { channel: rawChannel, mode: lock.mode }),
        )
      }
      scorer.setChannelDefault?.(rawChannel, rawMode)
      this.mailbox.setChannelMode(ownerId, rawChannel, rawMode)
      messages.push(tr('attention.control.set_mode_ok', { channel: rawChannel, mode: rawMode }))
    }

    if (Object.prototype.hasOwnProperty.call(extra, 'active_focus')) {
      const focus = extra['active_focus']
      if (!Array.isArray(focus) || focus.some((item) => typeof item !== 'string')) {
        throw new Error(tr('attention.control.focus_invalid'))
      }
      scorer.setActiveFocus?.(focus as string[])
      messages.push(
        tr('attention.control.set_focus_ok', {
          focus: joinedFocus((focus as string[]).map((item) => item.trim()).filter(Boolean)),
        }),
      )
    }

    const ruleAction = typeof extra['rule_action'] === 'string' ? extra['rule_action'].trim() : ''
    const removeId =
      typeof extra['remove_rule_id'] === 'string'
        ? extra['remove_rule_id'].trim()
        : ruleAction === 'remove' && typeof extra['rule_id'] === 'string'
          ? extra['rule_id'].trim()
          : ''
    if (removeId) {
      const removed = scorer.removeRule?.(removeId) ?? false
      messages.push(
        tr(removed ? 'attention.control.rule_removed' : 'attention.control.rule_missing', {
          id: removeId,
        }),
      )
    }
    const rawRule = extra['rule']
    if (rawRule !== undefined) {
      if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
        throw new Error(tr('attention.control.rule_invalid'))
      }
      const record = rawRule as Record<string, unknown>
      const kind = record['kind']
      const pattern = typeof record['pattern'] === 'string' ? record['pattern'].trim() : ''
      if ((kind !== 'keyword' && kind !== 'sender' && kind !== 'channel') || !pattern) {
        throw new Error(tr('attention.control.rule_invalid'))
      }
      if (record['route'] !== undefined && !isAttentionRoute(record['route'])) {
        throw new Error(tr('attention.control.rule_invalid'))
      }
      const rule: AttentionRuleInput = {
        ...(typeof record['id'] === 'string' && record['id'].trim()
          ? { id: record['id'].trim() }
          : {}),
        kind,
        pattern,
        ...(record['delta'] !== undefined ? { delta: Number(record['delta']) } : {}),
        ...(record['route'] !== undefined && isAttentionRoute(record['route'])
          ? { route: record['route'] }
          : {}),
        ...(record['enabled'] === false ? { enabled: false } : {}),
      }
      const inspection = scorer.upsertRule?.(rule)
      if (!inspection) throw new Error(tr('attention.control.rule_invalid'))
      messages.push(
        tr('attention.control.rule_added', {
          id: inspection.rules.find((item) => item.pattern === pattern)?.id ?? pattern,
        }),
      )
    }

    if (messages.length === 0) throw new Error(tr('attention.control.set_nothing'))
    const inspection = scorer.inspect()
    messages.push(tr('attention.control.version', { version: inspection.version }))
    return messages.join('\n')
  }

  private handleFeedback(ownerId: string, extra: Record<string, unknown>): string {
    const target = this.router.getOwner(ownerId)
    if (!target) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    const eventId = typeof extra['event_id'] === 'string' ? extra['event_id'].trim() : ''
    if (!eventId) throw new Error(tr('attention.control.feedback_event_missing'))
    const verdict = extra['verdict']
    if (!isAttentionFeedbackVerdict(verdict)) {
      throw new Error(tr('attention.control.feedback_invalid'))
    }
    const note = typeof extra['note'] === 'string' ? extra['note'] : ''
    target.scorer.learn(eventId, { verdict, ...(note ? { note } : {}) })
    this.scheduler?.complete(eventId)
    const inspection = target.scorer.inspect()
    return tr('attention.control.feedback_ok', {
      event_id: eventId,
      verdict,
      version: inspection.version,
    })
  }

  private handleInspect(ownerId: string): string {
    const inspection = this.inspection(ownerId)
    const locks = Object.entries(inspection.l0_locks)
      .map(([channel, lock]) => `${channel}=${lock.mode}${lock.reason ? ` (${lock.reason})` : ''}`)
      .join(', ')
    const defaults = Object.entries(inspection.channel_defaults)
      .map(([channel, mode]) => `${channel}=${mode}`)
      .join(', ')
    const stats = inspection.feedback_stats
    return [
      tr('attention.control.inspect_header', {
        owner: inspection.owner_id,
        version: inspection.version,
      }),
      tr('attention.control.inspect_locks', { locks: locks || tr('attention.control.none_value') }),
      tr('attention.control.inspect_defaults', {
        defaults: defaults || tr('attention.control.none_value'),
      }),
      tr('attention.control.inspect_focus', { focus: joinedFocus(inspection.active_focus) }),
      tr('attention.control.inspect_rules', { count: inspection.rules.length }),
      tr('attention.control.inspect_feedback', {
        helpful: stats.helpful,
        false_positive: stats.false_positive,
        missed_urgent: stats.missed_urgent,
        ok_deferred: stats.ok_deferred,
      }),
      tr('attention.control.inspect_history', {
        versions: inspection.history_versions.join(', ') || tr('attention.control.none_value'),
      }),
      tr('attention.control.inspect_recent', {
        count: inspection.recent_decisions.length,
      }),
    ].join('\n')
  }

  private handleRollback(ownerId: string, extra: Record<string, unknown>): string {
    const target = this.router.getOwner(ownerId)
    if (!target) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    const rawVersion = Number(extra['version'])
    if (!Number.isFinite(rawVersion)) {
      throw new Error(tr('attention.control.rollback_missing_version'))
    }
    const version = Math.trunc(rawVersion)
    if (!target.scorer.rollback) {
      throw new Error(tr('attention.control.rollback_unsupported'))
    }
    target.scorer.rollback(version)
    return tr('attention.control.rollback_ok', {
      version,
      current: target.scorer.inspect().version,
    })
  }

  /** Administrator: set or clear one channel's human L0 lock. */
  setL0Lock(
    ownerId: string,
    channelKey: string,
    mode: AttentionMode | null,
    reason?: string,
  ): AttentionInspection {
    const owner = this.router.getOwner(ownerId)
    if (!owner) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    const scorer = mutableScorer(owner.scorer)
    const channel = channelKey.trim()
    if (!channel) throw new Error(tr('attention.control.mode_needs_channel'))
    if (!scorer.setL0Lock || !scorer.clearL0Lock) {
      throw new Error(tr('attention.control.lock_unsupported'))
    }
    if (mode === null) {
      scorer.clearL0Lock(channel)
      const current = this.mailbox.getCursor(ownerId, channel)
      this.mailbox.setChannelMode(ownerId, channel, current.attention_mode, { locked: false })
    } else {
      scorer.setL0Lock(channel, mode, reason)
      this.mailbox.setChannelMode(ownerId, channel, mode, { locked: true })
    }
    return scorer.inspect()
  }

  /** Administrator: modify a channel default, focus, or soft rule. */
  updatePolicy(
    ownerId: string,
    patch: {
      channel_key?: string
      mode?: AttentionMode
      active_focus?: string[]
      rule?: AttentionRuleInput
      remove_rule_id?: string
    },
  ): AttentionInspection {
    const target = this.router.getOwner(ownerId)
    if (!target) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    const scorer = mutableScorer(target.scorer)
    if (patch.mode !== undefined) {
      const channel = patch.channel_key?.trim()
      if (!channel) throw new Error(tr('attention.control.mode_needs_channel'))
      const lock = scorer.inspect().l0_locks[channel]
      if (lock) {
        throw new Error(tr('attention.control.set_locked', { channel, mode: lock.mode }))
      }
      scorer.setChannelDefault?.(channel, patch.mode)
      this.mailbox.setChannelMode(ownerId, channel, patch.mode)
    }
    if (patch.active_focus !== undefined) {
      scorer.setActiveFocus?.(patch.active_focus)
    }
    if (patch.rule) {
      scorer.upsertRule?.(patch.rule)
    }
    if (patch.remove_rule_id?.trim()) {
      scorer.removeRule?.(patch.remove_rule_id.trim())
    }
    return scorer.inspect()
  }

  adminRollback(ownerId: string, version: number): AttentionInspection {
    const target = this.router.getOwner(ownerId)
    if (!target) throw new Error(tr('attention.control.owner_missing', { owner: ownerId }))
    if (!target.scorer.rollback) throw new Error(tr('attention.control.rollback_unsupported'))
    target.scorer.rollback(version)
    return target.scorer.inspect()
  }

  /** A protocol timestamp used by API snapshots. */
  generatedAt(): string {
    return this.now().toISOString()
  }
}
