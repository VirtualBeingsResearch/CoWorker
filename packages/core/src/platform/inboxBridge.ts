/**
 * The platform's notices in the CoWorker's unread tray.
 *
 * Every notice the platform leaves for the CoWorker's account is written
 * into the mailbox beside every other channel's messages, under
 * `platform:<space_id>` — `platform:federated` for one that belongs to no
 * Space — and routed through the same attention router as a room's message.
 * Nothing here hard-codes per-event wake privileges: by default notices wait
 * in the unread tray, while the owner's own attention policy, keyword rules,
 * active focus, and human L0 locks remain fully authoritative for `platform:*`
 * channels.
 *
 * The tray and the platform's inbox are one tray read from two sides. A
 * notice read via `read_unread` — or delivered directly when an attention
 * policy/L0 lock routes it `immediate` or `digest` — is marked read on the
 * platform too, and one read on the platform leaves the CoWorker's tray — so
 * that neither side keeps a stale red dot.
 */
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { shortLocalTime } from '../localTime.js'
import type { MailboxMessage, MailboxStore } from '../attention/mailbox.js'
import type { AttentionRouter } from '../attention/router.js'

const log = getLogger('core.platform.inbox')

/** What makes a mailbox channel the platform's. */
export const PLATFORM_CHANNEL_PREFIX = 'platform:'
/** Where a notice that belongs to no Space is kept. */
export const FEDERATED_CHANNEL = 'platform:federated'

/** The channel a notice is kept in. */
export const platformChannelOf = (spaceId: string | null): string =>
  spaceId ? `${PLATFORM_CHANNEL_PREFIX}${spaceId}` : FEDERATED_CHANNEL

export const isPlatformChannel = (channel: string): boolean =>
  channel.trim().startsWith(PLATFORM_CHANNEL_PREFIX)

/** The id a notice has in the mailbox, which is the platform's own and no other. */
export const noticeEventId = (inboxId: string): string => `${PLATFORM_CHANNEL_PREFIX}${inboxId}`

const INBOX_ID = 'platform_inbox_id'

/** One notice, as the platform keeps it. Its text is the object's own; the event type says which line to show. */
export interface PlatformNotice {
  inbox_id: string
  space_id: string | null
  source_domain: string
  event_type: string
  object_uri: string
  title: string
  summary: string
  actor_id: string | null
  payload: Readonly<Record<string, unknown>>
  read_at: string | null
  archived_at: string | null
  created_at: string
}

/**
 * What the platform is to the tray. A host in this process answers it with
 * its own services; a host elsewhere would answer it over HTTPS.
 */
export interface PlatformInboxPort {
  /** An account's notices, newest first. */
  list(
    recipientId: string,
    options: { unreadOnly: boolean; limit: number },
  ): Promise<readonly PlatformNotice[]>
  /** Marks notices read, and so in every tray the platform has. */
  markRead(recipientId: string, inboxIds: readonly string[]): Promise<void>
  /** Told when a notice may have been left for the account, or read somewhere other than here. */
  subscribe(listener: () => void): () => void
  /** How an account is named, for the line that says who acted. */
  nameOf?(accountId: string): Promise<string | undefined>
  /** How a Space is named, for the tray's line about its channel. */
  spaceName?(spaceId: string): Promise<string | undefined>
}

export interface PlatformInboxBridgeOptions {
  port: PlatformInboxPort
  mailbox: MailboxStore
  router: AttentionRouter
  /** The CoWorker's account on the platform. */
  accountId: string
  /** Whose tray the notices enter. The main line, unless said. */
  ownerId?: string
  /** How many notices one look reads. */
  limit?: number
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

/** What a decision is called in a line, in the CoWorker's language. */
function decisionLabel(decision: unknown): string {
  switch (decision) {
    case 'approved':
    case 'accepted':
      return tr('platform.inbound.decision_approved')
    case 'rejected':
      return tr('platform.inbound.decision_rejected')
    case 'changes_requested':
    case 'request_changes':
    case 'changes':
      return tr('platform.inbound.decision_changes')
    default:
      return tr('platform.inbound.decision_unknown')
  }
}

/**
 * The line a notice is shown as. It is written here, on the CoWorker's side:
 * the platform keeps what happened and no prose of its own.
 */
export function renderNotice(
  notice: PlatformNotice,
  named: { actor?: string; space?: string } = {},
): string {
  const time = shortLocalTime(notice.created_at)
  const actor = named.actor ?? notice.actor_id ?? tr('platform.tray.label')
  const uri = notice.object_uri
  const payload = notice.payload
  switch (notice.event_type) {
    case 'work.assigned':
      return tr('platform.inbound.work_assigned', {
        time,
        actor,
        item_key: text(payload['item_key']) ?? uri,
        title: notice.title,
        priority: text(payload['priority']) ?? '-',
        uri,
      })
    case 'object.mentioned':
      return tr('platform.inbound.mentioned', {
        time,
        actor,
        object_title: notice.title,
        uri,
        excerpt: notice.summary || '-',
      })
    case 'doc.suggestion.created':
      return tr('platform.inbound.doc_suggestion', {
        time,
        actor,
        doc_title: notice.title,
        uri,
        suggestion_id: text(payload['suggestion_id']) ?? '-',
        linked_ref: text(payload['linked_uri']) ?? '-',
      })
    case 'doc.suggestion.decided':
      return tr('platform.inbound.doc_suggestion_decided', {
        time,
        actor,
        decision_label: decisionLabel(payload['decision']),
        doc_title: notice.title,
        uri,
        suggestion_id: text(payload['suggestion_id']) ?? '-',
      })
    case 'proposal.requested':
      return tr('platform.inbound.proposal_requested', {
        time,
        actor,
        proposal_uri: text(payload['proposal_uri']) ?? uri,
        title: notice.title,
        primary_uri: uri,
      })
    case 'proposal.decided':
      return tr('platform.inbound.proposal_decided', {
        time,
        actor,
        decision_label: decisionLabel(payload['decision']),
        proposal_uri: text(payload['proposal_uri']) ?? uri,
        note: notice.summary || '-',
      })
    case 'federated.notice':
      return tr('platform.inbound.federated_notice', {
        source_domain: notice.source_domain,
        time,
        title: notice.title,
        summary: notice.summary || '-',
        uri,
      })
    case 'platform.loop_breaker':
      return tr('platform.inbound.loop_breaker', {
        time,
        uri,
        hop: String(payload['reached'] ?? payload['hop'] ?? ''),
      })
    default:
      return tr('platform.inbound.notice', {
        kind: notice.event_type,
        time,
        title: notice.title,
        uri,
      })
  }
}

const settled = (notice: PlatformNotice): boolean =>
  notice.read_at !== null || notice.archived_at !== null

/** How many notices one look reads, unless said. */
const NOTICE_LIMIT = 200

export class PlatformInboxBridge {
  private readonly ownerId: string
  private readonly limit: number
  private stopListening: (() => void) | undefined
  private stopDeliveredSync: (() => void) | undefined
  private looking: Promise<void> | undefined
  private toldAgain = false
  private closed = false

  private constructor(private readonly options: PlatformInboxBridgeOptions) {
    this.ownerId = (options.ownerId ?? 'main').trim()
    this.limit = options.limit ?? NOTICE_LIMIT
  }

  /**
   * Reads the account's notices once before listening for more, so that
   * nothing is told of twice and nothing waits for a second look.
   */
  static async open(options: PlatformInboxBridgeOptions): Promise<PlatformInboxBridge> {
    const bridge = new PlatformInboxBridge(options)
    bridge.stopDeliveredSync = options.router.onDeliveredRead((ownerId, channel, messages) => {
      if (ownerId !== bridge.ownerId) return
      return bridge.noteRead(channel, messages)
    })
    await bridge.sync()
    bridge.stopListening = options.port.subscribe(() => bridge.poke())
    return bridge
  }

  /** Has a look soon. Whatever is told while one is running is one look, after it. */
  poke(): void {
    if (this.closed) return
    if (this.looking) {
      this.toldAgain = true
      return
    }
    this.looking = this.look()
  }

  private async look(): Promise<void> {
    try {
      do {
        this.toldAgain = false
        await this.sync()
      } while (this.toldAgain && !this.closed)
    } catch (error) {
      if (!this.closed) log.error('The platform’s notices could not be read for the tray', error)
    } finally {
      this.looking = undefined
    }
  }

  /**
   * Reads the account's notices: writes each one not yet in the mailbox into
   * its channel, and reads in the tray what was read on the platform. Says
   * how many notices were new.
   */
  async sync(): Promise<number> {
    const { port } = this.options
    const notices = await port.list(this.options.accountId, {
      unreadOnly: false,
      limit: this.limit,
    })
    let added = 0
    // Oldest first, as they happened.
    for (const notice of [...notices].reverse()) {
      if (settled(notice)) continue
      const eventId = noticeEventId(notice.inbox_id)
      if (await this.write(notice, eventId)) added += 1
    }
    await this.settleRead(new Map(notices.map((notice) => [notice.inbox_id, notice])))
    return added
  }

  /** Writes one notice and tells the router of it; `false` when a look beside this one already had. */
  private async write(notice: PlatformNotice, eventId: string): Promise<boolean> {
    const { port, mailbox, router } = this.options
    const owner = this.ownerId
    const channel = platformChannelOf(notice.space_id)
    // A name that cannot be read is shown as the id, and keeps nothing from being told.
    const named = async (
      lookup: ((id: string) => Promise<string | undefined>) | undefined,
      id: string | null,
    ): Promise<string | undefined> => (id && lookup ? lookup(id).catch(() => undefined) : undefined)
    const [actor, space] = await Promise.all([
      named(port.nameOf, notice.actor_id),
      named(port.spaceName, notice.space_id),
    ])
    // Between looking for the notice and writing it, nothing yields: a look beside this one cannot write it too.
    if (mailbox.getMessageByEventId(eventId)) return false
    const message = mailbox.appendMessage({
      channel_key: channel,
      channel_label: space
        ? tr('platform.tray.label_named', { name: space })
        : tr('platform.tray.label'),
      speaker_kind: 'peer',
      speaker_id: notice.actor_id ?? 'platform',
      speaker_name: actor ?? notice.actor_id ?? tr('platform.tray.label'),
      content: renderNotice(notice, { actor, space }),
      // For this owner alone: the notice is the account's, and no other owner's.
      recipient_owner_ids: [owner],
      message_id: eventId,
      event_id: eventId,
      created_at: notice.created_at,
      extra: {
        [INBOX_ID]: notice.inbox_id,
        event_type: notice.event_type,
        object_uri: notice.object_uri,
        space_id: notice.space_id,
      },
    })
    await router.routeInbound(owner, message, { source: 'platform' })
    return true
  }

  /**
   * What was read on the platform is read in the tray, up to the first notice
   * the platform still says is waiting. A notice the look did not reach is
   * left as it is: nothing says it was read.
   */
  private async settleRead(notices: ReadonlyMap<string, PlatformNotice>): Promise<void> {
    const { mailbox, router } = this.options
    const owner = this.ownerId
    const channels = new Set(
      [...notices.values()].map((notice) => platformChannelOf(notice.space_id)),
    )
    for (const channel of channels) {
      const cursor = mailbox.getCursor(owner, channel)
      if (cursor.last_read_seq >= mailbox.latestSeq(channel)) continue
      let upTo = cursor.last_read_seq
      for (const message of mailbox.listMessages(channel, {
        afterSeq: cursor.last_read_seq,
        ownerId: owner,
        limit: this.limit,
      })) {
        const inboxId = text(message.extra[INBOX_ID])
        const notice = inboxId === undefined ? undefined : notices.get(inboxId)
        if (!notice || !settled(notice)) break
        upTo = message.seq
      }
      if (upTo <= cursor.last_read_seq) continue
      mailbox.markRead(owner, channel, upTo)
      router.refreshTray(owner)
    }
  }

  /**
   * How a platform notice is shown when it is read: as the line it was written
   * as, which already says when it happened and who acted. Other channels are
   * left to the usual line.
   */
  renderRead(message: MailboxMessage): string | undefined {
    return isPlatformChannel(message.channel_key) ? message.content : undefined
  }

  /**
   * The owner read its tray, as `read_unread` does: the notices it read are
   * marked read on the platform too. Channels that are not the platform's
   * are not the platform's to be told of.
   */
  async noteRead(channel: string, messages: readonly MailboxMessage[]): Promise<void> {
    if (!isPlatformChannel(channel)) return
    const inboxIds = messages.flatMap((message) => {
      const inboxId = text(message.extra[INBOX_ID])
      return inboxId === undefined ? [] : [inboxId]
    })
    if (inboxIds.length > 0) await this.options.port.markRead(this.options.accountId, inboxIds)
  }

  close(): void {
    this.closed = true
    this.stopListening?.()
    this.stopListening = undefined
    this.stopDeliveredSync?.()
    this.stopDeliveredSync = undefined
  }
}
