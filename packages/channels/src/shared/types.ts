import type { ConnectionSummary, IncomingAttachment } from '@coworker/core'
import type { AccessDirection } from './access.js'
import type { ChannelTrafficStore } from './traffic.js'

/**
 * Access surface the registry hands to a channel (Python's `ChannelAccessController`).
 *
 * It lets a channel reject an inbound sender *before* recording protocol state
 * such as contacts or cursors, and to log the rejection notice it sends back.
 */
export interface ChannelAccessController {
  allows(channel: string, participantId: string, direction: AccessDirection): boolean
  readonly traffic: ChannelTrafficStore
}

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
  /** Internal provenance for traffic logs; never sent to the channel adapter payload. */
  actor?: string
  actor_name?: string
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

export interface ChannelManagementProvider {
  managementSnapshot(): unknown
  executeManagementCommand(command: string, body: Record<string, unknown>): Promise<unknown>
}

export type InboundHandler = (message: InboundChannelMessage) => Promise<void> | void

/**
 * Hand one message to an inbound handler from a foreign event turn (an SDK
 * callback, a socket event) where nobody awaits the result.
 *
 * The handler is called synchronously; a synchronous throw and a rejected
 * promise both go to `onError`, so neither can become an unhandled rejection.
 */
export function invokeInboundSafely(
  handler: InboundHandler,
  message: InboundChannelMessage,
  onError: (err: unknown) => void,
): void {
  try {
    const result = handler(message)
    if (result && typeof (result as Promise<void>).then === 'function') {
      void (result as Promise<void>).catch(onError)
    }
  } catch (err) {
    onError(err)
  }
}

export interface ChannelAdapter {
  readonly name: string
  readonly participantPrefix?: string
  readonly requiresKnownParticipant?: boolean
  start(onInbound: InboundHandler, signal: AbortSignal): Promise<void>
  stop(): Promise<void>
  /**
   * Installed by the registry right before `start()`. A channel that records
   * protocol state for inbound senders uses it to enforce the inbound policy
   * first (Python `set_access_controller` + `ensure_inbound_allowed`).
   */
  setAccessController?(access: ChannelAccessController): void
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
  /**
   * Changes the text of an open placeholder without ending it, for a handoff
   * that keeps the user waiting ("handed to X; X is thinking").
   */
  updateProgress?(transport: ProgressTransport, text: string): Promise<void>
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
      // Attribution is transport metadata, not a channel capability: keep it
      // even after a channel-specific feature is stripped.
      ...(message.actor ? { actor: message.actor } : {}),
      ...(message.actor_name ? { actor_name: message.actor_name } : {}),
    },
    omitted,
  }
}
