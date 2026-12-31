import { tr } from '@coworker/i18n'
import { PluginHostError } from '@coworker/plugin-sdk'
import type { Hono } from 'hono'
import { buildReleaseInfoFromEntry, type AdminSseEvent } from '../../plugins/webUiRegistry.js'
import type { AdminContext } from './context.js'

const SSE_HEARTBEAT_MS = 25_000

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
  const { config, pluginHost, webUiRegistry, audit } = ctx
  const releaseInfo =
    ctx.options.releaseInfo ?? webUiRegistry?.release ?? buildReleaseInfoFromEntry()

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

  app.get('/plugins/ui-manifest', (c) => {
    if (!webUiRegistry) {
      return c.json({
        webApiVersion: 1,
        surface: 'admin',
        principal: 'admin',
        release: releaseInfo,
        plugins: [],
      })
    }
    c.header('Cache-Control', 'no-store')
    return c.json(webUiRegistry.buildManifest({ surface: 'admin', principal: 'admin' }))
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

  app.get('/events', (c) => {
    const encoder = new TextEncoder()
    let cleanup: (() => void) | null = null
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        const writeRaw = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            dispose()
          }
        }
        const writeEvent = (event: AdminSseEvent) => {
          writeRaw(`data: ${JSON.stringify(event)}\n\n`)
        }
        const heartbeat = setInterval(() => {
          writeRaw(': ping\n\n')
        }, SSE_HEARTBEAT_MS)
        if (typeof heartbeat.unref === 'function') heartbeat.unref()
        const unsubscribe = webUiRegistry ? webUiRegistry.subscribeEvents(writeEvent) : () => {}
        const onAbort = () => dispose()
        const dispose = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          c.req.raw.signal.removeEventListener('abort', onAbort)
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        }
        cleanup = dispose
        if (c.req.raw.signal.aborted) {
          dispose()
          return
        }
        c.req.raw.signal.addEventListener('abort', onAbort, { once: true })
        writeEvent({ type: 'hello', release: webUiRegistry?.release ?? releaseInfo })
      },
      cancel() {
        cleanup?.()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })
}
