import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const en = JSON.parse(
  await readFile(new URL('../src/features/memory/locales/en.json', import.meta.url), 'utf8'),
)
const zh = JSON.parse(
  await readFile(new URL('../src/features/memory/locales/zh-CN.json', import.meta.url), 'utf8'),
)
import {
  EMBEDDER_COMPATIBILITY_STATES,
  MEMORY_BACKUP_KINDS,
  MEMORY_MIGRATION_PHASES,
  backendLabelKey,
  backupKindLabelKey,
  collectionNameLabelKey,
  collectionStatusLabelKey,
  hasCleanupTargets,
  migrationPercent,
  migrationPhaseLabelKey,
  migrationSummaryLabelKey,
  migrationSummaryTone,
  otherBackendOption,
} from '../src/admin/memoryMigration.ts'

const cjk = /[\u3400-\u9fff]/
const panel = await readFile(
  new URL('../src/admin/MemoryMigrationPanel.tsx', import.meta.url),
  'utf8',
)
const adminApp = await readFile(
  new URL('../src/admin/AdminMemoryPage.tsx', import.meta.url),
  'utf8',
)
const styles = await readFile(
  new URL('../src/admin/MemoryMigrationPanel.module.css', import.meta.url),
  'utf8',
)

function job(overrides = {}) {
  return {
    state: 'running',
    run_id: 'run-1',
    mode: 'backend_switch',
    source_backend: 'file',
    target_backend: 'mem0',
    target_embedder: null,
    phase: 'migrating_memories',
    started_at: '2026-01-02T03:04:05.000Z',
    finished_at: null,
    total_records: 100,
    processed_records: 25,
    memories_total: 60,
    memories_processed: 20,
    graph_total: 40,
    graph_processed: 5,
    delta_reconciled: 0,
    backups_created: [],
    hot_swapped: false,
    error: null,
    ...overrides,
  }
}

function collection(overrides = {}) {
  return {
    name: 'memories',
    record_count: 10,
    staged_lexical_count: 0,
    dimension: 1536,
    embedder_kind: 'openai',
    embedder_model: 'text-embedding-3-small',
    embedder_fingerprint: 'fp-demo',
    status: 'compatible',
    ...overrides,
  }
}

function status(overrides = {}) {
  return {
    current_backend: 'mem0',
    store_name: 'chroma',
    current_embedder: {
      kind: 'openai',
      model: 'text-embedding-3-small',
      dimension: 1536,
      fingerprint: 'fp-demo',
    },
    available_backends: [
      { backend: 'file', available: true, reason: null },
      { backend: 'mem0', available: true, reason: null },
    ],
    needs_reembed: false,
    can_reembed: true,
    collections: [
      collection(),
      collection({ name: 'graph_edges', record_count: 4, dimension: 1536 }),
    ],
    backups: [],
    staging_leftovers: [],
    job: job({ state: 'idle', phase: 'idle', total_records: 0, processed_records: 0 }),
    ...overrides,
  }
}

const backup = {
  id: 'chroma_collection:memories__backup_1',
  kind: 'chroma_collection',
  name: 'memories__backup_1',
  source: 'memories',
  record_count: 10,
  dimension: 1536,
  embedder_model: 'text-embedding-3-small',
  created_at: '2026-01-02T03:04:05.000Z',
}

test('migrationPercent reports clamped whole-number progress', () => {
  assert.equal(migrationPercent(job({ total_records: 100, processed_records: 25 })), 25)
  assert.equal(migrationPercent(job({ total_records: 3, processed_records: 1 })), 33)
  assert.equal(migrationPercent(job({ total_records: 0, processed_records: 0 })), 0)
  assert.equal(migrationPercent(job({ total_records: 10, processed_records: -4 })), 0)
  assert.equal(migrationPercent(job({ total_records: 10, processed_records: 99 })), 100)
  assert.equal(
    migrationPercent(
      job({ state: 'completed', phase: 'completed', total_records: 0, processed_records: 0 }),
    ),
    100,
  )
})

test('migrationSummaryTone distinguishes healthy, warning, running, and file stores', () => {
  assert.equal(migrationSummaryTone(status()), 'ok')
  assert.equal(migrationSummaryTone(status({ current_backend: 'file' })), 'muted')
  assert.equal(migrationSummaryTone(status({ job: job() })), 'running')
  assert.equal(migrationSummaryTone(status({ needs_reembed: true })), 'warn')
  assert.equal(migrationSummaryTone(status({ backups: [backup] })), 'warn')
  assert.equal(migrationSummaryTone(status({ staging_leftovers: ['orphan_staging'] })), 'warn')
  assert.equal(
    migrationSummaryTone(status({ collections: [collection({ status: 'embedder_unavailable' })] })),
    'warn',
  )
  assert.equal(
    migrationSummaryTone(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    'warn',
  )
})

test('migrationSummaryLabelKey names every compatibility outcome', () => {
  assert.equal(migrationSummaryLabelKey(status()), 'memory.migration_healthy')
  assert.equal(
    migrationSummaryLabelKey(status({ current_backend: 'file' })),
    'memory.migration_no_vector_index_required',
  )
  assert.equal(migrationSummaryLabelKey(status({ job: job() })), 'memory.migration_migrating')
  assert.equal(
    migrationSummaryLabelKey(
      status({ collections: [collection({ status: 'embedder_unavailable' })] }),
    ),
    'memory.migration_model_unavailable',
  )
  assert.equal(
    migrationSummaryLabelKey(status({ needs_reembed: true })),
    'memory.migration_migration_needed',
  )
  assert.equal(
    migrationSummaryLabelKey(status({ backups: [backup] })),
    'memory.migration_backups_pending_cleanup',
  )
  assert.equal(
    migrationSummaryLabelKey(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    'memory.migration_migration_failed',
  )
  assert.equal(
    migrationSummaryLabelKey(status({ job: job({ state: 'cancelled', phase: 'cancelled' }) })),
    'memory.migration_migration_cancelled',
  )
})

test('backend labels match the two unified migration targets', () => {
  assert.equal(backendLabelKey('file'), 'memory.migration_markdown_files_file')
  assert.equal(backendLabelKey('mem0'), 'memory.migration_chroma_vector_store_mem0')
  assert.equal(backendLabelKey('custom'), 'custom')
})

test('collection and backup labels cover both storage families', () => {
  assert.equal(
    collectionNameLabelKey('memories'),
    'memory.migration_long_term_memory_collection_memories',
  )
  assert.equal(
    collectionNameLabelKey('graph_edges'),
    'memory.migration_graph_collection_graph_edges',
  )
  assert.equal(collectionNameLabelKey('long_term'), 'memory.migration_markdown_memory_files')
  assert.equal(collectionNameLabelKey('entities'), 'memory.migration_entity_relation_cards')
  assert.equal(collectionNameLabelKey('custom_collection'), 'custom_collection')
  assert.equal(backupKindLabelKey('chroma_collection'), 'memory.migration_chroma_collection_backup')
  assert.equal(backupKindLabelKey('file_directory'), 'memory.migration_markdown_directory_backup')
  assert.equal(
    backupKindLabelKey('chroma_directory'),
    'memory.migration_chroma_data_directory_backup',
  )
})

test('every helper label is a translated, CJK-free English catalog value', () => {
  const labelKeys = [
    ...EMBEDDER_COMPATIBILITY_STATES.map(collectionStatusLabelKey),
    ...MEMORY_MIGRATION_PHASES.map(migrationPhaseLabelKey),
    ...MEMORY_BACKUP_KINDS.map(backupKindLabelKey),
    collectionNameLabelKey('memories'),
    collectionNameLabelKey('graph_edges'),
    collectionNameLabelKey('long_term'),
    collectionNameLabelKey('entities'),
    backendLabelKey('file'),
    backendLabelKey('mem0'),
    migrationSummaryLabelKey(status()),
    migrationSummaryLabelKey(status({ current_backend: 'file' })),
    migrationSummaryLabelKey(status({ job: job() })),
    migrationSummaryLabelKey(status({ needs_reembed: true })),
    migrationSummaryLabelKey(status({ backups: [backup] })),
  ]
  for (const key of labelKeys) {
    assert.ok(en[key.replace(/^memory\./, '')], `missing English translation for ${key}`)
    assert.ok(!cjk.test(en[key.replace(/^memory\./, '')]), `untranslated Chinese in ${key}`)
  }
  assert.equal(
    collectionStatusLabelKey('legacy_unverified'),
    'memory.migration_legacy_store_has_no_recorded_fingerprint',
  )
  assert.equal(
    migrationPhaseLabelKey('migrating_memories'),
    'memory.migration_migrating_long_term_memories',
  )
  assert.equal(
    migrationPhaseLabelKey('reconciling_delta'),
    'memory.migration_reconciling_incremental_writes',
  )
  assert.equal(migrationPhaseLabelKey('swapping'), 'memory.migration_hot_swapping_the_store')
})

test('cleanup targets and the opposite backend follow the snapshot', () => {
  assert.equal(hasCleanupTargets(status()), false)
  assert.equal(hasCleanupTargets(status({ backups: [backup] })), true)
  assert.equal(hasCleanupTargets(status({ staging_leftovers: ['orphan_staging'] })), true)

  assert.deepEqual(otherBackendOption(status()), {
    backend: 'file',
    available: true,
    reason: null,
  })
  assert.deepEqual(otherBackendOption(status({ current_backend: 'file' })), {
    backend: 'mem0',
    available: true,
    reason: null,
  })
  assert.deepEqual(
    otherBackendOption(
      status({
        current_backend: 'file',
        available_backends: [
          { backend: 'file', available: true, reason: null },
          { backend: 'mem0', available: false, reason: 'Chroma is not configured' },
        ],
      }),
    ),
    { backend: 'mem0', available: false, reason: 'Chroma is not configured' },
  )
  assert.equal(otherBackendOption(status({ available_backends: [] })), undefined)
})

test('MemoryMigrationPanel polls while running and calls every migration endpoint', () => {
  assert.match(panel, /\/api\/admin\/memory\/migration\?probe=1/)
  assert.match(panel, /\/api\/admin\/memory\/migration\/start/)
  assert.match(panel, /\/api\/admin\/memory\/migration\/cancel/)
  assert.match(panel, /\/api\/admin\/memory\/migration\/backups\/cleanup/)
  assert.match(panel, /window\.setInterval\([\s\S]*?\}, 1500\)/)
  assert.match(panel, /window\.clearInterval\(timer\)/)
  assert.match(panel, /data\?\.job\.state === 'running'/)
  assert.match(panel, /role="progressbar"/)
  assert.match(panel, /aria-valuenow=\{percent\}/)
  assert.match(panel, /migrationPhaseLabelKey\(data\.job\.phase\)/)
  assert.match(panel, /migrationModeLabel\(\s*t,\s*data\.job\.mode/)
  assert.match(panel, /data\.job\.state === 'completed'/)
  assert.match(panel, /memory.migration_in_place_hot_swap_is_live_no_restart_needed/)
  assert.match(panel, /memory.migration_source_preserved_note/)
  assert.match(panel, /disabled=\{cancelling\}/)
})

test('cross-backend hot-swap controls cover file -> mem0 and mem0 -> file', () => {
  assert.match(panel, /current_backend === 'file'/)
  assert.match(panel, /target_backend: 'mem0'/)
  assert.match(panel, /target_backend: 'file'/)
  assert.match(panel, /data\.current_backend === 'mem0'/)
  assert.match(panel, /memory.migration_migrate_online_and_hot_swap_to_mem0/)
  assert.match(panel, /memory.migration_migrate_online_and_hot_swap_to_file/)
  assert.match(panel, /memory.migration_rebuild_vectors_online/)
  assert.match(panel, /memory.migration_default_embedder/)
  assert.match(panel, /memory.migration_local_embedding_model_local/)
  assert.match(panel, /memory.migration_openai_compatible_endpoint_openai_compat/)
  assert.match(panel, /memory.migration_disable_vector_search_noop/)
  assert.match(panel, /embedderModel/)
  assert.match(panel, /embedderBaseUrl/)
  assert.match(panel, /embedderApiKey/)
  assert.match(
    panel,
    /target\?\.reason[\s\S]*?memory.migration_the_target_backend_is_currently_unavailable/,
  )
  assert.match(panel, /disabled=\{!target\?\.available \|\| running \|\| starting !== null\}/)
  assert.match(panel, /disabled=\{!data\.can_reembed \|\| running \|\| starting !== null\}/)
})

test('cleanup stays behind the typed confirmation name and reports its result', () => {
  assert.match(panel, /confirmationName: string/)
  assert.match(panel, /confirm_name: confirmationName/)
  assert.match(panel, /include_staging_leftovers: true/)
  assert.match(panel, /<ConfirmDialog/)
  assert.match(panel, /expected: confirmationName/)
  assert.match(panel, /confirmDisabled=\{running \|\| !confirmationName\}/)
  assert.match(panel, /setCleanupResult\(result\)/)
  assert.match(panel, /cleanupResult\.deleted\.length/)
  assert.match(panel, /cleanupResult\.failed\.length/)
  assert.match(panel, /await refreshStatus\(\)/)
  assert.match(panel, /onDismiss=\{closeCleanup\}/)
  assert.match(panel, /backupKindLabelKey\(backup\.kind\)/)
  assert.match(panel, /data\.staging_leftovers/)
})

test('migration phrases use semantic keys with matching bilingual placeholders', () => {
  const keys = Object.keys(en).filter((key) => key.startsWith('migration_'))
  assert.ok(keys.length > 0)
  assert.deepEqual(
    keys.sort(),
    Object.keys(zh)
      .filter((key) => key.startsWith('migration_'))
      .sort(),
  )
  const placeholders = (text) =>
    [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort()
  for (const key of keys) {
    assert.ok(en[key])
    assert.ok(zh[key])
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), key)
    assert.ok(!cjk.test(en[key]), key)
  }
  assert.doesNotMatch(panel, /t\(['"][^'"\n]*[\u3400-\u9fff]/)
})

test('AdminApp wires the unified panel into the long-term memory tab', () => {
  assert.match(adminApp, /import \{ MemoryMigrationPanel \} from '\.\/MemoryMigrationPanel'/)
  assert.match(adminApp, /page-stack memory-standalone/)
  assert.match(
    adminApp,
    /<MemoryMigrationPanel\s+confirmationName=\{confirmationName\}\s+spriteId=\{subject\.subjectId\}\s*\/>/,
  )
  assert.doesNotMatch(adminApp, /MemoryReembedPanel/)
})

test('admin styles provide responsive migration cards, embedder selector, and progress', () => {
  for (const selector of [
    'migration-collections',
    'migration-actions',
    'migration-embedder',
    'migration-backup-kind',
    'migration-progress-track',
  ]) {
    assert.ok(styles.includes(`.${selector}`), selector)
  }
  assert.match(styles, /@media\s*\(max-width:\s*980px\)/)
  assert.match(styles, /@media\s*\(max-width:\s*560px\)/)
  assert.match(panel, /import styles from '\.\/MemoryMigrationPanel\.module\.css'/)
  assert.doesNotMatch(panel, /className="migration-/)
})

test('migration credentials use the shared localized secret control', () => {
  assert.match(panel, /<SecretInput[\s\S]*?value=\{embedderApiKey\}/)
  assert.match(panel, /showLabel=\{t\('common.show_api_key'\)\}/)
  assert.match(panel, /hideLabel=\{t\('common.hide_api_key'\)\}/)
  assert.match(panel, /clearLabel=\{t\('settings.clear_api_key'\)\}/)
  assert.match(panel, /onClear=\{\(\) => setEmbedderApiKey\(''\)\}/)
  assert.doesNotMatch(panel, /<Input\s+type="password"/)
})

test('overview uses a standalone fingerprint label and omits vector facts for file storage', () => {
  assert.equal(en.migration_fingerprint_label, 'Fingerprint')
  assert.equal(zh.migration_fingerprint_label, '模型指纹')
  assert.doesNotMatch(en.migration_fingerprint_label, /\{\{/)
  assert.match(
    panel,
    /!isFileBackend && \([\s\S]*?migration_vector_dimension[\s\S]*?migration_fingerprint_label/,
  )
  assert.doesNotMatch(panel, /t\('memory\.migration_fingerprint'\)/)
})

test('backend migration separates explanation from responsive configuration controls', () => {
  assert.match(panel, /migration-switch-controls/)
  assert.match(styles, /container-type: inline-size/)
  assert.match(styles, /@container \(min-width: 880px\)/)
  assert.match(styles, /list-style-position: inside/)
  assert.match(styles, /prefers-reduced-motion: reduce/)
})
