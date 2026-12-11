/**
 * The kernel's own tables: the links between objects, comment threads, the
 * unified inbox, proposals, work runs and the audit log.
 *
 * Every one of them hangs by a Space's platform configuration and by an
 * account, so a row cannot name a Space or an account that is not there.
 */
import { PlatformError } from '../errors.js'
import { Queries, readers as r } from './queries.js'
import type { SqlDatabase } from './sql.js'
import { column as c, table, type Filters, type Row } from './table.js'

/** The relations one object may have to another. `blocks` and `blocked_by` name one relation from each side. */
export const LINK_RELATIONS = [
  'mentions',
  'blocks',
  'blocked_by',
  'implements',
  'fixes',
  'derived_from',
  'attached_to',
  'relates_to',
] as const
export type LinkRelation = (typeof LINK_RELATIONS)[number]

/** The relation seen from the other object, where there is one. */
export const MIRROR_RELATION: Partial<Record<LinkRelation, LinkRelation>> = {
  blocks: 'blocked_by',
  blocked_by: 'blocks',
  relates_to: 'relates_to',
}

export interface ObjectLink {
  link_id: string
  space_id: string
  /** A host-free canonical URI. */
  source_uri: string
  target_uri: string
  relation_type: LinkRelation
  context_snippet: string | null
  created_by: string
  created_at: string
}

export const OBJECT_LINKS = table(
  'object_links',
  [
    c.text('link_id'),
    c.text('space_id'),
    c.text('source_uri'),
    c.text('target_uri'),
    c.text('relation_type'),
    c.text('context_snippet'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['link_id'],
)

const linkRow = (link: ObjectLink): Row => ({
  link_id: link.link_id,
  space_id: link.space_id,
  source_uri: link.source_uri,
  target_uri: link.target_uri,
  relation_type: link.relation_type,
  context_snippet: link.context_snippet,
  created_by: link.created_by,
  created_at: link.created_at,
})
const linkOf = (row: Record<string, unknown>): ObjectLink => ({
  link_id: r.required(row.link_id)!,
  space_id: r.required(row.space_id)!,
  source_uri: r.required(row.source_uri)!,
  target_uri: r.required(row.target_uri)!,
  relation_type: r.required(row.relation_type) as LinkRelation,
  context_snippet: r.text(row.context_snippet),
  created_by: r.required(row.created_by)!,
  created_at: r.time(row.created_at)!,
})

export interface ObjectLinkStore {
  /** Records the link. Resolves `created: false` when the same link is already there. */
  put(link: ObjectLink): Promise<{ created: boolean; link_id: string }>
  /** The links that go out of an object. */
  listFrom(spaceId: string, sourceUri: string): Promise<ObjectLink[]>
  /** The links that lead to an object: its backlinks. */
  listTo(spaceId: string, targetUri: string): Promise<ObjectLink[]>
  delete(spaceId: string, linkId: string): Promise<boolean>
  /** Removes every link that goes out of an object or leads to it. */
  deleteObject(spaceId: string, uri: string): Promise<number>
}

export class SqlObjectLinkStore implements ObjectLinkStore {
  private readonly q: Queries
  constructor(db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async put(link: ObjectLink): Promise<{ created: boolean; link_id: string }> {
    const same = {
      space_id: link.space_id,
      source_uri: link.source_uri,
      target_uri: link.target_uri,
      relation_type: link.relation_type,
    }
    const changed = await this.q.write(
      OBJECT_LINKS.insertOrIgnoreOn(linkRow(link), Object.keys(same)),
    )
    if (changed > 0) return { created: true, link_id: link.link_id }
    const existing = await this.q.one(OBJECT_LINKS.selectByKey(same), linkOf)
    return { created: false, link_id: existing!.link_id }
  }

  listFrom(spaceId: string, sourceUri: string): Promise<ObjectLink[]> {
    return this.q.many(
      OBJECT_LINKS.select({ space_id: spaceId, source_uri: sourceUri }, LINK_ORDER),
      linkOf,
    )
  }

  listTo(spaceId: string, targetUri: string): Promise<ObjectLink[]> {
    return this.q.many(
      OBJECT_LINKS.select({ space_id: spaceId, target_uri: targetUri }, LINK_ORDER),
      linkOf,
    )
  }

  async delete(spaceId: string, linkId: string): Promise<boolean> {
    return (
      (await this.q.write(OBJECT_LINKS.deleteByKey({ space_id: spaceId, link_id: linkId }))) > 0
    )
  }

  async deleteObject(spaceId: string, uri: string): Promise<number> {
    return this.q.run(
      `DELETE FROM ${OBJECT_LINKS.name} WHERE "space_id" = ? AND ("source_uri" = ? OR "target_uri" = ?)`,
      [spaceId, uri, uri],
    )
  }
}

const LINK_ORDER = { order: '"created_at", "link_id"' }

export const THREAD_STATUSES = ['open', 'resolved'] as const
export type ThreadStatus = (typeof THREAD_STATUSES)[number]

/** Where a thread hangs on its object: a block, the words selected, and the CRDT positions that outlive edits. */
export interface ThreadAnchor {
  block_id: string | null
  quote_text: string | null
  yjs_rel_start_b64: string | null
  yjs_rel_end_b64: string | null
}

export interface Thread {
  thread_id: string
  space_id: string
  object_uri: string
  anchor: ThreadAnchor | null
  status: ThreadStatus
  resolved_by: string | null
  resolved_at: string | null
  created_by: string
  created_at: string
}

export interface CommentRecord {
  comment_id: string
  thread_id: string
  space_id: string
  author_id: string
  body_md: string
  /** The canonical URIs and `#KEY-108` short keys the body names. */
  mentions: string[]
  reactions: Record<string, string[]>
  edited_at: string | null
  deleted_at: string | null
  created_at: string
}

export const THREADS = table(
  'threads',
  [
    c.text('thread_id'),
    c.text('space_id'),
    c.text('object_uri'),
    c.json('anchor_json'),
    c.text('status'),
    c.text('resolved_by'),
    c.time('resolved_at'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['thread_id'],
)

export const COMMENTS = table(
  'comments',
  [
    c.text('comment_id'),
    c.text('thread_id'),
    c.text('space_id'),
    c.text('author_id'),
    c.text('body_md'),
    c.text('mentions_json'),
    c.text('reactions_json'),
    c.time('edited_at'),
    c.time('deleted_at'),
    c.time('created_at'),
  ],
  ['comment_id'],
)

const threadRow = (thread: Thread): Row => ({
  thread_id: thread.thread_id,
  space_id: thread.space_id,
  object_uri: thread.object_uri,
  anchor_json: thread.anchor === null ? null : JSON.stringify(thread.anchor),
  status: thread.status,
  resolved_by: thread.resolved_by,
  resolved_at: thread.resolved_at,
  created_by: thread.created_by,
  created_at: thread.created_at,
})
const threadOf = (row: Record<string, unknown>): Thread => ({
  thread_id: r.required(row.thread_id)!,
  space_id: r.required(row.space_id)!,
  object_uri: r.required(row.object_uri)!,
  anchor:
    row.anchor_json === null || row.anchor_json === undefined
      ? null
      : r.json<ThreadAnchor>(row.anchor_json),
  status: r.required(row.status) as ThreadStatus,
  resolved_by: r.text(row.resolved_by),
  resolved_at: r.time(row.resolved_at),
  created_by: r.required(row.created_by)!,
  created_at: r.time(row.created_at)!,
})
const commentRow = (comment: CommentRecord): Row => ({
  comment_id: comment.comment_id,
  thread_id: comment.thread_id,
  space_id: comment.space_id,
  author_id: comment.author_id,
  body_md: comment.body_md,
  mentions_json: JSON.stringify(comment.mentions),
  reactions_json: JSON.stringify(comment.reactions),
  edited_at: comment.edited_at,
  deleted_at: comment.deleted_at,
  created_at: comment.created_at,
})
const commentOf = (row: Record<string, unknown>): CommentRecord => ({
  comment_id: r.required(row.comment_id)!,
  thread_id: r.required(row.thread_id)!,
  space_id: r.required(row.space_id)!,
  author_id: r.required(row.author_id)!,
  body_md: r.required(row.body_md)!,
  mentions: r.strings(row.mentions_json),
  reactions: r.json(row.reactions_json),
  edited_at: r.time(row.edited_at),
  deleted_at: r.time(row.deleted_at),
  created_at: r.time(row.created_at)!,
})

export interface ThreadStore {
  putThread(thread: Thread): Promise<void>
  getThread(threadId: string): Promise<Thread | undefined>
  /** The threads on an object, open ones first among themselves, oldest first. */
  listThreads(spaceId: string, objectUri: string, status?: ThreadStatus): Promise<Thread[]>
  /** Closes or reopens a thread. Resolves whether the thread was there. */
  setThreadStatus(
    spaceId: string,
    threadId: string,
    status: ThreadStatus,
    by: string | null,
    at: string | null,
  ): Promise<boolean>
  putComment(comment: CommentRecord): Promise<void>
  getComment(commentId: string): Promise<CommentRecord | undefined>
  listComments(threadId: string): Promise<CommentRecord[]>
}

export class SqlThreadStore implements ThreadStore {
  private readonly q: Queries
  constructor(db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async putThread(thread: Thread): Promise<void> {
    await this.q.write(THREADS.upsert(threadRow(thread)))
  }

  getThread(threadId: string): Promise<Thread | undefined> {
    return this.q.one(THREADS.selectByKey({ thread_id: threadId }), threadOf)
  }

  listThreads(spaceId: string, objectUri: string, status?: ThreadStatus): Promise<Thread[]> {
    return this.q.many(
      THREADS.select(
        { space_id: spaceId, object_uri: objectUri, ...(status ? { status } : {}) },
        { order: '"created_at", "thread_id"' },
      ),
      threadOf,
    )
  }

  async setThreadStatus(
    spaceId: string,
    threadId: string,
    status: ThreadStatus,
    by: string | null,
    at: string | null,
  ): Promise<boolean> {
    const closed = status === 'resolved'
    return (
      (await this.q.write(
        THREADS.update(
          { status, resolved_by: closed ? by : null, resolved_at: closed ? at : null },
          { space_id: spaceId, thread_id: threadId },
        ),
      )) > 0
    )
  }

  async putComment(comment: CommentRecord): Promise<void> {
    await this.q.write(COMMENTS.upsert(commentRow(comment)))
  }

  getComment(commentId: string): Promise<CommentRecord | undefined> {
    return this.q.one(COMMENTS.selectByKey({ comment_id: commentId }), commentOf)
  }

  listComments(threadId: string): Promise<CommentRecord[]> {
    return this.q.many(
      COMMENTS.select({ thread_id: threadId }, { order: '"created_at", "comment_id"' }),
      commentOf,
    )
  }
}

export const INBOX_CATEGORIES = ['approval', 'assign_mention', 'invite_system'] as const
export type InboxCategory = (typeof INBOX_CATEGORIES)[number]

export interface InboxItem {
  inbox_id: string
  recipient_id: string
  /** `null` for a notice that belongs to the account and not to one Space. */
  space_id: string | null
  source_domain: string
  category: InboxCategory
  event_type: string
  object_uri: string
  /** What makes two notices the same notice to one recipient. */
  dedup_key: string
  title: string
  summary: string
  actor_id: string | null
  payload: Record<string, unknown>
  read_at: string | null
  archived_at: string | null
  created_at: string
}

export interface InboxFilter {
  recipient_id: string
  category?: InboxCategory
  /** Only what has not been read. */
  unread_only?: boolean
  /** Archived notices are left out unless this is `true`, which lists only those. */
  archived?: boolean
  /** List what comes before this notice. */
  before?: string
  limit?: number
}

export const INBOX_ITEMS = table(
  'inbox_items',
  [
    c.text('inbox_id'),
    c.text('recipient_id'),
    c.text('space_id'),
    c.text('source_domain'),
    c.text('category'),
    c.text('event_type'),
    c.text('object_uri'),
    c.text('dedup_key'),
    c.text('title'),
    c.text('summary'),
    c.text('actor_id'),
    c.text('payload_json'),
    c.time('read_at'),
    c.time('archived_at'),
    c.time('created_at'),
  ],
  ['inbox_id'],
)

const inboxRow = (item: InboxItem): Row => ({
  inbox_id: item.inbox_id,
  recipient_id: item.recipient_id,
  space_id: item.space_id,
  source_domain: item.source_domain,
  category: item.category,
  event_type: item.event_type,
  object_uri: item.object_uri,
  dedup_key: item.dedup_key,
  title: item.title,
  summary: item.summary,
  actor_id: item.actor_id,
  payload_json: JSON.stringify(item.payload),
  read_at: item.read_at,
  archived_at: item.archived_at,
  created_at: item.created_at,
})
const inboxOf = (row: Record<string, unknown>): InboxItem => ({
  inbox_id: r.required(row.inbox_id)!,
  recipient_id: r.required(row.recipient_id)!,
  space_id: r.text(row.space_id),
  source_domain: r.required(row.source_domain)!,
  category: r.required(row.category) as InboxCategory,
  event_type: r.required(row.event_type)!,
  object_uri: r.required(row.object_uri)!,
  dedup_key: r.required(row.dedup_key)!,
  title: r.required(row.title)!,
  summary: r.required(row.summary)!,
  actor_id: r.text(row.actor_id),
  payload: r.json(row.payload_json),
  read_at: r.time(row.read_at),
  archived_at: r.time(row.archived_at),
  created_at: r.time(row.created_at)!,
})

export interface InboxStore {
  /** Delivers a notice. Resolves `false` when the recipient already has one with its key. */
  put(item: InboxItem): Promise<boolean>
  get(inboxId: string): Promise<InboxItem | undefined>
  list(filter: InboxFilter): Promise<InboxItem[]>
  unreadCount(recipientId: string, category?: InboxCategory): Promise<number>
  /** Marks notices read, or every unread notice of the recipient when none is named. */
  markRead(
    recipientId: string,
    inboxIds: readonly string[] | undefined,
    at: string,
  ): Promise<number>
  markUnread(recipientId: string, inboxIds: readonly string[], at: null): Promise<number>
  archive(recipientId: string, inboxIds: readonly string[], at: string | null): Promise<number>
}

const INBOX_PAGE = 50

export class SqlInboxStore implements InboxStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async put(item: InboxItem): Promise<boolean> {
    return (
      (await this.q.write(
        INBOX_ITEMS.insertOrIgnoreOn(inboxRow(item), ['recipient_id', 'dedup_key']),
      )) > 0
    )
  }

  get(inboxId: string): Promise<InboxItem | undefined> {
    return this.q.one(INBOX_ITEMS.selectByKey({ inbox_id: inboxId }), inboxOf)
  }

  async list(filter: InboxFilter): Promise<InboxItem[]> {
    const where = this.where(filter)
    const params = [...where.params]
    let sql = `SELECT ${INBOX_ITEMS.list()} FROM ${INBOX_ITEMS.name} WHERE ${where.sql}`
    if (filter.before) {
      const edge = await this.q.row(
        `SELECT "created_at" FROM ${INBOX_ITEMS.name} WHERE "inbox_id" = ? AND "recipient_id" = ?`,
        [filter.before, filter.recipient_id],
        (row) => r.time(row.created_at)!,
      )
      // A cursor that names no notice of this recipient lists nothing after it.
      if (!edge) return []
      sql += ` AND ("created_at" < ? OR ("created_at" = ? AND "inbox_id" < ?))`
      params.push(edge, edge, filter.before)
    }
    sql += ` ORDER BY "created_at" DESC, "inbox_id" DESC LIMIT ?`
    params.push(filter.limit ?? INBOX_PAGE)
    return this.q.rows(sql, params, inboxOf)
  }

  async unreadCount(recipientId: string, category?: InboxCategory): Promise<number> {
    const where = this.where({
      recipient_id: recipientId,
      unread_only: true,
      ...(category ? { category } : {}),
    })
    const row = await this.db.get(
      `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM ${INBOX_ITEMS.name} WHERE ${where.sql}`,
      where.params,
    )
    return r.int(row?.n)
  }

  async markRead(
    recipientId: string,
    inboxIds: readonly string[] | undefined,
    at: string,
  ): Promise<number> {
    return this.q.write(
      INBOX_ITEMS.update(
        { read_at: at },
        { recipient_id: recipientId, read_at: null, ...(inboxIds ? { inbox_id: inboxIds } : {}) },
      ),
    )
  }

  async markUnread(recipientId: string, inboxIds: readonly string[], at: null): Promise<number> {
    return this.q.write(
      INBOX_ITEMS.update({ read_at: at }, { recipient_id: recipientId, inbox_id: inboxIds }),
    )
  }

  async archive(
    recipientId: string,
    inboxIds: readonly string[],
    at: string | null,
  ): Promise<number> {
    return this.q.write(
      INBOX_ITEMS.update({ archived_at: at }, { recipient_id: recipientId, inbox_id: inboxIds }),
    )
  }

  private where(filter: InboxFilter): { sql: string; params: (string | number | null)[] } {
    const clauses: string[] = ['"recipient_id" = ?']
    const params: (string | number | null)[] = [filter.recipient_id]
    if (filter.category) {
      clauses.push('"category" = ?')
      params.push(filter.category)
    }
    if (filter.unread_only) clauses.push('"read_at" IS NULL')
    clauses.push(filter.archived ? '"archived_at" IS NOT NULL' : '"archived_at" IS NULL')
    return { sql: clauses.join(' AND '), params }
  }
}

export const PROPOSAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'changes_requested',
  'withdrawn',
] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

/** One thing a proposal does when it is approved. `type` names the module that carries it out. */
export interface ProposalAction {
  type: string
  [field: string]: unknown
}

export interface Proposal {
  proposal_id: string
  space_id: string
  title: string
  summary: string
  proposer_id: string
  /** The object the proposal is about. */
  primary_uri: string
  actions: ProposalAction[]
  reviewer_ids: string[]
  status: ProposalStatus
  decided_by: string | null
  decision_note: string | null
  decided_at: string | null
  created_at: string
  updated_at: string
}

export const PROPOSALS = table(
  'proposals',
  [
    c.text('proposal_id'),
    c.text('space_id'),
    c.text('title'),
    c.text('summary'),
    c.text('proposer_id'),
    c.text('primary_uri'),
    c.text('actions_json'),
    c.text('reviewer_ids_json'),
    c.text('status'),
    c.text('decided_by'),
    c.text('decision_note'),
    c.time('decided_at'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['proposal_id'],
)

const proposalRow = (proposal: Proposal): Row => ({
  proposal_id: proposal.proposal_id,
  space_id: proposal.space_id,
  title: proposal.title,
  summary: proposal.summary,
  proposer_id: proposal.proposer_id,
  primary_uri: proposal.primary_uri,
  actions_json: JSON.stringify(proposal.actions),
  reviewer_ids_json: JSON.stringify(proposal.reviewer_ids),
  status: proposal.status,
  decided_by: proposal.decided_by,
  decision_note: proposal.decision_note,
  decided_at: proposal.decided_at,
  created_at: proposal.created_at,
  updated_at: proposal.updated_at,
})
const proposalOf = (row: Record<string, unknown>): Proposal => ({
  proposal_id: r.required(row.proposal_id)!,
  space_id: r.required(row.space_id)!,
  title: r.required(row.title)!,
  summary: r.required(row.summary)!,
  proposer_id: r.required(row.proposer_id)!,
  primary_uri: r.required(row.primary_uri)!,
  actions: r.json(row.actions_json),
  reviewer_ids: r.strings(row.reviewer_ids_json),
  status: r.required(row.status) as ProposalStatus,
  decided_by: r.text(row.decided_by),
  decision_note: r.text(row.decision_note),
  decided_at: r.time(row.decided_at),
  created_at: r.time(row.created_at)!,
  updated_at: r.time(row.updated_at)!,
})

export interface ProposalFilter {
  status?: ProposalStatus
  /** The proposals about one object. */
  target_uri?: string
  /** The proposals waiting on one reviewer. */
  reviewer_id?: string
}

export interface ProposalStore {
  put(proposal: Proposal): Promise<void>
  get(proposalId: string): Promise<Proposal | undefined>
  list(spaceId: string, filter?: ProposalFilter): Promise<Proposal[]>
  /** Decides a proposal that is still pending. Resolves `false` when it no longer is. */
  decide(
    proposalId: string,
    decision: Exclude<ProposalStatus, 'pending'>,
    by: string,
    note: string | null,
    at: string,
  ): Promise<boolean>
}

/** Who is to decide a proposal, one row each. It is asked exactly, and never by matching text. */
export const PROPOSAL_REVIEWERS = table(
  'proposal_reviewers',
  [c.text('proposal_id'), c.text('reviewer_id')],
  ['proposal_id', 'reviewer_id'],
)

export class SqlProposalStore implements ProposalStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async put(proposal: Proposal): Promise<void> {
    await this.db.transaction(async () => {
      await this.q.write(PROPOSALS.upsert(proposalRow(proposal)))
      await this.q.write(PROPOSAL_REVIEWERS.delete({ proposal_id: proposal.proposal_id }))
      for (const reviewer_id of proposal.reviewer_ids)
        await this.q.write(
          PROPOSAL_REVIEWERS.insertOrIgnore({ proposal_id: proposal.proposal_id, reviewer_id }),
        )
    })
  }

  get(proposalId: string): Promise<Proposal | undefined> {
    return this.q.one(PROPOSALS.selectByKey({ proposal_id: proposalId }), proposalOf)
  }

  async list(spaceId: string, filter: ProposalFilter = {}): Promise<Proposal[]> {
    const params: (string | number | null)[] = [spaceId]
    const clauses = ['"space_id" = ?']
    if (filter.status) {
      clauses.push('"status" = ?')
      params.push(filter.status)
    }
    if (filter.target_uri) {
      clauses.push('"primary_uri" = ?')
      params.push(filter.target_uri)
    }
    if (filter.reviewer_id) {
      clauses.push(
        `"proposal_id" IN (SELECT "proposal_id" FROM ${PROPOSAL_REVIEWERS.name} WHERE "reviewer_id" = ?)`,
      )
      params.push(filter.reviewer_id)
    }
    return this.q.rows(
      `SELECT ${PROPOSALS.list()} FROM ${PROPOSALS.name} WHERE ${clauses.join(' AND ')} ORDER BY "created_at", "proposal_id"`,
      params,
      proposalOf,
    )
  }

  async decide(
    proposalId: string,
    decision: Exclude<ProposalStatus, 'pending'>,
    by: string,
    note: string | null,
    at: string,
  ): Promise<boolean> {
    return (
      (await this.q.write(
        PROPOSALS.update(
          { status: decision, decided_by: by, decision_note: note, decided_at: at, updated_at: at },
          { proposal_id: proposalId, status: 'pending' },
        ),
      )) > 0
    )
  }
}

export const WORK_RUN_STATUSES = [
  'queued',
  'in_progress',
  'waiting_approval',
  'completed',
  'failed',
] as const
export type WorkRunStatus = (typeof WORK_RUN_STATUSES)[number]
export const WORK_STEP_STATUSES = ['pending', 'running', 'completed', 'failed'] as const
export type WorkStepStatus = (typeof WORK_STEP_STATUSES)[number]

/** A piece of work carried out on a target, by a person or by a CoWorker in the same shape. */
export interface WorkRun {
  run_id: string
  space_id: string
  target_uri: string
  actor_id: string
  title: string
  status: WorkRunStatus
  /** A stage in the collaborators' own words, such as 「定位根因」. */
  phase_label: string | null
  summary: string
  external_session_ref: string | null
  artifacts: unknown[]
  started_at: string
  finished_at: string | null
  updated_at: string
}

export interface WorkRunStep {
  step_id: string
  run_id: string
  seq: number
  label: string
  status: WorkStepStatus
  detail: string | null
  actor_id: string | null
  timestamp: string
}

export const WORK_RUNS = table(
  'work_runs',
  [
    c.text('run_id'),
    c.text('space_id'),
    c.text('target_uri'),
    c.text('actor_id'),
    c.text('title'),
    c.text('status'),
    c.text('phase_label'),
    c.text('summary'),
    c.text('external_session_ref'),
    c.text('artifacts_json'),
    c.time('started_at'),
    c.time('finished_at'),
    c.time('updated_at'),
  ],
  ['run_id'],
)

export const WORK_RUN_STEPS = table(
  'work_run_steps',
  [
    c.text('step_id'),
    c.text('run_id'),
    c.integer('seq'),
    c.text('label'),
    c.text('status'),
    c.text('detail'),
    c.text('actor_id'),
    c.time('timestamp'),
  ],
  ['step_id'],
)

const runRow = (run: WorkRun): Row => ({
  run_id: run.run_id,
  space_id: run.space_id,
  target_uri: run.target_uri,
  actor_id: run.actor_id,
  title: run.title,
  status: run.status,
  phase_label: run.phase_label,
  summary: run.summary,
  external_session_ref: run.external_session_ref,
  artifacts_json: JSON.stringify(run.artifacts),
  started_at: run.started_at,
  finished_at: run.finished_at,
  updated_at: run.updated_at,
})
const runOf = (row: Record<string, unknown>): WorkRun => ({
  run_id: r.required(row.run_id)!,
  space_id: r.required(row.space_id)!,
  target_uri: r.required(row.target_uri)!,
  actor_id: r.required(row.actor_id)!,
  title: r.required(row.title)!,
  status: r.required(row.status) as WorkRunStatus,
  phase_label: r.text(row.phase_label),
  summary: r.required(row.summary)!,
  external_session_ref: r.text(row.external_session_ref),
  artifacts: r.json(row.artifacts_json),
  started_at: r.time(row.started_at)!,
  finished_at: r.time(row.finished_at),
  updated_at: r.time(row.updated_at)!,
})
const stepRow = (step: WorkRunStep): Row => ({
  step_id: step.step_id,
  run_id: step.run_id,
  seq: step.seq,
  label: step.label,
  status: step.status,
  detail: step.detail,
  actor_id: step.actor_id,
  timestamp: step.timestamp,
})
const stepOf = (row: Record<string, unknown>): WorkRunStep => ({
  step_id: r.required(row.step_id)!,
  run_id: r.required(row.run_id)!,
  seq: r.int(row.seq),
  label: r.required(row.label)!,
  status: r.required(row.status) as WorkStepStatus,
  detail: r.text(row.detail),
  actor_id: r.text(row.actor_id),
  timestamp: r.time(row.timestamp)!,
})

export interface WorkRunStore {
  putRun(run: WorkRun): Promise<void>
  getRun(runId: string): Promise<WorkRun | undefined>
  /** The runs on a target, oldest first. */
  listRuns(spaceId: string, targetUri: string): Promise<WorkRun[]>
  /** Records a step. A run has one step at each `seq`: a second one there is the platform's error. */
  putStep(step: WorkRunStep): Promise<void>
  getStep(stepId: string): Promise<WorkRunStep | undefined>
  listSteps(runId: string): Promise<WorkRunStep[]>
  setStepStatus(
    stepId: string,
    status: WorkStepStatus,
    detail: string | null,
    timestamp: string,
  ): Promise<boolean>
}

export class SqlWorkRunStore implements WorkRunStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async putRun(run: WorkRun): Promise<void> {
    await this.q.write(WORK_RUNS.upsert(runRow(run)))
  }

  getRun(runId: string): Promise<WorkRun | undefined> {
    return this.q.one(WORK_RUNS.selectByKey({ run_id: runId }), runOf)
  }

  listRuns(spaceId: string, targetUri: string): Promise<WorkRun[]> {
    return this.q.many(
      WORK_RUNS.select(
        { space_id: spaceId, target_uri: targetUri },
        { order: '"started_at", "run_id"' },
      ),
      runOf,
    )
  }

  async putStep(step: WorkRunStep): Promise<void> {
    const statement = WORK_RUN_STEPS.upsert(stepRow(step))
    try {
      await this.q.write(statement)
    } catch (thrown) {
      if (!this.db.isUniqueViolation(thrown)) throw thrown
      throw PlatformError.invalid('seq', 'work_run_step_seq_taken')
    }
  }

  getStep(stepId: string): Promise<WorkRunStep | undefined> {
    return this.q.one(WORK_RUN_STEPS.selectByKey({ step_id: stepId }), stepOf)
  }

  listSteps(runId: string): Promise<WorkRunStep[]> {
    return this.q.many(WORK_RUN_STEPS.select({ run_id: runId }, { order: '"seq"' }), stepOf)
  }

  async setStepStatus(
    stepId: string,
    status: WorkStepStatus,
    detail: string | null,
    timestamp: string,
  ): Promise<boolean> {
    return (
      (await this.q.write(
        WORK_RUN_STEPS.update({ status, detail, timestamp }, { step_id: stepId }),
      )) > 0
    )
  }
}

/** One line of what was done, by whom and to what. It is written and never changed. */
export interface AuditEntry {
  audit_id: string
  space_id: string
  actor_id: string
  actor_kind: 'human' | 'agent'
  action: string
  target_uri: string
  before_summary: string | null
  after_summary: string | null
  proposal_id: string | null
  created_at: string
}

export const AUDIT_LOGS = table(
  'audit_logs',
  [
    c.text('audit_id'),
    c.text('space_id'),
    c.text('actor_id'),
    c.text('actor_kind'),
    c.text('action'),
    c.text('target_uri'),
    c.text('before_summary'),
    c.text('after_summary'),
    c.text('proposal_id'),
    c.time('created_at'),
  ],
  ['audit_id'],
)

export interface AuditFilter {
  target_uri?: string
  actor_id?: string
  /** Only what one decision did, and the decision itself. */
  proposal_id?: string
  limit?: number
}

/** The audit log is append-only: nothing here changes or removes an entry. */
export interface AuditStore {
  append(entry: AuditEntry): Promise<void>
  /** The entries of a Space, newest first. */
  list(spaceId: string, filter?: AuditFilter): Promise<AuditEntry[]>
}

const auditOf = (row: Record<string, unknown>): AuditEntry => ({
  audit_id: r.required(row.audit_id)!,
  space_id: r.required(row.space_id)!,
  actor_id: r.required(row.actor_id)!,
  actor_kind: r.required(row.actor_kind) as AuditEntry['actor_kind'],
  action: r.required(row.action)!,
  target_uri: r.required(row.target_uri)!,
  before_summary: r.text(row.before_summary),
  after_summary: r.text(row.after_summary),
  proposal_id: r.text(row.proposal_id),
  created_at: r.time(row.created_at)!,
})

export class SqlAuditStore implements AuditStore {
  private readonly q: Queries
  constructor(db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async append(entry: AuditEntry): Promise<void> {
    await this.q.write(
      AUDIT_LOGS.insertOrIgnore({
        audit_id: entry.audit_id,
        space_id: entry.space_id,
        actor_id: entry.actor_id,
        actor_kind: entry.actor_kind,
        action: entry.action,
        target_uri: entry.target_uri,
        before_summary: entry.before_summary,
        after_summary: entry.after_summary,
        proposal_id: entry.proposal_id,
        created_at: entry.created_at,
      }),
    )
  }

  async list(spaceId: string, filter: AuditFilter = {}): Promise<AuditEntry[]> {
    const where: Filters = { space_id: spaceId }
    if (filter.target_uri) where.target_uri = filter.target_uri
    if (filter.actor_id) where.actor_id = filter.actor_id
    if (filter.proposal_id) where.proposal_id = filter.proposal_id
    const statement = AUDIT_LOGS.select(where, {
      order: '"created_at" DESC, "audit_id" DESC',
      ...(filter.limit ? { limit: filter.limit } : {}),
    })
    return this.q.many(statement, auditOf)
  }
}
