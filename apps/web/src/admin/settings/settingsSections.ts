/**
 * Page grouping for the generic settings renderer.
 *
 * The "搭档中枢" design presents runtime settings as a stack of cards, each with
 * a short title, a one-line explanation, and one setting per row. The server
 * exposes each group as a flat key/value record, so the mapping from keys to
 * cards (and the copy that introduces them) lives here instead of in the page.
 *
 * Any key that is not listed still renders, in a trailing card, so a new server
 * option never disappears from the console because this map is stale.
 */
export type SettingsCardMeta = {
  id: string
  title: string
  description: string
  fields: string[]
}

export const SETTINGS_CARDS: Record<string, SettingsCardMeta[]> = {
  memory: [
    {
      id: 'context',
      title: 'settings.context_window_and_automatic_compression',
      description: 'settings.controls_the_token_ceiling_compression_level',
      fields: [
        'short_term_max_tokens',
        'compress_ratio',
        'summary_budget_retries',
        'summary_budget_tolerance',
        'context_budget_warn_threshold',
      ],
    },
    {
      id: 'spine',
      title: 'settings.memory_spine_and_backfill',
      description: 'settings.folds_history_into_tree_shaped_summary_nodes_2',
      fields: [
        'tree_enabled',
        'tree_spine_cap_fraction',
        'tree_backfill_max_leaves',
        'tree_backfill_concurrency',
        'tree_merge_reach_depth',
      ],
    },
    {
      id: 'long-term',
      title: 'settings.long_term_memory_and_semantic_recall_mem0',
      description: 'settings.distills_durable_facts_and_preferences_from',
      fields: [
        'backend',
        'db_path',
        'auto_recall_enabled',
        'auto_recall_limit',
        'auto_recall_relevance_threshold',
        'mem0_llm_provider',
        'mem0_llm_model',
        'mem0_llm_thinking',
        'mem0_embedder_model',
      ],
    },
    {
      id: 'people',
      title: 'settings.people_memory',
      description: 'settings.organizes_people_names_and_relationships_across',
      fields: ['persona_enabled', 'persona_store_path'],
    },
  ],
  agent: [
    {
      id: 'loop',
      title: 'settings.life_cycle_and_wake_up',
      description: 'settings.loop_wake_cadence_description',
      fields: [
        'tick',
        'passive_mode',
        'idle_sleep_seconds',
        'message_time_prefix',
        'image_max_dimension',
      ],
    },
    {
      id: 'bubbles',
      title: 'settings.parallel_bubbles',
      description: 'settings.controls_the_concurrency_thinking_mode_and',
      fields: [
        'bubble_thinking',
        'bubble_max_concurrent',
        'bubble_timeout_resume_seconds',
        'bubble_handoff_transparency_participant_matches',
        'bubble_handoff_transparency_stream_transports',
      ],
    },
    {
      id: 'concurrency',
      title: 'settings.concurrency_hints',
      description: 'settings.when_several_conversations_are_waiting_at_once',
      fields: [
        'concurrency_hint_window_seconds',
        'concurrency_hint_threshold',
        'concurrency_hint_cooldown_seconds',
      ],
    },
    {
      id: 'channel-progress',
      title: 'settings.channel_processing_placeholder',
      description: 'settings.wecom_and_telegram_direct_chats_acknowledge_a',
      fields: [
        'channel_progress_enabled',
        'channel_progress_reply_reminder_seconds',
        'channel_progress_timeout_seconds',
      ],
    },
    {
      id: 'subconscious',
      title: 'common.subconscious',
      description: 'settings.tidies_recent_experience_while_idle_summarizes',
      fields: [
        'subconscious_thinking',
        'subconscious_summarize_before_compress',
        'subconscious_max_cycles',
      ],
    },
    {
      id: 'directories',
      title: 'settings.directories_and_logs',
      description: 'settings.locations_for_working_directories_skills_and',
      fields: [
        'inbox_dir',
        'outbox_dir',
        'identity_dir',
        'logs_dir',
        'skills_dir',
        'palaces_dir',
        'subconscious_dir',
        'interaction_log_rotation_bytes',
        'inbox_poll_interval',
        'inbox_batch_max',
      ],
    },
  ],
  i18n: [
    {
      id: 'language',
      title: 'settings.instance_runtime_language',
      description: 'settings.language_controls_system_prompts_tool',
      fields: ['locale'],
    },
  ],
  api: [
    {
      id: 'listen',
      title: 'settings.listener_and_access',
      description: 'settings.local_bind_address_public_url_and_the_browser',
      fields: ['host', 'port', 'public_url', 'cors_origins'],
    },
    {
      id: 'tokens',
      title: 'common.communication_token',
      description: 'settings.credentials_for_rest_messages_status_and',
      fields: ['communication_token'],
    },
  ],
}

export function settingsCardsFor(group: string) {
  return SETTINGS_CARDS[group] || []
}
