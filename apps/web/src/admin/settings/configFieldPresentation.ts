export type ConfigFieldEditor =
  | 'default'
  | 'locale'
  | 'choice'
  | 'fallback-list'
  | 'cors-list'
  | 'participant-list'
  | 'transport-list'

export type ConfigChoice = {
  value: string
  label: string
}

export type ConfigFieldPresentation = {
  editor: ConfigFieldEditor
  hint?: string
  defaultValue?: string | number | boolean | string[]
  placeholder?: string
  inputType?: 'url'
  minimum?: number
  maximum?: number
  step?: number | 'any'
  choices?: ConfigChoice[]
}

const DEFAULT_FIELD_HINTS: Record<string, string> = {
  'agent.max_active_sprites': 'settings.max_active_sprites_hint',
  'agent.desktop_registry_dir': 'settings.desktop_registry_dir_hint',
  'agent.passive_mode': 'settings.passive_mode_hint',
  'agent.bubble_max_concurrent': 'settings.maximum_number_of_concurrent_bubble_branches',
  'agent.bubble_thinking': 'settings.enables_model_thinking_for_background_bubbles',
  'agent.bubble_timeout_resume_seconds': 'settings.time_window_in_seconds_to_resume_timed_out',
  'agent.code_hard_timeout': 'settings.hard_timeout_in_seconds_for_code_execution',
  'agent.identity_dir': 'settings.directory_for_identity_and_profile_files',
  'agent.image_max_dimension': 'settings.maximum_image_edge_in_pixels_sent_to',
  'agent.inbox_batch_max': 'settings.maximum_inbox_messages_read_per_poll',
  'agent.inbox_dir': 'settings.directory_for_incoming_inbox_messages',
  'agent.inbox_poll_interval': 'settings.interval_in_seconds_between_inbox_checks',
  'agent.logs_dir': 'settings.directory_for_runtime_log_files',
  'agent.message_time_prefix': 'settings.prefixes_incoming_messages_with_received_time',
  'agent.outbox_dir': 'settings.directory_for_outbound_outbox_messages',
  'agent.palaces_dir': 'settings.directory_containing_palace_files',
  'agent.skills_dir': 'settings.directory_containing_skill_files',
  'agent.subconscious_dir': 'settings.directory_containing_subconscious_mode_files',
  'agent.subconscious_max_cycles': 'settings.maximum_reasoning_cycles_per_subconscious_run',
  'agent.subconscious_summarize_before_compress':
    'settings.summarizes_history_before_compacting_subconscious',
  'agent.subconscious_thinking': 'settings.enables_model_thinking_during_subconscious_runs',
  'agent.tick': 'settings.enables_the_lifecycle_heartbeat_for_background',
}

const POSITIVE_INTEGER_FIELDS = new Set([
  'llm.max_tokens',
  'memory.short_term_max_tokens',
  'memory.auto_recall_limit',
  'agent.bubble_max_concurrent',
  'api.compat_tool_result_fold_chars',
])

const NON_NEGATIVE_INTEGER_FIELDS = new Set([
  'agent.idle_sleep_seconds',
  'agent.bubble_timeout_resume_seconds',
  'agent.channel_progress_reply_reminder_seconds',
  'agent.channel_progress_timeout_seconds',
  'memory.summary_budget_retries',
  'relay.auth_epoch',
])

const INTEGER_FIELDS = new Set([
  'memory.tree_backfill_max_leaves',
  'memory.tree_backfill_concurrency',
  'memory.tree_merge_reach_depth',
  'agent.interaction_log_rotation_bytes',
  'agent.inbox_batch_max',
  'agent.code_hard_timeout',
  'agent.image_max_dimension',
  'agent.subconscious_max_cycles',
])

const FRACTION_FIELDS = new Set([
  'memory.compress_ratio',
  'memory.tree_spine_cap_fraction',
  'memory.summary_budget_tolerance',
  'memory.auto_recall_relevance_threshold',
])

const DEFAULT_VALUES: Record<string, string | number | boolean> = {
  'agent.bubble_max_concurrent': 10,
  'agent.bubble_thinking': true,
  'agent.bubble_timeout_resume_seconds': 300,
  'agent.channel_progress_enabled': false,
  'agent.channel_progress_reply_reminder_seconds': 60,
  'agent.channel_progress_timeout_seconds': 600,
  'agent.code_hard_timeout': 300,
  'agent.concurrency_hint_cooldown_seconds': 600,
  'agent.concurrency_hint_threshold': 2,
  'agent.concurrency_hint_window_seconds': 180,
  'agent.idle_sleep_seconds': 30,
  'agent.image_max_dimension': 960,
  'agent.inbox_batch_max': 10,
  'agent.inbox_poll_interval': 2,
  'agent.interaction_log_rotation_bytes': 52428800,
  'agent.max_active_sprites': 5,
  'agent.message_time_prefix': true,
  'agent.palaces_dir': '.coworker/palaces',
  'agent.passive_mode': false,
  'agent.skills_dir': '.coworker/skills',
  'agent.subconscious_dir': '.coworker/subconscious',
  'agent.subconscious_max_cycles': 5,
  'agent.subconscious_summarize_before_compress': true,
  'agent.subconscious_thinking': true,
  'agent.tick': true,
  'api.compat_timeout_seconds': 180,
  'api.compat_tool_result_fold_chars': 2000,
  'api.host': '127.0.0.1',
  'api.port': 8000,
  'llm.fallback_recovery_seconds': 300,
  'llm.max_tokens': 8192,
  'llm.summary_thinking': false,
  'llm.vision_thinking': true,
  'memory.auto_recall_enabled': true,
  'memory.auto_recall_limit': 5,
  'memory.auto_recall_relevance_threshold': 0.5,
  'memory.compress_ratio': 0.3,
  'memory.context_budget_warn_threshold': 0.19,
  'memory.mem0_embedder_model': 'sentence-transformers/paraphrase-multilingual-mpnet-base-v2',
  'memory.mem0_llm_thinking': false,
  'memory.persona_enabled': true,
  'memory.short_term_max_tokens': 120000,
  'memory.summary_budget_retries': 3,
  'memory.summary_budget_tolerance': 0.1,
  'memory.tree_backfill_concurrency': 5,
  'memory.tree_backfill_max_leaves': 64,
  'memory.tree_enabled': true,
  'memory.tree_merge_reach_depth': 2,
  'memory.tree_spine_cap_fraction': 0.3,
}

function baseConfigFieldPresentation(
  path: string,
  context: { passiveMode?: boolean } = {},
): ConfigFieldPresentation {
  if (path === 'i18n.locale') {
    return {
      editor: 'locale',
      hint: 'settings.requires_a_safe_restart_after_saving_user',
    }
  }
  if (path === 'memory.backend') {
    return {
      editor: 'choice',
      hint: 'settings.mem0_uses_vector_memory_file_uses_the_built_in',
      choices: [
        { value: 'mem0', label: 'settings.mem0_vector_memory' },
        { value: 'file', label: 'settings.file_local_file' },
      ],
    }
  }
  if (path === 'memory.short_term_max_tokens') {
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      hint: 'settings.used_to_compute_the_context_watermark_and',
    }
  }
  if (path === 'memory.compress_ratio') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: 'settings.share_of_the_window_kept_after_compression',
    }
  }
  if (path === 'memory.context_budget_warn_threshold') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: 'settings.shows_a_warning_once_context_usage_exceeds_this',
    }
  }
  if (path === 'memory.tree_enabled') {
    return {
      editor: 'default',
      hint: 'settings.folds_history_into_tree_shaped_summary_nodes',
    }
  }
  if (path === 'memory.tree_spine_cap_fraction') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: 'settings.maximum_share_of_the_context_budget_the_memory',
    }
  }
  if (path === 'memory.tree_backfill_max_leaves') {
    return {
      editor: 'default',
      step: 1,
      hint: 'settings.maximum_leaf_nodes_processed_by_one_backfill',
    }
  }
  if (path === 'memory.tree_backfill_concurrency') {
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      hint: 'settings.nodes_processed_concurrently_during_backfill',
    }
  }
  if (path === 'memory.tree_merge_reach_depth') {
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      hint: 'settings.how_many_levels_a_high_level_merge_may_reach',
    }
  }
  if (path === 'memory.db_path') {
    return { editor: 'default', hint: 'settings.directory_for_memory_data_kept_when_the_backend' }
  }
  if (path === 'memory.auto_recall_enabled') {
    return { editor: 'default', hint: 'settings.finds_relevant_experiences_from_the_current' }
  }
  if (path === 'memory.auto_recall_limit') {
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      hint: 'settings.maximum_long_term_memories_injected_into_one',
    }
  }
  if (path === 'memory.auto_recall_relevance_threshold') {
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      hint: 'settings.filters_out_weakly_related_memories_keep_it',
    }
  }
  if (path === 'memory.mem0_llm_provider' || path === 'memory.mem0_llm_model') {
    return {
      editor: 'default',
      hint:
        path === 'memory.mem0_llm_provider'
          ? 'settings.provider_used_for_long_term_memory_extraction'
          : 'settings.model_used_for_long_term_memory_extraction_and',
    }
  }
  if (path === 'memory.mem0_llm_thinking') {
    return { editor: 'default', hint: 'settings.whether_memory_extraction_uses_thinking' }
  }
  if (path === 'memory.mem0_embedder_model') {
    return { editor: 'default', hint: 'settings.embedding_model_used_for_local_vectorization' }
  }
  if (path === 'memory.persona_enabled') {
    return { editor: 'default', hint: 'settings.organize_people_names_and_relationships_across' }
  }
  if (path === 'memory.persona_store_path') {
    return { editor: 'default', hint: 'settings.file_that_stores_people_memory' }
  }
  if (path === 'llm.fallbacks') {
    return {
      editor: 'fallback-list',
      hint: 'settings.enter_provider_or_provider_model_in_fallback',
      placeholder: 'provider/model',
    }
  }
  if (path === 'llm.fallback_recovery_seconds') {
    return {
      editor: 'default',
      step: 'any',
      hint: 'settings.wait_this_many_seconds_after_a_fallback_before',
    }
  }
  if (path === 'api.cors_origins') {
    return {
      editor: 'cors-list',
      hint: 'settings.enter_each_browser_origin_allowed_to_access_the',
      placeholder: 'https://coworker.example.com',
    }
  }
  if (path === 'agent.bubble_handoff_transparency_participant_matches') {
    return {
      editor: 'participant-list',
      hint: 'settings.use_a_full_participant_id_or_a_glob_such_as',
      placeholder: 'weixin:*',
    }
  }
  if (path === 'agent.bubble_handoff_transparency_stream_transports') {
    return { editor: 'transport-list' }
  }

  if (
    path === 'agent.concurrency_hint_window_seconds' ||
    path === 'agent.concurrency_hint_cooldown_seconds'
  ) {
    return {
      editor: 'default',
      step: 'any',
      hint:
        path === 'agent.concurrency_hint_window_seconds'
          ? 'settings.conversations_heard_from_within_the_window'
          : 'settings.minimum_interval_between_two_concurrency_hints',
    }
  }
  if (path === 'agent.concurrency_hint_threshold') {
    return {
      editor: 'default',
      minimum: 2,
      step: 1,
      hint: 'settings.the_hint_is_injected_when_conversations_no',
    }
  }

  if (path === 'agent.channel_progress_enabled') {
    return {
      editor: 'default',
      hint: 'settings.when_enabled_wecom_and_telegram_private_chats',
    }
  }

  if (path === 'api.port') {
    return { editor: 'default', minimum: 1, maximum: 65_535, step: 1 }
  }
  if (POSITIVE_INTEGER_FIELDS.has(path)) {
    const hint =
      path === 'llm.max_tokens'
        ? 'settings.maximum_tokens_a_model_may_generate_in_one'
        : path === 'api.compat_tool_result_fold_chars'
          ? 'settings.tool_results_longer_than_this_are_folded_into_a'
          : undefined
    return {
      editor: 'default',
      minimum: 1,
      step: 1,
      ...(hint || DEFAULT_FIELD_HINTS[path] ? { hint: hint || DEFAULT_FIELD_HINTS[path] } : {}),
    }
  }
  if (NON_NEGATIVE_INTEGER_FIELDS.has(path)) {
    const hint =
      path === 'agent.idle_sleep_seconds'
        ? context.passiveMode
          ? 'settings.passive_mode_ignores_this_interval_sleep_0'
          : 'settings.how_long_active_mode_waits_before_waking_itself'
        : path === 'agent.channel_progress_reply_reminder_seconds'
          ? 'settings.if_there_is_still_no_communicate_after_this'
          : path === 'agent.channel_progress_timeout_seconds'
            ? 'settings.a_placeholder_still_unanswered_after_this_many'
            : path === 'memory.summary_budget_retries'
              ? 'settings.retries_allowed_after_the_summary_first_exceeds'
              : undefined
    return {
      editor: 'default',
      minimum: 0,
      step: 1,
      ...(hint || DEFAULT_FIELD_HINTS[path] ? { hint: hint || DEFAULT_FIELD_HINTS[path] } : {}),
    }
  }
  if (INTEGER_FIELDS.has(path)) {
    const hint =
      path === 'agent.interaction_log_rotation_bytes'
        ? 'settings.bytes_for_example_52428800_is_about_50_mib'
        : undefined
    return {
      editor: 'default',
      step: 1,
      ...(hint || DEFAULT_FIELD_HINTS[path] ? { hint: hint || DEFAULT_FIELD_HINTS[path] } : {}),
    }
  }
  if (FRACTION_FIELDS.has(path)) {
    const hint =
      path === 'memory.summary_budget_tolerance'
        ? 'settings.a_summary_is_acceptable_when_its_tokens_are_at'
        : undefined
    return {
      editor: 'default',
      minimum: 0,
      maximum: 1,
      step: 0.01,
      ...(hint ? { hint } : {}),
    }
  }

  if (path === 'llm.default_model') {
    return {
      editor: 'default',
      hint: 'settings.used_when_the_provider_connection_does_not',
    }
  }
  if (path === 'api.public_url') {
    return {
      editor: 'default',
      hint: 'settings.the_browser_facing_http_s_address_behind_a',
      placeholder: 'https://coworker.example.com',
      inputType: 'url',
    }
  }
  const fallbackHint = DEFAULT_FIELD_HINTS[path]
  return { editor: 'default', ...(fallbackHint ? { hint: fallbackHint } : {}) }
}

export function configFieldPresentation(
  path: string,
  context: { passiveMode?: boolean } = {},
): ConfigFieldPresentation {
  const base = baseConfigFieldPresentation(path, context)
  const defaultValue = DEFAULT_VALUES[path]
  return defaultValue === undefined ? base : { ...base, defaultValue }
}
