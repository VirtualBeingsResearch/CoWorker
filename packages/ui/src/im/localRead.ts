import type { HumanImMessage } from './rooms/types.js'

const MAX_PENDING = 100
export const DM_HISTORY_LIMIT = 100

type Received = Pick<HumanImMessage, 'id' | 'timestamp'>
type ConversationRead = { seen: readonly string[]; pending: readonly Received[] }
export type LocalRead = ReadonlyMap<string, ConversationRead>
const empty: ConversationRead = { seen: [], pending: [] }

function put(state: LocalRead, key: string, value: ConversationRead): LocalRead {
  return new Map(state).set(key, value)
}

export function markLocalRead(state: LocalRead, key: string, id: string): LocalRead {
  const current = state.get(key) ?? empty
  if (current.seen.includes(id)) return state
  return put(state, key, {
    seen: [...current.seen, id],
    pending: current.pending.filter((pending) => pending.id !== id),
  })
}

/** A manual read clears the currently known unread IDs in one update. */
export function markConversationRead(
  state: LocalRead,
  key: string,
  ids: readonly string[],
): LocalRead {
  const current = state.get(key) ?? empty
  const seen = new Set(current.seen)
  for (const id of ids) seen.add(id)
  for (const message of current.pending) seen.add(message.id)
  if (!current.pending.length && seen.size === current.seen.length) return state
  return put(state, key, { seen: [...seen], pending: [] })
}

/** Keep learned incoming IDs pending when the latest preview becomes an outgoing DM. */
export function noteIncomingDm(
  state: LocalRead,
  key: string,
  { id, timestamp }: Received,
): LocalRead {
  const current = state.get(key) ?? empty
  if (current.seen.includes(id) || current.pending.some((message) => message.id === id))
    return state
  return put(state, key, {
    seen: current.seen,
    pending: [...current.pending, { id, timestamp }].slice(-MAX_PENDING),
  })
}

export function pruneDmHistory(
  state: LocalRead,
  key: string,
  history: readonly Received[],
): LocalRead {
  const current = state.get(key)
  const oldest = history[0]?.timestamp
  if (!current || !oldest || history.length < DM_HISTORY_LIMIT) return state
  // An incoming message that predates the fetchable window can no longer be exposed.
  // Preserve equal timestamps and messages received during the fetch.
  const pending = current.pending.filter((message) => message.timestamp >= oldest)
  return pending.length === current.pending.length
    ? state
    : put(state, key, { ...current, pending })
}

/** Drop the local read markers for a conversation whose messages were deleted. */
export function forgetLocalRead(state: LocalRead, key: string): LocalRead {
  if (!state.has(key)) return state
  const next = new Map(state)
  next.delete(key)
  return next
}

export function hasUnreadDm(state: LocalRead, key: string, preview?: HumanImMessage): boolean {
  const local = state.get(key) ?? empty
  return (
    local.pending.length > 0 ||
    (preview?.direction === 'inbound' &&
      preview.status === 'received' &&
      !local.seen.includes(preview.id))
  )
}

export function encodeLocalRead(state: LocalRead): string {
  return JSON.stringify([...state])
}

export function decodeLocalRead(json: string | null): LocalRead {
  const state = new Map<string, ConversationRead>()
  if (json === null) return state
  try {
    const saved: unknown = JSON.parse(json)
    if (!Array.isArray(saved)) return state
    for (const entry of saved) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
      const value: unknown = entry[1]
      if (
        !value ||
        typeof value !== 'object' ||
        !('seen' in value) ||
        !Array.isArray(value.seen) ||
        !('pending' in value) ||
        !Array.isArray(value.pending)
      )
        continue
      const seen = value.seen.filter((id): id is string => typeof id === 'string')
      const read = new Set(seen)
      state.set(entry[0], {
        seen,
        pending: value.pending
          .slice(-MAX_PENDING)
          .flatMap((item: unknown) =>
            item &&
            typeof item === 'object' &&
            'id' in item &&
            typeof item.id === 'string' &&
            !read.has(item.id) &&
            'timestamp' in item &&
            typeof item.timestamp === 'string' &&
            Number.isFinite(Date.parse(item.timestamp))
              ? [{ id: item.id, timestamp: item.timestamp }]
              : [],
          ),
      })
    }
  } catch {
    // Malformed or unavailable storage falls back to this panel's state.
  }
  return state
}
