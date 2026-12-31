import type { ConnectionSummary } from '@coworker/core'
import type {
  ChannelCapabilities,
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

export interface ChannelStatusSnapshot {
  name: string
  running: boolean
  details?: Record<string, unknown>
}

/**
 * Legacy adapter surface (registry-driven `start(onInbound, signal)`). Only
 * the interim `stream` fallback adapter still speaks it; channel plugins use
 * the descriptor-based `ChannelAdapter` from `@coworker/channel-contracts`,
 * which the registry wraps into this shape internally.
 */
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
}
