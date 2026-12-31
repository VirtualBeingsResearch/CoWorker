/**
 * Pure channel protocol primitives: message envelopes, capabilities, health
 * reporting, and the adapter surface a channel implements. Everything here is
 * dependency-free protocol (no runtime, no i18n) so any trust tier can depend
 * on this package.
 */

import type { ConnectionSummary, IncomingAttachment } from '@coworker/contracts'
import type { ChannelRuntimeContext } from './context.js'
import type { ChannelProgressHandler } from './progress.js'
import type { ChannelDescriptor, ChannelLocalizedText } from './descriptor.js'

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
  /** Internal caller workspace root (main or per-sprite) for attachment sandboxing. */
  workspace_root?: string
}

export type InboundHandler = (message: InboundChannelMessage) => Promise<void> | void

/**
 * Whether an inbound event says anything: text the Agent can read, or an
 * attachment it can open. An event with neither is not a message — delivering
 * it would only leave the model answering an empty turn.
 */
export function hasInboundContent(
  content: string,
  attachments?: readonly unknown[] | null,
): boolean {
  return content.trim().length > 0 || (attachments?.length ?? 0) > 0
}

/**
 * A send whose outcome the channel has already put into words (a localized
 * failure text or a partial-delivery note). Whoever relays it must pass it on
 * as is: the channel has already settled what reached the recipient, so
 * retrying it as a normal send would repeat part of the message.
 */
export class ChannelDeliveryError extends Error {
  constructor(content: string) {
    super(content)
    this.name = 'ChannelDeliveryError'
  }
}

/**
 * An inbound sender the access policy rejected. The base carries the channel
 * and participant for traffic and tests; the message is supplied by whoever
 * throws it (the host localizes it through its own i18n). Channel adapters
 * catch the base class to answer with the localized rejection notice.
 */
export class ChannelAccessDeniedError extends Error {
  constructor(
    readonly channel: string,
    readonly participantId: string,
    message = `${channel} denied inbound from ${participantId}`,
  ) {
    super(message)
    this.name = 'ChannelAccessDeniedError'
  }
}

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

/** Drops the fields a channel cannot carry, reporting what was omitted. */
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

export type ChannelHealthState = 'healthy' | 'degraded' | 'error' | 'stopped'

/** One health report a channel pushes through `ChannelRuntimeContext.reportHealth`. */
export interface ChannelHealthReport {
  readonly state: ChannelHealthState
  readonly summary?: string
  readonly error?: string
  readonly metrics?: Readonly<Record<string, number | string | boolean>>
}

/** Runtime status of one registered channel as surfaced to clients and the UI. */
export interface ChannelStatusSnapshot {
  readonly id: string
  /** Compatibility alias for older clients; always equal to `id`. */
  readonly name: string
  readonly pluginId: string | null
  readonly displayName: ChannelLocalizedText
  readonly running: boolean
  readonly health: ChannelHealthState
  readonly summary?: string
  readonly error?: string
  readonly metrics?: Readonly<Record<string, number | string | boolean>>
  readonly details?: Record<string, unknown>
  readonly updatedAt: string
}

/**
 * Runtime a channel plugin implements. The host injects the fully wired
 * {@link ChannelRuntimeContext} into `start()`, so an adapter never imports
 * base internals nor opens constructor back doors.
 */
export interface ChannelAdapter {
  start(ctx: ChannelRuntimeContext): Promise<void>
  stop(): Promise<void>
  send(message: OutboundChannelMessage): Promise<string | void>
  status(): Omit<
    ChannelStatusSnapshot,
    'id' | 'name' | 'pluginId' | 'displayName' | 'updatedAt'
  > & {
    readonly name?: string
  }
  capabilitiesFor?(participantId: string): ChannelCapabilities
  resolveParticipant?(rawParticipantId: string): string | null
  listConnections?(context?: {
    readonly actor?: string
  }): ConnectionSummary[] | Promise<ConnectionSummary[]>
  knownParticipantIds?(): string[]
  /** Progressive-reply placeholder handler; opened via the host coordinator. */
  readonly progress?: ChannelProgressHandler
}

/**
 * Read-only channel metadata the base queries instead of hard-coding channel
 * names (`source.*` labels, Persona channel inference, control addresses,
 * bubble handoff transparency).
 */
export interface ChannelMetadataQuery {
  resolveSourceLabel(source: string, locale: 'zh-CN' | 'en'): string | null
  inferChannelFromParticipant(participantId: string): string | null
  isControlParticipant(participantId: string): boolean
  hasDefaultHandoffTransparency(participantId: string): boolean
  listDescriptors(): readonly ChannelDescriptor[]
}
