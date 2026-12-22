import { tr } from '@coworker/i18n'
import { bubbleParticipantId, parseBubbleParticipantId } from '../sprite/spriteMessaging.js'
import type { Tool } from './registry.js'

export interface CommunicateDispatchRequest {
  participant_id: string
  message: string
  conversation_id?: string | null
  attachments?: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
  /** Internal provenance for traffic logs (`main`, `sprite:<id>`, `bubble:<id>`); never sent over the channel. */
  actor?: string
  /** Optional display name paired with `actor` for traffic logs. */
  actor_name?: string
}

export interface ConnectionSummary {
  participant_id: string
  channel: string
  kind?: string
  display_name?: string
  active: boolean
  last_sent_at?: string | null
  last_received_at?: string | null
}

export interface CommunicateDispatcher {
  send(request: CommunicateDispatchRequest): Promise<string>
  listConnections(): ConnectionSummary[]
}

/**
 * Core CoWorker external communication tools (`communicate` and `list_connections`)
 * aligned with Python `src/coworker/tools/communicate_tool.py`:
 * - `message` is optional (supports attachment-only or `extra`-only control calls)
 * - Full `attachments` item schema (`type`, `filename`, `media_type`, `path`)
 * - `list_connections` grouped by channel with localized activity lines
 */
export function createCommunicateTools(dispatcher: CommunicateDispatcher): Tool[] {
  const communicateTool: Tool = {
    definition: {
      name: 'communicate',
      description:
        '向指定通信对象发送消息。participant_id 可以是外部参与者，也可以是内部地址：main（主线）、sprite:<id>（精灵）、bubble:<id>（泡泡）。conversation_id 表示同一对象下的某段会话。attachments 和 extra 的支持情况由目标信道决定。',
      parameters: {
        type: 'object',
        properties: {
          participant_id: { type: 'string', description: '接收方的 ID' },
          message: { type: 'string', description: '要发送的消息内容' },
          conversation_id: {
            type: 'string',
            description: '同一 participant_id 下的会话 ID。',
          },
          attachments: {
            type: 'array',
            description: '可选附件；具体支持情况由目标信道决定。',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  description: '附件类型：image / file',
                  enum: ['image', 'file'],
                },
                filename: {
                  type: 'string',
                  description: '可选展示文件名；默认使用 path 的文件名',
                },
                media_type: {
                  type: 'string',
                  description: '可选 MIME 类型；默认按文件扩展名推断',
                },
                path: {
                  type: 'string',
                  description: '本地文件绝对或相对路径',
                },
              },
              required: ['path'],
            },
          },
          extra: {
            type: 'object',
            description: '低频信道扩展；具体白名单由目标信道决定。',
          },
        },
        required: ['participant_id'],
      },
    },
    async execute(args) {
      const participantId = String(args['participant_id'] ?? '').trim()
      if (!participantId) throw new Error('participant_id is required')
      const message = typeof args['message'] === 'string' ? args['message'] : ''
      const conversationId =
        typeof args['conversation_id'] === 'string' && args['conversation_id'].trim()
          ? args['conversation_id']
          : null
      const attachments = Array.isArray(args['attachments'])
        ? (args['attachments'] as Array<Record<string, unknown>>)
        : undefined
      if (
        args['extra'] !== undefined &&
        (typeof args['extra'] !== 'object' ||
          args['extra'] === null ||
          Array.isArray(args['extra']))
      ) {
        throw new Error(tr('tool_result.communicate.extra_object'))
      }
      const extra =
        args['extra'] && typeof args['extra'] === 'object' && !Array.isArray(args['extra'])
          ? (args['extra'] as Record<string, unknown>)
          : undefined
      // A bubble-scoped wrapper passes its own address as `actor`; forward it
      // only when it really names a bubble, so internal deliveries (a sprite
      // seeing whom it is talking to) keep honest provenance and the main
      // line cannot claim another sender.
      const actorBubble =
        typeof args['actor'] === 'string' ? parseBubbleParticipantId(args['actor']) : null
      return dispatcher.send({
        participant_id: participantId,
        message,
        conversation_id: conversationId,
        attachments,
        extra,
        ...(actorBubble ? { actor: bubbleParticipantId(actorBubble) } : {}),
      })
    },
  }

  const listConnectionsTool: Tool = {
    definition: {
      name: 'list_connections',
      description:
        '列出所有信道的在线连接与已知通信对象（WS/SSE 在线流、企微群聊/用户、Telegram、微信、OpenAI、Desktop actor）',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
    async execute() {
      const infos = dispatcher.listConnections()
      if (infos.length === 0) {
        return tr('tool_result.communicate.no_connections')
      }
      const byChannel = new Map<string, ConnectionSummary[]>()
      for (const info of infos) {
        const list = byChannel.get(info.channel) ?? []
        list.push(info)
        byChannel.set(info.channel, list)
      }
      const lines: string[] = []
      for (const channel of [...byChannel.keys()].sort()) {
        lines.push(`${channel}:`)
        const items = [...(byChannel.get(channel) ?? [])].sort((a, b) =>
          a.participant_id.localeCompare(b.participant_id),
        )
        for (const info of items) {
          const activity = tr('tool_result.communicate.connection_activity', {
            sent: info.last_sent_at || tr('tool_result.communicate.connection_none'),
            received: info.last_received_at || tr('tool_result.communicate.connection_none'),
          })
          const displayName = info.display_name ? ` (${info.display_name})` : ''
          lines.push(
            tr('tool_result.communicate.connection_line', {
              participant: info.participant_id,
              activity,
              display_name: displayName,
            }),
          )
        }
      }
      return lines.join('\n')
    },
  }

  return [communicateTool, listConnectionsTool]
}
