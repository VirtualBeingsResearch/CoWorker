export type ChatSpriteSummary = {
  id: string;
  name: string;
  role: string;
  status: 'active' | 'sleeping';
  thinking: boolean;
};

export type ProfileInfo = {
  name?: string | null;
  is_initialized?: boolean;
  earliest_log_ts?: string | null;
  readme?: string | null;
  current_location?: string | null;
};

export type RuntimeErrorCategory =
  | 'transient'
  | 'auth'
  | 'quota'
  | 'config'
  | 'context_overflow'
  | 'invalid_request'
  | 'unknown';

export type RuntimeErrorState = {
  category: RuntimeErrorCategory;
  message: string;
  provider: string | null;
  model: string | null;
  status_code: number | null;
  consecutive_count: number;
  first_occurred_at: string;
  last_occurred_at: string;
  next_retry_at: string | null;
  backoff_seconds: number;
  recovery_action: 'retrying' | 'long_backoff' | 'compressing' | 'context_reset';
};

export type BasicStatus = {
  status?: 'not_started' | string;
  is_running?: boolean;
  is_sleeping?: boolean;
  provider?: string;
  model?: string;
  cycle_count?: number;
  error_state?: RuntimeErrorState | null;
  communication_token_configured?: boolean;
  authenticated?: boolean;
};

export type IdentityInfo = {
  name?: string;
  role?: string;
  team?: string;
  birth?: string;
  age_days?: number;
};

export type VitalsInfo = {
  status?: 'running' | 'sleeping' | 'idle' | 'not_started' | string;
  activity_state?: 'thinking' | 'communicating' | 'exploring' | 'sleeping' | 'idle' | string;
  activity_label?: string;
  is_running?: boolean;
  is_sleeping?: boolean;
  provider?: string;
  model?: string;
  cycle_count?: number;
  message_count?: number;
  skill_count?: number;
  memory_count?: number;
  inbox_pending?: number;
  milestones?: Array<{
    title?: string;
    detail?: string;
  }>;
  short_term_recent?: Array<{
    role?: string;
    text?: string;
    timestamp?: string | null;
  }>;
};

export type TaskStats = {
  total?: number;
  active?: number;
  pending?: number;
  completed?: number;
};

export type TaskItem = {
  id?: string;
  status?: string;
  description?: string;
  created_at?: string;
  updated_at?: string;
  priority?: string;
  source?: string;
  progress?: string;
};

export type BubbleItem = {
  id?: string;
  goal?: string;
  status?: string;
  cycles?: number;
};

export type BubbleScope = 'bubbles' | 'subconscious';

export type BubbleLifecycleEventKind =
  | 'spawned'
  | 'activity'
  | 'checkpoint'
  | 'waiting'
  | 'resumed'
  | 'done'
  | 'timeout'
  | 'error'
  | 'cancelled'
  | 'interrupted';

/** One `bubble` SSE frame from `/api/admin/bubbles/events`. */
export type BubbleLifecycleEvent = {
  kind: BubbleLifecycleEventKind;
  ts: string;
  scope: BubbleScope;
  bubble: Record<string, unknown>;
  detail?: Record<string, unknown>;
};

/** The first `snapshot` SSE frame, carrying active bubbles only. */
export type BubbleEventSnapshot = {
  bubbles: Array<Record<string, unknown>>;
};

export type FullStatus = {
  status?: 'not_started' | string;
  identity?: IdentityInfo;
  vitals?: VitalsInfo;
  usage_stats?: UsageStats;
  error_state?: RuntimeErrorState | null;
  communication_token_configured?: boolean;
  authenticated?: boolean;
  short_term_memory?: ShortTermMemoryInfo;
  task_stats?: TaskStats;
  tasks?: TaskItem[];
  bubbles?: BubbleItem[];
  long_term_memory?: LongTermMemoryInfo;
  tool_usage?: Record<string, number>;
  loaded_skills?: Record<string, number>;
  available_skills?: string[];
  palaces?: PalacesInfo;
  daily_stats?: DailyStats;
  next_alarm?: NextAlarm;
  last_active?: string | null;
  updated_at?: string;
  version?: string;
};

export type UsageModelStats = {
  llm_calls?: number;
  tracked_calls?: number;
  exact_calls?: number;
  untracked_calls?: number;
  estimated_calls?: number;
  tracking_coverage?: number | null;
  exact_coverage?: number | null;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  content_output_tokens?: number;
  reasoning_tracked_calls?: number;
  reasoning_tracking_coverage?: number | null;
  reasoning_output_share?: number | null;
  total_tokens?: number;
  avg_tokens_per_call?: number | null;
  avg_reasoning_tokens_per_call?: number | null;
  cache_rate?: number | null;
};

export type UsageProviderModelStats = UsageModelStats & {
  provider?: string;
  model?: string;
  currency?: string | null;
  estimated_cost?: number | null;
};

export type UsageWindowStats = UsageModelStats & {
  estimated_costs?: Record<string, number>;
  priced_tokens?: number;
  unpriced_tokens?: number;
  pricing_coverage?: number | null;
  tool_calls?: number;
  tool_successes?: number;
  tool_errors?: number;
  tool_incomplete?: number;
  tool_success_rate?: number | null;
  skill_load_attempts?: number;
  skill_load_successes?: number;
  skill_load_errors?: number;
  skill_load_incomplete?: number;
  automatic_skill_loads?: number;
  bubble_runs?: number;
  bubble_done?: number;
  bubble_errors?: number;
  bubble_timeouts?: number;
  bubble_cancelled?: number;
  bubble_cycles?: number;
  bubble_elapsed_seconds?: number;
  avg_bubble_cycles?: number | null;
  avg_bubble_seconds?: number | null;
  bubble_resumes?: number;
  bubble_max_cycles_reached?: number;
  thinking_calls?: number;
  thinking_seconds?: number;
  avg_thinking_seconds?: number | null;
  memory_compressions?: number;
  messages_compressed?: number;
  memory_compression_duration_ms?: number;
  avg_memory_compression_duration_ms?: number | null;
  memory_compression_summary_calls?: number;
  memory_compression_summary_tracked_calls?: number;
  memory_compression_summary_untracked_calls?: number;
  memory_compression_summary_tracking_coverage?: number | null;
  memory_compression_input_tokens?: number;
  memory_compression_output_tokens?: number;
  memory_compression_reasoning_tokens?: number;
  memory_compression_content_output_tokens?: number;
  memory_compression_reasoning_compressions?: number;
  memory_compression_reasoning_coverage?: number | null;
  memory_compression_cached_tokens?: number;
  memory_compression_total_tokens?: number;
  avg_memory_compression_content_tokens?: number | null;
  avg_memory_compression_reasoning_tokens?: number | null;
  memory_compression_triggers?: Record<'automatic' | 'admin' | 'tool' | 'other', number>;
  last_memory_compression_at?: string | null;
  by_model?: Record<string, UsageModelStats>;
  by_provider_model?: Record<string, UsageProviderModelStats>;
  tools?: Record<string, number>;
  tool_outcomes?: Record<string, {
    calls?: number;
    successes?: number;
    errors?: number;
    incomplete?: number;
    success_rate?: number | null;
  }>;
  skills?: Record<string, {
    explicit_attempts?: number;
    explicit_successes?: number;
    explicit_errors?: number;
    explicit_incomplete?: number;
    automatic_loads?: number;
  }>;
  by_scope?: Record<string, UsageWindowStats>;
};

export type UsageDateRangeStats = {
  start_date: string;
  end_date: string;
  previous_start_date?: string | null;
  previous_end_date?: string | null;
  stats?: UsageWindowStats;
  previous?: UsageWindowStats | null;
  daily?: Array<UsageWindowStats & { date: string }>;
  intraday?: UsageIntradayStats[];
};

export type UsageIntradayStats = UsageWindowStats & {
  start_time: string;
  end_time: string;
};

export type UsageSubjectMetrics = {
  llm_calls?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
  cache_rate?: number | null;
  estimated_costs?: Record<string, number>;
  tool_calls?: number;
  tool_errors?: number;
  bubble_runs?: number;
  memory_compressions?: number;
};

export type UsageSubjectWindowMetrics = UsageSubjectMetrics & {
  by_scope?: Record<string, UsageSubjectMetrics>;
};

export type UsageSubjectReport = {
  id: string;
  kind: 'main' | 'sprite';
  sprite_id: string | null;
  name: string;
  status: 'active' | 'sleeping' | 'archived';
  today: UsageSubjectWindowMetrics;
  last_7_days: UsageSubjectWindowMetrics;
  last_30_days: UsageSubjectWindowMetrics;
  lifetime: UsageSubjectWindowMetrics;
  selected_range?: UsageSubjectWindowMetrics;
};

export type UsageReportSubjectMeta = {
  mode: 'all' | 'main' | 'sprite';
  sprite_id: string | null;
  name: string;
  archived?: boolean;
  sprite_count?: number;
  active_sprite_count?: number;
};

export type UsageStats = {
  today?: UsageWindowStats;
  last_7_days?: UsageWindowStats;
  last_30_days?: UsageWindowStats;
  lifetime?: UsageWindowStats;
  previous?: {
    today?: UsageWindowStats;
    last_7_days?: UsageWindowStats;
    last_30_days?: UsageWindowStats;
  };
  daily?: Array<UsageWindowStats & { date: string }>;
  today_intraday?: UsageIntradayStats[];
  selected_range?: UsageDateRangeStats;
  generated_at?: string;
  tracking_since?: string | null;
  compression_tracking_since?: string | null;
  subject?: UsageReportSubjectMeta;
  subjects?: UsageSubjectReport[];
};

export type ShortTermMemoryInfo = {
  message_count?: number;
  token_estimate?: number;
  recent_messages?: Array<{
    role?: string;
    content?: string;
  }>;
  recent_summaries?: Array<{
    label?: string;
    text?: string;
  }>;
};

export type LongTermMemoryInfo = {
  total?: number;
  total_count?: number;
  categories?: Record<string, number>;
  by_category?: Record<string, number>;
  experience?: number;
  knowledge?: number;
  relationship?: number;
  task?: number;
  general?: number;
  preference?: number;
};

export type PalacesInfo = {
  available?: string[];
  loaded?: string[];
};

export type DailyStats = {
  commits_today?: number;
  bugs_created_today?: number | null;
  interactions_today?: number | null;
};

export type NextAlarm = {
  alarm_id?: string;
  trigger_at?: string;
  message?: string;
  repeat_seconds?: number;
} | null;

/*
 * Unified trigger contracts. These mirror `packages/contracts/src/triggers.ts`
 * without pulling Zod into the browser bundle. Persisted records still carry
 * the legacy alarm projection (`trigger_at`, `fire_at`, `repeat_seconds`,
 * `fired`), and older records may omit the v2 segments entirely, so every v2
 * field stays optional enough for the console to render both shapes.
 */
export type TriggerKind =
  | 'time'
  | 'cron'
  | 'message'
  | 'no_reply'
  | 'idle'
  | 'lifecycle'
  | 'file'
  | 'webhook'
  | 'http_poll'
  | 'command_probe';

export type TriggerStatus =
  | 'active'
  | 'paused'
  | 'fired'
  | 'disarmed'
  | 'expired'
  | 'cancelled'
  | 'error';

export type TriggerStatusFilter = 'active' | 'paused' | 'all';

export type MatchMode = 'contains' | 'regex';
export type LifecycleTriggerEvent =
  | 'startup'
  | 'task_status'
  | 'bubble_terminal'
  | 'code_job_done';
export type FileTriggerEvent = 'create' | 'modify' | 'delete';
export type HttpPollMethod = 'GET' | 'HEAD' | 'POST';
export type HttpPollMode = 'diff' | 'match';
export type CommandProbeLanguage = 'shell' | 'python' | 'node';
export type CommandProbeMode = 'exit_code' | 'stdout_diff' | 'stdout_match';

export type TimeTriggerSpec = {
  kind: 'time';
  /** ISO 8601 timestamp. */
  at: string;
  repeat_seconds?: number | null;
};

export type CronTriggerSpec = {
  kind: 'cron';
  expression: string;
  timezone?: string;
};

export type MessageTriggerSpec = {
  kind: 'message';
  participant_id?: string;
  conversation_id?: string;
  source?: string;
  pattern?: string;
  match_mode?: MatchMode;
  case_insensitive?: boolean;
};

export type NoReplyTriggerSpec = {
  kind: 'no_reply';
  participant_id: string;
  conversation_id?: string;
  /** ISO 8601 timestamp. */
  deadline_at: string;
};

export type IdleTriggerSpec = {
  kind: 'idle';
  idle_seconds: number;
  scope: 'global' | 'participant';
  participant_id?: string;
};

export type LifecycleTriggerSpec = {
  kind: 'lifecycle';
  event: LifecycleTriggerEvent;
  target_id?: string;
  target_statuses?: string[];
};

export type FileTriggerSpec = {
  kind: 'file';
  paths: string[];
  events?: FileTriggerEvent[];
  content_pattern?: string;
  match_mode?: MatchMode;
};

export type WebhookTriggerSpec = {
  kind: 'webhook';
  /** Only the SHA-256 digest is persisted; the plaintext token never comes back. */
  token_hash: string;
  token_preview: string;
  label?: string;
  payload_pattern?: string;
};

/** Creation-time webhook condition; the server generates the token digest. */
export type WebhookTriggerInput = {
  kind: 'webhook';
  token_hash?: string;
  token_preview?: string;
  label?: string;
  payload_pattern?: string;
};

export type HttpPollExtract = {
  status_code?: boolean;
  json_path?: string;
};

export type HttpPollTriggerSpec = {
  kind: 'http_poll';
  url: string;
  method?: HttpPollMethod;
  /** Values may reference `${ENV_VAR}`; sensitive values come back masked. */
  headers?: Record<string, string>;
  body?: string;
  interval_seconds: number;
  mode: HttpPollMode;
  expect?: string;
  extract?: HttpPollExtract;
  edge_triggered?: boolean;
};

export type CommandProbeTriggerSpec = {
  kind: 'command_probe';
  language: CommandProbeLanguage;
  command: string;
  interval_seconds: number;
  mode: CommandProbeMode;
  expect_exit_code?: number;
  expect_pattern?: string;
  edge_triggered?: boolean;
};

/** A persisted trigger condition (a webhook record always has its token digest). */
export type TriggerSpec =
  | TimeTriggerSpec
  | CronTriggerSpec
  | MessageTriggerSpec
  | NoReplyTriggerSpec
  | IdleTriggerSpec
  | LifecycleTriggerSpec
  | FileTriggerSpec
  | WebhookTriggerSpec
  | HttpPollTriggerSpec
  | CommandProbeTriggerSpec;

/** A caller-supplied condition: a new webhook omits its server-generated token. */
export type TriggerSpecInput =
  | Exclude<TriggerSpec, WebhookTriggerSpec>
  | WebhookTriggerInput;

export type ActiveWindow = {
  timezone?: string;
  /** 0 = Sunday .. 6 = Saturday; omitted means every day. */
  days?: number[];
  /** `HH:MM`. */
  start: string;
  /** `HH:MM`; `start > end` describes an overnight window. */
  end: string;
  outside_policy: 'defer' | 'drop';
};

export type TriggerPolicy = {
  /** 1 = one-shot, N = at most N fires, null = unlimited. */
  max_fires: number | null;
  expires_at?: string | null;
  on_expire?: 'silent' | 'fire';
  cooldown_seconds?: number | null;
  debounce_ms?: number | null;
  active_window?: ActiveWindow | null;
};

/** Caller-supplied policy; omitted fields get source defaults on the server. */
export type TriggerPolicyInput = Partial<TriggerPolicy>;

export type TriggerProbeState = {
  last_checked_at?: string;
  last_matched?: boolean;
  last_hash?: string;
  last_excerpt?: string;
  consecutive_errors?: number;
  last_error?: string;
};

export type TriggerRuntimeState = {
  status: TriggerStatus;
  fire_count: number;
  last_fired_at: string | null;
  next_fire_at: string | null;
  cooldown_until: string | null;
  deferred_context?: Record<string, unknown> | null;
  probe?: TriggerProbeState;
};

export type TriggerRecord = {
  id: string;
  message: string;
  tags?: string[];
  /** Older records may only carry the legacy projection. */
  trigger?: TriggerSpec;
  policy?: TriggerPolicy;
  state?: TriggerRuntimeState;
  created_at?: string;
  updated_at?: string;
  // Legacy read-only projection kept in sync by the server.
  trigger_at?: string | null;
  fire_at?: string | null;
  repeat_seconds?: number | null;
  fired?: boolean;
};

/** Legacy time alarm or a v2 trigger creation request. */
export type CreateAlarmRequest = {
  message: string;
  alarm_id?: string;
  tags?: string[];
  trigger?: TriggerSpecInput;
  policy?: TriggerPolicyInput;
  /** Legacy shortcut fields, normalized to `trigger.kind = 'time'` server-side. */
  trigger_at?: string;
  fire_at?: string;
  repeat_seconds?: number | null;
};

export type CreateAlarmResponse = {
  id: string;
  alarm?: TriggerRecord;
  /** Returned only once, when a `webhook` trigger is created. */
  webhook_token?: string;
  webhook_url?: string;
};

export type PatchAlarmRequest = {
  status?: 'paused' | 'active';
  message?: string;
  policy?: TriggerPolicyInput;
  tags?: string[];
};

// ── Unified long-term memory migration ──────────────────────────────────────
// These payloads come from `/api/admin/memory/migration*` and keep the server's
// snake_case field names so the admin console renders the contract as-is.

/** The embedder the runtime is configured to use for new vectors. */
export type EmbedderDescriptorInfo = {
  kind: string;
  model: string | null;
  dimension: number | null;
  fingerprint: string;
};

/** How one collection relates to the current embedder. */
export type EmbedderCompatibilityState =
  | 'compatible'
  | 'dimension_mismatch'
  | 'model_mismatch'
  | 'legacy_unverified'
  | 'pending_lexical'
  | 'embedder_unavailable';

/** Stored vector metadata and pending lexical rows for one collection. */
export type CollectionEmbedderStatusInfo = {
  name: string;
  record_count: number;
  staged_lexical_count: number;
  dimension: number | null;
  embedder_kind: string | null;
  embedder_model: string | null;
  embedder_fingerprint: string | null;
  status: EmbedderCompatibilityState;
};

/** One backend the coordinator can switch to, plus why it cannot be used. */
export type MemoryBackendOptionInfo = {
  backend: 'file' | 'mem0';
  available: boolean;
  reason: string | null;
};

/** Where one migration backup lives. */
export type MemoryBackupKind = 'chroma_collection' | 'file_directory' | 'chroma_directory';

/** A pre-swap collection or directory kept until the operator confirms cleanup. */
export type MemoryMigrationBackupInfo = {
  id: string;
  kind: MemoryBackupKind;
  name: string;
  source: 'memories' | 'graph_edges' | 'long_term' | 'entities' | 'chroma';
  record_count: number | null;
  dimension: number | null;
  embedder_model: string | null;
  created_at: string | null;
};

/** A same-backend re-embed or a cross-backend hot swap. */
export type MemoryMigrationMode = 'reembed' | 'backend_switch';

export type MemoryMigrationPhase =
  | 'idle'
  | 'probing'
  | 'migrating_memories'
  | 'migrating_graph'
  | 'reconciling_delta'
  | 'swapping'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type MemoryMigrationJobState =
  | 'idle'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Live progress for the online migration coordinator. */
export type MemoryMigrationProgressInfo = {
  state: MemoryMigrationJobState;
  run_id: string | null;
  mode: MemoryMigrationMode | null;
  source_backend: string | null;
  target_backend: string | null;
  target_embedder: EmbedderDescriptorInfo | null;
  phase: MemoryMigrationPhase;
  started_at: string | null;
  finished_at: string | null;
  total_records: number;
  processed_records: number;
  memories_total: number;
  memories_processed: number;
  graph_total: number;
  graph_processed: number;
  delta_reconciled: number;
  backups_created: string[];
  hot_swapped: boolean;
  error: string | null;
};

/** Complete snapshot returned by `GET /api/admin/memory/migration`. */
export type MemoryMigrationStatus = {
  current_backend: 'mem0' | 'file';
  store_name: string;
  current_embedder: EmbedderDescriptorInfo;
  available_backends: MemoryBackendOptionInfo[];
  needs_reembed: boolean;
  can_reembed: boolean;
  collections: CollectionEmbedderStatusInfo[];
  backups: MemoryMigrationBackupInfo[];
  staging_leftovers: string[];
  job: MemoryMigrationProgressInfo;
};

/** Result of the explicitly confirmed backup cleanup. */
export type MemoryMigrationCleanupResult = {
  deleted: string[];
  failed: Array<{ name: string; error: string }>;
};

// 运行日志事件 —— 契约跟随后端 interactions.jsonl 的结构（经 RuntimeEventCollector 初级处理：
// 脱敏、截断、丢弃噪声类型）。字段名直接对齐后端日志条目，不再做前端侧的重命名。
export type RuntimeLogEvent = {
  // 单调递增主键（后端 InteractionLogger 序号）；作为非工具行的稳定 React key。
  seq?: number;
  ts?: string;
  type?:
    | 'message_in'
    | 'thinking_start'
    | 'llm_response'
    | 'tool_call'
    | 'tool_result'
    | string;
  // message_in
  participant_id?: string;
  source?: string;
  content?: string;
  // thinking_start
  cycle?: number;
  thinking?: boolean;
  thinking_effort?: string;
  // tool_call / tool_result：id = 真实 tool-call id，用于 call↔result 同行配对
  id?: string;
  name?: string;
  // tool_call 透传的脱敏参数（communicate→participant_id/message，get_skill→skill_name）
  arguments?: Record<string, unknown>;
  // tool_result
  is_error?: boolean;
};
