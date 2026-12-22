import {
  TriggerKindSchema,
  TriggerPolicyInputSchema,
  TriggerSpecInputSchema,
  type TriggerKind,
  type TriggerPolicyInput,
} from '@coworker/contracts'
import {
  prepareTriggerForCreate,
  redactTriggerRecordForRead,
  TriggerLimitError,
  TriggerValidationError,
  assertTriggerKindEnabled,
  validateRawTriggerEnums,
  validateTriggerSpecForCreate,
  webhookTriggerUrl,
} from '@coworker/core'
import { z } from 'zod'
import { type Hono } from 'hono'
import { type AdminContext } from './context.js'

const AlarmPatchPayloadSchema = z.object({
  status: z.enum(['paused', 'active']).optional(),
  message: z.string().min(1).optional(),
  policy: TriggerPolicyInputSchema.optional(),
  tags: z.array(z.string()).optional(),
})

export function registerAlarmsAndTasksRoutes(app: Hono, ctx: AdminContext): void {
  const {
    spriteFail,
    resolveAdminSubject,
    readSubjectTasks,
    readSubjectAlarms,
    subjectTriggerConfig,
    subjectWatchOptions,
    triggerEngineFor,
    supportedTriggerKinds,
    audit,
  } = ctx

  app.get('/alarms', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const rawStatus = c.req.query('status')
    let status: 'active' | 'paused' | 'all' | undefined
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus !== 'active' && rawStatus !== 'paused' && rawStatus !== 'all') {
        return c.json({ detail: `Invalid status filter: ${rawStatus}` }, 422)
      }
      status = rawStatus
    }
    const rawKind = c.req.query('kind')
    let kind: TriggerKind | undefined
    if (rawKind !== undefined && rawKind !== '') {
      const parsedKind = TriggerKindSchema.safeParse(rawKind)
      if (!parsedKind.success) {
        return c.json({ detail: `Unsupported trigger kind: ${rawKind}` }, 422)
      }
      kind = parsedKind.data
    }
    return c.json({
      alarms: readSubjectAlarms(resolved.subject, { status, kind }).map(redactTriggerRecordForRead),
      archived: resolved.subject.archived,
    })
  })

  app.post('/alarms', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: 'Expected a JSON object body' }, 422)
    }
    const message = typeof body['message'] === 'string' ? body['message'].trim() : ''
    if (!message) {
      return c.json({ detail: 'message is required' }, 422)
    }
    const requestedId = typeof body['alarm_id'] === 'string' ? body['alarm_id'].trim() : ''
    const tags = Array.isArray(body['tags'])
      ? body['tags'].filter((tag): tag is string => typeof tag === 'string')
      : undefined

    const rawTrigger = body['trigger']
    if (rawTrigger !== undefined && rawTrigger !== null) {
      try {
        validateRawTriggerEnums(rawTrigger)
      } catch (err) {
        if (err instanceof TriggerValidationError) {
          return c.json({ detail: err.message }, 422)
        }
        throw err
      }
      const parsedTrigger = TriggerSpecInputSchema.safeParse(rawTrigger)
      if (!parsedTrigger.success) {
        return c.json(
          { detail: 'Invalid trigger payload', issues: parsedTrigger.error.issues },
          422,
        )
      }
      const { trigger, webhookToken } = prepareTriggerForCreate(parsedTrigger.data)
      try {
        assertTriggerKindEnabled(trigger.kind, subjectTriggerConfig(subject))
      } catch (err) {
        if (err instanceof TriggerValidationError) {
          return c.json({ detail: err.message }, 422)
        }
        throw err
      }
      const supported = supportedTriggerKinds(subject)
      if (!supported.includes(trigger.kind)) {
        return c.json(
          {
            detail: `Unsupported trigger kind: ${trigger.kind}`,
            supported_kinds: supported,
          },
          422,
        )
      }
      let policy: TriggerPolicyInput | undefined
      if (body['policy'] !== undefined && body['policy'] !== null) {
        const parsedPolicy = TriggerPolicyInputSchema.safeParse(body['policy'])
        if (!parsedPolicy.success) {
          return c.json(
            { detail: 'Invalid trigger policy', issues: parsedPolicy.error.issues },
            422,
          )
        }
        const expiresAt = parsedPolicy.data.expires_at
        if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
          const expiresMs = Date.parse(expiresAt)
          if (!Number.isFinite(expiresMs)) {
            return c.json({ detail: 'policy.expires_at must be an ISO timestamp' }, 422)
          }
          if (expiresMs <= Date.now()) {
            return c.json({ detail: 'policy.expires_at is already in the past' }, 422)
          }
        }
        policy = parsedPolicy.data
      }
      try {
        const watchOptions = subjectWatchOptions(subject)
        validateTriggerSpecForCreate(trigger, new Date(), watchOptions)
        const record = subject.alarms.upsert({
          id: requestedId || null,
          message,
          trigger,
          policy,
          tags,
          workspaceRoot: watchOptions.workspaceRoot,
          allowOutsideWorkspace: watchOptions.allowOutsideWorkspace,
        })
        audit(c, 'alarm.create', record.id)
        return c.json({
          id: record.id,
          alarm: redactTriggerRecordForRead(record),
          ...(webhookToken
            ? {
                webhook_token: webhookToken,
                webhook_url: webhookTriggerUrl(webhookToken),
              }
            : {}),
        })
      } catch (err) {
        if (err instanceof TriggerValidationError) {
          return c.json({ detail: err.message }, 422)
        }
        if (err instanceof TriggerLimitError) {
          return c.json({ detail: `Too many active triggers (limit ${err.max})` }, 422)
        }
        throw err
      }
    }

    const rawTime = String(body['trigger_at'] ?? body['fire_at'] ?? '').trim()
    if (!rawTime) {
      return c.json({ detail: 'trigger_at and message are required' }, 422)
    }
    const fireAt = new Date(rawTime)
    if (Number.isNaN(fireAt.getTime())) {
      return c.json({ detail: 'Invalid trigger_at timestamp' }, 422)
    }
    const repeatSeconds =
      typeof body['repeat_seconds'] === 'number' && Number.isFinite(body['repeat_seconds'])
        ? Math.trunc(body['repeat_seconds'])
        : null
    const record = subject.alarms.set(fireAt, message, repeatSeconds, requestedId || null)
    audit(c, 'alarm.create', record.id)
    // The legacy projection has no trigger spec and therefore no headers.
    return c.json({ id: record.id, alarm: record })
  })

  app.patch('/alarms/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as unknown
    const parsed = AlarmPatchPayloadSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ detail: 'Invalid alarm payload', issues: parsed.error.issues }, 422)
    }
    const id = c.req.param('id')
    if (!subject.alarms.get(id)) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    const expiresAt = parsed.data.policy?.expires_at
    if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
      const expiresMs = Date.parse(expiresAt)
      if (!Number.isFinite(expiresMs)) {
        return c.json({ detail: 'policy.expires_at must be an ISO timestamp' }, 422)
      }
      if (expiresMs <= Date.now()) {
        return c.json({ detail: 'policy.expires_at is already in the past' }, 422)
      }
    }
    const updated = subject.alarms.update(id, parsed.data)
    if (!updated) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    audit(c, 'alarm.update', id)
    return c.json({ id, alarm: redactTriggerRecordForRead(updated) })
  })

  app.post('/alarms/:id/test', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const id = c.req.param('id')
    const record = subject.alarms.get(id)
    if (!record) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    const engine = triggerEngineFor(subject)
    if (!engine || !engine.triggerTest(id)) {
      return c.json({ detail: 'Not Found' }, 404)
    }
    audit(c, 'alarm.test', id)
    return c.json({ id, tested: true, alarm: redactTriggerRecordForRead(record) })
  })

  app.delete('/alarms/:id', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.alarms) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const id = c.req.param('id')
    const ok = subject.alarms.cancel(id)
    if (ok) {
      audit(c, 'alarm.delete', id)
      return c.json({ deleted: true, cancelled: true })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.get('/tasks', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    return c.json({
      tasks: readSubjectTasks(resolved.subject),
      archived: resolved.subject.archived,
    })
  })

  app.post('/tasks', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (subject.kind === 'sprite' && !subject.tasks) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    if (!subject.tasks) return c.json({ detail: 'Task store not configured' }, 503)
    const body = (await c.req.json().catch(() => null)) as {
      description?: string
      details?: string
    } | null
    const desc = typeof body?.description === 'string' ? body.description.trim() : ''
    if (!desc) return c.json({ detail: 'description is required' }, 422)
    const task = subject.tasks.create(desc, typeof body?.details === 'string' ? body.details : '')
    audit(c, 'task.create', task.id)
    return c.json(task)
  })

  app.patch('/tasks/:task_id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (subject.kind === 'sprite' && !subject.tasks) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    if (!subject.tasks) return c.json({ detail: 'Task store not configured' }, 503)
    const taskId = c.req.param('task_id')
    const body = (await c.req.json().catch(() => null)) as {
      description?: string
      details?: string
      status?: 'pending' | 'in_progress' | 'completed' | 'cancelled'
    } | null
    const updated = subject.tasks.update(taskId, {
      ...(typeof body?.description === 'string' ? { description: body.description } : {}),
      ...(typeof body?.details === 'string' ? { details: body.details } : {}),
      ...(body?.status ? { status: body.status } : {}),
    })
    if (!updated) return c.json({ detail: 'Task not found' }, 404)
    audit(c, 'task.update', taskId)
    return c.json(updated)
  })

  app.delete('/tasks/:task_id', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (subject.kind === 'sprite' && !subject.tasks) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    if (!subject.tasks) return c.json({ detail: 'Task store not configured' }, 503)
    const taskId = c.req.param('task_id')
    if (!subject.tasks.delete(taskId)) {
      return c.json({ detail: 'Task not found' }, 404)
    }
    audit(c, 'task.delete', taskId)
    return c.json({ deleted: true })
  })
}
