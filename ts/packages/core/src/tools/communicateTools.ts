import type { Tool } from './registry.js'

export interface CommunicateDispatchRequest {
  participant_id: string
  message: string
  conversation_id?: string | null
  attachments?: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
}

export interface ConnectionSummary {
  participant_id: string
  channel: string
  active: boolean
}

export interface CommunicateDispatcher {
  send(request: CommunicateDispatchRequest): Promise<string>
  listConnections(): ConnectionSummary[]
}

/**
 * Core CoWorker external communication tools (`communicate` and `list_connections`).
 * External replies must go explicitly through `communicate`; plain assistant text
 * remains internal monologue/thinking.
 */
export function createCommunicateTools(dispatcher: CommunicateDispatcher): Tool[] {
  const communicateTool: Tool = {
    definition: {
      name: 'communicate',
      description:
        '向指定通信对象发送消息。participant_id 表示对象；conversation_id 表示同一对象下的某段会话。你的普通文本输出是内心思考，只有调用此工具才会真正发给对方。',
      parameters: {
        type: 'object',
        properties: {
          participant_id: { type: 'string', description: '接收方的 ID（例如 telegram:12345）' },
          message: { type: 'string', description: '要发送的消息内容' },
          conversation_id: { type: 'string', description: '同一 participant_id 下的会话 ID' },
          attachments: {
            type: 'array',
            description: '可选附件列表',
            items: { type: 'object' },
          },
          extra: {
            type: 'object',
            description: '可选信道扩展参数',
          },
        },
        required: ['participant_id', 'message'],
      },
    },
    async execute(args) {
      const participantId = String(args['participant_id'] ?? '').trim()
      if (!participantId) throw new Error('participant_id is required')
      const message = String(args['message'] ?? '')
      const conversationId =
        typeof args['conversation_id'] === 'string' ? args['conversation_id'] : null
      const attachments = Array.isArray(args['attachments'])
        ? (args['attachments'] as Array<Record<string, unknown>>)
        : undefined
      const extra =
        args['extra'] && typeof args['extra'] === 'object' && !Array.isArray(args['extra'])
          ? (args['extra'] as Record<string, unknown>)
          : undefined
      return dispatcher.send({
        participant_id: participantId,
        message,
        conversation_id: conversationId,
        attachments,
        extra,
      })
    },
  }

  const listConnectionsTool: Tool = {
    definition: {
      name: 'list_connections',
      description: '列出当前可用的外部通信连接与最近互动的通信对象。',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
    async execute() {
      const list = dispatcher.listConnections()
      if (list.length === 0) return '当前没有活跃连接。'
      return JSON.stringify(list, null, 2)
    },
  }

  return [communicateTool, listConnectionsTool]
}
