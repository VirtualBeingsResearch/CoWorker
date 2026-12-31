/**
 * Option data, keyboard rules, and menu geometry for the themed `Select`.
 * Kept free of React and DOM access so each rule can be unit-tested directly.
 */

export type SelectOption = { value: string; label: string; disabled?: boolean }
export type SelectOptionGroup = { label: string; options: readonly SelectOption[] }
export type SelectEntry = SelectOption | SelectOptionGroup

export function isSelectOptionGroup(entry: SelectEntry): entry is SelectOptionGroup {
  return Array.isArray((entry as SelectOptionGroup).options)
}

/** Every option in menu order, with group headings left out. */
export function flattenSelectEntries(entries: readonly SelectEntry[]): SelectOption[] {
  return entries.flatMap((entry) => (isSelectOptionGroup(entry) ? entry.options : [entry]))
}

/**
 * Highlighted position after pressing an arrow key. `index` is the current
 * position, or -1 before anything was highlighted. The highlight stops at the
 * first and last option instead of wrapping around.
 */
export function moveSelectIndex(index: number, length: number, direction: 1 | -1): number {
  if (length <= 0) return -1
  const current = index < 0 ? (direction > 0 ? -1 : length) : index
  return Math.min(length - 1, Math.max(0, current + direction))
}

/** Keys typed further apart than this start a new type-ahead query. */
export const SELECT_TYPEAHEAD_RESET_MS = 500

/**
 * Type-ahead query after pressing `key`. Keys typed in quick succession are
 * accumulated into one query, while repeating the same key keeps the single
 * character so it cycles through every option that starts with it.
 */
export function appendSelectTypeahead(query: string, key: string, elapsedMs: number): string {
  if (elapsedMs > SELECT_TYPEAHEAD_RESET_MS) return key
  return query.length === 1 && query === key ? query : query + key
}

/**
 * First option whose label starts with `query`, searching forward from the
 * option after `start` and wrapping back to it. `start` is the highlighted
 * option, or -1 when nothing is highlighted. Returns -1 when nothing matches.
 */
export function findSelectTypeaheadIndex(
  options: SelectOption[],
  query: string,
  start: number,
): number {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle || !options.length) return -1
  for (let step = 1; step <= options.length; step++) {
    const index = (start + step + options.length) % options.length
    const option = options[index]
    if (option && !option.disabled && option.label.trim().toLocaleLowerCase().startsWith(needle))
      return index
  }
  return -1
}

/** Space between the anchor and the menu, and between the menu and the viewport edge. */
export const SELECT_MENU_GAP = 6
export const SELECT_MENU_MARGIN = 8

export type SelectMenuPlacement = { top: number; maxHeight: number; opensUpward: boolean }

/**
 * Vertical placement of a menu attached to an anchor, in viewport pixels. The
 * menu opens downwards when it fits, flips above the anchor when only that
 * side has room, and otherwise takes the taller side and scrolls inside it.
 */
export function resolveSelectMenuPlacement(input: {
  anchorTop: number
  anchorBottom: number
  menuHeight: number
  viewportHeight: number
}): SelectMenuPlacement {
  const roomBelow = input.viewportHeight - input.anchorBottom - SELECT_MENU_GAP - SELECT_MENU_MARGIN
  const roomAbove = input.anchorTop - SELECT_MENU_GAP - SELECT_MENU_MARGIN
  const opensUpward = roomBelow < input.menuHeight && roomAbove > roomBelow
  const room = opensUpward ? roomAbove : roomBelow
  const shownHeight = Math.min(input.menuHeight, Math.max(room, 0))
  return {
    opensUpward,
    maxHeight: Math.max(room, 0),
    top: opensUpward
      ? input.anchorTop - SELECT_MENU_GAP - shownHeight
      : input.anchorBottom + SELECT_MENU_GAP,
  }
}

/**
 * Left offset that keeps the menu inside the viewport. The menu follows the
 * anchor's left edge until it would run past the right edge, then shifts left
 * only as far as needed.
 */
export function resolveSelectMenuLeft(input: {
  anchorLeft: number
  menuWidth: number
  viewportWidth: number
}): number {
  const rightmost = input.viewportWidth - SELECT_MENU_MARGIN - input.menuWidth
  return Math.max(SELECT_MENU_MARGIN, Math.min(input.anchorLeft, rightmost))
}

/** Narrow anchors still grow a searchable menu wide enough for its field. */
export const SELECT_SEARCH_MIN_WIDTH = 224

/**
 * Width floor for menus anchored to a narrow trigger. Without it the selected
 * row's check glyph and padding squeeze short labels onto a second line.
 */
export const ANCHORED_MENU_MIN_WIDTH = 176

/**
 * Menu width for a select menu anchored to the trigger, in viewport pixels:
 * the anchor's width, grown to `minWidth` when a search field needs room
 * beyond a narrow trigger's label, but never past the viewport margins.
 */
export function resolveSelectMenuWidth(input: {
  anchorWidth: number
  viewportWidth: number
  minWidth?: number
}): number {
  const widthCap = Math.max(0, input.viewportWidth - SELECT_MENU_MARGIN * 2)
  return Math.min(Math.max(input.anchorWidth, input.minWidth ?? 0), widthCap)
}
