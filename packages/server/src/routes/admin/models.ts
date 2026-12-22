import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fetchProviderRemoteModelsDetailed, listSupportedProviderTypes } from '@coworker/core'
import { type Hono } from 'hono'
import { applyAdminConfigPatch } from '../../adminConfigSnapshot.js'
import { type AdminContext } from './context.js'

export function registerModelRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    runtime,
    inheritedConfig,
    sprites,
    remoteCatalogCache,
    configPatchHooks,
    configErrorResponse,
    checkConfirmName,
    buildModelResponse,
    buildSpriteModelResponse,
    buildCatalogPayload,
    spriteIdParam,
    spriteErrorBody,
    spriteErrorStatus,
    spriteFail,
    audit,
  } = ctx

  app.get('/model', (c) => {
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    if (!rawSprite) return c.json(buildModelResponse())
    const id = spriteIdParam(rawSprite)
    if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    const result = buildSpriteModelResponse(id)
    if (result.ok) return c.json(result.body)
    const status = result.body['code'] === 'api.admin.sprite_manager_unavailable' ? 503 : 404
    return c.json(result.body, status)
  })

  app.patch('/model', async (c) => {
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    if (rawSprite) {
      const id = spriteIdParam(rawSprite)
      if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
      if (!sprites) return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ detail: 'Expected JSON object' }, 422)
      }
      const rawEffort = body['thinking_effort']
      const thinkingEffort =
        rawEffort === null || rawEffort === undefined || rawEffort === ''
          ? null
          : String(rawEffort).trim() || null
      try {
        sprites.updateModel(id, { thinkingEffort })
        const result = buildSpriteModelResponse(id)
        if (!result.ok) return c.json(result.body, 404)
        audit(c, 'sprite.model.update', id, 'ok', `thinking_effort=${thinkingEffort ?? ''}`)
        return c.json(result.body)
      } catch (err) {
        return c.json(spriteErrorBody(err), spriteErrorStatus(err))
      }
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: 'Expected JSON object' }, 422)
    }
    const patch: Parameters<typeof runtime.brain.updateModelConfig>[0] = {}
    if ('thinking_effort' in body) {
      patch.thinking_effort =
        body['thinking_effort'] === null || body['thinking_effort'] === ''
          ? null
          : String(body['thinking_effort'])
    }
    if (Array.isArray(body['fallbacks'])) {
      patch.fallbacks = body['fallbacks'].map((f) => String(f)).filter(Boolean)
    }
    const pickSub = (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
      const rec = raw as Record<string, unknown>
      return {
        ...(rec['provider'] !== undefined
          ? { provider: rec['provider'] ? String(rec['provider']).trim() || null : null }
          : {}),
        ...(rec['model'] !== undefined
          ? { model: rec['model'] ? String(rec['model']).trim() || null : null }
          : {}),
        ...(typeof rec['thinking'] === 'boolean' || rec['thinking'] === null
          ? { thinking: rec['thinking'] }
          : {}),
        ...(rec['thinking_effort'] !== undefined
          ? {
              thinking_effort:
                rec['thinking_effort'] === null || rec['thinking_effort'] === ''
                  ? null
                  : String(rec['thinking_effort']),
            }
          : {}),
      }
    }
    const summaryPatch = pickSub(body['summary'])
    if (summaryPatch) patch.summary = summaryPatch
    const visionPatch = pickSub(body['vision'])
    if (visionPatch) patch.vision = visionPatch

    try {
      const snapshot = runtime.brain.updateModelConfig(patch)
      mkdirSync(path.dirname(path.resolve(config.llm.runtimeConfigFile)), { recursive: true })
      writeFileSync(
        config.llm.runtimeConfigFile,
        JSON.stringify(
          {
            provider: snapshot.provider,
            model: snapshot.model,
            thinking_effort: snapshot.thinking_effort,
            fallbacks: snapshot.fallbacks,
            summary: snapshot.summary,
            vision: snapshot.vision,
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 400)
    }

    const rawMem0 = body['mem0']
    if (rawMem0 && typeof rawMem0 === 'object' && !Array.isArray(rawMem0)) {
      const mRec = rawMem0 as Record<string, unknown>
      const memChanges: Record<string, unknown> = {}
      if (mRec['provider'] !== undefined) {
        memChanges['mem0_llm_provider'] = mRec['provider'] ? String(mRec['provider']) : ''
      }
      if (mRec['model'] !== undefined) {
        memChanges['mem0_llm_model'] = mRec['model'] ? String(mRec['model']) : ''
      }
      if (typeof mRec['thinking'] === 'boolean') {
        memChanges['mem0_llm_thinking'] = mRec['thinking']
      }
      if (Object.keys(memChanges).length > 0) {
        try {
          await applyAdminConfigPatch(
            inheritedConfig,
            runtime,
            { changes: { memory: memChanges } },
            configPatchHooks(),
          )
        } catch (err) {
          const rejected = configErrorResponse(err)
          return c.json({ detail: rejected.detail }, rejected.status)
        }
      }
    }

    audit(c, 'model.runtime.update', 'model_config')
    return c.json(buildModelResponse())
  })

  app.get('/model/catalog', (c) => c.json(buildCatalogPayload()))

  app.post('/model/catalog/refresh', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { provider?: string } | null
    const filterProvider = body?.provider?.trim() || null
    const targets = filterProvider
      ? [filterProvider].filter((p) => runtime.brain.getProvider(p))
      : runtime.brain.listProviders()

    for (const name of targets) {
      const prov = runtime.brain.getProvider(name)
      if (!prov) continue
      const apiKey = prov.apiKey ?? ''
      const baseUrl = prov.baseUrl
      try {
        const detailed = await fetchProviderRemoteModelsDetailed({
          providerType: prov.type ?? name,
          apiKey,
          baseUrl,
        })
        prov.mergeRemoteModelCapabilities?.(detailed.capabilities)
        const models = detailed.models
        remoteCatalogCache.set(name, {
          models,
          fetchedAt: new Date().toISOString(),
          error: null,
        })
      } catch (err) {
        const prev = remoteCatalogCache.get(name)
        remoteCatalogCache.set(name, {
          models: prev?.models ?? [],
          fetchedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    audit(c, 'model.catalog.refresh', filterProvider ?? '*')
    return c.json(buildCatalogPayload(), 202)
  })

  app.post('/model/discover', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      provider_type?: string
      api_key?: string
      base_url?: string
    } | null
    const providerType = body?.provider_type?.trim() ?? ''
    if (!providerType) {
      return c.json({ detail: 'provider_type is required' }, 422)
    }
    const apiKey = body?.api_key?.trim() ?? ''
    const baseUrl = body?.base_url?.trim() || undefined
    let remoteModels: string[] = []
    let detectedCapabilities: Array<{
      model: string
      vision?: boolean
      video?: boolean
      tools?: boolean
    }> = []
    let remoteError: string | null = null
    try {
      const detailed = await fetchProviderRemoteModelsDetailed({
        providerType,
        apiKey,
        baseUrl,
      })
      remoteModels = detailed.models
      detectedCapabilities = detailed.capabilities
    } catch (err) {
      remoteError = err instanceof Error ? err.message : String(err)
    }
    const descriptor = listSupportedProviderTypes({ includeModels: true }).find(
      (item) => item.type === providerType,
    )
    const staticModels = descriptor?.models ?? []
    const fetchedAt = new Date().toISOString()
    return c.json({
      provider: '__model_discovery__',
      name: '__model_discovery__',
      provider_type: providerType,
      type: providerType,
      static_models: staticModels,
      remote_models: remoteModels,
      models: [...new Set([...remoteModels, ...staticModels])].sort(),
      detected_capabilities: detectedCapabilities,
      remote_fetched_at: fetchedAt,
      fetched_at: fetchedAt,
      error: remoteError,
      remote_error: remoteError,
    })
  })

  app.get('/model/providers', (c) =>
    c.json({ provider_types: listSupportedProviderTypes({ includeModels: true }) }),
  )

  app.post('/model/switch', async (c) => {
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    const body = (await c.req.json().catch(() => null)) as {
      provider?: string
      model_id?: string
    } | null
    if (rawSprite) {
      const id = spriteIdParam(rawSprite)
      if (!id) return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
      if (!sprites) return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
      if (!body || typeof body !== 'object') {
        return c.json({ detail: 'Expected JSON object' }, 422)
      }
      try {
        const updated = sprites.updateModel(id, {
          provider: typeof body.provider === 'string' ? body.provider : '',
          model: typeof body.model_id === 'string' ? body.model_id : '',
        })
        const result = buildSpriteModelResponse(id)
        if (!result.ok) return c.json(result.body, 404)
        audit(c, 'sprite.model.switch', id, 'ok', `${updated.provider}/${updated.model}`)
        return c.json({
          ...result.body,
          active_changed: updated.activeChanged,
          status: 'switched',
          provider: updated.provider,
          model_id: updated.model,
        })
      } catch (err) {
        audit(c, 'sprite.model.switch', id, 'failed', err instanceof Error ? err.message : '')
        return c.json(spriteErrorBody(err), spriteErrorStatus(err))
      }
    }
    if (!body?.provider) return c.json({ detail: 'provider is required' }, 422)
    const prev = `${runtime.brain.currentProvider}/${runtime.brain.currentModel}`
    try {
      runtime.brain.switchModel(body.provider, body.model_id ?? '')
      runtime.state.current_provider = runtime.brain.currentProvider
      runtime.state.current_model = runtime.brain.currentModel
      const next = `${runtime.brain.currentProvider}/${runtime.brain.currentModel}`
      audit(c, 'model.switch', next)
      return c.json({
        ...buildModelResponse(),
        active_changed: prev !== next,
        status: 'switched',
        provider: runtime.brain.currentProvider,
        model_id: runtime.brain.currentModel,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'model.switch', body.provider, 'failed', msg)
      return c.json({ detail: msg }, 400)
    }
  })

  app.post('/restart', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { confirm_name?: unknown } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    audit(c, 'runtime.restart', 'coworker')
    const timer = setTimeout(() => {
      runtime.requestRestart()
    }, 250)
    timer.unref?.()
    return c.json({ accepted: true }, 202)
  })

  /**
   * Pause/resume persist `agent.paused` through the configuration service, so the
   * choice survives a restart, and then act on the live loop (Python
   * `admin/router.py` `pause` / `resume`).
   */
  app.post('/pause', async (c) => {
    if (!runtime.state.paused) {
      try {
        // Hot-applying `agent.paused` parks the loop and aborts in-flight model calls.
        await applyAdminConfigPatch(
          inheritedConfig,
          runtime,
          { changes: { agent: { paused: true } } },
          configPatchHooks(),
        )
      } catch (err) {
        const rejected = configErrorResponse(err)
        audit(c, 'runtime.pause', 'coworker', 'failed', String(rejected.detail))
        return c.json({ detail: rejected.detail }, rejected.status)
      }
    }
    audit(c, 'runtime.pause', 'coworker')
    return c.json({ paused: true })
  })

  app.post('/resume', async (c) => {
    // Whether the loop is parked in a rest that this call wakes.
    const resumed = runtime.state.is_running && runtime.state.is_sleeping
    if (runtime.state.paused) {
      try {
        await applyAdminConfigPatch(
          inheritedConfig,
          runtime,
          { changes: { agent: { paused: false } } },
          configPatchHooks(),
        )
      } catch (err) {
        const rejected = configErrorResponse(err)
        audit(c, 'runtime.resume', 'coworker', 'failed', String(rejected.detail))
        return c.json({ detail: rejected.detail }, rejected.status)
      }
    } else {
      // Nothing to persist; still wake an idle loop without adding a message.
      runtime.resume()
    }
    audit(c, 'runtime.resume', 'coworker', 'ok', `resumed=${resumed}`)
    return c.json({ resumed })
  })
}
