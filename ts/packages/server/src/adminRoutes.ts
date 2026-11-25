import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { Hono } from 'hono'
import { z } from 'zod'
import type { ChannelRegistry } from '@coworker/channels'
import {
  AlarmStore,
  BubbleManager,
  buildSystemPrompt,
  deepMerge,
  extractBearerToken,
  loadAdminOverrides,
  loadIdentityDocument,
  MarkdownAssetLoader,
  renderQrPng,
  saveAdminOverrides,
  saveIdentityDocument,
  type AgentRuntime,
  type CommunicationTokenRegistry,
  type JsonObject,
  type RuntimeConfig,
} from '@coworker/core'
import { runMigrationPreflight } from '@coworker/migrate'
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

export function createAdminRouter(options: {
  config: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub: StreamHub
  channels?: ChannelRegistry
  alarms?: AlarmStore
  bubbles?: BubbleManager
  adminToken?: string
  getTunnelUrl?: () => string
}): Hono {
  const { config, runtime, tokens, streamHub, channels } = options
  const alarms = options.alarms ?? new AlarmStore(':memory:')
  const bubbles = options.bubbles ?? new BubbleManager()
  const adminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()
  const startedAt = new Date().toISOString()
  let paused = false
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
    return c.json({
      status: {
        is_running: runtime.state.is_running,
        is_sleeping: runtime.state.is_sleeping,
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
        cycle_count: runtime.state.cycle_count,
        started_at: startedAt,
        startup_reason: 'start',
        passive_mode: false,
        paused,
        idle_sleep_seconds: 60,
      },
      counts: {
        tasks: 0,
        active_tasks: 0,
        active_bubbles: activeBubbles.length,
        long_term_memories: memories.length,
        short_term_messages: runtime.shortTerm.all().length,
        alarms: activeAlarms.length,
      },
      memory: {
        max_tokens: 128000,
        messages: runtime.shortTerm.all().length,
        tree_nodes: 0,
        backfill: { running: false, done: 0, total: 0 },
      },
      pending_restart: false,
    })
  })

  app.get('/usage', (c) => {
    const emptyWindow = {
      llm_calls: runtime.state.cycle_count,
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
    }
    return c.json({
      today: emptyWindow,
      last_7_days: emptyWindow,
      last_30_days: emptyWindow,
      lifetime: emptyWindow,
      previous: {
        today: emptyWindow,
        last_7_days: emptyWindow,
        last_30_days: emptyWindow,
      },
      daily: [],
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

  app.get('/config', (c) => {
    const overrides = loadAdminOverrides(config.dataDir)
    const overridePath = path.join(config.dataDir, 'admin_overrides.json')
    return c.json({
      config: {
        api: {
          host: config.api.host,
          port: config.api.port,
          cors_origins: config.api.corsOrigins,
        },
        llm: {
          default_provider: config.llm.defaultProvider,
          default_model: config.llm.defaultModel,
        },
        memory: {
          store: config.memory.store,
          embedder: config.memory.embedder,
        },
        ...overrides,
      },
      overrides,
      effective_providers: runtime.brain.listProviders(),
      secret_status: {},
      overridden_fields: Object.keys(overrides),
      hot_reloadable: [],
      override_path: overridePath,
      pending_restart: false,
      sources: {
        base: '.env / environment',
        providers: path.join(config.dataDir, 'providers.json'),
        override: overridePath,
      },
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
    const changes =
      'changes' in body &&
      typeof (body as { changes?: unknown }).changes === 'object' &&
      (body as { changes?: unknown }).changes !== null
        ? ((body as { changes: JsonObject }).changes)
        : (body as JsonObject)
    const merged = deepMerge(loadAdminOverrides(config.dataDir), changes)
    saveAdminOverrides(config.dataDir, merged)
    return c.json({ overrides: merged, pending_restart: false })
  })

  app.get('/model', (c) => {
    const snap = runtime.brain.modelConfigSnapshot()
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
        provider: snap.provider || null,
        model: snap.model || null,
        thinking: false,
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
    paused = true
    return c.json({ paused: true })
  })

  app.post('/resume', (c) => {
    paused = false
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
    const msgs = runtime.shortTerm.all()
    const capacity = 128000
    const estimatedTokens = msgs.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? Math.ceil(m.content.length / 4) : 16),
      0,
    )
    return c.json({
      token_watermark: {
        tokens: estimatedTokens,
        capacity,
        ratio: capacity > 0 ? estimatedTokens / capacity : 0,
        source: 'estimated',
        measured_at: null,
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
        estimated_short_term_tokens: estimatedTokens,
      },
      stats: {
        message_count: msgs.length,
        tree_node_count: 0,
        tree_tokens: 0,
        pinned_count: 0,
        thread_count: 0,
        tree_enabled: false,
        compressing: false,
      },
      messages: msgs,
      tree: { nodes: [] },
      pinned_items: [],
      context_budget: null,
      backfill: { running: false, done: 0, total: 0 },
      active_model: {
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
      },
    })
  })

  app.get('/memory/short-term/messages', (c) => {
    const msgs = runtime.shortTerm.all()
    return c.json({ messages: msgs, total: msgs.length })
  })

  app.get('/alarms', (c) => {
    return c.json({ alarms: alarms.list(false) })
  })

  app.delete('/alarms/:id', (c) => {
    const ok = alarms.cancel(c.req.param('id'))
    return ok ? c.json({ deleted: true }) : c.json({ detail: 'Not Found' }, 404)
  })

  app.get('/tasks', (c) => c.json({ tasks: [] }))
  app.get('/bubbles', (c) => {
    const all = bubbles.list()
    return c.json({ bubbles: all, total: all.length, has_more: false })
  })
  app.get('/subconscious', (c) => c.json({ bubbles: [], total: 0, has_more: false }))
  app.get('/backups', (c) => c.json({ backups: [] }))
  app.get('/interactions', (c) => c.json({ items: [], next_cursor: null, has_more: false }))
  app.get('/diagnostics/tasks', (c) => c.json({ total: 0, pending: 0, tasks: [] }))
  app.get('/audit', (c) => c.json({ entries: [] }))
  app.get('/channel-traffic', (c) => c.json({ entries: [] }))
  app.get('/persons', (c) => c.json({ persons: [] }))

  app.get('/content/:kind', (c) => {
    const kind = c.req.param('kind')
    const fileMap: Record<string, 'SKILL.md' | 'PALACE.md' | 'MODE.md'> = {
      skills: 'SKILL.md',
      palaces: 'PALACE.md',
      subconscious: 'MODE.md',
    }
    const filename = fileMap[kind]
    if (!filename) return c.json({ detail: 'Unknown content kind' }, 404)
    const loader = new MarkdownAssetLoader(path.join(config.dataDir, kind), filename)
    return c.json({ items: loader.loadAll(config.locale) })
  })

  app.get('/identity', (c) => {
    const doc = loadIdentityDocument(config.dataDir)
    return c.json({
      name: runtime.identity.name,
      location: doc.location,
      content: doc.content,
      persona: doc.content,
    })
  })

  app.put('/identity', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const content =
      body && typeof body === 'object' && 'content' in body
        ? String((body as { content?: unknown }).content ?? '')
        : ''
    saveIdentityDocument(config.dataDir, content)
    return c.json(loadIdentityDocument(config.dataDir))
  })

  app.get('/system-prompt', (c) => {
    if (runtime.systemPromptBuilder) {
      return c.json({
        template: '',
        rendered: runtime.systemPromptBuilder.build(),
        sections: runtime.systemPromptBuilder.sectionPreviews(),
      })
    }
    const doc = loadIdentityDocument(config.dataDir)
    const rendered = buildSystemPrompt({ identity: doc.content, location: doc.location })
    return c.json({ template: '', rendered, sections: [] })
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
