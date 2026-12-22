import { type Hono } from 'hono'
import { type AdminContext } from './context.js'

export function registerPersonsRoutes(app: Hono, ctx: AdminContext): void {
  const { runtime, audit } = ctx

  app.get('/persons', (c) => c.json({ persons: runtime.persons?.list() ?? [] }))

  app.post('/persons', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const body = (await c.req.json().catch(() => null)) as {
      display_name?: string
      notes?: string[]
      aliases?: Array<{
        participant_id: string
        conversation_id?: string | null
        channel?: string
        notes?: string[]
      }>
    } | null
    if (!body || typeof body !== 'object') return c.json({ detail: 'Invalid JSON body' }, 422)
    const person = runtime.persons.create({
      display_name: body.display_name ?? '',
      notes: Array.isArray(body.notes) ? body.notes : [],
      aliases: Array.isArray(body.aliases) ? body.aliases : [],
    })
    audit(c, 'person.create', person.person_id)
    return c.json(person)
  })

  app.get('/persons/:person_id', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const person = runtime.persons.get(c.req.param('person_id'))
    if (!person) return c.json({ detail: 'Person not found' }, 404)
    return c.json(person)
  })

  app.patch('/persons/:person_id', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const body = (await c.req.json().catch(() => null)) as {
      display_name?: string | null
      notes?: string[] | null
      aliases?: Array<{
        participant_id: string
        conversation_id?: string | null
        channel?: string
        notes?: string[]
      }> | null
    } | null
    if (!body || typeof body !== 'object') return c.json({ detail: 'Invalid JSON body' }, 422)
    const updated = runtime.persons.update(personId, body)
    if (!updated) return c.json({ detail: 'Person not found' }, 404)
    audit(c, 'person.update', personId)
    return c.json(updated)
  })

  app.delete('/persons/:person_id', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const deleted = runtime.persons.delete(personId)
    if (!deleted) return c.json({ detail: 'Person not found' }, 404)
    audit(c, 'person.delete', personId)
    return c.json({ deleted: true })
  })

  app.post('/persons/:person_id/merge', async (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const body = (await c.req.json().catch(() => null)) as { other_person_id?: string } | null
    const otherId = body?.other_person_id?.trim() ?? ''
    if (!otherId) return c.json({ detail: 'other_person_id is required' }, 400)
    const merged = runtime.persons.merge(personId, otherId)
    if (!merged) return c.json({ detail: 'Invalid merge target' }, 400)
    audit(c, 'person.merge', personId, 'ok', `merged=${otherId}`)
    return c.json(merged)
  })

  app.get('/persons/:person_id/card', (c) => {
    if (!runtime.persons) return c.json({ detail: 'Persona store unavailable' }, 503)
    const personId = c.req.param('person_id')
    const person = runtime.persons.get(personId)
    if (!person) return c.json({ detail: 'Person not found' }, 404)
    return c.json({ person_id: personId, content: runtime.persons.renderCard(person) })
  })
}
