import {
  RoomError,
  type HumanImRuntime,
  type HumanRoomInviteInput,
  type HumanRoomPostOptions,
} from './im/runtime.js'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new RoomError('invalid_request')
  return value as Record<string, unknown>
}

function string(value: unknown, max = 128): string {
  if (typeof value !== 'string' || !value.length || value.length > max)
    throw new RoomError('invalid_request')
  return value
}

function optionalString(value: unknown, max?: number) {
  return value === undefined ? undefined : string(value, max)
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new RoomError('invalid_request')
  return value
}

function choice<const T extends string>(value: unknown, choices: readonly T[]): T {
  const result = choices.find((choice) => choice === value)
  if (result === undefined) throw new RoomError('invalid_request')
  return result
}

function strings(value: unknown, count: number) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > count) throw new RoomError('invalid_request')
  return value.map((entry) => string(entry))
}

export const roomMethods = new Set([
  'listRooms',
  'listHostedRooms',
  'retireHostedRoom',
  'listRoomInvites',
  'listRoomInbox',
  'listRoomDmMessages',
  'listRoomDmPreviews',
  'sendRoomDm',
  'readRoomInbox',
  'createRoom',
  'syncRoom',
  'postRoom',
  'roomAction',
  'issueRoomInvite',
  'respondRoomInvite',
  'setVoicePresence',
  'sendVoiceSignal',
  'pollRoomVoice',
])

export function roomRpc(runtime: HumanImRuntime, method: string, fields: Record<string, unknown>) {
  switch (method) {
    case 'listRooms':
      return runtime.listRooms()
    case 'listHostedRooms':
      return runtime.listHostedRooms()
    case 'retireHostedRoom':
      return runtime.retireHostedRoom(string(fields.roomId))
    case 'listRoomInvites':
      return runtime.listRoomInvites()
    case 'listRoomInbox':
      return runtime.listRoomInbox()
    case 'listRoomDmPreviews':
      return runtime.listRoomDmPreviews()
    case 'readRoomInbox':
      return runtime.readRoomInbox(string(fields.id, 256))
    case 'respondRoomInvite':
      return runtime.respondRoomInvite(
        string(fields.inviteId),
        choice(fields.decision, ['accept', 'decline']),
      )
    case 'createRoom': {
      const input = object(fields.input)
      const parent = input.parent_space === undefined ? undefined : object(input.parent_space)
      const id = optionalString(input.room_id)
      return runtime.createRoom(
        {
          kind: choice(input.kind, ['group', 'channel', 'space', 'voice']),
          name: string(input.name, 256),
          ...(id === undefined ? {} : { room_id: id }),
          ...(input.members_visible === undefined
            ? {}
            : { members_visible: boolean(input.members_visible) }),
          ...(parent === undefined
            ? {}
            : {
                parent_space: {
                  room_id: string(parent.room_id),
                  host_node_id: string(parent.host_node_id),
                },
              }),
        },
        optionalString(fields.hostNodeId),
      )
    }
    case 'issueRoomInvite': {
      const input = object(fields.input)
      const invitation: HumanRoomInviteInput = {
        room_id: string(input.room_id),
        host_node_id: string(input.host_node_id),
        target_node_id: string(input.target_node_id),
        target_actor: string(input.target_actor),
        ...(input.mode === undefined ? {} : { mode: choice(input.mode, ['direct', 'opt_in']) }),
        ...(input.history_mode === undefined
          ? {}
          : { history_mode: choice(input.history_mode, ['since_joined', 'recent_20', 'all']) }),
        ...(input.inviter_note === undefined || input.inviter_note === ''
          ? {}
          : { inviter_note: string(input.inviter_note, 2048) }),
      }
      return runtime.issueRoomInvite(invitation)
    }
  }
  const room = string(fields.roomId)
  const host = string(fields.hostNodeId)
  switch (method) {
    case 'listRoomDmMessages':
    case 'sendRoomDm': {
      const scope = {
        roomId: room,
        hostNodeId: host,
        peerNodeId: string(fields.peerNodeId, 64),
        actorId: string(fields.actorId),
      }
      return method === 'listRoomDmMessages'
        ? runtime.listRoomDmMessages(scope)
        : runtime.sendRoomDm(scope, string(fields.text, 8_000))
    }
    case 'syncRoom':
      return runtime.syncRoom(room, host)
    case 'postRoom': {
      const input = fields.options === undefined ? {} : object(fields.options)
      const thread = optionalString(input.thread_root_id)
      const reply = optionalString(input.reply_to_id)
      const mentions = strings(input.mentions, 64)
      const attachments = strings(input.attachmentIds, 8)
      const options: HumanRoomPostOptions = {
        ...(thread === undefined ? {} : { thread_root_id: thread }),
        ...(reply === undefined ? {} : { reply_to_id: reply }),
        ...(mentions === undefined ? {} : { mentions }),
        ...(input.mention_all === undefined ? {} : { mention_all: boolean(input.mention_all) }),
        ...(attachments === undefined ? {} : { attachmentIds: attachments }),
      }
      if (typeof fields.content !== 'string' || Buffer.byteLength(fields.content) > 32 * 1024)
        throw new RoomError('invalid_message')
      return runtime.postRoom(room, host, fields.content, options)
    }
    case 'roomAction':
      return runtime.roomAction(
        room,
        host,
        string(fields.action, 64),
        fields.params === undefined ? undefined : object(fields.params),
      )
    case 'setVoicePresence': {
      const input = object(fields.input)
      return runtime.setVoicePresence(room, host, {
        sessionId: string(input.sessionId),
        joined: boolean(input.joined),
        muted: boolean(input.muted),
        camOn: boolean(input.camOn),
        screenSharing: boolean(input.screenSharing),
        liveStreaming: boolean(input.liveStreaming),
      })
    }
    case 'sendVoiceSignal': {
      const input = object(fields.input)
      const data = object(input.data)
      return runtime.sendVoiceSignal(room, host, {
        sessionId: string(input.sessionId),
        targetSessionId: string(input.targetSessionId),
        targetNodeId: string(input.targetNodeId),
        targetActor: string(input.targetActor),
        signalType: choice(input.signalType, ['offer', 'answer']),
        data: { sdp: string(data.sdp, 48 * 1024) },
      })
    }
    case 'pollRoomVoice': {
      const cursor = fields.cursor ?? 0
      if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)
        throw new RoomError('invalid_request')
      return runtime.pollRoomVoice(room, host, cursor)
    }
    default:
      throw new RoomError('invalid_request')
  }
}
