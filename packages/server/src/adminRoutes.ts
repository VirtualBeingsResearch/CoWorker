import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { AGENT_USER_ID } from '@coworker/contracts'
import {
  TriggerKindSchema,
  TriggerPolicyInputSchema,
  TriggerSpecInputSchema,
  type TriggerKind,
  type TriggerPolicyInput,
  type TriggerRecord,
} from '@coworker/contracts'
import { spriteMemoryOwner, type MemoryMigrationProgress } from '@coworker/memory'
import type {
  ChannelProgressCoordinator,
  ChannelRegistry,
  ChannelTrafficStore,
  OpenAIChannel,
  TelegramChannelManager,
  TrafficDirection,
  TrafficStatus,
  WeComChannelManager,
  WeixinChannelManager,
} from '@coworker/channels'
import type { RelayClient, TunnelManager } from '@coworker/core'
import {
  type AgentRuntime,
  AlarmStore,
  applyPricingToWindow,
  BubbleManager,
  bubbleToDict,
  bubbleToSnapshotEvent,
  buildSystemPrompt,
  type CommunicationTokenRegistry,
  CommandProbeTriggerSource,
  completedBubbleSummaries,
  createLLMProvider,
  CronTriggerSource,
  DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  effectiveCommunicationToken,
  estimateMessageTokens,
  fetchProviderRemoteModelsDetailed,
  FileWatchTriggerSource,
  getLogger,
  HttpPollTriggerSource,
  Identity,
  IdleTriggerSource,
  InboxWatcher,
  type InteractionLogEntry,
  InteractionLogStore,
  isHostControlParticipant,
  isValidSpriteId,
  LifecycleTriggerSource,
  listSupportedProviderTypes,
  loadAdminOverrides,
  loadIdentityDocument,
  loadMarkdownAsset,
  loadTriggerRuntimeConfig,
  localDateKey,
  MessageTriggerSource,
  type ModelPriceSpec,
  NoReplyTriggerSource,
  parseModelCapabilities,
  parseUsageDateKey,
  prepareTriggerForCreate,
  promoteBubbleToSprite,
  readBubbleLog,
  readIdentityField,
  readIdentitySnapshot,
  redactTriggerRecordForRead,
  renderQrPng,
  resolveSpriteWorkspace,
  resolveSystemPromptTemplate,
  type RuntimeConfig,
  saveAdminOverrides,
  ShortTermMemory,
  SpriteError,
  type SpriteManager,
  type SpriteManifest,
  SpritePromotionError,
  SPRITE_MANDATORY_PROMPT_VARIABLES,
  SpriteSystemPromptBuilder,
  spriteAlarmsPath,
  spriteBubbleLogsDir,
  spriteIdentityDir,
  spriteLogsDir,
  spriteParticipantId,
  spriteShortTermSnapshotPath,
  spriteUsageStatsPath,
  SPRITE_SYSTEM_PROMPT_VARIABLES,
  spriteTasksPath,
  SubconsciousModeLoader,
  type SubconsciousScheduler,
  summarizeUsageReportForSubject,
  type UsageReportSubjectMeta,
  type UsageSubjectReport,
  UsageStatsStore,
  SYSTEM_PROMPT_CONTENT_VARIABLES,
  SYSTEM_PROMPT_VARIABLES,
  TaskStore,
  TimeTriggerSource,
  tr,
  TriggerEngine,
  TriggerLimitError,
  TriggerValidationError,
  TunnelError,
  assertTriggerKindEnabled,
  validateRawTriggerEnums,
  validateTriggerSpecForCreate,
  WebhookTriggerSource,
  webhookTriggerUrl,
  type WebSearchProviderConfig,
} from '@coworker/core'
import { runMigrationPreflight } from '@coworker/migrate'
import {
  AdminConfigError,
  applyAdminConfigPatch,
  buildAdminConfigSnapshot,
  buildEffectiveConfig,
  EXTRA_TOKEN_NAME_RE,
  prepareAdminConfigPatch,
  RESERVED_EXTRA_TOKEN_NAMES,
  type AdminConfigHotHooks,
  type PreparedAdminConfigPatch,
} from './adminConfigSnapshot.js'
import { AdminAuditStore } from './auditLog.js'
import {
  listAllBackupEntries,
  locateBackupFile,
  memoryDbDirOf,
  resolveBackupSearchDirs,
  restoreEmergencyBackup,
} from './backupHelpers.js'
import {
  activeSyncSource,
  buildRuntimeSpec,
  type DesktopUpdateSyncService,
  parseDesktopUpdatesConfig,
  providerMetadata,
} from './desktopUpdates.js'
import {
  MemoryMigrationCoordinator,
  type MemoryMigrationInspection,
  type MemoryMigrationStartReason,
  type MemoryMigrationTargetRequest,
} from './memorySetup.js'
import { buildRuntimeDiagnostics } from './runtimeDiagnostics.js'
import { writeBootstrapStartupIntent } from './startupIntent.js'
import type { StreamHub } from './streamHub.js'

const log = getLogger('server.adminRoutes')

const RotateTokenPayloadSchema = z.object({
  token: z.string().min(8),
  explicit: z.boolean().optional(),
})

const AlarmPatchPayloadSchema = z.object({
  status: z.enum(['paused', 'active']).optional(),
  message: z.string().min(1).optional(),
  policy: TriggerPolicyInputSchema.optional(),
  tags: z.array(z.string()).optional(),
})

// Bounds shared with Python `api/admin/router.py` for interaction listings and details.
const INTERACTION_PREVIEW_CHARS = 480
const INTERACTION_DETAIL_DEPTH = 10
const INTERACTION_DETAIL_STRING_CHARS = 32_000
const INTERACTION_DETAIL_ITEMS = 200
const INTERACTION_TIME_RANGE_MS = 24 * 60 * 60 * 1000
const SAFE_BUBBLE_ID = /^[A-Za-z0-9_.-]{1,164}$/
const BUBBLE_ID_IN_TEXT = /\b(bbl_[A-Za-z0-9_-]{1,160}|bubble_[A-Za-z0-9_-]{1,160})\b/
/**
 * Content directory name, as Python's `_SAFE_SLUG` (`^[\w.-]{1,80}$` with the
 * Unicode flag): letters and digits of any script, `_`, `.`, `-`, up to 80
 * characters, so a skill, palace, or mode may be named in Chinese.
 */
const SAFE_SLUG = /^[\p{L}\p{N}_.-]{1,80}$/u
const ADMIN_PREVIEW_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const BOOTSTRAP_MANAGED_PATHS = new Set([
  'admin.token',
  'admin.config_file',
  'desktop_updates.admin_token',
  'llm.default_provider',
  'llm.default_model',
  'llm.managed_providers',
  'llm.providers_file',
  'llm.runtime_config_file',
])
/** Python `_MAX_CONTENT_FILE_BYTES`. */
const MAX_CONTENT_FILE_BYTES = 1_000_000
/** Python `_EDITABLE_CONTENT_SUFFIXES`. */
const EDITABLE_CONTENT_SUFFIXES = new Set([
  '.md',
  '.txt',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.sh',
  '.ps1',
  '.bat',
  '.css',
  '.html',
  '.xml',
  '.sql',
  '.csv',
])
const CONTENT_FILENAME: Record<
  'skills' | 'palaces' | 'subconscious',
  'SKILL.md' | 'PALACE.md' | 'MODE.md'
> = {
  skills: 'SKILL.md',
  palaces: 'PALACE.md',
  subconscious: 'MODE.md',
}

/**
 * Peer address of the connection, like Python's `request.client.host`.
 *
 * `X-Forwarded-For` and `X-Real-IP` are deliberately not consulted: a client that
 * reaches the server directly can set them freely and would be able to forge the
 * `source` recorded in the audit log.
 */
function requestSourceIp(c: { env?: unknown }): string {
  try {
    const env = c.env as
      | {
          server?: { incoming?: { socket?: { remoteAddress?: string } } }
          incoming?: { socket?: { remoteAddress?: string } }
        }
      | undefined
    const bindings = env?.server ?? env
    return bindings?.incoming?.socket?.remoteAddress || 'unknown'
  } catch {
    return 'unknown'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Trimmed string from a JSON body; empty for any non-string value. */
function adminText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Optional string array from a JSON body; `null` when the shape is invalid. */
function adminStringList(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const text = item.trim()
    if (text) out.push(text)
  }
  return [...new Set(out)]
}

function interactionText(value: unknown, limit = INTERACTION_PREVIEW_CHARS): string {
  let text: string
  if (typeof value === 'string') {
    text = value
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit)}…`
}

function interactionPreview(entry: InteractionLogEntry): string {
  for (const key of [
    'content',
    'reasoning_content',
    'result',
    'goal',
    'message',
    'query',
    'label',
  ]) {
    const val = entry[key]
    if (
      val !== undefined &&
      val !== null &&
      val !== '' &&
      (!Array.isArray(val) || val.length > 0)
    ) {
      if (typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0) continue
      return interactionText(val)
    }
  }
  const name = entry['name']
  const args = entry['arguments']
  if (name) {
    const hasArgs =
      args !== undefined &&
      args !== null &&
      args !== '' &&
      !(typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0)
    const suffix = hasArgs ? ` · ${interactionText(args, 300)}` : ''
    return `${String(name)}${suffix}`
  }
  const details: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(entry)) {
    if (k !== 'seq' && k !== 'ts' && k !== 'type') details[k] = v
  }
  return Object.keys(details).length > 0 ? interactionText(details) : '—'
}

function interactionBubbleReference(entry: InteractionLogEntry): Record<string, unknown> | null {
  const eventType = String(entry.type || '')
  let bubbleId = String(entry['bubble_id'] ?? '').trim()
  if (eventType === 'subconscious_spawned' || eventType === 'subconscious_done') {
    if (!SAFE_BUBBLE_ID.test(bubbleId)) return null
    const mode = String(entry['mode'] ?? '').trim()
    return {
      id: mode ? `${bubbleId}_${mode}` : bubbleId,
      bubble_id: bubbleId,
      scope: 'subconscious',
    }
  }
  if (String(entry['name'] ?? '') !== 'bubble_spawn') return null
  const args = entry['arguments']
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    bubbleId = String((args as Record<string, unknown>)['bubble_id'] ?? '').trim()
  }
  if (!SAFE_BUBBLE_ID.test(bubbleId)) {
    const m = BUBBLE_ID_IN_TEXT.exec(String(entry['content'] ?? ''))
    bubbleId = m ? (m[1] ?? '') : ''
  }
  if (!SAFE_BUBBLE_ID.test(bubbleId)) return null
  return { id: bubbleId, bubble_id: bubbleId, scope: 'bubbles' }
}

function formatInteractionContextItems(
  entries: InteractionLogEntry[],
): Array<Record<string, unknown>> {
  const metaKeys = [
    'name',
    'source',
    'participant_id',
    'provider',
    'model',
    'cycle',
    'mode',
    'trigger',
    'storage',
    'operation',
    'stop_reason',
    'is_error',
    'thinking',
    'thinking_effort',
    'messages_compressed',
    'duration_ms',
    'summary_calls',
    'summary_total_tokens',
  ]
  const bubblesByCall = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    const ref = interactionBubbleReference(entry)
    const callId = String(entry['id'] ?? '')
    if (ref && callId) bubblesByCall.set(callId, ref)
  }

  return entries.map((entry) => {
    const meta: Record<string, unknown> = {}
    for (const key of metaKeys) {
      const val = entry[key]
      if (val !== undefined && val !== null && val !== '') {
        meta[key] = interactionText(val, 120)
      }
    }
    const item: Record<string, unknown> = {
      seq: typeof entry.seq === 'number' && entry.seq >= 0 ? entry.seq : null,
      ts: entry.ts,
      type: entry.type || 'unknown',
      preview: interactionPreview(entry),
      meta,
    }
    const bubble = interactionBubbleReference(entry) ?? bubblesByCall.get(String(entry['id'] ?? ''))
    if (bubble) item['bubble'] = bubble
    return item
  })
}

/**
 * Bound one interaction record for the detail view the way Python's
 * `_bounded_interaction_value` does: strings past 32 000 characters, arrays and
 * objects past 200 items, and nesting past 10 levels are cut with a localized
 * marker, and the cut itself is cheap instead of walking unbounded content.
 */
function boundedInteractionValue(
  value: unknown,
  state: { truncated: boolean },
  depth = 0,
): unknown {
  if (depth >= INTERACTION_DETAIL_DEPTH) {
    state.truncated = true
    return tr('api.admin.nested_truncated')
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    if (value.length > INTERACTION_DETAIL_STRING_CHARS) {
      state.truncated = true
      return value.slice(0, INTERACTION_DETAIL_STRING_CHARS) + tr('api.admin.field_truncated')
    }
    return value
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, INTERACTION_DETAIL_ITEMS)
    if (value.length > items.length) state.truncated = true
    return items.map((v) => boundedInteractionValue(v, state, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>)
    for (const [index, [k, v]] of entries.entries()) {
      if (index >= INTERACTION_DETAIL_ITEMS) {
        state.truncated = true
        out['…'] = tr('api.admin.more_fields_truncated')
        break
      }
      out[k] = boundedInteractionValue(v, state, depth + 1)
    }
    return out
  }
  return String(value)
}

function adminTokenMatches(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false
  const a = createHash('sha256').update(provided, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

function serverTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function sanitizeAdminMessageContent(
  content: unknown,
  messageIndex?: number,
  spriteId?: string,
): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  const safe: unknown[] = []
  for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
    const block = content[blockIndex]
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      safe.push(String(block))
      continue
    }
    const rec = block as Record<string, unknown>
    const blockType = String(rec['type'] || 'unknown')
    if (blockType === 'text' || blockType === 'input_text' || blockType === 'output_text') {
      safe.push({ type: blockType, text: String(rec['text'] ?? '') })
      continue
    }
    const item: Record<string, unknown> = {}
    for (const key of ['type', 'media_type', 'filename', 'name']) {
      if (key in rec && rec[key] !== undefined) {
        item[key] = rec[key]
      }
    }
    if (Object.keys(item).length === 0) item['type'] = blockType

    const source = rec['source']
    if (blockType === 'image' && source && typeof source === 'object' && !Array.isArray(source)) {
      const srcRec = source as Record<string, unknown>
      const mediaType = String(srcRec['media_type'] ?? '')
      if (ADMIN_PREVIEW_IMAGE_TYPES.has(mediaType)) {
        item['media_type'] = mediaType
      }
      const filename = String(rec['_filename'] ?? item['filename'] ?? '')
      if (filename) {
        item['filename'] = filename
      }
      if (
        messageIndex !== undefined &&
        srcRec['type'] === 'base64' &&
        typeof srcRec['data'] === 'string' &&
        srcRec['data'].length > 0 &&
        ADMIN_PREVIEW_IMAGE_TYPES.has(mediaType)
      ) {
        const query = spriteId ? `?sprite=${encodeURIComponent(spriteId)}` : ''
        item['preview_url'] =
          `/api/admin/memory/short-term/messages/${messageIndex}/content/${blockIndex}${query}`
      }
    }
    safe.push(item)
  }
  return safe
}

function findBootstrapManagedPath(
  configuration: Record<string, unknown>,
  secrets: Record<string, unknown>,
): string | null {
  for (const [group, section] of Object.entries(configuration)) {
    if (BOOTSTRAP_MANAGED_PATHS.has(group)) return group
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      for (const field of Object.keys(section as Record<string, unknown>)) {
        const dotPath = `${group}.${field}`
        if (
          BOOTSTRAP_MANAGED_PATHS.has(dotPath) ||
          (group === 'llm' && (field.endsWith('_api_key') || field.endsWith('_base_url')))
        ) {
          return dotPath
        }
      }
    }
  }
  for (const dotPath of Object.keys(secrets)) {
    if (BOOTSTRAP_MANAGED_PATHS.has(dotPath) || /^llm\.[^.]*(_api_key|_base_url)$/.test(dotPath)) {
      return dotPath
    }
  }
  return null
}

function formatShortTermMessages(
  runtime: {
    shortTerm: ShortTermMemory
  },
  spriteId?: string,
): Array<Record<string, unknown>> {
  const all = runtime.shortTerm.all()
  const toolResults = new Map<string, { index: number; content: unknown }>()
  const pairedIds = new Set<string>()

  for (let i = 0; i < all.length; i += 1) {
    const msg = all[i]
    if (!msg) continue
    if (msg.role === 'tool' && msg.tool_call_id) {
      toolResults.set(msg.tool_call_id, { index: i, content: msg.content })
    }
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        const id = String(tc['id'] ?? '')
        if (id) pairedIds.add(id)
      }
    }
  }

  const out: Array<Record<string, unknown>> = []
  for (let index = 0; index < all.length; index += 1) {
    const msg = all[index]
    if (!msg) continue
    if (msg.role === 'tool' && msg.tool_call_id && pairedIds.has(msg.tool_call_id)) {
      continue
    }
    const formattedCalls = (msg.tool_calls ?? []).map((call) => {
      const fn =
        typeof call['function'] === 'object' && call['function'] !== null
          ? (call['function'] as Record<string, unknown>)
          : {}
      const callId = String(call['id'] ?? '')
      const rawArgs = fn['arguments'] ?? call['arguments'] ?? {}
      let parsedArgs: unknown = rawArgs
      if (typeof rawArgs === 'string') {
        try {
          parsedArgs = JSON.parse(rawArgs) as unknown
        } catch {
          parsedArgs = rawArgs
        }
      }
      const item: Record<string, unknown> = {
        id: callId,
        name: String(fn['name'] ?? call['name'] ?? 'unknown'),
        arguments: parsedArgs,
      }
      const toolRes = callId ? toolResults.get(callId) : undefined
      if (toolRes) {
        item['result'] = sanitizeAdminMessageContent(toolRes.content, toolRes.index, spriteId)
      }
      return item
    })

    out.push({
      index,
      role: msg.role,
      content: sanitizeAdminMessageContent(msg.content, index, spriteId),
      timestamp: msg.timestamp ?? new Date().toISOString(),
      tool_calls: formattedCalls,
      recalled_memory_ids: msg.recalled_memory_ids ?? [],
      source: msg.source ?? null,
      ...(msg.tool_call_id ? { tool_call_id: msg.tool_call_id } : {}),
      ...(msg.pin_id ? { pin_id: msg.pin_id } : {}),
      ...(msg.stop_reason ? { stop_reason: msg.stop_reason } : {}),
      ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
      ...(msg.usage ? { usage: msg.usage } : {}),
      ...(msg.duration_ms !== undefined && msg.duration_ms !== null
        ? { duration_ms: Math.max(0, msg.duration_ms) }
        : {}),
    })
  }
  return out
}

function buildLiveUsageWindow(runtime: AgentRuntime, modelPrices: readonly ModelPriceSpec[] = []) {
  const all = runtime.shortTerm.all()
  const provider = runtime.state.current_provider || 'unknown'
  const model = runtime.state.current_model || 'unknown'
  const providerModelKey = `${provider}/${model}`

  let llmCalls = 0
  let trackedCalls = 0
  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let reasoningTokens = 0
  let toolCalls = 0
  let toolSuccesses = 0
  let toolErrors = 0
  const toolsCount: Record<string, number> = {}
  const toolOutcomes: Record<
    string,
    {
      calls: number
      successes: number
      errors: number
      incomplete: number
      success_rate: number | null
    }
  > = {}
  const byDate = new Map<
    string,
    {
      date: string
      llm_calls: number
      input_tokens: number
      output_tokens: number
      cached_tokens: number
      total_tokens: number
      tool_calls: number
    }
  >()

  const toolResultById = new Map<string, string>()
  for (const m of all) {
    if (m.role === 'tool' && m.tool_call_id) {
      toolResultById.set(
        m.tool_call_id,
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      )
    }
  }

  for (const m of all) {
    const day = (m.timestamp ?? new Date().toISOString()).slice(0, 10)
    if (m.role === 'assistant') {
      llmCalls += 1
      const inp = m.usage?.['input_tokens'] ?? 0
      const out = m.usage?.['output_tokens'] ?? 0
      const cached = m.usage?.['cached_tokens'] ?? 0
      const reasoning = m.usage?.['reasoning_tokens'] ?? 0
      if (inp > 0 || out > 0) trackedCalls += 1
      inputTokens += inp
      outputTokens += out
      cachedTokens += cached
      reasoningTokens += reasoning

      const bucket = byDate.get(day) ?? {
        date: day,
        llm_calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        tool_calls: 0,
      }
      bucket.llm_calls += 1
      bucket.input_tokens += inp
      bucket.output_tokens += out
      bucket.cached_tokens += cached
      bucket.total_tokens += inp + out
      byDate.set(day, bucket)

      for (const tc of m.tool_calls ?? []) {
        const fn =
          typeof tc['function'] === 'object' && tc['function'] !== null
            ? (tc['function'] as Record<string, unknown>)
            : {}
        const name = String(fn['name'] ?? tc['name'] ?? 'unknown')
        const id = String(tc['id'] ?? '')
        const res = toolResultById.get(id) ?? ''
        const isErr = res.startsWith('Error') || res.startsWith('Unknown tool:')
        toolCalls += 1
        bucket.tool_calls += 1
        if (isErr) toolErrors += 1
        else toolSuccesses += 1
        toolsCount[name] = (toolsCount[name] ?? 0) + 1
        const o = toolOutcomes[name] ?? {
          calls: 0,
          successes: 0,
          errors: 0,
          incomplete: 0,
          success_rate: null,
        }
        o.calls += 1
        if (isErr) o.errors += 1
        else o.successes += 1
        o.success_rate = o.calls > 0 ? o.successes / o.calls : null
        toolOutcomes[name] = o
      }
    }
  }

  const totalTokens = inputTokens + outputTokens
  const modelStats = {
    llm_calls: llmCalls,
    tracked_calls: trackedCalls,
    exact_calls: trackedCalls,
    untracked_calls: Math.max(0, llmCalls - trackedCalls),
    estimated_calls: 0,
    tracking_coverage: llmCalls > 0 ? trackedCalls / llmCalls : null,
    exact_coverage: llmCalls > 0 ? trackedCalls / llmCalls : null,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    reasoning_tokens: reasoningTokens,
    content_output_tokens: Math.max(0, outputTokens - reasoningTokens),
    reasoning_tracked_calls: 0,
    reasoning_tracking_coverage: null,
    reasoning_output_share: null,
    total_tokens: totalTokens,
    avg_tokens_per_call: llmCalls > 0 ? Math.round(totalTokens / llmCalls) : null,
    avg_reasoning_tokens_per_call: null,
    cache_rate: inputTokens > 0 ? cachedTokens / inputTokens : null,
    thinking_calls: 0,
    thinking_seconds: 0,
    avg_thinking_seconds: null,
  }

  const win = applyPricingToWindow(
    {
      ...modelStats,
      estimated_costs: {},
      priced_tokens: 0,
      unpriced_tokens: totalTokens,
      pricing_coverage: null,
      tool_calls: toolCalls,
      tool_successes: toolSuccesses,
      tool_errors: toolErrors,
      tool_incomplete: 0,
      tool_success_rate: toolCalls > 0 ? toolSuccesses / toolCalls : null,
      skill_load_attempts: 0,
      skill_load_successes: 0,
      skill_load_errors: 0,
      skill_load_incomplete: 0,
      automatic_skill_loads: 0,
      bubble_runs: 0,
      bubble_done: 0,
      bubble_errors: 0,
      bubble_timeouts: 0,
      bubble_cancelled: 0,
      bubble_cycles: 0,
      bubble_elapsed_seconds: 0,
      avg_bubble_cycles: null,
      avg_bubble_seconds: null,
      bubble_resumes: 0,
      bubble_max_cycles_reached: 0,
      memory_compressions: 0,
      messages_compressed: 0,
      memory_compression_duration_ms: 0,
      avg_memory_compression_duration_ms: null,
      memory_compression_summary_calls: 0,
      memory_compression_summary_tracked_calls: 0,
      memory_compression_summary_untracked_calls: 0,
      memory_compression_summary_tracking_coverage: null,
      memory_compression_input_tokens: 0,
      memory_compression_output_tokens: 0,
      memory_compression_reasoning_tokens: 0,
      memory_compression_content_output_tokens: 0,
      memory_compression_reasoning_compressions: 0,
      memory_compression_reasoning_coverage: null,
      memory_compression_cached_tokens: 0,
      memory_compression_total_tokens: 0,
      avg_memory_compression_content_tokens: null,
      avg_memory_compression_reasoning_tokens: null,
      memory_compression_triggers: { automatic: 0, admin: 0, tool: 0, other: 0 },
      last_memory_compression_at: null,
      by_model: llmCalls > 0 ? { [model]: modelStats } : {},
      by_provider_model:
        llmCalls > 0
          ? {
              [providerModelKey]: {
                ...modelStats,
                provider,
                model,
                currency: null,
                estimated_cost: null,
              },
            }
          : {},
      tools: toolsCount,
      tool_outcomes: toolOutcomes,
      skills: {},
      by_scope: llmCalls > 0 ? { main: modelStats } : {},
    },
    modelPrices,
  )

  return {
    window: win,
    daily: [...byDate.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        ...d,
        by_scope: { main: { ...d } },
      })),
  }
}

/** The snake_case progress shape shared by the admin API and the migration CLI. */
export function serializeMemoryMigrationProgress(
  job: MemoryMigrationProgress,
): Record<string, unknown> {
  return {
    state: job.state,
    run_id: job.runId,
    mode: job.mode,
    source_backend: job.sourceBackend,
    target_backend: job.targetBackend,
    target_embedder: job.targetEmbedder
      ? {
          kind: job.targetEmbedder.kind,
          model: job.targetEmbedder.model,
          dimension: job.targetEmbedder.dimension,
          fingerprint: job.targetEmbedder.fingerprint,
        }
      : null,
    phase: job.phase,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    total_records: job.totalRecords,
    processed_records: job.processedRecords,
    memories_total: job.memoriesTotal,
    memories_processed: job.memoriesProcessed,
    graph_total: job.graphTotal,
    graph_processed: job.graphProcessed,
    delta_reconciled: job.deltaReconciled,
    backups_created: job.backupsCreated.map((backup) => backup.name),
    hot_swapped: job.hotSwapped,
    error: job.error,
  }
}

/** The snake_case status shape shared by the admin API and `--memory-migrate-check`. */
export function serializeMemoryMigrationSnapshot(
  status: MemoryMigrationInspection,
): Record<string, unknown> {
  return {
    current_backend: status.currentBackend,
    store_name: status.storeName,
    current_embedder: {
      kind: status.currentEmbedder.kind,
      model: status.currentEmbedder.model,
      dimension: status.currentEmbedder.dimension,
      fingerprint: status.currentEmbedder.fingerprint,
    },
    available_backends: [
      { backend: 'file', available: true, reason: null },
      {
        backend: 'mem0',
        available: status.chromaAvailable,
        reason: status.chromaUnavailableReason,
      },
    ],
    needs_reembed: status.needsReembed,
    can_reembed: status.canReembed,
    collections: status.collections.map((collection) => ({
      name: collection.name,
      record_count: collection.recordCount,
      staged_lexical_count: collection.stagedLexicalCount,
      dimension: collection.dimension,
      embedder_kind: collection.embedderKind,
      embedder_model: collection.embedderModel,
      embedder_fingerprint: collection.embedderFingerprint,
      status: collection.status,
    })),
    backups: status.backups.map((backup) => ({
      id: backup.id,
      kind: backup.kind,
      name: backup.name,
      source: backup.source,
      record_count: backup.recordCount,
      dimension: backup.dimension,
      embedder_model: backup.embedderModel,
      created_at: backup.createdAt,
    })),
    staging_leftovers: status.stagingLeftovers,
    job: serializeMemoryMigrationProgress(status.job),
  }
}

export interface AdminRoutesOptions {
  config: RuntimeConfig
  inheritedConfig?: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub: StreamHub
  channels?: ChannelRegistry
  progressCoordinator?: ChannelProgressCoordinator
  openaiChannel?: OpenAIChannel
  telegramManager?: TelegramChannelManager
  wecomManager?: WeComChannelManager
  weixinManager?: WeixinChannelManager
  alarms?: AlarmStore
  bubbles?: BubbleManager
  subconscious?: SubconsciousScheduler
  sprites?: SpriteManager
  auditStore?: AdminAuditStore
  /** Directories searched for emergency backups; derived from the config when omitted. */
  backupDirs?: readonly string[]
  trafficStore?: ChannelTrafficStore
  interactionLogStore?: InteractionLogStore
  workspaceRoot?: string
  adminToken?: string
  resolvedDirs?: {
    identityDir?: string
    skillsDir?: string
    palacesDir?: string
    subconsciousDir?: string
    logsDir?: string
  }
  relayClient?: RelayClient
  tunnelManager?: TunnelManager
  desktopUpdateSync?: DesktopUpdateSyncService
  getTunnelUrl?: () => string
  onWebSearchChange?: (next: WebSearchProviderConfig) => void
  onBubbleThinkingChange?: (thinking: boolean) => void
  onDesktopUpdatesChange?: (section: Record<string, unknown>) => Promise<void> | void
  /** Online memory migration coordinator; a store-backed default is created when omitted. */
  memoryMigration?: MemoryMigrationCoordinator
}

export function createAdminRouter(options: AdminRoutesOptions): Hono {
  const {
    config,
    runtime,
    tokens,
    streamHub,
    channels,
    progressCoordinator,
    openaiChannel,
    telegramManager,
    wecomManager,
    weixinManager,
    relayClient,
    tunnelManager,
  } = options
  const inheritedConfig = structuredClone(options.inheritedConfig ?? config)
  const alarms = options.alarms ?? runtime.alarms ?? new AlarmStore(':memory:')
  const bubbles = options.bubbles ?? runtime.bubbles ?? new BubbleManager()
  const subconscious = options.subconscious ?? runtime.subconscious ?? undefined
  const sprites = options.sprites
  const workspaceRoot =
    options.workspaceRoot ?? process.env['COWORKER_WORKSPACE_PATH']?.trim() ?? process.cwd()
  const identityDir = options.resolvedDirs?.identityDir ?? path.join(config.dataDir, 'identity')
  const logsDir = options.resolvedDirs?.logsDir ?? path.join(config.dataDir, 'logs')
  const auditStore =
    options.auditStore ?? new AdminAuditStore(path.join(logsDir, 'admin_audit.jsonl'))
  const trafficStore = options.trafficStore ?? channels?.traffic
  const interactionLogStore = options.interactionLogStore ?? new InteractionLogStore(logsDir)
  const adminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()
  const startedAt = new Date().toISOString()
  const pendingRestartReasons = new Set<string>()
  // Emergency backups are read next to the short-term snapshot and, for
  // installations that ran earlier TypeScript versions, from `<dataDir>/backups`.
  const backupDirs =
    options.backupDirs ??
    resolveBackupSearchDirs({
      dataDir: config.dataDir,
      memoryDbDir: memoryDbDirOf({
        config: inheritedConfig,
        adminToken,
        workspaceRoot,
      }),
    })
  const remoteCatalogCache = new Map<
    string,
    { models: string[]; fetchedAt: string | null; error: string | null }
  >()

  // The runtime normally supplies the coordinator so teardown can stop it;
  // direct `createApp` callers get a store-backed default on first use.
  let defaultMemoryMigration: MemoryMigrationCoordinator | null = null
  const memoryMigration = (): MemoryMigrationCoordinator => {
    if (options.memoryMigration) return options.memoryMigration
    if (!defaultMemoryMigration) {
      const effective = buildEffectiveConfig(options.inheritedConfig ?? inheritedConfig, adminToken)
        .effective['memory']
      defaultMemoryMigration = new MemoryMigrationCoordinator({
        memory: runtime.memory,
        config,
        memoryDbPath: memoryDbDirOf({
          config,
          inheritedConfig: options.inheritedConfig ?? inheritedConfig,
          adminToken,
          workspaceRoot,
        }),
        managedChromaHolder: { current: null },
        effMemory:
          effective && typeof effective === 'object' && !Array.isArray(effective)
            ? (effective as Record<string, unknown>)
            : {},
      })
    }
    return defaultMemoryMigration
  }

  const isRestartPending = (): boolean =>
    runtime.state.restart_requested || pendingRestartReasons.size > 0

  /**
   * Live hooks shared by every path that applies a configuration patch (config,
   * model, bootstrap, pause/resume), so hot-apply behaves the same everywhere.
   */
  const configPatchHooks = (): AdminConfigHotHooks => ({
    liveConfig: config,
    adminToken,
    tokens,
    channels,
    bubbles,
    progressCoordinator: progressCoordinator ?? channels?.progress ?? undefined,
    telegramManager,
    wecomManager,
    onWeixinEnabledChange: (enabled) => weixinManager?.reconfigure(enabled),
    onWeixinConfigChange: (next) => weixinManager?.reconfigure(next),
    onWebSearchChange: options.onWebSearchChange,
    onBubbleThinkingChange: options.onBubbleThinkingChange,
    onDesktopUpdatesChange: options.onDesktopUpdatesChange,
    onCompatTimeoutChange: (seconds) => openaiChannel?.setTimeoutSeconds(seconds),
    // Reasons accumulate across patches: a path that still differs from the
    // running process keeps requiring a restart until the process restarts,
    // even when a later patch only touches hot-reloadable values.
    onRestartReasons: (reasons) => {
      for (const r of reasons) pendingRestartReasons.add(r)
    },
    pendingRestart: isRestartPending(),
  })

  /** Configuration rejections answer with the status Python's `ConfigUpdateError` carries. */
  const configErrorResponse = (
    err: unknown,
    fallback: 400 | 422 = 422,
  ): { status: ContentfulStatusCode; detail: unknown } =>
    err instanceof AdminConfigError
      ? { status: err.status, detail: err.detail }
      : { status: fallback, detail: err instanceof Error ? err.message : String(err) }

  const expectedConfirmationName = (): string => {
    const diskName = readIdentityField(identityDir, 'name')
    return (diskName || runtime.identity.name || 'Coworker').trim() || 'Coworker'
  }

  /** Python `_require_name_confirmation`: the trimmed name must match exactly. */
  const checkConfirmName = (rawConfirm: unknown): string | null => {
    const expected = expectedConfirmationName()
    const got = typeof rawConfirm === 'string' ? rawConfirm.trim() : ''
    return got === expected ? null : tr('api.admin.confirm_name', { name: expected })
  }

  const buildModelResponse = (): Record<string, unknown> => {
    const snap = runtime.brain.modelConfigSnapshot()
    const memExtract = runtime.brain.getMemoryExtractConfig()
    const { effective } = buildEffectiveConfig(inheritedConfig, adminToken)
    const effMem =
      effective['memory'] &&
      typeof effective['memory'] === 'object' &&
      !Array.isArray(effective['memory'])
        ? (effective['memory'] as Record<string, unknown>)
        : {}
    const effBackend = effMem['backend'] === 'file' ? 'file' : config.memory.backend
    return {
      providers: runtime.brain.listProviders(),
      active: {
        provider: snap.provider,
        model: snap.model,
        thinking: snap.thinking_effort !== null && snap.thinking_effort !== 'none',
        thinking_effort: snap.thinking_effort,
      },
      thinking_effort: snap.thinking_effort,
      summary: {
        provider: snap.summary.provider ?? '',
        model: snap.summary.model ?? '',
        thinking: Boolean(snap.summary.thinking),
        thinking_effort: snap.summary.thinking_effort ?? '',
      },
      fallbacks: snap.fallbacks,
      vision: {
        provider: snap.vision.provider ?? '',
        model: snap.vision.model ?? '',
        thinking: Boolean(snap.vision.thinking),
        thinking_effort: snap.vision.thinking_effort ?? '',
        enabled: Boolean(snap.vision.provider && snap.vision.model),
      },
      mem0: {
        backend: effBackend,
        provider: memExtract.provider ?? '',
        model: memExtract.model ?? '',
        thinking: Boolean(memExtract.thinking),
      },
    }
  }

  /** The model view of one sprite (`subject: sprite:<id>`) for the shared Model Settings page. */
  const buildSpriteModelResponse = (
    spriteId: string,
  ): { ok: true; body: Record<string, unknown> } | { ok: false; body: Record<string, unknown> } => {
    if (!sprites) {
      return { ok: false, body: spriteFail('api.admin.sprite_manager_unavailable') }
    }
    const snapshot = sprites.modelSnapshot(spriteId)
    if (!snapshot) {
      return { ok: false, body: spriteFail('api.admin.sprite_missing') }
    }
    const manifest = snapshot.manifest
    const host = runtime.brain.modelConfigSnapshot()
    const handle = sprites.get(manifest.id)
    const status =
      manifest.status === 'archived'
        ? 'archived'
        : handle && !handle.runtime.state.is_sleeping
          ? 'active'
          : 'sleeping'
    return {
      ok: true,
      body: {
        subject: spriteParticipantId(manifest.id),
        sprite: { id: manifest.id, name: manifest.name, status },
        active: { provider: snapshot.provider, model: snapshot.model },
        configured: {
          provider: manifest.provider,
          model: manifest.model,
          thinking_effort: manifest.thinking_effort,
        },
        inherits_model: !manifest.provider.trim() && !manifest.model.trim(),
        inherits_thinking_effort: manifest.thinking_effort === null,
        thinking_effort: snapshot.thinkingEffort,
        host_active: { provider: host.provider, model: host.model },
        host_thinking_effort: host.thinking_effort,
        providers: runtime.brain.listProviders(),
      },
    }
  }

  const buildCatalogPayload = () => {
    return {
      providers: runtime.brain.listProviders().map((name) => {
        const prov = runtime.brain.getProvider(name)
        const staticModels = [
          ...new Set(
            [
              ...(prov?.listModels?.() ?? []),
              prov?.defaultModel ?? '',
              name === runtime.brain.currentProvider ? runtime.brain.currentModel : '',
            ].filter(Boolean),
          ),
        ].sort()
        const cached = remoteCatalogCache.get(name)
        const remoteModels = cached?.models ?? []
        const merged = [...new Set([...staticModels, ...remoteModels])]
        const capabilities: Record<string, { vision: boolean; video: boolean; tools: boolean }> = {}
        for (const modelId of merged) {
          capabilities[modelId] = {
            vision: prov?.canUseVision ? prov.canUseVision(modelId) : true,
            video: prov?.canUseVideo ? prov.canUseVideo(modelId) : false,
            tools: prov?.canUseTools ? prov.canUseTools(modelId) : true,
          }
        }
        return {
          name,
          type: prov?.type ?? name,
          provider: name,
          provider_type: prov?.type ?? name,
          static_models: staticModels.length > 0 ? staticModels : ['default'],
          remote_models: remoteModels,
          models: merged.length > 0 ? merged : ['default'],
          capabilities,
          fetched_at: cached?.fetchedAt ?? null,
          remote_fetched_at: cached?.fetchedAt ?? null,
          error: cached?.error ?? null,
          remote_error: cached?.error ?? null,
        }
      }),
    }
  }

  const resolveBackupFile = (name: string) => locateBackupFile(backupDirs, name)

  const parseContentKind = (kind: string): 'skills' | 'palaces' | 'subconscious' | null => {
    if (kind === 'skills' || kind === 'palaces' || kind === 'subconscious') return kind
    return null
  }

  const resolveContentRoot = (kind: 'skills' | 'palaces' | 'subconscious'): string => {
    const configured =
      kind === 'skills'
        ? options.resolvedDirs?.skillsDir
        : kind === 'palaces'
          ? options.resolvedDirs?.palacesDir
          : options.resolvedDirs?.subconsciousDir
    if (configured) return path.resolve(configured)
    const wsDir = path.join(workspaceRoot, '.coworker', kind)
    if (existsSync(wsDir)) return path.resolve(wsDir)
    const dataKindDir = path.join(config.dataDir, kind)
    return existsSync(dataKindDir) ? path.resolve(dataKindDir) : path.resolve(wsDir)
  }

  const resolveContentSlugDir = (
    kind: 'skills' | 'palaces' | 'subconscious',
    slug: string,
  ): string | null => {
    // `.` and `..` are excluded like in Python; a name made of dots only is never a
    // content directory and is refused so a recursive delete cannot target one.
    if (!SAFE_SLUG.test(slug) || /^\.+$/.test(slug) || slug === 'archived') {
      return null
    }
    const root = resolveContentRoot(kind)
    const dir = path.resolve(root, slug)
    if (!dir.startsWith(root + path.sep)) return null
    return dir
  }

  const resolveContentSubFile = (
    slugDir: string,
    relRaw: string,
  ):
    | { ok: true; filePath: string; relative: string }
    | { ok: false; status: 400 | 415; detail: string } => {
    const normalized = relRaw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const parts = normalized ? normalized.split('/') : []
    if (parts.length === 0 || parts.some((p) => !p || p === '.' || p === '..')) {
      return { ok: false, status: 400, detail: tr('api.admin.file_path_invalid') }
    }
    const resolvedRoot = path.resolve(slugDir)
    const target = path.resolve(resolvedRoot, normalized)
    if (!target.startsWith(resolvedRoot + path.sep)) {
      return { ok: false, status: 400, detail: tr('api.admin.file_outside_root') }
    }
    const ext = path.extname(target).toLowerCase()
    if (!EDITABLE_CONTENT_SUFFIXES.has(ext)) {
      return { ok: false, status: 415, detail: tr('api.admin.file_type_unsupported') }
    }
    return { ok: true, filePath: target, relative: parts.join('/') }
  }

  /** Strict UTF-8 decode; Python reads with `encoding="utf-8"` and rejects other bytes. */
  const readUtf8Content = (filePath: string): string | null => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(filePath))
    } catch {
      return null
    }
  }

  const collectContentFiles = (
    kind: 'skills' | 'palaces' | 'subconscious',
    slugDir: string,
  ): Array<Record<string, unknown>> => {
    if (!existsSync(slugDir)) return []
    const primaryName = CONTENT_FILENAME[kind]
    const resolvedRoot = path.resolve(slugDir)
    const out: Array<Record<string, unknown>> = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__pycache__' || entry.isSymbolicLink()) continue
        const full = path.join(dir, entry.name)
        let lst: ReturnType<typeof lstatSync>
        try {
          lst = lstatSync(full)
        } catch {
          continue
        }
        if (lst.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.isFile()) continue
        const relative = path.relative(resolvedRoot, full).replace(/\\/g, '/')
        const ext = path.extname(entry.name).toLowerCase()
        out.push({
          path: relative,
          name: entry.name,
          size_bytes: lst.size,
          updated_at: new Date(lst.mtimeMs).toISOString(),
          editable: EDITABLE_CONTENT_SUFFIXES.has(ext) && lst.size <= MAX_CONTENT_FILE_BYTES,
          primary: relative === primaryName,
        })
      }
    }
    walk(resolvedRoot)
    // Python `_content_files`: the primary definition file first, then a case-insensitive path order.
    out.sort((a, b) => {
      const aPrimary = a['primary'] ? 0 : 1
      const bPrimary = b['primary'] ? 0 : 1
      if (aPrimary !== bPrimary) return aPrimary - bPrimary
      return String(a['path']).toLowerCase().localeCompare(String(b['path']).toLowerCase())
    })
    return out
  }

  const validatePrimaryContentFile = (
    kind: 'skills' | 'palaces' | 'subconscious',
    filePath: string,
  ): { valid: boolean; name: string; warning: string; protectedMode?: boolean } => {
    if (kind === 'subconscious') {
      const tmpDir = path.dirname(path.dirname(filePath))
      const slug = path.basename(path.dirname(filePath))
      const loader = new SubconsciousModeLoader(tmpDir, config.locale)
      const asset = loadMarkdownAsset(filePath, config.locale)
      if (!asset) {
        return { valid: false, name: slug, warning: 'Invalid MODE.md frontmatter or missing name' }
      }
      loader.loadAll()
      const mode = loader.get(asset.name)
      return {
        valid: true,
        name: asset.name,
        warning: '',
        protectedMode: mode?.protected ?? Boolean(asset.frontMatter['protected']),
      }
    }
    const asset = loadMarkdownAsset(filePath, config.locale)
    if (!asset) {
      return {
        valid: false,
        name: path.basename(path.dirname(filePath)),
        warning: `Invalid ${CONTENT_FILENAME[kind]} frontmatter or missing name`,
      }
    }
    return { valid: true, name: asset.name, warning: '' }
  }

  /** Runtime facts the sprite list/detail views expose for each manifest. */
  const spriteRuntimeView = (manifest: SpriteManifest): Record<string, unknown> => {
    const handle = sprites?.get(manifest.id) ?? null
    const runtime = handle?.runtime ?? null
    const status =
      manifest.status === 'archived'
        ? 'archived'
        : runtime?.state.is_sleeping
          ? 'sleeping'
          : manifest.status
    return {
      status,
      loaded: Boolean(runtime),
      sleeping: Boolean(runtime?.state.is_sleeping),
      active_bubbles: runtime?.bubbles?.activeCount() ?? 0,
      task_count: runtime?.tasks?.list().length ?? 0,
      alarm_count: runtime?.alarms?.listRecords().length ?? 0,
      short_term_messages: runtime?.shortTerm.all().length ?? 0,
      memory_tree_nodes: runtime?.shortTerm.listTreeNodes().length ?? 0,
      cycle_count: runtime?.state.cycle_count ?? 0,
      current_provider: runtime?.brain.currentProvider || manifest.provider,
      current_model: runtime?.brain.currentModel || manifest.model,
      thinking: Boolean(runtime?.isThinking),
    }
  }

  const spriteListItem = (manifest: SpriteManifest): Record<string, unknown> => {
    const runtime = spriteRuntimeView(manifest)
    // The summary is mirrored at the top level as well, so a caller can read
    // `active_bubbles` or `thinking` without knowing about `runtime`.
    return { manifest, runtime, ...runtime }
  }

  /** Bubbles spawned by a sprite: live store entries plus persisted summaries. */
  const spriteDerivedBubbles = (manifest: SpriteManifest): Array<Record<string, unknown>> => {
    const byId = new Map<string, Record<string, unknown>>()
    const handle = sprites?.get(manifest.id) ?? null
    for (const bubble of handle?.runtime.bubbles?.store.listAll() ?? []) {
      byId.set(bubble.id, bubbleToDict(bubble))
    }
    for (const summary of completedBubbleSummaries(
      spriteBubbleLogsDir(config.dataDir, manifest.id),
    )) {
      if (!byId.has(summary.id)) byId.set(summary.id, { ...summary })
    }
    return [...byId.values()]
      .sort((a, b) => String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')))
      .slice(0, 100)
  }

  const spriteDetailItem = (manifest: SpriteManifest): Record<string, unknown> => {
    const handle = sprites?.get(manifest.id) ?? null
    const runtime = handle?.runtime ?? null
    let shortTerm = runtime?.shortTerm ?? null
    let tasks = runtime?.tasks?.list() ?? null
    let alarms = runtime?.alarms?.list(false) ?? null
    let loadedShortTerm: ShortTermMemory | null = null
    if (!runtime) {
      // Archived sprites have no live runtime; their independent memory, tasks,
      // and alarms still live on disk and remain inspectable by the caretaker.
      try {
        const snapshotPath = spriteShortTermSnapshotPath(config.dataDir, manifest.id)
        if (existsSync(snapshotPath)) {
          loadedShortTerm = new ShortTermMemory(snapshotPath)
          shortTerm = loadedShortTerm
        }
      } catch {
        // A corrupt snapshot must not hide the rest of the detail view.
      }
      try {
        const store = new TaskStore(spriteTasksPath(config.dataDir, manifest.id))
        tasks = store.list()
        store.close()
      } catch {
        // Keep the task list empty when its file cannot be read.
      }
      try {
        const store = new AlarmStore(spriteAlarmsPath(config.dataDir, manifest.id))
        alarms = store.list(false)
        store.close()
      } catch {
        // Keep the alarm list empty when its file cannot be read.
      }
    }
    try {
      const messages = shortTerm ? formatShortTermMessages({ shortTerm }) : []
      const tokenEstimate = shortTerm
        ? shortTerm.all().reduce((total, message) => total + estimateMessageTokens(message), 0)
        : 0
      const runtimeView = spriteRuntimeView(manifest)
      return {
        manifest,
        runtime: runtimeView,
        ...runtimeView,
        short_term: {
          message_count: shortTerm?.all().length ?? 0,
          token_estimate: tokenEstimate,
          tree_nodes: shortTerm?.listTreeNodes().length ?? 0,
          recent_messages: messages.slice(-20),
        },
        tasks: tasks ?? [],
        alarms: alarms ?? [],
        bubbles: spriteDerivedBubbles(manifest),
      }
    } finally {
      loadedShortTerm?.close()
    }
  }

  /** 400 for traversal or malformed ids; route callers return it before any write. */
  const spriteIdParam = (raw: string): string | null => (isValidSpriteId(raw) ? raw.trim() : null)

  /** Body of a refused sprite operation: the message and the stable reason code. */
  const spriteErrorBody = (err: unknown): Record<string, unknown> =>
    err instanceof SpriteError
      ? { detail: err.message, code: err.code, params: err.params }
      : { detail: err instanceof Error ? err.message : String(err) }
  /** A name that collides with a sibling or with the host is a conflict, not a bad request. */
  const spriteErrorStatus = (err: unknown): 400 | 409 =>
    err instanceof SpriteError &&
    (err.code === 'sprite.name_taken' || err.code === 'sprite.name_is_host')
      ? 409
      : 400
  /**
   * A refusal the console can word in its own language: the message follows the
   * server's locale, the code and its parameters do not.
   */
  const spriteFail = (
    code: string,
    params: Record<string, string> = {},
  ): Record<string, unknown> => ({
    detail: tr(code, params),
    code,
    params,
  })

  type AdminSubject =
    | {
        kind: 'main'
        spriteId: null
        manifest: null
        archived: false
        runtime: AgentRuntime
        memoryOwner: string
        tasks: TaskStore | null
        alarms: AlarmStore
        bubbles: BubbleManager
        subconscious: SubconsciousScheduler | null
        logsDir: string
        interactionLogStore: InteractionLogStore
      }
    | {
        kind: 'sprite'
        spriteId: string
        manifest: SpriteManifest
        archived: boolean
        runtime: AgentRuntime | null
        memoryOwner: string
        tasks: TaskStore | null
        alarms: AlarmStore | null
        bubbles: BubbleManager | null
        subconscious: SubconsciousScheduler | null
        logsDir: string
        interactionLogStore: InteractionLogStore
      }

  /**
   * Resolves the subject of a Runtime or MemoryCenter route from `?sprite=`.
   * Without the query param it returns the main line; with one it returns the
   * sprite's stores (live when loaded, or disk-backed read-only when archived).
   */
  const resolveAdminSubject = (
    rawSprite: string | undefined,
  ):
    | { ok: true; subject: AdminSubject }
    | { ok: false; status: ContentfulStatusCode; body: Record<string, unknown> } => {
    const trimmed = typeof rawSprite === 'string' ? rawSprite.trim() : ''
    if (!trimmed) {
      return {
        ok: true,
        subject: {
          kind: 'main',
          spriteId: null,
          manifest: null,
          archived: false,
          runtime,
          memoryOwner: AGENT_USER_ID,
          tasks: runtime.tasks ?? null,
          alarms,
          bubbles,
          subconscious: subconscious ?? null,
          logsDir,
          interactionLogStore,
        },
      }
    }
    if (!sprites) {
      return { ok: false, status: 503, body: spriteFail('api.admin.sprite_manager_unavailable') }
    }
    const id = spriteIdParam(trimmed)
    if (!id) {
      return { ok: false, status: 400, body: spriteFail('api.admin.sprite_invalid_id') }
    }
    const manifest = sprites.getManifest(id)
    if (!manifest) {
      return { ok: false, status: 404, body: spriteFail('api.admin.sprite_missing') }
    }
    const handle = sprites.get(id)
    const dir = spriteLogsDir(config.dataDir, id)
    return {
      ok: true,
      subject: {
        kind: 'sprite',
        spriteId: id,
        manifest,
        archived: manifest.status === 'archived' || !handle,
        runtime: handle?.runtime ?? null,
        memoryOwner: spriteMemoryOwner(id),
        tasks: handle?.tasks ?? null,
        alarms: handle?.alarms ?? null,
        bubbles: handle?.bubbles ?? null,
        subconscious: handle?.subconscious ?? null,
        logsDir: dir,
        interactionLogStore: new InteractionLogStore(dir),
      },
    }
  }

  /** Runs a callback against the subject's short-term memory, closing any temporary archived handle. */
  const withSubjectShortTerm = <T>(
    subject: AdminSubject,
    fn: (shortTerm: ShortTermMemory | null) => T,
  ): T => {
    if (subject.runtime) return fn(subject.runtime.shortTerm)
    if (subject.kind !== 'sprite') return fn(null)
    const snapshotPath = spriteShortTermSnapshotPath(config.dataDir, subject.spriteId)
    if (!existsSync(snapshotPath)) return fn(null)
    let loaded: ShortTermMemory | null = null
    try {
      loaded = new ShortTermMemory(snapshotPath)
      return fn(loaded)
    } catch {
      return fn(null)
    } finally {
      loaded?.close()
    }
  }

  const readSubjectTasks = (subject: AdminSubject) => {
    if (subject.tasks) return subject.tasks.list()
    if (subject.kind !== 'sprite') return []
    let store: TaskStore | null = null
    try {
      store = new TaskStore(spriteTasksPath(config.dataDir, subject.spriteId))
      return store.list()
    } catch {
      return []
    } finally {
      store?.close()
    }
  }

  const readSubjectAlarms = (
    subject: AdminSubject,
    filter: { status?: 'active' | 'paused' | 'all'; kind?: TriggerKind } = {},
  ): TriggerRecord[] => {
    if (subject.alarms) return subject.alarms.listRecords(filter)
    if (subject.kind !== 'sprite') return []
    let store: AlarmStore | null = null
    try {
      store = new AlarmStore(spriteAlarmsPath(config.dataDir, subject.spriteId))
      return store.listRecords(filter)
    } catch {
      return []
    } finally {
      store?.close()
    }
  }

  /** Workspace a subject's `file` triggers are resolved against. */
  const subjectWorkspaceRoot = (subject: AdminSubject): string =>
    subject.kind === 'main'
      ? workspaceRoot
      : resolveSpriteWorkspace(subject.manifest.workspace_path, workspaceRoot)

  /** Paths a subject must not watch: a sprite sees neither host state nor peers. */
  const subjectBlockedWatchPaths = (subject: AdminSubject): string[] =>
    subject.kind === 'sprite' && sprites ? sprites.blockedWatchPaths(subject.spriteId) : []

  /** Guardrails that will execute this subject's trigger sources. */
  const subjectTriggerConfig = (subject: AdminSubject) =>
    subject.runtime?.triggerEngine?.config ?? loadTriggerRuntimeConfig()

  const subjectWatchOptions = (
    subject: AdminSubject,
  ): {
    workspaceRoot: string
    blockedPaths: string[]
    dataDir: string
    logsDirs: string[]
    triggerConfig: ReturnType<typeof subjectTriggerConfig>
  } => ({
    workspaceRoot: subjectWorkspaceRoot(subject),
    blockedPaths: subjectBlockedWatchPaths(subject),
    dataDir: config.dataDir,
    logsDirs: [...new Set([logsDir, subject.logsDir])],
    triggerConfig: subjectTriggerConfig(subject),
  })

  /**
   * A trigger engine for routes whose runtime did not construct one (for
   * example an admin store injected by tests). The real main line and loaded
   * sprites always expose their own engine.
   */
  const fallbackTriggerEngines = new WeakMap<AlarmStore, TriggerEngine>()
  const triggerEngineFor = (subject: AdminSubject): TriggerEngine | null => {
    if (subject.runtime?.triggerEngine) return subject.runtime.triggerEngine
    if (!subject.alarms) return null
    let engine = fallbackTriggerEngines.get(subject.alarms)
    if (!engine) {
      const store = subject.alarms
      engine = new TriggerEngine({ store, onDeliver: () => {} })
      // Advertise and validate the M1/M2 kinds even without a runtime engine
      // so the admin API can create them.
      const inbox = subject.runtime?.inboxWatcher ?? new InboxWatcher()
      engine.registerSource(new TimeTriggerSource(store, engine))
      engine.registerSource(new CronTriggerSource(store, engine))
      engine.registerSource(new MessageTriggerSource(inbox, store, engine))
      engine.registerSource(new NoReplyTriggerSource(inbox, store, engine))
      engine.registerSource(new IdleTriggerSource(inbox, engine))
      engine.registerSource(
        new LifecycleTriggerSource(
          {
            tasks: subject.tasks ?? undefined,
            bubbles: subject.bubbles?.store,
            codeJobs: subject.runtime?.codeRunner ?? undefined,
          },
          engine,
        ),
      )
      engine.registerSource(
        new FileWatchTriggerSource({
          ...subjectWatchOptions(subject),
          sink: engine,
        }),
      )
      // Advertise the M3 sources too when they are enabled, so an injected
      // admin store can create and immediately route those triggers.
      const runtimeConfig = engine.config
      if (runtimeConfig.enableWebhook) {
        engine.registerSource(
          new WebhookTriggerSource({ sink: engine, store, config: runtimeConfig }),
        )
      }
      if (runtimeConfig.enableHttpPoll) {
        engine.registerSource(
          new HttpPollTriggerSource({ store, sink: engine, config: runtimeConfig }),
        )
      }
      if (runtimeConfig.enableCommandProbe) {
        engine.registerSource(
          new CommandProbeTriggerSource({
            store,
            sink: engine,
            config: runtimeConfig,
            workspaceRoot: subjectWorkspaceRoot(subject),
          }),
        )
      }
      fallbackTriggerEngines.set(store, engine)
    }
    return engine
  }

  const supportedTriggerKinds = (subject: AdminSubject): TriggerKind[] => {
    const fromEngine = triggerEngineFor(subject)?.supportedKinds() ?? []
    return fromEngine.length > 0 ? fromEngine : ['time']
  }

  const app = new Hono()

  const audit = (
    c: { req: { path: string; header: (name: string) => string | undefined }; env?: unknown },
    action: string,
    target: string,
    result = 'ok',
    detail = '',
  ) => {
    auditStore.record({
      action,
      target,
      result,
      source: requestSourceIp(c),
      detail,
    })
  }

  // Python `require_admin`: without a configured token the console cannot be
  // used at all (503); a missing Bearer token is a challenge (401) and a wrong
  // one is a rejection (403).
  app.use('*', async (c, next) => {
    if (!adminToken) {
      return c.json({ detail: tr('api.auth.admin_token_unconfigured') }, 503)
    }
    const authorization = c.req.header('authorization')
    if (!authorization?.startsWith('Bearer ')) {
      audit(c, 'auth.denied', c.req.path, 'failed', 'Missing admin token')
      return c.json({ detail: tr('api.auth.admin_token_missing') }, 401)
    }
    if (!adminTokenMatches(authorization.slice('Bearer '.length), adminToken)) {
      audit(c, 'auth.denied', c.req.path, 'failed', 'Invalid admin token')
      return c.json({ detail: tr('api.auth.admin_token_invalid') }, 403)
    }
    await next()
  })

  app.post('/session/verify', (c) => {
    const name = runtime.identity.name || 'CoWorker'
    audit(c, 'session.verify', 'admin')
    return c.json({
      ok: true,
      name,
      confirmation_name: name,
      setup_required: runtime.state.setup_mode,
    })
  })

  app.get('/bootstrap', (c) => {
    const configSnap = buildAdminConfigSnapshot(inheritedConfig, runtime, adminToken, {
      pendingRestart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
    })
    return c.json({
      required: runtime.state.setup_mode,
      setup_required: runtime.state.setup_mode,
      active_provider: runtime.brain.currentProvider || null,
      active_model: runtime.brain.currentModel || null,
      server_timezone: serverTimezone(),
      profile: config.profile,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
      providers: listSupportedProviderTypes({ includeModels: true }).map((item) => ({
        type: item.type,
        label: item.label,
        category: item.category,
        apis: item.apis,
        default_base_url: item.default_base_url,
        default_model: item.default_model,
        models: item.models,
      })),
      defaults: {
        configuration: configSnap['config'] ?? {},
        secret_status: configSnap['secret_status'] ?? {},
      },
      migration_preflight: runMigrationPreflight({ dataDir: config.dataDir }),
    })
  })

  app.post('/bootstrap', async (c) => {
    // Python: `brain.active_provider is not None or config_service.pending_restart`.
    if (runtime.brain.listProviders().length > 0 || isRestartPending()) {
      return c.json({ detail: tr('api.admin.already_initialized') }, 409)
    }
    const body = (await c.req.json().catch(() => null)) as {
      provider_type?: unknown
      model?: unknown
      api_key?: unknown
      base_url?: unknown
      coworker_name?: unknown
      reconnect_proof?: unknown
      model_capabilities?: unknown
      configuration?: unknown
      secrets?: unknown
    } | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 422)
    }
    const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
    const providerType = asText(body.provider_type)
    const model = asText(body.model)
    const apiKey = asText(body.api_key)
    const baseUrl = asText(body.base_url)
    const coworkerName = asText(body.coworker_name)
    const reconnectProof = asText(body.reconnect_proof)
    if (!providerType) {
      return c.json({ detail: tr('api.admin.provider_type_required') }, 422)
    }
    if (
      !listSupportedProviderTypes({ includeModels: true }).some(
        (item) => item.type === providerType,
      )
    ) {
      return c.json(
        { detail: tr('api.admin.provider_type_unsupported', { provider_type: providerType }) },
        422,
      )
    }
    for (const [field, value, max] of [
      ['model', model, 120],
      ['api_key', apiKey, 4096],
      ['base_url', baseUrl, 2048],
      ['coworker_name', coworkerName, 80],
    ] as const) {
      if (value.length > max) {
        return c.json({ detail: tr('api.admin.field_too_long', { field, max }) }, 422)
      }
    }
    if (!model) {
      return c.json({ detail: tr('api.admin.model_required') }, 422)
    }
    if (!apiKey) {
      return c.json({ detail: tr('api.admin.api_key_required') }, 422)
    }
    if (reconnectProof && !/^[0-9a-f]{64}$/.test(reconnectProof)) {
      return c.json({ detail: tr('api.admin.reconnect_proof_invalid') }, 422)
    }
    const rawCaps =
      body.model_capabilities &&
      typeof body.model_capabilities === 'object' &&
      !Array.isArray(body.model_capabilities)
        ? (body.model_capabilities as Record<string, unknown>)
        : null
    // A model outside the provider's recommended catalog must declare what it supports.
    const catalogModels =
      listSupportedProviderTypes({ includeModels: true }).find((item) => item.type === providerType)
        ?.models ?? []
    if (!catalogModels.includes(model) && !rawCaps) {
      return c.json(
        {
          detail: tr('api.admin.custom_model_confirmation_required', {
            model,
            provider: providerType,
          }),
        },
        422,
      )
    }
    const declaredCapabilities = rawCaps ? parseModelCapabilities([{ model, ...rawCaps }]) : []
    // Build the provider the way the next start will and refuse a model that cannot call tools.
    let provider: ReturnType<typeof createLLMProvider>
    try {
      provider = createLLMProvider({
        name: providerType,
        type: providerType,
        apiKey,
        baseUrl: baseUrl || undefined,
        defaultModel: model,
        modelCapabilities: declaredCapabilities,
      })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 422)
    }
    if ((provider.canUseTools?.(model) ?? true) === false) {
      return c.json(
        { detail: tr('api.admin.unsupported_tool_model', { model, provider: providerType }) },
        422,
      )
    }
    const configuration =
      body.configuration &&
      typeof body.configuration === 'object' &&
      !Array.isArray(body.configuration)
        ? (body.configuration as Record<string, unknown>)
        : {}
    const secrets =
      body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)
        ? (body.secrets as Record<string, unknown>)
        : {}
    const managedPath = findBootstrapManagedPath(configuration, secrets)
    if (managedPath) {
      return c.json({ detail: tr('api.admin.bootstrap_field_managed', { path: managedPath }) }, 422)
    }
    const existingLlm =
      configuration['llm'] &&
      typeof configuration['llm'] === 'object' &&
      !Array.isArray(configuration['llm'])
        ? (configuration['llm'] as Record<string, unknown>)
        : {}
    const mergedChanges: Record<string, unknown> = {
      ...configuration,
      llm: {
        ...existingLlm,
        default_provider: providerType,
        default_model: model,
        managed_providers: [
          {
            name: providerType,
            type: providerType,
            api_key: apiKey,
            base_url: baseUrl,
            default_model: model,
            model_capabilities: declaredCapabilities,
          },
        ],
      },
    }
    // Bootstrap only validates and persists the configuration; the values take
    // effect when the process restarts, as with Python's `prepare_overrides`.
    let prepared: PreparedAdminConfigPatch
    try {
      prepared = await prepareAdminConfigPatch(
        inheritedConfig,
        runtime,
        { changes: mergedChanges, secrets },
        configPatchHooks(),
      )
    } catch (err) {
      const rejected = configErrorResponse(err)
      audit(c, 'bootstrap.complete', `${providerType}/${model}`, 'failed', String(rejected.detail))
      return c.json({ detail: rejected.detail }, rejected.status)
    }

    const desiredAgent =
      prepared.desiredEffective['agent'] &&
      typeof prepared.desiredEffective['agent'] === 'object' &&
      !Array.isArray(prepared.desiredEffective['agent'])
        ? (prepared.desiredEffective['agent'] as Record<string, unknown>)
        : {}
    const desiredMemory =
      prepared.desiredEffective['memory'] &&
      typeof prepared.desiredEffective['memory'] === 'object' &&
      !Array.isArray(prepared.desiredEffective['memory'])
        ? (prepared.desiredEffective['memory'] as Record<string, unknown>)
        : {}
    const desiredIdentityDir =
      typeof desiredAgent['identity_dir'] === 'string' && desiredAgent['identity_dir'].trim()
        ? desiredAgent['identity_dir'].trim()
        : identityDir
    const desiredDbPath =
      typeof desiredMemory['db_path'] === 'string' && desiredMemory['db_path'].trim()
        ? desiredMemory['db_path'].trim()
        : config.memory.chromaDataPath

    // Every side effect below is undone if a later one fails, so a failed setup
    // never leaves a half-initialized identity or startup marker behind.
    const nameFile = path.join(path.resolve(desiredIdentityDir), 'name.txt')
    // `runtime.identity` mirrors the on-disk name of the identity the loop was built with.
    const syncRuntimeIdentity = (): void => {
      if (path.resolve(desiredIdentityDir) !== path.resolve(identityDir)) return
      runtime.identity.name = readIdentitySnapshot(identityDir).name
    }
    let previousName: Buffer | null = null
    let nameCaptured = false
    let intentPath: string | null = null
    let restartPending = false
    try {
      if (coworkerName) {
        previousName = existsSync(nameFile) ? readFileSync(nameFile) : null
        nameCaptured = true
        new Identity(desiredIdentityDir).update({ name: coworkerName })
        syncRuntimeIdentity()
      }
      intentPath = writeBootstrapStartupIntent(desiredDbPath, {
        provider: providerType,
        model,
        reconnectProof,
      })
      saveAdminOverrides(config.admin.configFile, prepared.sparse)
      pendingRestartReasons.add('bootstrap')
      restartPending = true
    } catch (err) {
      if (nameCaptured) {
        try {
          if (previousName === null) rmSync(nameFile, { force: true })
          else writeFileSync(nameFile, previousName)
          syncRuntimeIdentity()
        } catch (rollbackError) {
          log.warn('Failed to roll back bootstrap identity name', rollbackError)
        }
      }
      if (restartPending) pendingRestartReasons.delete('bootstrap')
      if (intentPath) {
        try {
          rmSync(intentPath, { force: true })
        } catch (rollbackError) {
          log.warn('Failed to clear bootstrap startup intent', rollbackError)
        }
      }
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'bootstrap.complete', `${providerType}/${model}`, 'failed', msg)
      return c.json({ detail: msg }, 500)
    }
    audit(c, 'bootstrap.complete', `${providerType}/${model}`)
    const timer = setTimeout(() => {
      runtime.requestRestart()
    }, 500)
    timer.unref?.()
    return c.json({ accepted: true, restarting: true }, 202)
  })

  app.get('/overview', async (c) => {
    const memories = await runtime.memory.list(AGENT_USER_ID, 1000)
    const activeAlarms = alarms.listRecords()
    const activeBubbleCount = bubbles.activeCount()
    const allTasks = runtime.tasks?.list() ?? []
    const activeTasks = allTasks.filter((t) => t.status === 'pending' || t.status === 'in_progress')
    return c.json({
      status: {
        is_running: runtime.state.is_running,
        is_sleeping: runtime.state.is_sleeping,
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
        cycle_count: runtime.state.cycle_count,
        started_at: startedAt,
        startup_reason: runtime.startupReason,
        passive_mode: runtime.state.passive_mode,
        paused: runtime.state.paused,
        idle_sleep_seconds: runtime.state.idle_sleep_seconds,
        error_state: runtime.state.error_state ?? null,
      },
      counts: {
        tasks: allTasks.length,
        active_tasks: activeTasks.length,
        active_bubbles: activeBubbleCount,
        active_sprites:
          sprites?.list().filter((manifest) => manifest.status !== 'archived').length ?? 0,
        long_term_memories: memories.length,
        short_term_messages: runtime.shortTerm.all().length,
        alarms: activeAlarms.length,
      },
      memory: {
        max_tokens: runtime.shortTerm.maxTokens,
        messages: runtime.shortTerm.all().length,
        tree_nodes: runtime.shortTerm.listTreeNodes().length,
        backfill: { ...runtime.shortTerm.backfillProgress },
      },
      pending_restart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
    })
  })

  /** Host display name for usage reports; falls back to the runtime identity name. */
  const hostUsageName = (): string => (runtime.identity.name || '').trim() || 'Coworker'

  /** Status label used by the per-subject usage breakdown. */
  const spriteUsageStatus = (manifest: SpriteManifest): 'active' | 'sleeping' | 'archived' => {
    if (manifest.status === 'archived') return 'archived'
    return sprites?.get(manifest.id)?.runtime?.state.is_sleeping ? 'sleeping' : 'active'
  }

  /**
   * Opens one sprite's usage store: the live instance when loaded, its
   * persisted `usage_stats.json` on disk when archived/unloaded, or an empty
   * in-memory store when the sprite has not recorded any usage yet.
   */
  const openSpriteUsageStore = (
    manifest: SpriteManifest,
    prices: readonly ModelPriceSpec[],
  ): { store: UsageStatsStore; owned: boolean } => {
    const live = sprites?.get(manifest.id)?.usageStats ?? null
    if (live) return { store: live, owned: false }
    const storePath = spriteUsageStatsPath(config.dataDir, manifest.id)
    if (existsSync(storePath)) {
      try {
        return { store: new UsageStatsStore(storePath, { modelPrices: prices }), owned: true }
      } catch (err) {
        log.warn(`Sprite ${manifest.id} usage stats could not be read:`, err)
      }
    }
    return { store: new UsageStatsStore(':memory:', { modelPrices: prices }), owned: true }
  }

  const usageSubjectMeta = (
    mode: 'all' | 'main' | 'sprite',
    spriteId: string | null = null,
  ): UsageReportSubjectMeta => {
    if (mode === 'sprite' && spriteId) {
      const manifest = sprites?.getManifest(spriteId)
      return {
        mode,
        sprite_id: spriteId,
        name: manifest?.name || spriteId,
        archived: manifest ? manifest.status === 'archived' : false,
      }
    }
    if (mode === 'all') {
      const manifests = sprites?.list() ?? []
      return {
        mode,
        sprite_id: null,
        name: hostUsageName(),
        sprite_count: manifests.length,
        active_sprite_count: manifests.filter((m) => m.status !== 'archived').length,
      }
    }
    return { mode: 'main', sprite_id: null, name: hostUsageName() }
  }

  app.get('/usage', (c) => {
    const rawStart = c.req.query('start_date')?.trim() ?? ''
    const rawEnd = c.req.query('end_date')?.trim() ?? ''
    let startDate: string | null = null
    let endDate: string | null = null
    if (rawStart || rawEnd) {
      const parsedStart = parseUsageDateKey(rawStart || rawEnd)
      const parsedEnd = parseUsageDateKey(rawEnd || rawStart)
      if (!parsedStart || !parsedEnd || parsedStart > parsedEnd) {
        return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
      }
      startDate = parsedStart
      endDate = parsedEnd
    }
    const prices = config.llm.modelPrices
    const now = new Date()
    const reportOptions = { startDate, endDate, modelPrices: prices, now }

    // A `?sprite=<id>` query returns that single sprite's report (live or
    // archived from disk). `?subject=main` returns only the main line.
    // Default (no params or `?subject=all`) aggregates the main line and
    // every sprite so the combined account never hides sprite consumption.
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    const subjectMode = (c.req.query('subject')?.trim() ?? '').toLowerCase()
    if (rawSprite) {
      if (!sprites) {
        return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
      }
      const id = spriteIdParam(rawSprite)
      if (!id) {
        return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
      }
      const manifest = sprites.getManifest(id)
      if (!manifest) {
        return c.json(spriteFail('api.admin.sprite_missing'), 404)
      }
      const opened = openSpriteUsageStore(manifest, prices)
      try {
        const report = opened.store.report(reportOptions)
        return c.json({
          ...report,
          subject: usageSubjectMeta('sprite', id),
        })
      } catch {
        return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
      } finally {
        if (opened.owned) opened.store.close()
      }
    }

    if (subjectMode !== '' && subjectMode !== 'all' && subjectMode !== 'main') {
      return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    }

    if (subjectMode === 'main') {
      if (runtime.usageStats) {
        try {
          const report = runtime.usageStats.report(reportOptions)
          return c.json({ ...report, subject: usageSubjectMeta('main') })
        } catch {
          return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
        }
      }
    } else {
      const manifests = sprites?.list() ?? []
      if (runtime.usageStats || manifests.length > 0) {
        const openedSprites = manifests.map((manifest) => ({
          manifest,
          ...openSpriteUsageStore(manifest, prices),
        }))
        try {
          const stores: UsageStatsStore[] = []
          if (runtime.usageStats) stores.push(runtime.usageStats)
          for (const entry of openedSprites) stores.push(entry.store)
          const merged = UsageStatsStore.merge(stores, { modelPrices: prices })
          const combinedReport = merged.report(reportOptions)
          const subjects: UsageSubjectReport[] = []
          if (runtime.usageStats) {
            subjects.push(
              summarizeUsageReportForSubject(
                {
                  id: 'main',
                  kind: 'main',
                  sprite_id: null,
                  name: hostUsageName(),
                  status: 'active',
                },
                runtime.usageStats.report(reportOptions),
              ),
            )
          }
          for (const entry of openedSprites) {
            subjects.push(
              summarizeUsageReportForSubject(
                {
                  id: entry.manifest.id,
                  kind: 'sprite',
                  sprite_id: entry.manifest.id,
                  name: entry.manifest.name,
                  status: spriteUsageStatus(entry.manifest),
                },
                entry.store.report(reportOptions),
              ),
            )
          }
          return c.json({
            ...combinedReport,
            subject: usageSubjectMeta('all'),
            subjects,
          })
        } catch {
          return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
        } finally {
          for (const entry of openedSprites) {
            if (entry.owned) entry.store.close()
          }
        }
      }
    }
    const { window: liveWindow, daily } = buildLiveUsageWindow(runtime, config.llm.modelPrices)
    const zeroWindow = {
      llm_calls: 0,
      tracked_calls: 0,
      exact_calls: 0,
      untracked_calls: 0,
      estimated_calls: 0,
      tracking_coverage: null,
      exact_coverage: null,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      reasoning_tokens: 0,
      content_output_tokens: 0,
      reasoning_tracked_calls: 0,
      reasoning_tracking_coverage: null,
      reasoning_output_share: null,
      total_tokens: 0,
      avg_tokens_per_call: null,
      avg_reasoning_tokens_per_call: null,
      cache_rate: null,
      thinking_calls: 0,
      thinking_seconds: 0,
      avg_thinking_seconds: null,
      estimated_costs: {},
      priced_tokens: 0,
      unpriced_tokens: 0,
      pricing_coverage: null,
      tool_calls: 0,
      tool_successes: 0,
      tool_errors: 0,
      tool_incomplete: 0,
      tool_success_rate: null,
      skill_load_attempts: 0,
      skill_load_successes: 0,
      skill_load_errors: 0,
      skill_load_incomplete: 0,
      automatic_skill_loads: 0,
      bubble_runs: 0,
      bubble_done: 0,
      bubble_errors: 0,
      bubble_timeouts: 0,
      bubble_cancelled: 0,
      bubble_cycles: 0,
      bubble_elapsed_seconds: 0,
      avg_bubble_cycles: null,
      avg_bubble_seconds: null,
      bubble_resumes: 0,
      bubble_max_cycles_reached: 0,
      memory_compressions: 0,
      messages_compressed: 0,
      memory_compression_duration_ms: 0,
      avg_memory_compression_duration_ms: null,
      memory_compression_summary_calls: 0,
      memory_compression_summary_tracked_calls: 0,
      memory_compression_summary_untracked_calls: 0,
      memory_compression_summary_tracking_coverage: null,
      memory_compression_input_tokens: 0,
      memory_compression_output_tokens: 0,
      memory_compression_reasoning_tokens: 0,
      memory_compression_content_output_tokens: 0,
      memory_compression_reasoning_compressions: 0,
      memory_compression_reasoning_coverage: null,
      memory_compression_cached_tokens: 0,
      memory_compression_total_tokens: 0,
      avg_memory_compression_content_tokens: null,
      avg_memory_compression_reasoning_tokens: null,
      memory_compression_triggers: { automatic: 0, admin: 0, tool: 0, other: 0 },
      last_memory_compression_at: null,
      by_model: {},
      by_provider_model: {},
      tools: {},
      tool_outcomes: {},
      skills: {},
      by_scope: {},
    }
    return c.json({
      today: liveWindow,
      last_7_days: liveWindow,
      last_30_days: liveWindow,
      lifetime: liveWindow,
      previous: {
        today: zeroWindow,
        last_7_days: zeroWindow,
        last_30_days: zeroWindow,
      },
      daily,
      today_intraday: [],
      ...(startDate && endDate
        ? {
            selected_range: {
              start_date: startDate,
              end_date: endDate,
              previous_start_date: null,
              previous_end_date: null,
              stats: liveWindow,
              previous: zeroWindow,
              daily,
            },
          }
        : {}),
      generated_at: new Date().toISOString(),
      tracking_since: localDateKey(new Date(startedAt)),
      compression_tracking_since: localDateKey(),
      subject: usageSubjectMeta('main'),
    })
  })

  app.get('/status', (c) => {
    return c.json({
      profile: config.profile,
      setup_mode: runtime.state.setup_mode,
      provider: runtime.state.current_provider,
      model: runtime.state.current_model,
      error_state: runtime.state.error_state ?? null,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
      connected_clients: streamHub.connectedParticipants(),
      channels: channels?.listStatus() ?? [],
    })
  })

  app.get('/channels', (c) => {
    return c.json({ channels: channels?.listStatus() ?? [] })
  })

  app.get('/channels/:channel_name/management', (c) => {
    const channelName = c.req.param('channel_name')
    if (channelName === 'weixin' && weixinManager) {
      return c.json(weixinManager.managementSnapshot())
    }
    return c.json({ detail: `Channel management unavailable: ${channelName}` }, 404)
  })

  app.post('/channels/:channel_name/management/:command', async (c) => {
    const channelName = c.req.param('channel_name')
    const command = c.req.param('command')
    if (channelName === 'weixin' && weixinManager) {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
      try {
        const result = await weixinManager.executeManagementCommand(command, body ?? {})
        audit(c, `channel.${channelName}.${command}`, channelName)
        return c.json(result)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        audit(c, `channel.${channelName}.${command}`, channelName, 'failed', msg)
        return c.json({ detail: msg }, 400)
      }
    }
    return c.json({ detail: `Channel management unavailable: ${channelName}` }, 404)
  })

  app.get('/config', (c) => {
    return c.json(
      buildAdminConfigSnapshot(inheritedConfig, runtime, adminToken, {
        pendingRestart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
      }),
    )
  })

  app.get('/communication-token', (c) => {
    audit(c, 'communication_token.read', 'admin')
    const desktopToken = (process.env['DESKTOP_UPDATES__ADMIN_TOKEN'] ?? '').trim()
    const explicit = tokens.isExplicit
    const primaryComm = tokens.primary
    const explicitToken = primaryComm || config.api.communicationToken.trim()
    const resolvedToken = explicit
      ? explicitToken
      : effectiveCommunicationToken(primaryComm, adminToken || config.admin.token, desktopToken)
    let source = ''
    if (explicit && explicitToken) source = 'api.communication_token'
    else if (adminToken || config.admin.token.trim()) source = 'admin.token'
    else if (desktopToken) source = 'desktop_updates.admin_token'
    c.header('Cache-Control', 'no-store')
    return c.json({
      communication_token: resolvedToken,
      source,
      explicit,
    })
  })

  app.get('/communication-tokens/:name', (c) => {
    const rawName = c.req.param('name').trim()
    if (!EXTRA_TOKEN_NAME_RE.test(rawName) || RESERVED_EXTRA_TOKEN_NAMES.has(rawName)) {
      return c.json({ detail: `Invalid communication token name: ${rawName}` }, 400)
    }
    audit(c, 'communication_token.read', `api.communication_tokens.${rawName}`)
    const token =
      tokens.getExtraToken(rawName) || config.api.extraCommunicationTokens[rawName]?.trim() || ''
    if (!token) {
      return c.json({ detail: tr('api.admin.extra_token_missing', { name: rawName }) }, 404)
    }
    c.header('Cache-Control', 'no-store')
    return c.json({
      name: rawName,
      communication_token: token,
      participant_id: `openai:${rawName}`,
    })
  })

  app.patch('/config', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: 'Expected JSON object' }, 422)
    }
    try {
      const result = await applyAdminConfigPatch(
        inheritedConfig,
        runtime,
        body as Record<string, unknown>,
        configPatchHooks(),
      )
      const changedDetail = [...result.applied_now, ...result.requires_restart].join(', ')
      audit(c, 'config.update', 'admin_config', 'ok', changedDetail)
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'config.update', 'admin_config', 'failed', msg)
      const rejected = configErrorResponse(err)
      return c.json({ detail: rejected.detail }, rejected.status)
    }
  })

  app.get('/model', (c) => {
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    if (!rawSprite) return c.json(buildModelResponse())
    const id = spriteIdParam(rawSprite)
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const result = buildSpriteModelResponse(id)
    if (result.ok) return c.json(result.body)
    const status = result.body['code'] === 'api.admin.sprite_manager_unavailable' ? 503 : 404
    return c.json(result.body, status)
  })

  app.patch('/model', async (c) => {
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    if (rawSprite) {
      const id = spriteIdParam(rawSprite)
      if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
      if (!sprites) return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ detail: 'Expected JSON object' }, 422)
      }
      const rawEffort = body['thinking_effort']
      const thinkingEffort =
        rawEffort === null || rawEffort === undefined || rawEffort === ''
          ? null
          : String(rawEffort).trim() || null
      try {
        sprites.updateModel(id, { thinkingEffort })
        const result = buildSpriteModelResponse(id)
        if (!result.ok) return c.json(result.body, 404)
        audit(c, 'sprite.model.update', id, 'ok', `thinking_effort=${thinkingEffort ?? ''}`)
        return c.json(result.body)
      } catch (err) {
        return c.json(spriteErrorBody(err), spriteErrorStatus(err))
      }
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: 'Expected JSON object' }, 422)
    }
    const patch: Parameters<typeof runtime.brain.updateModelConfig>[0] = {}
    if ('thinking_effort' in body) {
      patch.thinking_effort =
        body['thinking_effort'] === null || body['thinking_effort'] === ''
          ? null
          : String(body['thinking_effort'])
    }
    if (Array.isArray(body['fallbacks'])) {
      patch.fallbacks = body['fallbacks'].map((f) => String(f)).filter(Boolean)
    }
    const pickSub = (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
      const rec = raw as Record<string, unknown>
      return {
        ...(rec['provider'] !== undefined
          ? { provider: rec['provider'] ? String(rec['provider']).trim() || null : null }
          : {}),
        ...(rec['model'] !== undefined
          ? { model: rec['model'] ? String(rec['model']).trim() || null : null }
          : {}),
        ...(typeof rec['thinking'] === 'boolean' || rec['thinking'] === null
          ? { thinking: rec['thinking'] }
          : {}),
        ...(rec['thinking_effort'] !== undefined
          ? {
              thinking_effort:
                rec['thinking_effort'] === null || rec['thinking_effort'] === ''
                  ? null
                  : String(rec['thinking_effort']),
            }
          : {}),
      }
    }
    const summaryPatch = pickSub(body['summary'])
    if (summaryPatch) patch.summary = summaryPatch
    const visionPatch = pickSub(body['vision'])
    if (visionPatch) patch.vision = visionPatch

    try {
      const snapshot = runtime.brain.updateModelConfig(patch)
      mkdirSync(path.dirname(path.resolve(config.llm.runtimeConfigFile)), { recursive: true })
      writeFileSync(
        config.llm.runtimeConfigFile,
        JSON.stringify(
          {
            provider: snapshot.provider,
            model: snapshot.model,
            thinking_effort: snapshot.thinking_effort,
            fallbacks: snapshot.fallbacks,
            summary: snapshot.summary,
            vision: snapshot.vision,
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
    }

    const rawMem0 = body['mem0']
    if (rawMem0 && typeof rawMem0 === 'object' && !Array.isArray(rawMem0)) {
      const mRec = rawMem0 as Record<string, unknown>
      const memChanges: Record<string, unknown> = {}
      if (mRec['provider'] !== undefined) {
        memChanges['mem0_llm_provider'] = mRec['provider'] ? String(mRec['provider']) : ''
      }
      if (mRec['model'] !== undefined) {
        memChanges['mem0_llm_model'] = mRec['model'] ? String(mRec['model']) : ''
      }
      if (typeof mRec['thinking'] === 'boolean') {
        memChanges['mem0_llm_thinking'] = mRec['thinking']
      }
      if (Object.keys(memChanges).length > 0) {
        try {
          await applyAdminConfigPatch(
            inheritedConfig,
            runtime,
            { changes: { memory: memChanges } },
            configPatchHooks(),
          )
        } catch (err) {
          const rejected = configErrorResponse(err)
          return c.json({ detail: rejected.detail }, rejected.status)
        }
      }
    }

    audit(c, 'model.runtime.update', 'model_config')
    return c.json(buildModelResponse())
  })

  app.get('/model/catalog', (c) => c.json(buildCatalogPayload()))

  app.post('/model/catalog/refresh', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { provider?: string } | null
    const filterProvider = body?.provider?.trim() || null
    const targets = filterProvider
      ? [filterProvider].filter((p) => runtime.brain.getProvider(p))
      : runtime.brain.listProviders()

    for (const name of targets) {
      const prov = runtime.brain.getProvider(name)
      if (!prov) continue
      const apiKey = prov.apiKey ?? ''
      const baseUrl = prov.baseUrl
      try {
        const detailed = await fetchProviderRemoteModelsDetailed({
          providerType: prov.type ?? name,
          apiKey,
          baseUrl,
        })
        prov.mergeRemoteModelCapabilities?.(detailed.capabilities)
        const models = detailed.models
        remoteCatalogCache.set(name, {
          models,
          fetchedAt: new Date().toISOString(),
          error: null,
        })
      } catch (err) {
        const prev = remoteCatalogCache.get(name)
        remoteCatalogCache.set(name, {
          models: prev?.models ?? [],
          fetchedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    audit(c, 'model.catalog.refresh', filterProvider ?? '*')
    return c.json(buildCatalogPayload(), 202)
  })

  app.post('/model/discover', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      provider_type?: string
      api_key?: string
      base_url?: string
    } | null
    const providerType = body?.provider_type?.trim() ?? ''
    if (!providerType) {
      return c.json({ detail: 'provider_type is required' }, 422)
    }
    const apiKey = body?.api_key?.trim() ?? ''
    const baseUrl = body?.base_url?.trim() || undefined
    let remoteModels: string[] = []
    let detectedCapabilities: Array<{
      model: string
      vision?: boolean
      video?: boolean
      tools?: boolean
    }> = []
    let remoteError: string | null = null
    try {
      const detailed = await fetchProviderRemoteModelsDetailed({
        providerType,
        apiKey,
        baseUrl,
      })
      remoteModels = detailed.models
      detectedCapabilities = detailed.capabilities
    } catch (err) {
      remoteError = err instanceof Error ? err.message : String(err)
    }
    const descriptor = listSupportedProviderTypes({ includeModels: true }).find(
      (item) => item.type === providerType,
    )
    const staticModels = descriptor?.models ?? []
    const fetchedAt = new Date().toISOString()
    return c.json({
      provider: '__model_discovery__',
      name: '__model_discovery__',
      provider_type: providerType,
      type: providerType,
      static_models: staticModels,
      remote_models: remoteModels,
      models: [...new Set([...remoteModels, ...staticModels])].sort(),
      detected_capabilities: detectedCapabilities,
      remote_fetched_at: fetchedAt,
      fetched_at: fetchedAt,
      error: remoteError,
      remote_error: remoteError,
    })
  })

  app.get('/model/providers', (c) =>
    c.json({ provider_types: listSupportedProviderTypes({ includeModels: true }) }),
  )

  app.post('/model/switch', async (c) => {
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    const body = (await c.req.json().catch(() => null)) as {
      provider?: string
      model_id?: string
    } | null
    if (rawSprite) {
      const id = spriteIdParam(rawSprite)
      if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
      if (!sprites) return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
      if (!body || typeof body !== 'object') {
        return c.json({ detail: 'Expected JSON object' }, 422)
      }
      try {
        const updated = sprites.updateModel(id, {
          provider: typeof body.provider === 'string' ? body.provider : '',
          model: typeof body.model_id === 'string' ? body.model_id : '',
        })
        const result = buildSpriteModelResponse(id)
        if (!result.ok) return c.json(result.body, 404)
        audit(c, 'sprite.model.switch', id, 'ok', `${updated.provider}/${updated.model}`)
        return c.json({
          ...result.body,
          active_changed: updated.activeChanged,
          status: 'switched',
          provider: updated.provider,
          model_id: updated.model,
        })
      } catch (err) {
        audit(c, 'sprite.model.switch', id, 'failed', err instanceof Error ? err.message : '')
        return c.json(spriteErrorBody(err), spriteErrorStatus(err))
      }
    }
    if (!body?.provider) return c.json({ detail: 'provider is required' }, 422)
    const prev = `${runtime.brain.currentProvider}/${runtime.brain.currentModel}`
    try {
      runtime.brain.switchModel(body.provider, body.model_id ?? '')
      runtime.state.current_provider = runtime.brain.currentProvider
      runtime.state.current_model = runtime.brain.currentModel
      const next = `${runtime.brain.currentProvider}/${runtime.brain.currentModel}`
      audit(c, 'model.switch', next)
      return c.json({
        ...buildModelResponse(),
        active_changed: prev !== next,
        status: 'switched',
        provider: runtime.brain.currentProvider,
        model_id: runtime.brain.currentModel,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'model.switch', body.provider, 'failed', msg)
      return c.json({ detail: msg }, 400)
    }
  })

  app.post('/restart', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { confirm_name?: unknown } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    audit(c, 'runtime.restart', 'coworker')
    const timer = setTimeout(() => {
      runtime.requestRestart()
    }, 250)
    timer.unref?.()
    return c.json({ accepted: true }, 202)
  })

  /**
   * Pause/resume persist `agent.paused` through the configuration service, so the
   * choice survives a restart, and then act on the live loop (Python
   * `admin/router.py` `pause` / `resume`).
   */
  app.post('/pause', async (c) => {
    if (!runtime.state.paused) {
      try {
        // Hot-applying `agent.paused` parks the loop and aborts in-flight model calls.
        await applyAdminConfigPatch(
          inheritedConfig,
          runtime,
          { changes: { agent: { paused: true } } },
          configPatchHooks(),
        )
      } catch (err) {
        const rejected = configErrorResponse(err)
        audit(c, 'runtime.pause', 'coworker', 'failed', String(rejected.detail))
        return c.json({ detail: rejected.detail }, rejected.status)
      }
    }
    audit(c, 'runtime.pause', 'coworker')
    return c.json({ paused: true })
  })

  app.post('/resume', async (c) => {
    // Whether the loop is parked in a rest that this call wakes.
    const resumed = runtime.state.is_running && runtime.state.is_sleeping
    if (runtime.state.paused) {
      try {
        await applyAdminConfigPatch(
          inheritedConfig,
          runtime,
          { changes: { agent: { paused: false } } },
          configPatchHooks(),
        )
      } catch (err) {
        const rejected = configErrorResponse(err)
        audit(c, 'runtime.resume', 'coworker', 'failed', String(rejected.detail))
        return c.json({ detail: rejected.detail }, rejected.status)
      }
    } else {
      // Nothing to persist; still wake an idle loop without adding a message.
      runtime.resume()
    }
    audit(c, 'runtime.resume', 'coworker', 'ok', `resumed=${resumed}`)
    return c.json({ resumed })
  })

  app.get('/memories', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const q = c.req.query('q')?.trim() ?? ''
    const category = c.req.query('category')?.trim() || undefined
    const includeArchived = c.req.query('include_archived') === 'true'
    const rawLimit = Number(c.req.query('limit') ?? (q ? '20' : '100'))
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20
    const items = q
      ? runtime.memory.supportsSearch
        ? await runtime.memory.search({
            query: q,
            category,
            top_k: limit,
            threshold: 0.05,
            include_archived: includeArchived,
            ...(subject.kind === 'sprite' ? { user_id: subject.memoryOwner } : {}),
          })
        : (
            await runtime.memory.list(subject.memoryOwner, Math.max(limit * 5, 500), {
              includeArchived,
            })
          )
            .filter((memory) => {
              if (category && memory.category !== category) return false
              const needle = q.toLowerCase()
              return (
                memory.content.toLowerCase().includes(needle) ||
                memory.category.toLowerCase().includes(needle) ||
                memory.tags.some((tag) => tag.toLowerCase().includes(needle))
              )
            })
            .slice(0, limit)
      : await runtime.memory.list(subject.memoryOwner, limit, { includeArchived })
    return c.json({ memories: items, items, total: items.length })
  })

  app.patch('/memories/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    const body = (await c.req.json().catch(() => null)) as {
      content?: string
      tags?: unknown
    } | null
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    if (!content) {
      return c.json({ detail: 'Memory content is required' }, 422)
    }
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Memory not found' }, 404)
      }
    }
    const tags = Array.isArray(body?.tags)
      ? [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))]
      : undefined
    const updated = await runtime.memory.update(id, content, { tags })
    if (!updated) {
      return c.json({ detail: 'Memory not found' }, 404)
    }
    audit(c, 'memory.update', id)
    return c.json({ updated: true, memory: updated })
  })

  app.delete('/memories/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    const hard = c.req.query('hard') === 'true'
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const ok = await runtime.memory.delete(id, { hard })
    if (ok) {
      audit(c, hard ? 'memory.delete' : 'memory.archive', id)
      return c.json({ deleted: true, archived: !hard })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.delete('/memory/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    const hard = c.req.query('hard') === 'true'
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const ok = await runtime.memory.delete(id, { hard })
    if (ok) {
      audit(c, hard ? 'memory.delete' : 'memory.archive', id)
      return c.json({ deleted: true, archived: !hard })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.post('/memories/:id/restore', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const restored = await runtime.memory.restore(id)
    if (!restored) return c.json({ detail: 'Not Found' }, 404)
    audit(c, 'memory.restore', id)
    return c.json({ restored: true, memory: restored })
  })

  app.post('/memory/:id/restore', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const restored = await runtime.memory.restore(id)
    if (!restored) return c.json({ detail: 'Not Found' }, 404)
    audit(c, 'memory.restore', id)
    return c.json({ restored: true, memory: restored })
  })

  app.post('/memory/pinned', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as {
      label?: string
      content?: string
    } | null
    const label = typeof body?.label === 'string' ? body.label.trim() : ''
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    if (!label || !content) {
      return c.json({ detail: 'label and content are required' }, 422)
    }
    const pinId = `admin-${randomBytes(6).toString('hex')}`
    subject.runtime.shortTerm.pin(pinId, label, content, { systemManaged: false })
    audit(c, 'memory.pin', pinId)
    return c.json({ pinned: true, pin_id: pinId }, 201)
  })

  app.delete('/memory/pinned/:pin_id', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const pinId = c.req.param('pin_id')
    if (!subject.runtime.shortTerm.unpin(pinId)) {
      return c.json({ detail: 'Pinned context not found' }, 404)
    }
    audit(c, 'memory.unpin', pinId)
    return c.json({ deleted: true })
  })

  app.post('/memory/compress', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as { confirm_name?: unknown } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    const targetRuntime = subject.runtime
    const startedAt = Date.now()
    const compressed = await targetRuntime.shortTerm.compressMessages(targetRuntime.brain, {
      keepTailCount: 0,
      trigger: 'admin',
    })
    if (compressed > 0) {
      const durationMs = Date.now() - startedAt
      targetRuntime.interactionLog?.logMemoryCompression({
        trigger: 'admin',
        mode: 'full',
        storage: targetRuntime.shortTerm.treeEnabled ? 'tree' : 'legacy',
        messages_compressed: compressed,
        duration_ms: durationMs,
      })
      targetRuntime.usageStats?.recordCompression({
        trigger: 'admin',
        messagesCompressed: compressed,
        durationMs,
      })
    }
    audit(c, 'memory.compress', subject.spriteId ?? 'short_term', 'ok', `compressed=${compressed}`)
    return c.json({ messages_compressed: compressed, memories_saved: 0 })
  })

  app.post('/memory/backfill', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const targetRuntime = subject.runtime
    const rawMax = Number(c.req.query('max_leaves') ?? config.memory.treeBackfillMaxLeaves ?? 64)
    const maxLeaves = Number.isFinite(rawMax) ? Math.max(1, Math.min(512, Math.trunc(rawMax))) : 64
    if (targetRuntime.shortTerm.backfillProgress.running) {
      return c.json({ detail: tr('api.admin.backfill_running') }, 409)
    }
    targetRuntime.shortTerm.backfillProgress = { running: true, done: 0, total: 0 }
    void targetRuntime.shortTerm
      .backfillTreeOnline(
        targetRuntime.brain,
        subject.interactionLogStore,
        maxLeaves,
        config.memory.treeBackfillConcurrency,
      )
      .catch((err) => {
        log.error('Memory backfill failed:', err)
        targetRuntime.shortTerm.backfillProgress.running = false
      })
    audit(c, 'memory.backfill', subject.spriteId ?? 'memory_tree', 'ok', `max_leaves=${maxLeaves}`)
    return c.json({ started: true }, 202)
  })

  const memoryMigrationStartFailure = (
    reason: MemoryMigrationStartReason,
    detail?: string,
  ): { status: 400 | 409; body: { detail: string } } => {
    if (reason === 'running') {
      return { status: 409, body: { detail: tr('api.admin.memory_migration_running') } }
    }
    if (reason === 'unavailable') {
      return { status: 400, body: { detail: tr('api.admin.memory_migration_unavailable') } }
    }
    if (reason === 'invalid_target') {
      return {
        status: 400,
        body: {
          detail: tr('api.admin.memory_migration_invalid_target', {
            detail: detail ?? '',
          }),
        },
      }
    }
    return { status: 400, body: { detail: tr('api.admin.memory_migration_unsupported') } }
  }

  app.get('/memory/migration', async (c) => {
    const probe = c.req.query('probe') === '1' || c.req.query('probe') === 'true'
    const status = await memoryMigration().inspect({ probe })
    return c.json(serializeMemoryMigrationSnapshot(status))
  })

  app.post('/memory/migration/start', async (c) => {
    const migration = memoryMigration()
    if (migration.running) {
      return c.json({ detail: tr('api.admin.memory_migration_running') }, 409)
    }
    const rawBody = (await c.req.json().catch(() => null)) as unknown
    if (rawBody !== null && rawBody !== undefined && !isRecord(rawBody)) {
      const failure = memoryMigrationStartFailure('invalid_target', 'body')
      return c.json(failure.body, failure.status)
    }
    const body = isRecord(rawBody) ? rawBody : {}
    const rawTarget = body['target_backend']
    if (rawTarget !== undefined && rawTarget !== 'file' && rawTarget !== 'mem0') {
      const failure = memoryMigrationStartFailure(
        'invalid_target',
        `target_backend=${String(rawTarget)}`,
      )
      return c.json(failure.body, failure.status)
    }
    let embedder: MemoryMigrationTargetRequest['embedder']
    const rawEmbedder = body['embedder']
    if (rawEmbedder !== undefined && rawEmbedder !== null) {
      if (!isRecord(rawEmbedder)) {
        const failure = memoryMigrationStartFailure('invalid_target', 'embedder')
        return c.json(failure.body, failure.status)
      }
      const kind = rawEmbedder['kind']
      if (kind !== undefined && kind !== 'local' && kind !== 'openai_compat' && kind !== 'noop') {
        const failure = memoryMigrationStartFailure(
          'invalid_target',
          `embedder.kind=${String(kind)}`,
        )
        return c.json(failure.body, failure.status)
      }
      for (const field of ['model', 'base_url', 'api_key'] as const) {
        const value = rawEmbedder[field]
        if (value !== undefined && typeof value !== 'string') {
          const failure = memoryMigrationStartFailure('invalid_target', `embedder.${field}`)
          return c.json(failure.body, failure.status)
        }
      }
      embedder = {
        ...(kind !== undefined
          ? { kind: kind as NonNullable<MemoryMigrationTargetRequest['embedder']>['kind'] }
          : {}),
        ...(typeof rawEmbedder['model'] === 'string' ? { model: rawEmbedder['model'] } : {}),
        ...(typeof rawEmbedder['base_url'] === 'string'
          ? { baseUrl: rawEmbedder['base_url'] }
          : {}),
        ...(typeof rawEmbedder['api_key'] === 'string' ? { apiKey: rawEmbedder['api_key'] } : {}),
      }
    }
    const request: MemoryMigrationTargetRequest = {
      ...(typeof rawTarget === 'string'
        ? { targetBackend: rawTarget as MemoryMigrationTargetRequest['targetBackend'] }
        : {}),
      ...(embedder ? { embedder } : {}),
    }
    const result = migration.start(request)
    if (!result.started) {
      const failure = memoryMigrationStartFailure(result.reason ?? 'unsupported', result.detail)
      return c.json(failure.body, failure.status)
    }
    audit(c, 'memory.migration.start', result.job.targetBackend ?? runtime.memory.storeName)
    return c.json(
      {
        started: true,
        job: serializeMemoryMigrationProgress(result.job),
      },
      202,
    )
  })

  app.post('/memory/migration/cancel', (c) => {
    const migration = memoryMigration()
    if (!migration.cancel()) {
      return c.json({ detail: tr('api.admin.memory_migration_not_running') }, 409)
    }
    audit(c, 'memory.migration.cancel', runtime.memory.storeName)
    return c.json({
      cancelled: true,
      job: serializeMemoryMigrationProgress(migration.job),
    })
  })

  app.post('/memory/migration/backups/cleanup', async (c) => {
    const migration = memoryMigration()
    const body = (await c.req.json().catch(() => null)) as {
      confirm_name?: unknown
      names?: unknown
      include_staging_leftovers?: unknown
    } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    if (migration.running || migration.job.state === 'running') {
      return c.json({ detail: tr('api.admin.memory_migration_cleanup_while_running') }, 409)
    }
    const names = Array.isArray(body?.names)
      ? body.names
          .filter((name): name is string => typeof name === 'string')
          .map((name) => name.trim())
          .filter(Boolean)
      : undefined
    const includeStagingLeftovers = body?.include_staging_leftovers === true
    const result = await migration.cleanupBackups({
      ...(names ? { names } : {}),
      includeStagingLeftovers,
    })
    if (result.refused) {
      return c.json({ detail: tr('api.admin.memory_migration_cleanup_while_running') }, 409)
    }
    audit(
      c,
      'memory.migration.cleanup_backups',
      runtime.memory.storeName,
      'ok',
      `deleted=${result.deleted.length},failed=${result.failed.length}`,
    )
    return c.json({ deleted: result.deleted, failed: result.failed })
  })

  app.get('/memory/short-term', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    return withSubjectShortTerm(subject, (shortTerm) => {
      const rawMsgs = shortTerm?.all() ?? []
      const formattedMsgs = shortTerm
        ? formatShortTermMessages({ shortTerm }, subject.spriteId ?? undefined)
        : []
      const capacity = shortTerm?.maxTokens ?? config.memory.shortTermMaxTokens
      const primaryTokens = rawMsgs.reduce((sum, m) => sum + estimateMessageTokens(m), 0)
      const treeNodes = shortTerm?.listTreeNodes() ?? []
      const pinnedItems = shortTerm?.listPinned() ?? []
      const treeTokens = treeNodes.reduce((sum, n) => sum + n.token_estimate, 0)
      const estimatedTokens = primaryTokens + treeTokens
      let latestInputTokens = 0
      let latestMeasuredAt: string | null = null
      for (let i = rawMsgs.length - 1; i >= 0; i -= 1) {
        const m = rawMsgs[i]
        const inp = m?.usage?.['input_tokens'] ?? 0
        if (inp > 0) {
          latestInputTokens = inp
          latestMeasuredAt = m?.timestamp ?? null
          break
        }
      }
      const tokens = latestInputTokens > 0 ? latestInputTokens : estimatedTokens
      const provider = subject.runtime?.state.current_provider ?? subject.manifest?.provider ?? ''
      const model = subject.runtime?.state.current_model ?? subject.manifest?.model ?? ''
      return c.json({
        token_watermark: {
          tokens,
          capacity,
          ratio: capacity > 0 ? tokens / capacity : 0,
          source: latestInputTokens > 0 ? 'provider' : 'estimated',
          measured_at: latestMeasuredAt,
          provider,
          model,
          estimated_short_term_tokens: estimatedTokens,
        },
        stats: {
          message_count: rawMsgs.length,
          tree_node_count: treeNodes.length,
          tree_tokens: treeTokens,
          pinned_count: pinnedItems.length,
          thread_count: 0,
          tree_enabled: shortTerm?.treeEnabled ?? config.memory.treeEnabled,
          compressing: shortTerm?.compressionInProgress ?? false,
        },
        messages: formattedMsgs,
        tree: { nodes: treeNodes },
        pinned_items: pinnedItems,
        context_budget: shortTerm?.contextBudget ?? null,
        backfill: shortTerm
          ? { ...shortTerm.backfillProgress }
          : { running: false, done: 0, total: 0 },
        active_model: { provider, model },
        archived: subject.archived,
      })
    })
  })

  app.get('/memory/short-term/messages', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    return withSubjectShortTerm(subject, (shortTerm) => {
      const msgs = shortTerm
        ? formatShortTermMessages({ shortTerm }, subject.spriteId ?? undefined)
        : []
      return c.json({ messages: msgs, total: msgs.length })
    })
  })

  app.get('/memory/short-term/messages/:message_index/content/:block_index', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const missing = tr('api.admin.image_preview_missing')
    const rawMsgIdx = c.req.param('message_index')
    const rawBlockIdx = c.req.param('block_index')
    if (!/^\d+$/.test(rawMsgIdx) || !/^\d+$/.test(rawBlockIdx)) {
      return c.json({ detail: missing }, 404)
    }
    const msgIdx = Number.parseInt(rawMsgIdx, 10)
    const blockIdx = Number.parseInt(rawBlockIdx, 10)
    return withSubjectShortTerm(subject, (shortTerm) => {
      const msgs = shortTerm?.all() ?? []
      if (msgIdx < 0 || msgIdx >= msgs.length) {
        return c.json({ detail: missing }, 404)
      }
      const content = msgs[msgIdx]?.content
      if (!Array.isArray(content) || blockIdx < 0 || blockIdx >= content.length) {
        return c.json({ detail: missing }, 404)
      }
      const block = content[blockIdx]
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        return c.json({ detail: missing }, 404)
      }
      const rec = block as Record<string, unknown>
      if (rec['type'] !== 'image') {
        return c.json({ detail: missing }, 404)
      }
      const source = rec['source']
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return c.json({ detail: missing }, 404)
      }
      const srcRec = source as Record<string, unknown>
      const mediaType = String(srcRec['media_type'] ?? '')
      const encoded = srcRec['data']
      if (
        srcRec['type'] !== 'base64' ||
        !ADMIN_PREVIEW_IMAGE_TYPES.has(mediaType) ||
        typeof encoded !== 'string' ||
        !encoded.trim() ||
        !/^[A-Za-z0-9+/=\s]+$/.test(encoded)
      ) {
        return c.json({ detail: missing }, 404)
      }
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.byteLength === 0) {
        return c.json({ detail: missing }, 404)
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'content-type': mediaType,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    })
  })

  app.get('/alarms', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const rawStatus = c.req.query('status')
    let status: 'active' | 'paused' | 'all' | undefined
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus !== 'active' && rawStatus !== 'paused' && rawStatus !== 'all') {
        return c.json({ detail: `Invalid status filter: ${rawStatus}` }, 422)
      }
      status = rawStatus
    }
    const rawKind = c.req.query('kind')
    let kind: TriggerKind | undefined
    if (rawKind !== undefined && rawKind !== '') {
      const parsedKind = TriggerKindSchema.safeParse(rawKind)
      if (!parsedKind.success) {
        return c.json({ detail: `Unsupported trigger kind: ${rawKind}` }, 422)
      }
      kind = parsedKind.data
    }
    return c.json({
      alarms: readSubjectAlarms(resolved.subject, { status, kind }).map(redactTriggerRecordForRead),
      archived: resolved.subject.archived,
    })
  })

  app.post('/alarms', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: 'Expected a JSON object body' }, 422)
    }
    const message = typeof body['message'] === 'string' ? body['message'].trim() : ''
    if (!message) {
      return c.json({ detail: 'message is required' }, 422)
    }
    const requestedId = typeof body['alarm_id'] === 'string' ? body['alarm_id'].trim() : ''
    const tags = Array.isArray(body['tags'])
      ? body['tags'].filter((tag): tag is string => typeof tag === 'string')
      : undefined

    const rawTrigger = body['trigger']
    if (rawTrigger !== undefined && rawTrigger !== null) {
      try {
        validateRawTriggerEnums(rawTrigger)
      } catch (err) {
        if (err instanceof TriggerValidationError) {
          return c.json({ detail: err.message }, 422)
        }
        throw err
      }
      const parsedTrigger = TriggerSpecInputSchema.safeParse(rawTrigger)
      if (!parsedTrigger.success) {
        return c.json(
          { detail: 'Invalid trigger payload', issues: parsedTrigger.error.issues },
          422,
        )
      }
      const { trigger, webhookToken } = prepareTriggerForCreate(parsedTrigger.data)
      try {
        assertTriggerKindEnabled(trigger.kind, subjectTriggerConfig(subject))
      } catch (err) {
        if (err instanceof TriggerValidationError) {
          return c.json({ detail: err.message }, 422)
        }
        throw err
      }
      const supported = supportedTriggerKinds(subject)
      if (!supported.includes(trigger.kind)) {
        return c.json(
          {
            detail: `Unsupported trigger kind: ${trigger.kind}`,
            supported_kinds: supported,
          },
          422,
        )
      }
      let policy: TriggerPolicyInput | undefined
      if (body['policy'] !== undefined && body['policy'] !== null) {
        const parsedPolicy = TriggerPolicyInputSchema.safeParse(body['policy'])
        if (!parsedPolicy.success) {
          return c.json(
            { detail: 'Invalid trigger policy', issues: parsedPolicy.error.issues },
            422,
          )
        }
        const expiresAt = parsedPolicy.data.expires_at
        if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
          const expiresMs = Date.parse(expiresAt)
          if (!Number.isFinite(expiresMs)) {
            return c.json({ detail: 'policy.expires_at must be an ISO timestamp' }, 422)
          }
          if (expiresMs <= Date.now()) {
            return c.json({ detail: 'policy.expires_at is already in the past' }, 422)
          }
        }
        policy = parsedPolicy.data
      }
      try {
        const watchOptions = subjectWatchOptions(subject)
        validateTriggerSpecForCreate(trigger, new Date(), watchOptions)
        const record = subject.alarms.upsert({
          id: requestedId || null,
          message,
          trigger,
          policy,
          tags,
          workspaceRoot: watchOptions.workspaceRoot,
          blockedPaths: watchOptions.blockedPaths,
        })
        audit(c, 'alarm.create', record.id)
        return c.json({
          id: record.id,
          alarm: redactTriggerRecordForRead(record),
          ...(webhookToken
            ? {
                webhook_token: webhookToken,
                webhook_url: webhookTriggerUrl(webhookToken),
              }
            : {}),
        })
      } catch (err) {
        if (err instanceof TriggerValidationError) {
          return c.json({ detail: err.message }, 422)
        }
        if (err instanceof TriggerLimitError) {
          return c.json({ detail: `Too many active triggers (limit ${err.max})` }, 422)
        }
        throw err
      }
    }

    const rawTime = String(body['trigger_at'] ?? body['fire_at'] ?? '').trim()
    if (!rawTime) {
      return c.json({ detail: 'trigger_at and message are required' }, 422)
    }
    const fireAt = new Date(rawTime)
    if (Number.isNaN(fireAt.getTime())) {
      return c.json({ detail: 'Invalid trigger_at timestamp' }, 422)
    }
    const repeatSeconds =
      typeof body['repeat_seconds'] === 'number' && Number.isFinite(body['repeat_seconds'])
        ? Math.trunc(body['repeat_seconds'])
        : null
    const record = subject.alarms.set(fireAt, message, repeatSeconds, requestedId || null)
    audit(c, 'alarm.create', record.id)
    // The legacy projection has no trigger spec and therefore no headers.
    return c.json({ id: record.id, alarm: record })
  })

  app.patch('/alarms/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as unknown
    const parsed = AlarmPatchPayloadSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ detail: 'Invalid alarm payload', issues: parsed.error.issues }, 422)
    }
    const id = c.req.param('id')
    if (!subject.alarms.get(id)) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    const expiresAt = parsed.data.policy?.expires_at
    if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
      const expiresMs = Date.parse(expiresAt)
      if (!Number.isFinite(expiresMs)) {
        return c.json({ detail: 'policy.expires_at must be an ISO timestamp' }, 422)
      }
      if (expiresMs <= Date.now()) {
        return c.json({ detail: 'policy.expires_at is already in the past' }, 422)
      }
    }
    const updated = subject.alarms.update(id, parsed.data)
    if (!updated) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    audit(c, 'alarm.update', id)
    return c.json({ id, alarm: redactTriggerRecordForRead(updated) })
  })

  app.post('/alarms/:id/test', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const id = c.req.param('id')
    const record = subject.alarms.get(id)
    if (!record) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    const engine = triggerEngineFor(subject)
    if (!engine || !engine.triggerTest(id)) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    audit(c, 'alarm.test', id)
    return c.json({ id, tested: true, alarm: redactTriggerRecordForRead(record) })
  })

  app.delete('/alarms/:id', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const id = c.req.param('id')
    const ok = subject.alarms.cancel(id)
    if (ok) {
      audit(c, 'alarm.delete', id)
      return c.json({ deleted: true, cancelled: true })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.get('/tasks', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    return c.json({
      tasks: readSubjectTasks(resolved.subject),
      archived: resolved.subject.archived,
    })
  })

  app.post('/tasks', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (subject.kind === 'sprite' && !subject.tasks) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    if (!subject.tasks) return c.json({ detail: 'Task store not configured' }, 503)
    const body = (await c.req.json().catch(() => null)) as {
      description?: string
      details?: string
    } | null
    const desc = typeof body?.description === 'string' ? body.description.trim() : ''
    if (!desc) return c.json({ detail: 'description is required' }, 422)
    const task = subject.tasks.create(desc, typeof body?.details === 'string' ? body.details : '')
    audit(c, 'task.create', task.id)
    return c.json(task)
  })

  app.patch('/tasks/:task_id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (subject.kind === 'sprite' && !subject.tasks) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    if (!subject.tasks) return c.json({ detail: 'Task store not configured' }, 503)
    const taskId = c.req.param('task_id')
    const body = (await c.req.json().catch(() => null)) as {
      description?: string
      details?: string
      status?: 'pending' | 'in_progress' | 'completed' | 'cancelled'
    } | null
    const updated = subject.tasks.update(taskId, {
      ...(typeof body?.description === 'string' ? { description: body.description } : {}),
      ...(typeof body?.details === 'string' ? { details: body.details } : {}),
      ...(body?.status ? { status: body.status } : {}),
    })
    if (!updated) return c.json({ detail: 'Task not found' }, 404)
    audit(c, 'task.update', taskId)
    return c.json(updated)
  })

  app.delete('/tasks/:task_id', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (subject.kind === 'sprite' && !subject.tasks) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    if (!subject.tasks) return c.json({ detail: 'Task store not configured' }, 503)
    const taskId = c.req.param('task_id')
    if (!subject.tasks.delete(taskId)) {
      return c.json({ detail: 'Task not found' }, 404)
    }
    audit(c, 'task.delete', taskId)
    return c.json({ deleted: true })
  })

  app.get('/bubbles', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawLimit = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50
    const rawOffset = Number(c.req.query('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const targetBubbleId = c.req.query('bubble_id')
    if (targetBubbleId !== undefined && !SAFE_BUBBLE_ID.test(targetBubbleId)) {
      return c.json({ detail: 'Bubble record not found' }, 404)
    }

    const normalLogDir = path.join(subject.logsDir, 'bubbles')
    const subconsciousLogDir = path.join(subject.logsDir, 'subconscious', 'bubbles')
    const normalSummaries = completedBubbleSummaries(normalLogDir)
    const subconsciousSummaries = completedBubbleSummaries(subconsciousLogDir)

    const subconsciousIds = new Set<string>(subconsciousSummaries.map((s) => s.id))
    for (const bid of Object.values(subject.subconscious?.getActiveByMode() ?? {})) {
      if (bid) subconsciousIds.add(bid)
    }

    const byId = new Map<string, Record<string, unknown>>()
    for (const b of subject.bubbles?.store.listAll() ?? []) {
      if (subconsciousIds.has(b.id) || b.mode) continue
      byId.set(b.id, bubbleToDict(b))
    }
    for (const b of subject.bubbles?.list() ?? []) {
      if (subconsciousIds.has(b.id) || byId.has(b.id)) continue
      byId.set(b.id, {
        ...b,
        provider: '',
        model: '',
        cycles_used: 0,
        max_cycles: 0,
        participant_id: '',
        conversation_id: '',
        handoff_transparency: false,
        resume_count: 0,
        palaces: [],
        context_mode: 'full',
        context_files: [],
        output_schema: null,
        artifacts: [],
        elapsed_seconds: 0,
        token_usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
        activity: 'idle',
        last_activity: 'idle',
      })
    }
    for (const summary of normalSummaries) {
      if (!byId.has(summary.id)) {
        byId.set(summary.id, { ...summary })
      }
    }

    let items = [...byId.values()].sort((a, b) => {
      // Running and waiting bubbles first, then bubbles a restart left
      // interrupted; all need the operator's attention before finished history.
      const rank = (status: unknown): number =>
        status === 'running' || status === 'waiting' ? 2 : status === 'interrupted' ? 1 : 0
      const aRun = rank(a['status'])
      const bRun = rank(b['status'])
      if (bRun !== aRun) return bRun - aRun
      return String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? ''))
    })
    if (targetBubbleId !== undefined) {
      items = items.filter((item) => String(item['id'] ?? '') === targetBubbleId)
    }
    return c.json({
      bubbles: items.slice(offset, offset + limit),
      total: items.length,
      has_more: offset + limit < items.length,
    })
  })

  /**
   * Live bubble lifecycle stream for the administration console. It starts with
   * a snapshot of currently active bubbles so a client that connects mid-run
   * does not miss them, then forwards matching `BubbleStore` events. Heartbeat
   * comments keep intermediaries from closing an idle stream.
   */
  app.get('/bubbles/events', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawScope = (c.req.query('scope') ?? 'all').trim().toLowerCase()
    if (rawScope !== 'all' && rawScope !== 'bubbles' && rawScope !== 'subconscious') {
      return c.json({ detail: tr('api.admin.bubble_events_invalid_scope') }, 400)
    }
    const rawBubbleId = c.req.query('bubble_id')
    const bubbleId = rawBubbleId?.trim() ?? ''
    if (rawBubbleId !== undefined && !SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json({ detail: tr('api.admin.bubble_events_invalid_bubble_id') }, 400)
    }

    const scopeMatches = (scope: string): boolean => rawScope === 'all' || rawScope === scope
    const idMatches = (bubble: Record<string, unknown>): boolean => {
      if (!bubbleId) return true
      const id = String(bubble['id'] ?? '')
      const mode = String(bubble['mode'] ?? '').trim()
      // The subconscious console addresses a record by its `<id>_<mode>` log id.
      return id === bubbleId || (mode ? `${id}_${mode}` === bubbleId : false)
    }
    const targetStore = subject.bubbles?.store ?? null
    const snapshotBubbles = (targetStore?.listActive() ?? [])
      .filter((bubble) => bubble.status === 'running' || bubble.status === 'waiting')
      .filter((bubble) => scopeMatches(bubble.mode ? 'subconscious' : 'bubbles'))
      .map((bubble) => bubbleToDict(bubble))
      .filter(idMatches)

    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null
        let unsubscribe = () => {}

        const safeEnqueue = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            cleanup()
          }
        }

        cleanup = () => {
          if (closed) return
          closed = true
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer)
            keepaliveTimer = null
          }
          unsubscribe()
          c.req.raw.signal?.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }

        if (targetStore) {
          unsubscribe = targetStore.subscribe((event) => {
            if (!scopeMatches(event.scope) || !idMatches(event.bubble)) return
            safeEnqueue(`event: bubble\ndata: ${JSON.stringify(event)}\n\n`)
          })
        }
        c.req.raw.signal?.addEventListener('abort', cleanup, { once: true })

        safeEnqueue(`event: snapshot\ndata: ${JSON.stringify({ bubbles: snapshotBubbles })}\n\n`)
        keepaliveTimer = setInterval(() => {
          safeEnqueue(': keepalive\n\n')
        }, 15_000)
        keepaliveTimer.unref?.()
      },
      cancel() {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })

  app.get('/bubbles/:bubble_id/history', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const bubbleId = c.req.param('bubble_id')
    if (!SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json({ detail: 'Bubble record not found' }, 404)
    }
    const logPath = path.join(subject.logsDir, 'bubbles', `${bubbleId}.jsonl`)
    if (existsSync(logPath)) {
      return c.json({ bubble_id: bubbleId, events: readBubbleLog(logPath) })
    }
    const live = subject.bubbles?.store.get(bubbleId)
    if (live) {
      return c.json({ bubble_id: bubbleId, events: [bubbleToSnapshotEvent(live)] })
    }
    return c.json({ detail: 'Bubble record not found' }, 404)
  })

  app.post('/bubbles/:bubble_id/cancel', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.bubbles) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const bubbleId = c.req.param('bubble_id')
    // Python `cancel_bubble`: 404 for an unknown record, 409 once it has finished.
    const bubble = SAFE_BUBBLE_ID.test(bubbleId) ? subject.bubbles.store.get(bubbleId) : undefined
    if (!bubble) {
      return c.json({ detail: tr('api.admin.bubble_missing') }, 404)
    }
    if (bubble.isTerminal()) {
      return c.json({ detail: tr('api.admin.bubble_finished') }, 409)
    }
    subject.bubbles.cancel(bubbleId)
    audit(c, 'bubble.cancel', bubbleId)
    return c.json(bubbleToDict(bubble))
  })

  app.post('/bubbles/:bubble_id/promote', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    if (!resolved.subject.bubbles) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const bubbleId = c.req.param('bubble_id')
    if (!SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const palaces = adminStringList(body['palaces'])
    if (palaces === null) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const { bubble, handle } = await promoteBubbleToSprite({
        manager: sprites,
        bubbles: resolved.subject.bubbles.store,
        bubbleId,
        name: adminText(body['name']),
        nameMeaning: adminText(body['name_meaning']),
        role: adminText(body['role']),
        systemPromptOverlay: adminText(body['system_prompt_overlay']),
        promptTemplate: adminText(body['prompt_template']),
        spriteId: adminText(body['sprite_id']),
        provider: adminText(body['provider']),
        model: adminText(body['model']),
        thinkingEffort: adminText(body['thinking_effort']) || null,
        palaces,
        workspacePath: adminText(body['workspace_path']),
        transferParticipant: body['transfer_participant'] === true,
        transferWorkspace: body['transfer_workspace'] !== false,
      })
      audit(c, 'sprite.promote', handle.manifest.id, 'ok', `bubble=${bubble.id}`)
      return c.json({
        sprite: spriteListItem(handle.manifest),
        bubble: bubbleToDict(bubble),
      })
    } catch (err) {
      if (err instanceof SpritePromotionError) {
        const status = err.code === 'not_found' ? 404 : err.code === 'conflict' ? 409 : 400
        return c.json(spriteErrorBody(err.cause ?? err), status)
      }
      return c.json(spriteErrorBody(err), 400)
    }
  })

  app.get('/sprites', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    return c.json({ sprites: sprites.list().map((manifest) => spriteListItem(manifest)) })
  })

  app.post('/sprites', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const name = adminText(body['name'])
    if (!name) return c.json({ detail: tr('sprite.name_required') }, 400)
    const role = adminText(body['role'])
    if (!role) return c.json({ detail: tr('sprite.role_required') }, 400)
    const spriteId = adminText(body['sprite_id'])
    if (spriteId && !isValidSpriteId(spriteId)) {
      return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    }
    const palaces = adminStringList(body['palaces'])
    const authorized = adminStringList(body['authorized_participants'])
    if (palaces === null || authorized === null) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    for (const participant of authorized) {
      if (isHostControlParticipant(participant)) {
        return c.json(spriteFail('api.admin.sprite_authorize_control', { participant }), 400)
      }
    }
    if (spriteId && sprites.getManifest(spriteId)) {
      return c.json(spriteFail('api.admin.sprite_exists'), 409)
    }
    const activeCount = sprites.list().filter((manifest) => manifest.status !== 'archived').length
    if (activeCount >= sprites.maxActiveSprites) {
      return c.json(spriteFail('api.admin.sprite_capacity'), 409)
    }
    const thinkingEffort = adminText(body['thinking_effort'])
    try {
      const handle = sprites.create({
        id: spriteId || undefined,
        name,
        nameMeaning: adminText(body['name_meaning']) || undefined,
        role,
        systemPromptOverlay: adminText(body['system_prompt_overlay']) || undefined,
        promptTemplate: adminText(body['prompt_template']) || undefined,
        provider: adminText(body['provider']) || undefined,
        model: adminText(body['model']) || undefined,
        thinkingEffort: thinkingEffort || null,
        palaces,
        workspacePath: adminText(body['workspace_path']) || undefined,
        authorizedParticipants: authorized,
      })
      audit(c, 'sprite.create', handle.manifest.id)
      return c.json({ sprite: spriteListItem(handle.manifest) }, 201)
    } catch (err) {
      return c.json(spriteErrorBody(err), spriteErrorStatus(err))
    }
  })

  app.get('/sprites/:sprite_id', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    return c.json({ sprite: spriteDetailItem(manifest) })
  })

  /** Changes the name, what it means, the role, and the prompt texts of a sprite. */
  app.patch('/sprites/:sprite_id', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const has = (key: string): boolean => typeof body[key] === 'string'
    try {
      const updated = sprites.update(id, {
        ...(has('name') ? { name: adminText(body['name']) } : {}),
        ...(has('name_meaning') ? { nameMeaning: adminText(body['name_meaning']) } : {}),
        ...(has('role') ? { role: adminText(body['role']) } : {}),
        ...(has('system_prompt_overlay')
          ? { systemPromptOverlay: String(body['system_prompt_overlay']) }
          : {}),
        ...(has('prompt_template') ? { promptTemplate: String(body['prompt_template']) } : {}),
        ...(has('provider') ? { provider: adminText(body['provider']) } : {}),
        ...(has('model') ? { model: adminText(body['model']) } : {}),
        ...(body['thinking_effort'] !== undefined
          ? {
              thinkingEffort:
                body['thinking_effort'] === null
                  ? null
                  : adminText(body['thinking_effort']) || null,
            }
          : {}),
      })
      audit(c, 'sprite.update', id)
      return c.json({ sprite: spriteListItem(updated) })
    } catch (err) {
      const status =
        err instanceof Error && err.message === tr('sprite.not_found', { id }) ? 404 : undefined
      return c.json(spriteErrorBody(err), status ?? spriteErrorStatus(err))
    }
  })

  /** The sprite's prompt: its template, the rendered result, and per-section previews. */
  app.get('/sprites/:sprite_id/system-prompt', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    const liveBuilder = sprites.get(id)?.runtime.systemPromptBuilder ?? null
    const preview = sprites.previewPrompt(id)
    const content = liveBuilder ? liveBuilder.build() : ''
    const rendered = preview?.content ?? content
    const sections = preview?.sections ?? []
    return c.json({
      template: manifest.prompt_template,
      rendered,
      sections,
      content,
      characters: content.length,
      lines: content ? content.split(/\r?\n/).length : 0,
      active_template:
        liveBuilder instanceof SpriteSystemPromptBuilder
          ? liveBuilder.activeTemplate
          : preview?.activeTemplate || DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
      desired_template: manifest.prompt_template || DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
      default_template: DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
      variables: [...SPRITE_SYSTEM_PROMPT_VARIABLES],
      content_variables: SPRITE_SYSTEM_PROMPT_VARIABLES.map((name) => `${name}_CONTENT`),
      mandatory_variables: [...SPRITE_MANDATORY_PROMPT_VARIABLES],
      section_previews: sections,
      custom: manifest.prompt_template.trim() !== '',
      // A sprite's prompt is rebuilt on its next turn, never at a restart.
      prompt_pending_restart: false,
    })
  })

  /** Replaces the sprite's prompt template; an empty body field returns the default layout. */
  app.put('/sprites/:sprite_id/system-prompt', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    if (typeof body['template'] !== 'string') {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const updated = sprites.update(id, { promptTemplate: body['template'] })
      audit(c, 'sprite.system_prompt', id)
      return c.json({ template: updated.prompt_template, manifest: updated })
    } catch (err) {
      const status =
        err instanceof Error && err.message === tr('sprite.not_found', { id }) ? 404 : undefined
      return c.json(spriteErrorBody(err), status ?? spriteErrorStatus(err))
    }
  })

  const spriteIdentityView = (manifest: SpriteManifest): Record<string, unknown> => {
    const spriteDir = spriteIdentityDir(config.dataDir, manifest.id)
    const currentLocation = readIdentityField(spriteDir, 'current_location')
    const personality = readIdentityField(spriteDir, 'personality')
    return {
      name: manifest.name,
      name_meaning: manifest.name_meaning,
      role: manifest.role,
      system_prompt_overlay: manifest.system_prompt_overlay,
      location: currentLocation,
      current_location: currentLocation,
      personality,
      content: personality,
      persona: personality,
    }
  }

  app.get('/sprites/:sprite_id/identity', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    return c.json(spriteIdentityView(manifest))
  })

  /** Name, role, overlay, and legacy identity fields; the prompt is rebuilt at once. */
  app.put('/sprites/:sprite_id/identity', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    try {
      const has = (key: string): boolean => typeof body[key] === 'string'
      const updated = sprites.update(id, {
        ...(has('name') ? { name: adminText(body['name']) } : {}),
        ...(has('name_meaning') ? { nameMeaning: adminText(body['name_meaning']) } : {}),
        ...(has('role') ? { role: adminText(body['role']) } : {}),
        ...(has('system_prompt_overlay')
          ? { systemPromptOverlay: String(body['system_prompt_overlay']) }
          : {}),
      })
      const personality =
        [body['personality'], body['content'], body['persona']].find(
          (value) => typeof value === 'string',
        ) ?? (has('current_location') || has('location') ? undefined : null)
      if (typeof personality === 'string' || has('current_location') || has('location')) {
        const patch: { personality?: string; current_location?: string } = {}
        if (typeof personality === 'string') patch.personality = personality
        const location =
          typeof body['current_location'] === 'string' ? body['current_location'] : body['location']
        if (typeof location === 'string') patch.current_location = location
        new Identity(spriteIdentityDir(config.dataDir, id)).update(patch)
        sprites.get(id)?.runtime.systemPromptBuilder?.refresh()
      }
      audit(c, 'sprite.identity', id)
      return c.json(spriteIdentityView(updated))
    } catch (err) {
      const status =
        err instanceof Error && err.message === tr('sprite.not_found', { id }) ? 404 : undefined
      return c.json(spriteErrorBody(err), status ?? spriteErrorStatus(err))
    }
  })

  /** A conversation the caretaker hands to a sprite, or takes back from one. */
  const spriteConversationRequest = async (
    c: { req: { param: (name: string) => string | undefined; json: () => Promise<unknown> } },
    respond: (body: Record<string, unknown>, status: 400) => Response,
  ): Promise<
    | {
        id: string
        participant: string
        conversation: string | null
        note: string
      }
    | Response
  > => {
    const id = spriteIdParam(c.req.param('sprite_id') ?? '')
    if (!id) {
      return respond(spriteFail('api.admin.sprite_invalid_id'), 400)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return respond({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    return {
      id,
      participant: adminText(body['participant_id']),
      conversation: adminText(body['conversation_id']) || null,
      note: adminText(body['handover_note']),
    }
  }

  const spriteConversationErrorStatus = (err: unknown, id: string): 400 | 404 | 409 => {
    if (err instanceof Error && err.message === tr('sprite.not_found', { id })) return 404
    if (err instanceof SpriteError) {
      if (
        err.code === 'sprite.transfer_bubble_owns' ||
        err.code === 'sprite.transfer_other_sprite' ||
        err.code === 'sprite.transfer_archived'
      ) {
        return 409
      }
    }
    return 400
  }

  app.post('/sprites/:sprite_id/transfer', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const request = await spriteConversationRequest(c, (body, status) => c.json(body, status))
    if (!(request instanceof Object) || 'status' in request) return request as Response
    const { id, participant, conversation, note } = request
    if (!participant) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const updated = await sprites.transferParticipant(
        id,
        { participant_id: participant, conversation_id: conversation },
        { handoverNote: note },
      )
      audit(c, 'sprite.transfer', id, 'ok', participant)
      return c.json({ sprite: spriteListItem(updated) })
    } catch (err) {
      return c.json(spriteErrorBody(err), spriteConversationErrorStatus(err, id))
    }
  })

  app.post('/sprites/:sprite_id/release', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const request = await spriteConversationRequest(c, (body, status) => c.json(body, status))
    if (!(request instanceof Object) || 'status' in request) return request as Response
    const { id, participant, conversation } = request
    if (!participant) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const updated = await sprites.releaseParticipant(id, {
        participant_id: participant,
        conversation_id: conversation,
      })
      audit(c, 'sprite.release', id, 'ok', participant)
      return c.json({ sprite: spriteListItem(updated) })
    } catch (err) {
      return c.json(spriteErrorBody(err), spriteConversationErrorStatus(err, id))
    }
  })

  app.post('/sprites/:sprite_id/archive', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    if (manifest.status === 'archived') {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const archived = await sprites.archive(id)
    audit(c, 'sprite.archive', id)
    return c.json({ sprite: spriteListItem(archived) })
  })

  app.post('/sprites/:sprite_id/unarchive', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    if (manifest.status !== 'archived') {
      return c.json(spriteFail('api.admin.sprite_not_archived'), 409)
    }
    try {
      const handle = sprites.unarchive(id)
      audit(c, 'sprite.unarchive', id)
      return c.json({ sprite: spriteListItem(handle.manifest) })
    } catch (err) {
      // The active-sprite cap, an unknown provider: a conflict with the current setup.
      return c.json(spriteErrorBody(err), 409)
    }
  })

  app.post('/sprites/:sprite_id/authorize', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const action = adminText(body['action'])
    if (action !== 'grant' && action !== 'revoke') {
      return c.json(spriteFail('api.admin.sprite_authorize_invalid_action'), 400)
    }
    const participant = adminText(body['participant_id'])
    if (!participant) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    if (isHostControlParticipant(participant)) {
      return c.json(spriteFail('api.admin.sprite_authorize_control', { participant }), 400)
    }
    const next =
      action === 'grant'
        ? [...new Set([...manifest.authorized_participants, participant])]
        : manifest.authorized_participants.filter((item) => item !== participant)
    const updated = sprites.updateAuthorizedParticipants(id, next)
    audit(c, `sprite.authorize.${action}`, id, 'ok', participant)
    return c.json({ sprite: spriteListItem(updated) })
  })

  app.get('/sprites/:sprite_id/logs', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    if (!sprites.getManifest(id)) {
      return c.json(spriteFail('api.admin.sprite_missing'), 404)
    }
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.trunc(rawLimit))) : 100
    const entries = new InteractionLogStore(spriteLogsDir(config.dataDir, id)).readTail(limit)
    return c.json({ entries: formatInteractionContextItems(entries) })
  })

  app.get('/subconscious', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawLimit = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50
    const rawOffset = Number(c.req.query('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const targetBubbleId = c.req.query('bubble_id')
    if (targetBubbleId !== undefined && !SAFE_BUBBLE_ID.test(targetBubbleId)) {
      return c.json({ detail: 'Subconscious record not found' }, 404)
    }

    const byLogId = new Map<string, Record<string, unknown>>()
    for (const [mode, bid] of Object.entries(subject.subconscious?.getActiveByMode() ?? {})) {
      if (!bid) continue
      const bubble = subject.bubbles?.store.get(bid)
      if (!bubble) continue
      const logId = `${bubble.id}_${mode}`
      byLogId.set(logId, {
        ...bubbleToDict(bubble),
        log_id: logId,
        mode,
      })
    }
    const subconsciousLogDir = path.join(subject.logsDir, 'subconscious', 'bubbles')
    for (const summary of completedBubbleSummaries(subconsciousLogDir)) {
      byLogId.set(summary.log_id, { ...summary })
    }

    let items = [...byLogId.values()].sort((a, b) =>
      String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
    )
    if (targetBubbleId !== undefined) {
      items = items.filter((item) => String(item['log_id'] ?? item['id'] ?? '') === targetBubbleId)
    }
    return c.json({
      bubbles: items.slice(offset, offset + limit),
      total: items.length,
      has_more: offset + limit < items.length,
    })
  })

  app.get('/subconscious/:log_id/history', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const logId = c.req.param('log_id')
    if (!SAFE_BUBBLE_ID.test(logId)) {
      return c.json({ detail: 'Subconscious record not found' }, 404)
    }
    const logPath = path.join(subject.logsDir, 'subconscious', 'bubbles', `${logId}.jsonl`)
    if (existsSync(logPath)) {
      return c.json({ bubble_id: logId, events: readBubbleLog(logPath) })
    }
    for (const [mode, bid] of Object.entries(subject.subconscious?.getActiveByMode() ?? {})) {
      if (!bid || `${bid}_${mode}` !== logId) continue
      const live = subject.bubbles?.store.get(bid)
      if (live) {
        return c.json({ bubble_id: logId, events: [bubbleToSnapshotEvent(live)] })
      }
    }
    return c.json({ detail: 'Subconscious record not found' }, 404)
  })

  app.get('/backups', async (c) => {
    return c.json({ backups: await listAllBackupEntries(backupDirs) })
  })

  app.post('/backups/restore', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      filename?: unknown
      mode?: unknown
      confirm_name?: unknown
    } | null
    // Python `BackupRestorePayload`: `filename` is a string and `mode` is
    // `full` (default) or `summarize`; anything else is a validation error.
    const filename = typeof body?.filename === 'string' ? body.filename.trim() : ''
    const rawMode = body?.mode ?? 'full'
    if (
      !body ||
      typeof body.filename !== 'string' ||
      (rawMode !== 'full' && rawMode !== 'summarize')
    ) {
      return c.json({ detail: tr('api.admin.backup_restore_invalid') }, 422)
    }
    const mode = rawMode
    if (mode === 'full') {
      const errDetail = checkConfirmName(body?.confirm_name)
      if (errDetail) return c.json({ detail: errDetail }, 400)
    }
    // Same restore routine as the public `POST /backups/restore`, with its response shape.
    const outcome = await restoreEmergencyBackup({
      runtime,
      backupDir: backupDirs,
      filename,
      mode,
    })
    if (!outcome.ok) return c.json({ detail: outcome.detail }, outcome.status)
    audit(c, 'backup.restore', filename, 'ok', `mode=${mode}`)
    return c.json(outcome.body)
  })

  app.delete('/backups/:filename', async (c) => {
    const filename = c.req.param('filename')
    const body = (await c.req.json().catch(() => null)) as { confirm_name?: unknown } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    const resolved = resolveBackupFile(filename)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    unlinkSync(resolved.filePath)
    audit(c, 'backup.delete', filename)
    return c.json({ deleted: true, filename })
  })

  app.get('/interactions', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 100
    const cursor = c.req.query('cursor') || null
    const eventType = c.req.query('event_type') || ''
    const q = (c.req.query('q') || '').slice(0, 500)
    const rawSeqStart = c.req.query('seq_start')
    const rawSeqEnd = c.req.query('seq_end')
    const seqStart =
      rawSeqStart !== undefined && rawSeqStart !== '' ? Number.parseInt(rawSeqStart, 10) : null
    const seqEnd =
      rawSeqEnd !== undefined && rawSeqEnd !== '' ? Number.parseInt(rawSeqEnd, 10) : null
    if (
      (seqStart !== null && (!Number.isInteger(seqStart) || seqStart < 0)) ||
      (seqEnd !== null && (!Number.isInteger(seqEnd) || seqEnd < 0)) ||
      (seqStart !== null && seqEnd !== null && seqStart > seqEnd)
    ) {
      return c.json({ detail: 'Invalid sequence range' }, 400)
    }

    const rawStartTime = c.req.query('start_time')?.trim() || ''
    const rawEndTime = c.req.query('end_time')?.trim() || ''
    if (Boolean(rawStartTime) !== Boolean(rawEndTime)) {
      return c.json({ detail: 'Both start_time and end_time are required' }, 422)
    }
    let startTimeMs: number | null = null
    let endTimeMs: number | null = null
    let timeRange: Record<string, string> | undefined
    if (rawStartTime && rawEndTime) {
      const sMs = Date.parse(rawStartTime)
      const eMs = Date.parse(rawEndTime)
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || sMs > eMs) {
        return c.json({ detail: 'Invalid log time range' }, 422)
      }
      if (eMs - sMs > INTERACTION_TIME_RANGE_MS) {
        return c.json({ detail: 'Log time range exceeds 24 hours' }, 422)
      }
      startTimeMs = sMs
      endTimeMs = eMs
      timeRange = { start_time: rawStartTime, end_time: rawEndTime }
    }

    try {
      const page = subject.interactionLogStore.readHistoryPage({
        limit,
        cursor,
        eventType,
        q,
        seqStart,
        seqEnd,
        startTimeMs,
        endTimeMs,
      })
      return c.json({
        events: formatInteractionContextItems(page.entries),
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
        scanned_bytes: page.scannedBytes,
        sequence: page.sequence,
        ...(timeRange ? { time_range: timeRange } : {}),
      })
    } catch {
      return c.json({ detail: 'Invalid log cursor' }, 400)
    }
  })

  app.get('/interactions/:seq', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const raw = c.req.param('seq')
    const seq = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : -1
    if (seq < 0) {
      return c.json({ detail: 'Log entry not found' }, 404)
    }
    const entry = resolved.subject.interactionLogStore.readBySeq(seq)
    if (!entry) {
      return c.json({ detail: 'Log entry not found' }, 404)
    }
    const state = { truncated: false }
    return c.json({
      entry: boundedInteractionValue(entry, state),
      truncated: state.truncated,
    })
  })

  app.get('/diagnostics/tasks', (c) => {
    return c.json(
      buildRuntimeDiagnostics({
        runtime,
        channels,
        progressCoordinator: progressCoordinator ?? channels?.progress ?? undefined,
        bubbles,
        relayClient,
        tunnelManager,
        currentRequestName: 'admin-diagnostics-tasks',
      }),
    )
  })

  app.get('/audit', async (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 100
    return c.json({ entries: await auditStore.recent(limit) })
  })

  app.get('/channel-traffic', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '300')
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(1000, Math.trunc(rawLimit)))
      : 300
    const rawDir = c.req.query('direction')
    const direction: TrafficDirection | null =
      rawDir === 'inbound' || rawDir === 'outbound' ? rawDir : null
    const rawStatus = c.req.query('status')
    const status: TrafficStatus | null =
      rawStatus === 'received' ||
      rawStatus === 'sent' ||
      rawStatus === 'denied' ||
      rawStatus === 'failed' ||
      rawStatus === 'duplicate'
        ? rawStatus
        : null
    const channel = (c.req.query('channel') ?? '').slice(0, 80)
    const actor = (c.req.query('actor') ?? '').slice(0, 120)
    const entries = trafficStore
      ? trafficStore.recent(limit, { direction, status, channel, actor })
      : []
    return c.json({ entries })
  })

  app.get('/persons', (c) => c.json({ persons: runtime.persons?.list() ?? [] }))

  app.post('/persons', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const body = (await c.req.json().catch(() => null)) as {
      display_name?: string
      notes?: string[]
      aliases?: Array<{
        participant_id: string
        conversation_id?: string | null
        channel?: string
        notes?: string[]
      }>
    } | null
    if (!body || typeof body !== 'object') return c.json({ detail: 'Invalid JSON body' }, 422)
    const person = runtime.persons.create({
      display_name: body.display_name ?? '',
      notes: Array.isArray(body.notes) ? body.notes : [],
      aliases: Array.isArray(body.aliases) ? body.aliases : [],
    })
    audit(c, 'person.create', person.person_id)
    return c.json(person)
  })

  app.get('/persons/:person_id', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const person = runtime.persons.get(c.req.param('person_id'))
    if (!person) return c.json({ detail: 'Person not found' }, 404)
    return c.json(person)
  })

  app.patch('/persons/:person_id', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const body = (await c.req.json().catch(() => null)) as {
      display_name?: string | null
      notes?: string[] | null
      aliases?: Array<{
        participant_id: string
        conversation_id?: string | null
        channel?: string
        notes?: string[]
      }> | null
    } | null
    if (!body || typeof body !== 'object') return c.json({ detail: 'Invalid JSON body' }, 422)
    const updated = runtime.persons.update(personId, body)
    if (!updated) return c.json({ detail: 'Person not found' }, 404)
    audit(c, 'person.update', personId)
    return c.json(updated)
  })

  app.delete('/persons/:person_id', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const deleted = runtime.persons.delete(personId)
    if (!deleted) return c.json({ detail: 'Person not found' }, 404)
    audit(c, 'person.delete', personId)
    return c.json({ deleted: true })
  })

  app.post('/persons/:person_id/merge', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const body = (await c.req.json().catch(() => null)) as { other_person_id?: string } | null
    const otherId = body?.other_person_id?.trim() ?? ''
    if (!otherId) return c.json({ detail: 'other_person_id is required' }, 400)
    const merged = runtime.persons.merge(personId, otherId)
    if (!merged) return c.json({ detail: 'Invalid merge target' }, 400)
    audit(c, 'person.merge', personId, 'ok', `merged=${otherId}`)
    return c.json(merged)
  })

  app.get('/persons/:person_id/card', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const person = runtime.persons.get(personId)
    if (!person) return c.json({ detail: 'Person not found' }, 404)
    return c.json({ person_id: personId, content: runtime.persons.renderCard(person) })
  })

  app.get('/content/:kind', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const root = resolveContentRoot(kind)
    const primaryName = CONTENT_FILENAME[kind]
    const items: Array<Record<string, unknown>> = []
    if (existsSync(root)) {
      const dirs = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== 'archived')
        .map((d) => d.name)
        .sort()
      for (const slug of dirs) {
        const slugDir = path.join(root, slug)
        const filePath = path.join(slugDir, primaryName)
        if (!existsSync(filePath)) continue
        const raw = readFileSync(filePath, 'utf8')
        const st = statSync(filePath)
        const asset = loadMarkdownAsset(filePath, config.locale)
        let summary = ''
        let metadata: Record<string, unknown> = {}
        if (asset) {
          if (kind === 'skills') {
            summary = asset.description
            metadata = { version: asset.version }
          } else if (kind === 'palaces') {
            summary = asset.whenToAttach || asset.description
            metadata = {
              critical_skills: asset.criticalSkills,
              related_skills: asset.relatedSkills,
              memory_tags: asset.memoryTags,
            }
          } else {
            summary = String(asset.frontMatter['purpose'] ?? asset.frontMatter['goal'] ?? '')
            metadata = {
              enabled:
                asset.frontMatter['enabled'] !== undefined
                  ? Boolean(asset.frontMatter['enabled'])
                  : true,
              protected: Boolean(asset.frontMatter['protected']),
              trigger: String(asset.frontMatter['trigger'] ?? 'periodic'),
            }
          }
        }
        items.push({
          id: slug,
          path: filePath,
          raw,
          name: asset ? asset.name : slug,
          description: asset?.description ?? '',
          body: asset?.body ?? '',
          summary,
          valid: asset !== null,
          warning: asset ? '' : `Invalid ${primaryName}`,
          metadata,
          size_bytes: st.size,
          updated_at: new Date(st.mtimeMs).toISOString(),
          files: collectContentFiles(kind, slugDir),
        })
      }
    }
    return c.json({ items })
  })

  app.put('/content/:kind/:slug', async (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const body = (await c.req.json().catch(() => null)) as { raw?: string } | null
    if (typeof body?.raw !== 'string') {
      return c.json({ detail: 'raw markdown string is required' }, 422)
    }
    const targetPath = path.join(slugDir, CONTENT_FILENAME[kind])
    mkdirSync(slugDir, { recursive: true })
    const tmpPath = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, `${body.raw.trimEnd()}\n`, 'utf8')
    const check = validatePrimaryContentFile(kind, tmpPath)
    if (!check.valid) {
      unlinkSync(tmpPath)
      return c.json({ detail: check.warning || tr('api.admin.content_format_invalid') }, 422)
    }
    renameSync(tmpPath, targetPath)
    runtime.refreshSystemPrompt()
    audit(c, `content.${kind}.save`, slug)
    return c.json({ saved: true, path: targetPath })
  })

  app.get('/content/:kind/:slug/files', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    if (!existsSync(slugDir)) return c.json({ detail: tr('api.admin.content_root_missing') }, 404)
    return c.json({ files: collectContentFiles(kind, slugDir) })
  })

  const extractSubFilePath = (reqPath: string, kind: string, slug: string): string => {
    const idx = reqPath.indexOf('/files/')
    if (idx >= 0) {
      const raw = reqPath.slice(idx + '/files/'.length)
      // `c.req.path` is already percent-decoded; decode again only for a still-encoded path.
      try {
        return decodeURIComponent(raw)
      } catch {
        return raw
      }
    }
    void kind
    void slug
    return ''
  }

  app.get('/content/:kind/:slug/files/*', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const rel = extractSubFilePath(c.req.path, kind, slug)
    const resolved = resolveContentSubFile(slugDir, rel)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    if (!existsSync(resolved.filePath) || lstatSync(resolved.filePath).isSymbolicLink()) {
      return c.json({ detail: tr('api.admin.file_missing') }, 404)
    }
    const st = statSync(resolved.filePath)
    if (!st.isFile()) return c.json({ detail: tr('api.admin.file_missing') }, 404)
    if (st.size > MAX_CONTENT_FILE_BYTES) {
      return c.json({ detail: tr('api.admin.file_too_large') }, 413)
    }
    const content = readUtf8Content(resolved.filePath)
    if (content === null) {
      return c.json({ detail: tr('api.admin.file_not_utf8') }, 415)
    }
    return c.json({
      path: resolved.relative,
      content,
    })
  })

  app.put('/content/:kind/:slug/files/*', async (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const rel = extractSubFilePath(c.req.path, kind, slug)
    const resolved = resolveContentSubFile(slugDir, rel)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    const body = (await c.req.json().catch(() => null)) as { content?: string } | null
    if (typeof body?.content !== 'string') {
      return c.json({ detail: 'content string is required' }, 422)
    }
    const buf = Buffer.from(body.content, 'utf8')
    if (buf.byteLength > MAX_CONTENT_FILE_BYTES) {
      return c.json({ detail: tr('api.admin.file_too_large') }, 413)
    }
    mkdirSync(path.dirname(resolved.filePath), { recursive: true })
    const tmpPath = `${resolved.filePath}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, buf)
    const isPrimary =
      path.basename(resolved.filePath) === CONTENT_FILENAME[kind] &&
      path.dirname(resolved.filePath) === path.resolve(slugDir)
    if (isPrimary) {
      const check = validatePrimaryContentFile(kind, tmpPath)
      if (!check.valid) {
        unlinkSync(tmpPath)
        return c.json({ detail: check.warning || tr('api.admin.content_format_invalid') }, 422)
      }
    }
    renameSync(tmpPath, resolved.filePath)
    if (isPrimary) runtime.refreshSystemPrompt()
    audit(c, `content.${kind}.file.save`, `${slug}/${resolved.relative}`)
    return c.json({ saved: true, path: resolved.filePath })
  })

  app.delete('/content/:kind/:slug/files/*', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const rel = extractSubFilePath(c.req.path, kind, slug)
    const resolved = resolveContentSubFile(slugDir, rel)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    const isPrimary =
      path.basename(resolved.filePath) === CONTENT_FILENAME[kind] &&
      path.dirname(resolved.filePath) === path.resolve(slugDir)
    if (isPrimary) {
      return c.json({ detail: tr('api.admin.main_file_delete_forbidden') }, 409)
    }
    if (!existsSync(resolved.filePath) || lstatSync(resolved.filePath).isSymbolicLink()) {
      return c.json({ detail: tr('api.admin.file_missing') }, 404)
    }
    unlinkSync(resolved.filePath)
    let parent = path.dirname(resolved.filePath)
    const resolvedSlugDir = path.resolve(slugDir)
    while (parent !== resolvedSlugDir && parent.startsWith(resolvedSlugDir + path.sep)) {
      try {
        if (readdirSync(parent).length === 0) {
          rmSync(parent, { recursive: true, force: true })
          parent = path.dirname(parent)
        } else {
          break
        }
      } catch {
        break
      }
    }
    audit(c, `content.${kind}.file.delete`, `${slug}/${resolved.relative}`)
    return c.json({ deleted: true })
  })

  app.delete('/content/:kind/:slug', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const primaryPath = path.join(slugDir, CONTENT_FILENAME[kind])
    if (!existsSync(primaryPath)) {
      return c.json({ detail: tr('api.admin.content_missing') }, 404)
    }
    if (kind === 'subconscious') {
      const check = validatePrimaryContentFile(kind, primaryPath)
      if (check.protectedMode) {
        return c.json({ detail: tr('api.admin.protected_mode_delete_forbidden') }, 409)
      }
    }
    rmSync(slugDir, { recursive: true, force: true })
    runtime.refreshSystemPrompt()
    audit(c, `content.${kind}.delete`, slug)
    return c.json({ deleted: true })
  })

  app.get('/identity', (c) => {
    const identity = readIdentitySnapshot(identityDir)
    return c.json({
      name: identity.name || runtime.identity.name,
      location: identity.currentLocation,
      current_location: identity.currentLocation,
      personality: identity.personality,
      content: identity.personality,
      persona: identity.personality,
    })
  })

  app.put('/identity', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {}
    const identity = new Identity(identityDir)
    const patch: { name?: string; personality?: string; current_location?: string } = {}
    if (typeof payload['name'] === 'string') patch.name = payload['name']
    if (typeof payload['personality'] === 'string') patch.personality = payload['personality']
    else if (typeof payload['content'] === 'string') patch.personality = payload['content']
    else if (typeof payload['persona'] === 'string') patch.personality = payload['persona']
    if (typeof payload['current_location'] === 'string') {
      patch.current_location = payload['current_location']
    } else if (typeof payload['location'] === 'string') {
      patch.current_location = payload['location']
    }
    identity.update(patch)
    runtime.identity.name = identity.name
    runtime.refreshSystemPrompt()
    audit(c, 'identity.update', identity.name || 'identity')
    return c.json({
      name: identity.name,
      location: identity.currentLocation,
      current_location: identity.currentLocation,
      personality: identity.personality,
      content: identity.personality,
      persona: identity.personality,
    })
  })

  app.get('/system-prompt', (c) => {
    const snap = buildAdminConfigSnapshot(inheritedConfig, runtime, adminToken)
    const snapCfg =
      snap['config'] && typeof snap['config'] === 'object'
        ? (snap['config'] as Record<string, unknown>)
        : {}
    const snapAgent =
      snapCfg['agent'] && typeof snapCfg['agent'] === 'object'
        ? (snapCfg['agent'] as Record<string, unknown>)
        : {}
    const desiredTemplateRaw =
      typeof snapAgent['system_prompt_template'] === 'string'
        ? snapAgent['system_prompt_template']
        : ''
    const desiredTemplate = resolveSystemPromptTemplate(desiredTemplateRaw)
    const inheritedTemplate = resolveSystemPromptTemplate(config.agent.systemPromptTemplate)
    const overriddenFields = Array.isArray(snap['overridden_fields'])
      ? (snap['overridden_fields'] as string[])
      : []

    if (runtime.systemPromptBuilder) {
      const content = runtime.systemPromptBuilder.build()
      const sections = runtime.systemPromptBuilder.sectionPreviews()
      const activeTemplate = runtime.systemPromptBuilder.activeTemplate
      return c.json({
        template: runtime.systemPromptBuilder.rawTemplate,
        rendered: content,
        sections,
        content,
        characters: content.length,
        lines: content ? content.split(/\r?\n/).length : 0,
        active_template: activeTemplate,
        desired_template: desiredTemplate,
        inherited_template: inheritedTemplate,
        default_template: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
        variables: [...SYSTEM_PROMPT_VARIABLES],
        content_variables: [...SYSTEM_PROMPT_CONTENT_VARIABLES],
        section_previews: sections,
        overridden: overriddenFields.includes('agent.system_prompt_template'),
        prompt_pending_restart: activeTemplate !== desiredTemplate,
      })
    }
    const doc = loadIdentityDocument(config.dataDir)
    const rendered = buildSystemPrompt({ identity: doc.content, location: doc.location })
    return c.json({
      template: '',
      rendered,
      sections: [],
      content: rendered,
      characters: rendered.length,
      lines: rendered ? rendered.split(/\r?\n/).length : 0,
      active_template: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
      desired_template: desiredTemplate,
      inherited_template: inheritedTemplate,
      default_template: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
      variables: [...SYSTEM_PROMPT_VARIABLES],
      content_variables: [...SYSTEM_PROMPT_CONTENT_VARIABLES],
      section_previews: [],
      overridden: overriddenFields.includes('agent.system_prompt_template'),
      prompt_pending_restart: DEFAULT_SYSTEM_PROMPT_TEMPLATE !== desiredTemplate,
    })
  })

  const tunnelPrerequisites = () => ({
    communication_token: tokens.isExplicit,
    setup_complete: !runtime.state.setup_mode,
  })

  const checkTunnelPrerequisites = (): string | null => {
    const pre = tunnelPrerequisites()
    if (!pre.setup_complete) {
      return tr('api.tunnel.setup_incomplete')
    }
    if (!pre.communication_token) {
      return tr('api.tunnel.communication_token_required')
    }
    return null
  }

  const persistTunnelSettings = (opts: {
    mode: 'off' | 'quick' | 'named'
    token?: string
    public_url?: string
    allowed_emails?: string[]
  }) => {
    const overrides = loadAdminOverrides(config.admin.configFile)
    const current =
      overrides['tunnel'] &&
      typeof overrides['tunnel'] === 'object' &&
      !Array.isArray(overrides['tunnel'])
        ? ({ ...(overrides['tunnel'] as Record<string, unknown>) } as Record<string, unknown>)
        : {}
    const emails = (opts.allowed_emails ?? []).map((s) => String(s).trim()).filter(Boolean)
    current['mode'] = opts.mode
    current['quick_allowed_emails'] = emails
    if (opts.mode === 'named') {
      current['public_url'] = (opts.public_url ?? '').trim().replace(/\/+$/, '')
      if (opts.token?.trim()) {
        current['token'] = opts.token.trim()
      }
    } else {
      current['public_url'] = ''
      delete current['token']
    }
    overrides['tunnel'] = current
    saveAdminOverrides(config.admin.configFile, overrides)
    config.tunnel.mode = opts.mode
    config.tunnel.publicUrl = String(current['public_url'] ?? '')
    config.tunnel.quickAllowedEmails = emails
    if (opts.mode === 'named' && opts.token?.trim()) {
      config.tunnel.token = opts.token.trim()
    } else if (opts.mode !== 'named') {
      config.tunnel.token = ''
    }
  }

  app.get('/relay', (c) => {
    if (!relayClient) {
      return c.json({
        enabled: false,
        status: 'disabled',
        connected: false,
        configured: false,
        url: '',
        relay_url: '',
        instance_id: '',
      })
    }
    return c.json(relayClient.snapshot())
  })

  app.get('/relay/token', (c) => {
    if (!relayClient) {
      return c.json({ detail: tr('api.relay.client_not_ready') }, 503)
    }
    audit(c, 'relay.token.read', 'relay')
    const snap = relayClient.snapshot(true)
    c.header('Cache-Control', 'no-store')
    return c.json({ communication_token: snap['communication_token'] ?? '' })
  })

  app.post('/relay/connect', async (c) => {
    if (!relayClient) {
      return c.json({ detail: tr('api.relay.client_not_ready') }, 503)
    }
    const body = (await c.req.json().catch(() => null)) as {
      relay_url?: string
      pairing_code?: string
    } | null
    const relayUrl = String(body?.relay_url ?? '').trim()
    const pairingCode = String(body?.pairing_code ?? '').trim()
    if (!relayUrl || !pairingCode) {
      return c.json({ detail: 'relay_url and pairing_code are required' }, 422)
    }
    try {
      const result = await relayClient.enroll(relayUrl, pairingCode)
      audit(c, 'relay.connect', String(result['instance_id'] ?? 'relay'))
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'relay.connect', 'relay', 'error', msg)
      const status = 502
      return c.json({ detail: tr('api.relay.connect_failed', { error: msg }) }, status)
    }
  })

  app.post('/relay/test', async (c) => {
    if (!relayClient) {
      return c.json({ detail: tr('api.relay.client_not_ready') }, 503)
    }
    try {
      const result = await relayClient.test()
      audit(c, 'relay.test', 'relay')
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = 502
      return c.json({ detail: tr('api.relay.test_failed', { error: msg }) }, status)
    }
  })

  app.post('/relay/reconnect', async (c) => {
    if (!relayClient) {
      return c.json({ detail: tr('api.relay.client_not_ready') }, 503)
    }
    await relayClient.reconnect()
    audit(c, 'relay.reconnect', 'relay')
    return c.json({ accepted: true, ...relayClient.snapshot() }, 202)
  })

  app.post('/relay/rotate-token', async (c) => {
    if (!relayClient) {
      return c.json({ detail: tr('api.relay.client_not_ready') }, 503)
    }
    try {
      const result = await relayClient.rotateToken()
      audit(c, 'relay.token.rotate', String(result['instance_id'] ?? 'relay'))
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'relay.token.rotate', 'relay', 'error', msg)
      const status = 502
      return c.json({ detail: tr('api.relay.token_rotation_failed', { error: msg }) }, status)
    }
  })

  app.delete('/relay', async (c) => {
    if (!relayClient) {
      return c.json({ detail: tr('api.relay.client_not_ready') }, 503)
    }
    const prevId = String(relayClient.snapshot()['instance_id'] ?? '')
    await relayClient.disconnect()
    audit(c, 'relay.disconnect', prevId || 'relay')
    return c.body(null, 204)
  })

  app.get('/tunnel', async (c) => {
    if (!tunnelManager) {
      const url = (options.getTunnelUrl?.() ?? '').trim()
      return c.json({
        phase: url ? 'running' : 'stopped',
        url,
        mode: 'off',
        prerequisites: tunnelPrerequisites(),
      })
    }
    await tunnelManager.refreshBinary()
    return c.json({
      ...tunnelManager.snapshot(),
      prerequisites: tunnelPrerequisites(),
    })
  })

  app.post('/tunnel/connect', async (c) => {
    if (!tunnelManager) {
      return c.json({ detail: tr('api.state.tunnel_not_ready') }, 503)
    }
    // Python `_require_tunnel_prerequisites`: an unmet prerequisite is a conflict.
    const prereqErr = checkTunnelPrerequisites()
    if (prereqErr) {
      return c.json({ detail: prereqErr }, 409)
    }
    const body = (await c.req.json().catch(() => null)) as {
      mode?: string
      token?: string
      public_url?: string
      allowed_emails?: unknown
    } | null
    const mode = body?.mode === 'quick' || body?.mode === 'named' ? body.mode : null
    if (!mode) {
      return c.json({ detail: 'mode must be quick or named' }, 422)
    }
    const token = String(body?.token ?? '').trim() || config.tunnel.token.trim()
    const publicUrl = String(body?.public_url ?? '').trim() || config.tunnel.publicUrl
    const allowedEmails = Array.isArray(body?.allowed_emails)
      ? body.allowed_emails.map((s) => String(s).trim()).filter(Boolean)
      : []
    try {
      const snapshot = await tunnelManager.connect({
        mode,
        token,
        publicUrl,
        allowedEmails,
      })
      persistTunnelSettings({
        mode,
        token,
        public_url: publicUrl,
        allowed_emails: allowedEmails,
      })
      audit(c, 'tunnel.connect', mode)
      return c.json({ ...snapshot, prerequisites: tunnelPrerequisites() })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'tunnel.connect', mode, 'error', msg)
      // A tunnel the manager refuses to open is a conflict, not a bad request.
      return c.json({ detail: msg }, err instanceof TunnelError ? 409 : 500)
    }
  })

  app.post('/tunnel/reconnect', async (c) => {
    if (!tunnelManager) {
      return c.json({ detail: tr('api.state.tunnel_not_ready') }, 503)
    }
    const prereqErr = checkTunnelPrerequisites()
    if (prereqErr) {
      return c.json({ detail: prereqErr }, 409)
    }
    try {
      const snapshot = await tunnelManager.reconnect()
      audit(c, 'tunnel.reconnect', 'tunnel')
      return c.json({ accepted: true, ...snapshot }, 202)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'tunnel.reconnect', 'tunnel', 'error', msg)
      return c.json({ detail: msg }, err instanceof TunnelError ? 409 : 500)
    }
  })

  app.post('/tunnel/test', async (c) => {
    if (!tunnelManager) {
      return c.json({ detail: tr('api.state.tunnel_not_ready') }, 503)
    }
    try {
      const result = await tunnelManager.test()
      audit(c, 'tunnel.test', String(result['url'] ?? 'tunnel'))
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ detail: msg }, err instanceof TunnelError ? 409 : 500)
    }
  })

  app.delete('/tunnel', async (c) => {
    if (!tunnelManager) {
      return c.json({ detail: tr('api.state.tunnel_not_ready') }, 503)
    }
    await tunnelManager.stop()
    persistTunnelSettings({ mode: 'off' })
    audit(c, 'tunnel.disconnect', 'tunnel')
    return c.body(null, 204)
  })

  app.get('/desktop-updates/providers', (c) => {
    return c.json({ providers: providerMetadata() })
  })

  app.get('/desktop-updates/sync', async (c) => {
    const { effective } = buildEffectiveConfig(inheritedConfig, adminToken)
    const duCfg = parseDesktopUpdatesConfig(
      effective['desktop_updates'],
      path.join(config.dataDir, 'desktop_updates'),
    )
    const active = activeSyncSource(duCfg)
    const statusData = options.desktopUpdateSync
      ? await options.desktopUpdateSync.status()
      : (() => {
          const spec = buildRuntimeSpec(duCfg)
          return {
            enabled: spec.enabled,
            ready: spec.ready,
            readiness: spec.readiness,
            outcome: 'idle',
            phase: 'idle',
            source: spec.sourceSummary,
          }
        })()
    return c.json({
      ...statusData,
      active_source: duCfg.sync_active_source,
      active_source_name: active ? active.name : '',
      active_source_type: active ? active.type : '',
      token_configured: Boolean(active?.token),
      providers: providerMetadata(),
    })
  })

  app.post('/desktop-updates/sync', async (c) => {
    const { effective } = buildEffectiveConfig(inheritedConfig, adminToken)
    const duCfg = parseDesktopUpdatesConfig(
      effective['desktop_updates'],
      path.join(config.dataDir, 'desktop_updates'),
    )
    const active = activeSyncSource(duCfg)
    if (!active || !options.desktopUpdateSync) {
      return c.json({ detail: tr('api.desktop.sync_disabled') }, 409)
    }
    try {
      const result = await options.desktopUpdateSync.requestSync('manual')
      audit(
        c,
        'desktop_updates.sync.trigger',
        duCfg.sync_active_source || 'disabled',
        'ok',
        `run_id=${result.run_id}; coalesced=${result.coalesced}`,
      )
      return c.json({ accepted: true, ...result }, 202)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ detail: msg }, 409)
    }
  })

  app.get('/migrate/preflight', (c) => {
    return c.json(runMigrationPreflight({ dataDir: config.dataDir }))
  })

  app.post('/tokens/primary', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = RotateTokenPayloadSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    tokens.setPrimary(parsed.data.token, parsed.data.explicit)
    config.api.communicationToken = tokens.isExplicit ? parsed.data.token : ''
    audit(c, 'communication_token.rotate', 'api.communication_token')
    return c.json({ status: 'updated', explicit: tokens.isExplicit })
  })

  const serveQr = async (c: { json: (data: unknown, status: 404) => Response }) => {
    const url = (tunnelManager?.url || options.getTunnelUrl?.() || '').trim()
    if (!url) {
      return c.json({ detail: 'Tunnel URL is not active' }, 404)
    }
    const png = await renderQrPng(url)
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'content-length': String(png.length),
        'cache-control': 'no-store',
      },
    })
  }

  app.get('/tunnel/qr', (c) => serveQr(c))
  app.get('/tunnel/qr.png', (c) => serveQr(c))

  return app
}
