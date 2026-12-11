/**
 * The routes a host mounts for the modules, written once so that every host
 * answers the same way.
 *
 * Two things are asked of several modules at once, and so belong to none of
 * them: the cards of a batch of objects, and the references around one. And
 * one thing arrives from outside the platform altogether — a system's report
 * posted to a Space's webhook. That is answered before anyone is asked who
 * they are: a report is shown to be the system's own, or refused.
 *
 * Who sent a request is the host's to say. These routes are given `authenticate`
 * and never read a credential themselves.
 */
import type { Context } from 'hono'
import { Hono } from 'hono'
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import type { ObjectGraphService } from './graph.js'
import { platformOnError, readJsonBody, requestIdMiddleware } from '../http.js'
import type { ModuleRegistry, ObjectAccess } from './modules.js'
import { formatCanonicalUri, parseObjectUri, withoutRoutingHint } from '../uri.js'
import type { WebhookOutcome, WebhookReceipt } from '../work/webhook.js'

/** A canonical URI is at most 256 characters; a share link adds a routing hint to it. */
const URI_MAX = 512
const CARDS_MAX = 100

export interface ObjectRoutesDependencies {
  modules: Pick<ModuleRegistry, 'resolveCards'>
  graph: Pick<ObjectGraphService, 'graph'>
  access: Pick<ObjectAccess, 'can'>
  /** Who sent the request. A host answers `unauthorized` itself for a request that is not signed in. */
  authenticate: (c: Context) => Promise<ActorContext>
  onUnexpected?: (error: unknown) => void
}

/** `POST /objects/resolve-cards` and `GET /objects/graph`. */
export function objectRoutes(deps: ObjectRoutesDependencies): Hono {
  const app = new Hono()
  app.use('*', requestIdMiddleware())
  app.onError(platformOnError(deps.onUnexpected))

  app.post('/objects/resolve-cards', async (c) => {
    const actor = await deps.authenticate(c)
    const body = await readJsonBody(c)
    const asked = body['uris']
    if (!Array.isArray(asked) || !asked.length || asked.length > CARDS_MAX)
      throw PlatformError.invalid(
        'uris',
        Array.isArray(asked) ? (asked.length ? 'too_many' : 'empty') : 'not_a_list',
      )
    const uris = asked.map((uri, at) => {
      if (typeof uri !== 'string' || !uri.length || uri.length > URI_MAX)
        throw PlatformError.invalid(`uris.${at}`, 'not_an_object_uri')
      return uri
    })
    return c.json({ cards: await deps.modules.resolveCards(uris, actor) })
  })

  app.get('/objects/graph', async (c) => {
    const actor = await deps.authenticate(c)
    const uri = c.req.query('uri') ?? ''
    const object = uri.length <= URI_MAX ? parseObjectUri(withoutRoutingHint(uri)) : null
    if (!object) throw PlatformError.invalid('uri', 'not_an_object_uri')
    const canonical = formatCanonicalUri(object)
    // An account that may not see the object is told that it may not, and nothing about the object.
    if (!(await deps.access.can(actor, canonical, 'view'))) throw PlatformError.denied('view')
    const edges = await deps.graph.graph(object.space_id, canonical, (other) =>
      deps.access.can(actor, other, 'view').catch(() => false),
    )
    return c.json({ uri: canonical, edges })
  })
  return app
}

export interface WebhookRoutesDependencies {
  receive: (receipt: WebhookReceipt) => Promise<WebhookOutcome>
  onUnexpected?: (error: unknown) => void
}

/**
 * `POST /webhooks/:provider/:spaceId`: where a system posts what it has to
 * tell a Space. A report is read once; one that was read before is answered
 * the same way as the first time, so that the system stops sending it.
 */
export function webhookRoutes(deps: WebhookRoutesDependencies): Hono {
  const app = new Hono()
  app.use('*', requestIdMiddleware())
  app.onError(platformOnError(deps.onUnexpected))
  app.post('/webhooks/:provider/:spaceId', async (c) => {
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(c.req.header()))
      if (value !== undefined)
        headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value
    const outcome = await deps.receive({
      provider: c.req.param('provider'),
      space_id: c.req.param('spaceId'),
      headers,
      body: new Uint8Array(await c.req.arrayBuffer()),
    })
    return c.json({ result: outcome })
  })
  return app
}
