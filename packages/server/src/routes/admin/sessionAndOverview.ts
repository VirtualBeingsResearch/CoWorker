import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AGENT_USER_ID } from '@coworker/contracts'
import {
  createLLMProvider,
  Identity,
  listSupportedProviderTypes,
  localDateKey,
  parseModelCapabilities,
  parseUsageDateKey,
  readIdentitySnapshot,
  saveAdminOverrides,
  summarizeUsageReportForSubject,
  type UsageSubjectReport,
  UsageStatsStore,
  tr,
} from '@coworker/core'
import { runMigrationPreflight } from '@coworker/migrate'
import { type Hono } from 'hono'
import {
  buildAdminConfigSnapshot,
  prepareAdminConfigPatch,
  type PreparedAdminConfigPatch,
} from '../../adminConfigSnapshot.js'
import { writeBootstrapStartupIntent } from '../../startupIntent.js'
import {
  BOOTSTRAP_MANAGED_PATHS,
  serverTimezone,
  findBootstrapManagedPath,
  buildLiveUsageWindow,
} from './helpers.js'
import { type AdminContext } from './context.js'

export function registerSessionAndOverviewRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    runtime,
    streamHub,
    channels,
    inheritedConfig,
    alarms,
    bubbles,
    sprites,
    identityDir,
    adminToken,
    startedAt,
    pendingRestartReasons,
    isRestartPending,
    configPatchHooks,
    configErrorResponse,
    expectedConfirmationName,
    spriteIdParam,
    spriteFail,
    audit,
    hostUsageName,
    spriteUsageStatus,
    openSpriteUsageStore,
    usageSubjectMeta,
    log,
  } = ctx

  app.post('/session/verify', (c) => {
    const name = runtime.identity.name || 'CoWorker'
    audit(c, 'session.verify', 'admin')
    return c.json({
      ok: true,
      name,
      // The console sends this name back to the dangerous routes, so it has to be
      // the exact name `checkConfirmName` compares against.
      confirmation_name: expectedConfirmationName(),
      setup_required: runtime.state.setup_mode,
    })
  })

  app.get('/bootstrap', (c) => {
    const configSnap = buildAdminConfigSnapshot(inheritedConfig, runtime, adminToken, {
      pendingRestart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
      pluginSecretDescriptors: ctx.pluginHost?.listSecretConfigDescriptors(),
      pluginSectionBridges: ctx.pluginSectionBridges,
    })
    // Config groups the system manages itself: the `plugins` runtime section,
    // the assembled legacy channel bridges, and the bootstrap-managed paths,
    // so the console derives its hidden-group list from the server instead of
    // hard-coding it.
    const managedConfigGroups = [
      ...new Set([
        'plugins',
        ...ctx.legacyManagedConfigGroups,
        ...[...BOOTSTRAP_MANAGED_PATHS].map((p) => p.split('.')[0] ?? p),
      ]),
    ].sort()
    return c.json({
      required: runtime.state.setup_mode,
      setup_required: runtime.state.setup_mode,
      active_provider: runtime.brain.currentProvider || null,
      active_model: runtime.brain.currentModel || null,
      server_timezone: serverTimezone(),
      profile: config.profile,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
      managed_config_groups: managedConfigGroups,
      providers: listSupportedProviderTypes({ includeModels: true }).map((item) => ({
        type: item.type,
        label: item.label,
        category: item.category,
        apis: item.apis,
        default_base_url: item.default_base_url,
        default_model: item.default_model,
        models: item.models,
      })),
      defaults: {
        configuration: configSnap['config'] ?? {},
        secret_status: configSnap['secret_status'] ?? {},
      },
      migration_preflight: runMigrationPreflight({ dataDir: config.dataDir }),
    })
  })

  app.post('/bootstrap', async (c) => {
    // Python: `brain.active_provider is not None or config_service.pending_restart`.
    if (runtime.brain.listProviders().length > 0 || isRestartPending()) {
      return c.json({ detail: tr('api.admin.already_initialized') }, 409)
    }
    const body = (await c.req.json().catch(() => null)) as {
      provider_type?: unknown
      model?: unknown
      api_key?: unknown
      base_url?: unknown
      coworker_name?: unknown
      reconnect_proof?: unknown
      model_capabilities?: unknown
      configuration?: unknown
      secrets?: unknown
    } | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ detail: tr('api.admin.expected_json_object') }, 422)
    }
    const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
    const providerType = asText(body.provider_type)
    const model = asText(body.model)
    const apiKey = asText(body.api_key)
    const baseUrl = asText(body.base_url)
    const coworkerName = asText(body.coworker_name)
    const reconnectProof = asText(body.reconnect_proof)
    if (!providerType) {
      return c.json({ detail: tr('api.admin.provider_type_required') }, 422)
    }
    if (
      !listSupportedProviderTypes({ includeModels: true }).some(
        (item) => item.type === providerType,
      )
    ) {
      return c.json(
        { detail: tr('api.admin.provider_type_unsupported', { provider_type: providerType }) },
        422,
      )
    }
    for (const [field, value, max] of [
      ['model', model, 120],
      ['api_key', apiKey, 4096],
      ['base_url', baseUrl, 2048],
      ['coworker_name', coworkerName, 80],
    ] as const) {
      if (value.length > max) {
        return c.json({ detail: tr('api.admin.field_too_long', { field, max }) }, 422)
      }
    }
    if (!model) {
      return c.json({ detail: tr('api.admin.model_required') }, 422)
    }
    if (!apiKey) {
      return c.json({ detail: tr('api.admin.api_key_required') }, 422)
    }
    if (reconnectProof && !/^[0-9a-f]{64}$/.test(reconnectProof)) {
      return c.json({ detail: tr('api.admin.reconnect_proof_invalid') }, 422)
    }
    const rawCaps =
      body.model_capabilities &&
      typeof body.model_capabilities === 'object' &&
      !Array.isArray(body.model_capabilities)
        ? (body.model_capabilities as Record<string, unknown>)
        : null
    // A model outside the provider's recommended catalog must declare what it supports.
    const catalogModels =
      listSupportedProviderTypes({ includeModels: true }).find((item) => item.type === providerType)
        ?.models ?? []
    if (!catalogModels.includes(model) && !rawCaps) {
      return c.json(
        {
          detail: tr('api.admin.custom_model_confirmation_required', {
            model,
            provider: providerType,
          }),
        },
        422,
      )
    }
    const declaredCapabilities = rawCaps ? parseModelCapabilities([{ model, ...rawCaps }]) : []
    // Build the provider the way the next start will and refuse a model that cannot call tools.
    let provider: ReturnType<typeof createLLMProvider>
    try {
      provider = createLLMProvider({
        name: providerType,
        type: providerType,
        apiKey,
        baseUrl: baseUrl || undefined,
        defaultModel: model,
        modelCapabilities: declaredCapabilities,
      })
    } catch (err) {
      return c.json({ detail: err instanceof Error ? err.message : String(err) }, 422)
    }
    if ((provider.canUseTools?.(model) ?? true) === false) {
      return c.json(
        { detail: tr('api.admin.unsupported_tool_model', { model, provider: providerType }) },
        422,
      )
    }
    const configuration =
      body.configuration &&
      typeof body.configuration === 'object' &&
      !Array.isArray(body.configuration)
        ? (body.configuration as Record<string, unknown>)
        : {}
    const secrets =
      body.secrets && typeof body.secrets === 'object' && !Array.isArray(body.secrets)
        ? (body.secrets as Record<string, unknown>)
        : {}
    const managedPath = findBootstrapManagedPath(configuration, secrets)
    if (managedPath) {
      return c.json({ detail: tr('api.admin.bootstrap_field_managed', { path: managedPath }) }, 422)
    }
    const existingLlm =
      configuration['llm'] &&
      typeof configuration['llm'] === 'object' &&
      !Array.isArray(configuration['llm'])
        ? (configuration['llm'] as Record<string, unknown>)
        : {}
    const mergedChanges: Record<string, unknown> = {
      ...configuration,
      llm: {
        ...existingLlm,
        default_provider: providerType,
        default_model: model,
        managed_providers: [
          {
            name: providerType,
            type: providerType,
            api_key: apiKey,
            base_url: baseUrl,
            default_model: model,
            model_capabilities: declaredCapabilities,
          },
        ],
      },
    }
    // Bootstrap only validates and persists the configuration; the values take
    // effect when the process restarts, as with Python's `prepare_overrides`.
    let prepared: PreparedAdminConfigPatch
    try {
      prepared = await prepareAdminConfigPatch(
        inheritedConfig,
        runtime,
        { changes: mergedChanges, secrets },
        configPatchHooks(),
      )
    } catch (err) {
      const rejected = configErrorResponse(err)
      audit(c, 'bootstrap.complete', `${providerType}/${model}`, 'failed', String(rejected.detail))
      return c.json({ detail: rejected.detail }, rejected.status)
    }

    const desiredAgent =
      prepared.desiredEffective['agent'] &&
      typeof prepared.desiredEffective['agent'] === 'object' &&
      !Array.isArray(prepared.desiredEffective['agent'])
        ? (prepared.desiredEffective['agent'] as Record<string, unknown>)
        : {}
    const desiredMemory =
      prepared.desiredEffective['memory'] &&
      typeof prepared.desiredEffective['memory'] === 'object' &&
      !Array.isArray(prepared.desiredEffective['memory'])
        ? (prepared.desiredEffective['memory'] as Record<string, unknown>)
        : {}
    const desiredIdentityDir =
      typeof desiredAgent['identity_dir'] === 'string' && desiredAgent['identity_dir'].trim()
        ? desiredAgent['identity_dir'].trim()
        : identityDir
    const desiredDbPath =
      typeof desiredMemory['db_path'] === 'string' && desiredMemory['db_path'].trim()
        ? desiredMemory['db_path'].trim()
        : config.memory.chromaDataPath

    // Every side effect below is undone if a later one fails, so a failed setup
    // never leaves a half-initialized identity or startup marker behind.
    const nameFile = path.join(path.resolve(desiredIdentityDir), 'name.txt')
    // `runtime.identity` mirrors the on-disk name of the identity the loop was built with.
    const syncRuntimeIdentity = (): void => {
      if (path.resolve(desiredIdentityDir) !== path.resolve(identityDir)) return
      runtime.identity.name = readIdentitySnapshot(identityDir).name
    }
    let previousName: Buffer | null = null
    let nameCaptured = false
    let intentPath: string | null = null
    let restartPending = false
    try {
      if (coworkerName) {
        previousName = existsSync(nameFile) ? readFileSync(nameFile) : null
        nameCaptured = true
        new Identity(desiredIdentityDir).update({ name: coworkerName })
        syncRuntimeIdentity()
      }
      intentPath = writeBootstrapStartupIntent(desiredDbPath, {
        provider: providerType,
        model,
        reconnectProof,
      })
      saveAdminOverrides(config.admin.configFile, prepared.sparse)
      pendingRestartReasons.add('bootstrap')
      restartPending = true
    } catch (err) {
      if (nameCaptured) {
        try {
          if (previousName === null) rmSync(nameFile, { force: true })
          else writeFileSync(nameFile, previousName)
          syncRuntimeIdentity()
        } catch (rollbackError) {
          log.warn('Failed to roll back bootstrap identity name', rollbackError)
        }
      }
      if (restartPending) pendingRestartReasons.delete('bootstrap')
      if (intentPath) {
        try {
          rmSync(intentPath, { force: true })
        } catch (rollbackError) {
          log.warn('Failed to clear bootstrap startup intent', rollbackError)
        }
      }
      const msg = err instanceof Error ? err.message : String(err)
      audit(c, 'bootstrap.complete', `${providerType}/${model}`, 'failed', msg)
      return c.json({ detail: msg }, 500)
    }
    audit(c, 'bootstrap.complete', `${providerType}/${model}`)
    const timer = setTimeout(() => {
      runtime.requestRestart()
    }, 500)
    timer.unref?.()
    return c.json({ accepted: true, restarting: true }, 202)
  })

  app.get('/overview', async (c) => {
    const memories = await runtime.memory.list(AGENT_USER_ID, 1000)
    const activeAlarms = alarms.listRecords()
    const activeBubbleCount = bubbles.activeCount()
    const allTasks = runtime.tasks?.list() ?? []
    const activeTasks = allTasks.filter((t) => t.status === 'pending' || t.status === 'in_progress')
    return c.json({
      status: {
        is_running: runtime.state.is_running,
        is_sleeping: runtime.state.is_sleeping,
        provider: runtime.state.current_provider,
        model: runtime.state.current_model,
        cycle_count: runtime.state.cycle_count,
        started_at: startedAt,
        startup_reason: runtime.startupReason,
        passive_mode: runtime.state.passive_mode,
        paused: runtime.state.paused,
        idle_sleep_seconds: runtime.state.idle_sleep_seconds,
        error_state: runtime.state.error_state ?? null,
      },
      counts: {
        tasks: allTasks.length,
        active_tasks: activeTasks.length,
        active_bubbles: activeBubbleCount,
        active_sprites:
          sprites?.list().filter((manifest) => manifest.status !== 'archived').length ?? 0,
        long_term_memories: memories.length,
        short_term_messages: runtime.shortTerm.all().length,
        alarms: activeAlarms.length,
      },
      memory: {
        max_tokens: runtime.shortTerm.maxTokens,
        messages: runtime.shortTerm.all().length,
        tree_nodes: runtime.shortTerm.listTreeNodes().length,
        backfill: { ...runtime.shortTerm.backfillProgress },
      },
      pending_restart: runtime.state.restart_requested || pendingRestartReasons.size > 0,
    })
  })

  app.get('/usage', (c) => {
    const rawStart = c.req.query('start_date')?.trim() ?? ''
    const rawEnd = c.req.query('end_date')?.trim() ?? ''
    let startDate: string | null = null
    let endDate: string | null = null
    if (rawStart || rawEnd) {
      const parsedStart = parseUsageDateKey(rawStart || rawEnd)
      const parsedEnd = parseUsageDateKey(rawEnd || rawStart)
      if (!parsedStart || !parsedEnd || parsedStart > parsedEnd) {
        return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
      }
      startDate = parsedStart
      endDate = parsedEnd
    }
    const prices = config.llm.modelPrices
    const now = new Date()
    const reportOptions = { startDate, endDate, modelPrices: prices, now }

    // A `?sprite=<id>` query returns that single sprite's report (live or
    // archived from disk). `?subject=main` returns only the main line.
    // Default (no params or `?subject=all`) aggregates the main line and
    // every sprite so the combined account never hides sprite consumption.
    const rawSprite = c.req.query('sprite')?.trim() ?? ''
    const subjectMode = (c.req.query('subject')?.trim() ?? '').toLowerCase()
    if (rawSprite) {
      if (!sprites) {
        return c.json(spriteFail('api.admin.sprite_manager_unavailable'), 503)
      }
      const id = spriteIdParam(rawSprite)
      if (!id) {
        return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
      }
      const manifest = sprites.getManifest(id)
      if (!manifest) {
        return c.json(spriteFail('api.admin.sprite_missing'), 404)
      }
      const opened = openSpriteUsageStore(manifest, prices)
      try {
        const report = opened.store.report(reportOptions)
        return c.json({
          ...report,
          subject: usageSubjectMeta('sprite', id),
        })
      } catch {
        return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
      } finally {
        if (opened.owned) opened.store.close()
      }
    }

    if (subjectMode !== '' && subjectMode !== 'all' && subjectMode !== 'main') {
      return c.json(spriteFail('api.admin.sprite_invalid_id'), 400)
    }

    if (subjectMode === 'main') {
      if (runtime.usageStats) {
        try {
          const report = runtime.usageStats.report(reportOptions)
          return c.json({ ...report, subject: usageSubjectMeta('main') })
        } catch {
          return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
        }
      }
    } else {
      const manifests = sprites?.list() ?? []
      if (runtime.usageStats || manifests.length > 0) {
        const openedSprites = manifests.map((manifest) => ({
          manifest,
          ...openSpriteUsageStore(manifest, prices),
        }))
        try {
          const stores: UsageStatsStore[] = []
          if (runtime.usageStats) stores.push(runtime.usageStats)
          for (const entry of openedSprites) stores.push(entry.store)
          const merged = UsageStatsStore.merge(stores, { modelPrices: prices })
          const combinedReport = merged.report(reportOptions)
          const subjects: UsageSubjectReport[] = []
          if (runtime.usageStats) {
            subjects.push(
              summarizeUsageReportForSubject(
                {
                  id: 'main',
                  kind: 'main',
                  sprite_id: null,
                  name: hostUsageName(),
                  status: 'active',
                },
                runtime.usageStats.report(reportOptions),
              ),
            )
          }
          for (const entry of openedSprites) {
            subjects.push(
              summarizeUsageReportForSubject(
                {
                  id: entry.manifest.id,
                  kind: 'sprite',
                  sprite_id: entry.manifest.id,
                  name: entry.manifest.name,
                  status: spriteUsageStatus(entry.manifest),
                },
                entry.store.report(reportOptions),
              ),
            )
          }
          return c.json({
            ...combinedReport,
            subject: usageSubjectMeta('all'),
            subjects,
          })
        } catch {
          return c.json({ detail: tr('api.admin.invalid_usage_date_range') }, 422)
        } finally {
          for (const entry of openedSprites) {
            if (entry.owned) entry.store.close()
          }
        }
      }
    }
    const { window: liveWindow, daily } = buildLiveUsageWindow(runtime, config.llm.modelPrices)
    const zeroWindow = {
      llm_calls: 0,
      tracked_calls: 0,
      exact_calls: 0,
      untracked_calls: 0,
      estimated_calls: 0,
      tracking_coverage: null,
      exact_coverage: null,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      reasoning_tokens: 0,
      content_output_tokens: 0,
      reasoning_tracked_calls: 0,
      reasoning_tracking_coverage: null,
      reasoning_output_share: null,
      total_tokens: 0,
      avg_tokens_per_call: null,
      avg_reasoning_tokens_per_call: null,
      cache_rate: null,
      thinking_calls: 0,
      thinking_seconds: 0,
      avg_thinking_seconds: null,
      estimated_costs: {},
      priced_tokens: 0,
      unpriced_tokens: 0,
      pricing_coverage: null,
      tool_calls: 0,
      tool_successes: 0,
      tool_errors: 0,
      tool_incomplete: 0,
      tool_success_rate: null,
      skill_load_attempts: 0,
      skill_load_successes: 0,
      skill_load_errors: 0,
      skill_load_incomplete: 0,
      automatic_skill_loads: 0,
      bubble_runs: 0,
      bubble_done: 0,
      bubble_errors: 0,
      bubble_timeouts: 0,
      bubble_cancelled: 0,
      bubble_cycles: 0,
      bubble_elapsed_seconds: 0,
      avg_bubble_cycles: null,
      avg_bubble_seconds: null,
      bubble_resumes: 0,
      bubble_max_cycles_reached: 0,
      memory_compressions: 0,
      messages_compressed: 0,
      memory_compression_duration_ms: 0,
      avg_memory_compression_duration_ms: null,
      memory_compression_summary_calls: 0,
      memory_compression_summary_tracked_calls: 0,
      memory_compression_summary_untracked_calls: 0,
      memory_compression_summary_tracking_coverage: null,
      memory_compression_input_tokens: 0,
      memory_compression_output_tokens: 0,
      memory_compression_reasoning_tokens: 0,
      memory_compression_content_output_tokens: 0,
      memory_compression_reasoning_compressions: 0,
      memory_compression_reasoning_coverage: null,
      memory_compression_cached_tokens: 0,
      memory_compression_total_tokens: 0,
      avg_memory_compression_content_tokens: null,
      avg_memory_compression_reasoning_tokens: null,
      memory_compression_triggers: { automatic: 0, admin: 0, tool: 0, other: 0 },
      last_memory_compression_at: null,
      by_model: {},
      by_provider_model: {},
      tools: {},
      tool_outcomes: {},
      skills: {},
      by_scope: {},
    }
    return c.json({
      today: liveWindow,
      last_7_days: liveWindow,
      last_30_days: liveWindow,
      lifetime: liveWindow,
      previous: {
        today: zeroWindow,
        last_7_days: zeroWindow,
        last_30_days: zeroWindow,
      },
      daily,
      today_intraday: [],
      ...(startDate && endDate
        ? {
            selected_range: {
              start_date: startDate,
              end_date: endDate,
              previous_start_date: null,
              previous_end_date: null,
              stats: liveWindow,
              previous: zeroWindow,
              daily,
            },
          }
        : {}),
      generated_at: new Date().toISOString(),
      tracking_since: localDateKey(new Date(startedAt)),
      compression_tracking_since: localDateKey(),
      subject: usageSubjectMeta('main'),
    })
  })

  app.get('/status', (c) => {
    return c.json({
      profile: config.profile,
      setup_mode: runtime.state.setup_mode,
      provider: runtime.state.current_provider,
      model: runtime.state.current_model,
      error_state: runtime.state.error_state ?? null,
      memory_store: runtime.memory.storeName,
      memory_embedder: runtime.memory.embedderName,
      connected_clients: streamHub.connectedParticipants(),
      channels: channels?.listStatus() ?? [],
    })
  })
}
