import type { ConnectionSummary, IncomingAttachment } from '@coworker/core'

export interface ChannelCapabilities {
  conversation_id: boolean
  attachments: boolean
  extra: boolean
  progress?: boolean
}

export const DEFAULT_CAPABILITIES: ChannelCapabilities = {
  conversation_id: false,
  attachments: false,
  extra: false,
  progress: false,
}

export interface InboundChannelMessage {
  channel: string
  participant_id: string
  conversation_id: string | null
  content: string
  source?: string
  attachments?: IncomingAttachment[]
  metadata?: Record<string, unknown>
}

export interface OutboundChannelMessage {
  participant_id: string
  conversation_id?: string | null
  content: string
  attachments?: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
  metadata?: Record<string, unknown>
}

export interface ProgressTransport {
  channel: string
  participant_id: string
  frame?: Record<string, unknown> | null
  stream_id?: string | null
  telegram_chat_id?: number | string | null
  telegram_message_id?: number | null
}

export interface ChannelStatusSnapshot {
  name: string
  running: boolean
  details?: Record<string, unknown>
}

export type InboundHandler = (message: InboundChannelMessage) => Promise<void> | void

export interface ChannelAdapter {
  readonly name: string
  readonly participantPrefix?: string
  readonly requiresKnownParticipant?: boolean
  start(onInbound: InboundHandler, signal: AbortSignal): Promise<void>
  stop(): Promise<void>
  send(message: OutboundChannelMessage): Promise<string | void>
  status(): ChannelStatusSnapshot
  capabilitiesFor?(participantId: string): ChannelCapabilities
  resolveParticipant?(participantId: string): string | null
  agentInstructions?(): string
  listConnections?(): ConnectionSummary[]
  knownParticipantIds?(): string[]
  recordReceived?(participantId: string): void
  openProgress?(event: InboundChannelMessage, text: string): Promise<ProgressTransport | null>
  overwriteProgress?(
    transport: ProgressTransport,
    message: OutboundChannelMessage,
  ): Promise<{ ok: boolean; result?: string }>
  closeProgress?(transport: ProgressTransport, text: string): Promise<void>
}

export function filterOutboundByCapabilities(
  caps: ChannelCapabilities,
  message: OutboundChannelMessage,
): { filtered: OutboundChannelMessage; omitted: string[] } {
  const omitted: string[] = []
  let conversation_id = message.conversation_id ?? null
  let attachments = message.attachments
  let extra = message.extra

  if (conversation_id && !caps.conversation_id) {
    omitted.push('conversation_id')
    conversation_id = null
  }
  if (attachments && attachments.length > 0 && !caps.attachments) {
    omitted.push('attachments')
    attachments = undefined
  }
  if (extra && Object.keys(extra).length > 0 && !caps.extra) {
    omitted.push('extra')
    extra = undefined
  }

  if (omitted.length === 0) {
    return { filtered: message, omitted }
  }
  return {
    filtered: {
      ...message,
      conversation_id,
      attachments,
      extra,
    },
    omitted,
  }
}
