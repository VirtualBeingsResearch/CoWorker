/**
 * The unified inbox: what is waiting for an account, from every module.
 *
 * A notice is written in the same transaction as the write it is about, so a
 * change is never committed without the people who should hear of it being
 * told. Two notices say the same thing to one recipient when their `dedup_key`
 * is the same, and the second of them is dropped.
 *
 * The row keeps what happened and no prose of the platform's own. Its title
 * and summary are the object's; the event type says which line to show, and
 * every client renders that line in its own language.
 */
import { ACCOUNT_ID_PATTERN, newInboxId } from '../ids.js'
import type { SpaceSnapshot } from '../permission/model.js'
import type { AccountStore } from '../auth/accounts.js'
import type { InboxCategory, InboxFilter, InboxItem } from '../storage/kernel.js'
import type { PlatformRepositories } from '../storage/store.js'
import { PLATFORM_EVENT } from '../events.js'
import type { LoopTrip } from './events.js'

/** Which of the three groups an event's notice is shown in. */
const CATEGORY_OF_EVENT: Readonly<Record<string, InboxCategory>> = {
  [PLATFORM_EVENT.PROPOSAL_REQUESTED]: 'approval',
  [PLATFORM_EVENT.WORK_ASSIGNED]: 'assign_mention',
  [PLATFORM_EVENT.OBJECT_MENTIONED]: 'assign_mention',
  [PLATFORM_EVENT.DOC_SUGGESTION_CREATED]: 'assign_mention',
  [PLATFORM_EVENT.DOC_SUGGESTION_DECIDED]: 'assign_mention',
  [PLATFORM_EVENT.PROPOSAL_DECIDED]: 'assign_mention',
  [PLATFORM_EVENT.FEDERATED_NOTICE]: 'assign_mention',
  [PLATFORM_EVENT.IM_INVITE_RECEIVED]: 'invite_system',
  [PLATFORM_EVENT.IM_HOST_EVICTION]: 'invite_system',
  [PLATFORM_EVENT.LOOP_BREAKER]: 'invite_system',
}

export function inboxCategoryOf(eventType: string): InboxCategory | undefined {
  return Object.hasOwn(CATEGORY_OF_EVENT, eventType) ? CATEGORY_OF_EVENT[eventType] : undefined
}

export interface InboxDelivery {
  recipient_ids: readonly string[]
  event_type: string
  /** `null` for a notice that belongs to the account and not to one Space. */
  space_id: string | null
  /** The module, or the host, the notice comes from. */
  source_domain: string
  object_uri: string
  /** What makes two notices the same notice to one recipient. */
  dedup_key: string
  /** The object's own title. */
  title: string
  /** The object's own summary, when it has one. */
  summary?: string
  actor_id: string | null
  payload?: Record<string, unknown>
}

export interface Delivered {
  /** The recipients a notice was written for. */
  delivered: string[]
  /** The recipients who already had a notice with the same key. */
  already_told: string[]
  /** The ids that are no account of this host, and so could not be told. */
  unknown: string[]
}

export type UnreadCounts = { total: number } & Record<InboxCategory, number>

/** Notices were read or marked unread, and every tray of the account should agree. */
export interface InboxChange {
  recipient_id: string
  /** The notices, by id; every one of the recipient's when none was named. */
  inbox_ids: readonly string[] | undefined
  read: boolean
}

export interface InboxServiceOptions {
  now?: () => Date
  /** Told when notices were read or marked unread. */
  onChange?: (change: InboxChange) => void | Promise<void>
}

export class InboxService {
  private readonly now: () => Date

  constructor(
    private readonly repos: Pick<PlatformRepositories, 'inbox'> & { accounts: AccountStore },
    private readonly options: InboxServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Leaves a notice for each recipient. Only accounts of this host can be
   * told: a member of another host has no inbox here, and is told there.
   */
  async deliver(delivery: InboxDelivery): Promise<Delivered> {
    const category = inboxCategoryOf(delivery.event_type)
    // An event with no group is a programming mistake, and not something a caller sent.
    if (!category)
      throw new TypeError(`The inbox has no group for the event ${delivery.event_type}`)
    const result: Delivered = { delivered: [], already_told: [], unknown: [] }
    const at = this.now().toISOString()
    for (const recipient of new Set(delivery.recipient_ids)) {
      if (!(await this.repos.accounts.getAccount(recipient))) {
        result.unknown.push(recipient)
        continue
      }
      const item: InboxItem = {
        inbox_id: newInboxId(),
        recipient_id: recipient,
        space_id: delivery.space_id,
        source_domain: delivery.source_domain,
        category,
        event_type: delivery.event_type,
        object_uri: delivery.object_uri,
        dedup_key: delivery.dedup_key,
        title: delivery.title,
        summary: delivery.summary ?? '',
        actor_id: delivery.actor_id,
        payload: { ...(delivery.payload ?? {}) },
        read_at: null,
        archived_at: null,
        created_at: at,
      }
      if (await this.repos.inbox.put(item)) result.delivered.push(recipient)
      else result.already_told.push(recipient)
    }
    return result
  }

  /**
   * The notice the loop breaker leaves for whoever governs a Space: what was
   * cut, and where to look.
   */
  loopBreaker(trip: LoopTrip, recipients: readonly string[]): Promise<Delivered> {
    return this.deliver({
      recipient_ids: recipients,
      event_type: PLATFORM_EVENT.LOOP_BREAKER,
      space_id: trip.plan.space_id,
      source_domain: 'platform',
      object_uri: trip.plan.object_uri,
      // One notice for one chain, however many of its events are cut.
      dedup_key: `platform.loop_breaker:${trip.correlation_id}`,
      title: trip.plan.object_uri,
      actor_id: trip.plan.actor.account_id,
      payload: {
        reason: trip.reason,
        reached: trip.reached,
        limit: trip.limit,
        event_type: trip.plan.event_type,
        correlation_id: trip.correlation_id,
      },
    })
  }

  list(filter: InboxFilter): Promise<InboxItem[]> {
    return this.repos.inbox.list(filter)
  }

  async unreadCount(recipientId: string): Promise<UnreadCounts> {
    const [total, approval, assign_mention, invite_system] = await Promise.all([
      this.repos.inbox.unreadCount(recipientId),
      this.repos.inbox.unreadCount(recipientId, 'approval'),
      this.repos.inbox.unreadCount(recipientId, 'assign_mention'),
      this.repos.inbox.unreadCount(recipientId, 'invite_system'),
    ])
    return { total, approval, assign_mention, invite_system }
  }

  /** Marks notices read, or every unread notice of the recipient when none is named. */
  async markRead(recipientId: string, inboxIds?: readonly string[]): Promise<number> {
    return this.change(recipientId, inboxIds, true)
  }

  async markUnread(recipientId: string, inboxIds: readonly string[]): Promise<number> {
    return this.change(recipientId, inboxIds, false)
  }

  async archive(recipientId: string, inboxIds: readonly string[]): Promise<number> {
    return this.repos.inbox.archive(recipientId, inboxIds, this.now().toISOString())
  }

  private async change(
    recipientId: string,
    inboxIds: readonly string[] | undefined,
    read: boolean,
  ): Promise<number> {
    const changed = read
      ? await this.repos.inbox.markRead(recipientId, inboxIds, this.now().toISOString())
      : await this.repos.inbox.markUnread(recipientId, inboxIds!, null)
    if (changed > 0)
      await this.options.onChange?.({ recipient_id: recipientId, inbox_ids: inboxIds, read })
    return changed
  }
}

/** The accounts that govern a Space, and so are the ones to ask when a chain is cut. */
export function governorAccountIds(space: Pick<SpaceSnapshot, 'members'>): string[] {
  const ids = new Set<string>()
  for (const member of space.members)
    if (member.role !== 'member' && ACCOUNT_ID_PATTERN.test(member.actor)) ids.add(member.actor)
  return [...ids]
}
