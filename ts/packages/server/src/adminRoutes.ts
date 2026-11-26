import { existsSync } from 'node:fs'
import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { Hono } from 'hono'
import { z } from 'zod'
import type {
  ChannelProgressCoordinator,
  ChannelRegistry,
  OpenAIChannel,
  TelegramChannelManager,
  WeComChannelManager,
  WeixinChannelManager,
} from '@coworker/channels'
import {
  AlarmStore,
  applyPricingToWindow,
  BubbleManager,
  buildSystemPrompt,
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  deepMerge,
  extractBearerToken,
  Identity,
  loadAdminOverrides,
  loadIdentityDocument,
  MarkdownAssetLoader,
  renderQrPng,
  resolveSystemPromptTemplate,
  saveAdminOverrides,
  SYSTEM_PROMPT_CONTENT_VARIABLES,
  SYSTEM_PROMPT_VARIABLES,
  type AgentRuntime,
  type CommunicationTokenRegistry,
  type JsonObject,
  type ModelPriceSpec,
  type RuntimeConfig,
  type WebSearchProviderConfig,
} from '@coworker/core'
import { runMigrationPreflight } from '@coworker/migrate'
import {
  applyAdminConfigPatch,
  buildAdminConfigSnapshot,
} from './adminConfigSnapshot.js'
import type { StreamHub } from './streamHub.js'

const RotateTokenPayloadSchema = z.object({
  token: z.string().min(8),
  explicit: z.boolean().optional(),
})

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
  workspaceRoot?: string
  adminToken?: string
  resolvedDirs?: {
    identityDir?: string
    skillsDir?: string
    palacesDir?: string
    subconsciousDir?: string
  }
  getTunnelUrl?: () => string
  onWebSearchChange?: (next: WebSearchProviderConfig) => void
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
  const workspaceRoot = options.workspaceRoot ?? process.env['COWORKER_WORKSPACE_PATH']?.trim() ?? process.cwd()
  const identityDir = options.resolvedDirs?.identityDir ?? path.join(config.dataDir, 'identity')
  const adminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()
  const startedAt = new Date().toISOString()
  const pendingRestartReasons = new Set<string>()
  const app = new Hono()

  app.use('*', async (c, next) => {
    if (!adminToken) {
      await next()
      return
    }
    const provided = extractBearerToken(c.req.header('authorization'))
    if (!adminTokenMatches(provided, adminToken)) {
      return c.json({ detail: 'Admin authentication required' }, 401)
    }
    await next()
  })

  app.post('/session/verify', (c) => {
    const name = runtime.identity.name || 'CoWorker'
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
    const activeBubbles = bubbles.list().filter((b) => b.status === 'running')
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
        active_bubbles: activeBubbles.length,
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
        return c.json(result)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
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
        onCompatTimeoutChange: (seconds) => openaiChannel?.setTimeoutSeconds(seconds),
        onRestartReasons: (reasons) => {
          pendingRestartReasons.clear()
          for (const r of reasons) pendingRestartReasons.add(r)
        },
      })
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ detail: msg }, 422)
    }
  })

  app.get('/model', (c) => {
    const snap = runtime.brain.modelConfigSnapshot()
    const memExtract = runtime.brain.getMemoryExtractConfig()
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
        backend: config.memory.store,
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
      return c.json({
        status: 'switched',
        provider: runtime.brain.currentProvider,
        model_id: runtime.brain.currentModel,
      })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/pause', (c) => {
    const interrupted = runtime.pause()
    return c.json({ paused: true, interrupted })
  })

  app.post('/resume', (c) => {
    runtime.resume()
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
    const ok = await runtime.memory.delete(c.req.param('id'))
    return ok ? c.json({ deleted: true }) : c.json({ detail: 'Not Found' }, 404)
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
    const ok = alarms.cancel(c.req.param('id'))
    return ok ? c.json({ deleted: true }) : c.json({ detail: 'Not Found' }, 404)
  })

  app.get('/tasks', (c) => c.json({ tasks: runtime.tasks?.list() ?? [] }))
  app.get('/bubbles', (c) => {
    const all = bubbles.list()
    return c.json({ bubbles: all, total: all.length, has_more: false })
  })
  app.get('/subconscious', (c) => c.json({ bubbles: [], total: 0, has_more: false }))
  app.get('/backups', (c) => c.json({ backups: [] }))
  app.get('/interactions', (c) => c.json({ items: [], next_cursor: null, has_more: false }))
  app.get('/diagnostics/tasks', (c) => {
    const all = runtime.tasks?.list() ?? []
    const pending = all.filter((t) => t.status === 'pending' || t.status === 'in_progress').length
    return c.json({ total: all.length, pending, tasks: all })
  })
  app.get('/audit', (c) => c.json({ entries: [] }))
  app.get('/channel-traffic', (c) => c.json({ entries: [] }))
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
    return c.json(updated)
  })

  app.delete('/persons/:person_id', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const deleted = runtime.persons.delete(c.req.param('person_id'))
    if (!deleted) return c.json({ detail: 'Person not found' }, 404)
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
