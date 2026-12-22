import { tr, TunnelError } from '@coworker/core'
import { runMigrationPreflight } from '@coworker/migrate'
import { z } from 'zod'
import { type Hono } from 'hono'
import { type AdminContext } from './context.js'

const RotateTokenPayloadSchema = z.object({
  token: z.string().min(8),
  explicit: z.boolean().optional(),
})

export function registerNetworkAndMigrateRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    tokens,
    relayClient,
    tunnelManager,
    audit,
    tunnelPrerequisites,
    checkTunnelPrerequisites,
    persistTunnelSettings,
    serveQr,
    getTunnelUrl,
  } = ctx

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
      const url = (getTunnelUrl?.() ?? '').trim()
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

  app.get('/tunnel/qr', (c) => serveQr(c))
  app.get('/tunnel/qr.png', (c) => serveQr(c))
}
