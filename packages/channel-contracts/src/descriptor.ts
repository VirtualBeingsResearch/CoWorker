/**
 * Static, declarative metadata every message channel publishes once at
 * registration. The descriptor is the single source of truth for routing,
 * access-control channel names, Persona channel inference, bubble handoff
 * transparency, and localized display names across the whole base.
 */

/** Globally unique, stable channel id shape (`tg`, `wecom`, `channel-x`). */
export const CHANNEL_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/

/**
 * Human-facing text in one or both supported locales. A plain string is used
 * as is; the object form carries the `zh-CN` and `en` renderings so the base
 * can localize `[from …]` labels, audit rows, and UI cards without hard-coding
 * channel names.
 */
export type ChannelLocalizedText = string | { readonly 'zh-CN': string; readonly en: string }

/** Sprite outbound authorization model of a channel. */
export type SpriteAuthorizationMode = 'host_allowlist' | 'channel_managed'

/** How a channel feeds inbound messages into the base. */
export type ChannelInboundMode = 'direct_inbox' | 'custom'

export interface ChannelDescriptor {
  /** Globally unique stable channel id, matching {@link CHANNEL_ID_PATTERN}. */
  readonly id: string
  /**
   * Localized display name, automatically supplied to inbound `[from …]`
   * labels, audit logs, memory records, and the access panel.
   */
  readonly displayName: ChannelLocalizedText
  /**
   * Standard address prefixes for longest-prefix routing and Persona channel
   * inference (e.g. `['tg:', 'telegram:']`). Non-empty and collision-free
   * across all registered channels.
   */
  readonly prefixes?: readonly string[]
  /**
   * Custom address matcher used when no prefix matched; candidates run in
   * descending {@link ChannelDescriptor.priority} order.
   */
  readonly matches?: (participantId: string) => boolean
  /** Match priority for {@link ChannelDescriptor.matches} (default `0`; `builtin:im` uses `100`). */
  readonly priority?: number
  /**
   * Fine-grained access-control channel name for a participant; defaults to
   * {@link ChannelDescriptor.id} (the `stream` channel maps `coworker-desktop:*`
   * to `desktop`).
   */
  readonly accessChannelFor?: (participantId: string) => string
  /**
   * Host-controlled addresses of this channel (e.g. `['openai:control']`);
   * Persona/Sprite guards recognize them without hard-coding channel names.
   */
  readonly controlParticipants?: readonly string[] | ((participantId: string) => boolean)
  /** Whether bubble handoff transparency is on by default (replaces the hard-coded matcher table). */
  readonly defaultHandoffTransparency?: boolean
  /**
   * Sprite send authorization model:
   * - `'host_allowlist'` (default): the send must hit `authorized_participants`,
   *   a taken-over session, or Web Chat, and is signed automatically.
   * - `'channel_managed'` (builtin trust only): the channel authenticates the
   *   actor itself.
   */
  readonly spriteAuthorization?: SpriteAuthorizationMode
  /**
   * Inbound mode:
   * - `'direct_inbox'` (default): inbound goes through `publishInbound()` into
   *   the unified gate and the main-line inbox.
   * - `'custom'`: the channel drives `ATTENTION_SERVICE` itself, while still
   *   reusing the unified access / traffic / status / outbound path.
   */
  readonly inboundMode?: ChannelInboundMode
  /**
   * Whether this channel is the fallback when no prefix, matcher, or adapter
   * resolution hits. Builtin trust only, and globally unique; occupied by
   * `builtin:channel-stream`.
   */
  readonly isFallback?: boolean
  /** Whether sending requires the participant to be known (default `false`). */
  readonly requiresKnownParticipant?: boolean
}
