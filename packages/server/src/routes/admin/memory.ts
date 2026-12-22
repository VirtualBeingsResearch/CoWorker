import { randomBytes } from 'node:crypto'
import { estimateMessageTokens, tr } from '@coworker/core'
import { type Hono } from 'hono'
import { ADMIN_PREVIEW_IMAGE_TYPES, formatShortTermMessages } from './helpers.js'
import { type AdminContext } from './context.js'

export function registerMemoryRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    runtime,
    checkConfirmName,
    spriteFail,
    resolveAdminSubject,
    withSubjectShortTerm,
    audit,
    log,
  } = ctx

  app.get('/memories', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const q = c.req.query('q')?.trim() ?? ''
    const category = c.req.query('category')?.trim() || undefined
    const includeArchived = c.req.query('include_archived') === 'true'
    const rawLimit = Number(c.req.query('limit') ?? (q ? '20' : '100'))
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20
    const items = q
      ? runtime.memory.supportsSearch
        ? await runtime.memory.search({
            query: q,
            category,
            top_k: limit,
            threshold: 0.05,
            include_archived: includeArchived,
            ...(subject.kind === 'sprite' ? { user_id: subject.memoryOwner } : {}),
          })
        : (
            await runtime.memory.list(subject.memoryOwner, Math.max(limit * 5, 500), {
              includeArchived,
            })
          )
            .filter((memory) => {
              if (category && memory.category !== category) return false
              const needle = q.toLowerCase()
              return (
                memory.content.toLowerCase().includes(needle) ||
                memory.category.toLowerCase().includes(needle) ||
                memory.tags.some((tag) => tag.toLowerCase().includes(needle))
              )
            })
            .slice(0, limit)
      : await runtime.memory.list(subject.memoryOwner, limit, { includeArchived })
    return c.json({ memories: items, items, total: items.length })
  })

  app.patch('/memories/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    const body = (await c.req.json().catch(() => null)) as {
      content?: string
      tags?: unknown
    } | null
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    if (!content) {
      return c.json({ detail: 'Memory content is required' }, 422)
    }
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Memory not found' }, 404)
      }
    }
    const tags = Array.isArray(body?.tags)
      ? [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))]
      : undefined
    const updated = await runtime.memory.update(id, content, { tags })
    if (!updated) {
      return c.json({ detail: 'Memory not found' }, 404)
    }
    audit(c, 'memory.update', id)
    return c.json({ updated: true, memory: updated })
  })

  app.delete('/memories/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    const hard = c.req.query('hard') === 'true'
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const ok = await runtime.memory.delete(id, { hard })
    if (ok) {
      audit(c, hard ? 'memory.delete' : 'memory.archive', id)
      return c.json({ deleted: true, archived: !hard })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.delete('/memory/:id', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    const hard = c.req.query('hard') === 'true'
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const ok = await runtime.memory.delete(id, { hard })
    if (ok) {
      audit(c, hard ? 'memory.delete' : 'memory.archive', id)
      return c.json({ deleted: true, archived: !hard })
    }
    return c.json({ detail: 'Not Found' }, 404)
  })

  app.post('/memories/:id/restore', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const restored = await runtime.memory.restore(id)
    if (!restored) return c.json({ detail: 'Not Found' }, 404)
    audit(c, 'memory.restore', id)
    return c.json({ restored: true, memory: restored })
  })

  app.post('/memory/:id/restore', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const id = c.req.param('id')
    if (subject.kind === 'sprite') {
      const existing = await runtime.memory.get(id)
      if (!existing || existing.user_id !== subject.memoryOwner) {
        return c.json({ detail: 'Not Found' }, 404)
      }
    }
    const restored = await runtime.memory.restore(id)
    if (!restored) return c.json({ detail: 'Not Found' }, 404)
    audit(c, 'memory.restore', id)
    return c.json({ restored: true, memory: restored })
  })

  app.post('/memory/pinned', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as {
      label?: string
      content?: string
    } | null
    const label = typeof body?.label === 'string' ? body.label.trim() : ''
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    if (!label || !content) {
      return c.json({ detail: 'label and content are required' }, 422)
    }
    const pinId = `admin-${randomBytes(6).toString('hex')}`
    subject.runtime.shortTerm.pin(pinId, label, content, { systemManaged: false })
    audit(c, 'memory.pin', pinId)
    return c.json({ pinned: true, pin_id: pinId }, 201)
  })

  app.delete('/memory/pinned/:pin_id', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const pinId = c.req.param('pin_id')
    if (!subject.runtime.shortTerm.unpin(pinId)) {
      return c.json({ detail: 'Pinned context not found' }, 404)
    }
    audit(c, 'memory.unpin', pinId)
    return c.json({ deleted: true })
  })

  app.post('/memory/compress', async (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const body = (await c.req.json().catch(() => null)) as { confirm_name?: unknown } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    const targetRuntime = subject.runtime
    const startedAt = Date.now()
    const compressed = await targetRuntime.shortTerm.compressMessages(targetRuntime.brain, {
      keepTailCount: 0,
      trigger: 'admin',
    })
    if (compressed > 0) {
      const durationMs = Date.now() - startedAt
      targetRuntime.interactionLog?.logMemoryCompression({
        trigger: 'admin',
        mode: 'full',
        storage: targetRuntime.shortTerm.treeEnabled ? 'tree' : 'legacy',
        messages_compressed: compressed,
        duration_ms: durationMs,
      })
      targetRuntime.usageStats?.recordCompression({
        trigger: 'admin',
        messagesCompressed: compressed,
        durationMs,
      })
    }
    audit(c, 'memory.compress', subject.spriteId ?? 'short_term', 'ok', `compressed=${compressed}`)
    return c.json({ messages_compressed: compressed, memories_saved: 0 })
  })

  app.post('/memory/backfill', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    if (!subject.runtime) {
      return c.json(spriteFail('api.admin.sprite_archived'), 409)
    }
    const targetRuntime = subject.runtime
    const rawMax = Number(c.req.query('max_leaves') ?? config.memory.treeBackfillMaxLeaves ?? 64)
    const maxLeaves = Number.isFinite(rawMax) ? Math.max(1, Math.min(512, Math.trunc(rawMax))) : 64
    if (targetRuntime.shortTerm.backfillProgress.running) {
      return c.json({ detail: tr('api.admin.backfill_running') }, 409)
    }
    targetRuntime.shortTerm.backfillProgress = { running: true, done: 0, total: 0 }
    void targetRuntime.shortTerm
      .backfillTreeOnline(
        targetRuntime.brain,
        subject.interactionLogStore,
        maxLeaves,
        config.memory.treeBackfillConcurrency,
      )
      .catch((err) => {
        log.error('Memory backfill failed:', err)
        targetRuntime.shortTerm.backfillProgress.running = false
      })
    audit(c, 'memory.backfill', subject.spriteId ?? 'memory_tree', 'ok', `max_leaves=${maxLeaves}`)
    return c.json({ started: true }, 202)
  })

  app.get('/memory/short-term', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    return withSubjectShortTerm(subject, (shortTerm) => {
      const rawMsgs = shortTerm?.all() ?? []
      const formattedMsgs = shortTerm
        ? formatShortTermMessages({ shortTerm }, subject.spriteId ?? undefined)
        : []
      const capacity = shortTerm?.maxTokens ?? config.memory.shortTermMaxTokens
      const primaryTokens = rawMsgs.reduce((sum, m) => sum + estimateMessageTokens(m), 0)
      const treeNodes = shortTerm?.listTreeNodes() ?? []
      const pinnedItems = shortTerm?.listPinned() ?? []
      const treeTokens = treeNodes.reduce((sum, n) => sum + n.token_estimate, 0)
      const estimatedTokens = primaryTokens + treeTokens
      let latestInputTokens = 0
      let latestMeasuredAt: string | null = null
      for (let i = rawMsgs.length - 1; i >= 0; i -= 1) {
        const m = rawMsgs[i]
        const inp = m?.usage?.['input_tokens'] ?? 0
        if (inp > 0) {
          latestInputTokens = inp
          latestMeasuredAt = m?.timestamp ?? null
          break
        }
      }
      const tokens = latestInputTokens > 0 ? latestInputTokens : estimatedTokens
      const provider = subject.runtime?.state.current_provider ?? subject.manifest?.provider ?? ''
      const model = subject.runtime?.state.current_model ?? subject.manifest?.model ?? ''
      return c.json({
        token_watermark: {
          tokens,
          capacity,
          ratio: capacity > 0 ? tokens / capacity : 0,
          source: latestInputTokens > 0 ? 'provider' : 'estimated',
          measured_at: latestMeasuredAt,
          provider,
          model,
          estimated_short_term_tokens: estimatedTokens,
        },
        stats: {
          message_count: rawMsgs.length,
          tree_node_count: treeNodes.length,
          tree_tokens: treeTokens,
          pinned_count: pinnedItems.length,
          thread_count: 0,
          tree_enabled: shortTerm?.treeEnabled ?? config.memory.treeEnabled,
          compressing: shortTerm?.compressionInProgress ?? false,
        },
        messages: formattedMsgs,
        tree: { nodes: treeNodes },
        pinned_items: pinnedItems,
        context_budget: shortTerm?.contextBudget ?? null,
        backfill: shortTerm
          ? { ...shortTerm.backfillProgress }
          : { running: false, done: 0, total: 0 },
        active_model: { provider, model },
        archived: subject.archived,
      })
    })
  })

  app.get('/memory/short-term/messages', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    return withSubjectShortTerm(subject, (shortTerm) => {
      const msgs = shortTerm
        ? formatShortTermMessages({ shortTerm }, subject.spriteId ?? undefined)
        : []
      return c.json({ messages: msgs, total: msgs.length })
    })
  })

  app.get('/memory/short-term/messages/:message_index/content/:block_index', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const missing = tr('api.admin.image_preview_missing')
    const rawMsgIdx = c.req.param('message_index')
    const rawBlockIdx = c.req.param('block_index')
    if (!/^\d+$/.test(rawMsgIdx) || !/^\d+$/.test(rawBlockIdx)) {
      return c.json({ detail: missing }, 404)
    }
    const msgIdx = Number.parseInt(rawMsgIdx, 10)
    const blockIdx = Number.parseInt(rawBlockIdx, 10)
    return withSubjectShortTerm(subject, (shortTerm) => {
      const msgs = shortTerm?.all() ?? []
      if (msgIdx < 0 || msgIdx >= msgs.length) {
        return c.json({ detail: missing }, 404)
      }
      const content = msgs[msgIdx]?.content
      if (!Array.isArray(content) || blockIdx < 0 || blockIdx >= content.length) {
        return c.json({ detail: missing }, 404)
      }
      const block = content[blockIdx]
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        return c.json({ detail: missing }, 404)
      }
      const rec = block as Record<string, unknown>
      if (rec['type'] !== 'image') {
        return c.json({ detail: missing }, 404)
      }
      const source = rec['source']
      if (!source || typeof source !== 'object' || Array.isArray(source)) {
        return c.json({ detail: missing }, 404)
      }
      const srcRec = source as Record<string, unknown>
      const mediaType = String(srcRec['media_type'] ?? '')
      const encoded = srcRec['data']
      if (
        srcRec['type'] !== 'base64' ||
        !ADMIN_PREVIEW_IMAGE_TYPES.has(mediaType) ||
        typeof encoded !== 'string' ||
        !encoded.trim() ||
        !/^[A-Za-z0-9+/=\s]+$/.test(encoded)
      ) {
        return c.json({ detail: missing }, 404)
      }
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.byteLength === 0) {
        return c.json({ detail: missing }, 404)
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'content-type': mediaType,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    })
  })
}
