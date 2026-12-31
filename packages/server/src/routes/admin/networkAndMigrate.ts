import { runMigrationPreflight } from '@coworker/migrate'
import { z } from 'zod'
import { type Hono } from 'hono'
import { type AdminContext } from './context.js'

const RotateTokenPayloadSchema = z.object({
  token: z.string().min(8),
  explicit: z.boolean().optional(),
})

export function registerNetworkAndMigrateRoutes(app: Hono, ctx: AdminContext): void {
  const { config, tokens, audit } = ctx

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
}
