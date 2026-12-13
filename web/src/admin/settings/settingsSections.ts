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
  id: string;
  title: string;
  description: string;
  fields: string[];
};

export const SETTINGS_CARDS: Record<string, SettingsCardMeta[]> = {
  memory: [
    {
      id: 'context',
      title: '上下文窗口与自动压缩',
      description: '控制主线与精灵短期对话的 Token 上限、压缩水位与摘要预算。',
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
      title: '记忆脊柱与回溯',
      description: '把历史消息逐级折叠为可回溯原文的树状摘要节点，控制回溯与合并的预算。',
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
      title: '长期记忆与语义检索（mem0）',
      description: '自动从对话中沉淀长期事实与偏好，并在新轮次思考前召回相关片段。',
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
      title: '人物记忆',
      description: '跨信道整理人物、称呼与关系，并写入本机的人物记忆文件。',
      fields: ['persona_enabled', 'persona_store_path'],
    },
  ],
  agent: [
    {
      id: 'loop',
      title: '生命循环与唤醒',
      description: '决定她空闲时的唤醒节奏、消息时间标记与代码执行的硬性上限。',
      fields: [
        'tick',
        'passive_mode',
        'idle_sleep_seconds',
        'message_time_prefix',
        'image_max_dimension',
        'code_hard_timeout',
      ],
    },
    {
      id: 'bubbles',
      title: '并行泡泡',
      description: '控制后台并行执行分支的并发度、思考方式与超时续跑。',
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
      title: '并发提示',
      description: '同一时间有多个会话在等待时，用一条轻提示把并发状态告诉她。',
      fields: [
        'concurrency_hint_window_seconds',
        'concurrency_hint_threshold',
        'concurrency_hint_cooldown_seconds',
      ],
    },
    {
      id: 'channel-progress',
      title: '信道处理提示',
      description: '企业微信与 Telegram 私聊收到消息后先回执，正式回复再覆盖同一条。',
      fields: [
        'channel_progress_enabled',
        'channel_progress_reply_reminder_seconds',
        'channel_progress_timeout_seconds',
      ],
    },
    {
      id: 'subconscious',
      title: '潜意识',
      description: '空闲时整理近期经历、在压缩前补充摘要，并限制单次潜意识的循环次数。',
      fields: [
        'subconscious_thinking',
        'subconscious_summarize_before_compress',
        'subconscious_max_cycles',
      ],
    },
    {
      id: 'directories',
      title: '目录与日志',
      description: '工作目录、Skill 与 Palace 的存放位置，以及收件箱轮询和日志轮换。',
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
      title: '实例级运行语言',
      description: '语言控制系统 Prompt、工具说明和系统通知；修改后需要安全重启。',
      fields: ['locale'],
    },
  ],
  api: [
    {
      id: 'listen',
      title: '监听与访问',
      description: '本机监听地址、公开访问地址与允许访问管理员 API 的浏览器来源。',
      fields: ['host', 'port', 'public_url', 'cors_origins'],
    },
    {
      id: 'compat',
      title: 'OpenAI 兼容接口',
      description: '兼容接口的请求超时与工具结果折叠阈值。',
      fields: ['compat_timeout_seconds', 'compat_tool_result_fold_chars'],
    },
    {
      id: 'tokens',
      title: '通信令牌',
      description: 'REST 消息、状态与 Desktop 通信凭据；令牌只写入本机配置，不回显。',
      fields: ['communication_token'],
    },
  ],
};

export function settingsCardsFor(group: string) {
  return SETTINGS_CARDS[group] || [];
}
