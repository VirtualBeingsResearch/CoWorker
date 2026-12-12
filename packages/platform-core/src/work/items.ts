/**
 * Work items: what there is to do, in a project, and everything that hangs on
 * one.
 *
 * An item is a row of fields and a body. The body is a document of the `doc`
 * module's own — the same editor, the same blocks, the same revision
 * suggestions — and is not in the library's tree: it is reached through the
 * item. Whoever may do something in the project may do it to the bodies of
 * the project's items, and a grant on an item reaches its body.
 *
 * An item is in one state of its project's workflow at a time, and in that
 * state's column of the board it has a place, a `sort_rank`, that is text
 * compared as bytes on both databases. An item that is moved takes a rank
 * between its new neighbours. When there is no rank left between two
 * neighbours the whole column is numbered again, in the same transaction as
 * the move.
 *
 * A state a workflow does not lead to is refused. An item that is moved on
 * while something still blocks it is moved all the same, and the open
 * blockers are named in the answer: it is for the collaborators to decide
 * whether that was meant, not for the platform to stop them.
 */
import { accountHandle, type ActorContext } from '../account.js'
import { KeyedMutex } from '../collab/mutex.js'
import type { DocService, DocumentHome } from '../collab/service.js'
import type { ScheduleEffect } from '../kernel/afterCommit.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import { newExtLinkId, newWorkItemId } from '../ids.js'
import type { GraphEdge } from '../kernel/graph.js'
import type {
  CanonicalProjection,
  ObjectCardStatus,
  ObjectCardSummary,
  PlatformModuleContext,
  ProjectionOptions,
} from '../kernel/modules.js'
import { paginate } from '../kernel/modules.js'
import type { PermissionLevel } from '../permission/model.js'
import {
  EXTERNAL_LINK_KINDS,
  EXTERNAL_LINK_PROVIDERS,
  type ExternalLinkRecord,
} from '../storage/drive.js'
import type { Proposal } from '../storage/kernel.js'
import {
  CLOSED_CATEGORIES,
  PRIORITIES,
  WORK_TYPES,
  type ProjectCycle,
  type ProjectRecord,
  type StatusCategory,
  type WorkItemRecord,
  type WorkPriority,
  type WorkflowState,
  type WorkType,
} from '../storage/work.js'
import { searchTokens } from '../tokenizer.js'
import { objectUri, parseObjectUri, projectUri, withoutRoutingHint } from '../uri.js'
import { rankBetween, spreadRanks } from './rank.js'
import {
  WorkAccess,
  blankable,
  bodyUri,
  itemUri,
  needed,
  oneOf,
  optional,
  recordOf,
  text,
  time,
} from './shared.js'

const TITLE_MAX = 500
const MARKDOWN_MAX = 1 << 20
const URL_MAX = 2000
const REF_MAX = 200
const LIST_MAX = 500
/** A rank longer than this is not made: the column is numbered again instead. */
const RANK_MAX = 9
const SUMMARY_MAX = 200

/** Where a moved item goes in the order of what it is read with. */
export type IncludeSection = NonNullable<ProjectionOptions['include']>[number]

/** An external link before it is written: what it says, without saying yet which object it hangs by. */
export type ExternalLinkInput = Omit<
  ExternalLinkRecord,
  'ext_link_id' | 'space_id' | 'object_uri' | 'created_at' | 'updated_at'
>

export interface CreateItemInput {
  project_id: string
  type?: unknown
  title: unknown
  markdown?: unknown
  priority?: unknown
  assignee_ids?: unknown
  cycle_id?: unknown
  parent_item_id?: unknown
  tag_ids?: unknown
  custom_fields?: unknown
  due_at?: unknown
  /** The object of this Space the item was made from, such as the message that asked for it. */
  source_uri?: unknown
}

export interface UpdateItemInput {
  type?: unknown
  title?: unknown
  priority?: unknown
  assignee_ids?: unknown
  cycle_id?: unknown
  parent_item_id?: unknown
  tag_ids?: unknown
  custom_fields?: unknown
  due_at?: unknown
  /** The version the caller read. An item that moved on since is not changed. */
  expected_version?: unknown
}

export interface MoveItemInput {
  /** The column the item goes to, when it changes column. */
  status?: unknown
  /** The item this one is put before. Left out, or `null`: the item goes last. */
  before_item_id?: unknown
  expected_version?: unknown
  /** A move the workflow does not allow, by whoever administers the project. */
  force?: unknown
}

export interface AddExternalLinkInput {
  item_id: string
  provider?: unknown
  kind?: unknown
  external_ref: unknown
  title?: unknown
  url: unknown
  status?: unknown
  meta?: unknown
}

/** What an item's state was changed to, and what still stands in its way. */
export interface TransitionResult {
  item: WorkItemRecord
  /** The items that block this one and are not done or canceled. */
  blocked_by_open: string[]
}

export interface ItemLinks {
  /** The references between this item and other objects, each to an object the account may see. */
  edges: GraphEdge[]
  external: ExternalLinkRecord[]
}

const TONE: Record<StatusCategory, ObjectCardStatus['tone']> = {
  backlog: 'neutral',
  todo: 'info',
  in_progress: 'info',
  in_review: 'warning',
  done: 'success',
  canceled: 'neutral',
}

const sameList = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((id, at) => id === right[at])

const conflict = (version: number): PlatformError =>
  new PlatformError('block_or_version_conflict', { details: { version } })

/**
 * The rank of an item put at `at` among the ranks of its column, in order.
 * With `ranks`, the column had no room there, or its ranks had grown long:
 * every rank is then made anew, with the new item's among them.
 */
export function placement(
  column: readonly string[],
  at: number,
): { rank: string; ranks: string[] | null } {
  const rank = rankBetween(
    at === 0 ? null : column[at - 1]!,
    at === column.length ? null : column[at]!,
  )
  if (rank !== null && rank.length <= RANK_MAX) return { rank, ranks: null }
  const ranks = spreadRanks(column.length + 1)
  return { rank: ranks[at]!, ranks }
}

export class WorkItems {
  readonly access: WorkAccess
  private readonly moves = new KeyedMutex()
  private readonly now: () => Date

  constructor(
    private readonly ctx: PlatformModuleContext,
    private readonly docs: DocService,
    now?: () => Date,
  ) {
    this.access = new WorkAccess(ctx)
    this.now = now ?? ctx.now
  }

  /** Tells the document service where the body of a work item hangs. */
  mount(): void {
    this.docs.home('work_item_body', (record) => this.home(record))
  }

  /**
   * Where the body of a work item hangs: by the rule of the item's project,
   * with the item in front of it so that a grant on the item reaches the body.
   * A document of the kind that is nobody's body is nobody's to see.
   */
  async home(record: { space_id: string; doc_id: string }): Promise<DocumentHome | null> {
    const item = await this.ctx.repos.works.byBodyDoc(record.doc_id)
    if (!item || item.space_id !== record.space_id) return null
    const project = await this.ctx.repos.projects.getProject(item.project_id)
    if (!project || project.space_id !== item.space_id) return null
    return { container: this.containerOf(project), within: [itemUri(item)] }
  }

  private containerOf(project: ProjectRecord) {
    return {
      uri: projectUri(project.space_id, project.project_id),
      access_tags: project.access_tags,
      tag_match_mode: project.tag_match_mode,
      default_member_permission: project.default_member_permission,
      tag_permissions: project.tag_permissions,
    }
  }

  /** Says what the body of an item says now, so that the item is found by it. */
  async reindex(docId: string): Promise<boolean> {
    const item = await this.ctx.repos.works.byBodyDoc(docId)
    const body = await this.docs.get(docId)
    if (!item || !body) return false
    await this.ctx.repos.works.setSearchTokens(
      item.item_id,
      searchTokens(`${item.item_key} ${item.title}\n${body.plain_text_cache}`),
    )
    return true
  }

  // ---- Making and changing -----------------------------------------------

  /** Makes a work item, with the document that is its body. Whoever may edit in the project may. */
  async create(actor: ActorContext, input: CreateItemInput): Promise<WorkItemRecord> {
    const project = await this.projectOf(text(input.project_id, 'project_id', 64))
    await this.access.need(actor, project, 'edit')
    const space = await this.access.space(project.space_id)
    const type = oneOf(input.type, WORK_TYPES, 'type', 'task')
    const title = needed(input.title, 'title', TITLE_MAX)
    const priority = oneOf(input.priority, PRIORITIES, 'priority', 'p2')
    const assignee_ids = await this.access.assignees(space, input.assignee_ids)
    const cycle = input.cycle_id
      ? await this.cycle(project, text(input.cycle_id, 'cycle_id', 64))
      : null
    const parent = input.parent_item_id
      ? await this.access.item(project.space_id, text(input.parent_item_id, 'parent_item_id', 64))
      : null
    if (parent && parent.project_id !== project.project_id)
      throw PlatformError.invalid('parent_item_id', 'not_in_this_project')
    const tag_ids = this.access.tags(space, input.tag_ids, 'tag_ids')
    const custom_fields = recordOf(input.custom_fields, 'custom_fields')
    const due_at = time(input.due_at, 'due_at')
    const source_uri = optional(input.source_uri, 'source_uri', 256)
    const markdown =
      input.markdown === undefined || input.markdown === null
        ? ''
        : text(input.markdown, 'markdown', MARKDOWN_MAX)
    const initial = this.stateOf(project, project.workflow.initial)
    const at = this.now().toISOString()
    return this.ctx.after.run(async (schedule) => {
      // The number is the project's to give, and is never given twice.
      const number = await this.ctx.repos.projects.takeItemNumber(project.project_id)
      const body = await this.docs.createOwned(actor, {
        space_id: project.space_id,
        kind: 'work_item_body',
        title,
        markdown,
      })
      const item_key = `${project.project_key}-${number}`
      const column = await this.column(project, initial.id)
      const placed = placement(
        column.map(({ sort_rank }) => sort_rank),
        column.length,
      )
      const item: WorkItemRecord = {
        item_id: newWorkItemId(),
        space_id: project.space_id,
        project_id: project.project_id,
        item_key,
        type,
        title,
        description_doc_id: body.doc_id,
        status: initial.id,
        status_category: initial.category,
        priority,
        reporter_id: actor.account_id,
        assignee_ids,
        cycle_id: cycle ? cycle.cycle_id : null,
        parent_item_id: parent ? parent.item_id : null,
        tag_ids,
        custom_fields,
        search_tokens: searchTokens(`${item_key} ${title}\n${body.plain_text_cache}`),
        sort_rank: placed.rank,
        due_at,
        archived_at: null,
        version: 1,
        created_at: at,
        updated_at: at,
      }
      await this.ctx.repos.works.putItem(item)
      if (placed.ranks) await this.renumber(column, placed.ranks, column.length)
      // What the item was made from, and what its words name, are linked to it.
      const by = {
        space_id: item.space_id,
        source_uri: itemUri(item),
        created_by: actor.account_id,
      }
      if (source_uri)
        await this.ctx.references.index({ ...by, text: source_uri, relation: 'derived_from' })
      await this.ctx.references.index({
        ...by,
        text: `${title}\n${body.plain_text_cache}`,
        relation: 'mentions',
      })
      await this.ctx.audit.record({
        actor,
        space_id: item.space_id,
        action: 'work.create',
        target_uri: itemUri(item),
        after: JSON.stringify({ item_key, type, status: item.status, priority }),
      })
      await this.tellAssigned(actor, item, assignee_ids)
      schedule(() => this.tell(actor, item, { created: true }))
      return item
    })
  }

  /** Changes the fields of an item. Its body is changed through the document that is its body. */
  async update(
    actor: ActorContext,
    itemId: string,
    patch: UpdateItemInput,
  ): Promise<WorkItemRecord> {
    const item = await this.item(itemId)
    await this.access.needWith(actor, item, 'edit')
    this.checkVersion(item, patch.expected_version)
    const project = await this.access.projectOfItem(item)
    const space = await this.access.space(item.space_id)
    const fields: Partial<
      Pick<
        WorkItemRecord,
        | 'type'
        | 'title'
        | 'priority'
        | 'assignee_ids'
        | 'cycle_id'
        | 'parent_item_id'
        | 'tag_ids'
        | 'custom_fields'
        | 'due_at'
      >
    > = {}
    if (patch.type !== undefined) {
      const type = oneOf(patch.type, WORK_TYPES, 'type', 'task')
      if (type !== item.type) fields.type = type
    }
    if (patch.title !== undefined) {
      const title = needed(patch.title, 'title', TITLE_MAX)
      if (title !== item.title) fields.title = title
    }
    if (patch.priority !== undefined) {
      const priority = oneOf(patch.priority, PRIORITIES, 'priority', 'p2')
      if (priority !== item.priority) fields.priority = priority
    }
    if (patch.assignee_ids !== undefined) {
      const ids = await this.access.assignees(space, patch.assignee_ids)
      if (!sameList(ids, item.assignee_ids)) fields.assignee_ids = ids
    }
    if (patch.cycle_id !== undefined) {
      const cycle =
        patch.cycle_id === null
          ? null
          : await this.cycle(project, text(patch.cycle_id, 'cycle_id', 64))
      if ((cycle ? cycle.cycle_id : null) !== item.cycle_id)
        fields.cycle_id = cycle ? cycle.cycle_id : null
    }
    if (patch.parent_item_id !== undefined) {
      const parent =
        patch.parent_item_id === null
          ? null
          : await this.access.item(item.space_id, text(patch.parent_item_id, 'parent_item_id', 64))
      // An item is not put under itself, and not under an item of another project.
      if (parent && (parent.item_id === item.item_id || parent.project_id !== item.project_id))
        throw PlatformError.invalid('parent_item_id', 'not_under_this_one')
      if ((parent ? parent.item_id : null) !== item.parent_item_id)
        fields.parent_item_id = parent ? parent.item_id : null
    }
    if (patch.tag_ids !== undefined) {
      const tags = this.access.tags(space, patch.tag_ids, 'tag_ids')
      if (!sameList(tags, item.tag_ids)) fields.tag_ids = tags
    }
    if (patch.custom_fields !== undefined) {
      const custom = recordOf(patch.custom_fields, 'custom_fields')
      if (JSON.stringify(custom) !== JSON.stringify(item.custom_fields))
        fields.custom_fields = custom
    }
    if (patch.due_at !== undefined) {
      const due = time(patch.due_at, 'due_at')
      if (due !== item.due_at) fields.due_at = due
    }
    // Nothing was asked for that is not already so. Nothing is written, and the version stays.
    if (!Object.keys(fields).length) return item
    return this.ctx.after.run(async (schedule) => {
      const at = this.now().toISOString()
      if (!(await this.ctx.repos.works.setItemFields(item.item_id, item.version, fields, at)))
        throw conflict(item.version)
      const body = await this.docs.get(item.description_doc_id)
      if (fields.title && body) {
        // The body is called what the item is called, and the item is found by what its body says.
        await this.ctx.repos.docs.setDocumentTitle(body.doc_id, fields.title, actor.account_id, at)
        await this.ctx.repos.works.setSearchTokens(
          item.item_id,
          searchTokens(`${item.item_key} ${fields.title}\n${body.plain_text_cache}`),
        )
      }
      const changed: WorkItemRecord = {
        ...item,
        ...fields,
        version: item.version + 1,
        updated_at: at,
      }
      const names = Object.keys(fields)
      await this.ctx.audit.record({
        actor,
        space_id: item.space_id,
        action: 'work.update',
        target_uri: itemUri(item),
        before: JSON.stringify(
          Object.fromEntries(names.map((name) => [name, item[name as keyof WorkItemRecord]])),
        ),
        after: JSON.stringify(
          Object.fromEntries(names.map((name) => [name, changed[name as keyof WorkItemRecord]])),
        ),
      })
      // Whoever was given the item now is told of it. Whoever had it already is not told again.
      if (fields.assignee_ids)
        await this.tellAssigned(
          actor,
          changed,
          fields.assignee_ids.filter((id) => !item.assignee_ids.includes(id)),
        )
      schedule(() => this.tell(actor, changed, { changed: names }))
      return changed
    })
  }

  /**
   * Moves an item to another state of its project's workflow. The workflow
   * has to lead there, unless whoever administers the project insists.
   */
  async transition(
    actor: ActorContext,
    itemId: string,
    status: unknown,
    options: { expected_version?: unknown; force?: unknown; proposal?: Proposal } = {},
  ): Promise<TransitionResult> {
    const item = await this.item(itemId)
    await this.access.needWith(actor, item, options.proposal ? 'approve' : 'edit')
    this.checkVersion(item, options.expected_version)
    const project = await this.access.projectOfItem(item)
    const state = this.stateOf(project, status)
    const blocked_by_open = await this.blockedBy(item)
    // The item is already in that state. Nothing is written.
    if (state.id === item.status) return { item, blocked_by_open }
    await this.mayMoveTo(actor, project, item, state, options.force, options.proposal !== undefined)
    return this.ctx.after.run(async (schedule) => {
      const column = await this.column(project, state.id, item.item_id)
      const placed = placement(
        column.map(({ sort_rank }) => sort_rank),
        column.length,
      )
      const at = this.now().toISOString()
      const moved = await this.ctx.repos.works.setItemFields(
        item.item_id,
        item.version,
        { status: state.id, status_category: state.category, sort_rank: placed.rank },
        at,
      )
      if (!moved) throw conflict(item.version)
      if (placed.ranks) await this.renumber(column, placed.ranks, column.length)
      const changed: WorkItemRecord = {
        ...item,
        status: state.id,
        status_category: state.category,
        sort_rank: placed.rank,
        version: item.version + 1,
        updated_at: at,
      }
      await this.ctx.audit.record({
        actor,
        space_id: item.space_id,
        action: 'work.transition',
        target_uri: itemUri(item),
        before: JSON.stringify({ status: item.status }),
        after: JSON.stringify({ status: state.id }),
        proposal_id: options.proposal?.proposal_id,
      })
      schedule(() => this.tell(actor, changed, { from: item.status, blocked_by_open }))
      return { item: changed, blocked_by_open }
    })
  }

  /** Holds the item's turn for `work`, so that a decision's move does not interleave with another. */
  oneAtATime<T>(itemId: string, work: () => Promise<T>): Promise<T> {
    return this.moves.hold(`item\n${itemId}`, work)
  }

  /** Takes an item to a place in its column, or to a place in another column. */
  async move(actor: ActorContext, itemId: string, input: MoveItemInput): Promise<WorkItemRecord> {
    const item = await this.item(itemId)
    await this.access.needWith(actor, item, 'edit')
    this.checkVersion(item, input.expected_version)
    const project = await this.access.projectOfItem(item)
    const state = this.stateOf(project, input.status === undefined ? item.status : input.status)
    const crossing = state.id !== item.status
    if (crossing) await this.mayMoveTo(actor, project, item, state, input.force, false)
    const before =
      input.before_item_id === undefined || input.before_item_id === null
        ? null
        : text(input.before_item_id, 'before_item_id', 64)
    // One move at a time in a project: two that were placed in the same gap would take the same rank.
    return this.moves.hold(`board\n${item.project_id}`, () =>
      this.ctx.after.run(async (schedule) => {
        const column = await this.column(project, state.id, item.item_id)
        const at =
          before === null ? column.length : column.findIndex(({ item_id }) => item_id === before)
        if (at < 0)
          throw new PlatformError('block_or_version_conflict', {
            details: { item_id: before, reason: 'not_in_this_column' },
          })
        const placed = placement(
          column.map(({ sort_rank }) => sort_rank),
          at,
        )
        const stamp = this.now().toISOString()
        const moved = await this.ctx.repos.works.setItemFields(
          item.item_id,
          item.version,
          {
            sort_rank: placed.rank,
            ...(crossing ? { status: state.id, status_category: state.category } : {}),
          },
          stamp,
        )
        if (!moved) throw conflict(item.version)
        if (placed.ranks) await this.renumber(column, placed.ranks, at)
        const changed: WorkItemRecord = {
          ...item,
          status: state.id,
          status_category: state.category,
          sort_rank: placed.rank,
          version: item.version + 1,
          updated_at: stamp,
        }
        await this.ctx.audit.record({
          actor,
          space_id: item.space_id,
          action: 'work.move',
          target_uri: itemUri(item),
          before: JSON.stringify({ status: item.status, sort_rank: item.sort_rank }),
          after: JSON.stringify({ status: state.id, sort_rank: placed.rank, before }),
        })
        schedule(() => this.tell(actor, changed, { moved: true, from: item.status }))
        return changed
      }),
    )
  }

  /** Takes an item out of the way, or brings it back. An archived item is read, and is changed only by a Space admin. */
  async archive(actor: ActorContext, itemId: string, archived: boolean): Promise<WorkItemRecord> {
    const item = await this.item(itemId)
    await this.access.needWith(actor, item, 'edit')
    if (!!item.archived_at === archived) return item
    const at = this.now().toISOString()
    return this.ctx.after.run(async (schedule) => {
      if (
        !(await this.ctx.repos.works.setItemFields(
          item.item_id,
          item.version,
          { archived_at: archived ? at : null },
          at,
        ))
      )
        throw conflict(item.version)
      const changed: WorkItemRecord = {
        ...item,
        archived_at: archived ? at : null,
        version: item.version + 1,
        updated_at: at,
      }
      await this.ctx.audit.record({
        actor,
        space_id: item.space_id,
        action: archived ? 'work.archive' : 'work.unarchive',
        target_uri: itemUri(item),
        after: JSON.stringify({ archived }),
      })
      schedule(() => this.tell(actor, changed, { archived }))
      return changed
    })
  }

  /** Removes an item with its body, and everything that referred to it. Whoever administers the Space may. */
  async remove(actor: ActorContext, itemId: string): Promise<boolean> {
    const item = await this.item(itemId)
    const space = await this.access.space(item.space_id)
    if (!(await this.access.administers(actor, space))) throw PlatformError.denied('admin')
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.works.deleteItem(item.space_id, item.item_id)
      await this.ctx.graph.remove(item.space_id, itemUri(item))
      await this.ctx.repos.externalLinks.deleteForObject(item.space_id, itemUri(item))
      await this.docs.removeOwned(item.description_doc_id)
      await this.ctx.audit.record({
        actor,
        space_id: item.space_id,
        action: 'work.delete',
        target_uri: itemUri(item),
        before: JSON.stringify({ item_key: item.item_key, status: item.status }),
      })
      schedule(() => this.tell(actor, item, { deleted: true }))
    })
    return true
  }

  // ---- Reading -----------------------------------------------------------

  /** The item, when this Space has it, for an account that may see it. */
  async item(itemId: string): Promise<WorkItemRecord> {
    const item = await this.ctx.repos.works.getItem(itemId)
    if (!item) throw new PlatformError('not_found')
    return item
  }

  /** The item, for an account that may see it. */
  async get(actor: ActorContext, itemId: string): Promise<WorkItemRecord> {
    const item = await this.item(itemId)
    await this.access.needWith(actor, item, 'view')
    return item
  }

  /** The item a Space knows by its short key, for an account that may see it. */
  async byKey(actor: ActorContext, spaceId: string, itemKey: string): Promise<WorkItemRecord> {
    const item = await this.ctx.repos.works.byKey(spaceId, itemKey)
    // An item that may not be seen is not said to be there.
    if (!item) throw new PlatformError('not_found')
    await this.access.needWith(actor, item, 'view')
    return item
  }

  /**
   * The items of a project the account may see, as a board has them. Whoever
   * may see the project sees its items, except one a grant on the item alone
   * keeps from this account: it is left out here as it is refused on its own.
   */
  async list(
    actor: ActorContext,
    input: {
      project_id: string
      status?: string | readonly string[]
      assignee_id?: string
      cycle_id?: string
      parent_item_id?: string | 'none'
      type?: WorkType
      priority?: WorkPriority
      reporter_id?: string
      archived?: boolean
      limit?: number
    },
  ): Promise<WorkItemRecord[]> {
    const project = await this.projectOf(input.project_id)
    await this.access.need(actor, project, 'view')
    const { limit: asked, ...rest } = input
    const limit = Math.min(asked ?? LIST_MAX, LIST_MAX)
    const items = await this.ctx.repos.works.listItems(project.space_id, { ...rest, limit })
    const seen = await this.access.seen(actor, project, items)
    if (seen.every(Boolean)) return items
    // A full page with something left out is not the page the account asked
    // for: the rest of the project is read, so that as much is shown as would
    // be without the restriction.
    const whole =
      items.length < limit ? items : await this.ctx.repos.works.listItems(project.space_id, rest)
    const seenWhole = whole === items ? seen : await this.access.seen(actor, project, whole)
    return whole.filter((_, at) => seenWhole[at]).slice(0, limit)
  }

  /** What refers to the item, what it refers to, and what it has to do with other systems. */
  async links(actor: ActorContext, itemId: string): Promise<ItemLinks> {
    const item = await this.get(actor, itemId)
    const edges = await this.ctx.graph.graph(item.space_id, itemUri(item), (other) =>
      this.ctx.access.can(actor, other, 'view').catch(() => false),
    )
    return {
      edges,
      external: await this.ctx.repos.externalLinks.list(item.space_id, itemUri(item)),
    }
  }

  /** Says that `blockerItemId` stands in the way of the item. Whoever may comment on both may. */
  async block(
    actor: ActorContext,
    itemId: string,
    blockerItemId: string,
  ): Promise<{ link_id: string; created: boolean }> {
    const item = await this.get(actor, itemId)
    const blocker = await this.access.item(item.space_id, blockerItemId)
    await this.access.needWith(actor, item, 'comment')
    await this.access.needWith(actor, blocker, 'comment')
    return this.ctx.graph.link({
      space_id: item.space_id,
      source_uri: itemUri(blocker),
      target_uri: itemUri(item),
      relation: 'blocks',
      created_by: actor.account_id,
    })
  }

  /** Says that something no longer stands in the way of the item. */
  async unblock(actor: ActorContext, itemId: string, blockerItemId: string): Promise<boolean> {
    const item = await this.get(actor, itemId)
    await this.access.needWith(actor, item, 'comment')
    const blocker = objectUri('work', item.space_id, blockerItemId)
    const edges = await this.ctx.graph.graph(item.space_id, itemUri(item))
    const link = edges.find(
      (edge) =>
        edge.direction === 'in' && edge.relation === 'blocked_by' && edge.other_uri === blocker,
    )
    return link ? this.ctx.graph.unlink(item.space_id, link.link_id) : false
  }

  /** The items that stand in the way of this one and are not over. */
  async blockedBy(item: WorkItemRecord): Promise<string[]> {
    const edges = await this.ctx.graph.graph(item.space_id, itemUri(item))
    const open: string[] = []
    for (const edge of edges) {
      if (edge.direction !== 'in' || edge.relation !== 'blocked_by') continue
      const blocker = parseObjectUri(edge.other_uri)
      const other = blocker ? await this.ctx.repos.works.getItem(blocker.object_id) : undefined
      // What is over no longer stands in the way.
      if (other && !CLOSED_CATEGORIES.includes(other.status_category)) open.push(edge.other_uri)
    }
    return open
  }

  // ---- Other systems -----------------------------------------------------

  /** Records what an item has to do with something on another system. Whoever may comment on the item may. */
  async addExternalLink(
    actor: ActorContext,
    input: AddExternalLinkInput,
  ): Promise<ExternalLinkRecord> {
    const item = await this.get(actor, text(input.item_id, 'item_id', 64))
    await this.access.needWith(actor, item, 'comment')
    const link = readExternalLink(input)
    return this.ctx.after.run(async (schedule) =>
      this.writeExternalLink(actor, item, link, schedule),
    )
  }

  /**
   * Writes an external link as it is now. The same link — the same thing, on
   * the same system, for the same object — reported again is that link
   * brought up to date. The caller is in its transaction.
   */
  async writeExternalLink(
    actor: ActorContext,
    item: WorkItemRecord,
    link: ExternalLinkInput,
    schedule?: ScheduleEffect,
  ): Promise<ExternalLinkRecord> {
    return this.writeExternalLinkOn(actor, itemUri(item), link, schedule)
  }

  /**
   * Writes an external link on any object of the Space, as it is now: what a
   * system reports of its own, put by what receives the report. The caller is
   * in its transaction, and has already decided that the actor may.
   */
  async writeExternalLinkOn(
    actor: ActorContext,
    objectUriOfTheSpace: string,
    link: ExternalLinkInput,
    schedule?: ScheduleEffect,
  ): Promise<ExternalLinkRecord> {
    const object = parseObjectUri(withoutRoutingHint(objectUriOfTheSpace))
    if (!object) throw PlatformError.invalid('object_uri', 'not_an_object_uri')
    const at = this.now().toISOString()
    const kept = await this.ctx.repos.externalLinks.put({
      ...link,
      ext_link_id: newExtLinkId(),
      space_id: object.space_id,
      object_uri: objectUri(object.module, object.space_id, object.object_id),
      created_at: at,
      updated_at: at,
    })
    const record = (await this.ctx.repos.externalLinks.get(kept.ext_link_id))!
    const said = {
      provider: record.provider,
      kind: record.kind,
      external_ref: record.external_ref,
      status: record.status,
    }
    await this.ctx.audit.record({
      actor,
      space_id: record.space_id,
      action: `${object.module}.link.${kept.created ? 'add' : 'update'}`,
      target_uri: record.object_uri,
      after: JSON.stringify(said),
    })
    schedule?.(() => this.tellExternal(actor, record))
    return record
  }

  /** Forgets what an item had to do with something on another system. */
  async removeExternalLink(actor: ActorContext, extLinkId: string): Promise<boolean> {
    const link = await this.ctx.repos.externalLinks.get(extLinkId)
    if (!link) throw new PlatformError('not_found')
    const object = parseObjectUri(link.object_uri)
    const item = object?.module === 'work' ? await this.item(object.object_id) : undefined
    if (!item || item.space_id !== link.space_id) throw new PlatformError('not_found')
    await this.access.needWith(actor, item, 'comment')
    await this.ctx.after.run(async () => {
      await this.ctx.repos.externalLinks.delete(link.space_id, link.ext_link_id)
      await this.ctx.audit.record({
        actor,
        space_id: link.space_id,
        action: 'work.link.remove',
        target_uri: link.object_uri,
        before: JSON.stringify({
          provider: link.provider,
          kind: link.kind,
          external_ref: link.external_ref,
        }),
      })
    })
    return true
  }

  // ---- As every collaborator reads it ------------------------------------

  /** The item as every collaborator reads it: structured frontmatter, its body block by block, and what was asked for beside it. */
  async project(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions = {},
  ): Promise<CanonicalProjection> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (!object || object.module !== 'work') throw new PlatformError('not_found')
    const canonical = objectUri('work', object.space_id, object.object_id)
    const item = await this.access.item(object.space_id, object.object_id)
    if (itemUri(item) !== canonical) throw new PlatformError('not_found')
    await this.access.needWith(actor, item, 'view')
    const project = await this.access.projectOfItem(item)
    const body = await this.docs.get(item.description_doc_id)
    const since = options.since_version
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 1 || since > item.version))
      throw PlatformError.invalid('since_version', 'not_a_version_of_this_item')
    const parts: string[] = [`<!-- body_doc: ${bodyUri(item)} -->`]
    let mode: CanonicalProjection['mode'] = 'full'
    if (since === item.version) {
      // The item's own fields are as they were. Its body is a document, read by its own version.
      mode = 'diff'
      parts.push(`<!-- body: deferred uri=${bodyUri(item)} version=${body?.version ?? 0} -->`)
    } else {
      const shown = await this.docs.bodyOf(item.description_doc_id)
      if (shown) parts.push(shown.body_markdown)
    }
    for (const section of options.include ?? [])
      parts.push(await this.section(actor, item, section))
    return {
      object_uri: canonical,
      module: 'work',
      version: item.version,
      etag: `v${item.version}`,
      frontmatter: {
        uri: canonical,
        key: item.item_key,
        type: item.type,
        title: item.title,
        status: item.status,
        status_category: item.status_category,
        priority: item.priority,
        assignees: await this.handles(item.assignee_ids),
        reporter: await this.handles([item.reporter_id]).then(
          (names) => names[0] ?? item.reporter_id,
        ),
        cycle: item.cycle_id
          ? ((await this.ctx.repos.projects.getCycle(item.cycle_id))?.name ?? null)
          : null,
        tags: item.tag_ids,
        pending_proposals: (
          await this.ctx.repos.proposals.list(item.space_id, {
            status: 'pending',
            target_uri: canonical,
          })
        ).length,
        version: item.version,
        project: projectUri(project.space_id, project.project_id),
        parent: item.parent_item_id ? objectUri('work', item.space_id, item.parent_item_id) : null,
        due_at: item.due_at,
        body_doc: bodyUri(item),
        body_version: body?.version ?? 0,
        archived_at: item.archived_at,
        created_at: item.created_at,
        updated_at: item.updated_at,
      },
      mode,
      ...paginate(parts.filter((part) => part.trim()).join('\n\n'), options),
    }
  }

  /** One thing asked for beside the item. It is data: no words of the platform's own. */
  private async section(
    actor: ActorContext,
    item: WorkItemRecord,
    section: IncludeSection,
  ): Promise<string> {
    const uri = itemUri(item)
    if (section === 'runs') {
      const lines: string[] = []
      for (const run of await this.ctx.runs.list(actor, uri)) {
        const who = await this.handles([run.actor_id])
        lines.push(`<!-- run:${run.run_id} -->`)
        // What the collaborator called the run, in their own words, on one line.
        lines.push(`- title: ${run.title.replaceAll(/\s+/gu, ' ')}`)
        lines.push(
          `- status=${run.status} phase=${run.phase_label ?? '-'} actor=${who[0] ?? run.actor_id} started=${run.started_at}`,
        )
        if (run.summary) lines.push(`- summary: ${run.summary}`)
        for (const step of await this.ctx.runs.steps(actor, run.run_id))
          lines.push(
            `- [${step.seq}] ${step.status} ${step.label}${step.detail ? ` — ${step.detail}` : ''}`,
          )
      }
      return ['<!-- runs -->', ...lines].join('\n')
    }
    if (section === 'external_links') {
      const links = await this.ctx.repos.externalLinks.list(item.space_id, uri)
      return [
        '<!-- external_links -->',
        ...links.map(
          (link) =>
            `- ${link.kind} ${link.provider} ${link.external_ref} status=${link.status} ${link.title} | ${link.url}`,
        ),
      ].join('\n')
    }
    if (section === 'backlinks') {
      // A link to an object the account may not see is left out, and so is the fact that it is there.
      const edges = await this.ctx.graph.graph(item.space_id, uri, (other) =>
        this.ctx.access.can(actor, other, 'view').catch(() => false),
      )
      return [
        '<!-- backlinks -->',
        ...(await Promise.all(
          edges.map(async (edge) => {
            const who = await this.handles([edge.created_by])
            const snippet = edge.context_snippet ? ` : ${edge.context_snippet}` : ''
            return `- ${edge.direction} ${edge.relation} ${edge.other_uri} by=${who[0] ?? edge.created_by} at=${edge.created_at}${snippet}`
          }),
        )),
      ].join('\n')
    }
    if (section === 'comments') {
      const lines: string[] = []
      for (const thread of await this.ctx.threads.listThreads(actor, uri)) {
        const comments = await this.ctx.threads.listComments(actor, thread.thread_id)
        const who = await this.handles(comments.map(({ author_id }) => author_id))
        lines.push(`<!-- thread:${thread.thread_id} status=${thread.status} -->`)
        comments.forEach((comment, at) => {
          // A comment that was removed says that it was, and not what it said.
          const body = comment.deleted_at ? '-' : comment.body_md.replaceAll('\n', '\n  ')
          lines.push(`- [@ ${who[at] ?? comment.author_id} at ${comment.created_at}] ${body}`)
        })
      }
      return ['<!-- comments -->', ...lines].join('\n')
    }
    if (section === 'suggestions') {
      // The index of the revision suggestions in the body. The suggestions themselves are in its blocks.
      const body = await this.docs.get(item.description_doc_id)
      const open = body ? await this.ctx.repos.docs.listSuggestions(body.doc_id) : []
      return [
        '<!-- suggestions -->',
        ...open.map((row) => `- ${row.suggestion_id} status=${row.status}`),
      ].join('\n')
    }
    return ''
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

  /** What a reference to the item shows. */
  async card(actor: ActorContext, uri: string): Promise<ObjectCardSummary> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    const item =
      object && object.module === 'work'
        ? await this.ctx.repos.works.getItem(object.object_id)
        : undefined
    // An account that may not see the item is told nothing about it but that.
    if (
      !item ||
      item.space_id !== object?.space_id ||
      !(await this.access.mayWith(actor, item, 'view'))
    )
      return { object_uri: uri, state: 'forbidden' }
    const project = await this.access.projectOfItem(item)
    const body = await this.docs.get(item.description_doc_id)
    return {
      object_uri: uri,
      state: 'ok',
      module: 'work',
      title: item.title,
      subtitle: (body?.plain_text_cache ?? '').slice(0, 120),
      status: {
        label: this.stateOf(project, item.status).name ?? item.status,
        tone: TONE[item.status_category],
      },
      badges: [item.item_key, item.priority],
      security_tier: 'tier1_workspace',
      updated_at: item.updated_at,
    }
  }

  /** Whether the account may do what needs `required` with the item a URI names. */
  async mayWithUri(actor: ActorContext, uri: string, required: PermissionLevel): Promise<boolean> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (!object || object.module !== 'work') return false
    const item = await this.ctx.repos.works.getItem(object.object_id)
    return item && item.space_id === object.space_id
      ? this.access.mayWith(actor, item, required)
      : false
  }

  // ---- Inside ------------------------------------------------------------

  private async projectOf(projectId: string): Promise<ProjectRecord> {
    const project = await this.ctx.repos.projects.getProject(projectId)
    if (!project) throw new PlatformError('not_found')
    return project
  }

  /** The cycle of a project that an id names. A cycle of another project is not found. */
  private async cycle(project: ProjectRecord, cycleId: string): Promise<ProjectCycle> {
    const cycle = await this.ctx.repos.projects.getCycle(cycleId)
    if (!cycle || cycle.project_id !== project.project_id) throw new PlatformError('not_found')
    return cycle
  }

  /** The state of a project's workflow that `status` names. */
  private stateOf(project: ProjectRecord, status: unknown): WorkflowState {
    if (typeof status !== 'string') throw PlatformError.invalid('status', 'unknown_value')
    const state = project.workflow.states.find(({ id }) => id === status)
    if (!state) throw PlatformError.invalid('status', 'unknown_value')
    return state
  }

  /**
   * Whether the item may go to that state: the workflow leads there, or the
   * move was approved as a proposal, or whoever administers the project insists.
   */
  private async mayMoveTo(
    actor: ActorContext,
    project: ProjectRecord,
    item: WorkItemRecord,
    state: WorkflowState,
    force: unknown,
    approved: boolean,
  ): Promise<void> {
    if ((project.workflow.transitions[item.status] ?? []).includes(state.id)) return
    // A decision that was approved stands for itself. Otherwise it takes whoever administers the project to insist.
    const insists =
      approved ||
      (force === true && (await this.access.held(actor, project, [itemUri(item)])).has('admin'))
    if (!insists)
      throw new PlatformError('invalid_params', {
        details: { status: 'transition_not_allowed', from: item.status, to: state.id },
      })
  }

  private checkVersion(item: WorkItemRecord, expected: unknown): void {
    if (expected === undefined) return
    if (!Number.isSafeInteger(expected) || Number(expected) < 1)
      throw PlatformError.invalid('expected_version', 'not_a_version')
    if (Number(expected) !== item.version)
      throw new PlatformError('block_or_version_conflict', {
        details: { expected_version: Number(expected), version: item.version },
      })
  }

  /** The items of one column of a board, in order, without `except`. */
  private async column(
    project: ProjectRecord,
    status: string,
    except?: string,
  ): Promise<WorkItemRecord[]> {
    const items = await this.ctx.repos.works.listItems(project.space_id, {
      project_id: project.project_id,
      status,
    })
    return items.filter((item) => item.item_id !== except)
  }

  /** Numbers a column again. The item put at `at` takes its rank from `ranks` too; the others take the ones around it. */
  private async renumber(
    column: readonly WorkItemRecord[],
    ranks: readonly string[],
    at: number,
  ): Promise<void> {
    await this.ctx.repos.works.setRanks(
      column.map((item, at2) => ({
        item_id: item.item_id,
        sort_rank: ranks[at2 < at ? at2 : at2 + 1]!,
      })),
    )
  }

  /** Leaves a notice for whoever was given the item. Whoever gave it is not told of their own words. */
  private async tellAssigned(
    actor: ActorContext,
    item: WorkItemRecord,
    assigneeIds: readonly string[],
  ): Promise<void> {
    const body = await this.docs.get(item.description_doc_id)
    await this.ctx.inbox.deliver({
      recipient_ids: assigneeIds.filter((id) => id !== actor.account_id),
      event_type: PLATFORM_EVENT.WORK_ASSIGNED,
      space_id: item.space_id,
      source_domain: 'work',
      object_uri: itemUri(item),
      // Told once for every time the item is given at a version of its own.
      dedup_key: `work.assigned:${item.item_id}:v${item.version}`,
      title: item.title,
      summary: (body?.plain_text_cache ?? '').slice(0, SUMMARY_MAX),
      actor_id: actor.account_id,
      payload: {
        item_id: item.item_id,
        item_key: item.item_key,
        project_id: item.project_id,
        status: item.status,
        priority: item.priority,
      },
    })
  }

  private tell(actor: ActorContext, item: WorkItemRecord, payload: Record<string, unknown>): void {
    void this.ctx.events
      .emit({
        event_type: PLATFORM_EVENT.WORK_UPDATED,
        actor,
        space_id: item.space_id,
        object_uri: itemUri(item),
        payload: {
          item_id: item.item_id,
          item_key: item.item_key,
          status: item.status,
          version: item.version,
          ...payload,
        },
      })
      .catch(() => undefined)
  }

  private tellExternal(actor: ActorContext, link: ExternalLinkRecord): void {
    void this.ctx.events
      .emit({
        event_type: PLATFORM_EVENT.EXTERNAL_LINK_UPDATED,
        actor,
        space_id: link.space_id,
        object_uri: link.object_uri,
        payload: {
          ext_link_id: link.ext_link_id,
          provider: link.provider,
          kind: link.kind,
          external_ref: link.external_ref,
          status: link.status,
        },
      })
      .catch(() => undefined)
  }
}

/** Reads an external link as a caller sent it. It is data: every field is read and checked. */
export function readExternalLink(
  input: Omit<AddExternalLinkInput, 'item_id'>,
): Omit<
  ExternalLinkRecord,
  'ext_link_id' | 'space_id' | 'object_uri' | 'created_at' | 'updated_at'
> {
  const address = needed(input.url, 'url', URL_MAX)
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw PlatformError.invalid('url', 'not_a_web_address')
  }
  // A link is to a page on the web. Nothing runs, and nothing is read from the address but by a browser.
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw PlatformError.invalid('url', 'not_a_web_address')
  if (url.username || url.password) throw PlatformError.invalid('url', 'credentials_in_url')
  return {
    provider: oneOf(input.provider, EXTERNAL_LINK_PROVIDERS, 'provider', 'manual'),
    kind: oneOf(input.kind, EXTERNAL_LINK_KINDS, 'kind', 'url'),
    external_ref: needed(input.external_ref, 'external_ref', REF_MAX),
    title: blankable(input.title, 'title', TITLE_MAX),
    url: url.href,
    status: optional(input.status, 'status', 32) ?? 'open',
    meta: recordOf(input.meta, 'meta'),
  }
}
