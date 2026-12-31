import { tr } from '@coworker/core'
import { Hono } from 'hono'
import { adminTokenMatches } from './routes/admin/helpers.js'
import { createAdminContext, type AdminRouterOptions } from './routes/admin/context.js'
import { registerSessionAndOverviewRoutes } from './routes/admin/sessionAndOverview.js'
import { registerConfigAndChannelsRoutes } from './routes/admin/configAndChannels.js'
import { registerModelRoutes } from './routes/admin/models.js'
import { registerMemoryRoutes } from './routes/admin/memory.js'
import { registerMemoryMigrationRoutes } from './routes/admin/memoryMigration.js'
import { registerAlarmsAndTasksRoutes } from './routes/admin/alarmsAndTasks.js'
import { registerBubblesRoutes } from './routes/admin/bubbles.js'
import { registerSpritesAndSubconsciousRoutes } from './routes/admin/spritesAndSubconscious.js'
import { registerBackupsAndDiagnosticsRoutes } from './routes/admin/backupsAndDiagnostics.js'
import { registerPersonsRoutes } from './routes/admin/persons.js'
import { registerContentAndIdentityRoutes } from './routes/admin/contentAndIdentity.js'
import { registerNetworkAndMigrateRoutes } from './routes/admin/networkAndMigrate.js'
import { registerPluginRoutes } from './routes/admin/plugins.js'

export type { AdminRouterOptions } from './routes/admin/context.js'
export {
  serializeMemoryMigrationProgress,
  serializeMemoryMigrationSnapshot,
} from './routes/admin/memoryMigration.js'

export function createAdminRouter(options: AdminRouterOptions): Hono {
  const ctx = createAdminContext(options)
  const { adminToken, audit } = ctx

  const app = new Hono()

  // Python `require_admin`: without a configured token the console cannot be
  // used at all (503); a missing Bearer token is a challenge (401) and a wrong
  // one is a rejection (403).
  app.use('*', async (c, next) => {
    if (!adminToken) {
      return c.json({ detail: tr('api.auth.admin_token_unconfigured') }, 503)
    }
    const authorization = c.req.header('authorization')
    if (!authorization?.startsWith('Bearer ')) {
      audit(c, 'auth.denied', c.req.path, 'failed', 'Missing admin token')
      return c.json({ detail: tr('api.auth.admin_token_missing') }, 401)
    }
    if (!adminTokenMatches(authorization.slice('Bearer '.length), adminToken)) {
      audit(c, 'auth.denied', c.req.path, 'failed', 'Invalid admin token')
      return c.json({ detail: tr('api.auth.admin_token_invalid') }, 403)
    }
    await next()
  })

  registerSessionAndOverviewRoutes(app, ctx)
  registerConfigAndChannelsRoutes(app, ctx)
  registerModelRoutes(app, ctx)
  registerMemoryRoutes(app, ctx)
  registerMemoryMigrationRoutes(app, ctx)
  registerAlarmsAndTasksRoutes(app, ctx)
  registerBubblesRoutes(app, ctx)
  registerSpritesAndSubconsciousRoutes(app, ctx)
  registerBackupsAndDiagnosticsRoutes(app, ctx)
  registerPersonsRoutes(app, ctx)
  registerContentAndIdentityRoutes(app, ctx)
  registerNetworkAndMigrateRoutes(app, ctx)
  registerPluginRoutes(app, ctx)

  // Dynamic plugin admin routes always inherit the top-level admin Bearer gate
  // and run after all pinned core admin routes so route order never shifts.
  app.all('*', async (c, next) => {
    if (!ctx.pluginDispatchers || ctx.pluginDispatchers.adminHttp.size === 0) {
      await next()
      return
    }
    const rawPath = c.req.path
    const subPath = rawPath.startsWith('/api/admin/')
      ? rawPath.slice('/api/admin'.length)
      : rawPath === '/api/admin'
        ? '/'
        : rawPath
    const bindings = c.env as
      | {
          incoming?: { socket?: { remoteAddress?: string } }
          server?: { incoming?: { socket?: { remoteAddress?: string } } }
        }
      | undefined
    const remoteAddress =
      bindings?.incoming?.socket?.remoteAddress ?? bindings?.server?.incoming?.socket?.remoteAddress
    const response = await ctx.pluginDispatchers.adminHttp.dispatch(c.req.raw, {
      pathname: subPath,
      ...(remoteAddress ? { remoteAddress } : {}),
      audit: (action, target, status, detail) => audit(c, action, target, status, detail),
    })
    if (response) return response
    await next()
  })

  return app
}
