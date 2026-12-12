/**
 * Decides what an account may do with one object of a Space.
 *
 * The decision is the same for every account. `AccountKind` is never read here:
 * a human and an agent with the same role and Tags get the same answer.
 */
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import {
  PERMISSION_LEVELS,
  findSpaceMember,
  inheritFromContainer,
  isGrantActive,
  permissionImplies,
  spaceLeaving,
  spaceMoved,
  type ObjectGrant,
  type PermissionContainer,
  type PermissionLevel,
  type SpaceMemberSnapshot,
  type SpaceSnapshot,
} from './model.js'

export interface EvaluationInput {
  actor: ActorContext
  space: SpaceSnapshot
  container: PermissionContainer
  /**
   * The object and its parents, nearest first, as in `document → parent
   * document → collection`. Defaults to the container alone.
   */
  object_chain?: readonly string[]
  /** Every grant of the Space; the ones that apply are selected below. */
  grants: readonly ObjectGrant[]
  required: PermissionLevel
  now?: number
  /** Replaces the lookup of the actor in the Space, for a what-if preview. */
  member?: SpaceMemberSnapshot
}

/**
 * The grants that apply to an object: the unexpired ones on the nearest object
 * of its chain that has any. A grant on a collection therefore reaches every
 * document inside it that carries no grant of its own.
 */
export function collectActiveGrants(
  chain: readonly string[],
  grants: readonly ObjectGrant[],
  now = Date.now(),
): ObjectGrant[] {
  const layers = new Map<string, ObjectGrant[]>()
  for (const grant of grants) {
    if (!isGrantActive(grant, now)) continue
    layers.set(grant.object_uri, [...(layers.get(grant.object_uri) ?? []), grant])
  }
  const active: ObjectGrant[] = []
  for (const uri of chain) {
    const layer = layers.get(uri)
    if (!layer?.length) continue
    active.push(...layer)
    // A restrict layer cuts inheritance and replaces ancestor grants; a plain grant on a child
    // must not hide an ancestor's restrict lock.
    if (layer.some((grant) => grant.override_mode === 'restrict')) break
  }
  return active
}

/** The levels the grants name the caller in, whether by account, by Tag or by share link. */
export function matchGrantsForActor(
  grants: readonly ObjectGrant[],
  actor: Pick<ActorContext, 'account_id' | 'public_links'>,
  tagIds: readonly string[],
): PermissionLevel[] {
  const levels: PermissionLevel[] = []
  for (const grant of grants) {
    const named =
      (grant.principal_type === 'account' && grant.principal_id === actor.account_id) ||
      (grant.principal_type === 'tag' && tagIds.includes(grant.principal_id)) ||
      (grant.principal_type === 'public_link' && actor.public_links?.includes(grant.principal_id))
    if (named) levels.push(grant.permission)
  }
  return levels
}

/**
 * The levels the actor holds here. Each is enough on its own: `edit` covers
 * `suggest`, `comment` and `view`. An empty set means the object is invisible.
 */
export function effectivePermissions(input: EvaluationInput): Set<PermissionLevel> {
  // A Space that is moving, or has moved, is asked of no level. Whoever asks
  // is told why — even the owner — because nothing written here would move
  // with the Space, and what has moved is not here to be read.
  const { moving } = input.space
  if (moving?.state === 'gone') throw spaceMoved(input.space.space_id, moving)
  if (moving?.state === 'coming') throw new PlatformError('not_found')
  if (moving?.state === 'leaving' && input.required !== 'view')
    throw spaceLeaving(input.space.space_id)

  const member = input.member ?? findSpaceMember(input.space, input.actor)
  const held = new Set<PermissionLevel>()

  // 1. The Owner is never shut out: the Space must always stay governable.
  if (member?.role === 'owner') return new Set<PermissionLevel>(['admin'])

  // The object and its parents, nearest first, end with the container itself:
  // an entry on the container reaches every object inside it that has none.
  const chain = [...new Set([...(input.object_chain ?? []), input.container.uri])]
  const grants = collectActiveGrants(chain, input.grants, input.now)
  const explicit = matchGrantsForActor(grants, input.actor, member?.tag_ids ?? [])

  // 2. A `restrict` entry cuts the inheritance on this object. Only what is
  //    written for the caller applies, and it applies to an admin as well.
  if (grants.some((grant) => grant.override_mode === 'restrict')) return new Set(explicit)

  // 3. Without a restriction an admin has every capability.
  if (member?.role === 'admin') return new Set<PermissionLevel>(['admin'])

  // 4. A member inherits from the container rule. A caller outside the Space
  //    inherits nothing and has only what a grant gives.
  if (member)
    for (const level of inheritFromContainer(input.container, member.tag_ids)) held.add(level)
  for (const level of explicit) held.add(level)
  return held
}

/** Whether the actor may perform an action that needs `required`. */
export function evaluatePermission(input: EvaluationInput): boolean {
  for (const level of effectivePermissions(input))
    if (permissionImplies(level, input.required)) return true
  return false
}

/** Whether the actor can see the object at all. */
export function canSee(input: Omit<EvaluationInput, 'required'>): boolean {
  return evaluatePermission({ ...input, required: 'view' })
}

export interface PreviewResource {
  uri: string
  container: PermissionContainer
}

export interface PreviewEntry {
  uri: string
  visible: boolean
  /** The levels the member would hold, from `view` to `admin`. */
  permissions: PermissionLevel[]
}

/**
 * What a member holding exactly `tagIds` would see and could do in each
 * resource. It runs the same decision as a real request, so the answer is what
 * that member later gets. Only a Space owner or admin may ask for it.
 */
export function previewByTags(
  space: SpaceSnapshot,
  tagIds: readonly string[],
  resources: readonly PreviewResource[],
  grants: readonly ObjectGrant[] = [],
  now = Date.now(),
): PreviewEntry[] {
  /** What a member holding exactly `tagIds` holds in one thing of the Space. */
  const holds = (
    container: PermissionContainer,
    chain: readonly string[] | undefined,
  ): Set<PermissionLevel> =>
    effectivePermissions({
      actor: { account_id: 'preview', home_platform_node_id: 'preview', kind: 'human' },
      space,
      container,
      object_chain: chain,
      grants,
      required: 'view',
      member: {
        member_id: 'preview',
        actor: 'preview',
        node_id: 'preview',
        role: 'member',
        tag_ids: tagIds,
      },
      now,
    })
  const seen = (held: Set<PermissionLevel>): boolean =>
    // A held level covers those below it: holding `edit` means the object can be seen.
    [...held].some((level) => permissionImplies(level, 'view'))
  const entries: PreviewEntry[] = resources.map((resource) => {
    const held = holds(
      resource.container,
      resource.uri === resource.container.uri ? undefined : [resource.uri],
    )
    return {
      uri: resource.uri,
      visible: seen(held),
      permissions: PERMISSION_LEVELS.filter((level) => held.has(level)),
    }
  })
  // A chat follows the rule the Space states for it, read as the IM module
  // reads it for an account — a grant on the chat included — and nothing more
  // is done to it from here: whoever passes its Tags sees it and speaks in it.
  // It is said once, here, and is not among the resources.
  for (const child of space.children) {
    const uri = `obj:im:${space.space_id}:${child.room_id}`
    const held = holds(
      {
        uri,
        access_tags: child.access_tags,
        tag_match_mode: child.tag_match_mode,
        default_member_permission: 'comment',
        tag_permissions: {},
      },
      [uri],
    )
    entries.push({
      uri,
      visible: seen(held),
      permissions: PERMISSION_LEVELS.filter((level) => held.has(level)),
    })
  }
  return entries
}
