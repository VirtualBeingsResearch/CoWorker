/**
 * The permission model: visibility (who can see a container) times capability
 * (what they can do in it).
 *
 * The roles and the Tag dictionary belong to the one `im-proto` Space. This
 * module only reads them. It adds two things of its own: the container rule
 * (which Tags a collection, project or drive folder is visible for) and the
 * single-object grants that override it.
 */
import { memberId } from '@virtualbeings/im-proto/node'
import type { MemberRole, RoomRecord } from '@virtualbeings/im-proto/node'
import type { ActorContext } from '../account.js'

export const PERMISSION_LEVELS = ['view', 'comment', 'suggest', 'edit', 'approve', 'admin'] as const
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number]
/** The levels a container may hand down to its members. */
export type InheritablePermission = Exclude<PermissionLevel, 'approve' | 'admin'>

const GRANTED_BY: Record<PermissionLevel, readonly PermissionLevel[]> = {
  view: ['view'],
  comment: ['view', 'comment'],
  suggest: ['view', 'comment', 'suggest'],
  edit: ['view', 'comment', 'suggest', 'edit'],
  // Reviewing is its own capability: it lets a reviewer read and discuss, not rewrite.
  approve: ['view', 'comment', 'approve'],
  admin: PERMISSION_LEVELS,
}

/** Whether holding `held` is enough for an action that needs `required`. */
export function permissionImplies(held: PermissionLevel, required: PermissionLevel): boolean {
  return GRANTED_BY[held].includes(required)
}

const RANK: Record<PermissionLevel, number> = {
  view: 0,
  comment: 1,
  suggest: 2,
  edit: 3,
  approve: 4,
  admin: 5,
}

/** The strongest of the levels an actor holds, in the order `view` to `admin`. */
export function highestPermission(held: Iterable<PermissionLevel>): PermissionLevel | null {
  let best: PermissionLevel | null = null
  for (const level of held) if (best === null || RANK[level] > RANK[best]) best = level
  return best
}

/** A read-only copy of the parts of an `im-proto` Space record the model reads. */
export interface SpaceSnapshot {
  space_id: string
  name: string
  host_node_id: string
  room_state_version: number
  deleted: boolean
  owner_member_id: string
  members_visible: boolean
  tags: ReadonlyArray<{ tag_id: string; name: string }>
  members: ReadonlyArray<SpaceMemberSnapshot>
  children: ReadonlyArray<SpaceChildSnapshot>
}

export interface SpaceMemberSnapshot {
  member_id: string
  actor: string
  node_id: string
  role: MemberRole
  tag_ids: readonly string[]
}

export interface SpaceChildSnapshot {
  room_id: string
  host_node_id: string
  name: string
  kind: Exclude<RoomRecord['kind'], 'space'>
  access_tags: readonly string[]
  tag_match_mode: 'any' | 'all'
}

export function spaceSnapshotOf(record: RoomRecord): SpaceSnapshot {
  return {
    space_id: record.room_id,
    name: record.name,
    host_node_id: record.host_node_id,
    room_state_version: record.room_state_version,
    deleted: record.deleted === true,
    owner_member_id: record.owner_member_id,
    members_visible: record.members_visible,
    tags: record.tags.map((tag) => ({ tag_id: tag.tag_id, name: tag.name })),
    members: record.members.map((member) => ({
      member_id: member.member_id,
      actor: member.actor,
      node_id: member.node_id,
      role: member.role,
      tag_ids: [...member.tag_ids],
    })),
    children: record.children.map((child) => ({
      room_id: child.room_id,
      host_node_id: child.host_node_id,
      name: child.name,
      kind: child.kind,
      access_tags: [...child.access_tags],
      tag_match_mode: child.tag_match_mode,
    })),
  }
}

/**
 * The account's one member record in the Space.
 *
 * The lookup uses the full `<account_id>@<home_platform_node_id>` member id and
 * never the actor name alone: an unrelated node is free to call one of its own
 * actors `acc_...`, and that must not read as the account.
 */
export function findSpaceMember(
  space: Pick<SpaceSnapshot, 'members'>,
  actor: Pick<ActorContext, 'account_id' | 'home_platform_node_id'>,
): SpaceMemberSnapshot | undefined {
  let id: string
  try {
    id = memberId(actor.account_id, actor.home_platform_node_id)
  } catch {
    return undefined
  }
  return space.members.find((member) => member.member_id === id)
}

/** The rule a container states for its members. */
export interface PermissionContainer {
  uri: string
  /** Referenced `im-proto` Tag ids. Empty means every member can see the container. */
  access_tags: readonly string[]
  tag_match_mode: 'any' | 'all'
  default_member_permission: InheritablePermission
  /** Optional per-Tag levels, keyed by Tag id, that replace the default for members holding them. */
  tag_permissions: Readonly<Record<string, PermissionLevel>>
}

export const tagMatchModes = ['any', 'all'] as const
export type TagMatchMode = (typeof tagMatchModes)[number]

/** Whether a member holding `tagIds` passes a container's visibility rule. */
export function matchesContainerAccessTags(
  accessTags: readonly string[],
  mode: TagMatchMode,
  tagIds: readonly string[],
): boolean {
  if (!accessTags.length) return true
  return mode === 'all'
    ? accessTags.every((tag) => tagIds.includes(tag))
    : accessTags.some((tag) => tagIds.includes(tag))
}

/** The levels a container's rule hands to a member, or an empty set when it hides the container. */
export function inheritFromContainer(
  container: PermissionContainer,
  tagIds: readonly string[],
): Set<PermissionLevel> {
  const inherited = new Set<PermissionLevel>()
  if (!matchesContainerAccessTags(container.access_tags, container.tag_match_mode, tagIds))
    return inherited
  const matched = Object.entries(container.tag_permissions)
    .filter(([tag]) => tagIds.includes(tag))
    .map(([, level]) => level)
  for (const level of matched.length ? matched : [container.default_member_permission])
    inherited.add(level)
  return inherited
}

/** A single-object exception to what the container rule would give. */
export interface ObjectGrant {
  grant_id: string
  space_id: string
  object_uri: string
  principal_type: 'account' | 'tag' | 'public_link'
  /** An account id, an `im-proto` Tag id, or the hash of a share link. */
  principal_id: string
  /**
   * `grant` adds to what the container rule gives. `restrict` replaces it: on
   * that object only the entries written for it apply.
   */
  override_mode: 'grant' | 'restrict'
  permission: PermissionLevel
  expires_at: string | null
  created_by: string
  created_at: string
}

export function isGrantActive(grant: Pick<ObjectGrant, 'expires_at'>, now = Date.now()): boolean {
  return grant.expires_at === null || Date.parse(grant.expires_at) > now
}
