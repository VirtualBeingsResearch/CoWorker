/**
 * Progressive-reply placeholder contract ("thinking…" bubble). A channel owns
 * how its placeholder is addressed privately; the base only carries an opaque
 * handle, so no channel-specific field ever leaks into shared types again.
 */

import type { InboundChannelMessage, OutboundChannelMessage } from './adapter.js'

/**
 * How far a placeholder reply's remaining content got (Python
 * `ProgressTailDelivery`). The counts cover only what this delivery was asked
 * to send: the first text chunk already went into the placeholder itself.
 */
export interface ProgressTailDelivery {
  chunksSent: number
  chunksTotal: number
  attachmentsSent: number
  attachmentsTotal: number
  /** Why delivery stopped; absent when everything was sent. */
  error?: string
}

/** Whether a tail delivery finished without an error. */
export function tailDeliveryComplete(delivery: ProgressTailDelivery): boolean {
  return delivery.error === undefined
}

/**
 * Channel-private, opaque placeholder state (e.g. Telegram:
 * `{ chat_id, message_id }`; WeCom: `{ frame, stream_id }`). The base never
 * interprets `state`; it persists and hands it back verbatim.
 */
export interface OpaqueProgressHandle {
  readonly channel: string
  readonly participant_id: string
  readonly state: Readonly<Record<string, unknown>>
  /** Whether the handle may be persisted to `channel_progress.json` and restored after a restart. */
  readonly restorable?: boolean
}

/**
 * Lifecycle of one open placeholder, implemented by a channel that supports
 * `progress` capabilities. The host opens it when an inbound message starts a
 * turn and overwrites it with the reply (or closes it) afterwards.
 */
export interface ChannelProgressHandler {
  open(event: InboundChannelMessage, text: string): Promise<OpaqueProgressHandle | null>
  overwrite(
    handle: OpaqueProgressHandle,
    message: OutboundChannelMessage,
  ): Promise<{ ok: boolean; result?: string }>
  /** Changes the text of an open placeholder without ending it (e.g. "handed to X"). */
  update?(handle: OpaqueProgressHandle, text: string): Promise<void>
  close(handle: OpaqueProgressHandle, text: string): Promise<void>
  /**
   * Validates the `state` of a handle deserialized after a restart; returning
   * `false` (or omitting the method) downgrades the handle to unaddressable.
   * Default when omitted: accept.
   */
  validateRestoredState?(state: Readonly<Record<string, unknown>>): boolean
}
