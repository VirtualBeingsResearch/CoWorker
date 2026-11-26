import { existsSync } from 'node:fs'
import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { Hono } from 'hono'
import { z } from 'zod'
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
import {
  AlarmStore,
  applyPricingToWindow,
  BubbleManager,
  bubbleToDict,
  bubbleToSnapshotEvent,
  buildSystemPrompt,
  completedBubbleSummaries,
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  deepMerge,
  extractBearerToken,
  Identity,
  InteractionLogStore,
  loadAdminOverrides,
  loadIdentityDocument,
  MarkdownAssetLoader,
  readBubbleLog,
  renderQrPng,
  resolveSystemPromptTemplate,
  saveAdminOverrides,
  SYSTEM_PROMPT_CONTENT_VARIABLES,
  SYSTEM_PROMPT_VARIABLES,
  type AgentRuntime,
  type CommunicationTokenRegistry,
  type InteractionLogEntry,
  type JsonObject,
  type ModelPriceSpec,
  type RuntimeConfig,
  type SubconsciousScheduler,
  type WebSearchProviderConfig,
} from '@coworker/core'
import { runMigrationPreflight } from '@coworker/migrate'
import {
  applyAdminConfigPatch,
  buildAdminConfigSnapshot,
  buildEffectiveConfig,
} from './adminConfigSnapshot.js'
import { AdminAuditStore } from './auditLog.js'
import { buildRuntimeDiagnostics } from './runtimeDiagnostics.js'
import type { StreamHub } from './streamHub.js'

const RotateTokenPayloadSchema = z.object({
  token: z.string().min(8),
  explicit: z.boolean().optional(),
})

const INTERACTION_PREVIEW_CHARS = 180
const INTERACTION_DETAIL_DEPTH = 6
const INTERACTION_DETAIL_STRING_CHARS = 12_000
const INTERACTION_TIME_RANGE_MS = 24 * 60 * 60 * 1000
const SAFE_BUBBLE_ID = /^[A-Za-z0-9_.-]{1,164}$/
const BUBBLE_ID_IN_TEXT = /\b(bbl_[A-Za-z0-9_-]{1,160}|bubble_[A-Za-z0-9_-]{1,160})\b/

function requestSourceIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
  if (fwd) return fwd
  const realIp = c.req.header('x-real-ip')?.trim()
  if (realIp) return realIp
  return 'local'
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
  for (const key of ['content', 'reasoning_content', 'result', 'goal', 'message', 'query', 'label']) {
    const val = entry[key]
    if (val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0)) {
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

function formatInteractionContextItems(entries: InteractionLogEntry[]): Array<Record<string, unknown>> {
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

function boundedInteractionValue(
  value: unknown,
  state: { truncated: boolean },
  depth = 0,
): unknown {
  if (depth >= INTERACTION_DETAIL_DEPTH) {
    state.truncated = true
    return '[nested object truncated]'
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    if (value.length > INTERACTION_DETAIL_STRING_CHARS) {
      state.truncated = true
      return `${value.slice(0, INTERACTION_DETAIL_STRING_CHARS)}… [truncated]`
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((v) => boundedInteractionValue(v, state, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = boundedInteractionValue(v, state, depth + 1)
    }
    return out
  }
  return String(value)
}

function adminTokenMatches(provided: string | null, expected: string): boolean {
  if (!expected) return true
  if (!provided) return false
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

function formatShortTermMessages(runtime: AgentRuntime): Array<Record<string, unknown>> {
  const all = runtime.shortTerm.all()
  const toolResults = new Map<string, string>()
  const pairedIds = new Set<string>()

  for (const msg of all) {
    if (msg.role === 'tool' && msg.tool_call_id) {
      toolResults.set(
        msg.tool_call_id,
        typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
      )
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
      if (callId && toolResults.has(callId)) {
        item['result'] = toolResults.get(callId)
      }
      return item
    })

    out.push({
      index,
      role: msg.role,
      content: msg.content,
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
    { calls: number; successes: number; errors: number; incomplete: number; success_rate: number | null }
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
    total_tokens: totalTokens,
    avg_tokens_per_call: llmCalls > 0 ? Math.round(totalTokens / llmCalls) : null,
    cache_rate: inputTokens > 0 ? cachedTokens / inputTokens : null,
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
    daily: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
  }
}

export function createAdminRouter(options: {
  config: RuntimeConfig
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
  auditStore?: AdminAuditStore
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
  getTunnelUrl?: () => string
  onWebSearchChange?: (next: WebSearchProviderConfig) => void
  onBubbleThinkingChange?: (thinking: boolean) => void
}): Hono {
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
  } = options
  const alarms = options.alarms ?? runtime.alarms ?? new AlarmStore(':memory:')
  const bubbles = options.bubbles ?? runtime.bubbles ?? new BubbleManager()
  const subconscious = options.subconscious ?? runtime.subconscious ?? undefined
  const workspaceRoot = options.workspaceRoot ?? process.env['COWORKER_WORKSPACE_PATH']?.trim() ?? process.cwd()
  const identityDir = options.resolvedDirs?.identityDir ?? path.join(config.dataDir, 'identity')
  const logsDir = options.resolvedDirs?.logsDir ?? path.join(config.dataDir, 'logs')
  const auditStore = options.auditStore ?? new AdminAuditStore(path.join(logsDir, 'admin_audit.jsonl'))
  const trafficStore = options.trafficStore ?? channels?.traffic
  const interactionLogStore = options.interactionLogStore ?? new InteractionLogStore(logsDir)
  const adminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()
  const startedAt = new Date().toISOString()
  const pendingRestartReasons = new Set<string>()
  const app = new Hono()

  const audit = (
    c: { req: { header: (name: string) => string | undefined } },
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

  app.use('*', async (c, next) => {
    if (!adminToken) {
      await next()
      return
    }
    const provided = extractBearerToken(c.req.header('authorization'))
    if (!adminTokenMatches(provided, adminToken)) {
      audit(c, 'auth.denied', c.req.path, 'failed', 'Invalid or missing admin token')
      return c.json({ detail: 'Admin authentication required' }, 401)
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
    const overrides = loadAdminOverrides(config.dataDir)
    return c.json({
      required: runtime.state.setup_mode,
      setup_required: runtime.state.setup_mode,
      active_provider: runtime.brain.currentProvider || null,
      active_model: runtime.brain.currentModel || null,
      server_timezone: serverTimezone(),
      profile: config.profile,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
      providers: [
        { type: 'openai', models: ['gpt-4o', 'gpt-4o-mini'] },
        { type: 'anthropic', models: ['claude-sonnet-4-6', 'claude-opus-4-7'] },
        { type: 'deepseek', models: ['deepseek-chat', 'deepseek-reasoner'] },
      ],
      defaults: {
        configuration: overrides,
        secret_status: {},
      },
      migration_preflight: runMigrationPreflight({ dataDir: config.dataDir }),
    })
  })

  app.get('/overview', async (c) => {
    const memories = await runtime.memory.list('coworker', 1000)
    const activeAlarms = alarms.list(false)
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
        startup_reason: 'start',
        passive_mode: runtime.state.passive_mode,
        paused: runtime.state.paused,
        idle_sleep_seconds: runtime.state.idle_sleep_seconds,
      },
      counts: {
        tasks: allTasks.length,
        active_tasks: activeTasks.length,
        active_bubbles: activeBubbleCount,
        long_term_memories: memories.length,
        short_term_messages: runtime.shortTerm.all().length,
        alarms: activeAlarms.length,
      },
      memory: {
        max_tokens: runtime.shortTerm.maxTokens,
        messages: runtime.shortTerm.all().length,
        tree_nodes: runtime.shortTerm.listTreeNodes().length,
        backfill: { running: false, done: 0, total: 0 },
      },
      pending_restart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
    })
  })

  app.get('/usage', (c) => {
    if (runtime.usageStats) {
      return c.json(runtime.usageStats.snapshot())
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
      total_tokens: 0,
      estimated_costs: {},
      tool_calls: 0,
      tool_successes: 0,
      tool_errors: 0,
      tool_incomplete: 0,
      tool_success_rate: null,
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
      generated_at: new Date().toISOString(),
      tracking_since: startedAt,
      compression_tracking_since: null,
    })
  })

  app.get('/status', (c) => {
    return c.json({
      profile: config.profile,
      setup_mode: runtime.state.setup_mode,
      provider: runtime.state.current_provider,
      model: runtime.state.current_model,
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
      buildAdminConfigSnapshot(config, runtime, adminToken, {
        pendingRestart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
      }),
    )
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
      const result = await applyAdminConfigPatch(config, runtime, body as Record<string, unknown>, {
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
        onCompatTimeoutChange: (seconds) => openaiChannel?.setTimeoutSeconds(seconds),
        onRestartReasons: (reasons) => {
          pendingRestartReasons.clear()
          for (const r of reasons) pendingRestartReasons.add(r)
        },
      })
      const changedDetail = [...result.applied_now, ...result.requires_restart].join(', ')
      audit(c, 'config.update', 'admin_config', 'ok', changedDetail)
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'config.update', 'admin_config', 'failed', msg)
      return c.json({ detail: msg }, 422)
    }
  })

  app.get('/model', (c) => {
    const snap = runtime.brain.modelConfigSnapshot()
    const memExtract = runtime.brain.getMemoryExtractConfig()
    const { effective } = buildEffectiveConfig(config, adminToken)
    const effMem =
      effective['memory'] && typeof effective['memory'] === 'object' && !Array.isArray(effective['memory'])
        ? (effective['memory'] as Record<string, unknown>)
        : {}
    const effBackend = effMem['backend'] === 'file' ? 'file' : config.memory.backend
    return c.json({
      providers: runtime.brain.listProviders(),
      active: {
        provider: snap.provider,
        model: snap.model,
        thinking: snap.thinking_effort !== null,
        thinking_effort: snap.thinking_effort,
      },
      thinking_effort: snap.thinking_effort,
      summary: snap.summary,
      fallbacks: snap.fallbacks,
      vision: {
        ...snap.vision,
        enabled: Boolean(snap.vision.provider && snap.vision.model),
      },
      mem0: {
        backend: effBackend,
        provider: memExtract.provider || snap.provider || null,
        model: memExtract.model || snap.model || null,
        thinking: memExtract.thinking,
      },
    })
  })

  app.get('/model/catalog', (c) => {
    return c.json({
      providers: runtime.brain.listProviders().map((name) => ({
        provider: name,
        provider_type: name,
        static_models: [runtime.brain.currentModel || 'default'],
        remote_models: [],
        models: [runtime.brain.currentModel || 'default'],
        remote_fetched_at: null,
        remote_error: null,
      })),
    })
  })

  app.post('/model/switch', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      provider?: string
      model_id?: string
    } | null
    if (!body?.provider) return c.json({ detail: 'provider is required' }, 422)
    try {
      runtime.brain.switchModel(body.provider, body.model_id ?? '')
      runtime.state.current_provider = runtime.brain.currentProvider
      runtime.state.current_model = runtime.brain.currentModel
      audit(
        c,
        'model.switch',
        `${runtime.brain.currentProvider}/${runtime.brain.currentModel}`,
      )
      return c.json({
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

  app.post('/pause', (c) => {
    const interrupted = runtime.pause()
    audit(c, 'runtime.pause', 'coworker', 'ok', `interrupted=${interrupted}`)
    return c.json({ paused: true, interrupted })
  })

  app.post('/resume', (c) => {
    runtime.resume()
    audit(c, 'runtime.resume', 'coworker')
    return c.json({ paused: false })
  })

  app.get('/memories', async (c) => {
    const q = c.req.query('q')?.trim() ?? ''
    const items = q
      ? await runtime.memory.search({ query: q, top_k: 50, threshold: 0.05 })
      : await runtime.memory.list('coworker', 100)
    return c.json({ items, total: items.length })
  })

  app.delete('/memories/:id', async (c) => {
    const id = c.req.param('id')
    const ok = await runtime.memory.delete(id)
    if (ok) {
      audit(c, 'memory.delete', id)
      return c.json({ deleted: true })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.get('/memory/short-term', (c) => {
    const rawMsgs = runtime.shortTerm.all()
    const formattedMsgs = formatShortTermMessages(runtime)
    const capacity = runtime.shortTerm.maxTokens
    const estimatedTokens = rawMsgs.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? Math.ceil(m.content.length / 4) : 16),
      0,
    )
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
    const treeNodes = runtime.shortTerm.listTreeNodes()
    const pinnedItems = runtime.shortTerm.listPinned()
    const treeTokens = treeNodes.reduce((sum, n) => sum + Math.ceil(n.summary.length / 4), 0)
    return c.json({
      token_watermark: {
        tokens,
        capacity,
        ratio: capacity > 0 ? tokens / capacity : 0,
        source: latestInputTokens > 0 ? 'provider' : 'estimated',
        measured_at: latestMeasuredAt,
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
        estimated_short_term_tokens: estimatedTokens,
      },
      stats: {
        message_count: rawMsgs.length,
        tree_node_count: treeNodes.length,
        tree_tokens: treeTokens,
        pinned_count: pinnedItems.length,
        thread_count: 0,
        tree_enabled: runtime.shortTerm.treeEnabled,
        compressing: runtime.shortTerm.compressionInProgress,
      },
      messages: formattedMsgs,
      tree: { nodes: treeNodes },
      pinned_items: pinnedItems,
      context_budget: null,
      backfill: { running: false, done: 0, total: 0 },
      active_model: {
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
      },
    })
  })

  app.get('/memory/short-term/messages', (c) => {
    const msgs = formatShortTermMessages(runtime)
    return c.json({ messages: msgs, total: msgs.length })
  })

  app.get('/alarms', (c) => {
    return c.json({ alarms: alarms.list(false) })
  })

  app.delete('/alarms/:id', (c) => {
    const id = c.req.param('id')
    const ok = alarms.cancel(id)
    if (ok) {
      audit(c, 'alarm.delete', id)
      return c.json({ deleted: true })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.get('/tasks', (c) => c.json({ tasks: runtime.tasks?.list() ?? [] }))

  app.get('/bubbles', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50
    const rawOffset = Number(c.req.query('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const targetBubbleId = c.req.query('bubble_id')
    if (targetBubbleId !== undefined && !SAFE_BUBBLE_ID.test(targetBubbleId)) {
      return c.json({ detail: 'Bubble record not found' }, 404)
    }

    const normalLogDir = path.join(logsDir, 'bubbles')
    const subconsciousLogDir = path.join(logsDir, 'subconscious', 'bubbles')
    const normalSummaries = completedBubbleSummaries(normalLogDir)
    const subconsciousSummaries = completedBubbleSummaries(subconsciousLogDir)

    const subconsciousIds = new Set<string>(subconsciousSummaries.map((s) => s.id))
    for (const bid of Object.values(subconscious?.getActiveByMode() ?? {})) {
      if (bid) subconsciousIds.add(bid)
    }

    const byId = new Map<string, Record<string, unknown>>()
    for (const b of bubbles.store.listAll()) {
      if (subconsciousIds.has(b.id) || b.mode) continue
      byId.set(b.id, bubbleToDict(b))
    }
    for (const b of bubbles.list()) {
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
        elapsed_seconds: 0,
      })
    }
    for (const summary of normalSummaries) {
      if (!byId.has(summary.id)) {
        byId.set(summary.id, { ...summary })
      }
    }

    let items = [...byId.values()].sort((a, b) => {
      const aRun = a['status'] === 'running' ? 1 : 0
      const bRun = b['status'] === 'running' ? 1 : 0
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

  app.get('/bubbles/:bubble_id/history', (c) => {
    const bubbleId = c.req.param('bubble_id')
    if (!SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json({ detail: 'Bubble record not found' }, 404)
    }
    const logPath = path.join(logsDir, 'bubbles', `${bubbleId}.jsonl`)
    if (existsSync(logPath)) {
      return c.json({ bubble_id: bubbleId, events: readBubbleLog(logPath) })
    }
    const live = bubbles.store.get(bubbleId)
    if (live) {
      return c.json({ bubble_id: bubbleId, events: [bubbleToSnapshotEvent(live)] })
    }
    return c.json({ detail: 'Bubble record not found' }, 404)
  })

  app.post('/bubbles/:bubble_id/cancel', (c) => {
    const bubbleId = c.req.param('bubble_id')
    if (!SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json({ detail: 'Bubble not found' }, 404)
    }
    const ok = bubbles.cancel(bubbleId)
    if (!ok) {
      const existing = bubbles.get(bubbleId) ?? bubbles.store.get(bubbleId)
      if (!existing) {
        return c.json({ detail: 'Bubble not found' }, 404)
      }
      return c.json({ cancelled: false, bubble_id: bubbleId })
    }
    audit(c, 'bubble.cancel', bubbleId)
    return c.json({ cancelled: true, bubble_id: bubbleId })
  })

  app.get('/subconscious', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50
    const rawOffset = Number(c.req.query('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const targetBubbleId = c.req.query('bubble_id')
    if (targetBubbleId !== undefined && !SAFE_BUBBLE_ID.test(targetBubbleId)) {
      return c.json({ detail: 'Subconscious record not found' }, 404)
    }

    const byLogId = new Map<string, Record<string, unknown>>()
    for (const [mode, bid] of Object.entries(subconscious?.getActiveByMode() ?? {})) {
      if (!bid) continue
      const bubble = bubbles.store.get(bid)
      if (!bubble) continue
      const logId = `${bubble.id}_${mode}`
      byLogId.set(logId, {
        ...bubbleToDict(bubble),
        log_id: logId,
        mode,
      })
    }
    const subconsciousLogDir = path.join(logsDir, 'subconscious', 'bubbles')
    for (const summary of completedBubbleSummaries(subconsciousLogDir)) {
      byLogId.set(summary.log_id, { ...summary })
    }

    let items = [...byLogId.values()].sort((a, b) =>
      String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
    )
    if (targetBubbleId !== undefined) {
      items = items.filter(
        (item) => String(item['log_id'] ?? item['id'] ?? '') === targetBubbleId,
      )
    }
    return c.json({
      bubbles: items.slice(offset, offset + limit),
      total: items.length,
      has_more: offset + limit < items.length,
    })
  })

  app.get('/subconscious/:log_id/history', (c) => {
    const logId = c.req.param('log_id')
    if (!SAFE_BUBBLE_ID.test(logId)) {
      return c.json({ detail: 'Subconscious record not found' }, 404)
    }
    const logPath = path.join(logsDir, 'subconscious', 'bubbles', `${logId}.jsonl`)
    if (existsSync(logPath)) {
      return c.json({ bubble_id: logId, events: readBubbleLog(logPath) })
    }
    for (const [mode, bid] of Object.entries(subconscious?.getActiveByMode() ?? {})) {
      if (!bid || `${bid}_${mode}` !== logId) continue
      const live = bubbles.store.get(bid)
      if (live) {
        return c.json({ bubble_id: logId, events: [bubbleToSnapshotEvent(live)] })
      }
    }
    return c.json({ detail: 'Subconscious record not found' }, 404)
  })

  app.get('/backups', (c) => c.json({ backups: [] }))

  app.get('/interactions', (c) => {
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
      const page = interactionLogStore.readHistoryPage({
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
    const raw = c.req.param('seq')
    const seq = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : -1
    if (seq < 0) {
      return c.json({ detail: 'Log entry not found' }, 404)
    }
    const entry = interactionLogStore.readBySeq(seq)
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
        currentRequestName: 'admin-diagnostics-tasks',
      }),
    )
  })

  app.get('/audit', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 100
    return c.json({ entries: auditStore.recent(limit) })
  })

  app.get('/channel-traffic', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '300')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.trunc(rawLimit))) : 300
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
    const entries = trafficStore ? trafficStore.recent(limit, { direction, status, channel }) : []
    return c.json({ entries })
  })

  app.get('/persons', (c) => c.json({ persons: runtime.persons?.list() ?? [] }))

  app.post('/persons', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const body = (await c.req.json().catch(() => null)) as {
      display_name?: string
      notes?: string[]
      aliases?: Array<{ participant_id: string; conversation_id?: string | null; channel?: string; notes?: string[] }>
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
      aliases?: Array<{ participant_id: string; conversation_id?: string | null; channel?: string; notes?: string[] }> | null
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
    const kind = c.req.param('kind')
    const fileMap: Record<string, 'SKILL.md' | 'PALACE.md' | 'MODE.md'> = {
      skills: 'SKILL.md',
      palaces: 'PALACE.md',
      subconscious: 'MODE.md',
    }
    const filename = fileMap[kind]
    if (!filename) return c.json({ detail: 'Unknown content kind' }, 404)
    const configuredDir =
      kind === 'skills'
        ? options.resolvedDirs?.skillsDir
        : kind === 'palaces'
          ? options.resolvedDirs?.palacesDir
          : options.resolvedDirs?.subconsciousDir
    const workspaceDir = configuredDir ?? path.join(workspaceRoot, '.coworker', kind)
    const targetDir = existsSync(workspaceDir) ? workspaceDir : path.join(config.dataDir, kind)
    const loader = new MarkdownAssetLoader(targetDir, filename)
    return c.json({ items: loader.loadAll(config.locale) })
  })

  app.get('/identity', (c) => {
    const identity = new Identity(identityDir)
    identity.load()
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
    identity.load()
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
    const snap = buildAdminConfigSnapshot(config, runtime, adminToken)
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

  app.get('/relay', (c) => {
    return c.json({ connected: false, configured: false, url: '', instance_id: '' })
  })

  app.get('/tunnel', (c) => {
    const url = (options.getTunnelUrl?.() ?? '').trim()
    return c.json({ phase: url ? 'running' : 'stopped', url, mode: 'off' })
  })

  app.get('/desktop-updates/sync', (c) => {
    return c.json({ enabled: false, ready: false, releases: [] })
  })

  app.get('/desktop-updates/providers', (c) => {
    return c.json({ providers: [] })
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
    audit(c, 'communication_token.rotate', 'api.communication_token')
    return c.json({ status: 'updated', explicit: tokens.isExplicit })
  })

  const serveQr = async (c: { json: (data: unknown, status: 404) => Response }) => {
    const url = (options.getTunnelUrl?.() ?? '').trim()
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
