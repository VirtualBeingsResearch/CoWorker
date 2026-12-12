/**
 * What the `work` module shares: reading what callers send, and what an
 * account may do in a project.
 *
 * A project is a container the way a document collection is. Its rule says
 * which Tags see it and what a member may do in it, and a single-object grant
 * on an item reaches that item alone. The decision is the same for every
 * account: `ActorContext.kind` is never read here.
 */
import { actorOf, type ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import type { PlatformModuleContext } from '../kernel/modules.js'
import { effectivePermissions, type EvaluationInput } from '../permission/evaluator.js'
import {
  permissionImplies,
  type PermissionContainer,
  type PermissionLevel,
  type SpaceSnapshot,
} from '../permission/model.js'
import { findSpaceMember } from '../permission/model.js'
import type { ContainerPermission } from '../storage/documents.js'
import {
  STATUS_CATEGORIES,
  WORK_TYPES,
  type ProjectRecord,
  type StatusCategory,
  type WorkItemRecord,
  type WorkPriority,
  type WorkflowState,
} from '../storage/work.js'
import { objectUri, projectUri, spaceUri } from '../uri.js'

export { STATUS_CATEGORIES, WORK_TYPES }
export { PRIORITIES } from '../storage/work.js'
export type { ContainerPermission, StatusCategory, WorkItemRecord, WorkPriority, WorkflowState }

/** Whether a value is a JSON object, which is what a record a caller sent is read as. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Text that is text, and not longer than it may be. */
export const text = (value: unknown, parameter: string, max: number): string => {
  if (typeof value !== 'string') throw PlatformError.invalid(parameter, 'not_text')
  if (value.length > max) throw PlatformError.invalid(parameter, 'too_long')
  return value
}

/** Text that has to say something. */
export const needed = (value: unknown, parameter: string, max: number): string => {
  const flat = text(value, parameter, max).trim()
  if (!flat.length) throw PlatformError.invalid(parameter, 'empty')
  return flat
}

/** Text that may be left out, and that is nothing when it was only whitespace. */
export const optional = (value: unknown, parameter: string, max: number): string | null => {
  if (value === undefined || value === null) return null
  const flat = text(value, parameter, max).trim()
  return flat.length ? flat : null
}

/** Text that may be left out or emptied, and that is `''` when it was. */
export const blankable = (value: unknown, parameter: string, max: number): string =>
  optional(value, parameter, max) ?? ''

/** A list, as a caller sent it. */
export const listOf = (value: unknown, parameter: string): unknown[] => {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw PlatformError.invalid(parameter, 'not_a_list')
  return value
}

/** A list of ids, each once. */
export const idList = (value: unknown, parameter: string, max = 200): string[] => {
  const list = listOf(value, parameter).map((id, at) => {
    if (typeof id !== 'string' || !id || id.length > 128)
      throw PlatformError.invalid(`${parameter}.${at}`, 'not_an_id')
    return id
  })
  if (list.length > max) throw PlatformError.invalid(parameter, 'too_many')
  return [...new Set(list)]
}

/** A JSON object, as a caller sent it. */
export const recordOf = (
  value: unknown,
  parameter: string,
  max = 16 * 1024,
): Record<string, unknown> => {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw PlatformError.invalid(parameter, 'not_an_object')
  if (JSON.stringify(value).length > max) throw PlatformError.invalid(parameter, 'too_long')
  return value
}

/** One of a fixed set of words. */
export function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  parameter: string,
  fallback: T,
): T {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !allowed.includes(value as T))
    throw PlatformError.invalid(parameter, 'unknown_value')
  return value as T
}

/** An instant, as ISO-8601 in UTC, or `null`. */
export const time = (value: unknown, parameter: string): string | null => {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    throw PlatformError.invalid(parameter, 'not_an_instant')
  return new Date(value as string).toISOString()
}

/** The levels a project's rule may hand to a member. Approving is given per Tag. */
export const CONTAINER_PERMISSIONS: readonly ContainerPermission[] = [
  'view',
  'comment',
  'suggest',
  'edit',
]

/** A whole number from `least` up. */
export const count = (value: unknown, parameter: string, least = 0): number => {
  if (value === undefined || value === null) return least
  if (!Number.isSafeInteger(value) || Number(value) < least)
    throw PlatformError.invalid(parameter, 'not_a_number')
  return Number(value)
}

/** The address of a work item. */
export const itemUri = (item: Pick<WorkItemRecord, 'space_id' | 'item_id'>): string =>
  objectUri('work', item.space_id, item.item_id)

/** The address of the document that is a work item's body. */
export const bodyUri = (item: Pick<WorkItemRecord, 'space_id' | 'description_doc_id'>): string =>
  objectUri('doc', item.space_id, item.description_doc_id)

export class WorkAccess {
  constructor(private readonly ctx: PlatformModuleContext) {}

  /** The Space, or `not_found` when this host does not have it. */
  async space(spaceId: string): Promise<SpaceSnapshot> {
    const space = await this.ctx.spaces.space(spaceId)
    if (!space) throw new PlatformError('not_found')
    return space
  }

  /** Whether the account administers the Space, which is where projects are made and removed. */
  async administers(actor: ActorContext, space: SpaceSnapshot): Promise<boolean> {
    return effectivePermissions({
      actor,
      space,
      container: {
        uri: spaceUri(space.space_id),
        access_tags: [],
        tag_match_mode: 'any',
        default_member_permission: 'view',
        tag_permissions: {},
      },
      grants: [],
      required: 'admin',
    }).has('admin')
  }

  /** The project, as the permission model reads its rule. */
  private containerOf(project: ProjectRecord): PermissionContainer {
    return {
      uri: projectUri(project.space_id, project.project_id),
      access_tags: project.access_tags,
      tag_match_mode: project.tag_match_mode,
      default_member_permission: project.default_member_permission,
      tag_permissions: project.tag_permissions,
    }
  }

  /** The question the permission model answers about a project, or about an item in it. */
  private async question(
    actor: ActorContext,
    project: ProjectRecord,
    within: readonly string[],
    required: PermissionLevel,
  ): Promise<EvaluationInput | null> {
    const space = await this.ctx.spaces.space(project.space_id)
    // A Space this host does not have is not a Space whose projects are here.
    if (!space) return null
    return {
      actor,
      space,
      container: this.containerOf(project),
      object_chain: [...within],
      grants: await this.ctx.repos.grants.list(project.space_id),
      required,
    }
  }

  /**
   * Which of a project's items the account may see, each decided as a request
   * to read it would be. Whoever may see the project sees its items, except
   * where a grant on one item says otherwise: that item is left out of a list
   * as it is refused on its own, and is not counted. The Space and its grants
   * are read once for them all.
   */
  async seen(
    actor: ActorContext,
    project: ProjectRecord,
    items: readonly WorkItemRecord[],
  ): Promise<boolean[]> {
    const space = await this.ctx.spaces.space(project.space_id)
    if (!space) return items.map(() => false)
    const grants = await this.ctx.repos.grants.list(project.space_id)
    return items.map((item) =>
      [
        ...effectivePermissions({
          actor,
          space,
          container: this.containerOf(project),
          object_chain: [itemUri(item)],
          grants,
          required: 'view',
        }),
      ].some((level) => permissionImplies(level, 'view')),
    )
  }

  /** What the account holds in a project, or on one item of it. An empty set means the project is not there to see. */
  async held(
    actor: ActorContext,
    project: ProjectRecord,
    within: readonly string[] = [],
  ): Promise<Set<PermissionLevel>> {
    const question = await this.question(actor, project, within, 'view')
    return question ? effectivePermissions(question) : new Set()
  }

  async may(
    actor: ActorContext,
    project: ProjectRecord,
    required: PermissionLevel,
    within: readonly string[] = [],
  ): Promise<boolean> {
    for (const level of await this.held(actor, project, within))
      if (permissionImplies(level, required)) return true
    return false
  }

  /** Refuses with what the account would have needed, and says nothing about whether the project is there. */
  async need(
    actor: ActorContext,
    project: ProjectRecord,
    required: PermissionLevel,
    within: readonly string[] = [],
  ): Promise<void> {
    if (!(await this.may(actor, project, required, within))) throw PlatformError.denied(required)
  }

  /** The project, when it is this Space's. Anything else is not found. */
  async project(spaceId: string, projectId: string): Promise<ProjectRecord> {
    const project = await this.ctx.repos.projects.getProject(projectId)
    if (!project || project.space_id !== spaceId) throw new PlatformError('not_found')
    return project
  }

  /** The project an item is in. */
  async projectOfItem(item: WorkItemRecord): Promise<ProjectRecord> {
    const project = await this.ctx.repos.projects.getProject(item.project_id)
    // An item without its project is not a thing to answer for.
    if (!project || project.space_id !== item.space_id) throw new PlatformError('not_found')
    return project
  }

  /** The item, when it is this Space's. */
  async item(spaceId: string, itemId: string): Promise<WorkItemRecord> {
    const item = await this.ctx.repos.works.getItem(itemId)
    if (!item || item.space_id !== spaceId) throw new PlatformError('not_found')
    return item
  }

  /** What the account may do with an item. An archived item is read, and only whoever administers the Space changes it. */
  async mayWith(
    actor: ActorContext,
    item: WorkItemRecord,
    required: PermissionLevel,
  ): Promise<boolean> {
    const project = await this.projectOfItem(item)
    if (!item.archived_at) return this.may(actor, project, required, [itemUri(item)])
    const held = await this.held(actor, project, [itemUri(item)])
    return required === 'view'
      ? [...held].some((level) => permissionImplies(level, 'view'))
      : held.has('admin')
  }

  async needWith(
    actor: ActorContext,
    item: WorkItemRecord,
    required: PermissionLevel,
  ): Promise<void> {
    if (!(await this.mayWith(actor, item, required))) throw PlatformError.denied(required)
  }

  /** The ids, each of which has to be a Tag of the Space. */
  tags(space: SpaceSnapshot, value: unknown, parameter: string): string[] {
    const ids = idList(value, parameter)
    for (const id of ids)
      if (!space.tags.some((tag) => tag.tag_id === id))
        throw PlatformError.invalid(parameter, 'unknown_tag')
    return ids
  }

  /** The accounts an item is assigned to. Each has to be an active account of this host that is in the Space. */
  async assignees(space: SpaceSnapshot, value: unknown): Promise<string[]> {
    const ids = idList(value, 'assignee_ids', 100)
    for (const id of ids) {
      const account = await this.ctx.repos.accounts.getAccount(id)
      // An account that cannot see the Space cannot be given work in it.
      if (!account || account.status !== 'active' || !findSpaceMember(space, actorOf(account)))
        throw PlatformError.invalid('assignee_ids', 'not_a_member')
    }
    return ids
  }
}
