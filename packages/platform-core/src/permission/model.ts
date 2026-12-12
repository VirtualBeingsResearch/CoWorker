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
import type { JWK } from 'jose'
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'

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

/** What an account holds, written out in full: every level that what it holds implies. */
export function impliedLevels(held: Iterable<PermissionLevel>): PermissionLevel[] {
  const owned = [...held]
  return PERMISSION_LEVELS.filter((level) => owned.some((each) => permissionImplies(each, level)))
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

/** A host as a move of a Space names it: by its domain and by its `im-proto` node. */
export interface SpaceHostSaid {
  readonly host_domain: string
  readonly im_node_id: string
}

/**
 * What is going on with a move of the Space to another host, as the host it
 * is on has it written down. Nothing of it is `im-proto`'s: the record does
 * not know of a move until the host it left is told that the Space is
 * elsewhere.
 */
export type SpaceMoving =
  /** The Space was read into a bundle. Nothing more is written in it here, unless the move is given up. */
  | { readonly state: 'leaving' }
  /** A bundle of the Space is being taken in here, and the Space is not here yet. */
  | { readonly state: 'coming' }
  | {
      readonly state: 'gone'
      /** Where the Space went and where it is reached, when the host that has it said so in a receipt this host checked. */
      readonly to?: SpaceHostSaid & { readonly public_url: string | null }
      readonly from?: SpaceHostSaid
      readonly moved_at?: string
      readonly bundle_sha256?: string
      /** What the host that has the Space signed, and the key it is checked with. */
      readonly receipt?: string
      readonly key?: JWK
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
  /** That the Space is moving to another host, or has moved. Left out when nothing of the kind is going on. */
  readonly moving?: SpaceMoving
}

/**
 * The refusal of what asks for a Space that has moved. It says where the
 * Space went, on the word of the host that has it.
 */
export function spaceMoved(
  spaceId: string,
  moving: Extract<SpaceMoving, { state: 'gone' }> | null,
): PlatformError {
  return new PlatformError('space_host_mismatch', {
    details: {
      space_id: spaceId,
      ...(moving
        ? {
            ...(moving.to ? { to: moving.to } : {}),
            ...(moving.from ? { from: moving.from } : {}),
            ...(moving.moved_at ? { moved_at: moving.moved_at } : {}),
            ...(moving.bundle_sha256 ? { bundle_sha256: moving.bundle_sha256 } : {}),
            ...(moving.receipt ? { receipt: moving.receipt } : {}),
            ...(moving.key ? { key: moving.key } : {}),
          }
        : {}),
    },
  })
}

/** The refusal of a write to a Space that is moving out: nothing written from here on would move with it. */
export function spaceLeaving(spaceId: string): PlatformError {
  return new PlatformError('space_migration_pending', { details: { space_id: spaceId } })
}

/**
 * What is refused in a Space that is moving, or `null` when nothing is: a
 * Space that has moved is asked of nothing, one that is moving out is written
 * to by nobody, and one that is not here yet is not here. Whoever is not in
 * the Space is not told of it, here or anywhere: the caller answers them first.
 */
export function movingRefusal(space: SpaceSnapshot, writes: boolean): PlatformError | null {
  const { moving } = space
  if (!moving) return null
  if (moving.state === 'gone') return spaceMoved(space.space_id, moving)
  if (moving.state === 'coming') return new PlatformError('not_found')
  return writes ? spaceLeaving(space.space_id) : null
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

/**
 * How a host that names its actors itself is read by the platform.
 *
 * An account of a host is an actor of its `im-proto` node. On most hosts the
 * two are the same word, the account id. A host whose node had actors before
 * it had accounts — a desktop that has always spoken as `default` — says here
 * which account each of its actors is, and the platform reads every Space
 * with its own names in it, and acts in `im-proto` with the node's.
 */
export interface SpaceNaming {
  /** The node whose actors are named. An actor of another node is never read as an account. */
  node_id: string
  /** The account an actor of the node is, or `undefined` when it is nobody's. */
  accountOf(actor: string): string | undefined
  /** The actor the node knows an account of its own by. */
  actorOf(accountId: string): string
}

/** The member as the platform names it: by the account it is, when the host says who that is. */
const memberOf = (
  member: RoomRecord['members'][number],
  naming: SpaceNaming | undefined,
): SpaceMemberSnapshot => {
  const account =
    naming && member.node_id === naming.node_id ? naming.accountOf(member.actor) : undefined
  const actor = account ?? member.actor
  return {
    member_id: `${actor}@${member.node_id}`,
    actor,
    node_id: member.node_id,
    role: member.role,
    tag_ids: [...member.tag_ids],
  }
}

export function spaceSnapshotOf(record: RoomRecord, naming?: SpaceNaming): SpaceSnapshot {
  const members = record.members.map((member) => memberOf(member, naming))
  // The owner is the member `im-proto` names, read as the platform names it.
  const owner = record.members.findIndex(({ member_id }) => member_id === record.owner_member_id)
  return {
    space_id: record.room_id,
    name: record.name,
    host_node_id: record.host_node_id,
    room_state_version: record.room_state_version,
    deleted: record.deleted === true,
    owner_member_id: members[owner]?.member_id ?? record.owner_member_id,
    members_visible: record.members_visible,
    tags: record.tags.map((tag) => ({ tag_id: tag.tag_id, name: tag.name })),
    members,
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
