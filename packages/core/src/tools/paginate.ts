import { tr } from '@coworker/i18n'

/** Default page size (characters) for a single tool response. */
export const PAGE_CHAR_LIMIT = 3_000
/** Hard upper bound (characters) for a single tool response. */
export const PAGE_CHAR_MAX = 10_000

/**
 * Character-level pagination shared by the tools, mirroring Python's
 * `tools/base.py::paginate_text` so the whole runtime uses one set of thresholds.
 *
 * Returns `"<pagination notice>\n<chunk>"`; when reading from the start with
 * nothing left over, only the chunk is returned.
 *
 * `limit`: omitted → the default page (`PAGE_CHAR_LIMIT`); an explicit `0` (or a
 * negative number) asks for the largest page; a single call never returns more
 * than `PAGE_CHAR_MAX`. Use `offset` to read further pages.
 *
 * `nextHint` is a template used while content remains. It may reference
 * `{offset}` / `{total}` / `{remaining}`.
 */
export function paginateText(
  text: string,
  offset = 0,
  limit?: number | null,
  nextHint?: string | null,
): string {
  const total = text.length
  const page =
    typeof limit !== 'number' || !Number.isFinite(limit)
      ? PAGE_CHAR_LIMIT
      : limit <= 0
        ? PAGE_CHAR_MAX
        : Math.min(Math.trunc(limit), PAGE_CHAR_MAX)
  const start = Math.max(0, Math.trunc(offset))
  const chunk = text.slice(start, start + page)
  const nextOffset = start + chunk.length
  const remaining = total - nextOffset

  if (start <= 0 && remaining <= 0) return chunk

  let notice: string
  if (chunk) {
    notice = tr('pagination.range', { start, end: nextOffset - 1, total })
    notice += remaining > 0 ? tr('pagination.remaining', { remaining }) : tr('pagination.end')
    notice += ']'
  } else {
    notice = tr('pagination.out_of_range', { offset: start, total })
  }
  if (remaining > 0) {
    const values: Record<string, string> = {
      offset: String(nextOffset),
      total: String(total),
      remaining: String(remaining),
    }
    const hint = nextHint
      ? nextHint.replace(/\{(offset|total|remaining)\}/g, (_m, name: string) => values[name] ?? '')
      : tr('pagination.next', { offset: nextOffset })
    notice += `  ${hint}`
  }
  return `${notice}\n${chunk}`
}
