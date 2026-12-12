/**
 * The Space as `im-proto` keeps it, read once to be put back.
 *
 * Nothing of this is the platform's to keep. It is a reading of `im-proto`'s
 * own record when a Space leaves a host, and on the host that takes the Space
 * in it is handed to `im-proto` again — through the same actions an owner
 * would ask for, one at a time, so that the record on the new host is
 * `im-proto`'s as much as the one on the old host was. The platform writes
 * no Space, no member and no Tag anywhere but through `im-proto`.
 *
 * What is not read, and does not move: the messages. `im-proto` has no way
 * to put a history back, and none is invented beside it. A chat of the Space
 * is put back as the chat it was and starts empty; what was said in it stays
 * where it was said.
 *
 * A Space is not always put back with everybody in it. An account the new
 * host cannot act as is not made a member, and a member of another node is
 * invited again rather than made, since only that node can say yes. What
 * could not be done is returned to the owner, and not hidden.
 */
import { IM_NODE_ID_PATTERN } from '@virtualbeings/im-proto'
import {
  RoomError,
  memberId,
  type ActorMember,
  type MemberRole,
  type RoomKind,
  type RoomRecord,
} from '@virtualbeings/im-proto/node'
import type { ActorContext } from '../../account.js'
import { PlatformError } from '../../errors.js'
import type { SpaceNaming } from '../../permission/model.js'
import type { SpaceHost } from '../spaces.js'
import { BundleFault } from './records.js'

/** A `room_id` as `im-proto` spells one, which is what a Space id is. */
export const ROOM_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/

export interface ImTagSnapshot {
  readonly tag_id: string
  readonly name: string
  readonly color?: string
  readonly description?: string
}

/** A member that is an account of the host that had the Space. */
export interface ImAccountMemberSnapshot {
  readonly account_id: string
  readonly role: MemberRole
  readonly tag_ids: readonly string[]
}

/** A member that is an actor of another node, or of the node and not an account. */
export interface ImOtherMemberSnapshot {
  readonly node_id: string
  readonly actor: string
  readonly role: MemberRole
  readonly tag_ids: readonly string[]
}

export interface ImChildSnapshot {
  readonly room_id: string
  /** The node that kept the chat. The host that takes the Space in makes it again only when that was the host that had it. */
  readonly host_node_id: string
  readonly kind: Exclude<RoomKind, 'space'>
  readonly name: string
  readonly access_tags: readonly string[]
  readonly tag_match_mode: 'any' | 'all'
  readonly order: number
}

/** The rules of the Space, as its owner last set them. */
export interface ImSpaceSettings {
  readonly allow_member_dm: boolean
  readonly read_receipts_enabled: boolean
  readonly post_policy: 'all' | 'admins_only'
  readonly invite_policy: 'all_members' | 'admins_only' | 'opt_in'
  readonly allow_comments: boolean
  readonly allow_multi_hop: boolean
  readonly slow_mode_seconds: number
  readonly voice_speak_policy: 'all' | 'admins_only' | 'request_to_speak'
  readonly max_attachment_bytes: number
}

export interface ImSpaceSnapshot {
  readonly space_id: string
  /** The node that kept the Space, and every chat of it that is said here to be kept by the host. */
  readonly host_node_id: string
  readonly name: string
  readonly description: string | null
  readonly members_visible: boolean
  readonly tags: readonly ImTagSnapshot[]
  /** The members that are accounts. The owner is among them. */
  readonly accounts: readonly ImAccountMemberSnapshot[]
  readonly others: readonly ImOtherMemberSnapshot[]
  readonly children: readonly ImChildSnapshot[]
  readonly settings: ImSpaceSettings
  readonly room_state_version: number
}

const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TAG_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const ROLES: readonly MemberRole[] = ['owner', 'admin', 'member']
const KINDS: readonly string[] = ['group', 'channel', 'voice']

/** Reads the Space as `im-proto` keeps it. Nothing in the record is changed. */
export function snapshotOf(record: RoomRecord, naming?: SpaceNaming): ImSpaceSnapshot {
  const accounts: ImAccountMemberSnapshot[] = []
  const others: ImOtherMemberSnapshot[] = []
  for (const member of record.members) {
    // An actor of the node the platform is of is an account, when the host says which.
    const account =
      member.node_id === record.host_node_id
        ? ((naming?.accountOf(member.actor) ?? member.actor) as string | undefined)
        : undefined
    if (account)
      accounts.push({ account_id: account, role: member.role, tag_ids: [...member.tag_ids] })
    else
      others.push({
        node_id: member.node_id,
        actor: member.actor,
        role: member.role,
        tag_ids: [...member.tag_ids],
      })
  }
  return {
    space_id: record.room_id,
    host_node_id: record.host_node_id,
    name: record.name,
    description: record.description ?? null,
    members_visible: record.members_visible,
    tags: record.tags.map(({ tag_id, name, color, description }) => ({
      tag_id,
      name,
      ...(color !== undefined ? { color } : {}),
      ...(description !== undefined ? { description } : {}),
    })),
    accounts,
    others,
    children: record.children.map((child) => ({
      room_id: child.room_id,
      host_node_id: child.host_node_id,
      kind: child.kind,
      name: child.name,
      access_tags: [...child.access_tags],
      tag_match_mode: child.tag_match_mode,
      order: child.order,
    })),
    settings: {
      allow_member_dm: record.allow_member_dm,
      read_receipts_enabled: record.read_receipts_enabled,
      post_policy: record.post_policy,
      invite_policy: record.invite_policy,
      allow_comments: record.allow_comments,
      allow_multi_hop: record.allow_multi_hop,
      slow_mode_seconds: record.slow_mode_seconds,
      voice_speak_policy: record.voice_speak_policy,
      max_attachment_bytes: record.max_attachment_bytes,
    },
    room_state_version: record.room_state_version,
  }
}

// ---- Reading it back --------------------------------------------------------------------------

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')

const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

const list = (value: unknown, most: number): value is unknown[] =>
  Array.isArray(value) && value.length <= most

const idList = (value: unknown, tags: readonly string[]): value is string[] =>
  list(value, 500) &&
  value.every((id) => typeof id === 'string' && TAG_ID.test(id) && tags.includes(id))

const fault = (reason: string, where: string): BundleFault => new BundleFault(reason, { where })

/** A snapshot as a bundle carries it, checked before any of it is asked of `im-proto`. */
export function readSnapshot(value: unknown): ImSpaceSnapshot {
  if (
    !isRecord(value) ||
    typeof value['space_id'] !== 'string' ||
    !ROOM_ID.test(value['space_id']) ||
    typeof value['host_node_id'] !== 'string' ||
    !IM_NODE_ID_PATTERN.test(value['host_node_id']) ||
    !text(value['name'], 120) ||
    !(value['description'] === null || text(value['description'], 4000)) ||
    typeof value['members_visible'] !== 'boolean' ||
    !list(value['tags'], 500) ||
    !list(value['accounts'], 500) ||
    !list(value['others'], 500) ||
    !list(value['children'], 2000) ||
    !whole(value['room_state_version'], 0, Number.MAX_SAFE_INTEGER)
  )
    throw fault('not_a_space', 'snapshot')
  const tags: ImTagSnapshot[] = value['tags'].map((tag, at) => {
    if (
      !isRecord(tag) ||
      typeof tag['tag_id'] !== 'string' ||
      !TAG_ID.test(tag['tag_id']) ||
      !text(tag['name'], 120) ||
      (tag['color'] !== undefined && typeof tag['color'] !== 'string') ||
      (tag['description'] !== undefined && typeof tag['description'] !== 'string')
    )
      throw fault('not_a_tag', `tags[${at}]`)
    return tag as unknown as ImTagSnapshot
  })
  if (new Set(tags.map(({ tag_id }) => tag_id)).size !== tags.length)
    throw fault('tag_twice', 'tags')
  const known = tags.map(({ tag_id }) => tag_id)
  const memberOf = (member: unknown, where: string): { role: MemberRole; tag_ids: string[] } => {
    if (!isRecord(member) || !ROLES.includes(member['role'] as MemberRole))
      throw fault('not_a_member', where)
    // The Tag a member holds must be one the Space has.
    if (!idList(member['tag_ids'], known)) throw fault('not_a_tag', `${where}.tag_ids`)
    return { role: member['role'] as MemberRole, tag_ids: [...member['tag_ids']] }
  }
  const accounts: ImAccountMemberSnapshot[] = value['accounts'].map((member, at) => {
    const said = memberOf(member, `accounts[${at}]`)
    const account_id = (member as Json)['account_id']
    if (typeof account_id !== 'string' || !ACCOUNT_ID.test(account_id))
      throw fault('not_an_account', `accounts[${at}]`)
    return { account_id, ...said }
  })
  if (new Set(accounts.map(({ account_id }) => account_id)).size !== accounts.length)
    throw fault('member_twice', 'accounts')
  // A Space has one owner, and the owner is an account: a host is told whose the Space is.
  if (accounts.filter(({ role }) => role === 'owner').length !== 1)
    throw fault('not_an_owner', 'accounts')
  const others: ImOtherMemberSnapshot[] = value['others'].map((member, at) => {
    const said = memberOf(member, `others[${at}]`)
    const { node_id, actor } = member as Json
    if (typeof node_id !== 'string' || !IM_NODE_ID_PATTERN.test(node_id) || !text(actor, 128))
      throw fault('not_a_member', `others[${at}]`)
    return { node_id, actor, ...said }
  })
  const children: ImChildSnapshot[] = value['children'].map((child, at) => {
    if (
      !isRecord(child) ||
      typeof child['room_id'] !== 'string' ||
      !ROOM_ID.test(child['room_id']) ||
      typeof child['host_node_id'] !== 'string' ||
      !IM_NODE_ID_PATTERN.test(child['host_node_id']) ||
      typeof child['kind'] !== 'string' ||
      !KINDS.includes(child['kind']) ||
      !text(child['name'], 120) ||
      !idList(child['access_tags'], known) ||
      (child['tag_match_mode'] !== 'any' && child['tag_match_mode'] !== 'all') ||
      !whole(child['order'], 0, 1_000_000)
    )
      throw fault('not_a_child', `children[${at}]`)
    return child as unknown as ImChildSnapshot
  })
  if (new Set(children.map(({ room_id }) => room_id)).size !== children.length)
    throw fault('child_twice', 'children')
  const said = value['settings']
  const flag = (name: keyof ImSpaceSettings): boolean => {
    const it = isRecord(said) ? said[name] : undefined
    if (typeof it !== 'boolean') throw fault('not_a_setting', String(name))
    return it
  }
  const oneOf = <T extends string>(name: keyof ImSpaceSettings, allowed: readonly T[]): T => {
    const it = isRecord(said) ? said[name] : undefined
    if (typeof it !== 'string' || !allowed.includes(it as T))
      throw fault('not_a_setting', String(name))
    return it as T
  }
  const count = (name: keyof ImSpaceSettings, max: number): number => {
    const it = isRecord(said) ? said[name] : undefined
    if (!whole(it, 0, max)) throw fault('not_a_setting', String(name))
    return it
  }
  return {
    space_id: value['space_id'],
    host_node_id: value['host_node_id'],
    name: value['name'],
    description: value['description'] as string | null,
    members_visible: value['members_visible'],
    tags,
    accounts,
    others,
    children,
    settings: {
      allow_member_dm: flag('allow_member_dm'),
      read_receipts_enabled: flag('read_receipts_enabled'),
      post_policy: oneOf('post_policy', ['all', 'admins_only']),
      invite_policy: oneOf('invite_policy', ['all_members', 'admins_only', 'opt_in']),
      allow_comments: flag('allow_comments'),
      allow_multi_hop: flag('allow_multi_hop'),
      slow_mode_seconds: count('slow_mode_seconds', 86_400),
      voice_speak_policy: oneOf('voice_speak_policy', ['all', 'admins_only', 'request_to_speak']),
      max_attachment_bytes: count('max_attachment_bytes', Number.MAX_SAFE_INTEGER),
    },
    room_state_version: value['room_state_version'],
  }
}

// ---- Putting it back --------------------------------------------------------------------------

/** A member of another node that could not be invited again, and why `im-proto` refused. */
export interface NotInvited {
  readonly node_id: string
  readonly actor: string
  readonly error_code: string
}

export interface RebuiltSpace {
  /** Members of other nodes that were invited again, and must say yes again. */
  readonly invited_again: number
  readonly not_invited: readonly NotInvited[]
  /** Accounts that were members and are nobody's on this host, and so were not made members. */
  readonly left_out: readonly string[]
}

/**
 * Puts a Space back on a host, as `im-proto`'s own, with the id it had.
 *
 * `owner` is the account whose Space it is from now on. `accountOnHost` says
 * which account of this host a member that was an account is here — the same
 * account, or the one it was made a duplicate of — or `null` when it is
 * nobody's here, and then it is not made a member.
 *
 * Every step is one an owner could ask for, and each is checked against what
 * is already there, so that a Space left half put back is finished rather
 * than refused.
 */
export type SpaceRebuild = (
  owner: ActorContext,
  snapshot: ImSpaceSnapshot,
  accountOnHost: (accountId: string) => string | null,
) => Promise<RebuiltSpace>

type Params = Record<string, unknown>

/** What `im-proto` refused while a Space was being put back, in the platform's own words. */
const refused = (step: string, code: unknown): PlatformError =>
  new PlatformError('host_capability_unavailable', {
    details: { capability: 'space_migration', step, code: String(code ?? 'refused') },
  })

/**
 * How long the answer of an account of this host is waited for. It is
 * answered on this node, and not sent anywhere, so it is not waited for as
 * long as the answer of another node would be.
 */
const LOCAL_ANSWER_MS = 750

/** How long an answer that did not come back is given to arrive, carried again. */
const LATE_ANSWER_MS = 4_000

const codeOf = (data: unknown): string =>
  typeof data === 'object' &&
  data !== null &&
  typeof (data as { error_code?: unknown }).error_code === 'string'
    ? (data as { error_code: string }).error_code
    : 'refused'

export function spaceRebuilderOf(host: SpaceHost): SpaceRebuild {
  const node = host.node_id
  /** The name `im-proto` knows an account by on this host. */
  const nameOf = (accountId: string): string => host.naming?.actorOf(accountId) ?? accountId
  const recordOf = (spaceId: string): RoomRecord | undefined => host.rooms.hostedRoom(spaceId)
  const memberOf = (spaceId: string, member_id: string): ActorMember | undefined =>
    recordOf(spaceId)?.members.find((member) => member.member_id === member_id)

  /** Carries out one of `im-proto`'s actions as the owner. A refusal is raised, and never answered. */
  const ask = async (spaceId: string, owner: string, action: string, params: Params) => {
    const data = await host.rooms
      .action({ room_id: spaceId, host_node_id: node, actor: owner, action, params })
      .catch((error: unknown) => {
        if (error instanceof RoomError) throw refused(action, error.code)
        throw error
      })
    if (data.status === 'rejected') throw refused(action, codeOf(data))
    return data
  }

  return async (owner, snapshot, accountOnHost) => {
    const me = nameOf(owner.account_id)
    const id = snapshot.space_id
    const mine = memberId(me, node)
    let record = recordOf(id)
    if (!record) {
      await host.rooms
        .create({
          room_id: id,
          kind: 'space',
          name: snapshot.name,
          actor: me,
          members_visible: snapshot.members_visible,
        })
        .catch((error: unknown) => {
          if (error instanceof RoomError) throw refused('space.create', error.code)
          throw error
        })
      record = recordOf(id)
      if (snapshot.description !== null)
        await ask(id, me, 'space.update_meta', { description: snapshot.description })
      await ask(id, me, 'space.settings', { ...snapshot.settings })
    }
    // A Space that is here already is finished only when it is this owner's: one that is somebody else's is not touched.
    if (!record || record.kind !== 'space' || record.owner_member_id !== mine)
      throw new PlatformError('block_or_version_conflict', { details: { space_id: id } })

    const haveTags = new Set(record.tags.map(({ tag_id }) => tag_id))
    for (const tag of snapshot.tags)
      if (!haveTags.has(tag.tag_id))
        await ask(id, me, 'space.tag.create', {
          tag_id: tag.tag_id,
          name: tag.name,
          ...(tag.color !== undefined ? { color: tag.color } : {}),
          ...(tag.description !== undefined ? { description: tag.description } : {}),
        })

    // A chat the host that exported the Space kept is kept by this host now; one that another node keeps stays there.
    const keptHere = (child: ImChildSnapshot): boolean =>
      child.host_node_id === snapshot.host_node_id
    const linked = new Set(record.children.map(({ room_id }) => room_id))
    for (const child of snapshot.children) {
      if (!linked.has(child.room_id))
        await ask(id, me, 'space.room.create', {
          room_id: child.room_id,
          host_node_id: keptHere(child) ? node : child.host_node_id,
          kind: child.kind,
          name: child.name,
          access_tags: [...child.access_tags],
          tag_match_mode: child.tag_match_mode,
          order: child.order,
        })
      // A chat the old host kept is made again, with the id it had and as empty as it began.
      if (keptHere(child) && !recordOf(child.room_id))
        await host.rooms
          .create({
            room_id: child.room_id,
            kind: child.kind,
            name: child.name,
            actor: me,
            parent_space: { room_id: id, host_node_id: node },
          })
          .catch((error: unknown) => {
            if (error instanceof RoomError) throw refused('room.create', error.code)
            throw error
          })
    }

    const left_out: string[] = []
    for (const member of snapshot.accounts) {
      const here = accountOnHost(member.account_id)
      // Nobody's here is not made a member. What is said of it is said to the owner.
      if (here === null) {
        left_out.push(member.account_id)
        continue
      }
      const member_id = memberId(nameOf(here), node)
      let current = memberOf(id, member_id)
      // Asked of `im-proto` as the owner asks, and answered as the account answers for itself.
      if (!current) {
        const invited = await host.rooms
          .issueInvite({
            room_id: id,
            host_node_id: node,
            actor: me,
            target_node_id: node,
            target_actor: nameOf(here),
          })
          .catch((error: unknown) => {
            if (error instanceof RoomError) throw refused('space.issue_invite', error.code)
            throw error
          })
        if (invited.status !== 'accepted') throw refused('space.issue_invite', codeOf(invited))
        if (invited.autoJoined !== true) {
          // The answer is sent under the same operation as the invitation, and `im-proto` carries no operation while
          // the one of that id is still being carried. What is left of the invitation is finished in that turn.
          await new Promise((done) => setImmediate(done))
          const joined = await host.rooms
            .respondInvite(String(invited.invite_id), nameOf(here), 'accept', LOCAL_ANSWER_MS)
            .catch((error: unknown) => {
              if (error instanceof RoomError) throw refused('invite.accept', error.code)
              throw error
            })
          // An answer that did not come back is carried again, as a host does from time to time, for as long as the
          // invitation holds. Then the record of the Space is asked, and not the answer: the record is what moves.
          if (joined.status !== 'joined') {
            const until = Date.now() + LATE_ANSWER_MS
            while (!memberOf(id, member_id) && Date.now() < until) {
              await host.rooms.retryPendingJoins().catch(() => undefined)
              if (memberOf(id, member_id)) break
              await new Promise((done) => setTimeout(done, 50))
            }
          }
          if (!memberOf(id, member_id)) throw refused('invite.accept', codeOf(joined))
        }
        // Only an admin is made one: the owner is the owner, and a member is a member already.
        if (member.role === 'admin')
          await ask(id, me, 'space.members.set_role', { member_id, role: 'admin' })
        current = memberOf(id, member_id)
      }
      // The Tags are set last, as `im-proto` names no Tag for a member who is not one yet.
      const holds = current?.tag_ids ?? []
      if (
        current &&
        (holds.length !== member.tag_ids.length ||
          member.tag_ids.some((tag) => !holds.includes(tag)))
      )
        await ask(id, me, 'space.member.set_tags', { member_id, tag_ids: [...member.tag_ids] })
    }

    const not_invited: NotInvited[] = []
    let invited_again = 0
    for (const other of snapshot.others) {
      // A member of another node is invited again: only that node can say yes, and nobody says it for it.
      const invited = await host.rooms
        .issueInvite({
          room_id: id,
          host_node_id: node,
          actor: me,
          target_node_id: other.node_id,
          target_actor: other.actor,
        })
        .catch((error: unknown) => ({
          status: 'rejected',
          error_code: error instanceof RoomError ? error.code : 'refused',
        }))
      if (invited.status === 'accepted') invited_again += 1
      else
        not_invited.push({
          node_id: other.node_id,
          actor: other.actor,
          error_code: codeOf(invited),
        })
    }
    return { invited_again, not_invited, left_out }
  }
}
