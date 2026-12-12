/**
 * A Space opened on a host, and governed there, for an account whose
 * platform this host is.
 *
 * The Space is `im-proto`'s, made the way every Space is made: by its
 * `RoomService`, kept in its record, governed by nothing else (see
 * `ImSpaceSource`). What the platform adds is only who may ask. An account is
 * an actor of the node that is its platform, and on that node alone, so the
 * account that asks owns the Space as `<account_id>@<node_id>` — the one
 * member id every Space knows it by.
 *
 * A host that keeps no `RoomService` of its own opens and governs nothing,
 * and says so through `host_capability_unavailable` rather than failing later.
 */
import { RoomError, type RoomService } from '@virtualbeings/im-proto/node'
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import { spaceSnapshotOf, type SpaceNaming, type SpaceSnapshot } from '../permission/model.js'
import type { SpaceAccess } from './actors.js'
import { snapshotOf, spaceRebuilderOf } from './migration/snapshot.js'
import type { PlatformMigrationOptions } from './migration/service.js'

/** How long a Space's name is, as `im-proto` keeps it. */
export const SPACE_NAME_MAX_LENGTH = 120

/** An action of `im-proto`'s on a Space, as it names it: `space.tag.create`, `space.member.set_tags`. */
export const SPACE_ACTION = /^space\.[a-z_]{1,12}(?:\.[a-z_]{1,16}){0,2}$/

/** The actions of `im-proto`'s on a Space that read it and change nothing. A Space that is moving out is still asked these. */
export const SPACE_READ_ACTIONS: ReadonlySet<string> = new Set([
  'space.info',
  'space.members.list',
  'space.tag.list',
  'space.list_rooms',
])

/**
 * What `im-proto` answered an action with, as the platform says it.
 *
 * A refusal is raised in the platform's own words; what is left is what
 * `im-proto` gives the actor — a Tag, a member list, an invite's ticket.
 */
export interface SpaceActionDone {
  result: Record<string, unknown>
  /** The Space as it is now. */
  space: SpaceSnapshot
  /** The state version the action left the Space at, when it changed it. */
  changed_to: number | null
}

export interface OpenSpaceInput {
  name: string
  /** Whether members may see one another. `im-proto`'s own default when left out. */
  members_visible?: boolean
}

export interface SpaceOpener {
  /** Opens a Space the account owns on this host. */
  open(actor: ActorContext, input: OpenSpaceInput): Promise<SpaceSnapshot>
}

export interface SpaceGovernor {
  /** Carries out one of `im-proto`'s `space.*` actions as the account, which is asked by `im-proto` whether it may. */
  act(
    actor: ActorContext,
    spaceId: string,
    action: string,
    params: Record<string, unknown>,
  ): Promise<SpaceActionDone>
}

export interface SpaceHost {
  rooms: RoomService
  node_id: string
  /**
   * How the node names the accounts it is the platform of, when it does not
   * name them by their account ids (see `SpaceNaming`). Left out, an account
   * acts under its own id.
   */
  naming?: SpaceNaming
}

/** The name `im-proto` knows the account by on this host. */
const actorName = (host: SpaceHost, actor: ActorContext): string =>
  host.naming?.actorOf(actor.account_id) ?? actor.account_id

/** What a host without a `RoomService` cannot do, named for a client. */
type SpaceCapability = 'open_space' | 'govern_space' | 'space_migration'

export function spaceOpenerOf(host: SpaceHost): SpaceOpener {
  return {
    async open(actor, input) {
      // An account acts only on the node that is its platform.
      if (actor.home_platform_node_id !== host.node_id) notHere('open_space')
      const name = input.name.trim()
      if (!name || name.length > SPACE_NAME_MAX_LENGTH)
        throw PlatformError.invalid('name', 'not_a_space_name')
      let roomId: string
      try {
        const view = await host.rooms.create({
          kind: 'space',
          name,
          actor: actorName(host, actor),
          ...(input.members_visible === undefined
            ? {}
            : { members_visible: input.members_visible }),
        })
        roomId = view.room_id
      } catch (error) {
        throw said(error, 'open', 'open_space')
      }
      const record = host.rooms.hostedRoom(roomId)
      if (!record || record.kind !== 'space')
        throw new PlatformError('internal_error', { message: 'The Space was not kept' })
      return spaceSnapshotOf(record, host.naming)
    },
  }
}

/**
 * The actions the platform carries out itself and not one at a time, because
 * its own state — documents, items, files — moves or goes with the Space.
 */
const PLATFORM_OWN = new Set(['space.migrate'])

/**
 * What a host that keeps a `RoomService` gives to moves of a Space: the node
 * its accounts are actors of, the Space as `im-proto` keeps it, and the way a
 * Space is put back as `im-proto`'s own. A host spreads this into the
 * platform's `migration` options, beside where bundles are kept. The node's
 * accounts are given too, when it has tied them to itself: an account made
 * for a bundle has to be an actor of the node before it is made a member.
 */
export function migrationHostOf(
  host: SpaceHost,
  /** The node's accounts, to be read again before a Space is put back. Given by a host that ties its node to its accounts (see `spaceAccessOf`). */
  access?: Pick<SpaceAccess, 'refresh'>,
): Pick<PlatformMigrationOptions, 'imNodeId' | 'snapshot' | 'hasRoom' | 'rebuild' | 'refresh'> {
  return {
    imNodeId: host.node_id,
    ...(access ? { refresh: () => access.refresh() } : {}),
    snapshot: async (spaceId) => {
      const record = host.rooms.hostedRoom(spaceId)
      return record?.kind === 'space' ? snapshotOf(record, host.naming) : undefined
    },
    hasRoom: async (spaceId) => host.rooms.hostedRoom(spaceId) !== undefined,
    rebuild: spaceRebuilderOf(host),
  }
}

export function spaceGovernorOf(host: SpaceHost): SpaceGovernor {
  return {
    async act(actor, spaceId, action, params) {
      if (actor.home_platform_node_id !== host.node_id) notHere('govern_space')
      if (PLATFORM_OWN.has(action))
        throw new PlatformError('host_capability_unavailable', {
          details: { capability: 'space_migration' },
        })
      const before = host.rooms.hostedRoomVersion(spaceId)
      let data: Record<string, unknown>
      try {
        data = await host.rooms.action({
          room_id: spaceId,
          host_node_id: host.node_id,
          actor: actorName(host, actor),
          action,
          params,
        })
      } catch (error) {
        throw said(error, action, 'govern_space')
      }
      // `im-proto` answers a refusal as data, and does not throw it.
      const { status, error_code } = data
      if (status === 'rejected')
        throw said(
          new RoomError(typeof error_code === 'string' ? error_code : 'invalid_params'),
          action,
          'govern_space',
        )
      const record = host.rooms.hostedRoom(spaceId)
      if (!record || record.kind !== 'space') throw new PlatformError('not_found')
      return {
        result: data,
        space: spaceSnapshotOf(record, host.naming),
        changed_to: record.room_state_version === before ? null : record.room_state_version,
      }
    },
  }
}

function notHere(capability: SpaceCapability): never {
  throw new PlatformError('host_capability_unavailable', { details: { capability } })
}

/** What `im-proto` refused, in the platform's own words. Anything else is not ours to put words to. */
function said(error: unknown, action: string, capability: SpaceCapability): PlatformError {
  if (!(error instanceof RoomError)) throw error
  switch (error.code) {
    case 'unknown_local_actor':
    case 'forbidden':
    case 'not_room_member':
      return PlatformError.denied(action)
    case 'host_disabled':
      return new PlatformError('host_capability_unavailable', { details: { capability } })
    case 'room_not_found':
    case 'room_deleted':
    case 'wrong_host':
    case 'room_migrated':
      return new PlatformError('not_found')
    case 'upstream_unreachable':
      return new PlatformError('upstream_unreachable')
    case 'invalid_params':
      return PlatformError.invalid('params', 'refused')
    default:
      return PlatformError.invalid('room', error.code)
  }
}
