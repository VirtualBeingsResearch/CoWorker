/**
 * The `im` module: the chats of a Space.
 *
 * A chat is an `im-proto` room that is a child of the Space, and `im-proto`
 * says everything about it: who is in it, which Tags see it, and what is said
 * in it. This module keeps nothing of its own for a chat. It answers, for a
 * chat, the questions everyone asks of a module, so that a chat is read, and
 * shown on a card, the way every other object of the platform is.
 *
 * What was said in a chat is the host's to tell. A host that keeps the history
 * of a room hands it in; one that keeps no plain words of it — because the
 * chat is sealed end to end — answers `host_capability_unavailable`, and says
 * so rather than less than everything. Saying something in a chat is the
 * host's as well: the platform keeps no words of a chat of its own.
 */
import { accountHandle, type ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import {
  paginate,
  referenceSections,
  type CanonicalProjection,
  type ObjectCardSummary,
  type PlatformModuleContext,
  type ProjectionOptions,
  type SpaceModule,
} from '../kernel/modules.js'
import { effectivePermissions } from '../permission/evaluator.js'
import {
  permissionImplies,
  type PermissionLevel,
  type SpaceChildSnapshot,
} from '../permission/model.js'
import { objectUri, parseObjectUri, withoutRoutingHint } from '../uri.js'

/** One message of a chat, as the host that keeps it tells it. */
export interface ImMessage {
  /** Where the message stands in the chat. */
  seq: number
  /** When it was said, ISO-8601 in UTC. */
  at: string
  /**
   * The account that said it. A speaker of another node is no account of this
   * host, and is named as that node names it: `<actor>@<node>`.
   */
  actor_id: string
  text: string
  /** What the speaker is called, when the host keeps a name for it. */
  actor_name?: string
  message_id?: string
  /** When it was taken back. A message that was taken back is told of by no read. */
  recalled_at?: string | null
}

export interface ImHistoryPage {
  messages: ImMessage[]
  /** The seq of the newest message the host keeps of the chat, when it keeps any. */
  latest_seq: number | null
}

export type ImSecurityTier = 'tier1_workspace' | 'tier2_e2ee'

export interface ImModuleOptions {
  /**
   * Which tier the content of a chat is in. `im-proto` says nothing of it, so
   * a chat is workspace content unless the host that keeps it says otherwise.
   */
  tierOf?: (room: SpaceChildSnapshot) => ImSecurityTier
  /**
   * What was said in a chat, as the account asking may see it, at most `limit`
   * of them, in the order they were said: the first of those after `since_seq`
   * — or, asked of a chat from the start, with `since_seq` null, the newest. A
   * host that keeps no plain words of a chat gives none, and the chat is then
   * not read through the platform.
   */
  history?: (
    spaceId: string,
    roomId: string,
    options: { since_seq: number | null; limit: number; host_node_id: string },
    actor: ActorContext,
  ) => Promise<ImHistoryPage>
  /**
   * Says something in a chat, as the account that asked. Without it nothing
   * is said in a chat through the platform.
   */
  send?: (
    spaceId: string,
    roomId: string,
    actor: ActorContext,
    said: { host_node_id: string; text: string },
  ) => Promise<ImMessage>
}

/** How many messages of a chat are read at a time. */
export const IM_HISTORY_MESSAGES = 200

/** A page of what was said in a chat, as a client reads it. */
export interface ImChatPage {
  uri: string
  room: {
    kind: SpaceChildSnapshot['kind']
    name: string
    host_node_id: string
    security_tier: ImSecurityTier
  }
  latest_seq: number | null
  messages: ImMessage[]
}

/** A chat a URI names, in the Space the URI names. */
interface Found {
  space_id: string
  room: SpaceChildSnapshot
}

export class ImModule implements SpaceModule {
  readonly id = 'im' as const

  constructor(
    private readonly ctx: PlatformModuleContext,
    private readonly options: ImModuleOptions = {},
  ) {}

  /** The chat a URI names, when it is a child of that Space. Anything else is not found. */
  private async found(uri: string): Promise<Found> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (!object || object.module !== 'im') throw new PlatformError('not_found')
    const space = await this.ctx.spaces.space(object.space_id)
    const room = space?.children.find((child) => child.room_id === object.object_id)
    if (!room) throw new PlatformError('not_found')
    return { space_id: object.space_id, room }
  }

  /** What the account holds in a chat. A member who passes the Tags sees it and speaks in it; nothing else is done to it from here. */
  private async held(
    actor: ActorContext,
    found: Found,
    required: PermissionLevel,
  ): Promise<Set<PermissionLevel>> {
    const space = await this.ctx.spaces.space(found.space_id)
    if (!space) return new Set()
    const uri = objectUri('im', found.space_id, found.room.room_id)
    return effectivePermissions({
      actor,
      space,
      container: {
        uri,
        access_tags: found.room.access_tags,
        tag_match_mode: found.room.tag_match_mode,
        default_member_permission: 'comment',
        tag_permissions: {},
      },
      object_chain: [uri],
      grants: await this.ctx.repos.grants.list(found.space_id),
      required,
    })
  }

  async may(actor: ActorContext, uri: string, required: PermissionLevel): Promise<boolean> {
    // A chat is read and spoken in. It is not rewritten through the platform, whatever an account holds in the Space.
    if (required !== 'view' && required !== 'comment' && required !== 'admin') return false
    const found = await this.found(uri).catch(() => null)
    if (!found) return false
    for (const level of await this.held(actor, found, required))
      if (permissionImplies(level, required)) return true
    return false
  }

  async projectObject(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions = {},
  ): Promise<CanonicalProjection> {
    // Asked before the chat is looked for: a chat the account may not see and a chat that is not
    // there are told of the same way, and which is which is not said.
    if (!(await this.may(actor, uri, 'view'))) throw PlatformError.denied('view')
    const found = await this.found(uri)
    const since = options.since_version
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0))
      throw PlatformError.invalid('since_version', 'not_a_sequence_number')
    const canonical = objectUri('im', found.space_id, found.room.room_id)
    const page = await this.page(actor, found, since ?? null, IM_HISTORY_MESSAGES)
    const who = await this.handles(page.messages.map(({ actor_id }) => actor_id))
    const parts: string[] = []
    page.messages.forEach((message, at) => {
      parts.push(`<!-- msg:${message.seq} -->`)
      // A message that runs over lines is one message: its lines are kept under it.
      parts.push(
        `- at=${message.at} by=${who[at] ?? message.actor_id}\n  ${message.text.replaceAll('\n', '\n  ')}`,
      )
    })
    for (const section of await referenceSections(this.ctx, actor, canonical, options.include))
      parts.push(section)
    return {
      object_uri: canonical,
      module: 'im',
      version: page.latest_seq ?? 0,
      etag: `s${page.latest_seq ?? 0}`,
      frontmatter: {
        uri: canonical,
        kind: found.room.kind,
        name: found.room.name,
        host_node_id: found.room.host_node_id,
        security_tier: this.tierOf(found.room),
        latest_seq: page.latest_seq,
      },
      mode: 'full',
      ...paginate(parts.join('\n'), options),
    }
  }

  /**
   * What was said in a chat, in data, for a client that shows the chat: the
   * messages after `since_seq`, at most `limit` of them, each with who said it
   * as they are called. Whoever may not see the chat is told nothing of it.
   */
  async messages(
    actor: ActorContext,
    uri: string,
    options: { since_seq?: number; limit?: number } = {},
  ): Promise<ImChatPage> {
    if (!(await this.may(actor, uri, 'view'))) throw PlatformError.denied('view')
    const found = await this.found(uri)
    const since = options.since_seq
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0))
      throw PlatformError.invalid('since_seq', 'not_a_sequence_number')
    const limit = options.limit ?? IM_HISTORY_MESSAGES
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw PlatformError.invalid('limit', 'not_a_positive_whole_number')
    const page = await this.page(actor, found, since ?? null, Math.min(limit, IM_HISTORY_MESSAGES))
    return {
      uri: objectUri('im', found.space_id, found.room.room_id),
      room: {
        kind: found.room.kind,
        name: found.room.name,
        host_node_id: found.room.host_node_id,
        security_tier: this.tierOf(found.room),
      },
      latest_seq: page.latest_seq,
      messages: await this.named(page.messages),
    }
  }

  /**
   * Says something in a chat, as the account that asked, and answers it as it
   * stands in the chat. Whoever may not speak in the chat is told nothing of it.
   */
  async say(actor: ActorContext, uri: string, text: string): Promise<ImMessage> {
    if (!(await this.may(actor, uri, 'comment'))) throw PlatformError.denied('comment')
    if (!this.options.send)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'im.send' },
      })
    const found = await this.found(uri)
    const said = await this.options.send(found.space_id, found.room.room_id, actor, {
      host_node_id: found.room.host_node_id,
      text,
    })
    return (await this.named([said]))[0]!
  }

  /**
   * Each message with who said it as they are called. The host may name a
   * speaker itself; an account of this host that it did not name is named as
   * the account is.
   */
  private async named(messages: readonly ImMessage[]): Promise<ImMessage[]> {
    return Promise.all(
      messages.map(async (message) => {
        if (message.actor_name) return message
        const account = await this.ctx.repos.accounts
          .getAccount(message.actor_id)
          .catch(() => undefined)
        return account ? { ...message, actor_name: account.display_name } : message
      }),
    )
  }

  /** What the host keeps of a chat, after `sinceSeq`, as the account asking may see it. What was taken back is not kept. */
  private async page(
    actor: ActorContext,
    found: Found,
    sinceSeq: number | null,
    limit: number,
  ): Promise<ImHistoryPage> {
    if (!this.options.history)
      throw new PlatformError('host_capability_unavailable', {
        details: { capability: 'im.history' },
      })
    const page = await this.options.history(
      found.space_id,
      found.room.room_id,
      { since_seq: sinceSeq, limit, host_node_id: found.room.host_node_id },
      actor,
    )
    return {
      latest_seq: page.latest_seq,
      messages: page.messages.filter((message) => !message.recalled_at),
    }
  }

  async resolveCardSummary(uri: string, actor: ActorContext): Promise<ObjectCardSummary> {
    const found = await this.found(uri).catch(() => null)
    // An account that may not see the chat is told nothing about it but that.
    if (!found || !(await this.may(actor, uri, 'view')))
      return { object_uri: uri, state: 'forbidden' }
    return {
      object_uri: uri,
      state: 'ok',
      module: 'im',
      title: found.room.name,
      badges: [found.room.kind],
      security_tier: this.tierOf(found.room),
    }
  }

  async checkAccess(actor: ActorContext, uri: string, action: PermissionLevel): Promise<boolean> {
    return this.may(actor, uri, action)
  }

  async objectTitle(uri: string): Promise<string | null> {
    const found = await this.found(uri).catch(() => null)
    return found ? found.room.name : null
  }

  private tierOf(room: SpaceChildSnapshot): ImSecurityTier {
    return this.options.tierOf ? this.options.tierOf(room) : 'tier1_workspace'
  }

  /** What accounts are called, such as `@nick@team-a.com`. */
  private async handles(accountIds: readonly string[]): Promise<string[]> {
    return Promise.all(
      accountIds.map(async (id) => {
        const account = await this.ctx.repos.accounts.getAccount(id)
        return account ? accountHandle(account) : id
      }),
    )
  }
}
