import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import {
  MessagePayloadSchema,
  ModelConfigPatchPayloadSchema,
  SwitchModelPayloadSchema,
} from '@coworker/contracts'
import {
  AgentRuntime,
  CommunicationTokenRegistry,
  type RuntimeConfig,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { runMigrationPreflight } from '@coworker/migrate'
import { createAdminRouter } from './adminRoutes.js'
import { createOpenAICompatRouter } from './openaiCompat.js'
import { StreamHub } from './streamHub.js'

const DESKTOP_DEDUP_LIMIT = 4096

class LruIdSet {
  private readonly set = new Set<string>()
  constructor(private readonly limit: number) {}

  remember(id: string): boolean {
    if (!id) return true
    if (this.set.has(id)) {
      this.set.delete(id)
      this.set.add(id)
      return false
    }
    this.set.add(id)
    while (this.set.size > this.limit) {
      const oldest = this.set.values().next().value
      if (oldest === undefined) break
      this.set.delete(oldest)
    }
    return true
  }
}

export interface ServerAppOptions {
  config: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub?: StreamHub
  getTunnelUrl?: () => string
  bootstrapReconnectProof?: string
}

export function createApp(options: ServerAppOptions): Hono {
  const { config, runtime, tokens } = options
  const streamHub = options.streamHub ?? new StreamHub()
  const app = new Hono()
  const desktopDedup = new LruIdSet(DESKTOP_DEDUP_LIMIT)
  const reconnectProof = options.bootstrapReconnectProof ?? ''

  if (config.api.corsOrigins.length > 0) {
    app.use(
      '*',
      cors({
        origin: config.api.corsOrigins,
        allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Accept', 'Authorization', 'Content-Type', 'X-Coworker-Conversation-Id'],
      }),
    )
  }

  function requireCommunicationAuth(authHeader: string | undefined): { ok: true } | { ok: false; status: 401 | 503; detail: string } {
    const res = tokens.resolveTokenName(authHeader)
    if (res.ok) return { ok: true }
    if (res.status === 503) {
      return { ok: false, status: 503, detail: tr('api.auth.communication_token_unconfigured') }
    }
    return { ok: false, status: 401, detail: tr('api.auth.communication_token_invalid') }
  }

  function modelConfigPayload(): Record<string, unknown> {
    const snap = runtime.brain.modelConfigSnapshot()
    return {
      ...snap,
      override_path: config.llm.runtimeConfigFile,
      persisted: existsSync(config.llm.runtimeConfigFile),
    }
  }

  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      profile: config.profile,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
    })
  })

  app.get('/api/migrate/preflight', (c) => {
    const report = runMigrationPreflight({ dataDir: config.dataDir })
    return c.json(report)
  })

  app.get('/api/bootstrap/reconnect', (c) => {
    if (!reconnectProof) return c.json({ detail: 'Not Found' }, 404)
    c.header('Access-Control-Allow-Origin', '*')
    c.header('Cache-Control', 'no-store')
    return c.json({ proof: reconnectProof })
  })

  app.get('/status', (c) => {
    const s = runtime.state
    const lifecycle = s.is_sleeping ? 'sleeping' : s.is_running ? 'running' : 'idle'

    if (tokens.isExplicit) {
      const authenticated = tokens.matches(c.req.header('authorization'))
      if (!authenticated) {
        return c.json({
          status: lifecycle,
          is_running: s.is_running,
          is_sleeping: s.is_sleeping,
          setup_mode: s.setup_mode,
          communication_token_configured: true,
          authenticated: false,
        })
      }
      return c.json({
        is_running: s.is_running,
        is_sleeping: s.is_sleeping,
        provider: s.current_provider,
        model: s.current_model,
        cycle_count: s.cycle_count,
        setup_mode: s.setup_mode,
        communication_token_configured: true,
        authenticated: true,
        providers: runtime.brain.listProviders(),
        model_config: modelConfigPayload(),
      })
    }

    return c.json({
      is_running: s.is_running,
      is_sleeping: s.is_sleeping,
      provider: s.current_provider,
      model: s.current_model,
      cycle_count: s.cycle_count,
      setup_mode: s.setup_mode,
      providers: runtime.brain.listProviders(),
      model_config: modelConfigPayload(),
    })
  })

  app.get('/profile', (c) => {
    if (tokens.isExplicit) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }
    return c.json({
      name: runtime.identity.name,
      earliest_memory_at: runtime.shortTerm.earliestTimestamp,
    })
  })

  app.post('/messages', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = MessagePayloadSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    const message = parsed.data
    const isDesktop =
      message.sender_id.startsWith('coworker-desktop:') ||
      message.message_id !== undefined && message.message_id !== null ||
      message.type !== undefined && message.type !== null

    if (isDesktop || tokens.isExplicit) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }

    if (isDesktop) {
      if (message.protocol_version !== 1) {
        return c.json({ detail: tr('api.message.protocol_version') }, 422)
      }
      if (!message.message_id) {
        return c.json({ detail: tr('api.message.message_id_required') }, 422)
      }
      if (!message.type || !message.type.startsWith('desktop.')) {
        return c.json({ detail: tr('api.message.event_type_required') }, 422)
      }
      if (message.payload === null || message.payload === undefined) {
        return c.json({ detail: tr('api.message.payload_required') }, 422)
      }
      if (!desktopDedup.remember(message.message_id)) {
        return c.json({
          message_id: message.message_id,
          accepted: true,
          duplicate: true,
        })
      }
    }

    runtime.enqueue({
      sender_id: message.sender_id,
      content: message.content,
      conversation_id: message.conversation_id ?? null,
      source: isDesktop ? 'desktop' : 'rest',
      raw: rawBody as Record<string, unknown>,
    })

    if (message.message_id) {
      return c.json({
        message_id: message.message_id,
        accepted: true,
        duplicate: false,
      })
    }
    return c.json({
      status: 'queued',
      sender_id: message.sender_id,
      conversation_id: message.conversation_id ?? null,
    })
  })

  app.get('/model_config', (c) => {
    return c.json(modelConfigPayload())
  })

  app.patch('/model_config', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = ModelConfigPatchPayloadSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    const snap = runtime.brain.updateModelConfig(parsed.data)
    mkdirSync(path.dirname(config.llm.runtimeConfigFile), { recursive: true })
    writeFileSync(config.llm.runtimeConfigFile, JSON.stringify(snap, null, 2), 'utf8')
    return c.json(modelConfigPayload())
  })

  app.post('/switch_model', async (c) => {
    let rawBody: unknown
    try {
      rawBody = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const parsed = SwitchModelPayloadSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ detail: parsed.error.issues }, 422)
    }
    try {
      runtime.brain.switchModel(parsed.data.provider, parsed.data.model_id)
      runtime.state.current_provider = runtime.brain.currentProvider
      runtime.state.current_model = runtime.brain.currentModel
      return c.json({
        status: 'switched',
        provider: parsed.data.provider,
        model_id: runtime.brain.currentModel,
      })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.get('/api/debug/tasks', (c) => {
    return c.json({
      total: 0,
      pending: 0,
      tasks: [],
    })
  })

  app.route('/v1', createOpenAICompatRouter({ runtime, tokens }))
  app.route(
    '/api/admin',
    createAdminRouter({
      config,
      runtime,
      tokens,
      streamHub,
      getTunnelUrl: options.getTunnelUrl,
    }),
  )

  return app
}
