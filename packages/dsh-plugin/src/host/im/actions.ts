import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { HumanImRuntime } from './runtime.js'

const ACTOR = 'default'
const PREFS_PREFIX = 'human-im:room-prefs:'
const DM_PREFIX = 'human-im:dm:'
const DISMISSED_PREFIX = 'human-im:inbox-dismissed:'
type Payload = Record<string, unknown>
type RoomAddress = { room_id: string; host_node_id: string }

function text(payload: Payload, key: string, fallback?: string): string {
  const value = payload[key] ?? fallback
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`invalid ${key}`)
  return value
}
function object(value: unknown, field: string): Payload {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`invalid ${field}`)
  return value as Payload
}
function address(payload: Payload): RoomAddress {
  return { room_id: text(payload, 'room_id'), host_node_id: text(payload, 'host_node_id') }
}
function params(payload: Payload): Payload {
  return payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params)
    ? (payload.params as Payload)
    : Object.fromEntries(
        Object.entries(payload).filter(
          ([key]) => !['room_id', 'host_node_id', 'actor', 'action', 'params'].includes(key),
        ),
      )
}
function nodeId(runtime: HumanImRuntime): string {
  return runtime.publicIdentity.node_id
}
function roomKey(runtime: HumanImRuntime, room: RoomAddress): string {
  return `${PREFS_PREFIX}${encodeURIComponent(nodeId(runtime))}:${encodeURIComponent(room.host_node_id)}:${encodeURIComponent(room.room_id)}`
}
function localStorage(runtime: HumanImRuntime): {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  entries<T>(prefix: string): Promise<Array<{ key: string; value: T }>>
} {
  const storage = (runtime as HumanImRuntime & { storage?: unknown }).storage
  if (!storage || typeof storage !== 'object') throw new Error('human_im_storage_unavailable')
  return storage as ReturnType<typeof localStorage>
}
function requireRoom(runtime: HumanImRuntime, payload: Payload) {
  const room = address(payload)
  const view = runtime.rooms.peek(room.room_id, room.host_node_id, ACTOR)
  if (!view) throw new Error('im_room_not_found')
  return { room, view }
}
async function action(
  runtime: HumanImRuntime,
  payload: Payload,
  name: string,
  p = params(payload),
) {
  const { room } = requireRoom(runtime, payload)
  const ack = (await runtime.rooms.action({
    ...room,
    actor: ACTOR,
    action: name,
    params: p,
  } as never)) as Payload
  if (
    ack.status !== 'accepted' ||
    !ack.result ||
    typeof ack.result !== 'object' ||
    Array.isArray(ack.result)
  )
    return ack
  return { status: ack.status, room_id: ack.room_id, ...(ack.result as Payload) }
}
function withSelfNode<T extends object>(
  runtime: HumanImRuntime,
  view: T,
): T & { self_node_id: string } {
  return { ...view, self_node_id: runtime.publicIdentity.node_id }
}
async function roomViews(runtime: HumanImRuntime): Promise<Record<string, unknown>[]> {
  const storage = localStorage(runtime)
  return Promise.all(
    runtime.rooms.list(ACTOR).map(async (view) => ({
      ...withSelfNode(runtime, view),
      local_prefs: (await storage.get<Payload>(roomKey(runtime, view))) ?? {},
    })),
  )
}
async function roomView(
  runtime: HumanImRuntime,
  room: RoomAddress,
): Promise<Record<string, unknown>> {
  const view = runtime.rooms.peek(room.room_id, room.host_node_id, ACTOR)
  if (!view) throw new Error('im_room_not_found')
  return {
    ...withSelfNode(runtime, view),
    local_prefs: (await localStorage(runtime).get<Payload>(roomKey(runtime, room))) ?? {},
  }
}
async function inbox(runtime: HumanImRuntime): Promise<Payload[]> {
  const invites = await runtime.rooms.listInvites(ACTOR)
  const rows: Payload[] = invites.map((invite) => ({
    id: `invite:${invite.ticket.invite_id}`,
    kind: 'invite',
    status: invite.status,
    room_id: invite.ticket.room_id,
    host_node_id: invite.ticket.host.node_id,
    ticket: invite.ticket,
    expires_at: invite.ticket.expires_at,
    body: invite.inviter_note,
  }))
  const hosted = await runtime.rooms.listHosted()
  for (const room of hosted) {
    if (room.eviction_at && room.eviction_at <= Date.now())
      rows.push({
        id: `eviction:${room.room_id}@${room.host_node_id}`,
        kind: 'eviction',
        status: 'expired',
        room_id: room.room_id,
        host_node_id: room.host_node_id,
      })
  }
  const storage = localStorage(runtime)
  rows.push(...(await storage.entries<Payload>('human-im:inbox:')).map((entry) => entry.value))
  const entries = await storage.entries<Payload>(DISMISSED_PREFIX)
  const ids = new Set(
    entries
      .filter((entry) => entry.value)
      .map((entry) => decodeURIComponent(entry.key.slice(DISMISSED_PREFIX.length))),
  )
  return rows.filter((row) => typeof row.id === 'string' && !ids.has(row.id))
}
function uniqueTargets(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((x) => typeof x !== 'string' || !x.trim())
  )
    throw new TypeError('invalid targets')
  return [...new Set(value as string[])]
}
async function saveDm(runtime: HumanImRuntime, value: Payload): Promise<void> {
  const id = String(value.dm_id ?? value.client_msg_id ?? randomUUID())
  await localStorage(runtime).set(DM_PREFIX + encodeURIComponent(id), {
    ...value,
    id,
    created_at: value.created_at ?? new Date().toISOString(),
    outgoing: true,
  })
}
async function listDms(runtime: HumanImRuntime, node: string, actor = ACTOR): Promise<Payload[]> {
  const entries = await localStorage(runtime).entries<Payload>(DM_PREFIX)
  return entries
    .map((entry) => entry.value)
    .filter(
      (row) =>
        (row.to_node_id === node || row.node_id === node || row.target_node_id === node) &&
        (!row.to_actor || row.to_actor === actor),
    )
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
}

/** Dispatch user-facing Human IM RPCs to the persisted RoomService and node APIs. */
export function HumanImActions(runtime: HumanImRuntime) {
  const voicePeers = new Map<string, Payload>()
  runtime.onEnvelope?.((envelope) => {
    if (envelope.type === 'peer.voice.presence') {
      const presence = envelope.payload as unknown as Payload
      const key = `${presence.room_id}@${presence.host_node_id}:${envelope.from_node_id}:${presence.actor_id}`
      if (presence.joined === false) voicePeers.delete(key)
      else
        voicePeers.set(key, { ...presence, node_id: envelope.from_node_id, updated_at: Date.now() })
      return
    }
    if (envelope.type !== 'peer.dm') return
    const message = envelope.payload as unknown as Payload
    const id = String(message.dm_id ?? randomUUID())
    void localStorage(runtime).set(DM_PREFIX + encodeURIComponent(id), {
      ...message,
      id,
      node_id: envelope.from_node_id,
      from_node_id: envelope.from_node_id,
      created_at: message.created_at ?? envelope.timestamp,
      outgoing: false,
    })
  })
  runtime.onEvent?.((event) => {
    if (!['room.eviction', 'room.owner_lost', 'room.result', 'room.migrated'].includes(event.type))
      return
    const details = event.details as Payload
    const kind =
      event.type === 'room.eviction'
        ? 'eviction'
        : event.type === 'room.owner_lost'
          ? 'owner_lost'
          : event.type === 'room.migrated'
            ? 'migration'
            : 'async_failure'
    const failed =
      event.type !== 'room.result' || details.status === 'rejected' || details.error_code
    if (!failed) return
    const id = `${kind}:${event.room_id}:${String(details.action_id ?? details.sync_id ?? details.invite_id ?? details.event_seq ?? event.at)}`
    void localStorage(runtime).set(`human-im:inbox:${encodeURIComponent(id)}`, {
      id,
      kind,
      status: String(details.status ?? 'notice'),
      room_id: event.room_id,
      host_node_id: runtime.publicIdentity.node_id,
      body: details,
    })
  })
  const aliases: Record<string, string> = {
    'im.createRoom': 'im.room.create',
    'im.createSpace': 'im.space.create',
    'im.acceptInvite': 'im.inbox.accept',
    'im.declineInvite': 'im.inbox.decline',
    'im.sendMessage': 'im.room.message.send',
    'im.editMessage': 'im.room.message.edit',
    'im.recallMessage': 'im.room.message.recall',
    'im.react': 'im.room.message.react',
    'im.searchMessages': 'im.room.message.search',
    'im.markRead': 'im.room.message.read_cursor',
    'im.getReadReceipts': 'im.room.message.read_receipts',
    'im.prepareAttachment': 'im.attachment.prepare',
    'im.uploadAttachment': 'im.attachment.upload',
    'im.readAttachment': 'im.attachment.read',
    'im.voicePresence': 'im.voice.presence',
    'im.voiceSignal': 'im.voice.signal',
    'im.updateLocalPrefs': 'im.room.prefs.update',
    'im.setLocalPrefs': 'im.room.prefs.update',
    'im.updateRoomSettings': 'im.room.settings',
    'im.updateRoomMeta': 'im.room.update_meta',
    'im.setMemberRole': 'im.room.member.set_role',
    'im.setMemberTags': 'im.space.member.set_tags',
    'im.upsertSpaceTag': 'im.space.tag.upsert',
    'im.deleteSpaceTag': 'im.space.tag.delete',
    'im.roomAction': 'im.room.action',
    'im.sendDm': 'im.dm.send',
    'im.listDm': 'im.dm.list',
    'im.migrateRoomPreflight': 'im.room.migrate.preflight',
    'im.migrateRoom': 'im.room.migrate.start',
  }
  const call = async (endpoint: string, payload: Payload): Promise<unknown> => {
    const rpc = aliases[endpoint] ?? endpoint
    switch (rpc) {
      case 'im.listRooms':
      case 'im.room.list':
        return roomViews(runtime)
      case 'im.getRoom':
      case 'im.room.get': {
        return roomView(runtime, address(payload))
      }
      case 'im.room.create':
      case 'im.space.create': {
        const view = await runtime.rooms.create({
          ...(typeof payload.room_id === 'string' ? { room_id: payload.room_id } : {}),
          kind: rpc === 'im.space.create' ? 'space' : (text(payload, 'kind') as never),
          name: text(payload, 'name'),
          actor: ACTOR,
          ...(payload.parent_space
            ? { parent_space: object(payload.parent_space, 'parent_space') as never }
            : {}),
          ...(typeof payload.members_visible === 'boolean'
            ? { members_visible: payload.members_visible }
            : {}),
        })
        return { ...withSelfNode(runtime, view), local_prefs: {} }
      }
      case 'im.createRoomOnHost': {
        // Remote creation: the named peer hosts; the human stays owner.
        const target = text(payload, 'host_node_id')
        const peer = (await runtime.listPeers()).find(
          (item) => item.node_id === target && item.enabled,
        )
        if (!peer || !peer.capabilities.host) throw new Error('host_unavailable')
        const result = (await runtime.rooms.createOnRemote({
          ...(typeof payload.room_id === 'string' ? { room_id: payload.room_id } : {}),
          kind: text(payload, 'kind') as never,
          name: text(payload, 'name'),
          actor: ACTOR,
          host_node_id: peer.node_id,
        })) as Payload
        if (result.status !== 'accepted')
          throw new Error(String(result.error_code ?? 'host_create_failed'))
        const view = runtime.rooms.peek(String(result.room_id), peer.node_id, ACTOR)
        if (!view) throw new Error('im_room_not_found')
        return { ...withSelfNode(runtime, view), local_prefs: {} }
      }
      case 'im.listInbox':
      case 'im.inbox.list':
        return inbox(runtime)
      case 'im.dismissInbox': {
        const id = text(payload, 'item_id')
        await localStorage(runtime).set(DISMISSED_PREFIX + encodeURIComponent(id), true)
        return true
      }
      case 'im.acceptInvite':
      case 'im.declineInvite':
      case 'im.inbox.accept':
      case 'im.inbox.decline':
      case 'im.inbox.respond': {
        const decision =
          rpc === 'im.inbox.accept'
            ? 'accept'
            : rpc === 'im.inbox.decline'
              ? 'decline'
              : text(payload, 'decision')
        if (decision !== 'accept' && decision !== 'decline') throw new TypeError('invalid decision')
        const result = await runtime.rooms.respondInvite(
          text(payload, 'invite_id'),
          ACTOR,
          decision,
        )
        if (decision === 'accept' && typeof payload.local_alias === 'string') {
          const room = {
            room_id: String(result.room_id),
            host_node_id: String(result.host_node_id),
          }
          await localStorage(runtime).set(roomKey(runtime, room), {
            local_alias: payload.local_alias,
          })
        }
        return result
      }
      case 'im.inbox.remove':
        return runtime.rooms.respondInvite(text(payload, 'invite_id'), ACTOR, 'decline')
      case 'im.room.sync':
        return runtime.rooms.sync(text(payload, 'room_id'), text(payload, 'host_node_id'), ACTOR)

      case 'im.room.migrate.preflight': {
        const { room, view } = requireRoom(runtime, payload)
        if (view.role !== 'owner' || room.host_node_id !== nodeId(runtime))
          throw new Error('forbidden')
        const target = text(payload, 'new_host_node_id')
        const peer = (await runtime.listPeers()).find(
          (item) => item.node_id === target && item.enabled,
        )
        if (!peer || !peer.capabilities.host) throw new Error('migration_host_unavailable')
        return {
          ready: true,
          room_id: room.room_id,
          new_room_id: text(payload, 'new_room_id'),
          new_host: peer,
        }
      }
      case 'im.room.migrate.start': {
        const { room, view } = requireRoom(runtime, payload)
        if (view.role !== 'owner' || room.host_node_id !== nodeId(runtime))
          throw new Error('forbidden')
        const target = text(payload, 'new_host_node_id')
        const peer = (await runtime.listPeers()).find(
          (item) => item.node_id === target && item.enabled,
        )
        if (!peer || !peer.capabilities.host) throw new Error('migration_host_unavailable')
        return runtime.rooms.migrate(
          room.room_id,
          ACTOR,
          text(payload, 'new_room_id'),
          peer,
          peer.endpoints ?? [],
          runtime.settings().allow_relay,
        )
      }
      case 'im.room.action': {
        const actionName = text(payload, 'action')
        return action(runtime, payload, actionName, params(payload))
      }
      case 'im.room.member.set_role':
      case 'im.room.member.kick':
        return action(
          runtime,
          payload,
          endpoint === 'im.room.member.set_role' ? 'members.set_role' : 'members.kick',
        )
      case 'im.space.tag.upsert':
        return action(runtime, payload, payload.tag_id ? 'space.tag.update' : 'space.tag.create')
      case 'im.dm.list':
        return listDms(
          runtime,
          text(payload, 'node_id'),
          typeof payload.actor === 'string' ? payload.actor : ACTOR,
        )
      case 'im.dm.send': {
        const target = text(
          payload,
          'node_id',
          typeof payload.target_node_id === 'string' ? payload.target_node_id : undefined,
        )
        const toActor =
          typeof payload.actor === 'string'
            ? payload.actor
            : typeof payload.to_actor === 'string'
              ? payload.to_actor
              : ACTOR
        if (payload.room_id) {
          const { view } = requireRoom(runtime, payload)
          if (
            !view.allow_member_dm ||
            !view.members.some(
              (member) => member.node_id === nodeId(runtime) && member.actor === ACTOR,
            ) ||
            !view.members.some((member) => member.node_id === target && member.actor === toActor)
          )
            throw new Error('forbidden')
        }
        const message = {
          dm_id: typeof payload.client_msg_id === 'string' ? payload.client_msg_id : randomUUID(),
          from_actor: ACTOR,
          from_name: typeof payload.from_name === 'string' ? payload.from_name : '',
          to_actor: toActor,
          content: text(payload, 'content'),
          to_node_id: target,
          ...(typeof payload.room_id === 'string' ? { room_id: payload.room_id } : {}),
          ...(Array.isArray(payload.attachments) ? { attachments: payload.attachments } : {}),
        }
        const ack = await runtime.sendEvent([target], 'peer.dm', message)
        await saveDm(runtime, {
          ...message,
          node_id: target,
          outgoing: true,
          created_at: new Date().toISOString(),
        })
        return ack
      }
      case 'im.room.message.send': {
        const { room, view } = requireRoom(runtime, payload)
        const content = payload.content
        const attachments = payload.attachments
        const ack = await runtime.rooms.post({
          ...room,
          speaker_actor: ACTOR,
          speaker_name: typeof payload.speaker_name === 'string' ? payload.speaker_name : '',
          content: typeof content === 'string' ? content : '',
          ...(Array.isArray(attachments) ? { attachments } : {}),
          ...(typeof payload.client_msg_id === 'string'
            ? { client_msg_id: payload.client_msg_id }
            : {}),
          ...(Array.isArray(payload.mentions) ? { mentions: payload.mentions } : {}),
          ...(payload.mention_all === true ? { mention_all: true } : {}),
          ...(typeof payload.reply_to_id === 'string' ? { reply_to_id: payload.reply_to_id } : {}),
          ...(typeof payload.thread_root_id === 'string'
            ? { thread_root_id: payload.thread_root_id }
            : {}),
          ...(payload.extra && typeof payload.extra === 'object' ? { extra: payload.extra } : {}),
        } as never)
        if (ack.status === 'accepted' || ack.status === 'duplicate') {
          const refreshed = runtime.rooms.peek(room.room_id, room.host_node_id, ACTOR) ?? view
          const message = refreshed.messages.find(
            (m) => m.seq === ack.seq || m.message_id === ack.message_id,
          )
          return message ?? ack
        }
        return ack
      }
      case 'im.room.message.edit':
        return action(runtime, payload, 'edit_message', {
          ...params(payload),
          message_id: payload.message_id,
          content: payload.content,
        })
      case 'im.room.message.recall':
        return action(runtime, payload, 'recall_message', params(payload))
      case 'im.room.message.react':
        return action(runtime, payload, 'react', params(payload))
      case 'im.room.message.thread.list':
      case 'im.room.thread.list': {
        const { view } = requireRoom(runtime, payload)
        const root = text(
          payload,
          'thread_root_id',
          typeof payload.message_id === 'string' ? payload.message_id : undefined,
        )
        return view.messages.filter((m) => m.message_id === root || m.thread_root_id === root)
      }
      case 'im.room.message.search':
      case 'im.room.search': {
        const result = (await action(
          runtime,
          payload,
          'messages.search',
          params(payload),
        )) as Payload
        return result.messages ?? result
      }
      case 'im.room.message.read_cursor':
      case 'im.room.read_cursor':
        return action(runtime, payload, 'read_cursor', params(payload))
      case 'im.room.message.read_receipts':
      case 'im.room.read_receipts':
        return action(runtime, payload, 'read_receipts', params(payload))
      case 'im.room.members.list':
        return action(runtime, payload, 'members.list')
      case 'im.room.leave':
        return action(runtime, payload, 'room.leave')
      case 'im.room.update_meta':
        return action(runtime, payload, 'room.update_meta')
      case 'im.room.settings':
        return action(runtime, payload, 'room.settings')
      case 'im.room.announcement.set':
        return action(runtime, payload, 'announcement.set')
      case 'im.room.announcement.clear':
        return action(runtime, payload, 'announcement.clear')
      case 'im.room.invite':
      case 'im.room.members.invite':
        return runtime.rooms.issueInvite({
          ...address(payload),
          actor: ACTOR,
          target_node_id: text(payload, 'target_node_id'),
          target_actor: text(payload, 'target_actor'),
          ...(payload.mode === 'direct' || payload.mode === 'opt_in' ? { mode: payload.mode } : {}),
          ...(payload.history_mode === 'since_joined' ||
          payload.history_mode === 'recent_20' ||
          payload.history_mode === 'all'
            ? { history_mode: payload.history_mode }
            : {}),
          ...(typeof payload.inviter_note === 'string'
            ? { inviter_note: payload.inviter_note }
            : {}),
          ...(typeof payload.expires_in_ms === 'number'
            ? { expires_in_ms: payload.expires_in_ms }
            : {}),
        })

      case 'im.space.info':
        return action(runtime, payload, 'space.info')
      case 'im.space.rooms.list':
      case 'im.space.list_rooms':
        return action(runtime, payload, 'space.list_rooms')
      case 'im.space.members.list':
        return action(runtime, payload, 'space.members.list')
      case 'im.space.tags.list':
      case 'im.space.tag.list':
        return action(runtime, payload, 'space.tag.list')
      case 'im.space.tag.create':
      case 'im.space.tag.update':
      case 'im.space.tag.delete':
        return action(runtime, payload, endpoint.slice('im.'.length))
      case 'im.space.member.set_tags':
      case 'im.space.room.create':
      case 'im.space.room.attach':
      case 'im.space.room.set_tags':
      case 'im.space.update_meta':
      case 'im.space.members.kick':
      case 'im.space.members.set_role':
      case 'im.space.settings':
      case 'im.space.transfer_owner':
      case 'im.space.leave':
      case 'im.space.delete':
        return action(runtime, payload, endpoint.slice('im.'.length))
      case 'im.space.invite':
        return runtime.rooms.issueInvite({
          ...address(payload),
          actor: ACTOR,
          target_node_id: text(payload, 'target_node_id'),
          target_actor: text(payload, 'target_actor'),
          ...(payload.mode === 'direct' || payload.mode === 'opt_in' ? { mode: payload.mode } : {}),
          ...(payload.history_mode === 'since_joined' ||
          payload.history_mode === 'recent_20' ||
          payload.history_mode === 'all'
            ? { history_mode: payload.history_mode }
            : {}),
        })

      case 'im.room.extension.list':
      case 'im.room.extensions.list':
      case 'im.room.ext.list':
        return action(runtime, payload, 'ext.list')
      case 'im.room.extension.configure':
      case 'im.room.ext.configure':
        return action(runtime, payload, 'ext.configure')
      case 'im.room.extension.upsert':
      case 'im.room.ext.upsert':
        return action(runtime, payload, 'ext.upsert')
      case 'im.room.extension.delete':
      case 'im.room.ext.delete':
        return action(runtime, payload, 'ext.delete')

      case 'im.voice.peers.list':
      case 'im.listVoicePeers': {
        const { room } = requireRoom(runtime, payload)
        const now = Date.now()
        for (const [key, peer] of voicePeers)
          if (now - Number(peer.updated_at) > 60_000) voicePeers.delete(key)
        return [...voicePeers.values()].filter(
          (peer) => peer.room_id === room.room_id && peer.host_node_id === room.host_node_id,
        )
      }
      case 'im.voice.presence': {
        const { room, view } = requireRoom(runtime, payload)
        if (view.kind !== 'voice') throw new Error('wrong_room_kind')
        const candidateTargets =
          payload.target_node_ids ??
          view.members.filter((m) => m.node_id !== nodeId(runtime)).map((m) => m.node_id)
        const targets =
          Array.isArray(candidateTargets) && candidateTargets.length === 0
            ? []
            : uniqueTargets(candidateTargets)
        if (!targets.length) return { sent: 0 }
        return runtime.sendTransient(targets, 'peer.voice.presence', {
          room_id: room.room_id,
          host_node_id: room.host_node_id,
          actor_id: ACTOR,
          joined: payload.joined === true,
          muted: payload.muted === true,
          cam_on: payload.cam_on === true,
          screen_sharing: payload.screen_sharing === true,
          live_streaming: payload.live_streaming === true,
          timestamp:
            typeof payload.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
        })
      }
      case 'im.voice.signal': {
        const { room, view } = requireRoom(runtime, payload)
        if (view.kind !== 'voice') throw new Error('wrong_room_kind')
        const targets = uniqueTargets(
          payload.target_node_ids ??
            (typeof payload.to_node_id === 'string'
              ? [payload.to_node_id]
              : view.members
                  .filter((m) => m.actor === payload.to_actor && m.node_id !== nodeId(runtime))
                  .map((m) => m.node_id)),
        )
        return runtime.sendTransient(targets, 'peer.voice.signal', {
          room_id: room.room_id,
          session_id: text(payload, 'session_id'),
          from_actor: ACTOR,
          to_actor: text(payload, 'to_actor'),
          signal_type: text(payload, 'signal_type'),
          data: object(payload.data, 'data'),
        })
      }
      case 'im.sendTyping':
      case 'im.room.typing': {
        const { room, view } = requireRoom(runtime, payload)
        if (view.kind === 'space') throw new Error('wrong_room_kind')
        const targets = uniqueTargets(
          payload.target_node_ids ??
            view.members.filter((m) => m.node_id !== nodeId(runtime)).map((m) => m.node_id),
        )
        if (!targets.length) return { sent: 0 }
        return runtime.sendTransient(targets, 'peer.room.typing', {
          room_id: room.room_id,
          host_node_id: room.host_node_id,
          actor_id: ACTOR,
        })
      }
      case 'im.attachment.prepare':
      case 'im.attachments.prepare': {
        const { room, view } = requireRoom(runtime, payload)
        const requestedMax =
          typeof payload.max_bytes === 'number' ? payload.max_bytes : 10 * 1024 * 1024
        if (!Number.isSafeInteger(requestedMax) || requestedMax < 0)
          throw new TypeError('invalid attachment size limit')
        const maxBytes = Math.min(10 * 1024 * 1024, view.max_attachment_bytes, requestedMax)
        const encoded = payload.data_base64
        if (typeof encoded !== 'string') throw new TypeError('invalid attachment bytes')
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
          throw new TypeError('invalid attachment bytes')
        const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
        const decodedSize = (encoded.length / 4) * 3 - padding
        if (!Number.isSafeInteger(decodedSize) || decodedSize > maxBytes)
          throw new RangeError('attachment exceeds configured size limit')
        const bytes = Buffer.from(encoded, 'base64')
        if (
          bytes.length !== decodedSize ||
          bytes.length > maxBytes ||
          bytes.toString('base64') !== encoded
        )
          throw new TypeError('invalid attachment bytes')
        const filename = text(payload, 'filename')
        const hasForbiddenCharacter = Array.from(filename).some((character) => {
          const code = character.charCodeAt(0)
          return code < 0x20 || code === 0x7f
        })
        if (
          filename.length > 512 ||
          filename.includes('/') ||
          filename.includes('\\') ||
          hasForbiddenCharacter
        )
          throw new TypeError('invalid attachment filename')
        const mediaType = text(payload, 'media_type')
        if (mediaType.length > 256 || !/^[\w.+-]+\/[\w.+-]+(?:;[\w=.+-]+)*$/u.test(mediaType))
          throw new TypeError('invalid attachment media type')
        const tempDir = await mkdtemp(path.join(os.tmpdir(), 'human-im-attachment-'))
        const filePath = path.join(tempDir, filename)
        try {
          await writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 })
          return await runtime.attachments.prepareFile(filePath, {
            filename,
            mediaType: typeof payload.media_type === 'string' ? payload.media_type : undefined,
            roomId: room.room_id,
            hostNodeId: room.host_node_id,
            maxBytes,
          })
        } finally {
          await rm(tempDir, { recursive: true, force: true })
        }
      }
      case 'im.attachment.upload':
      case 'im.attachments.upload': {
        const manifest = object(payload.manifest, 'manifest') as never
        if (payload.room_id) requireRoom(runtime, payload)
        await runtime.attachments.uploadToTarget(manifest)
        return manifest
      }
      case 'im.attachment.read':
      case 'im.attachments.read': {
        const manifest = object(payload.manifest, 'manifest') as never
        if (payload.room_id) requireRoom(runtime, payload)
        const bytes = await runtime.attachments.read(manifest)
        return { data_base64: Buffer.from(bytes).toString('base64') }
      }
      case 'im.attachment.read_to_file':
      case 'im.attachments.read_to_file':
        await runtime.attachments.readToFile(
          object(payload.manifest, 'manifest') as never,
          text(payload, 'output_path'),
        )
        return true

      case 'im.room.prefs.get':
      case 'im.room.local_prefs.get': {
        const { room } = requireRoom(runtime, payload)
        return (await localStorage(runtime).get<Payload>(roomKey(runtime, room))) ?? {}
      }
      case 'im.room.prefs.update':
      case 'im.room.local_prefs.update': {
        const { room } = requireRoom(runtime, payload)
        const allowed = ['local_alias', 'muted', 'notify_mode', 'pinned'] as const
        const patch = object(
          payload.prefs ??
            (allowed.some((key) => payload[key] !== undefined)
              ? Object.fromEntries(
                  allowed
                    .filter((key) => payload[key] !== undefined)
                    .map((key) => [key, payload[key]]),
                )
              : payload.local_prefs),
          'prefs',
        )
        for (const key of Object.keys(patch))
          if (!(allowed as readonly string[]).includes(key))
            throw new TypeError('invalid local preference')
        if (patch.local_alias !== undefined && typeof patch.local_alias !== 'string')
          throw new TypeError('invalid local_alias')
        for (const key of ['muted', 'pinned'] as const)
          if (patch[key] !== undefined && typeof patch[key] !== 'boolean')
            throw new TypeError(`invalid ${key}`)
        if (
          patch.notify_mode !== undefined &&
          !['all', 'mentions', 'off'].includes(String(patch.notify_mode))
        )
          throw new TypeError('invalid notify_mode')
        const storage = localStorage(runtime)
        const next = { ...((await storage.get<Payload>(roomKey(runtime, room))) ?? {}), ...patch }
        await storage.set(roomKey(runtime, room), next)
        return next
      }
      case 'im.room.prefs.delete':
      case 'im.room.local_prefs.delete': {
        const { room } = requireRoom(runtime, payload)
        return localStorage(runtime).delete(roomKey(runtime, room))
      }
      default:
        throw new Error(`unknown_im_rpc_endpoint:${endpoint}`)
    }
  }
  return { call }
}
