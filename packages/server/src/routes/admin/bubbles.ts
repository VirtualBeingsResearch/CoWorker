import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  bubbleToDict,
  bubbleToSnapshotEvent,
  completedBubbleSummaries,
  promoteBubbleToSprite,
  readBubbleLog,
  SpritePromotionError,
  tr,
} from '@coworker/core'
import { type Hono } from 'hono'
import { SAFE_BUBBLE_ID, adminText, adminStringList } from './helpers.js'
import { type AdminContext } from './context.js'

export function registerBubblesRoutes(app: Hono, ctx: AdminContext): void {
  const { sprites, spriteListItem, spriteErrorBody, spriteFail, resolveAdminSubject, audit } = ctx

  app.get('/bubbles', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawLimit = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50
    const rawOffset = Number(c.req.query('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0
    const targetBubbleId = c.req.query('bubble_id')
    if (targetBubbleId !== undefined && !SAFE_BUBBLE_ID.test(targetBubbleId)) {
      return c.json({ detail: 'Bubble record not found' }, 404)
    }

    const normalLogDir = path.join(subject.logsDir, 'bubbles')
    const subconsciousLogDir = path.join(subject.logsDir, 'subconscious', 'bubbles')
    const normalSummaries = completedBubbleSummaries(normalLogDir)
    const subconsciousSummaries = completedBubbleSummaries(subconsciousLogDir)

    const subconsciousIds = new Set<string>(subconsciousSummaries.map((s) => s.id))
    for (const bid of Object.values(subject.subconscious?.getActiveByMode() ?? {})) {
      if (bid) subconsciousIds.add(bid)
    }

    const byId = new Map<string, Record<string, unknown>>()
    for (const b of subject.bubbles?.store.listAll() ?? []) {
      if (subconsciousIds.has(b.id) || b.mode) continue
      byId.set(b.id, bubbleToDict(b))
    }
    for (const b of subject.bubbles?.list() ?? []) {
      if (subconsciousIds.has(b.id) || byId.has(b.id)) continue
      byId.set(b.id, {
        ...b,
        provider: '',
        model: '',
        cycles_used: 0,
        max_cycles: 0,
        participant_id: '',
        conversation_id: '',
        handoff_transparency: false,
        resume_count: 0,
        palaces: [],
        context_mode: 'full',
        context_files: [],
        output_schema: null,
        artifacts: [],
        elapsed_seconds: 0,
        token_usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 },
        activity: 'idle',
        last_activity: 'idle',
      })
    }
    for (const summary of normalSummaries) {
      if (!byId.has(summary.id)) {
        byId.set(summary.id, { ...summary })
      }
    }

    let items = [...byId.values()].sort((a, b) => {
      // Running and waiting bubbles first, then bubbles a restart left
      // interrupted; all need the operator's attention before finished history.
      const rank = (status: unknown): number =>
        status === 'running' || status === 'waiting' ? 2 : status === 'interrupted' ? 1 : 0
      const aRun = rank(a['status'])
      const bRun = rank(b['status'])
      if (bRun !== aRun) return bRun - aRun
      return String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? ''))
    })
    if (targetBubbleId !== undefined) {
      items = items.filter((item) => String(item['id'] ?? '') === targetBubbleId)
    }
    return c.json({
      bubbles: items.slice(offset, offset + limit),
      total: items.length,
      has_more: offset + limit < items.length,
    })
  })

  /**
   * Live bubble lifecycle stream for the administration console. It starts with
   * a snapshot of currently active bubbles so a client that connects mid-run
   * does not miss them, then forwards matching `BubbleStore` events. Heartbeat
   * comments keep intermediaries from closing an idle stream.
   */
  app.get('/bubbles/events', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawScope = (c.req.query('scope') ?? 'all').trim().toLowerCase()
    if (rawScope !== 'all' && rawScope !== 'bubbles' && rawScope !== 'subconscious') {
      return c.json({ detail: tr('api.admin.bubble_events_invalid_scope') }, 400)
    }
    const rawBubbleId = c.req.query('bubble_id')
    const bubbleId = rawBubbleId?.trim() ?? ''
    if (rawBubbleId !== undefined && !SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json({ detail: tr('api.admin.bubble_events_invalid_bubble_id') }, 400)
    }

    const scopeMatches = (scope: string): boolean => rawScope === 'all' || rawScope === scope
    const idMatches = (bubble: Record<string, unknown>): boolean => {
      if (!bubbleId) return true
      const id = String(bubble['id'] ?? '')
      const mode = String(bubble['mode'] ?? '').trim()
      // The subconscious console addresses a record by its `<id>_<mode>` log id.
      return id === bubbleId || (mode ? `${id}_${mode}` === bubbleId : false)
    }
    const targetStore = subject.bubbles?.store ?? null
    const snapshotBubbles = (targetStore?.listActive() ?? [])
      .filter((bubble) => bubble.status === 'running' || bubble.status === 'waiting')
      .filter((bubble) => scopeMatches(bubble.mode ? 'subconscious' : 'bubbles'))
      .map((bubble) => bubbleToDict(bubble))
      .filter(idMatches)

    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null
        let unsubscribe = () => {}

        const safeEnqueue = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            cleanup()
          }
        }

        cleanup = () => {
          if (closed) return
          closed = true
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer)
            keepaliveTimer = null
          }
          unsubscribe()
          c.req.raw.signal?.removeEventListener('abort', cleanup)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }

        if (targetStore) {
          unsubscribe = targetStore.subscribe((event) => {
            if (!scopeMatches(event.scope) || !idMatches(event.bubble)) return
            safeEnqueue(`event: bubble\ndata: ${JSON.stringify(event)}\n\n`)
          })
        }
        c.req.raw.signal?.addEventListener('abort', cleanup, { once: true })

        safeEnqueue(`event: snapshot\ndata: ${JSON.stringify({ bubbles: snapshotBubbles })}\n\n`)
        keepaliveTimer = setInterval(() => {
          safeEnqueue(': keepalive\n\n')
        }, 15_000)
        keepaliveTimer.unref?.()
      },
      cancel() {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })

  app.get('/bubbles/:bubble_id/history', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const bubbleId = c.req.param('bubble_id')
    if (!SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json({ detail: 'Bubble record not found' }, 404)
    }
    const logPath = path.join(subject.logsDir, 'bubbles', `${bubbleId}.jsonl`)
    if (existsSync(logPath)) {
      return c.json({ bubble_id: bubbleId, events: readBubbleLog(logPath) })
    }
    const live = subject.bubbles?.store.get(bubbleId)
    if (live) {
      return c.json({ bubble_id: bubbleId, events: [bubbleToSnapshotEvent(live)] })
    }
    return c.json({ detail: 'Bubble record not found' }, 404)
  })

  app.post('/bubbles/:bubble_id/cancel', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.bubbles) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const bubbleId = c.req.param('bubble_id')
    // Python `cancel_bubble`: 404 for an unknown record, 409 once it has finished.
    const bubble = SAFE_BUBBLE_ID.test(bubbleId) ? subject.bubbles.store.get(bubbleId) : undefined
    if (!bubble) {
      return c.json({ detail: tr('api.admin.bubble_missing') }, 404)
    }
    if (bubble.isTerminal()) {
      return c.json({ detail: tr('api.admin.bubble_finished') }, 409)
    }
    subject.bubbles.cancel(bubbleId)
    audit(c, 'bubble.cancel', bubbleId)
    return c.json(bubbleToDict(bubble))
  })

  app.post('/bubbles/:bubble_id/promote', async (c) => {
    if (!sprites) {
      return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
    }
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    if (!resolved.subject.bubbles) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const bubbleId = c.req.param('bubble_id')
    if (!SAFE_BUBBLE_ID.test(bubbleId)) {
      return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 400)
    }
    const palaces = adminStringList(body['palaces'])
    if (palaces === null) {
      return c.json(spriteFail('api.admin.sprite_invalid_payload'), 400)
    }
    try {
      const { bubble, handle } = await promoteBubbleToSprite({
        manager: sprites,
        bubbles: resolved.subject.bubbles.store,
        bubbleId,
        name: adminText(body['name']),
        nameMeaning: adminText(body['name_meaning']),
        role: adminText(body['role']),
        systemPromptOverlay: adminText(body['system_prompt_overlay']),
        promptTemplate: adminText(body['prompt_template']),
        spriteId: adminText(body['sprite_id']),
        provider: adminText(body['provider']),
        model: adminText(body['model']),
        thinkingEffort: adminText(body['thinking_effort']) || null,
        palaces,
        workspacePath: adminText(body['workspace_path']),
        transferParticipant: body['transfer_participant'] === true,
        transferWorkspace: body['transfer_workspace'] !== false,
      })
      audit(c, 'sprite.promote', handle.manifest.id, 'ok', `bubble=${bubble.id}`)
      return c.json({
        sprite: spriteListItem(handle.manifest),
        bubble: bubbleToDict(bubble),
      })
    } catch (err) {
      if (err instanceof SpritePromotionError) {
        const status = err.code === 'not_found' ? 404 : err.code === 'conflict' ? 409 : 400
        return c.json(spriteErrorBody(err.cause ?? err), status)
      }
      return c.json(spriteErrorBody(err), 400)
    }
  })
}
