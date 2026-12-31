/**
 * English singular overrides for count-based core UI phrases.
 * Keys are fully qualified `<domain>.<key>` locale identifiers.
 */
export const ENGLISH_SINGULAR_OVERRIDES: Record<string, string> = {
  'audit.count_records': '{{count}} record',
  'audit.count_tasks_are_waiting': '{{count}} task is waiting',
  'audit.sampled_count_background_tasks_expand_an_item':
    'Sampled {{count}} background task; expand an item to see the full snapshot.',
  'chat.chat_with_name_count_unread_messages': 'Chat with {{name}}, {{count}} unread message',
  'chat.received_count_images': 'Received {{count}} image.',
  'common.count_lines': '{{count}} line',
  'common.count_messages': '{{count}} message',
  'common.saved_count_changes_apply_after_a_safe_restart':
    'Saved. {{count}} change applies after a safe restart.',
  'common.saved_count_changes_apply_now': 'Saved. {{count}} change applies now.',
  'content.count_blank_lines': '{{count}} blank line',
  'memory.count_results': '{{count}} result',
  'memory.count_tool_calls': '{{count}} tool call',
  'memory.resumed_count_times': 'Resumed {{count}} time',
  'models.count_unsaved_orchestration_changes_hot':
    '{{count}} unsaved orchestration change (hot-reloaded on save)',
  'models.model_catalog_refresh_completed_but_count':
    'Model catalog refresh completed, but {{count}} provider failed to load: {{providers}}',
  'overview.count_cached_tokens': '{{count}} cached token',
  'overview.count_items_to_inspect': '{{count}} item to inspect',
  'overview.count_tree_nodes': '{{count}} tree node',
  'overview.show_all_count_currencies': 'Show all {{count}} currency',
  'runtime.count_records_on_this_page_earlier_history_is':
    '{{count}} record on this page; earlier history is available.',
  'runtime.count_records_on_this_page_this_is_the_earliest':
    '{{count}} record on this page; this is the earliest history.',
  'settings.count_rules': '{{count}} rule',
  'sprites.count_authorization_rules': '{{count}} authorization rule',
  'status.count_new_logs': '{{count}} new log',
  'usage.count_auto_loads': '{{count}} auto-load',
  'usage.count_cached_tokens': '{{count}} cached token',
  'usage.count_errors': '{{count}} error',
  'usage.count_explicit_failures': '{{count}} explicit failure',
  'usage.count_explicit_successes': '{{count}} explicit success',
  'usage.count_tokens_per_measurable_call': '{{count}} token per measurable call',
  'usage.rate_pricing_coverage_count_unpriced_tokens':
    '{{rate}} pricing coverage · {{count}} unpriced token',
  'memory.migration_cleanup_complete_deleted_items': 'Cleanup complete: deleted {{count}} item',
  'memory.migration_cleanup_failures': '{{count}} cleanup failure: {{names}}',
  'memory.migration_cleanup_confirmation':
    'This permanently deletes {{count}} backup and {{staging}} orphaned staging item. It cannot be undone; confirm that the new long-term memory search has been verified.',
  'memory.migration_incremental_records_reconciled': '{{count}} incremental record reconciled',
}

/** Own-property check that also works with older TypeScript library targets. */
export function hasOwn(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/** Pick the singular override only for an exact count of one. */
export function selectEnglishPhrase(
  key: string,
  base: string,
  values?: Readonly<Record<string, string | number>>,
): string {
  if (!values || !hasOwn(values, 'count')) return base
  const count = Number(values.count)
  if (count !== 1) return base
  return hasOwn(ENGLISH_SINGULAR_OVERRIDES, key) ? ENGLISH_SINGULAR_OVERRIDES[key]! : base
}
