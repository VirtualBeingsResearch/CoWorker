import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import {
  MessagePayloadSchema,
  ModelConfigPatchPayloadSchema,
  SwitchModelPayloadSchema,
} from '@coworker/contracts'
import {
  resolveAttachmentMeta,
  saveInboundAttachment,
  type ChannelProgressCoordinator,
  type ChannelRegistry,
  type ChannelTrafficStore,
  type OpenAIChannel,
  type TelegramChannelManager,
  type WeComChannelManager,
  type WeixinChannelManager,
} from '@coworker/channels'
import {
  AgentRuntime,
  type AlarmStore,
  type BubbleManager,
  CommunicationTokenRegistry,
  Identity,
  type IncomingAttachment,
  InteractionLogStore,
  type RelayClient,
  RuntimeEventCollector,
  type RuntimeConfig,
  type SubconsciousScheduler,
  type TunnelManager,
  type WebSearchProviderConfig,
} from '@coworker/core'
import { tr } from '@coworker/i18n'
import { runMigrationPreflight } from '@coworker/migrate'
import { createAdminRouter } from './adminRoutes.js'
import type { AdminAuditStore } from './auditLog.js'
import { createOpenAICompatRouter } from './openaiCompat.js'
import { buildRuntimeDiagnostics } from './runtimeDiagnostics.js'
import { mountStaticSpa } from './staticSpa.js'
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
  inheritedConfig?: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub?: StreamHub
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
  eventCollector?: RuntimeEventCollector
  workspaceRoot?: string
  adminToken?: string
  webDistDir?: string
  enforceSetupRedirect?: boolean
  corsOrigins?: string[]
  resolvedDirs?: {
    identityDir?: string
    skillsDir?: string
    palacesDir?: string
    subconsciousDir?: string
    logsDir?: string
  }
  relayClient?: RelayClient
  tunnelManager?: TunnelManager
  getTunnelUrl?: () => string
  bootstrapReconnectProof?: string
  onWebSearchChange?: (next: WebSearchProviderConfig) => void
  onBubbleThinkingChange?: (thinking: boolean) => void
}

function setupRequestAllowed(method: string, pathname: string): boolean {
  if (
    (method === 'GET' || method === 'HEAD') &&
    (pathname === '/admin' ||
      pathname === '/admin/' ||
      pathname === '/favicon.png' ||
      pathname === '/health' ||
      pathname.startsWith('/assets/'))
  ) {
    return true
  }
  if (pathname === '/api/admin/session/verify') return method === 'POST'
  if (pathname === '/api/admin/bootstrap') return method === 'GET' || method === 'POST'
  if (pathname === '/api/bootstrap/reconnect') return method === 'GET' || method === 'HEAD'
  return false
}

export function createApp(options: ServerAppOptions): Hono {
  const { config, runtime, tokens } = options
  const streamHub = options.streamHub ?? new StreamHub()
  const trafficStore = options.trafficStore ?? options.channels?.traffic
  const logsDir = options.resolvedDirs?.logsDir ?? path.join(config.dataDir, 'logs')
  const identityDir = options.resolvedDirs?.identityDir ?? path.join(config.dataDir, 'identity')
  const interactionLogStore = options.interactionLogStore ?? new InteractionLogStore(logsDir)
  const eventCollector =
    options.eventCollector ??
    (() => {
      const collector = new RuntimeEventCollector(interactionLogStore)
      runtime.interactionLog?.addListener(collector.onEntry)
      collector.setLiveActivityProvider(() => ({
        isThinking: runtime.isThinking,
        activeToolCallId: runtime.activeToolCallId,
      }))
      runtime.setOnActivityInterrupted((evt) => collector.notifyInterrupted(evt))
      return collector
    })()
  const app = new Hono()
  const desktopDedup = new LruIdSet(DESKTOP_DEDUP_LIMIT)
  const reconnectProof = options.bootstrapReconnectProof ?? ''

  if (options.enforceSetupRedirect) {
    app.use('*', async (c, next) => {
      if (!runtime.state.setup_mode || setupRequestAllowed(c.req.method, c.req.path)) {
        await next()
        return
      }
      if (c.req.path.startsWith('/v1')) {
        if (c.req.method === 'OPTIONS') {
          await next()
          return
        }
        return c.json(
          {
            error: {
              message: tr('api.openai.setup_required'),
              type: 'invalid_request_error',
              code: 'setup_required',
            },
          },
          503,
        )
      }
      c.header('Cache-Control', 'no-store')
      return c.redirect('/admin', 303)
    })
  }

  const corsOrigins = options.corsOrigins ?? config.api.corsOrigins
  if (corsOrigins.length > 0) {
    app.use(
      '*',
      cors({
        origin: corsOrigins,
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
    const ident = new Identity(identityDir)
    ident.load()
    const displayName = (ident.name || runtime.identity.name || '').trim() || undefined
    const usageSnap = runtime.usageStats ? runtime.usageStats.snapshot() : undefined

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
        ...(displayName ? { identity: { name: displayName } } : {}),
        providers: runtime.brain.listProviders(),
        model_config: modelConfigPayload(),
        ...(usageSnap ? { usage_stats: usageSnap } : {}),
      })
    }

    return c.json({
      is_running: s.is_running,
      is_sleeping: s.is_sleeping,
      provider: s.current_provider,
      model: s.current_model,
      cycle_count: s.cycle_count,
      setup_mode: s.setup_mode,
      ...(displayName ? { identity: { name: displayName } } : {}),
      providers: runtime.brain.listProviders(),
      model_config: modelConfigPayload(),
      ...(usageSnap ? { usage_stats: usageSnap } : {}),
    })
  })

  app.get('/profile', (c) => {
    if (tokens.isExplicit) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }
    const ident = new Identity(identityDir)
    ident.load()
    const readmePath = path.join(identityDir, 'profile.md')
    let readme: string | null = null
    if (existsSync(readmePath)) {
      try {
        readme = readFileSync(readmePath, 'utf8').trim() || null
      } catch {
        readme = null
      }
    }
    const earliestLogTs =
      interactionLogStore.earliestTimestamp() ?? runtime.shortTerm.earliestTimestamp
    const resolvedName = (ident.name || runtime.identity.name || '').trim() || null
    return c.json({
      name: resolvedName,
      is_initialized: ident.isInitialized || Boolean(runtime.identity.name?.trim()),
      personality: ident.personality || null,
      current_location: ident.currentLocation || null,
      earliest_log_ts: earliestLogTs,
      earliest_memory_at: runtime.shortTerm.earliestTimestamp,
      readme,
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
        trafficStore?.record({
          direction: 'inbound',
          channel: 'coworker_desktop',
          participant_id: message.sender_id,
          status: 'duplicate',
          source: 'coworker_desktop',
          reason: 'message_id',
        })
        return c.json({
          message_id: message.message_id,
          accepted: true,
          duplicate: true,
        })
      }
    }

    let effectiveContent = message.content
    if (isDesktop && message.payload) {
      const payloadSummary = JSON.stringify(message.payload, null, 2)
      effectiveContent = effectiveContent
        ? `${effectiveContent}\n[CoWorker Desktop ${message.type ?? 'event'}]\n${payloadSummary}`
        : `[CoWorker Desktop ${message.type ?? 'event'}]\n${payloadSummary}`
    }

    const savedAttachments: IncomingAttachment[] = []
    for (let i = 0; i < message.attachments.length; i += 1) {
      const rawAtt = message.attachments[i]!
      let buf: Buffer
      try {
        buf = Buffer.from(rawAtt.data, 'base64')
      } catch {
        continue
      }
      const { filename, mediaType } = resolveAttachmentMeta({
        buffer: buf,
        preferredFilename: rawAtt.filename || null,
        fallbackBasename: `upload-${i + 1}`,
        fallbackMime: rawAtt.media_type || 'application/octet-stream',
      })
      savedAttachments.push(
        saveInboundAttachment({
          dataDir: config.dataDir,
          buffer: buf,
          filename,
          mediaType,
        }),
      )
    }

    const inboundChannel = isDesktop ? 'coworker_desktop' : 'rest'
    trafficStore?.record({
      direction: 'inbound',
      channel: inboundChannel,
      participant_id: message.sender_id,
      status: 'received',
      source: inboundChannel,
    })

    runtime.enqueue({
      sender_id: message.sender_id,
      content: effectiveContent,
      conversation_id: message.conversation_id ?? null,
      source: inboundChannel,
      ...(savedAttachments.length > 0 ? { attachments: savedAttachments } : {}),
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

  app.get('/sse/:participant_id', (c) => {
    let participantId = ''
    try {
      participantId = decodeURIComponent(c.req.param('participant_id')).trim()
    } catch {
      return c.json({ detail: 'Invalid participant_id' }, 400)
    }
    if (!participantId) {
      return c.json({ detail: 'participant_id is required' }, 400)
    }
    if (
      tokens.isExplicit ||
      participantId.startsWith('coworker-desktop:') ||
      Boolean(c.req.header('x-coworker-relay'))
    ) {
      const headerAuth = c.req.header('authorization')
      const queryToken = c.req.query('token')?.trim()
      const effectiveAuth = headerAuth || (queryToken ? `Bearer ${queryToken}` : undefined)
      const auth = requireCommunicationAuth(effectiveAuth)
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }

    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let pingTimer: NodeJS.Timeout | null = null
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
          if (pingTimer) {
            clearInterval(pingTimer)
            pingTimer = null
          }
          unsubscribe()
          c.req.raw.signal?.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }

        unsubscribe = streamHub.registerSse(participantId, (payload) => {
          const eventPayload = {
            ...payload,
            message: payload.content ?? '',
          }
          safeEnqueue(`data: ${JSON.stringify(eventPayload)}\n\n`)
        })
        c.req.raw.signal?.addEventListener('abort', cleanup, { once: true })

        safeEnqueue(': connected\n\n')
        pingTimer = setInterval(() => {
          safeEnqueue(': ping\n\n')
        }, 25_000)
        pingTimer.unref?.()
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

  app.get('/logs/stream', (c) => {
    if (tokens.isExplicit) {
      const auth = requireCommunicationAuth(c.req.header('authorization'))
      if (!auth.ok) return c.json({ detail: auth.detail }, auth.status)
    }
    const clamp = (raw: string | undefined, def: number, min: number, max: number) => {
      const n = Number(raw)
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : def
    }
    const historyLimit = clamp(c.req.query('history_limit'), 100, 0, 500)
    const historyDays = clamp(c.req.query('history_days'), 7, 1, 90)
    const historyLines = clamp(c.req.query('history_lines'), 2000, 0, 10_000)

    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let pingTimer: NodeJS.Timeout | null = null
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
          if (pingTimer) {
            clearInterval(pingTimer)
            pingTimer = null
          }
          unsubscribe()
          c.req.raw.signal?.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }

        unsubscribe = eventCollector.subscribe((ev) => {
          safeEnqueue(`data: ${JSON.stringify(ev)}\n\n`)
        })
        c.req.raw.signal?.addEventListener('abort', cleanup, { once: true })

        safeEnqueue(': connected\n\n')
        for (const ev of eventCollector.recent(historyLimit, historyDays, historyLines)) {
          safeEnqueue(`data: ${JSON.stringify(ev)}\n\n`)
        }

        pingTimer = setInterval(() => {
          safeEnqueue(': ping\n\n')
        }, 25_000)
        pingTimer.unref?.()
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

  app.get('/api/debug/tasks', (c) => {
    return c.json(
      buildRuntimeDiagnostics({
        runtime,
        channels: options.channels,
        progressCoordinator: options.progressCoordinator ?? options.channels?.progress ?? undefined,
        bubbles: options.bubbles,
        relayClient: options.relayClient,
        tunnelManager: options.tunnelManager,
        currentRequestName: 'api-debug-tasks',
      }),
    )
  })

  app.get('/api/desktop-updates/releases', (c) => {
    return c.json({ latest_version: null, latest: null, releases: [] })
  })

  app.get('/api/desktop-updates/statistics', (c) => {
    return c.json({
      latest_version: null,
      total_desktops: 0,
      active_desktops: 0,
      outdated_desktops: 0,
      unknown_version_desktops: 0,
      versions: [],
    })
  })

  app.route(
    '/v1',
    createOpenAICompatRouter({
      runtime,
      tokens,
      openaiChannel: options.openaiChannel,
    }),
  )
  app.route(
    '/api/admin',
    createAdminRouter({
      config,
      inheritedConfig: options.inheritedConfig,
      runtime,
      tokens,
      streamHub,
      channels: options.channels,
      progressCoordinator: options.progressCoordinator,
      openaiChannel: options.openaiChannel,
      telegramManager: options.telegramManager,
      wecomManager: options.wecomManager,
      weixinManager: options.weixinManager,
      alarms: options.alarms,
      bubbles: options.bubbles,
      subconscious: options.subconscious,
      auditStore: options.auditStore,
      trafficStore,
      interactionLogStore,
      workspaceRoot: options.workspaceRoot,
      adminToken: options.adminToken,
      resolvedDirs: options.resolvedDirs,
      relayClient: options.relayClient,
      tunnelManager: options.tunnelManager,
      getTunnelUrl: options.getTunnelUrl,
      onWebSearchChange: options.onWebSearchChange,
      onBubbleThinkingChange: options.onBubbleThinkingChange,
    }),
  )
  mountStaticSpa(app, options.webDistDir)

  return app
}
