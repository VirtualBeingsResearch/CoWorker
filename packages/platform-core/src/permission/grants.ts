/**
 * Single-object grants and the service that answers permission questions with
 * them. Every module asks here; none keeps an access rule of its own.
 */
import { PlatformError } from '../errors.js'
import type { ActorContext } from '../account.js'
import {
  evaluatePermission,
  previewByTags,
  type EvaluationInput,
  type PreviewEntry,
  type PreviewResource,
} from './evaluator.js'
import type { ObjectGrant, PermissionContainer, PermissionLevel } from './model.js'
import type { SpaceReader } from './spaceSource.js'

/** The `object_grants` table: exceptions to what a container rule gives. */
export interface ObjectGrantStore {
  list(spaceId: string): Promise<ObjectGrant[]>
  put(grant: ObjectGrant): Promise<void>
  delete(spaceId: string, grantId: string): Promise<boolean>
  /** Removes every grant on one object, as when the object is deleted. */
  deleteForObject(spaceId: string, objectUri: string): Promise<number>
}

export class InMemoryObjectGrantStore implements ObjectGrantStore {
  private readonly rows = new Map<string, ObjectGrant>()

  async list(spaceId: string): Promise<ObjectGrant[]> {
    return [...this.rows.values()].filter((grant) => grant.space_id === spaceId)
  }
  async put(grant: ObjectGrant): Promise<void> {
    this.rows.set(grant.grant_id, structuredClone(grant))
  }
  async delete(spaceId: string, grantId: string): Promise<boolean> {
    const grant = this.rows.get(grantId)
    return grant?.space_id === spaceId ? this.rows.delete(grantId) : false
  }
  async deleteForObject(spaceId: string, objectUri: string): Promise<number> {
    let removed = 0
    for (const [grantId, grant] of this.rows)
      if (grant.space_id === spaceId && grant.object_uri === objectUri) {
        this.rows.delete(grantId)
        removed += 1
      }
    return removed
  }
}

export interface PermissionQuestion {
  actor: ActorContext
  space_id: string
  container: PermissionContainer
  object_chain?: readonly string[]
  required: PermissionLevel
}

export interface PermissionServiceOptions {
  spaces: SpaceReader
  grants: ObjectGrantStore
  now?: () => number
}

export class PermissionService {
  constructor(private readonly options: PermissionServiceOptions) {}

  private async question(question: PermissionQuestion): Promise<EvaluationInput> {
    const space = await this.options.spaces.space(question.space_id)
    // Neither answer says whether the Space exists: a caller who cannot see it
    // is told it is not here.
    if (!space) throw new PlatformError('space_route_unknown')
    if (space.deleted) throw new PlatformError('not_found')
    return {
      actor: question.actor,
      space,
      container: question.container,
      grants: await this.options.grants.list(question.space_id),
      required: question.required,
      ...(question.object_chain ? { object_chain: question.object_chain } : {}),
      ...(this.options.now ? { now: this.options.now() } : {}),
    }
  }

  async evaluate(question: PermissionQuestion): Promise<boolean> {
    return evaluatePermission(await this.question(question))
  }

  /** Answers `permission_denied` when the actor may not do `required`. */
  async require(question: PermissionQuestion): Promise<void> {
    if (!(await this.evaluate(question))) throw PlatformError.denied(question.required)
  }

  async preview(
    spaceId: string,
    tagIds: readonly string[],
    resources: readonly PreviewResource[],
  ): Promise<PreviewEntry[]> {
    const space = await this.options.spaces.space(spaceId)
    if (!space) throw new PlatformError('space_route_unknown')
    if (space.deleted) throw new PlatformError('not_found')
    return previewByTags(
      space,
      tagIds,
      resources,
      await this.options.grants.list(spaceId),
      this.options.now?.(),
    )
  }
}
