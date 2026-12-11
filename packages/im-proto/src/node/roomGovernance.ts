import { randomUUID } from 'node:crypto'
import { IM_NODE_ID_PATTERN } from '../wire/index.js'
import {
  addEvent,
  requireRoom,
  roomId,
  text,
  validActor,
  type ActorMember,
  type RoomData,
  type RoomMessage,
  type RoomRecord,
  type RoomView,
  type SpaceChild,
} from './roomState.js'

const MAX_SPACE_TAG_PATCH_MEMBERS = 64

function isMemberId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const separator = value.lastIndexOf('@')
  if (separator < 1 || separator > 128 || !IM_NODE_ID_PATTERN.test(value.slice(separator + 1)))
    return false
  try {
    validActor(value.slice(0, separator))
    return true
  } catch {
    return false
  }
}

/** Finalize a deleted room: pending invites cannot outlive it, nor can stale policy revocations. */
function destroy(room: RoomRecord): void {
  room.deleted = true
  for (const invite of room.invites) if (invite.status === 'pending') invite.status = 'revoked'
  delete room.managed_policy_revocations
}
export function roomActions(v: RoomView): string[] {
  const space = v.kind === 'space',
    admin = v.role !== 'member',
    owner = v.role === 'owner'
  const actions = space
    ? ['space.info', 'space.list_rooms', 'space.leave']
    : [
        'messages.search',
        'react',
        'edit_message',
        'recall_message',
        'forward_messages',
        'room.sync',
        'room.leave',
        'ext.list',
      ]
  if (
    !space &&
    (owner ||
      Object.values(v.extensions).some(
        (s) => s.write_policy === 'members' || (admin && s.write_policy === 'admins_only'),
      ))
  )
    actions.push('ext.upsert', 'ext.delete')
  if (admin || v.members_visible) actions.push(space ? 'space.members.list' : 'members.list')
  if (admin || v.invite_policy !== 'admins_only')
    actions.push(space ? 'space.issue_invite' : 'members.issue_invite')
  if (!space && v.allow_member_dm) actions.push('dm')
  if (admin)
    actions.push(
      ...(space
        ? [
            'space.tag.list',
            'space.tag.create',
            'space.tag.update',
            'space.tag.delete',
            'space.member.set_tags',
            'space.member.patch_tags',
            'space.room.create',
            'space.room.attach',
            'space.room.set_tags',
            'space.update_meta',
            'space.members.kick',
          ]
        : ['announcement.set', 'announcement.clear', 'members.kick', 'room.update_meta']),
    )
  if (owner)
    actions.push(
      ...(space
        ? [
            'space.members.set_role',
            'space.transfer_owner',
            'space.settings',
            'space.migrate',
            'space.delete',
          ]
        : [
            'members.set_role',
            'room.transfer_owner',
            'room.settings',
            'ext.configure',
            'room.migrate',
            'room.delete',
          ]),
    )
  return actions
}
export const readActions = new Set([
  'space.info',
  'room.info',
  'members.list',
  'space.members.list',
  'space.list_rooms',
  'space.tag.list',
  'messages.search',
  'ext.list',
  'room.sync',
  'read_receipts',
  'forward_messages',
])
export function readRoom(
  view: RoomView,
  action: string,
  p: RoomData,
  receiptMembers: readonly ActorMember[] = view.members,
): RoomData {
  if (action.startsWith('space.')) requireRoom(view.kind === 'space', 'wrong_room_kind')
  switch (action) {
    case 'room.info':
    case 'space.info': {
      const { messages: _messages, ...room } = view
      return { room }
    }
    case 'space.list_rooms':
      return { rooms: view.visible_rooms }
    case 'members.list':
    case 'space.members.list':
      return { members: view.members, member_count: view.member_count }
    case 'space.tag.list':
      return { tags: view.tags }
    case 'ext.list':
      return { extensions: view.extensions }
    case 'read_receipts': {
      requireRoom(view.read_receipts_enabled, 'receipts_disabled')
      const message = findMessage(view.messages, p)
      const eligible = receiptMembers.filter(
        (m) =>
          (m.actor !== message.speaker_actor || m.node_id !== message.speaker_node_id) &&
          m.history_visible_from_seq <= message.seq,
      )
      const read = eligible.filter((m) => m.last_read_seq >= message.seq)
      if (!view.members_visible && view.role === 'member')
        return { read_count: read.length, unread_count: eligible.length - read.length }
      return {
        read: read.map((m) => m.member_id),
        unread: eligible.filter((m) => m.last_read_seq < message.seq).map((m) => m.member_id),
      }
    }
    case 'forward_messages': {
      requireRoom(Array.isArray(p.message_ids) && p.message_ids.length > 0, 'invalid_params')
      const messages = p.message_ids.map((id) => findMessage(view.messages, { message_id: id }))
      requireRoom(
        messages.every((m) => !m.recalled_at),
        'message_recalled',
      )
      return { messages }
    }
    case 'messages.search': {
      const query = String(p.query ?? p.keyword ?? '').toLowerCase()
      const messages = view.messages.filter(
        (m) =>
          !m.recalled_at &&
          m.content.toLowerCase().includes(query) &&
          (!p.speaker_actor || p.speaker_actor === m.speaker_actor) &&
          (!p.speaker_node_id || p.speaker_node_id === m.speaker_node_id) &&
          (!p.has_attachments || m.attachments.length) &&
          (!p.from || m.created_at >= String(p.from)) &&
          (!p.to || m.created_at <= String(p.to)) &&
          (!p.tag_id ||
            view.members.some(
              (member) =>
                member.actor === m.speaker_actor &&
                member.node_id === m.speaker_node_id &&
                member.tag_ids.includes(String(p.tag_id)),
            )),
      )
      return { messages }
    }
    case 'room.sync':
      return {
        messages: view.messages,
        room_state_version: view.room_state_version,
        latest_seq: view.latest_seq,
        latest_event_seq: view.latest_event_seq,
      }
    default:
      throw new Error('unknown_action')
  }
}
function findMessage(messages: RoomMessage[], p: RoomData): RoomMessage {
  const message = messages.find((m) =>
    p.message_id ? m.message_id === p.message_id : m.seq === p.seq,
  )
  requireRoom(message, 'message_not_found')
  return message
}
function objectKey(value: unknown): string {
  const key = text(value)
  requireRoom(!Object.hasOwn(Object.prototype, key) && key !== 'prototype', 'invalid_key')
  return key
}
function policy(room: RoomRecord, p: RoomData): void {
  for (const [key, value] of Object.entries(p)) {
    switch (key) {
      case 'allow_comments':
      case 'members_visible':
      case 'allow_member_dm':
      case 'read_receipts_enabled':
      case 'allow_multi_hop':
        requireRoom(typeof value === 'boolean', 'invalid_params')
        room[key] = value
        break
      case 'post_policy':
        requireRoom(value === 'all' || value === 'admins_only', 'invalid_params')
        room[key] = value
        break
      case 'voice_speak_policy':
        requireRoom(
          ['all', 'admins_only', 'request_to_speak'].includes(String(value)),
          'invalid_params',
        )
        room[key] = value as RoomRecord[typeof key]
        break
      case 'invite_policy':
        requireRoom(
          ['admins_only', 'opt_in', 'all_members'].includes(String(value)),
          'invalid_params',
        )
        room[key] = value as RoomRecord[typeof key]
        break
      case 'slow_mode_seconds':
      case 'max_attachment_bytes':
        requireRoom(Number.isSafeInteger(value) && Number(value) >= 0, 'invalid_params')
        room[key] = Number(value)
        break
      case 'rate_limit': {
        const r = value as NonNullable<RoomRecord['rate_limit']>
        requireRoom(
          r &&
            [r.window_seconds, r.per_member, r.per_room].every(
              (n) => Number.isSafeInteger(n) && n >= 0,
            ) &&
            r.window_seconds > 0,
          'invalid_params',
        )
        room.rate_limit = r
        break
      }
      default:
        requireRoom(false, 'invalid_setting')
    }
  }
}
export function applyGovernance(
  room: RoomRecord,
  member: ActorMember,
  action: string,
  p: RoomData,
  now: number,
): RoomData {
  const owner = member.role === 'owner',
    admin = member.role !== 'member'
  const iso = new Date(now).toISOString()
  const target = () => {
    const m = room.members.find((m) => m.member_id === (p.member_id ?? p.target_member_id))
    requireRoom(m, 'not_room_member')
    return m
  }
  const tags = (ids: unknown) => {
    requireRoom(
      Array.isArray(ids) &&
        ids.every((id) => typeof id === 'string' && room.tags.some((t) => t.tag_id === id)),
      'invalid_tag',
    )
    return [...new Set(ids as string[])]
  }
  if (action.startsWith('space.')) requireRoom(room.kind === 'space', 'wrong_room_kind')
  let result: RoomData = {}
  switch (action) {
    case 'edit_message':
    case 'recall_message':
    case 'react': {
      const msg = findMessage(
        room.messages.filter((m) => m.seq >= member.history_visible_from_seq),
        p,
      )
      const mine = msg.speaker_node_id === member.node_id && msg.speaker_actor === member.actor
      requireRoom(!msg.recalled_at, 'message_recalled')
      const base = { message_id: msg.message_id, seq: msg.seq }
      if (action === 'edit_message') {
        requireRoom(mine, 'forbidden')
        msg.content = text(p.content)
        addEvent(room, { ...base, event_type: 'edit', edit_version: ++msg.edit_version }, now)
      }
      if (action === 'recall_message') {
        requireRoom(mine || admin, 'forbidden')
        msg.content = ''
        msg.attachments = []
        delete msg.extra
        msg.mentions = []
        msg.mention_all = false
        msg.reactions = []
        msg.recalled_at = iso
        msg.recalled_by = member.member_id
        addEvent(
          room,
          { ...base, event_type: 'recall', recalled_at: iso, recalled_by: member.member_id },
          now,
        )
      }
      if (action === 'react') {
        const emoji = text(p.emoji)
        requireRoom(
          p.reaction === undefined || p.reaction === 'add' || p.reaction === 'remove',
          'invalid_params',
        )
        const remove = p.reaction === 'remove'
        const index = msg.reactions.findIndex(
          (r) => r.member_id === member.member_id && r.emoji === emoji,
        )
        if (index >= 0 === remove) {
          if (remove) msg.reactions.splice(index, 1)
          else msg.reactions.push({ emoji, member_id: member.member_id })
          addEvent(
            room,
            {
              ...base,
              event_type: 'reaction',
              emoji,
              member_id: member.member_id,
              reaction: remove ? 'remove' : 'add',
            },
            now,
          )
        }
      }
      return { message_id: msg.message_id, seq: msg.seq, event_seq: room.latest_event_seq }
    }
    case 'read_cursor':
      requireRoom(room.read_receipts_enabled, 'receipts_disabled')
      requireRoom(
        Number.isSafeInteger(p.seq) &&
          Number(p.seq) >= member.history_visible_from_seq &&
          Number(p.seq) <= room.latest_seq,
        'invalid_cursor',
      )
      member.last_read_seq = Math.max(member.last_read_seq, Number(p.seq))
      break
    case 'space.leave':
    case 'room.leave':
      requireRoom(!owner || room.members.length === 1, 'transfer_owner_first')
      room.members = room.members.filter((m) => m.member_id !== member.member_id)
      if (!room.members.length) destroy(room)
      break
    case 'space.delete':
    case 'room.delete':
      requireRoom(owner, 'forbidden')
      destroy(room)
      room.members = []
      break
    case 'space.transfer_owner':
    case 'room.transfer_owner': {
      requireRoom(owner, 'forbidden')
      const m = target()
      member.role = 'member'
      m.role = 'owner'
      room.owner_member_id = m.member_id
      break
    }
    case 'space.members.set_role':
    case 'members.set_role': {
      requireRoom(owner, 'forbidden')
      const m = target()
      requireRoom(m.role !== 'owner' && (p.role === 'admin' || p.role === 'member'), 'invalid_role')
      m.role = p.role
      break
    }
    case 'space.members.kick':
    case 'members.kick': {
      const m = target()
      requireRoom(admin && m.role !== 'owner' && (owner || m.role === 'member'), 'forbidden')
      room.members = room.members.filter((x) => x.member_id !== m.member_id)
      break
    }
    case 'space.update_meta':
    case 'room.update_meta':
      requireRoom(admin, 'forbidden')
      if (p.name !== undefined) room.name = text(p.name)
      for (const key of ['description', 'avatar'] as const)
        if (p[key] !== undefined) {
          requireRoom(typeof p[key] === 'string', 'invalid_params')
          room[key] = p[key]
        }
      break
    case 'announcement.set':
    case 'announcement.clear':
      requireRoom(admin, 'forbidden')
      room.announcement_version++
      if (action === 'announcement.clear') delete room.announcement
      else
        room.announcement = {
          content: text(p.content),
          version: room.announcement_version,
          updated_by: member.member_id,
          updated_at: iso,
        }
      break
    case 'space.settings':
    case 'room.settings':
      requireRoom(owner, 'forbidden')
      policy(room, p)
      break
    case 'ext.configure': {
      requireRoom(owner, 'forbidden')
      const key = objectKey(p.slot_key)
      const write = p.write_policy ?? 'admins_only'
      requireRoom(
        write === 'members' || write === 'admins_only' || write === 'owner_only',
        'invalid_params',
      )
      const max = Number(p.max_bytes ?? 65536),
        version = Number(p.schema_version ?? 1)
      requireRoom(
        Number.isSafeInteger(max) && max > 0 && Number.isSafeInteger(version) && version > 0,
        'invalid_params',
      )
      room.extensions[key] = {
        slot_key: key,
        write_policy: write,
        schema_version: version,
        max_bytes: max,
        entries: room.extensions[key]?.entries ?? {},
      }
      break
    }
    case 'ext.upsert':
    case 'ext.delete': {
      const slot = room.extensions[objectKey(p.slot_key)]
      requireRoom(slot, 'slot_not_found')
      requireRoom(
        owner || slot.write_policy === 'members' || (admin && slot.write_policy === 'admins_only'),
        'forbidden',
      )
      const key = objectKey(p.key ?? p.entry_id ?? p.entry_key)
      if (action === 'ext.delete') delete slot.entries[key]
      else {
        requireRoom(p.data !== undefined, 'invalid_params')
        const prev = slot.entries[key]
        slot.entries[key] = {
          data: p.data,
          version: (prev?.version ?? 0) + 1,
          created_by: prev?.created_by ?? member.member_id,
          updated_by: member.member_id,
          updated_at: iso,
        }
        requireRoom(
          Buffer.byteLength(JSON.stringify(slot.entries)) <= slot.max_bytes,
          'slot_quota_exceeded',
        )
      }
      break
    }
    case 'space.tag.create':
    case 'space.tag.update':
    case 'space.tag.delete': {
      requireRoom(admin, 'forbidden')
      const id = text(p.tag_id ?? (action === 'space.tag.create' ? randomUUID() : undefined))
      const tag = room.tags.find((t) => t.tag_id === id)
      if (action === 'space.tag.delete') {
        requireRoom(tag, 'invalid_tag')
        room.tags = room.tags.filter((t) => t !== tag)
        for (const m of room.members) m.tag_ids = m.tag_ids.filter((t) => t !== id)
        for (const c of room.children) c.access_tags = c.access_tags.filter((t) => t !== id)
      } else {
        requireRoom(action === 'space.tag.create' ? !tag : tag, 'invalid_tag')
        const t = tag ?? { tag_id: id, name: text(p.name) }
        if (p.name !== undefined) t.name = text(p.name)
        if (p.color !== undefined) t.color = text(p.color)
        if (p.description !== undefined) t.description = String(p.description)
        if (!tag) room.tags.push(t)
      }
      result = { tag_id: id }
      break
    }
    case 'space.member.set_tags':
      requireRoom(admin, 'forbidden')
      target().tag_ids = tags(p.tag_ids)
      break
    case 'space.member.patch_tags': {
      requireRoom(admin, 'forbidden')
      const { member_ids: memberIds, tag_id: tagId, operation } = p
      requireRoom(
        Object.keys(p).length === 3 &&
          Object.hasOwn(p, 'member_ids') &&
          Object.hasOwn(p, 'tag_id') &&
          Object.hasOwn(p, 'operation') &&
          (operation === 'add' || operation === 'remove') &&
          Array.isArray(memberIds) &&
          memberIds.length > 0 &&
          memberIds.length <= MAX_SPACE_TAG_PATCH_MEMBERS,
        'invalid_params',
      )
      const ids = new Set<unknown>(memberIds)
      requireRoom(ids.size === memberIds.length && [...ids].every(isMemberId), 'invalid_params')
      requireRoom(
        typeof tagId === 'string' && room.tags.some((tag) => tag.tag_id === tagId),
        'invalid_tag',
      )
      const targets = room.members.filter((member) => ids.has(member.member_id))
      requireRoom(targets.length === ids.size, 'not_room_member')
      const add = operation === 'add'
      let changedCount = 0
      for (const target of targets) {
        if (target.tag_ids.includes(tagId) === add) continue
        target.tag_ids = add
          ? [...target.tag_ids, tagId]
          : target.tag_ids.filter((id) => id !== tagId)
        changedCount++
      }
      result = { changed_count: changedCount }
      break
    }
    case 'space.room.create':
    case 'space.room.attach':
    case 'space.room.set_tags': {
      requireRoom(admin, 'forbidden')
      const id = roomId(p.room_id ?? (action === 'space.room.create' ? randomUUID() : undefined)),
        host = String(p.host_node_id ?? room.host_node_id)
      requireRoom(IM_NODE_ID_PATTERN.test(host), 'invalid_node_id')
      const existing = room.children.find((c) => c.room_id === id && c.host_node_id === host)
      requireRoom(action === 'space.room.set_tags' ? existing : !existing, 'invalid_child')
      const child: SpaceChild = existing ?? {
        room_id: id,
        host_node_id: host,
        kind: p.kind as SpaceChild['kind'],
        name: text(p.name),
        access_tags: [],
        tag_match_mode: 'any',
        order: room.children.length,
      }
      requireRoom(['group', 'channel', 'voice'].includes(child.kind), 'invalid_kind')
      if (p.access_tags !== undefined) child.access_tags = tags(p.access_tags)
      if (p.tag_match_mode !== undefined) {
        requireRoom(p.tag_match_mode === 'all' || p.tag_match_mode === 'any', 'invalid_params')
        child.tag_match_mode = p.tag_match_mode
      }
      if (p.order !== undefined) {
        requireRoom(Number.isSafeInteger(p.order), 'invalid_params')
        child.order = Number(p.order)
      }
      if (!existing) room.children.push(child)
      result = { child }
      break
    }
    default:
      requireRoom(false, 'unknown_action')
  }
  room.room_state_version++
  addEvent(room, { event_type: 'member_changed' }, now)
  return { ...result, room_state_version: room.room_state_version }
}
