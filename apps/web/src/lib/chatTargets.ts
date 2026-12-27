/**
 * Pure multi-target Web Chat helpers: URL targets, per-target history keys,
 * inbound routing by top-level `conversation_id`, unread counters, and the
 * pending-reply counter behind the composing indicator.
 *
 * Keep this module free of React and browser globals so the rules can be
 * tested directly; `ChatDock` only supplies the values.
 */

export const MAIN_CHAT_TARGET = 'main'
export const SPRITE_CHAT_TARGET_PREFIX = 'sprite:'

/** The canonical chat target of one sprite. */
export function spriteChatTarget(spriteId: string): string {
  return `${SPRITE_CHAT_TARGET_PREFIX}${spriteId.trim()}`
}

/** The sprite id encoded in `sprite:<id>`, or `null` for any other target. */
export function parseSpriteChatTarget(target: unknown): string | null {
  if (typeof target !== 'string') return null
  const value = target.trim()
  if (!value.startsWith(SPRITE_CHAT_TARGET_PREFIX)) return null
  return value.slice(SPRITE_CHAT_TARGET_PREFIX.length).trim() || null
}

/**
 * `?chat=sprite:<id>` or `?chat=main`; anything else (including no parameter)
 * selects the main line.
 */
export function parseInitialChatTarget(search: string): string {
  const params = new URLSearchParams(search)
  const raw = (params.get('chat') || '').trim()
  if (raw === MAIN_CHAT_TARGET) return MAIN_CHAT_TARGET
  const spriteId = parseSpriteChatTarget(raw)
  return spriteId ? spriteChatTarget(spriteId) : MAIN_CHAT_TARGET
}

/**
 * Storage key of one target's local history. The main line keeps its original
 * key byte-for-byte so existing browsers lose no history; a sprite thread is
 * namespaced by its target.
 */
export function chatHistoryKey(clientId: string, target: string): string {
  const base = `coworker-web-chat-history:${clientId}`
  return target === MAIN_CHAT_TARGET ? base : `${base}:${target}`
}

export type InboundChatRoute = {
  /** `'main'` or `sprite:<id>`, decided only by the top-level conversation_id. */
  target: string
  /** Top-level speaker provenance, when the host provided it. */
  actor: string
  actorName: string
  conversationId: string | null
}

/**
 * Routes one SSE `chat.reply` frame. The top-level `conversation_id` is the
 * only routing signal: `extra` is reserved for channel events such as handoff
 * notices and connection status.
 */
export function routeInboundChatTarget(payload: unknown): InboundChatRoute {
  const record =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {}
  const rawConversation =
    typeof record.conversation_id === 'string' ? record.conversation_id.trim() : ''
  const spriteId = parseSpriteChatTarget(rawConversation)
  const actor = typeof record.actor === 'string' ? record.actor.trim() : ''
  const actorName = typeof record.actor_name === 'string' ? record.actor_name.trim() : ''
  return {
    target: spriteId ? spriteChatTarget(spriteId) : MAIN_CHAT_TARGET,
    actor,
    actorName,
    conversationId: rawConversation || null,
  }
}

/** Adds one unread message unless that target is open and in view. */
export function nextUnreadCount(
  counts: Readonly<Record<string, number>>,
  target: string,
  isVisible: boolean,
): Record<string, number> {
  if (isVisible) return clearUnreadCount(counts, target)
  return {
    ...counts,
    [target]: Math.min(99, Math.max(0, counts[target] || 0) + 1),
  }
}

/** Resets one target's unread badge. */
export function clearUnreadCount(
  counts: Readonly<Record<string, number>>,
  target: string,
): Record<string, number> {
  if (!counts[target]) return counts as Record<string, number>
  return { ...counts, [target]: 0 }
}

/** Total unread count across every target, capped for the launcher badge. */
export function totalUnreadCount(counts: Readonly<Record<string, number>>): number {
  const total = Object.values(counts).reduce((sum, value) => sum + Math.max(0, value || 0), 0)
  return Math.min(99, total)
}

/** Unread pill text: `99+` past the cap. */
export function unreadBadgeText(count: number): string {
  return count >= 99 ? '99+' : String(Math.max(0, count))
}

/**
 * Per-target count of outgoing messages still awaiting the counterpart's
 * reply; the dock shows its composing indicator while this is positive.
 */
export function markChatReplyPending(
  pending: Readonly<Record<string, number>>,
  target: string,
): Record<string, number> {
  return { ...pending, [target]: Math.max(0, pending[target] || 0) + 1 }
}

/** One failed send no longer expects a reply. */
export function dropChatReplyPending(
  pending: Readonly<Record<string, number>>,
  target: string,
): Record<string, number> {
  const current = Math.max(0, pending[target] || 0)
  if (!current) return pending as Record<string, number>
  return { ...pending, [target]: current - 1 }
}

/**
 * One real reply settles the whole wait for its target. Consecutive sends
 * share a single composing indicator, so the first answer must clear it
 * instead of leaving it queued for every remaining send of the burst.
 */
export function settleChatReplyPending(
  pending: Readonly<Record<string, number>>,
  target: string,
): Record<string, number> {
  if (!pending[target]) return pending as Record<string, number>
  return { ...pending, [target]: 0 }
}
