import { effectiveCommunicationToken, tr } from '@coworker/core'
import { type Hono } from 'hono'
import {
  applyAdminConfigPatch,
  buildAdminConfigSnapshot,
  EXTRA_TOKEN_NAME_RE,
  RESERVED_EXTRA_TOKEN_NAMES,
} from '../../adminConfigSnapshot.js'
import { type AdminContext } from './context.js'

export function registerConfigAndChannelsRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    runtime,
    tokens,
    channels,
    weixinManager,
    inheritedConfig,
    adminToken,
    pendingRestartReasons,
    configPatchHooks,
    configErrorResponse,
    audit,
  } = ctx

  app.get('/channels', (c) => {
    return c.json({ channels: channels?.listStatus() ?? [] })
  })

  const resolveChannelManagement = (channelName: string) => {
    const dynamic = channels?.getManagement(channelName)
    if (dynamic) return dynamic
    if (
      channelName === 'weixin' &&
      weixinManager &&
      !ctx.pluginHost?.has('builtin:channel-weixin')
    ) {
      return weixinManager
    }
    return undefined
  }

  app.get('/channels/:channel_name/management', (c) => {
    const channelName = c.req.param('channel_name')
    const provider = resolveChannelManagement(channelName)
    if (provider) {
      return c.json(provider.managementSnapshot())
    }
    return c.json({ detail: `Channel management unavailable: ${channelName}` }, 404)
  })

  app.post('/channels/:channel_name/management/:command', async (c) => {
    const channelName = c.req.param('channel_name')
    const command = c.req.param('command')
    const provider = resolveChannelManagement(channelName)
    if (provider) {
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
      try {
        const result = await provider.executeManagementCommand(command, body ?? {})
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
        pluginSecretDescriptors: ctx.pluginHost?.listSecretConfigDescriptors(),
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
}
