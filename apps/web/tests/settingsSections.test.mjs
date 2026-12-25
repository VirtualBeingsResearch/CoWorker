import assert from 'node:assert/strict'
import test from 'node:test'

import { SETTINGS_CARDS } from '../src/admin/settings/settingsSections.ts'
import { CONFIG_LABELS } from '../src/admin/settings/configLabels.ts'

/**
 * The flat groups the admin config snapshot returns. `agent.system_prompt_template`
 * and `agent.paused` are intentionally hidden from the form, as are the API
 * extra-token map and the retired LLM env keys.
 */
const GROUP_KEYS = {
  memory: [
    'db_path',
    'backend',
    'short_term_max_tokens',
    'compress_ratio',
    'tree_enabled',
    'tree_spine_cap_fraction',
    'tree_backfill_max_leaves',
    'tree_backfill_concurrency',
    'tree_merge_reach_depth',
    'context_budget_warn_threshold',
    'summary_budget_retries',
    'summary_budget_tolerance',
    'auto_recall_enabled',
    'auto_recall_relevance_threshold',
    'auto_recall_limit',
    'mem0_llm_provider',
    'mem0_llm_model',
    'mem0_llm_thinking',
    'mem0_embedder_model',
    'persona_enabled',
    'persona_store_path',
  ],
  agent: [
    'inbox_dir',
    'outbox_dir',
    'identity_dir',
    'logs_dir',
    'interaction_log_rotation_bytes',
    'skills_dir',
    'palaces_dir',
    'subconscious_dir',
    'idle_sleep_seconds',
    'inbox_poll_interval',
    'inbox_batch_max',
    'tick',
    'passive_mode',
    'channel_progress_enabled',
    'channel_progress_reply_reminder_seconds',
    'channel_progress_timeout_seconds',
    'code_hard_timeout',
    'image_max_dimension',
    'message_time_prefix',
    'bubble_thinking',
    'bubble_max_concurrent',
    'concurrency_hint_window_seconds',
    'concurrency_hint_threshold',
    'concurrency_hint_cooldown_seconds',
    'bubble_handoff_transparency_participant_matches',
    'bubble_handoff_transparency_stream_transports',
    'bubble_timeout_resume_seconds',
    'subconscious_thinking',
    'subconscious_summarize_before_compress',
    'subconscious_max_cycles',
  ],
  api: [
    'host',
    'port',
    'public_url',
    'communication_token',
    'compat_timeout_seconds',
    'compat_tool_result_fold_chars',
    'cors_origins',
  ],
  i18n: ['locale'],
}

test('every rendered runtime setting belongs to exactly one design card', () => {
  for (const [group, keys] of Object.entries(GROUP_KEYS)) {
    const cards = SETTINGS_CARDS[group]
    assert.ok(Array.isArray(cards) && cards.length > 0, `${group} has cards`)
    const placed = cards.flatMap((card) => card.fields)
    assert.deepEqual([...placed].sort(), [...keys].sort(), `${group} covers every flat key once`)
    assert.equal(new Set(placed).size, placed.length, `${group} does not repeat a field`)
    assert.equal(
      new Set(cards.map((card) => card.id)).size,
      cards.length,
      `${group} card ids are unique`,
    )
    for (const card of cards) {
      assert.ok(card.title.trim(), `${group}/${card.id} has a title`)
      assert.ok(card.description.trim(), `${group}/${card.id} has a description`)
    }
  }
})

test('every card field keeps a human-readable label for the generic renderer', () => {
  for (const [group, keys] of Object.entries(GROUP_KEYS)) {
    for (const key of keys) {
      assert.ok(CONFIG_LABELS[`${group}.${key}`], `${group}.${key} has a label`)
    }
  }
})
