/**
 * Every admin history entry carries a monotonically increasing index so the
 * navigation guard can bounce the pointer back to an accepted entry without
 * duplicating stack entries. Plain `pushState`/`replaceState` calls erase
 * `__cwNavIdx` (their state replaces the old one), so all admin code must go
 * through these helpers.
 */

type AdminHistoryState = Record<string, unknown> & { __cwNavIdx?: number }

function readIndex(): number | null {
  const state = window.history.state as AdminHistoryState | null
  return typeof state?.__cwNavIdx === 'number' ? state.__cwNavIdx : null
}

/** Seed the index for entries created before the guard mounted. */
export function ensureAdminHistoryIndex(): number {
  const existing = readIndex()
  if (existing !== null) return existing
  const state = (window.history.state ?? {}) as AdminHistoryState
  window.history.replaceState({ ...state, __cwNavIdx: 0 }, '', window.location.href)
  return 0
}

export function readAdminHistoryIndex(): number | null {
  return readIndex()
}

/** New entry one step deeper than the current one, keeping the index chain. */
export function pushAdminHistory(url: string): number {
  const nextIdx = ensureAdminHistoryIndex() + 1
  window.history.pushState({ __cwNavIdx: nextIdx }, '', url)
  return nextIdx
}

/** Rewrite the current entry without erasing its index or other state keys. */
export function replaceAdminHistory(url: string): void {
  const state = (window.history.state ?? {}) as AdminHistoryState
  const idx = readIndex() ?? ensureAdminHistoryIndex()
  window.history.replaceState({ ...state, __cwNavIdx: idx }, '', url)
}
