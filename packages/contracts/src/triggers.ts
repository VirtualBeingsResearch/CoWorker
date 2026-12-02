import { z } from 'zod'

/**
 * Unified trigger contracts shared by the core runtime, the admin API, and the
 * web console.
 *
 * A trigger record is split into four orthogonal parts: identity, the trigger
 * condition (`trigger`), the governance policy (`policy`), and the persisted
 * runtime state (`state`). The legacy alarm projection fields (`trigger_at`,
 * `fire_at`, `repeat_seconds`, `fired`) stay alongside them so older callers
 * keep working while the store migrates to the v2 file format.
 */

/** `HH:MM` in 24-hour form. */
const ClockTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM')

export const TimeTriggerSpecSchema = z.object({
  kind: z.literal('time'),
  /** ISO 8601 timestamp. */
  at: z.string(),
  /** Fixed repeat interval in seconds; omitted, null, or 0 means one-shot. */
  repeat_seconds: z.number().int().positive().nullable().optional(),
})
export type TimeTriggerSpec = z.infer<typeof TimeTriggerSpecSchema>

export const CronTriggerSpecSchema = z.object({
  kind: z.literal('cron'),
  expression: z.string().min(1),
  timezone: z.string().min(1).optional(),
})
export type CronTriggerSpec = z.infer<typeof CronTriggerSpecSchema>

export const MessageTriggerSpecSchema = z.object({
  kind: z.literal('message'),
  participant_id: z.string().optional(),
  conversation_id: z.string().optional(),
  source: z.string().optional(),
  pattern: z.string().optional(),
  match_mode: z.enum(['contains', 'regex']).optional(),
  case_insensitive: z.boolean().optional(),
})
export type MessageTriggerSpec = z.infer<typeof MessageTriggerSpecSchema>

export const NoReplyTriggerSpecSchema = z.object({
  kind: z.literal('no_reply'),
  participant_id: z.string(),
  conversation_id: z.string().optional(),
  deadline_at: z.string(),
})
export type NoReplyTriggerSpec = z.infer<typeof NoReplyTriggerSpecSchema>

export const IdleTriggerSpecSchema = z.object({
  kind: z.literal('idle'),
  idle_seconds: z.number().int().positive(),
  scope: z.enum(['global', 'participant']),
  participant_id: z.string().optional(),
})
export type IdleTriggerSpec = z.infer<typeof IdleTriggerSpecSchema>

export const LifecycleTriggerEventSchema = z.enum([
  'startup',
  'task_status',
  'bubble_terminal',
  'code_job_done',
])
export type LifecycleTriggerEvent = z.infer<typeof LifecycleTriggerEventSchema>

export const LifecycleTriggerSpecSchema = z.object({
  kind: z.literal('lifecycle'),
  event: LifecycleTriggerEventSchema,
  target_id: z.string().optional(),
  target_statuses: z.array(z.string()).optional(),
})
export type LifecycleTriggerSpec = z.infer<typeof LifecycleTriggerSpecSchema>

export const FileTriggerEventSchema = z.enum(['create', 'modify', 'delete'])
export type FileTriggerEvent = z.infer<typeof FileTriggerEventSchema>

export const FileTriggerSpecSchema = z.object({
  kind: z.literal('file'),
  paths: z.array(z.string()),
  events: z.array(FileTriggerEventSchema).optional(),
  content_pattern: z.string().optional(),
  match_mode: z.enum(['contains', 'regex']).optional(),
})
export type FileTriggerSpec = z.infer<typeof FileTriggerSpecSchema>

export const WebhookTriggerSpecSchema = z.object({
  kind: z.literal('webhook'),
  /** Only the SHA-256 digest of the token is ever persisted; never the token itself. */
  token_hash: z.string().min(1),
  /** Opaque prefix used by list views to identify the token. */
  token_preview: z.string().min(1),
  label: z.string().optional(),
  payload_pattern: z.string().optional(),
})
export type WebhookTriggerSpec = z.infer<typeof WebhookTriggerSpecSchema>

/**
 * Caller-supplied webhook condition. The runtime generates `token_hash` and
 * `token_preview` when they are omitted, so the plaintext token never has to
 * travel through an input schema or be persisted by the caller.
 */
export const WebhookTriggerInputSchema = z.object({
  kind: z.literal('webhook'),
  token_hash: z.string().min(1).optional(),
  token_preview: z.string().min(1).optional(),
  label: z.string().optional(),
  payload_pattern: z.string().optional(),
})
export type WebhookTriggerInput = z.infer<typeof WebhookTriggerInputSchema>

export const HttpPollExtractSchema = z.object({
  status_code: z.boolean().optional(),
  json_path: z.string().optional(),
})
export type HttpPollExtract = z.infer<typeof HttpPollExtractSchema>

export const HttpPollTriggerSpecSchema = z.object({
  kind: z.literal('http_poll'),
  url: z.string().min(1),
  method: z.enum(['GET', 'HEAD', 'POST']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Allowed only with `method: 'POST'`; rejected by the schema's superRefine below. */
  body: z.string().optional(),
  interval_seconds: z.number().int().positive(),
  extract: HttpPollExtractSchema.optional(),
  mode: z.enum(['diff', 'match']),
  expect: z.string().optional(),
  edge_triggered: z.boolean().optional(),
})
export type HttpPollTriggerSpec = z.infer<typeof HttpPollTriggerSpecSchema>

export const CommandProbeTriggerSpecSchema = z.object({
  kind: z.literal('command_probe'),
  language: z.enum(['shell', 'python', 'node']),
  command: z.string().min(1),
  interval_seconds: z.number().int().positive(),
  mode: z.enum(['exit_code', 'stdout_diff', 'stdout_match']),
  expect_exit_code: z.number().int().optional(),
  expect_pattern: z.string().optional(),
  edge_triggered: z.boolean().optional(),
})
export type CommandProbeTriggerSpec = z.infer<typeof CommandProbeTriggerSpecSchema>

export const TriggerSpecSchema = z
  .discriminatedUnion('kind', [
    TimeTriggerSpecSchema,
    CronTriggerSpecSchema,
    MessageTriggerSpecSchema,
    NoReplyTriggerSpecSchema,
    IdleTriggerSpecSchema,
    LifecycleTriggerSpecSchema,
    FileTriggerSpecSchema,
    WebhookTriggerSpecSchema,
    HttpPollTriggerSpecSchema,
    CommandProbeTriggerSpecSchema,
  ])
  .superRefine((spec, ctx) => {
    // A request body only travels with POST; GET/HEAD must not smuggle one.
    if (spec.kind === 'http_poll' && spec.body !== undefined && spec.method !== 'POST') {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: "body is only allowed when method is 'POST'",
      })
    }
  })
export type TriggerSpec = z.infer<typeof TriggerSpecSchema>

/**
 * Creation-time trigger condition. It mirrors {@link TriggerSpecSchema} but
 * lets a `webhook` omit its token digest so that tools and the admin API can
 * generate one server-side. Persisted records always parse with the stricter
 * {@link TriggerSpecSchema}.
 */
export const TriggerSpecInputSchema = z
  .discriminatedUnion('kind', [
    TimeTriggerSpecSchema,
    CronTriggerSpecSchema,
    MessageTriggerSpecSchema,
    NoReplyTriggerSpecSchema,
    IdleTriggerSpecSchema,
    LifecycleTriggerSpecSchema,
    FileTriggerSpecSchema,
    WebhookTriggerInputSchema,
    HttpPollTriggerSpecSchema,
    CommandProbeTriggerSpecSchema,
  ])
  .superRefine((spec, ctx) => {
    if (spec.kind === 'http_poll' && spec.body !== undefined && spec.method !== 'POST') {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: "body is only allowed when method is 'POST'",
      })
    }
  })
export type TriggerSpecInput = z.infer<typeof TriggerSpecInputSchema>

export const TriggerKindSchema = z.enum([
  'time',
  'cron',
  'message',
  'no_reply',
  'idle',
  'lifecycle',
  'file',
  'webhook',
  'http_poll',
  'command_probe',
])
export type TriggerKind = z.infer<typeof TriggerKindSchema>

export const ActiveWindowSchema = z.object({
  /** IANA timezone; the host timezone is used when omitted. */
  timezone: z.string().min(1).optional(),
  /** Active weekdays, 0=Sunday .. 6=Saturday; omitted means every day. */
  days: z.array(z.number().int().min(0).max(6)).optional(),
  /** Inclusive window start. */
  start: ClockTimeSchema,
  /** Exclusive window end; `start` > `end` describes an overnight window. */
  end: ClockTimeSchema,
  /** What a hit outside the window does. */
  outside_policy: z.enum(['defer', 'drop']),
})
export type ActiveWindow = z.infer<typeof ActiveWindowSchema>

export const TriggerPolicySchema = z.object({
  /** 1 = one-shot, N = at most N fires, null = unlimited. */
  max_fires: z.number().int().nonnegative().nullable(),
  /** ISO 8601 TTL; null means the trigger never expires. */
  expires_at: z.string().nullable().optional(),
  /** What an expiry does: fail silent, or fire one timeout notification. */
  on_expire: z.enum(['silent', 'fire']).optional(),
  /** Minimum seconds between two fires. */
  cooldown_seconds: z.number().int().nonnegative().nullable().optional(),
  /** Debounce window in milliseconds for bursty event sources. */
  debounce_ms: z.number().int().nonnegative().nullable().optional(),
  /** Optional active window during which the trigger may fire. */
  active_window: ActiveWindowSchema.nullable().optional(),
})
export type TriggerPolicy = z.infer<typeof TriggerPolicySchema>

/** Caller-supplied policy for a new trigger; omitted fields get source defaults. */
export const TriggerPolicyInputSchema = TriggerPolicySchema.partial()
export type TriggerPolicyInput = z.infer<typeof TriggerPolicyInputSchema>

export const TriggerStatusSchema = z.enum([
  'active',
  'paused',
  'fired',
  'disarmed',
  'expired',
  'cancelled',
  'error',
])
export type TriggerStatus = z.infer<typeof TriggerStatusSchema>

export const TriggerProbeStateSchema = z.object({
  last_checked_at: z.string().optional(),
  last_matched: z.boolean().optional(),
  last_hash: z.string().optional(),
  last_excerpt: z.string().optional(),
  consecutive_errors: z.number().int().nonnegative().optional(),
  last_error: z.string().optional(),
})
export type TriggerProbeState = z.infer<typeof TriggerProbeStateSchema>

export const TriggerRuntimeStateSchema = z.object({
  status: TriggerStatusSchema.default('active'),
  fire_count: z.number().int().nonnegative().default(0),
  last_fired_at: z.string().nullable().default(null),
  /** Next known evaluation point for time-driven triggers, for sorting and display. */
  next_fire_at: z.string().nullable().default(null),
  cooldown_until: z.string().nullable().default(null),
  /** Stored when a hit arrived outside the active window with `outside_policy: 'defer'`. */
  deferred_context: z.record(z.string(), z.unknown()).nullable().optional(),
  /** Persisted baseline for probe-style sources. */
  probe: TriggerProbeStateSchema.optional(),
})
export type TriggerRuntimeState = z.infer<typeof TriggerRuntimeStateSchema>

export const TriggerRecordSchema = z.object({
  id: z.string().min(1),
  message: z.string(),
  tags: z.array(z.string()).optional(),
  trigger: TriggerSpecSchema,
  policy: TriggerPolicySchema,
  state: TriggerRuntimeStateSchema,
  created_at: z.string(),
  updated_at: z.string(),

  // Legacy read-only projection fields (kept in sync by the store).
  trigger_at: z.string().nullable().optional(),
  fire_at: z.string().nullable().optional(),
  repeat_seconds: z.number().nullable().optional(),
  fired: z.boolean().optional(),
})
export type TriggerRecord = z.infer<typeof TriggerRecordSchema>

export const TriggerStoreFileV2Schema = z.object({
  schema_version: z.literal(2),
  triggers: z.array(TriggerRecordSchema),
})
export type TriggerStoreFileV2 = z.infer<typeof TriggerStoreFileV2Schema>

/**
 * Runtime guardrails enforced by the trigger engine and the sources that will
 * be plugged into it in later milestones.
 */
export const DEFAULT_TRIGGER_CONFIG = {
  enableWebhook: true,
  enableHttpPoll: true,
  enableCommandProbe: true,
  maxActivePerRuntime: 50,
  minPollIntervalSeconds: 30,
  probeTimeoutSeconds: 10,
  probeMaxConsecutiveErrors: 10,
  contextMaxChars: 2000,
  webhookMaxBodyBytes: 65536,
  httpPollMaxBodyBytes: 65536,
} as const
export type TriggerConfigDefaults = typeof DEFAULT_TRIGGER_CONFIG
