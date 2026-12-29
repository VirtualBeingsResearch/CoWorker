import { tr } from '@coworker/i18n'
import { PluginHostError } from '@coworker/plugin-sdk'
import type { Hono } from 'hono'
import type { AdminContext } from './context.js'

function decodePluginId(raw: string | undefined): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function registerPluginRoutes(app: Hono, ctx: AdminContext): void {
  const { config, pluginHost, audit } = ctx

  app.get('/plugins', (c) => {
    if (!pluginHost) {
      return c.json({
        plugins: [],
        external_allowed: config.plugins.allowExternal,
        host_enabled: false,
      })
    }
    return c.json({
      plugins: pluginHost.listStatuses(),
      external_allowed: config.plugins.allowExternal,
      host_enabled: true,
    })
  })

  app.post('/plugins/:id/enable', async (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    if (!id || !pluginHost.has(id)) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    try {
      const plugin = await pluginHost.enable(id)
      audit(c, 'plugin.enable', id)
      return c.json({ plugin })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit(c, 'plugin.enable', id, 'failed', message)
      const status = error instanceof PluginHostError && error.code === 'unknown_plugin' ? 404 : 400
      return c.json({ detail: tr('api.plugins.action_failed', { error: message }) }, status)
    }
  })

  app.post('/plugins/:id/disable', async (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    if (!id || !pluginHost.has(id)) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    const cascaded = pluginHost.previewDisable(id)
    try {
      const plugin = await pluginHost.disable(id)
      audit(c, 'plugin.disable', id)
      return c.json({ plugin, cascaded })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit(c, 'plugin.disable', id, 'failed', message)
      const status =
        error instanceof PluginHostError && error.code === 'unknown_plugin'
          ? 404
          : error instanceof PluginHostError && error.code === 'critical_plugin_protected'
            ? 409
            : 400
      return c.json({ detail: tr('api.plugins.action_failed', { error: message }) }, status)
    }
  })

  app.post('/plugins/:id/reload', async (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    if (!id || !pluginHost.has(id)) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    try {
      const plugin = await pluginHost.reload(id)
      audit(c, 'plugin.reload', id)
      return c.json({ plugin })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit(c, 'plugin.reload', id, 'failed', message)
      const status = error instanceof PluginHostError && error.code === 'unknown_plugin' ? 404 : 400
      return c.json({ detail: tr('api.plugins.action_failed', { error: message }) }, status)
    }
  })
}
