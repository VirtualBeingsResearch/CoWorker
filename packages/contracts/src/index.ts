import { z } from 'zod'

export * from './triggers.js'
export * from './channel.js'

/**
 * Deployment profile governing default storage, embedding, and network posture.
 * - `desktop`: single-user local all-in-one (file-backed memory, zero external services)
 * - `server`: multi-client hub (supports external vector stores, heavy embedders, relay/channels)
 */
export const DeploymentProfileSchema = z.enum(['desktop', 'server'])
export type DeploymentProfile = z.infer<typeof DeploymentProfileSchema>

export const SupportedLocaleSchema = z.enum(['zh-CN', 'en'])
export type SupportedLocale = z.infer<typeof SupportedLocaleSchema>

export const AttachmentSchema = z.object({
  filename: z.string(),
  media_type: z.string(),
  data: z.string(),
})
export type Attachment = z.infer<typeof AttachmentSchema>

export const ContentBlockSchema = z.record(z.string(), z.unknown())
export type ContentBlock = z.infer<typeof ContentBlockSchema>

export const MessageRoleSchema = z.enum(['user', 'assistant', 'system', 'tool'])
export type MessageRole = z.infer<typeof MessageRoleSchema>

export const ToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
})
export type ToolCall = z.infer<typeof ToolCallSchema>

export const CapabilityDeltaToolSchema = z.object({
  name: z.string(),
  description: z.string(),
  parameters: z.record(z.string(), z.unknown()),
})
export type CapabilityDeltaTool = z.infer<typeof CapabilityDeltaToolSchema>

export const CapabilityContextDeltaKindSchema = z.enum(['instruction', 'tool_state'])
export type CapabilityContextDeltaKind = z.infer<typeof CapabilityContextDeltaKindSchema>

export const CapabilityContextDeltaActionSchema = z.enum([
  'added',
  'updated',
  'removed',
  're_enabled',
])
export type CapabilityContextDeltaAction = z.infer<typeof CapabilityContextDeltaActionSchema>

export const CapabilityContextDeltaSchema = z.object({
  kind: CapabilityContextDeltaKindSchema,
  action: CapabilityContextDeltaActionSchema,
  key: z.string(),
  label: z.string(),
  text: z.string().optional(),
  in_frozen_prefix: z.boolean().optional(),
})
export type CapabilityContextDelta = z.infer<typeof CapabilityContextDeltaSchema>

export const CapabilityDeltaSchema = z.object({
  /** Full definitions of tools newly added in this prefix epoch. */
  added_tools: z.array(CapabilityDeltaToolSchema).optional(),
  /** Full updated definitions of tools whose schema changed mid-epoch. */
  updated_tools: z.array(CapabilityDeltaToolSchema).optional(),
  /** Tool names disabled/unregistered within this prefix epoch. */
  removed_tools: z.array(z.string()).optional(),
  /** Tool names re-enabled within this prefix epoch (restored from frozen/earlier definitions). */
  re_enabled_tools: z.array(z.string()).optional(),
  /** Structured mid-epoch context updates (`instruction` and `tool_state`). */
  context_changes: z.array(CapabilityContextDeltaSchema).optional(),
})
export type CapabilityDelta = z.infer<typeof CapabilityDeltaSchema>

export const PrefixEpochToolSchema = CapabilityDeltaToolSchema.extend({
  activityKind: z.enum(['explore', 'communicate', 'sleep']).optional(),
})
export type PrefixEpochTool = z.infer<typeof PrefixEpochToolSchema>

export const PrefixEpochSnapshotSchema = z.object({
  id: z.string(),
  locale: SupportedLocaleSchema,
  model_has_vision: z.boolean(),
  system_prompt: z.string(),
  prompt_hash: z.string(),
  tools_hash: z.string(),
  /** Hash of template + static prompt sections (excluding CHANNELS, THINKING, and [TOOL_STATE]) for restart freshness checks. */
  static_prompt_hash: z.string().optional(),
  /** Byte-frozen top-level tool definitions in deterministic registration order. */
  frozen_tools: z.array(PrefixEpochToolSchema),
  /** Per-tool active availability and last announced definition hash in this epoch. */
  active_tools: z.record(
    z.string(),
    z.object({
      available: z.boolean(),
      definition_hash: z.string(),
    }),
  ),
  /** Latest tool definition hash delivered in this epoch (frozen or via delta). */
  delivered_tool_hashes: z.record(z.string(), z.string()),
  /** Hashes of context entries (`instruction:<key>` / `tool_state:<name>`) baked into the frozen prompt. */
  frozen_context_hashes: z.record(z.string(), z.string()),
  /** Per-context-entry active state and last announced text hash in this epoch. */
  active_context: z.record(
    z.string(),
    z.object({
      active: z.boolean(),
      kind: CapabilityContextDeltaKindSchema,
      label: z.string(),
      text_hash: z.string(),
    }),
  ),
  /** Latest context text hash delivered in this epoch (frozen or via delta). */
  delivered_context_hashes: z.record(z.string(), z.string()),
})
export type PrefixEpochSnapshot = z.infer<typeof PrefixEpochSnapshotSchema>

export const MessageSchema = z.object({
  role: MessageRoleSchema,
  content: z.union([z.string(), z.array(ContentBlockSchema)]),
  timestamp: z.string().optional(),
  tool_calls: z.array(z.record(z.string(), z.unknown())).optional(),
  tool_call_id: z.string().nullable().optional(),
  reasoning_content: z.string().nullable().optional(),
  stop_reason: z.string().nullable().optional(),
  recalled_memory_ids: z.array(z.string()).optional(),
  pin_id: z.string().nullable().optional(),
  source: z.string().nullable().optional(),
  person_id: z.string().nullable().optional(),
  usage: z.record(z.string(), z.number().int()).optional(),
  duration_ms: z.number().int().nullable().optional(),
  prefix_epoch_id: z.string().optional(),
  capability_delta: CapabilityDeltaSchema.optional(),
})
export type WireMessage = z.infer<typeof MessageSchema>

export const MessagePayloadSchema = z.object({
  sender_id: z.string(),
  content: z.string().default(''),
  conversation_id: z.string().nullable().optional(),
  /** Main-line delivery when omitted; `sprite:<id>` addresses a sprite's direct Web Chat. */
  target: z.string().nullable().optional(),
  attachments: z.array(AttachmentSchema).default([]),
  message_id: z.string().nullable().optional(),
  protocol_version: z.number().int().nullable().optional(),
  request_id: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
})
export type MessagePayload = z.infer<typeof MessagePayloadSchema>

export const MessageQueuedResponseSchema = z.object({
  status: z.literal('queued'),
  sender_id: z.string(),
  conversation_id: z.string().nullable(),
  target: z.string().nullable().optional(),
})

export const DesktopMessageAckResponseSchema = z.object({
  message_id: z.string(),
  accepted: z.literal(true),
  duplicate: z.boolean(),
})

export const SwitchModelPayloadSchema = z.object({
  /** Empty is only meaningful with `sprite_id`: the sprite inherits the main line again. */
  provider: z.string().default(''),
  model_id: z.string().default(''),
  /** Switches this sprite's model instead of the main line's. */
  sprite_id: z.string().nullable().optional(),
})
export type SwitchModelPayload = z.infer<typeof SwitchModelPayloadSchema>

export const SummaryModelConfigPayloadSchema = z.object({
  provider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  thinking: z.boolean().nullable().optional(),
  thinking_effort: z.string().nullable().optional(),
})

export const VisionModelConfigPayloadSchema = z.object({
  provider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  thinking: z.boolean().nullable().optional(),
  thinking_effort: z.string().nullable().optional(),
})

export const ModelConfigPatchPayloadSchema = z.object({
  thinking_effort: z.string().nullable().optional(),
  summary: SummaryModelConfigPayloadSchema.nullable().optional(),
  fallbacks: z.array(z.string()).nullable().optional(),
  vision: VisionModelConfigPayloadSchema.nullable().optional(),
})
export type ModelConfigPatchPayload = z.infer<typeof ModelConfigPatchPayloadSchema>

export const PublicStatusResponseSchema = z.object({
  status: z.enum(['not_started', 'running', 'sleeping', 'idle']),
  is_running: z.boolean().optional(),
  is_sleeping: z.boolean().optional(),
  setup_mode: z.boolean().optional(),
  communication_token_configured: z.boolean().optional(),
  authenticated: z.boolean().optional(),
})

export const RuntimeErrorCategorySchema = z.enum([
  'transient',
  'auth',
  'quota',
  'config',
  'context_overflow',
  'invalid_request',
  'unknown',
])
export type RuntimeErrorCategory = z.infer<typeof RuntimeErrorCategorySchema>

export const RuntimeErrorStateSchema = z.object({
  category: RuntimeErrorCategorySchema,
  message: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  status_code: z.number().int().nullable(),
  consecutive_count: z.number().int().nonnegative(),
  first_occurred_at: z.string(),
  last_occurred_at: z.string(),
  next_retry_at: z.string().nullable(),
  backoff_seconds: z.number().int().nonnegative(),
  recovery_action: z.enum(['retrying', 'long_backoff', 'compressing', 'context_reset']),
})
export type RuntimeErrorState = z.infer<typeof RuntimeErrorStateSchema>

export const FullStatusResponseSchema = z.object({
  is_running: z.boolean(),
  is_sleeping: z.boolean(),
  provider: z.string(),
  model: z.string(),
  cycle_count: z.number().int(),
  setup_mode: z.boolean(),
  error_state: RuntimeErrorStateSchema.nullable().optional(),
  communication_token_configured: z.boolean().optional(),
  authenticated: z.boolean().optional(),
  providers: z.array(z.unknown()).optional(),
  model_config: z.record(z.string(), z.unknown()).optional(),
  usage_stats: z.record(z.string(), z.unknown()).optional(),
})

export const DebugTasksResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  tasks: z.array(z.record(z.string(), z.unknown())),
})

export const MemoryBackendSchema = z.enum(['mem0', 'file'])
export type MemoryBackend = z.infer<typeof MemoryBackendSchema>

/**
 * Owner id written on every memory the agent keeps about itself. Python used
 * `agent`; early TypeScript builds used `coworker`. Stores treat both as the
 * same owner and new writes always use the canonical id.
 */
export const AGENT_USER_ID = 'agent'
export const AGENT_USER_ALIASES = ['agent', 'coworker'] as const

/** `local` runs the bundled sentence-transformers runtime through Python. */
export const EmbedderKindSchema = z.enum(['noop', 'openai_compat', 'local'])
export type EmbedderKind = z.infer<typeof EmbedderKindSchema>
/** Accepted as a deprecated alias of `local` by the configuration loader. */
export const LEGACY_EMBEDDER_ALIASES: Readonly<Record<string, EmbedderKind>> = {
  local_onnx: 'local',
}

export const MemoryStatusSchema = z.enum(['active', 'superseded', 'archived'])
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>

export const MemoryRecordSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  content: z.string(),
  category: z.string().default('general'),
  tags: z.array(z.string()).default([]),
  hash: z.string(),
  score: z.number().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  /** Absent means `active`, so records written before statuses existed stay visible. */
  status: MemoryStatusSchema.optional(),
  /** Id of the active memory that replaced this one, when it was superseded. */
  superseded_by: z.string().optional(),
})
export type MemoryRecord = z.infer<typeof MemoryRecordSchema>

export const MemoryQuerySchema = z.object({
  query: z.string(),
  user_id: z.string().default(AGENT_USER_ID),
  top_k: z.number().int().positive().max(100).default(8),
  threshold: z.number().min(0).max(1).default(0.1),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  /** Inclusive bounds on the memory creation time, as ISO timestamps. */
  start: z.string().optional(),
  end: z.string().optional(),
  /** Searches archived and superseded records too. Defaults to active records only. */
  include_archived: z.boolean().optional(),
})
export type MemoryQuery = z.infer<typeof MemoryQuerySchema>

export const OpenAIModelObjectSchema = z.object({
  id: z.string(),
  object: z.literal('model'),
  created: z.number().int(),
  owned_by: z.string(),
})

export const OpenAIModelsListResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(OpenAIModelObjectSchema),
})

export const OpenAIChatMessageSchema = z.object({
  role: z.string(),
  content: z.unknown().optional(),
  name: z.string().nullable().optional(),
  tool_call_id: z.string().nullable().optional(),
  tool_calls: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
})

export const OpenAIChatCompletionRequestSchema = z.object({
  model: z.string().default('coworker'),
  messages: z.array(OpenAIChatMessageSchema).min(1),
  stream: z.boolean().default(false),
  tools: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
  conversation_id: z.string().nullable().optional(),
  user: z.string().nullable().optional(),
  temperature: z.number().nullable().optional(),
  tool_choice: z.unknown().optional(),
})
export type OpenAIChatCompletionRequest = z.infer<typeof OpenAIChatCompletionRequestSchema>

export const OpenAIErrorResponseSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string(),
    code: z.string().optional(),
  }),
})
