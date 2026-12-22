import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  bubbleToDict,
  bubbleToSnapshotEvent,
  completedBubbleSummaries,
  DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
  Identity,
  InteractionLogStore,
  isHostControlParticipant,
  isValidSpriteId,
  readBubbleLog,
  SPRITE_MANDATORY_PROMPT_VARIABLES,
  SpriteSystemPromptBuilder,
  spriteIdentityDir,
  spriteLogsDir,
  SPRITE_SYSTEM_PROMPT_VARIABLES,
  tr,
} from '@coworker/core'
import { type Hono } from 'hono'
import {
  SAFE_BUBBLE_ID,
  adminText,
  adminStringList,
  formatInteractionContextItems,
} from './helpers.js'
import { type AdminContext } from './context.js'

export function registerSpritesAndSubconsciousRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    sprites,
    spriteListItem,
    spriteDetailItem,
    spriteIdParam,
    spriteErrorBody,
    spriteErrorStatus,
    spriteFail,
    resolveAdminSubject,
    audit,
    spriteIdentityView,
    spriteConversationRequest,
    spriteConversationErrorStatus,
  } = ctx

  app.get('/sprites', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    return c.json({ sprites: sprites.list().map((manifest) => spriteListItem(manifest)) })
  })

  app.post('/sprites', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const name = adminText(body['name'])
    if (!name) return c.json({ detail: tr('sprite.name_required') }, 400)
    const role = adminText(body['role'])
    if (!role) return c.json({ detail: tr('sprite.role_required') }, 400)
    const spriteId = adminText(body['sprite_id'])
    if (spriteId && !isValidSpriteId(spriteId)) {
      return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    }
    const palaces = adminStringList(body['palaces'])
    const authorized = adminStringList(body['authorized_participants'])
    if (palaces === null || authorized === null) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    for (const participant of authorized) {
      if (isHostControlParticipant(participant)) {
        return c.json(spriteFail('api.admin.sprite_authorize_control', { participant }), 400)
      }
    }
    if (spriteId && sprites.getManifest(spriteId)) {
      return c.json(spriteFail('api.admin.sprite_exists'), 409)
    }
    const activeCount = sprites.list().filter((manifest) => manifest.status !== 'archived').length
    if (activeCount >= sprites.maxActiveSprites) {
      return c.json(spriteFail('api.admin.sprite_capacity'), 409)
    }
    const thinkingEffort = adminText(body['thinking_effort'])
    try {
      const handle = sprites.create({
        id: spriteId || undefined,
        name,
        nameMeaning: adminText(body['name_meaning']) || undefined,
        role,
        systemPromptOverlay: adminText(body['system_prompt_overlay']) || undefined,
        promptTemplate: adminText(body['prompt_template']) || undefined,
        provider: adminText(body['provider']) || undefined,
        model: adminText(body['model']) || undefined,
        thinkingEffort: thinkingEffort || null,
        palaces,
        workspacePath: adminText(body['workspace_path']) || undefined,
        authorizedParticipants: authorized,
      })
      audit(c, 'sprite.create', handle.manifest.id)
      return c.json({ sprite: spriteListItem(handle.manifest) }, 201)
    } catch (err) {
      return c.json(spriteErrorBody(err), spriteErrorStatus(err))
    }
  })

  app.get('/sprites/:sprite_id', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    return c.json({ sprite: spriteDetailItem(manifest) })
  })

  /** Changes the name, what it means, the role, and the prompt texts of a sprite. */
  app.patch('/sprites/:sprite_id', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const has = (key: string): boolean => typeof body[key] === 'string'
    try {
      const updated = sprites.update(id, {
        ...(has('name') ? { name: adminText(body['name']) } : {}),
        ...(has('name_meaning') ? { nameMeaning: adminText(body['name_meaning']) } : {}),
        ...(has('role') ? { role: adminText(body['role']) } : {}),
        ...(has('system_prompt_overlay')
          ? { systemPromptOverlay: String(body['system_prompt_overlay']) }
          : {}),
        ...(has('prompt_template') ? { promptTemplate: String(body['prompt_template']) } : {}),
        ...(has('provider') ? { provider: adminText(body['provider']) } : {}),
        ...(has('model') ? { model: adminText(body['model']) } : {}),
        ...(body['thinking_effort'] !== undefined
          ? {
              thinkingEffort:
                body['thinking_effort'] === null
                  ? null
                  : adminText(body['thinking_effort']) || null,
            }
          : {}),
      })
      audit(c, 'sprite.update', id)
      return c.json({ sprite: spriteListItem(updated) })
    } catch (err) {
      const status =
        err instanceof Error && err.message === tr('sprite.not_found', { id }) ? 404 : undefined
      return c.json(spriteErrorBody(err), status ?? spriteErrorStatus(err))
    }
  })

  /** The sprite's prompt: its template, the rendered result, and per-section previews. */
  app.get('/sprites/:sprite_id/system-prompt', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    const liveBuilder = sprites.get(id)?.runtime.systemPromptBuilder ?? null
    const preview = sprites.previewPrompt(id)
    const content = liveBuilder ? liveBuilder.build() : ''
    const rendered = preview?.content ?? content
    const sections = preview?.sections ?? []
    return c.json({
      template: manifest.prompt_template,
      rendered,
      sections,
      content,
      characters: content.length,
      lines: content ? content.split(/\r?\n/).length : 0,
      active_template:
        liveBuilder instanceof SpriteSystemPromptBuilder
          ? liveBuilder.activeTemplate
          : preview?.activeTemplate || DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
      desired_template: manifest.prompt_template || DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
      default_template: DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE,
      variables: [...SPRITE_SYSTEM_PROMPT_VARIABLES],
      content_variables: SPRITE_SYSTEM_PROMPT_VARIABLES.map((name) => `${name}_CONTENT`),
      mandatory_variables: [...SPRITE_MANDATORY_PROMPT_VARIABLES],
      section_previews: sections,
      custom: manifest.prompt_template.trim() !== '',
      // A sprite's prompt is rebuilt on its next turn, never at a restart.
      prompt_pending_restart: false,
    })
  })

  /** Replaces the sprite's prompt template; an empty body field returns the default layout. */
  app.put('/sprites/:sprite_id/system-prompt', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    if (typeof body['template'] !== 'string') {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const updated = sprites.update(id, { promptTemplate: body['template'] })
      audit(c, 'sprite.system_prompt', id)
      return c.json({ template: updated.prompt_template, manifest: updated })
    } catch (err) {
      const status =
        err instanceof Error && err.message === tr('sprite.not_found', { id }) ? 404 : undefined
      return c.json(spriteErrorBody(err), status ?? spriteErrorStatus(err))
    }
  })

  app.get('/sprites/:sprite_id/identity', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    return c.json(spriteIdentityView(manifest))
  })

  /** Name, role, overlay, and legacy identity fields; the prompt is rebuilt at once. */
  app.put('/sprites/:sprite_id/identity', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    try {
      const has = (key: string): boolean => typeof body[key] === 'string'
      const updated = sprites.update(id, {
        ...(has('name') ? { name: adminText(body['name']) } : {}),
        ...(has('name_meaning') ? { nameMeaning: adminText(body['name_meaning']) } : {}),
        ...(has('role') ? { role: adminText(body['role']) } : {}),
        ...(has('system_prompt_overlay')
          ? { systemPromptOverlay: String(body['system_prompt_overlay']) }
          : {}),
      })
      const personality =
        [body['personality'], body['content'], body['persona']].find(
          (value) => typeof value === 'string',
        ) ?? (has('current_location') || has('location') ? undefined : null)
      if (typeof personality === 'string' || has('current_location') || has('location')) {
        const patch: { personality?: string; current_location?: string } = {}
        if (typeof personality === 'string') patch.personality = personality
        const location =
          typeof body['current_location'] === 'string' ? body['current_location'] : body['location']
        if (typeof location === 'string') patch.current_location = location
        new Identity(spriteIdentityDir(config.dataDir, id)).update(patch)
        sprites.get(id)?.runtime.systemPromptBuilder?.refresh()
      }
      audit(c, 'sprite.identity', id)
      return c.json(spriteIdentityView(updated))
    } catch (err) {
      const status =
        err instanceof Error && err.message === tr('sprite.not_found', { id }) ? 404 : undefined
      return c.json(spriteErrorBody(err), status ?? spriteErrorStatus(err))
    }
  })

  app.post('/sprites/:sprite_id/transfer', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const request = await spriteConversationRequest(c, (body, status) => c.json(body, status))
    if (!(request instanceof Object) || 'status' in request) return request as Response
    const { id, participant, conversation, note } = request
    if (!participant) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const updated = await sprites.transferParticipant(
        id,
        { participant_id: participant, conversation_id: conversation },
        { handoverNote: note },
      )
      audit(c, 'sprite.transfer', id, 'ok', participant)
      return c.json({ sprite: spriteListItem(updated) })
    } catch (err) {
      return c.json(spriteErrorBody(err), spriteConversationErrorStatus(err, id))
    }
  })

  app.post('/sprites/:sprite_id/release', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const request = await spriteConversationRequest(c, (body, status) => c.json(body, status))
    if (!(request instanceof Object) || 'status' in request) return request as Response
    const { id, participant, conversation } = request
    if (!participant) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const updated = await sprites.releaseParticipant(id, {
        participant_id: participant,
        conversation_id: conversation,
      })
      audit(c, 'sprite.release', id, 'ok', participant)
      return c.json({ sprite: spriteListItem(updated) })
    } catch (err) {
      return c.json(spriteErrorBody(err), spriteConversationErrorStatus(err, id))
    }
  })

  app.post('/sprites/:sprite_id/archive', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    if (manifest.status === 'archived') {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const archived = await sprites.archive(id)
    audit(c, 'sprite.archive', id)
    return c.json({ sprite: spriteListItem(archived) })
  })

  app.post('/sprites/:sprite_id/unarchive', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    if (manifest.status !== 'archived') {
      return c.json(spriteFail('api.admin.sprite_not_archived'), 409)
    }
    try {
      const handle = sprites.unarchive(id)
      audit(c, 'sprite.unarchive', id)
      return c.json({ sprite: spriteListItem(handle.manifest) })
    } catch (err) {
      // The active-sprite cap, an unknown provider: a conflict with the current setup.
      return c.json(spriteErrorBody(err), 409)
    }
  })

  /**
   * Wakes a passively sleeping sprite for one more round, the sprite
   * counterpart of `POST /resume` for the main line: it queues no message and
   * opens the round with a single `<heartbeat>` — the main line's own idle
   * signal — so a passive sprite, which has no idle tick, still gets a prompt.
   * The sleeping strip on the sprite's detail view is where the caretaker sees
   * the state and the matching button.
   */
  app.post('/sprites/:sprite_id/resume', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    if (manifest.status === 'archived') {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const handle = sprites.get(id)
    if (!handle) return c.json(spriteFail('api.admin.sprite_not_loaded', { sprite: id }), 409)
    const runtime = handle.runtime
    // Whether the loop is parked in a rest that this call wakes; only a real
    // wake supplies the heartbeat, since an awake loop needs no prompt.
    const resumed = runtime.state.is_running && runtime.state.is_sleeping
    runtime.resume({ tick: resumed })
    audit(c, 'sprite.resume', id, 'ok', `resumed=${resumed}`)
    return c.json({ resumed, sprite: spriteListItem(handle.manifest) })
  })

  app.post('/sprites/:sprite_id/authorize', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const manifest = sprites.getManifest(id)
    if (!manifest) return c.json(spriteFail('api.admin.sprite_missing'), 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const action = adminText(body['action'])
    if (action !== 'grant' && action !== 'revoke') {
      return c.json(spriteFail('api.admin.sprite_authorize_invalid_action'), 400)
    }
    const participant = adminText(body['participant_id'])
    if (!participant) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    if (isHostControlParticipant(participant)) {
      return c.json(spriteFail('api.admin.sprite_authorize_control', { participant }), 400)
    }
    const next =
      action === 'grant'
        ? [...new Set([...manifest.authorized_participants, participant])]
        : manifest.authorized_participants.filter((item) => item !== participant)
    const updated = sprites.updateAuthorizedParticipants(id, next)
    audit(c, `sprite.authorize.${action}`, id, 'ok', participant)
    return c.json({ sprite: spriteListItem(updated) })
  })

  app.get('/sprites/:sprite_id/logs', (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const id = spriteIdParam(c.req.param('sprite_id'))
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    if (!sprites.getManifest(id)) {
      return c.json(spriteFail('api.admin.sprite_missing'), 404)
    }
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.trunc(rawLimit))) : 100
    const entries = new InteractionLogStore(spriteLogsDir(config.dataDir, id)).readTail(limit)
    return c.json({ entries: formatInteractionContextItems(entries) })
  })

  app.get('/subconscious', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawLimit = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50
    const rawOffset = Number(c.req.query('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const targetBubbleId = c.req.query('bubble_id')
    if (targetBubbleId !== undefined && !SAFE_BUBBLE_ID.test(targetBubbleId)) {
      return c.json({ detail: 'Subconscious record not found' }, 404)
    }

    const byLogId = new Map<string, Record<string, unknown>>()
    for (const [mode, bid] of Object.entries(subject.subconscious?.getActiveByMode() ?? {})) {
      if (!bid) continue
      const bubble = subject.bubbles?.store.get(bid)
      if (!bubble) continue
      const logId = `${bubble.id}_${mode}`
      byLogId.set(logId, {
        ...bubbleToDict(bubble),
        log_id: logId,
        mode,
      })
    }
    const subconsciousLogDir = path.join(subject.logsDir, 'subconscious', 'bubbles')
    for (const summary of completedBubbleSummaries(subconsciousLogDir)) {
      byLogId.set(summary.log_id, { ...summary })
    }

    let items = [...byLogId.values()].sort((a, b) =>
      String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
    )
    if (targetBubbleId !== undefined) {
      items = items.filter((item) => String(item['log_id'] ?? item['id'] ?? '') === targetBubbleId)
    }
    return c.json({
      bubbles: items.slice(offset, offset + limit),
      total: items.length,
      has_more: offset + limit < items.length,
    })
  })

  app.get('/subconscious/:log_id/history', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const logId = c.req.param('log_id')
    if (!SAFE_BUBBLE_ID.test(logId)) {
      return c.json({ detail: 'Subconscious record not found' }, 404)
    }
    const logPath = path.join(subject.logsDir, 'subconscious', 'bubbles', `${logId}.jsonl`)
    if (existsSync(logPath)) {
      return c.json({ bubble_id: logId, events: readBubbleLog(logPath) })
    }
    for (const [mode, bid] of Object.entries(subject.subconscious?.getActiveByMode() ?? {})) {
      if (!bid || `${bid}_${mode}` !== logId) continue
      const live = subject.bubbles?.store.get(bid)
      if (live) {
        return c.json({ bubble_id: logId, events: [bubbleToSnapshotEvent(live)] })
      }
    }
    return c.json({ detail: 'Subconscious record not found' }, 404)
  })
}
