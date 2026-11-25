export interface InboundChannelMessage {
  channel: string
  participant_id: string
  conversation_id: string | null
  content: string
  metadata?: Record<string, unknown>
}

export interface OutboundChannelMessage {
  participant_id: string
  conversation_id?: string | null
  content: string
  metadata?: Record<string, unknown>
}

export interface ChannelStatusSnapshot {
  name: string
  running: boolean
  details?: Record<string, unknown>
}

export type InboundHandler = (message: InboundChannelMessage) => Promise<void> | void

export interface ChannelAdapter {
  readonly name: string
  start(onInbound: InboundHandler, signal: AbortSignal): Promise<void>
  stop(): Promise<void>
  send(message: OutboundChannelMessage): Promise<void>
  status(): ChannelStatusSnapshot
}
