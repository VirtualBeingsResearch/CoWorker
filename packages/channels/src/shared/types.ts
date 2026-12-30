import type { ConnectionSummary } from '@coworker/core'
import type {
  ChannelCapabilities,
  InboundChannelMessage,
  InboundHandler,
  OutboundChannelMessage,
} from '@coworker/channel-contracts'
import type { AccessDirection } from './access.js'
import type { ChannelTrafficStore } from './traffic.js'

// Pure channel protocol primitives live in `@coworker/channel-contracts`; the
// legacy adapter surface below still speaks the same message envelopes.
export type {
  ChannelCapabilities,
  InboundChannelMessage,
  InboundHandler,
  OutboundChannelMessage,
} from '@coworker/channel-contracts'
export {
  DEFAULT_CAPABILITIES,
  filterOutboundByCapabilities,
  invokeInboundSafely,
} from '@coworker/channel-contracts'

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
