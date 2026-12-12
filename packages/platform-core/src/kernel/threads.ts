/**
 * Comment threads: the one place a discussion about anything is kept.
 *
 * A thread hangs by an object. On a document it may hang by a passage as
 * well: the words are kept for a reader, and the CRDT positions, which follow
 * the text wherever it is edited, are what the passage is found by again.
 *
 * Who may read a thread and who may write in it follows the object it hangs
 * by: seeing the object is enough to read, and commenting on it is enough to
 * write. A thread decides nothing on its own.
 *
 * A comment that names an object links the thread's object to it. A comment
 * that names an account (`@handle@domain`) is put in that account's inbox,
 * when the account may see the object. An account that may not is told
 * nothing, and so learns nothing.
 */
import { actorOf, type ActorContext } from '../account.js'
import type { AccountRecord } from '../account.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import { newCommentId, newThreadId } from '../ids.js'
import type { PermissionLevel } from '../permission/model.js'
import type { CommentRecord, Thread, ThreadAnchor } from '../storage/kernel.js'
import type { PlatformRepositories } from '../storage/store.js'
import { spaceIdOf } from '../uri.js'
import type { AfterCommit } from './afterCommit.js'
import type { AuditRecorder } from './audit.js'
import type { DomainEventBus } from './events.js'
import { mentionedObjectUris, type ObjectGraphService, type ReferenceIndexer } from './graph.js'
import type { InboxService } from './inbox.js'
import type { ObjectAccess } from './modules.js'

const BODY_MAX = 20_000
const EXCERPT_AROUND = 60

/** An account called by its federated handle: `@nick@team-a.com`. */
const HANDLE =
  /(^|[^\w@.])@([a-z0-9][a-z0-9_-]{0,30})@([A-Za-z0-9][A-Za-z0-9_.-]{0,250}[A-Za-z0-9])(?![\w@-])/g
/** A work item's short key in a Space, such as `#CORE-108`. It is resolved in the Space it is written in. */
const SHORT_KEY = /(?<![A-Za-z0-9_#])#[A-Z][A-Z0-9]{0,15}-\d{1,7}(?![A-Za-z0-9_])/g

export interface OpenThreadInput {
  space_id: string
  object_uri: string
  /** Where the thread hangs in the object, when it hangs by a passage. */
  anchor?: ThreadAnchor | null
}

export interface ThreadServiceDependencies {
  repos: Pick<PlatformRepositories, 'threads' | 'accounts'>
  access: ObjectAccess
  /** What an object is called, for a notice. */
  titleOf: (uri: string) => Promise<string | null>
  graph: ObjectGraphService
  /** Links the object to what the comments on it name. */
  references: ReferenceIndexer
  inbox: InboxService
  audit: AuditRecorder
  after: AfterCommit
  events: DomainEventBus
  now?: () => Date
}

export class ThreadService {
  private readonly now: () => Date

  constructor(private readonly deps: ThreadServiceDependencies) {
    this.now = deps.now ?? (() => new Date())
  }

  async open(actor: ActorContext, input: OpenThreadInput): Promise<Thread> {
    await this.require(actor, input.space_id, input.object_uri, 'comment')
    return this.deps.after.run(async (schedule) => {
      const thread: Thread = {
        thread_id: newThreadId(),
        space_id: input.space_id,
        object_uri: input.object_uri,
        anchor: input.anchor ?? null,
        status: 'open',
        resolved_by: null,
        resolved_at: null,
        created_by: actor.account_id,
        created_at: this.now().toISOString(),
      }
      await this.deps.repos.threads.putThread(thread)
      await this.deps.audit.record({
        actor,
        space_id: thread.space_id,
        action: 'thread.open',
        target_uri: thread.object_uri,
        after: JSON.stringify({ thread_id: thread.thread_id }),
      })
      schedule(() => this.tell(actor, thread, PLATFORM_EVENT.COMMENT_CREATED, null))
      return thread
    })
  }

  async comment(actor: ActorContext, threadId: string, bodyMd: string): Promise<CommentRecord> {
    const thread = await this.thread(threadId)
    await this.require(actor, thread.space_id, thread.object_uri, 'comment')
    const body = checkedBody(bodyMd)
    return this.deps.after.run(async (schedule) => {
      const comment: CommentRecord = {
        comment_id: newCommentId(),
        thread_id: thread.thread_id,
        space_id: thread.space_id,
        author_id: actor.account_id,
        body_md: body,
        mentions: [...mentionedObjectUris(body), ...shortKeys(body)],
        reactions: {},
        edited_at: null,
        deleted_at: null,
        created_at: this.now().toISOString(),
      }
      await this.deps.repos.threads.putComment(comment)
      await this.linkMentions(actor, thread, body)
      await this.callMentioned(actor, thread, comment, body)
      await this.deps.audit.record({
        actor,
        space_id: thread.space_id,
        action: 'comment.create',
        target_uri: thread.object_uri,
        after: JSON.stringify({ thread_id: thread.thread_id, comment_id: comment.comment_id }),
      })
      schedule(() => this.tell(actor, thread, PLATFORM_EVENT.COMMENT_CREATED, comment.comment_id))
      return comment
    })
  }

  /** Rewrites the comment. Only whoever wrote it may. */
  async editComment(
    actor: ActorContext,
    commentId: string,
    bodyMd: string,
  ): Promise<CommentRecord> {
    const comment = await this.written(commentId)
    if (comment.author_id !== actor.account_id) throw PlatformError.denied('edit')
    if (comment.deleted_at) throw new PlatformError('block_or_version_conflict')
    const thread = await this.thread(comment.thread_id)
    await this.require(actor, thread.space_id, thread.object_uri, 'comment')
    const body = checkedBody(bodyMd)
    return this.deps.after.run(async (schedule) => {
      const edited: CommentRecord = {
        ...comment,
        body_md: body,
        mentions: [...mentionedObjectUris(body), ...shortKeys(body)],
        edited_at: this.now().toISOString(),
      }
      await this.deps.repos.threads.putComment(edited)
      // A reference is recorded, not counted: one made earlier stays, and a new one is added.
      await this.linkMentions(actor, thread, body)
      await this.callMentioned(actor, thread, edited, body)
      await this.deps.audit.record({
        actor,
        space_id: thread.space_id,
        action: 'comment.edit',
        target_uri: thread.object_uri,
        after: JSON.stringify({ comment_id: comment.comment_id }),
      })
      schedule(() => this.tell(actor, thread, PLATFORM_EVENT.COMMENT_UPDATED, comment.comment_id))
      return edited
    })
  }

  /**
   * Removes the comment's words. Whoever wrote them may, and so may an
   * account that governs the object. The comment stays where it was, as
   * removed: a discussion is not rewritten by one of its parts leaving.
   */
  async deleteComment(actor: ActorContext, commentId: string): Promise<CommentRecord> {
    const comment = await this.written(commentId)
    const thread = await this.thread(comment.thread_id)
    const own = comment.author_id === actor.account_id
    if (!own && !(await this.deps.access.can(actor, thread.object_uri, 'admin')))
      throw PlatformError.denied('admin')
    await this.require(actor, thread.space_id, thread.object_uri, own ? 'comment' : 'admin')
    return this.deps.after.run(async (schedule) => {
      if (comment.deleted_at) return comment
      const removed: CommentRecord = {
        ...comment,
        body_md: '',
        mentions: [],
        deleted_at: this.now().toISOString(),
      }
      await this.deps.repos.threads.putComment(removed)
      await this.deps.audit.record({
        actor,
        space_id: thread.space_id,
        action: 'comment.delete',
        target_uri: thread.object_uri,
        after: JSON.stringify({ comment_id: comment.comment_id }),
      })
      schedule(() => this.tell(actor, thread, PLATFORM_EVENT.COMMENT_UPDATED, comment.comment_id))
      return removed
    })
  }

  /** Closes a thread, or opens it again. */
  async setStatus(
    actor: ActorContext,
    threadId: string,
    status: Thread['status'],
  ): Promise<Thread> {
    const thread = await this.thread(threadId)
    await this.require(actor, thread.space_id, thread.object_uri, 'comment')
    return this.deps.after.run(async (schedule) => {
      const at = this.now().toISOString()
      const closed = status === 'resolved'
      if (
        !(await this.deps.repos.threads.setThreadStatus(
          thread.space_id,
          thread.thread_id,
          status,
          actor.account_id,
          closed ? at : null,
        ))
      )
        throw new PlatformError('not_found')
      const changed: Thread = {
        ...thread,
        status,
        resolved_by: closed ? actor.account_id : null,
        resolved_at: closed ? at : null,
      }
      await this.deps.audit.record({
        actor,
        space_id: thread.space_id,
        action: closed ? 'thread.resolve' : 'thread.reopen',
        target_uri: thread.object_uri,
        before: JSON.stringify({ status: thread.status }),
        after: JSON.stringify({ status }),
      })
      schedule(() => this.tell(actor, changed, PLATFORM_EVENT.COMMENT_UPDATED, null, { status }))
      return changed
    })
  }

  async listThreads(
    actor: ActorContext,
    objectUri: string,
    status?: Thread['status'],
  ): Promise<Thread[]> {
    const spaceId = spaceIdOf(objectUri)
    // Whether the object is there is not said to an account that may not see it.
    if (!spaceId || !(await this.deps.access.can(actor, objectUri, 'view')))
      throw PlatformError.denied('view')
    return this.deps.repos.threads.listThreads(spaceId, objectUri, status)
  }

  async listComments(actor: ActorContext, threadId: string): Promise<CommentRecord[]> {
    const thread = await this.thread(threadId)
    await this.require(actor, thread.space_id, thread.object_uri, 'view')
    return this.deps.repos.threads.listComments(threadId)
  }

  private async thread(threadId: string): Promise<Thread> {
    const thread = await this.deps.repos.threads.getThread(threadId)
    if (!thread) throw new PlatformError('not_found')
    return thread
  }

  private async written(commentId: string): Promise<CommentRecord> {
    const comment = await this.deps.repos.threads.getComment(commentId)
    if (!comment) throw new PlatformError('not_found')
    return comment
  }

  /** The object has to be of the Space, and the account has to hold `level` on it. */
  private async require(
    actor: ActorContext,
    spaceId: string,
    objectUri: string,
    level: PermissionLevel,
  ): Promise<void> {
    if (spaceIdOf(objectUri) !== spaceId)
      throw PlatformError.invalid('object_uri', 'not_in_this_space')
    if (!(await this.deps.access.can(actor, objectUri, level))) throw PlatformError.denied(level)
  }

  /** Links the thread's object to every object of the Space the words name. A name that is no object of this Space is passed over. */
  private linkMentions(actor: ActorContext, thread: Thread, body: string): Promise<number> {
    return this.deps.references.index({
      space_id: thread.space_id,
      source_uri: thread.object_uri,
      text: body,
      relation: 'mentions',
      created_by: actor.account_id,
    })
  }

  /** Puts the comment in the inbox of each account it calls, when the account may see the object. */
  private async callMentioned(
    actor: ActorContext,
    thread: Thread,
    comment: CommentRecord,
    body: string,
  ): Promise<void> {
    const called = new Set<string>()
    for (const match of body.matchAll(HANDLE)) called.add(`${match[2]}@${match[3]}`)
    if (!called.size) return
    const accounts: AccountRecord[] = []
    for (const handle of called) {
      const at = handle.lastIndexOf('@')
      const account = await this.deps.repos.accounts.findAccountByHandle(
        handle.slice(0, at),
        handle.slice(at + 1),
      )
      // Whoever wrote the comment is not told of their own words.
      if (account && account.account_id !== actor.account_id) accounts.push(account)
    }
    const recipients: string[] = []
    for (const account of accounts)
      if (await this.deps.access.can(actorOf(account), thread.object_uri, 'view'))
        recipients.push(account.account_id)
    if (!recipients.length) return
    await this.deps.inbox.deliver({
      recipient_ids: recipients,
      event_type: PLATFORM_EVENT.OBJECT_MENTIONED,
      space_id: thread.space_id,
      source_domain: 'comment',
      object_uri: thread.object_uri,
      dedup_key: `${PLATFORM_EVENT.OBJECT_MENTIONED}:${comment.comment_id}`,
      title: (await this.deps.titleOf(thread.object_uri)) ?? thread.object_uri,
      summary: excerpt(body, body.search(HANDLE)),
      actor_id: actor.account_id,
      payload: { thread_id: thread.thread_id, comment_id: comment.comment_id },
    })
  }

  private async tell(
    actor: ActorContext,
    thread: Thread,
    eventType: string,
    commentId: string | null,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.deps.events.emit({
      event_type: eventType,
      actor,
      space_id: thread.space_id,
      object_uri: thread.object_uri,
      payload: { thread_id: thread.thread_id, comment_id: commentId, ...extra },
    })
  }
}

const checkedBody = (body: string): string => {
  if (typeof body !== 'string') throw PlatformError.invalid('body_md', 'not_text')
  const flat = body.trim()
  if (!flat.length) throw PlatformError.invalid('body_md', 'empty')
  if (flat.length > BODY_MAX) throw PlatformError.invalid('body_md', 'too_long')
  return flat
}

const shortKeys = (body: string): string[] => [
  ...new Set([...body.matchAll(SHORT_KEY)].map(([key]) => key)),
]

/**
 * The words around the place `at` in the body, or around its start when `at`
 * is less than zero.
 */
function excerpt(body: string, at: number): string {
  const from = Math.max(0, at - EXCERPT_AROUND)
  const to = Math.min(body.length, at < 0 ? EXCERPT_AROUND * 2 : at + EXCERPT_AROUND)
  return `${from > 0 ? '…' : ''}${body.slice(from, to).replaceAll(/\s+/gu, ' ')}${to < body.length ? '…' : ''}`
}
