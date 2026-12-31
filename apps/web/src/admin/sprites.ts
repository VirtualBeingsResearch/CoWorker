/**
 * Pure helpers for the administration console's Sprite surface: types,
 * status and tab decisions, and the wording tables for its enums. Keeping
 * them free of imports makes them testable without React or a browser.
 */

export type SpriteStatus = 'active' | 'sleeping' | 'archived'

export const SPRITE_STATUS_LABEL: Record<SpriteStatus, string> = {
  active: 'common.active',
  sleeping: 'common.sleeping',
  archived: 'common.archived',
}

/** An external conversation the sprite answers in the main line's place. */
export type SpriteParticipantBinding = {
  participant_id: string
  conversation_id: string | null
  bound_at: string
}

export type SpriteManifest = {
  id: string
  name: string
  name_meaning: string
  role: string
  status: 'active' | 'sleeping' | 'archived'
  system_prompt_overlay: string
  /** Empty for the default layout. */
  prompt_template: string
  bound_participants: SpriteParticipantBinding[]
  provider: string
  model: string
  thinking_effort: string | null
  palaces: string[]
  workspace_path: string
  authorized_participants: string[]
  promoted_from_bubble_id: string | null
  allow_tick: boolean
  enable_periodic_subconscious: boolean
  created_at: string
  updated_at: string
  archived_at: string | null
}

export type SpriteRuntimeSummary = {
  status: SpriteStatus
  loaded: boolean
  sleeping: boolean
  active_bubbles: number
  task_count: number
  alarm_count: number
  short_term_messages: number
  memory_tree_nodes: number
  cycle_count: number
  current_provider: string
  current_model: string
  /** In a model turn right now. */
  thinking?: boolean
}

export type SpriteListItem = {
  manifest: SpriteManifest
  runtime: SpriteRuntimeSummary
}

export type SpriteTask = {
  id: string
  description: string
  details?: string
  status: string
  created_at?: string
  updated_at?: string
}

export type SpriteAlarm = {
  id: string
  fire_at?: string
  trigger_at?: string
  message?: string
  repeat_seconds?: number | null
}

export type SpriteLogEntry = {
  seq?: number | null
  ts?: string
  type?: string
  preview?: string
  meta?: Record<string, unknown>
}

export type SpriteDetail = {
  manifest: SpriteManifest
  runtime: SpriteRuntimeSummary
  short_term: {
    message_count: number
    token_estimate: number
    tree_nodes: number
    recent_messages: Array<{
      index?: number
      role?: string
      content?: unknown
      timestamp?: string
      source?: string | null
    }>
  }
  tasks: SpriteTask[]
  alarms: SpriteAlarm[]
  bubbles: Array<Record<string, unknown>>
}

export function spriteStatus(item: SpriteListItem | SpriteDetail): SpriteStatus {
  if (item.manifest.status === 'archived' || item.runtime.status === 'archived') return 'archived'
  if (item.runtime.sleeping || item.runtime.status === 'sleeping') return 'sleeping'
  return 'active'
}

export function spriteStatusLabel(status: SpriteStatus): string {
  return SPRITE_STATUS_LABEL[status]
}

/** The effective model, showing inherited empty manifest fields as a dash. */
export function spriteModelLabel(item: SpriteListItem | SpriteDetail): string {
  const provider = item.runtime.current_provider || item.manifest.provider || ''
  const model = item.runtime.current_model || item.manifest.model || ''
  const joined = [provider, model].filter(Boolean).join('/')
  return joined || '—'
}

/** The caretaker can promote ordinary, non-terminal, non-subconscious bubbles. */
export function spriteIsPromotable(bubble: Record<string, unknown>): boolean {
  if (bubble['mode']) return false
  if (bubble['promoted_sprite_id']) return false
  const status = String(bubble['status'] || '')
  return status !== 'cancelled' && status !== 'promoted'
}

/** Encode a sprite id once before composing an admin API path. */
export function spriteApiPath(spriteId: string, suffix = ''): string {
  const base = `/api/admin/sprites/${encodeURIComponent(spriteId.trim())}`
  return suffix ? `${base}/${suffix.replace(/^\/+/, '')}` : base
}

/** Validate an external allow-list entry; host control addresses are never valid. */
export function spriteParticipantGrant(raw: string): string | null {
  const participant = raw.trim()
  if (!participant) return null
  if (participant.toLowerCase().endsWith(':control')) return null
  return participant
}

/** The channel prefix of a participant address, or empty when it has none. */
export function spriteParticipantChannel(participantId: string): string {
  const trimmed = participantId.trim()
  const separator = trimmed.indexOf(':')
  return separator > 0 ? trimmed.slice(0, separator) : ''
}

/** The part after the channel prefix; the whole address when there is no prefix. */
export function spriteParticipantAddress(participantId: string): string {
  const trimmed = participantId.trim()
  const separator = trimmed.indexOf(':')
  return separator > 0 ? trimmed.slice(separator + 1) : trimmed
}

/** Number of sprites that are loaded and not archived. */
export function spriteActiveCount(items: readonly SpriteListItem[]): number {
  return items.filter((item) => spriteStatus(item) !== 'archived').length
}

/** How many sprites are currently in each lifecycle state. */
export function spriteStatusCounts(items: readonly SpriteListItem[]): Record<SpriteStatus, number> {
  const counts: Record<SpriteStatus, number> = { active: 0, sleeping: 0, archived: 0 }
  for (const item of items) counts[spriteStatus(item)] += 1
  return counts
}

/** Flatten a model-visible message content value into readable text. */
export function spriteMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (
          block &&
          typeof block === 'object' &&
          typeof (block as { text?: unknown }).text === 'string'
        ) {
          return (block as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content === null || content === undefined) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

export const SPRITE_ID_PATTERN = /^spr_[A-Za-z0-9_-]{1,80}$/

export const SPRITE_TASK_STATUS_LABEL: Record<string, string> = {
  pending: 'common.pending',
  in_progress: 'common.in_progress',
  completed: 'common.completed',
  cancelled: 'common.cancelled',
}
export const SPRITE_BUBBLE_STATUS_LABEL: Record<string, string> = {
  running: 'common.running',
  waiting: 'common.waiting_for_input',
  done: 'common.done',
  error: 'common.failed',
  cancelled: 'common.cancelled',
  timeout: 'common.timed_out',
  interrupted: 'common.interrupted',
  promoted: 'sprites.promoted',
}
export const SPRITE_LOG_TYPE_LABEL: Record<string, string> = {
  message_in: 'common.message_received',
  message_tick: 'sprites.autonomous_turn',
  thinking_start: 'sprites.thinking_started',
  llm_response: 'sprites.model_reply',
  tool_call: 'sprites.tool_call',
  tool_result: 'common.tool_result',
  system_prompt: 'sprites.system_prompt',
  memory_compression: 'sprites.compressing_memory',
  task_reminder: 'common.task_reminder',
  auto_recall: 'common.automatic_recall',
  palace_injection: 'sprites.palace_injected',
  pin_reinjected: 'sprites.pins_re_injected',
  subconscious_spawned: 'sprites.subconscious_started',
  subconscious_done: 'sprites.subconscious_done',
  summary_llm_response: 'sprites.summary_model_reply',
  vision_llm_response: 'sprites.vision_model_reply',
  long_term_llm_response: 'sprites.long_term_memory_model_reply',
}

/** What each template variable of a sprite's prompt stands for. */
export const SPRITE_PROMPT_VARIABLE_DESCRIPTIONS: Record<string, string> = {
  OVERLAY: 'sprites.overlay_and_boundaries_what_the_caretaker_or',
  IDENTITY: 'sprites.name_and_responsibility',
  PARTNERSHIP: 'sprites.how_it_relates_to_and_reports_to_its_host',
  GUIDELINES: 'common.general_behavior_and_memory_guidance',
  AUTHORIZATION: 'sprites.available_tools_writable_range_and_handed_over',
  THINKING: 'common.optional_thinking_content_from_thinking_md',
  ENVIRONMENT: 'sprites.operating_system_runtime_directories_and_time',
  LANGUAGE_POLICY: 'common.participant_reply_language_policy',
  CHANNELS: 'common.optional_guidance_for_active_channels',
  SKILLS: 'common.optional_registry_of_loaded_skills',
  PALACES: 'common.optional_registry_of_loaded_palaces',
}

/** The console's wording for a refusal the server named by code. */
export const SPRITE_ERROR_TEXT: Record<string, string> = {
  'sprite.name_required': 'sprites.creating_a_sprite_requires_a_non_empty_name',
  'sprite.name_too_long': 'sprites.a_sprite_name_is_at_most_max_characters',
  'sprite.name_taken': 'sprites.there_is_already_a_sprite_named_name_a_new',
  'sprite.name_is_host': 'sprites.name_is_the_main_lines_own_name_a_sprite_cannot',
  'sprite.name_reserved': 'sprites.name_is_an_address_or_a_reserved_word_and',
  'sprite.prompt_template_invalid': 'sprites.the_sprite_prompt_template_is_invalid',
  'sprite.transfer_participant_required': 'sprites.name_the_participant_whose_conversation_to_hand',
  'sprite.transfer_forbidden_address': 'sprites.participant_cannot_be_handed_to_a_sprite_host',
  'sprite.transfer_archived': 'sprites.sprite_sprite_is_archived_and_cannot_take_over',
  'sprite.transfer_bubble_owns': 'sprites.the_conversation_with_participant_is_being',
  'sprite.transfer_other_sprite': 'sprites.the_conversation_with_participant_already',
  'sprite.max_active': 'sprites.the_active_sprite_limit_max_has_been_reached',
  'sprite.provider_unknown': 'sprites.the_provider_configured_for_the_sprite_is_not',
  'sprite.not_found': 'sprites.sprite_not_found_id',
  'sprite.already_exists': 'sprites.sprite_already_exists_id',
  'sprite.messaging.not_found': 'sprites.sprite_not_found_sprite',
  'sprite.messaging.archived': 'sprites.sprite_is_archived_sprite_wake_it_first',
  'sprite.messaging.not_loaded': 'sprites.sprite_is_not_currently_loaded_sprite_try_again',
  'api.admin.sprite_manager_unavailable': 'sprites.the_sprite_runtime_is_not_ready_yet',
  'api.admin.sprite_invalid_id': 'sprites.invalid_sprite_id_format',
  'api.admin.sprite_invalid_payload': 'sprites.invalid_sprite_request_fields',
  'api.admin.sprite_missing': 'sprites.sprite_not_found',
  'api.admin.sprite_exists': 'sprites.sprite_already_exists',
  'api.admin.sprite_archived': 'sprites.sprite_is_archived_wake_it_first',
  'api.admin.sprite_not_archived': 'sprites.sprite_is_not_archived',
  'api.admin.sprite_not_loaded': 'sprites.sprite_is_not_currently_loaded_sprite_try_again',
  'api.admin.sprite_capacity': 'sprites.the_active_sprite_limit_has_been_reached',
  'api.admin.sprite_authorize_control': 'sprites.a_host_control_channel_participant_cannot_be',
}

/** Whether the sprite is still to answer the newest direct message, or is in a turn right now. */
const STATUS_ORDER: Record<SpriteStatus, number> = { active: 0, sleeping: 1, archived: 2 }

/** Active first, then sleeping, then archived; the most recently changed within each group. */
export function sortSprites(items: readonly SpriteListItem[]): SpriteListItem[] {
  return [...items].sort(
    (a, b) =>
      STATUS_ORDER[spriteStatus(a)] - STATUS_ORDER[spriteStatus(b)] ||
      String(b.manifest.updated_at).localeCompare(String(a.manifest.updated_at)),
  )
}

/** Case-insensitive match on the name, its meaning, or the role. */
export function spriteMatchesQuery(item: SpriteListItem, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return true
  return [item.manifest.name, item.manifest.name_meaning, item.manifest.role].some((value) =>
    String(value || '')
      .toLocaleLowerCase()
      .includes(needle),
  )
}
