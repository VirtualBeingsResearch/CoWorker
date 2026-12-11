/**
 * Projects: what a Space's work is grouped by, the cycles work is planned in,
 * and the views kept of the work.
 *
 * A project is made by whoever administers the Space. From then on its own
 * rule says who sees it and who does what in it, and the Space's admins are
 * not needed again until the project itself is changed or removed.
 *
 * A project key is short and in capitals, and the items of the project are
 * numbered after it: `CORE-108`. The number is taken from a counter that only
 * moves forward, so a number is never given to two items, and it stays the
 * item's when the project is renamed or the item is moved.
 */
import type { ActorContext } from '../account.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import { newCycleId, newProjectId, newViewId } from '../ids.js'
import {
  PERMISSION_LEVELS,
  type PermissionLevel,
  type SpaceSnapshot,
  type TagMatchMode,
} from '../permission/model.js'
import type { PlatformModuleContext } from '../kernel/modules.js'
import {
  DEFAULT_WORKFLOW,
  STATUS_CATEGORIES,
  VIEW_LAYOUTS,
  type ProjectCycle,
  type ProjectRecord,
  type SavedViewRecord,
  type StatusCategory,
  type Workflow,
} from '../storage/work.js'
import type { ContainerPermission } from '../storage/documents.js'
import { projectUri } from '../uri.js'
import { itemUri } from './shared.js'
import {
  CONTAINER_PERMISSIONS,
  WorkAccess,
  blankable,
  idList,
  isRecord,
  listOf,
  needed,
  oneOf,
  optional,
  recordOf,
  text,
  time,
} from './shared.js'

const KEY_MAX = 16
const NAME_MAX = 200
const DESCRIPTION_MAX = 20_000
const STATE_ID = /^[a-z][a-z0-9_]{0,31}$/
/** Capitals, digits and underscores, starting with a letter: the part of `CORE-108` before the dash. */
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,15}$/

/** What a container rule is read from. Each field is data a caller sent. */
export interface AccessInput {
  access_tags?: unknown
  tag_match_mode?: unknown
  default_member_permission?: unknown
  tag_permissions?: unknown
}

export interface CreateProjectInput extends AccessInput {
  space_id: string
  project_key: unknown
  name: unknown
  description?: unknown
  workflow?: unknown
  custom_schema?: unknown
}

export interface UpdateProjectInput extends AccessInput {
  name?: unknown
  description?: unknown
}

export interface CreateCycleInput {
  project_id: string
  name: unknown
  kind?: unknown
  status?: unknown
  starts_at?: unknown
  ends_at?: unknown
}

export interface SaveViewInput {
  /** The view with this id is changed. A new one is made when none is named. */
  view_id?: string
  project_id?: string | null
  name: unknown
  layout?: unknown
  filter?: unknown
  group_by?: unknown
  sort?: unknown
  visibility?: unknown
}

export interface ProjectInfo {
  project: ProjectRecord
  /** What the account holds in the project, from `view` to `admin`. */
  permissions: PermissionLevel[]
  cycles: ProjectCycle[]
}

/** Reads a project's workflow. It names states of the project's own, each in one of the six categories. */
export function readWorkflow(value: unknown): Workflow {
  if (value === undefined || value === null) return DEFAULT_WORKFLOW
  if (!isRecord(value)) throw PlatformError.invalid('workflow', 'not_an_object')
  const states = listOf(value.states, 'workflow.states').map((state, at) => {
    const field = (name: string) => `workflow.states.${at}.${name}`
    if (!isRecord(state)) throw PlatformError.invalid(`workflow.states.${at}`, 'not_an_object')
    const id = needed(state.id, field('id'), 32)
    if (!STATE_ID.test(id)) throw PlatformError.invalid(field('id'), 'not_a_state_id')
    const category = state.category
    if (
      typeof category !== 'string' ||
      !(STATUS_CATEGORIES as readonly string[]).includes(category)
    )
      throw PlatformError.invalid(field('category'), 'unknown_value')
    const name = optional(state.name, field('name'), 60)
    return name === null
      ? { id, category: category as StatusCategory }
      : { id, category: category as StatusCategory, name }
  })
  if (!states.length) throw PlatformError.invalid('workflow.states', 'empty')
  const ids = new Set(states.map(({ id }) => id))
  if (ids.size !== states.length) throw PlatformError.invalid('workflow.states', 'not_unique')
  const initial = needed(value.initial, 'workflow.initial', 32)
  if (!ids.has(initial)) throw PlatformError.invalid('workflow.initial', 'unknown_value')
  const given =
    value.transitions === undefined ? {} : recordOf(value.transitions, 'workflow.transitions')
  const transitions: Record<string, readonly string[]> = {}
  for (const [from, to] of Object.entries(given)) {
    const field = `workflow.transitions.${from}`
    if (!ids.has(from)) throw PlatformError.invalid('workflow.transitions', 'unknown_state')
    const targets = idList(to, field)
    // A state leads to states that are there. Anything else is refused as it is read.
    for (const target of targets)
      if (!ids.has(target)) throw PlatformError.invalid(field, 'unknown_state')
    transitions[from] = targets
  }
  return { initial, states, transitions }
}

export class WorkProjects {
  private readonly access: WorkAccess
  private readonly now: () => Date

  constructor(
    private readonly ctx: PlatformModuleContext,
    now?: () => Date,
  ) {
    this.access = new WorkAccess(ctx)
    this.now = now ?? ctx.now
  }

  /** The rule of a container as a caller sent it: which Tags see it, and what a member may do in it. */
  readAccess(
    space: SpaceSnapshot,
    input: AccessInput,
  ): Pick<
    ProjectRecord,
    'access_tags' | 'tag_match_mode' | 'default_member_permission' | 'tag_permissions'
  > {
    const tag_permissions: Record<string, PermissionLevel> = {}
    for (const [tag, level] of Object.entries(recordOf(input.tag_permissions, 'tag_permissions'))) {
      if (!space.tags.some(({ tag_id }) => tag_id === tag))
        throw PlatformError.invalid('tag_permissions', 'unknown_tag')
      if (typeof level !== 'string' || !(PERMISSION_LEVELS as readonly string[]).includes(level))
        throw PlatformError.invalid(`tag_permissions.${tag}`, 'unknown_value')
      tag_permissions[tag] = level as PermissionLevel
    }
    return {
      access_tags: this.access.tags(space, input.access_tags, 'access_tags'),
      tag_match_mode: oneOf(
        input.tag_match_mode,
        ['any', 'all'] as const,
        'tag_match_mode',
        'any',
      ) as TagMatchMode,
      default_member_permission: oneOf(
        input.default_member_permission,
        CONTAINER_PERMISSIONS,
        'default_member_permission',
        'edit',
      ) as ContainerPermission,
      tag_permissions,
    }
  }

  /** Makes a project. Whoever administers the Space may. */
  async createProject(actor: ActorContext, input: CreateProjectInput): Promise<ProjectRecord> {
    const space = await this.access.space(text(input.space_id, 'space_id', 64))
    if (!(await this.access.administers(actor, space))) throw PlatformError.denied('admin')
    const project_key = needed(input.project_key, 'project_key', KEY_MAX).toUpperCase()
    if (!PROJECT_KEY.test(project_key))
      throw PlatformError.invalid('project_key', 'not_a_project_key')
    const name = needed(input.name, 'name', NAME_MAX)
    const description = blankable(input.description, 'description', DESCRIPTION_MAX)
    const workflow = readWorkflow(input.workflow)
    const custom_schema = listOf(input.custom_schema, 'custom_schema')
    const at = this.now().toISOString()
    const project: ProjectRecord = {
      project_id: newProjectId(),
      space_id: space.space_id,
      project_key,
      name,
      description,
      ...this.readAccess(space, input),
      next_item_seq: 1,
      workflow,
      custom_schema,
      created_by: actor.account_id,
      created_at: at,
      updated_at: at,
    }
    await this.ctx.after.run(async (schedule) => {
      await this.put(project)
      await this.ctx.audit.record({
        actor,
        space_id: project.space_id,
        action: 'project.create',
        target_uri: projectUri(project.space_id, project.project_id),
        after: JSON.stringify({ project_key }),
      })
      schedule(() => this.tell(actor, project, { created: true }))
    })
    return project
  }

  /** Writes a project, and says so when its key is already another project's in the Space. */
  private async put(project: ProjectRecord): Promise<void> {
    try {
      await this.ctx.repos.projects.putProject(project)
    } catch (thrown) {
      if (this.ctx.db.isUniqueViolation(thrown))
        throw new PlatformError('block_or_version_conflict', {
          details: { project_key: 'taken' },
        })
      throw thrown
    }
  }

  /** The projects of a Space that the account may see. A project it may not see is not mentioned. */
  async listProjects(actor: ActorContext, spaceId: string): Promise<ProjectRecord[]> {
    await this.access.space(spaceId)
    const projects = await this.ctx.repos.projects.listProjects(spaceId)
    const seen = await Promise.all(
      projects.map((project) => this.access.may(actor, project, 'view')),
    )
    return projects.filter((_, at) => seen[at])
  }

  /** A project, what the account may do in it, and its cycles. */
  async projectInfo(actor: ActorContext, projectId: string): Promise<ProjectInfo> {
    const project = await this.project(projectId)
    await this.access.need(actor, project, 'view')
    const held = await this.access.held(actor, project)
    return {
      project,
      permissions: PERMISSION_LEVELS.filter((level) => held.has(level)),
      cycles: await this.ctx.repos.projects.listCycles(project.project_id),
    }
  }

  /** The project, when this host has it. */
  async project(projectId: string): Promise<ProjectRecord> {
    const project = await this.ctx.repos.projects.getProject(projectId)
    if (!project) throw new PlatformError('not_found')
    return project
  }

  /** Changes what a project is called, what it says about itself, or its rule. Whoever administers it may: a Space admin. */
  async updateProject(
    actor: ActorContext,
    projectId: string,
    patch: UpdateProjectInput,
  ): Promise<ProjectRecord> {
    const before = await this.project(projectId)
    await this.access.need(actor, before, 'admin')
    const space = await this.access.space(before.space_id)
    const changed: ProjectRecord = {
      ...before,
      name: patch.name === undefined ? before.name : needed(patch.name, 'name', NAME_MAX),
      description:
        patch.description === undefined
          ? before.description
          : blankable(patch.description, 'description', DESCRIPTION_MAX),
      ...this.readAccess(space, {
        access_tags: patch.access_tags === undefined ? before.access_tags : patch.access_tags,
        tag_match_mode:
          patch.tag_match_mode === undefined ? before.tag_match_mode : patch.tag_match_mode,
        default_member_permission:
          patch.default_member_permission === undefined
            ? before.default_member_permission
            : patch.default_member_permission,
        tag_permissions:
          patch.tag_permissions === undefined ? before.tag_permissions : patch.tag_permissions,
      }),
      updated_at: this.now().toISOString(),
    }
    const fields = (
      [
        'name',
        'description',
        'access_tags',
        'tag_match_mode',
        'default_member_permission',
        'tag_permissions',
      ] as const
    ).filter((field) => JSON.stringify(changed[field]) !== JSON.stringify(before[field]))
    if (!fields.length) return before
    await this.ctx.after.run(async (schedule) => {
      await this.put(changed)
      await this.ctx.audit.record({
        actor,
        space_id: changed.space_id,
        action: 'project.update',
        target_uri: projectUri(changed.space_id, changed.project_id),
        before: JSON.stringify(Object.fromEntries(fields.map((field) => [field, before[field]]))),
        after: JSON.stringify(Object.fromEntries(fields.map((field) => [field, changed[field]]))),
      })
      schedule(() => this.tell(actor, changed, { changed: [...fields] }))
    })
    return changed
  }

  /**
   * Removes a project with its cycles, its items and the views kept of it.
   * The body of each item, and what referred to the item, go with it.
   * Whoever administers the Space may.
   */
  async deleteProject(
    actor: ActorContext,
    projectId: string,
    docs: { removeOwned(docId: string): Promise<boolean> },
  ): Promise<{ items: number }> {
    const project = await this.project(projectId)
    const space = await this.access.space(project.space_id)
    if (!(await this.access.administers(actor, space))) throw PlatformError.denied('admin')
    const ofProject = { project_id: project.project_id }
    const items = [
      ...(await this.ctx.repos.works.listItems(project.space_id, ofProject)),
      ...(await this.ctx.repos.works.listItems(project.space_id, { ...ofProject, archived: true })),
    ]
    await this.ctx.after.run(async (schedule) => {
      for (const item of items) {
        // The item goes first: its body is removed once nothing names it.
        await this.ctx.repos.works.deleteItem(item.space_id, item.item_id)
        await this.ctx.graph.remove(item.space_id, itemUri(item))
        await this.ctx.repos.externalLinks.deleteForObject(item.space_id, itemUri(item))
        await docs.removeOwned(item.description_doc_id)
      }
      await this.ctx.repos.projects.deleteProject(project.space_id, project.project_id)
      await this.ctx.audit.record({
        actor,
        space_id: project.space_id,
        action: 'project.delete',
        target_uri: projectUri(project.space_id, project.project_id),
        before: JSON.stringify({ project_key: project.project_key, items: items.length }),
      })
      schedule(() => this.tell(actor, project, { deleted: true }))
    })
    return { items: items.length }
  }

  // ---- Cycles ------------------------------------------------------------

  /** Makes a cycle, or a milestone, in a project. Whoever administers the project may. */
  async createCycle(actor: ActorContext, input: CreateCycleInput): Promise<ProjectCycle> {
    const project = await this.project(text(input.project_id, 'project_id', 64))
    await this.access.need(actor, project, 'admin')
    const name = needed(input.name, 'name', NAME_MAX)
    const kind = oneOf(input.kind, ['cycle', 'milestone'] as const, 'kind', 'cycle')
    const status = oneOf(
      input.status,
      ['planned', 'active', 'completed'] as const,
      'status',
      'active',
    )
    const starts_at = time(input.starts_at, 'starts_at')
    const ends_at = time(input.ends_at, 'ends_at')
    if (starts_at && ends_at && ends_at < starts_at)
      throw PlatformError.invalid('ends_at', 'before_it_starts')
    const cycle: ProjectCycle = {
      cycle_id: newCycleId(),
      project_id: project.project_id,
      name,
      kind,
      status,
      starts_at,
      ends_at,
      created_at: this.now().toISOString(),
    }
    await this.ctx.after.run(async () => {
      await this.ctx.repos.projects.putCycle(cycle)
      await this.ctx.audit.record({
        actor,
        space_id: project.space_id,
        action: 'cycle.create',
        target_uri: projectUri(project.space_id, project.project_id),
        after: JSON.stringify({ cycle_id: cycle.cycle_id, name }),
      })
    })
    return cycle
  }

  /** The cycles of a project, from the one that starts first. */
  async listCycles(actor: ActorContext, projectId: string): Promise<ProjectCycle[]> {
    const project = await this.project(projectId)
    await this.access.need(actor, project, 'view')
    return this.ctx.repos.projects.listCycles(project.project_id)
  }

  // ---- Views -------------------------------------------------------------

  /**
   * Keeps a view of a project for the Space, or for the account alone. A view
   * of the Space's is changed by anyone who may see the project; a private
   * one only by whoever keeps it.
   */
  async saveView(actor: ActorContext, input: SaveViewInput): Promise<SavedViewRecord> {
    const kept = input.view_id ? await this.ctx.repos.views.get(input.view_id) : undefined
    // A view that was named is changed where it is. It is not moved to another project.
    if (input.view_id && !kept) throw new PlatformError('not_found')
    const projectId = kept?.project_id ?? input.project_id
    if (!projectId) throw PlatformError.invalid('project_id', 'required')
    const project = await this.project(text(projectId, 'project_id', 64))
    await this.access.need(actor, project, 'view')
    if (kept && kept.visibility === 'private' && kept.created_by !== actor.account_id)
      throw PlatformError.denied('edit')
    // A private view that is made shared is made anew for the Space: who kept it is still said.
    const view: SavedViewRecord = {
      view_id: kept?.view_id ?? newViewId(),
      space_id: project.space_id,
      project_id: project.project_id,
      name: needed(input.name, 'name', NAME_MAX),
      layout: oneOf(input.layout, VIEW_LAYOUTS, 'layout', 'list'),
      filter: recordOf(input.filter, 'filter'),
      group_by: optional(input.group_by, 'group_by', 64),
      sort: listOf(input.sort, 'sort'),
      visibility: oneOf(input.visibility, ['private', 'space'], 'visibility', 'space'),
      created_by: kept?.created_by ?? actor.account_id,
      created_at: kept?.created_at ?? this.now().toISOString(),
    }
    await this.ctx.after.run(async () => {
      await this.ctx.repos.views.put(view)
      await this.ctx.audit.record({
        actor,
        space_id: project.space_id,
        action: kept ? 'view.update' : 'view.create',
        target_uri: projectUri(project.space_id, project.project_id),
        after: JSON.stringify({
          view_id: view.view_id,
          layout: view.layout,
          visibility: view.visibility,
        }),
      })
    })
    return view
  }

  /** The views of a project the account may use: the Space's, and their own private ones. */
  async listViews(actor: ActorContext, projectId: string): Promise<SavedViewRecord[]> {
    const project = await this.project(text(projectId, 'project_id', 64))
    await this.access.need(actor, project, 'view')
    return this.ctx.repos.views.list(project.space_id, project.project_id, actor.account_id)
  }

  /**
   * Removes a view. Whoever kept it removes their own, private or shared;
   * one of the Space's that someone else kept is removed by whoever
   * administers the Space.
   */
  async deleteView(actor: ActorContext, viewId: string): Promise<boolean> {
    const view = await this.ctx.repos.views.get(viewId)
    if (!view) throw new PlatformError('not_found')
    // Nobody removes someone else's private view. One of the Space's is removed by a Space admin.
    if (view.created_by !== actor.account_id) {
      if (view.visibility === 'private') throw PlatformError.denied('admin')
      const space = await this.access.space(view.space_id)
      if (!(await this.access.administers(actor, space))) throw PlatformError.denied('admin')
    }
    await this.ctx.after.run(async () => {
      await this.ctx.repos.views.delete(view.space_id, view.view_id)
      await this.ctx.audit.record({
        actor,
        space_id: view.space_id,
        action: 'view.delete',
        target_uri: view.project_id
          ? projectUri(view.space_id, view.project_id)
          : `space:${view.space_id}`,
        before: JSON.stringify({ view_id: view.view_id }),
      })
    })
    return true
  }

  private tell(
    actor: ActorContext,
    project: ProjectRecord,
    payload: Record<string, unknown>,
  ): void {
    void this.ctx.events
      .emit({
        event_type: PLATFORM_EVENT.WORK_UPDATED,
        actor,
        space_id: project.space_id,
        object_uri: projectUri(project.space_id, project.project_id),
        payload: { project_id: project.project_id, ...payload },
      })
      .catch(() => undefined)
  }
}
