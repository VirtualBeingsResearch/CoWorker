import { createHash, timingSafeEqual } from 'node:crypto'
import {
  applyPricingToWindow,
  type AgentRuntime,
  type InteractionLogEntry,
  type ModelPriceSpec,
  type ShortTermMemory,
  tr,
} from '@coworker/core'

// Bounds shared with Python `api/admin/router.py` for interaction listings and details.
export const INTERACTION_PREVIEW_CHARS = 480
export const INTERACTION_DETAIL_DEPTH = 10
export const INTERACTION_DETAIL_STRING_CHARS = 32_000
export const INTERACTION_DETAIL_ITEMS = 200
export const INTERACTION_TIME_RANGE_MS = 24 * 60 * 60 * 1000
export const SAFE_BUBBLE_ID = /^[A-Za-z0-9_.-]{1,164}$/
export const BUBBLE_ID_IN_TEXT = /\b(bbl_[A-Za-z0-9_-]{1,160}|bubble_[A-Za-z0-9_-]{1,160})\b/
/**
 * Content directory name, as Python's `_SAFE_SLUG` (`^[\w.-]{1,80}$` with the
 * Unicode flag): letters and digits of any script, `_`, `.`, `-`, up to 80
 * characters, so a skill, palace, or mode may be named in Chinese.
 */
export const SAFE_SLUG = /^[\p{L}\p{N}_.-]{1,80}$/u
export const ADMIN_PREVIEW_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])
export const BOOTSTRAP_MANAGED_PATHS = new Set([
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
export const MAX_CONTENT_FILE_BYTES = 1_000_000
/** Python `_EDITABLE_CONTENT_SUFFIXES`. */
export const EDITABLE_CONTENT_SUFFIXES = new Set([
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
export const CONTENT_FILENAME: Record<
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
export function requestSourceIp(c: { env?: unknown }): string {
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

/** Trimmed string from a JSON body; empty for any non-string value. */
export function adminText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Optional string array from a JSON body; `null` when the shape is invalid. */
export function adminStringList(value: unknown): string[] | null {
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

export function interactionText(value: unknown, limit = INTERACTION_PREVIEW_CHARS): string {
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

export function interactionPreview(entry: InteractionLogEntry): string {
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

export function interactionBubbleReference(
  entry: InteractionLogEntry,
): Record<string, unknown> | null {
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

export function formatInteractionContextItems(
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
export function boundedInteractionValue(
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

export function adminTokenMatches(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false
  const a = createHash('sha256').update(provided, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

export function serverTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function sanitizeAdminMessageContent(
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

export function findBootstrapManagedPath(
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

export function formatShortTermMessages(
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

export function buildLiveUsageWindow(
  runtime: AgentRuntime,
  modelPrices: readonly ModelPriceSpec[] = [],
) {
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
