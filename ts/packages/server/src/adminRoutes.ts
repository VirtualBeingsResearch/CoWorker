import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import type { ChannelRegistry } from '@coworker/channels'
import {
  deepMerge,
  extractBearerToken,
  loadAdminOverrides,
  loadIdentityDocument,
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

export function createAdminRouter(options: {
  config: RuntimeConfig
  runtime: AgentRuntime
  tokens: CommunicationTokenRegistry
  streamHub: StreamHub
  channels?: ChannelRegistry
  adminToken?: string
  getTunnelUrl?: () => string
}): Hono {
  const { config, runtime, tokens, streamHub, channels } = options
  const adminToken = (options.adminToken ?? process.env['ADMIN__TOKEN'] ?? '').trim()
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
    return c.json({ ok: true, setup_required: runtime.state.setup_mode })
  })

  app.get('/bootstrap', (c) => {
    return c.json({
      setup_required: runtime.state.setup_mode,
      profile: config.profile,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
      migration_preflight: runMigrationPreflight({ dataDir: config.dataDir }),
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
    return c.json({ overrides: loadAdminOverrides(config.dataDir) })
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
    return c.json({ overrides: merged })
  })

  app.get('/identity', (c) => {
    return c.json(loadIdentityDocument(config.dataDir))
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

  app.get('/tunnel/qr', async (c) => {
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
  })

  return app
}
