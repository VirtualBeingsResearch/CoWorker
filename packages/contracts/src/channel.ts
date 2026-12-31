/**
 * Pure channel DTOs shared by the base, the channel plugins, and
 * `@coworker/channel-contracts`. They live here instead of `@coworker/core` so
 * contract-only consumers never pull in the runtime; `@coworker/core`
 * re-exports every one of them, so existing imports keep working unchanged.
 */

/** One attachment delivered with an inbound channel message. */
export interface IncomingAttachment {
  filename: string
  media_type: string
  saved_path: string
  data?: string | null
}

/** One known counterpart of a channel, as listed by `list_connections`. */
export interface ConnectionSummary {
  participant_id: string
  channel: string
  kind?: string
  display_name?: string
  active: boolean
  last_sent_at?: string | null
  last_received_at?: string | null
  /** Short channel tag for compact UI rows (e.g. `desktop`); absent means the channel name. */
  compact_label?: string
}

/** One outbound dispatch request routed to a channel. */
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
  /** Internal caller workspace root (main or per-sprite) for attachment sandboxing. */
  workspace_root?: string
}
