/**
 * Projects and the work items in them, in the platform's tables.
 *
 * A project is a container the way a document collection is: it states which
 * Tags see it and what a member may do in it. A work item is a row of fields
 * and a body, and the body is a document of the `doc` module's own, shared by
 * whoever has the item open. The row names that document and keeps nothing
 * of its text but the tokens to find the item by.
 *
 * `sort_rank` is text and is compared as bytes on both databases: PostgreSQL
 * by an explicit `COLLATE "C"`, SQLite because text is bytes to it. A board
 * therefore reads in the same order on either.
 */
import { PlatformError } from '../errors.js'
import type { PermissionLevel, TagMatchMode } from '../permission/model.js'
import { Queries, byBytes, readers as r } from './queries.js'
import type { SearchSource } from './search.js'
import type { SqlDatabase, SqlParam } from './sql.js'
import { column as c, table, type Filters, type Row } from './table.js'
import type { ContainerPermission } from './documents.js'

export const WORK_TYPES = ['bug', 'task', 'story', 'test_case', 'custom'] as const
export type WorkType = (typeof WORK_TYPES)[number]

export const STATUS_CATEGORIES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
] as const
export type StatusCategory = (typeof STATUS_CATEGORIES)[number]

export const PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const
export type WorkPriority = (typeof PRIORITIES)[number]

/** The categories in which a piece of work is over, one way or the other. */
export const CLOSED_CATEGORIES: readonly StatusCategory[] = ['done', 'canceled']

/** One state a work item can be in. `category` is what every project has in common; `id` is the project's own. */
export interface WorkflowState {
  id: string
  category: StatusCategory
  /** What the project calls the state, when that is not its id. */
  name?: string
}

/**
 * The states a project's items go through and which of them lead to which.
 * A project may name its own states; the categories are always these six.
 */
export interface Workflow {
  /** The state an item starts in. */
  initial: string
  states: WorkflowState[]
  /** For each state, the states an item may move to from it. */
  transitions: Record<string, readonly string[]>
}

export const DEFAULT_WORKFLOW: Workflow = {
  initial: 'backlog',
  states: STATUS_CATEGORIES.map((category) => ({ id: category, category })),
  transitions: {
    backlog: ['todo', 'canceled'],
    todo: ['backlog', 'in_progress', 'canceled'],
    in_progress: ['todo', 'in_review', 'canceled'],
    in_review: ['in_progress', 'done', 'canceled'],
    done: [],
    canceled: ['todo'],
  },
}

export interface ProjectRecord {
  project_id: string
  space_id: string
  /** Short and in capitals, such as `CORE`. The items of the project are numbered `CORE-108` after it. */
  project_key: string
  name: string
  description: string
  /** The `im-proto` Tag ids whose members see the project. Empty: every member. */
  access_tags: string[]
  tag_match_mode: TagMatchMode
  default_member_permission: ContainerPermission
  tag_permissions: Record<string, PermissionLevel>
  /** The number the next item of the project takes. */
  next_item_seq: number
  workflow: Workflow
  /** The fields of the project's own, beyond the ones every item has. */
  custom_schema: unknown[]
  created_by: string
  created_at: string
  updated_at: string
}

export const PROJECTS = table(
  'projects',
  [
    c.text('project_id'),
    c.text('space_id'),
    c.text('project_key'),
    c.text('name'),
    c.text('description'),
    c.text('access_tags_json'),
    c.text('tag_match_mode'),
    c.text('default_member_permission'),
    c.text('tag_permissions_json'),
    c.integer('next_item_seq'),
    c.text('workflow_json'),
    c.text('custom_schema_json'),
    c.text('created_by'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['project_id'],
)

export type CycleKind = 'cycle' | 'milestone'
export type CycleStatus = 'planned' | 'active' | 'completed'

export interface ProjectCycle {
  cycle_id: string
  project_id: string
  name: string
  kind: CycleKind
  status: CycleStatus
  starts_at: string | null
  ends_at: string | null
  created_at: string
}

export const PROJECT_CYCLES = table(
  'project_cycles',
  [
    c.text('cycle_id'),
    c.text('project_id'),
    c.text('name'),
    c.text('kind'),
    c.text('status'),
    c.time('starts_at'),
    c.time('ends_at'),
    c.time('created_at'),
  ],
  ['cycle_id'],
)

export interface WorkItemRecord {
  /** `wrk_<ulid>`. */
  item_id: string
  space_id: string
  project_id: string
  /** The item's number in its Space, such as `CORE-108`. */
  item_key: string
  type: WorkType
  title: string
  /** The document that is the item's body, of the kind `work_item_body`. */
  description_doc_id: string
  /** The id of a state of the project's workflow. */
  status: string
  status_category: StatusCategory
  priority: WorkPriority
  reporter_id: string
  assignee_ids: string[]
  cycle_id: string | null
  parent_item_id: string | null
  tag_ids: string[]
  custom_fields: Record<string, unknown>
  /** Tokens of the title and of the body, to find the item by. */
  search_tokens: string
  sort_rank: string
  due_at: string | null
  archived_at: string | null
  /** Grows by one with every change to the item's fields. */
  version: number
  created_at: string
  updated_at: string
}

/** Where a search finds the work items: by their canonical URI. An archived one never. */
export const WORK_ITEM_SEARCH: SearchSource = {
  module: 'work',
  table: 'work_items',
  uri: `'obj:work:' || "space_id" || ':' || "item_id"`,
  title: '"title"',
  updated_at: '"updated_at"',
  space: '"space_id"',
  archived_at: '"archived_at"',
}

export const WORK_ITEMS = table(
  'work_items',
  [
    c.text('item_id'),
    c.text('space_id'),
    c.text('project_id'),
    c.text('item_key'),
    c.text('type'),
    c.text('title'),
    c.text('description_doc_id'),
    c.text('status'),
    c.text('status_category'),
    c.text('priority'),
    c.text('reporter_id'),
    c.text('assignee_ids_json'),
    c.text('cycle_id'),
    c.text('parent_item_id'),
    c.text('tag_ids_json'),
    c.text('custom_fields_json'),
    c.text('search_tokens'),
    c.text('sort_rank'),
    c.time('due_at'),
    c.time('archived_at'),
    c.integer('version'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['item_id'],
)

export const VIEW_LAYOUTS = ['list', 'kanban', 'table', 'timeline'] as const
export type ViewLayout = (typeof VIEW_LAYOUTS)[number]

/** A way of looking at a project's items that someone kept, for themselves or for the Space. */
export interface SavedViewRecord {
  view_id: string
  space_id: string
  project_id: string | null
  name: string
  layout: ViewLayout
  /** What the view shows, as the list was asked for. */
  filter: Record<string, unknown>
  group_by: string | null
  sort: unknown[]
  visibility: 'private' | 'space'
  created_by: string
  created_at: string
}

export const SAVED_VIEWS = table(
  'saved_views',
  [
    c.text('view_id'),
    c.text('space_id'),
    c.text('project_id'),
    c.text('name'),
    c.text('layout'),
    c.text('filter_json'),
    c.text('group_by'),
    c.text('sort_json'),
    c.text('visibility'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['view_id'],
)

const projectRow = (project: ProjectRecord): Row => ({
  project_id: project.project_id,
  space_id: project.space_id,
  project_key: project.project_key,
  name: project.name,
  description: project.description,
  access_tags_json: JSON.stringify(project.access_tags),
  tag_match_mode: project.tag_match_mode,
  default_member_permission: project.default_member_permission,
  tag_permissions_json: JSON.stringify(project.tag_permissions),
  next_item_seq: project.next_item_seq,
  workflow_json: JSON.stringify(project.workflow),
  custom_schema_json: JSON.stringify(project.custom_schema),
  created_by: project.created_by,
  created_at: project.created_at,
  updated_at: project.updated_at,
})
const projectOf = (row: Record<string, unknown>): ProjectRecord => ({
  project_id: r.required(row.project_id)!,
  space_id: r.required(row.space_id)!,
  project_key: r.required(row.project_key)!,
  name: r.required(row.name)!,
  description: r.required(row.description)!,
  access_tags: r.strings(row.access_tags_json),
  tag_match_mode: r.required(row.tag_match_mode) as TagMatchMode,
  default_member_permission: r.required(row.default_member_permission) as ContainerPermission,
  tag_permissions: r.json(row.tag_permissions_json),
  next_item_seq: r.int(row.next_item_seq),
  workflow: r.json(row.workflow_json),
  custom_schema: r.json(row.custom_schema_json),
  created_by: r.required(row.created_by)!,
  created_at: r.time(row.created_at)!,
  updated_at: r.time(row.updated_at)!,
})

const cycleRow = (cycle: ProjectCycle): Row => ({ ...cycle })
const cycleOf = (row: Record<string, unknown>): ProjectCycle => ({
  cycle_id: r.required(row.cycle_id)!,
  project_id: r.required(row.project_id)!,
  name: r.required(row.name)!,
  kind: r.required(row.kind) as CycleKind,
  status: r.required(row.status) as CycleStatus,
  starts_at: r.time(row.starts_at),
  ends_at: r.time(row.ends_at),
  created_at: r.time(row.created_at)!,
})

const itemRow = (item: WorkItemRecord): Row => ({
  item_id: item.item_id,
  space_id: item.space_id,
  project_id: item.project_id,
  item_key: item.item_key,
  type: item.type,
  title: item.title,
  description_doc_id: item.description_doc_id,
  status: item.status,
  status_category: item.status_category,
  priority: item.priority,
  reporter_id: item.reporter_id,
  assignee_ids_json: JSON.stringify(item.assignee_ids),
  cycle_id: item.cycle_id,
  parent_item_id: item.parent_item_id,
  tag_ids_json: JSON.stringify(item.tag_ids),
  custom_fields_json: JSON.stringify(item.custom_fields),
  search_tokens: item.search_tokens,
  sort_rank: item.sort_rank,
  due_at: item.due_at,
  archived_at: item.archived_at,
  version: item.version,
  created_at: item.created_at,
  updated_at: item.updated_at,
})
const itemOf = (row: Record<string, unknown>): WorkItemRecord => ({
  item_id: r.required(row.item_id)!,
  space_id: r.required(row.space_id)!,
  project_id: r.required(row.project_id)!,
  item_key: r.required(row.item_key)!,
  type: r.required(row.type) as WorkType,
  title: r.required(row.title)!,
  description_doc_id: r.required(row.description_doc_id)!,
  status: r.required(row.status)!,
  status_category: r.required(row.status_category) as StatusCategory,
  priority: r.required(row.priority) as WorkPriority,
  reporter_id: r.required(row.reporter_id)!,
  assignee_ids: r.strings(row.assignee_ids_json),
  cycle_id: r.text(row.cycle_id),
  parent_item_id: r.text(row.parent_item_id),
  tag_ids: r.strings(row.tag_ids_json),
  custom_fields: r.json(row.custom_fields_json),
  search_tokens: r.required(row.search_tokens)!,
  sort_rank: r.required(row.sort_rank)!,
  due_at: r.time(row.due_at),
  archived_at: r.time(row.archived_at),
  version: r.int(row.version),
  created_at: r.time(row.created_at)!,
  updated_at: r.time(row.updated_at)!,
})

const viewRow = (view: SavedViewRecord): Row => ({
  view_id: view.view_id,
  space_id: view.space_id,
  project_id: view.project_id,
  name: view.name,
  layout: view.layout,
  filter_json: JSON.stringify(view.filter),
  group_by: view.group_by,
  sort_json: JSON.stringify(view.sort),
  visibility: view.visibility,
  created_by: view.created_by,
  created_at: view.created_at,
})
const viewOf = (row: Record<string, unknown>): SavedViewRecord => ({
  view_id: r.required(row.view_id)!,
  space_id: r.required(row.space_id)!,
  project_id: r.text(row.project_id),
  name: r.required(row.name)!,
  layout: r.required(row.layout) as ViewLayout,
  filter: r.json(row.filter_json),
  group_by: r.text(row.group_by),
  sort: r.json(row.sort_json),
  visibility: r.required(row.visibility) as SavedViewRecord['visibility'],
  created_by: r.required(row.created_by)!,
  created_at: r.time(row.created_at)!,
})

export interface ProjectStore {
  putProject(project: ProjectRecord): Promise<void>
  getProject(projectId: string): Promise<ProjectRecord | undefined>
  /** The projects of a Space, by name and then id, as their bytes read. */
  listProjects(spaceId: string): Promise<ProjectRecord[]>
  deleteProject(spaceId: string, projectId: string): Promise<boolean>
  /**
   * Takes the number of the next item of the project. Two callers taking one
   * at the same time get two different numbers.
   */
  takeItemNumber(projectId: string): Promise<number>
  /** Forgets a Tag of the Space in every project that names it. Resolves how many did. */
  forgetTag(spaceId: string, tagId: string): Promise<number>
  putCycle(cycle: ProjectCycle): Promise<void>
  getCycle(cycleId: string): Promise<ProjectCycle | undefined>
  listCycles(projectId: string): Promise<ProjectCycle[]>
}

export class SqlProjectStore implements ProjectStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async putProject(project: ProjectRecord): Promise<void> {
    await this.q.write(PROJECTS.upsert(projectRow(project)))
  }

  getProject(projectId: string): Promise<ProjectRecord | undefined> {
    return this.q.one(PROJECTS.selectByKey({ project_id: projectId }), projectOf)
  }

  /** The projects of a Space by the bytes of their names, which is one order on either database. */
  async listProjects(spaceId: string): Promise<ProjectRecord[]> {
    const projects = await this.q.many(PROJECTS.select({ space_id: spaceId }), projectOf)
    return projects.sort(
      (left, right) => byBytes(left.name, right.name) || byBytes(left.project_id, right.project_id),
    )
  }

  async deleteProject(spaceId: string, projectId: string): Promise<boolean> {
    return (
      (await this.q.write(PROJECTS.deleteByKey({ space_id: spaceId, project_id: projectId }))) > 0
    )
  }

  async takeItemNumber(projectId: string): Promise<number> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const project = await this.getProject(projectId)
      if (!project) throw new PlatformError('not_found')
      const taken = await this.q.write(
        PROJECTS.update(
          { next_item_seq: project.next_item_seq + 1 },
          { project_id: projectId, next_item_seq: project.next_item_seq },
        ),
      )
      // The row moved on first: the number asked for was given to someone else.
      if (taken > 0) return project.next_item_seq
    }
    throw new PlatformError('rate_limited')
  }

  async forgetTag(spaceId: string, tagId: string): Promise<number> {
    let changed = 0
    for (const project of await this.listProjects(spaceId)) {
      const tags = project.access_tags.filter((tag) => tag !== tagId)
      if (!(tagId in project.tag_permissions) && tags.length === project.access_tags.length)
        continue
      const permissions = { ...project.tag_permissions }
      delete permissions[tagId]
      await this.putProject({ ...project, access_tags: tags, tag_permissions: permissions })
      changed += 1
    }
    return changed
  }

  async putCycle(cycle: ProjectCycle): Promise<void> {
    await this.q.write(PROJECT_CYCLES.upsert(cycleRow(cycle)))
  }

  getCycle(cycleId: string): Promise<ProjectCycle | undefined> {
    return this.q.one(PROJECT_CYCLES.selectByKey({ cycle_id: cycleId }), cycleOf)
  }

  /** The cycles of a project from the one that starts first, and the ones with no start after them. */
  async listCycles(projectId: string): Promise<ProjectCycle[]> {
    const cycles = await this.q.many(PROJECT_CYCLES.select({ project_id: projectId }), cycleOf)
    return cycles.sort(
      (left, right) =>
        byText(left.starts_at ?? '~', right.starts_at ?? '~') ||
        byBytes(left.name, right.name) ||
        byBytes(left.cycle_id, right.cycle_id),
    )
  }
}

export interface WorkItemFilter {
  project_id: string
  status?: string | readonly string[]
  assignee_id?: string
  cycle_id?: string
  /** `none` for the items at the top, with no item above them. */
  parent_item_id?: string | 'none'
  type?: WorkType
  priority?: WorkPriority
  reporter_id?: string
  /** Archived items are left out unless this is `true`, which lists only those. */
  archived?: boolean
  limit?: number
}

export interface WorkItemStore {
  putItem(item: WorkItemRecord): Promise<void>
  getItem(itemId: string): Promise<WorkItemRecord | undefined>
  /** The items of a project that pass the filter, in the order of a board. */
  listItems(spaceId: string, filter: WorkItemFilter): Promise<WorkItemRecord[]>
  byKey(spaceId: string, itemKey: string): Promise<WorkItemRecord | undefined>
  /** The item whose body a document is. */
  byBodyDoc(docId: string): Promise<WorkItemRecord | undefined>
  /**
   * Changes the fields of an item that is still at `expectedVersion`, and
   * makes that version one more. Resolves `false` when the item had moved on.
   */
  setItemFields(
    itemId: string,
    expectedVersion: number,
    fields: Partial<
      Pick<
        WorkItemRecord,
        | 'title'
        | 'status'
        | 'status_category'
        | 'priority'
        | 'assignee_ids'
        | 'cycle_id'
        | 'parent_item_id'
        | 'tag_ids'
        | 'custom_fields'
        | 'search_tokens'
        | 'sort_rank'
        | 'due_at'
        | 'archived_at'
      >
    >,
    at: string,
  ): Promise<boolean>
  /** Says what the item's body says now, to find the item by. Nothing else about the item changes. */
  setSearchTokens(itemId: string, searchTokens: string): Promise<void>
  /** Writes the ranks of a column at once, as a board is renumbered. */
  setRanks(ranks: readonly Pick<WorkItemRecord, 'item_id' | 'sort_rank'>[]): Promise<void>
  deleteItem(spaceId: string, itemId: string): Promise<boolean>
  /** Forgets a Tag of the Space in every item that names it. Resolves how many did. */
  forgetTag(spaceId: string, tagId: string): Promise<number>
}

const ITEM_ORDER = { order: '"sort_rank", "item_id"' }

/** Puts two ISO-8601 times in order, missing ones last. */
const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export class SqlWorkItemStore implements WorkItemStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async putItem(item: WorkItemRecord): Promise<void> {
    await this.q.write(WORK_ITEMS.upsert(itemRow(item)))
  }

  getItem(itemId: string): Promise<WorkItemRecord | undefined> {
    return this.q.one(WORK_ITEMS.selectByKey({ item_id: itemId }), itemOf)
  }

  async listItems(spaceId: string, filter: WorkItemFilter): Promise<WorkItemRecord[]> {
    const where: Filters = { space_id: spaceId }
    // Nothing is asked for a filter that was left out.
    if (filter.project_id !== undefined) where.project_id = filter.project_id
    if (filter.status !== undefined) where.status = filter.status
    if (filter.cycle_id !== undefined) where.cycle_id = filter.cycle_id
    if (filter.type !== undefined) where.type = filter.type
    if (filter.priority !== undefined) where.priority = filter.priority
    if (filter.reporter_id !== undefined) where.reporter_id = filter.reporter_id
    if (filter.parent_item_id !== undefined)
      where.parent_item_id = filter.parent_item_id === 'none' ? null : filter.parent_item_id
    // An archived item is left out, unless only the archived ones are asked for.
    if (!filter.archived) where.archived_at = null
    // The conditions come first. The order of a board is written after them,
    // and a condition appended after that order would be read as part of it.
    const built = WORK_ITEMS.select(where)
    let sql = built.sql
    const params: SqlParam[] = [...built.params]
    if (filter.assignee_id) {
      // One account among the item's assignees, asked for the way each database reads a JSON array.
      sql +=
        this.db.dialect === 'postgres'
          ? ` AND ${WORK_ITEMS.name}."assignee_ids_json" @> CAST(? AS jsonb)`
          : ` AND EXISTS (SELECT 1 FROM json_each(${WORK_ITEMS.name}."assignee_ids_json") WHERE json_each.value = ?)`
      params.push(
        this.db.dialect === 'postgres' ? JSON.stringify([filter.assignee_id]) : filter.assignee_id,
      )
    }
    if (filter.archived) sql += ` AND ${WORK_ITEMS.name}."archived_at" IS NOT NULL`
    sql += ` ORDER BY ${ITEM_ORDER.order}`
    if (filter.limit !== undefined) {
      sql += ' LIMIT ?'
      params.push(filter.limit)
    }
    return this.q.rows(sql, params, itemOf)
  }

  byKey(spaceId: string, itemKey: string): Promise<WorkItemRecord | undefined> {
    return this.q.one(WORK_ITEMS.selectByKey({ space_id: spaceId, item_key: itemKey }), itemOf)
  }

  byBodyDoc(docId: string): Promise<WorkItemRecord | undefined> {
    return this.q.one(WORK_ITEMS.selectByKey({ description_doc_id: docId }), itemOf)
  }

  async setItemFields(
    itemId: string,
    expectedVersion: number,
    fields: Parameters<WorkItemStore['setItemFields']>[2],
    at: string,
  ): Promise<boolean> {
    const row: Row = { updated_at: at, version: expectedVersion + 1 }
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined) continue
      // The lists and the document are kept as their JSON text, in the column that ends in `_json`.
      const list = value !== null && typeof value === 'object'
      row[list ? `${name}_json` : name] = list
        ? JSON.stringify(value)
        : (value as string | number | null)
    }
    return (
      (await this.q.write(WORK_ITEMS.update(row, { item_id: itemId, version: expectedVersion }))) >
      0
    )
  }

  async setSearchTokens(itemId: string, searchTokens: string): Promise<void> {
    await this.q.write(WORK_ITEMS.update({ search_tokens: searchTokens }, { item_id: itemId }))
  }

  async setRanks(ranks: readonly Pick<WorkItemRecord, 'item_id' | 'sort_rank'>[]): Promise<void> {
    await this.db.transaction(async () => {
      for (const { item_id, sort_rank } of ranks)
        await this.q.write(WORK_ITEMS.update({ sort_rank }, { item_id }))
    })
  }

  async deleteItem(spaceId: string, itemId: string): Promise<boolean> {
    return (await this.q.write(WORK_ITEMS.deleteByKey({ space_id: spaceId, item_id: itemId }))) > 0
  }

  async forgetTag(spaceId: string, tagId: string): Promise<number> {
    let changed = 0
    const rows = await this.q.rows(
      `SELECT ${WORK_ITEMS.list()} FROM ${WORK_ITEMS.name} WHERE "space_id" = ? AND "tag_ids_json" <> '[]'`,
      [spaceId],
      itemOf,
    )
    for (const item of rows) {
      if (!item.tag_ids.includes(tagId)) continue
      // Nothing was done to the item by its being sorted differently: its version stays.
      await this.q.write(
        WORK_ITEMS.update(
          { tag_ids_json: JSON.stringify(item.tag_ids.filter((tag) => tag !== tagId)) },
          { item_id: item.item_id },
        ),
      )
      changed += 1
    }
    return changed
  }
}

export interface SavedViewStore {
  put(view: SavedViewRecord): Promise<void>
  get(viewId: string): Promise<SavedViewRecord | undefined>
  /** What `viewer` has: the Space's views, and their own private ones. */
  list(
    spaceId: string,
    projectId: string | null | undefined,
    viewer: string,
  ): Promise<SavedViewRecord[]>
  delete(spaceId: string, viewId: string): Promise<boolean>
}

export class SqlSavedViewStore implements SavedViewStore {
  private readonly q: Queries
  constructor(db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async put(view: SavedViewRecord): Promise<void> {
    await this.q.write(SAVED_VIEWS.upsert(viewRow(view)))
  }

  get(viewId: string): Promise<SavedViewRecord | undefined> {
    return this.q.one(SAVED_VIEWS.selectByKey({ view_id: viewId }), viewOf)
  }

  async list(
    spaceId: string,
    projectId: string | null | undefined,
    viewer: string,
  ): Promise<SavedViewRecord[]> {
    // The views of one project, or of every project and of none; `null` names the ones of no project.
    const ofProject = projectId === undefined ? '' : ' AND "project_id" IS NOT DISTINCT FROM ?'
    const params: (string | null)[] = [spaceId, viewer]
    if (projectId !== undefined) params.push(projectId)
    const views = await this.q.rows(
      `SELECT ${SAVED_VIEWS.list()} FROM ${SAVED_VIEWS.name}
       WHERE "space_id" = ? AND ("visibility" = 'space' OR "created_by" = ?)${ofProject}`,
      params,
      viewOf,
    )
    return views.sort(
      (left, right) => byBytes(left.name, right.name) || byBytes(left.view_id, right.view_id),
    )
  }

  async delete(spaceId: string, viewId: string): Promise<boolean> {
    return (await this.q.write(SAVED_VIEWS.deleteByKey({ space_id: spaceId, view_id: viewId }))) > 0
  }
}
