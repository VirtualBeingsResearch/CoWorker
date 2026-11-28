import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { createApp } from '../src/app.js'
import { createRuntimeFromConfig } from '../src/cli.js'
import {
  clearStartupIntent,
  loadBootstrapStartupIntent,
  startupIntentPath,
  writeBootstrapStartupIntent,
} from '../src/startupIntent.js'
import { createHarness, mountApp, waitFor, type HarnessOptions } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-setup', 'content-type': 'application/json' }
const PROOF = 'ab'.repeat(32)
/** Loader arguments that match an intent written for the given provider and model. */
const matching = (model = 'm', provider = 'openai') => ({
  provider,
  model,
  availableProviders: new Set([provider]),
})

describe('bootstrap startup intent', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  const tmp = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-startup-intent-'))
    dirs.push(dir)
    return dir
  }

  it('persists until cleared and never stores credentials', () => {
    const dir = tmp()
    const file = writeBootstrapStartupIntent(dir, {
      provider: 'openai',
      model: 'custom-tool-model',
      reconnectProof: PROOF,
    })
    expect(file).toBe(startupIntentPath(dir))
    const expected = {
      reason: 'bootstrap',
      provider: 'openai',
      model: 'custom-tool-model',
      reconnectProof: PROOF,
    }
    expect(loadBootstrapStartupIntent(dir, matching('custom-tool-model'))).toEqual(expected)
    expect(readFileSync(file, 'utf8')).not.toContain('api_key')
    // Loading does not consume the marker; only an explicit clear does.
    expect(loadBootstrapStartupIntent(dir, matching('custom-tool-model'))).toEqual(expected)
    clearStartupIntent(dir)
    expect(existsSync(file)).toBe(false)
  })

  it('discards a marker that does not match the effective model configuration', () => {
    const mismatchedModel = tmp()
    writeBootstrapStartupIntent(mismatchedModel, { provider: 'openai', model: 'gpt-5.2' })
    expect(loadBootstrapStartupIntent(mismatchedModel, matching('gpt-5.5'))).toBeNull()
    expect(existsSync(startupIntentPath(mismatchedModel))).toBe(false)

    const unavailable = tmp()
    writeBootstrapStartupIntent(unavailable, { provider: 'openai', model: 'gpt-5.2' })
    expect(
      loadBootstrapStartupIntent(unavailable, {
        provider: 'openai',
        model: 'gpt-5.2',
        availableProviders: new Set(),
      }),
    ).toBeNull()
    expect(existsSync(startupIntentPath(unavailable))).toBe(false)
  })

  it('discards malformed markers', () => {
    const invalid: unknown[] = [
      { version: 99, reason: 'bootstrap', provider: 'openai', model: 'm' },
      { version: 1, reason: 'restart', provider: 'openai', model: 'm' },
      { version: 1, reason: 'bootstrap', provider: 'openai', model: 7 },
      { version: 1, reason: 'bootstrap', provider: 'openai', model: 'm', reconnect_proof: 'zz' },
      { version: 1, reason: 'bootstrap', provider: 'openai', model: 'm', reconnect_proof: 5 },
      ['not', 'an', 'object'],
    ]
    for (const [index, payload] of invalid.entries()) {
      const dir = tmp()
      writeFileSync(startupIntentPath(dir), JSON.stringify(payload), 'utf8')
      expect(loadBootstrapStartupIntent(dir, matching()), `payload #${index}`).toBeNull()
      expect(existsSync(startupIntentPath(dir)), `payload #${index}`).toBe(false)
    }

    const corrupt = tmp()
    writeFileSync(startupIntentPath(corrupt), '{not json', 'utf8')
    expect(loadBootstrapStartupIntent(corrupt, matching())).toBeNull()
    expect(existsSync(startupIntentPath(corrupt))).toBe(false)
  })

  it('serves the reconnect proof on the first start after setup, starting from a clean snapshot', async () => {
    const dir = tmp()
    const prevMock = process.env['COWORKER_ENABLE_MOCK_PROVIDER']
    process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = '1'
    try {
      const cfg = loadConfig({
        COWORKER_DATA_DIR: dir,
        COWORKER_PROFILE: 'desktop',
        LLM__DEFAULT_PROVIDER: 'mock',
        LLM__DEFAULT_MODEL: 'mock-model',
      })
      const dbPath = cfg.memory.chromaDataPath
      const snapshot = path.join(dbPath, 'short_term_snapshot.json')
      mkdirSync(dbPath, { recursive: true })
      // State written before setup completed must not leak into the new identity.
      writeFileSync(snapshot, JSON.stringify({ primary: [{ role: 'user', content: 'pre-setup' }] }))
      writeBootstrapStartupIntent(dbPath, {
        provider: 'mock',
        model: 'mock-model',
        reconnectProof: PROOF,
      })

      const booted = await createRuntimeFromConfig(cfg, {
        startupReason: 'restart',
        onRestartRequested: () => {},
      })
      try {
        expect(booted.startupIntent?.reconnectProof).toBe(PROOF)
        // A clean bootstrap start is not a resume, even when the supervisor said
        // "restart": it is reported as its own reason, in memory and on disk.
        expect(booted.runtime.startupReason).toBe('bootstrap')
        expect(booted.runtime.snapshotRestored).toBe(false)
        expect(booted.runtime.shortTerm.all()).toEqual([])
        expect(existsSync(snapshot)).toBe(false)
        expect(
          JSON.parse(readFileSync(path.join(dbPath, 'instance_status.json'), 'utf8')),
        ).toMatchObject({ startup_reason: 'bootstrap', is_restart: false })

        const app = createApp({
          config: cfg,
          runtime: booted.runtime,
          tokens: booted.tokens,
          streamHub: booted.streamHub,
          channels: booted.channels,
          openaiChannel: booted.openaiChannel,
          bootstrapReconnectProof: booted.startupIntent?.reconnectProof ?? '',
          adminToken: 'adm-bootstrap',
        })
        const res = await app.request('/api/bootstrap/reconnect', {
          headers: { origin: 'https://old-admin.example' },
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ proof: PROOF })
        expect(res.headers.get('cache-control')).toBe('no-store')
        expect(res.headers.get('access-control-allow-origin')).toBe('*')
        // The admin console keys its first-run hints off this label.
        const overview = await app.request('/api/admin/overview', {
          headers: { authorization: 'Bearer adm-bootstrap' },
        })
        expect(overview.status).toBe(200)
        expect(
          ((await overview.json()) as { status: { startup_reason: string } }).status.startup_reason,
        ).toBe('bootstrap')

        // What `main()` does once the instance is up.
        expect(booted.memoryDbPath).toBe(dbPath)
        clearStartupIntent(booted.memoryDbPath)
        expect(existsSync(startupIntentPath(booted.memoryDbPath))).toBe(false)
      } finally {
        await booted.close()
      }
    } finally {
      if (prevMock === undefined) delete process.env['COWORKER_ENABLE_MOCK_PROVIDER']
      else process.env['COWORKER_ENABLE_MOCK_PROVIDER'] = prevMock
    }
  })

  it('starts without an intent and answers 404 from /api/bootstrap/reconnect', async () => {
    const harness = await createHarness()
    try {
      const res = await mountApp(harness).request('/api/bootstrap/reconnect')
      expect(res.status).toBe(404)
    } finally {
      await harness.close()
    }
  })
})

describe('POST /api/admin/bootstrap', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(harnessOptions: HarnessOptions = {}) {
    const harness = await createHarness({ adminToken: 'adm-setup', ...harnessOptions })
    cleanups.push(() => harness.close())
    let restarts = 0
    harness.runtime.setOnRestartRequested(() => {
      restarts += 1
    })
    const app = mountApp(harness)
    const post = (body: unknown) =>
      app.request('/api/admin/bootstrap', {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify(body),
      })
    const detail = async (res: Response) => ((await res.json()) as { detail: unknown }).detail
    const configFile = harness.config.admin.configFile
    const overrides = () =>
      existsSync(configFile)
        ? (JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>)
        : null
    const intentFile = startupIntentPath(harness.config.memory.chromaDataPath)
    return { harness, app, post, detail, overrides, intentFile, restarts: () => restarts }
  }

  const openai = (extra: Record<string, unknown> = {}) => ({
    provider_type: 'openai',
    model: 'gpt-4o-mini',
    api_key: 'sk-bootstrap-secret',
    ...extra,
  })

  it('requires declared capabilities for a model outside the provider catalog', async () => {
    const { post, detail, overrides, restarts } = await boot({ setupMode: true })
    const custom = await post(openai({ model: 'my-custom-tool-model' }))
    expect(custom.status).toBe(422)
    expect(await detail(custom)).toBe(
      tr('api.admin.custom_model_confirmation_required', {
        model: 'my-custom-tool-model',
        provider: 'openai',
      }),
    )
    expect(overrides()).toBeNull()
    expect(restarts()).toBe(0)

    // Declaring the capabilities is the explicit confirmation Python asks for.
    const confirmed = await post(
      openai({ model: 'my-custom-tool-model', model_capabilities: { tools: true } }),
    )
    expect(confirmed.status).toBe(202)
  })

  it('refuses a model declared without tool calling, and rejects malformed requests', async () => {
    const { post, detail, overrides } = await boot({ setupMode: true })
    const noTools = await post(
      openai({ model: 'my-custom-tool-model', model_capabilities: { tools: false } }),
    )
    expect(noTools.status).toBe(422)
    expect(await detail(noTools)).toBe(
      tr('api.admin.unsupported_tool_model', { model: 'my-custom-tool-model', provider: 'openai' }),
    )

    const cases: Array<[Record<string, unknown>, number, unknown]> = [
      [
        openai({ provider_type: 'not-a-provider' }),
        422,
        tr('api.admin.provider_type_unsupported', { provider_type: 'not-a-provider' }),
      ],
      [{ model: 'gpt-4o-mini', api_key: 'k' }, 422, tr('api.admin.provider_type_required')],
      [openai({ model: '' }), 422, tr('api.admin.model_required')],
      [openai({ api_key: '' }), 422, tr('api.admin.api_key_required')],
      [openai({ reconnect_proof: 'ABC' }), 422, tr('api.admin.reconnect_proof_invalid')],
      [
        openai({ coworker_name: 'n'.repeat(81) }),
        422,
        tr('api.admin.field_too_long', { field: 'coworker_name', max: 80 }),
      ],
      [
        openai({ configuration: { llm: { default_provider: 'other' } } }),
        422,
        tr('api.admin.bootstrap_field_managed', { path: 'llm.default_provider' }),
      ],
      // The secret path rules of the configuration service apply to setup too,
      // with the status codes Python answers: 400 for an unwritable path, 422 for a bad type.
      [
        openai({ secrets: { 'agent.identity_dir': '/elsewhere' } }),
        400,
        tr('api.admin.secret_not_writable', { path: 'agent.identity_dir' }),
      ],
      [
        openai({ secrets: { 'web_search.tavily_api_key': 42 } }),
        422,
        tr('api.admin.secret_value_invalid', { path: 'web_search.tavily_api_key' }),
      ],
    ]
    for (const [index, [body, status, expected]] of cases.entries()) {
      const res = await post(body)
      expect(res.status, `case #${index}`).toBe(status)
      expect(await detail(res), `case #${index}`).toBe(expected)
    }
    expect(overrides()).toBeNull()
  })

  it('persists the connection, the identity, and the startup intent, then restarts', async () => {
    const { harness, post, overrides, intentFile, restarts } = await boot({ setupMode: true })
    const res = await post(
      openai({
        coworker_name: 'Nova',
        reconnect_proof: PROOF,
        configuration: { agent: { passive_mode: true } },
      }),
    )
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ accepted: true, restarting: true })

    const saved = overrides() as {
      llm?: {
        default_provider?: string
        default_model?: string
        managed_providers?: Array<Record<string, unknown>>
      }
      agent?: { passive_mode?: boolean }
    }
    expect(saved.llm?.default_provider).toBe('openai')
    expect(saved.llm?.managed_providers?.[0]).toMatchObject({
      name: 'openai',
      type: 'openai',
      api_key: 'sk-bootstrap-secret',
      default_model: 'gpt-4o-mini',
    })
    expect(saved.agent?.passive_mode).toBe(true)
    expect(readFileSync(path.join(harness.identity.dir, 'name.txt'), 'utf8')).toBe('Nova')
    expect(harness.runtime.identity.name).toBe('Nova')
    expect(JSON.parse(readFileSync(intentFile, 'utf8'))).toEqual({
      version: 1,
      reason: 'bootstrap',
      provider: 'openai',
      model: 'gpt-4o-mini',
      reconnect_proof: PROOF,
    })
    // Setup only persists; the values take effect after the restart, as in Python.
    expect(harness.runtime.state.passive_mode).toBe(false)

    // The connection is now initialized as far as this process is concerned.
    expect((await post(openai())).status).toBe(409)
    expect(await waitFor(() => restarts() === 1, 3_000)).toBe(true)
  })

  it('answers 409 while a restart from an earlier change is still pending', async () => {
    // Pending restart state lives in the router, so the change and the setup attempt
    // must go through the same app instance.
    const { app, post } = await boot({ noProviders: true })
    const changed = await app.request('/api/admin/config', {
      method: 'PATCH',
      headers: ADMIN,
      body: JSON.stringify({ changes: { api: { host: '0.0.0.0' } } }),
    })
    expect(changed.status).toBe(200)
    expect((await post(openai())).status).toBe(409)
  })

  it('rolls back the identity and the startup marker when the configuration cannot be written', async () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), 'coworker-bootstrap-rollback-'))
    cleanups.push(async () => rmSync(outer, { recursive: true, force: true }))
    // A regular file where the admin config directory should be makes the write fail.
    const blocker = path.join(outer, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const { harness, post, intentFile, restarts } = await boot({
      setupMode: true,
      env: { ADMIN__CONFIG_FILE: path.join(blocker, 'admin_config.json') },
    })
    harness.identity.update({ name: 'Lumen' })

    const res = await post(openai({ coworker_name: 'Nova', reconnect_proof: PROOF }))
    expect(res.status).toBe(500)

    const nameFile = path.join(harness.identity.dir, 'name.txt')
    expect(readFileSync(nameFile, 'utf8')).toBe('Lumen')
    expect(harness.runtime.identity.name).toBe('Lumen')
    expect(existsSync(intentFile)).toBe(false)
    expect(restarts()).toBe(0)
    // Nothing was left pending, so a retry is not mistaken for a completed setup.
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect((await post(openai({ coworker_name: 'Nova' }))).status).toBe(500)
  })
})
