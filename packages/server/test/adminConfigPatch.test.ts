import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, resetLogging } from '@coworker/core'
import { tr } from '@coworker/i18n'
import type { ServerAppOptions } from '../src/app.js'
import { createHarness, mountApp, type HarnessOptions } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }
const SOURCE_A = 'adbf7086-422d-48a0-8007-2a192b751d97'
const SOURCE_B = '0f2f6e1e-4a2b-4c3d-9e8f-123456789abc'

describe('PATCH /api/admin/config validation', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot(
    harnessOptions: HarnessOptions = {},
    appExtra: Partial<ServerAppOptions> = {},
  ) {
    const harness = await createHarness({ adminToken: 'adm-tok', ...harnessOptions })
    cleanups.push(() => harness.close())
    const app = mountApp(harness, appExtra)
    const patch = (body: unknown) =>
      app.request('/api/admin/config', {
        method: 'PATCH',
        headers: ADMIN,
        body: JSON.stringify(body),
      })
    const snapshot = async () =>
      (await (await app.request('/api/admin/config', { headers: ADMIN })).json()) as {
        pending_restart: boolean
        secret_status: Record<string, { configured: boolean; last4: string }>
      }
    const overridesFile = harness.config.admin.configFile
    const savedOverrides = (): Record<string, unknown> | null =>
      existsSync(overridesFile)
        ? (JSON.parse(readFileSync(overridesFile, 'utf8')) as Record<string, unknown>)
        : null
    return { harness, app, patch, snapshot, savedOverrides, overridesFile }
  }

  it('gives a managed provider without a model the same default the start-up gives it', async () => {
    const providers = [
      { name: 'zhipu-main', type: 'zhipu', api_key: 'sk-zhipu' },
      {
        name: 'gateway',
        type: 'openai_compatible',
        api_key: 'sk-gateway',
        base_url: 'https://gateway.invalid/v1',
      },
    ]
    const added = await boot()
    const res = await added.patch({ changes: { llm: { managed_providers: providers } } })
    expect(res.status).toBe(200)
    expect(added.harness.runtime.brain.getProvider('zhipu-main')?.defaultModel).toBe('glm-5.3')
    expect(added.harness.runtime.brain.getProvider('gateway')?.defaultModel).toBe('gpt-5.4')

    // A configured default model still comes before the catalog.
    const shared = await boot({ env: { LLM__DEFAULT_MODEL: 'shared-model' } })
    const inherited = await shared.patch({ changes: { llm: { managed_providers: providers } } })
    expect(inherited.status).toBe(200)
    expect(shared.harness.runtime.brain.getProvider('zhipu-main')?.defaultModel).toBe(
      'shared-model',
    )
    expect(shared.harness.runtime.brain.getProvider('gateway')?.defaultModel).toBe('shared-model')
  })

  it('refuses secrets outside the writable paths with 400 and persists nothing', async () => {
    const { patch, savedOverrides } = await boot()
    for (const secretPath of [
      'agent.identity_dir',
      'llm.default_provider',
      'api.host',
      'telegram.bots',
      'llm.managed_providers.0.base_url',
    ]) {
      const res = await patch({
        changes: { agent: { passive_mode: true } },
        secrets: { [secretPath]: 'anything' },
      })
      expect(res.status, secretPath).toBe(400)
      expect(((await res.json()) as { detail: string }).detail, secretPath).toBe(
        tr('api.admin.secret_not_writable', { path: secretPath }),
      )
    }
    // The valid `changes` in the same request were not written either.
    expect(savedOverrides()).toBeNull()
  })

  it('treats a non-string secret as 422 instead of clearing the stored value', async () => {
    const { patch, snapshot, savedOverrides } = await boot()
    const set = await patch({ secrets: { 'web_search.tavily_api_key': 'sk-existing-0001' } })
    expect(set.status).toBe(200)
    expect((await snapshot()).secret_status['web_search.tavily_api_key']).toEqual({
      configured: true,
      last4: '0001',
    })

    for (const badValue of [123, true, { nested: 'x' }, ['a']]) {
      const res = await patch({ secrets: { 'web_search.tavily_api_key': badValue } })
      expect(res.status).toBe(422)
      expect(((await res.json()) as { detail: string }).detail).toBe(
        tr('api.admin.secret_value_invalid', { path: 'web_search.tavily_api_key' }),
      )
    }
    const notAnObject = await patch({ secrets: ['web_search.tavily_api_key'] })
    expect(notAnObject.status).toBe(422)
    expect(((await notAnObject.json()) as { detail: string }).detail).toBe(
      tr('api.admin.secrets_invalid'),
    )

    expect((await snapshot()).secret_status['web_search.tavily_api_key']).toEqual({
      configured: true,
      last4: '0001',
    })
    expect((savedOverrides()?.['web_search'] as Record<string, unknown>)['tavily_api_key']).toBe(
      'sk-existing-0001',
    )

    // An explicit null is the supported way to clear a secret.
    const cleared = await patch({ secrets: { 'web_search.tavily_api_key': null } })
    expect(cleared.status).toBe(200)
    expect((await snapshot()).secret_status['web_search.tavily_api_key']?.configured).toBe(false)
  })

  it('validates extra communication token names written through secrets', async () => {
    const { patch, harness } = await boot()
    const reserved = await patch({ secrets: { 'api.communication_tokens.api': 'cwct_v1_x' } })
    expect(reserved.status).toBe(400)
    expect(((await reserved.json()) as { detail: string }).detail).toBe(
      tr('config.api.token_name_reserved', { name: 'api' }),
    )

    const invalid = await patch({ secrets: { 'api.communication_tokens.Bad_Name': 'cwct_v1_x' } })
    expect(invalid.status).toBe(400)

    const created = await patch({
      secrets: { 'api.communication_tokens.cursor': 'cwct_v1_cursor_secret_token' },
    })
    expect(created.status).toBe(200)
    expect(harness.tokens.matches('Bearer cwct_v1_cursor_secret_token')).toBe(true)

    const removed = await patch({ secrets: { 'api.communication_tokens.cursor': null } })
    expect(removed.status).toBe(200)
    expect(harness.tokens.matches('Bearer cwct_v1_cursor_secret_token')).toBe(false)
  })

  it('only clears overrides that name a real configuration field', async () => {
    const { patch, savedOverrides } = await boot()
    expect((await patch({ changes: { agent: { paused: true } } })).status).toBe(200)
    expect((savedOverrides()?.['agent'] as Record<string, unknown> | undefined)?.['paused']).toBe(
      true,
    )

    for (const clearPath of ['agent.not_a_field', 'agent', 'nosuch.section', '']) {
      const res = await patch({ clear_overrides: [clearPath] })
      expect(res.status, clearPath || '(empty)').toBe(400)
      expect(((await res.json()) as { detail: string }).detail, clearPath).toBe(
        tr('api.admin.config_field_not_clearable', { path: clearPath }),
      )
    }

    const cleared = await patch({ clear_overrides: ['agent.paused'] })
    expect(cleared.status).toBe(200)
    const agent = savedOverrides()?.['agent'] as Record<string, unknown> | undefined
    expect(agent === undefined || !('paused' in agent)).toBe(true)
  })

  it('writes a sync source token only for a configured source', async () => {
    const { patch, savedOverrides } = await boot()
    const missing = await patch({
      secrets: { [`desktop_updates.sync_sources.${SOURCE_A}.token`]: 'ghp_upstream' },
    })
    expect(missing.status).toBe(400)
    expect(((await missing.json()) as { detail: string }).detail).toBe(
      tr('api.desktop.source_token_target_missing', { source: SOURCE_A }),
    )

    const created = await patch({
      changes: {
        desktop_updates: {
          sync_sources: [
            {
              id: SOURCE_A,
              name: 'GitHub 上游',
              type: 'github',
              repository: 'VirtualBeingsResearch/CoWorker',
            },
          ],
          sync_active_source: SOURCE_A,
        },
      },
    })
    expect(created.status).toBe(200)

    const stored = await patch({
      secrets: { [`desktop_updates.sync_sources.${SOURCE_A}.token`]: 'ghp_upstream' },
    })
    expect(stored.status).toBe(200)
    const sources = (savedOverrides()?.['desktop_updates'] as Record<string, unknown>)[
      'sync_sources'
    ] as Array<Record<string, unknown>>
    expect(sources[0]?.['token']).toBe('ghp_upstream')
  })

  const githubSource = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    type: 'github',
    repository: 'VirtualBeingsResearch/CoWorker',
    ...extra,
  })

  it('rejects desktop update settings the sync service cannot honour with 422', async () => {
    const { patch, savedOverrides } = await boot()
    const root = 'desktop_updates'
    const cases: Array<[string, Record<string, unknown>, Array<string | number>]> = [
      [
        'interval below the 300s floor',
        { sync_interval_seconds: 60 },
        [root, 'sync_interval_seconds'],
      ],
      [
        'interval above the 7 day ceiling',
        { sync_interval_seconds: 8 * 24 * 3600 },
        [root, 'sync_interval_seconds'],
      ],
      ['fractional interval', { sync_interval_seconds: 300.5 }, [root, 'sync_interval_seconds']],
      ['string interval', { sync_interval_seconds: '900' }, [root, 'sync_interval_seconds']],
      [
        'duplicate source ids',
        { sync_sources: [githubSource(SOURCE_A, 'A'), githubSource(SOURCE_A, 'B')] },
        [root, ''],
      ],
      [
        'duplicate source names (case-insensitive)',
        {
          sync_sources: [
            githubSource(SOURCE_A, 'GitHub 上游'),
            githubSource(SOURCE_B, 'github 上游'),
          ],
        },
        [root, ''],
      ],
      [
        'empty source name',
        { sync_sources: [{ id: SOURCE_A, name: '   ', type: 'github' }] },
        [root, 'sync_sources', 0, 'name'],
      ],
      [
        'non-UUID source id',
        { sync_sources: [githubSource('not-a-uuid', 'A')] },
        [root, 'sync_sources', 0, 'id'],
      ],
      [
        'unknown source type',
        { sync_sources: [{ id: SOURCE_A, name: 'A', type: 'gitlab' }] },
        [root, 'sync_sources', 0, 'type'],
      ],
      [
        'active source that is not configured',
        { sync_sources: [githubSource(SOURCE_A, 'A')], sync_active_source: SOURCE_B },
        [root, 'sync_active_source'],
      ],
      [
        'api_base_url with credentials and query',
        {
          sync_sources: [
            githubSource(SOURCE_A, 'A', { api_base_url: 'https://user:pw@api.github.com/v4?x=1' }),
          ],
        },
        [root, 'sync_sources', 0, 'api_base_url'],
      ],
      [
        'api_base_url that is not HTTP(S)',
        { sync_sources: [githubSource(SOURCE_A, 'A', { api_base_url: 'ftp://api.github.com' })] },
        [root, 'sync_sources', 0, 'api_base_url'],
      ],
      [
        'unsafe repository',
        { sync_sources: [githubSource(SOURCE_A, 'A', { repository: 'owner/../name' })] },
        [root, 'sync_sources', 0, 'repository'],
      ],
      [
        'run limit below the asset limit',
        { sync_max_asset_bytes: 4096, sync_max_run_bytes: 2048 },
        [root, 'sync_max_run_bytes'],
      ],
      ['asset limit below 1 KiB', { sync_max_asset_bytes: 10 }, [root, 'sync_max_asset_bytes']],
    ]

    for (const [label, section, loc] of cases) {
      const before = savedOverrides()
      const res = await patch({ changes: { desktop_updates: section } })
      expect(res.status, label).toBe(422)
      const detail = (await res.json()) as {
        detail: Array<{ loc: Array<string | number>; msg: string }>
      }
      expect(Array.isArray(detail.detail), label).toBe(true)
      expect(
        detail.detail.some((issue) => JSON.stringify(issue.loc) === JSON.stringify(loc)),
        `${label}: ${JSON.stringify(detail.detail)}`,
      ).toBe(true)
      expect(
        detail.detail.every((issue) => issue.msg.length > 0),
        label,
      ).toBe(true)
      // A rejected desktop update never reaches admin_config.json.
      expect(savedOverrides(), label).toEqual(before)
    }

    // A valid upstream configuration is accepted and persisted.
    const ok = await patch({
      changes: {
        desktop_updates: {
          sync_interval_seconds: 1800,
          sync_sources: [githubSource(SOURCE_A, 'GitHub 上游')],
          sync_active_source: SOURCE_A,
        },
      },
    })
    expect(ok.status).toBe(200)
    const saved = savedOverrides()?.[root] as Record<string, unknown>
    expect(saved['sync_interval_seconds']).toBe(1800)
    expect(saved['sync_active_source']).toBe(SOURCE_A)
  })

  it('does not block unrelated edits on a legacy file that already holds an invalid interval', async () => {
    const { patch, savedOverrides, overridesFile } = await boot()
    writeFileSync(
      overridesFile,
      JSON.stringify({ desktop_updates: { sync_interval_seconds: 100 } }),
      'utf8',
    )
    const res = await patch({ changes: { agent: { passive_mode: true } } })
    expect(res.status).toBe(200)
    expect(
      (savedOverrides()?.['desktop_updates'] as Record<string, unknown>)['sync_interval_seconds'],
    ).toBe(100)
  })

  it('applies the new values to the runtime before writing admin_config.json', async () => {
    const { patch, savedOverrides } = await boot(
      {},
      {
        onWebSearchChange: () => {
          throw new Error('search backend exploded')
        },
      },
    )
    const res = await patch({ changes: { web_search: { provider: 'tavily' } } })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { detail: string }).detail).toBe(
      tr('api.admin.runtime_apply_failed', { error: 'search backend exploded' }),
    )
    // Nothing was persisted, so the file never runs ahead of the running process.
    expect(savedOverrides()).toBeNull()
  })

  it('keeps reporting invalid templates and memory backends as 422', async () => {
    const { patch, savedOverrides } = await boot()
    const template = await patch({
      changes: { agent: { system_prompt_template: '{{UNKNOWN_VAR}}' } },
    })
    expect(template.status).toBe(422)
    const backend = await patch({ changes: { memory: { backend: 'sqlite' } } })
    expect(backend.status).toBe(422)
    expect(savedOverrides()).toBeNull()
  })

  it('answers 409 while a restart is pending and no model is available', async () => {
    const { patch, app } = await boot({ noProviders: true })
    const first = await patch({ changes: { api: { host: '0.0.0.0' } } })
    expect(first.status).toBe(200)
    expect(((await first.json()) as { requires_restart: string[] }).requires_restart).toContain(
      'api.host',
    )

    const second = await patch({ changes: { agent: { paused: true } } })
    expect(second.status).toBe(409)
    expect(((await second.json()) as { detail: string }).detail).toBe(
      tr('api.admin.already_initialized'),
    )

    // The mem0 section of PATCH /api/admin/model goes through the same guard.
    const model = await app.request('/api/admin/model', {
      method: 'PATCH',
      headers: ADMIN,
      body: JSON.stringify({ mem0: { provider: 'mock' } }),
    })
    expect(model.status).toBe(409)

    // With a model available the same sequence is accepted.
    const healthy = await boot()
    expect((await healthy.patch({ changes: { api: { host: '0.0.0.0' } } })).status).toBe(200)
    expect((await healthy.patch({ changes: { agent: { paused: true } } })).status).toBe(200)
  })

  it('keeps restart reasons pending across later hot-reload-only patches', async () => {
    const { patch, snapshot, app } = await boot()
    await patch({ changes: { api: { host: '0.0.0.0' } } })
    const hot = await patch({ changes: { agent: { passive_mode: true } } })
    expect(hot.status).toBe(200)
    // The response describes this patch only...
    expect(((await hot.json()) as { pending_restart: boolean }).pending_restart).toBe(false)
    // ...while the instance still reports the outstanding restart.
    expect((await snapshot()).pending_restart).toBe(true)
    const overview = (await (
      await app.request('/api/admin/overview', { headers: ADMIN })
    ).json()) as { pending_restart: boolean }
    expect(overview.pending_restart).toBe(true)
  })

  it('says once what the long-term memory LLM was reconfigured to', async () => {
    const { patch, harness } = await boot()
    const consoleLines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => consoleLines.push(line),
    })
    // The lines about the memory LLM, without the clock prefix; the level label
    // is padded to eight characters.
    const reconfigured = () =>
      consoleLines
        .filter((line) => line.includes('Long-term memory LLM reconfigured'))
        .map((line) => line.replace(/^\d{2}:\d{2}:\d{2} \| /, ''))
    try {
      const saved = await patch({
        changes: {
          memory: {
            mem0_llm_provider: 'mock',
            mem0_llm_model: 'memory-model',
            mem0_llm_thinking: true,
          },
        },
      })
      expect(saved.status).toBe(200)
      expect(harness.runtime.brain.getMemoryExtractConfig()).toEqual({
        provider: 'mock',
        model: 'memory-model',
        thinking: true,
      })
      // Three fields changed in one save, which is one line.
      expect(reconfigured()).toEqual([
        `${'INFO'.padEnd(8)} | [server.adminConfigSnapshot.memory] Long-term memory LLM reconfigured: provider=mock model=memory-model`,
      ])

      // An empty model means "follow the active model", and that is what the line says.
      consoleLines.length = 0
      const cleared = await patch({ changes: { memory: { mem0_llm_model: '' } } })
      expect(cleared.status).toBe(200)
      expect(reconfigured()).toEqual([
        `${'INFO'.padEnd(8)} | [server.adminConfigSnapshot.memory] Long-term memory LLM reconfigured: provider=mock model=follow the active model`,
      ])
    } finally {
      resetLogging()
    }
  })
})
