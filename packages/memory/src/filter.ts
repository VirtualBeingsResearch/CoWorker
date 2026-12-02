import type { MemoryRecord } from '@coworker/contracts'
import type { MemoryListFilter } from './interfaces.js'

/**
 * Applies the `list` filter: an exact category and any-match tags. An absent
 * or empty filter matches every record.
 */
export function matchesMemoryListFilter(
  record: Pick<MemoryRecord, 'category' | 'tags'>,
  filter?: MemoryListFilter,
): boolean {
  if (!filter) return true
  if (filter.category && record.category !== filter.category) return false
  if (filter.tags && filter.tags.length > 0) {
    const recordTags = new Set(record.tags)
    if (!filter.tags.some((tag) => recordTags.has(tag))) return false
  }
  return true
}

/** Whether a list filter asked for archived and superseded records too. */
export function includesArchived(filter?: MemoryListFilter): boolean {
  return filter?.includeArchived === true || filter?.include_archived === true
}
