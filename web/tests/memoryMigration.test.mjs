import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { ENGLISH_PHRASES } from '../src/i18n/catalog.ts';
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
} from '../src/admin/memoryMigration.ts';

const cjk = /[\u3400-\u9fff]/;
const panel = await readFile(
  new URL('../src/admin/MemoryMigrationPanel.tsx', import.meta.url),
  'utf8',
);
const helper = await readFile(new URL('../src/admin/memoryMigration.ts', import.meta.url), 'utf8');
const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('../src/admin/admin.css', import.meta.url), 'utf8');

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
  };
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
  };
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
  };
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
};

test('migrationPercent reports clamped whole-number progress', () => {
  assert.equal(migrationPercent(job({ total_records: 100, processed_records: 25 })), 25);
  assert.equal(migrationPercent(job({ total_records: 3, processed_records: 1 })), 33);
  assert.equal(migrationPercent(job({ total_records: 0, processed_records: 0 })), 0);
  assert.equal(migrationPercent(job({ total_records: 10, processed_records: -4 })), 0);
  assert.equal(migrationPercent(job({ total_records: 10, processed_records: 99 })), 100);
  assert.equal(
    migrationPercent(job({ state: 'completed', phase: 'completed', total_records: 0, processed_records: 0 })),
    100,
  );
});

test('migrationSummaryTone distinguishes healthy, warning, running, and file stores', () => {
  assert.equal(migrationSummaryTone(status()), 'ok');
  assert.equal(migrationSummaryTone(status({ current_backend: 'file' })), 'muted');
  assert.equal(migrationSummaryTone(status({ job: job() })), 'running');
  assert.equal(migrationSummaryTone(status({ needs_reembed: true })), 'warn');
  assert.equal(migrationSummaryTone(status({ backups: [backup] })), 'warn');
  assert.equal(migrationSummaryTone(status({ staging_leftovers: ['orphan_staging'] })), 'warn');
  assert.equal(
    migrationSummaryTone(status({ collections: [collection({ status: 'embedder_unavailable' })] })),
    'warn',
  );
  assert.equal(
    migrationSummaryTone(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    'warn',
  );
});

test('migrationSummaryLabelKey names every compatibility outcome', () => {
  assert.equal(migrationSummaryLabelKey(status()), '正常');
  assert.equal(migrationSummaryLabelKey(status({ current_backend: 'file' })), '无需向量索引');
  assert.equal(migrationSummaryLabelKey(status({ job: job() })), '正在迁移');
  assert.equal(
    migrationSummaryLabelKey(status({ collections: [collection({ status: 'embedder_unavailable' })] })),
    '模型不可用',
  );
  assert.equal(migrationSummaryLabelKey(status({ needs_reembed: true })), '需要迁移');
  assert.equal(migrationSummaryLabelKey(status({ backups: [backup] })), '有待清理备份');
  assert.equal(
    migrationSummaryLabelKey(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    '迁移失败',
  );
  assert.equal(
    migrationSummaryLabelKey(status({ job: job({ state: 'cancelled', phase: 'cancelled' }) })),
    '迁移已取消',
  );
});

test('backend labels match the two unified migration targets', () => {
  assert.equal(backendLabelKey('file'), 'Markdown 文件（file）');
  assert.equal(backendLabelKey('mem0'), 'Chroma 向量库（mem0）');
  assert.equal(backendLabelKey('custom'), 'custom');
});

test('collection and backup labels cover both storage families', () => {
  assert.equal(collectionNameLabelKey('memories'), '长期记忆集合 (memories)');
  assert.equal(collectionNameLabelKey('graph_edges'), '关系图集合 (graph_edges)');
  assert.equal(collectionNameLabelKey('long_term'), 'Markdown 记忆文件');
  assert.equal(collectionNameLabelKey('entities'), '实体关系卡');
  assert.equal(collectionNameLabelKey('custom_collection'), 'custom_collection');
  assert.equal(backupKindLabelKey('chroma_collection'), 'Chroma 集合备份');
  assert.equal(backupKindLabelKey('file_directory'), 'Markdown 目录备份');
  assert.equal(backupKindLabelKey('chroma_directory'), 'Chroma 数据目录备份');
});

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
  ];
  for (const key of labelKeys) {
    assert.ok(ENGLISH_PHRASES[key], `missing English translation for ${key}`);
    assert.ok(!cjk.test(ENGLISH_PHRASES[key]), `untranslated Chinese in ${key}`);
  }
  assert.equal(collectionStatusLabelKey('legacy_unverified'), '旧库指纹未记录');
  assert.equal(migrationPhaseLabelKey('migrating_memories'), '正在迁移长期记忆');
  assert.equal(migrationPhaseLabelKey('reconciling_delta'), '正在追平增量写入');
  assert.equal(migrationPhaseLabelKey('swapping'), '正在热切换存储');
});

test('cleanup targets and the opposite backend follow the snapshot', () => {
  assert.equal(hasCleanupTargets(status()), false);
  assert.equal(hasCleanupTargets(status({ backups: [backup] })), true);
  assert.equal(hasCleanupTargets(status({ staging_leftovers: ['orphan_staging'] })), true);

  assert.deepEqual(otherBackendOption(status()), {
    backend: 'file',
    available: true,
    reason: null,
  });
  assert.deepEqual(otherBackendOption(status({ current_backend: 'file' })), {
    backend: 'mem0',
    available: true,
    reason: null,
  });
  assert.deepEqual(
    otherBackendOption(status({
      current_backend: 'file',
      available_backends: [
        { backend: 'file', available: true, reason: null },
        { backend: 'mem0', available: false, reason: 'Chroma is not configured' },
      ],
    })),
    { backend: 'mem0', available: false, reason: 'Chroma is not configured' },
  );
  assert.equal(otherBackendOption(status({ available_backends: [] })), undefined);
});

test('MemoryMigrationPanel polls while running and calls every migration endpoint', () => {
  assert.match(panel, /\/api\/admin\/memory\/migration\?probe=1/);
  assert.match(panel, /\/api\/admin\/memory\/migration\/start/);
  assert.match(panel, /\/api\/admin\/memory\/migration\/cancel/);
  assert.match(panel, /\/api\/admin\/memory\/migration\/backups\/cleanup/);
  assert.match(panel, /window\.setInterval\([\s\S]*?\}, 1500\)/);
  assert.match(panel, /window\.clearInterval\(timer\)/);
  assert.match(panel, /data\?\.job\.state === 'running'/);
  assert.match(panel, /role="progressbar"/);
  assert.match(panel, /aria-valuenow=\{percent\}/);
  assert.match(panel, /migrationPhaseLabelKey\(data\.job\.phase\)/);
  assert.match(panel, /migrationModeLabel\(data\.job\.mode/);
  assert.match(panel, /data\.job\.state === 'completed'/);
  assert.match(panel, /原地热切换生效（无需重启）/);
  assert.match(panel, /原始后端仍然在线且数据未被修改/);
  assert.match(panel, /disabled=\{cancelling\}/);
});

test('cross-backend hot-swap controls cover file -> mem0 and mem0 -> file', () => {
  assert.match(panel, /current_backend === 'file'/);
  assert.match(panel, /target_backend: 'mem0'/);
  assert.match(panel, /target_backend: 'file'/);
  assert.match(panel, /data\.current_backend === 'mem0'/);
  assert.match(panel, /在线迁移并热切换到 mem0/);
  assert.match(panel, /在线迁移并热切换到 file/);
  assert.match(panel, /在线重建向量/);
  assert.match(panel, /默认配置（沿用服务器当前嵌入模型）/);
  assert.match(panel, /本地嵌入模型（local）/);
  assert.match(panel, /OpenAI 兼容接口（openai_compat）/);
  assert.match(panel, /禁用向量检索（noop）/);
  assert.match(panel, /embedderModel/);
  assert.match(panel, /embedderBaseUrl/);
  assert.match(panel, /embedderApiKey/);
  assert.match(panel, /target\?\.reason[\s\S]*?目标后端当前不可用：\{\{reason\}\}/);
  assert.match(panel, /disabled=\{!target\?\.available \|\| running \|\| starting !== null\}/);
  assert.match(panel, /disabled=\{!data\.can_reembed \|\| running \|\| starting !== null\}/);
});

test('cleanup stays behind the typed confirmation name and reports its result', () => {
  assert.match(panel, /confirmationName: string/);
  assert.match(panel, /confirm_name: typedName/);
  assert.match(panel, /include_staging_leftovers: true/);
  assert.match(panel, /typedName !== confirmationName/);
  assert.match(panel, /disabled=\{[\s\S]*?running[\s\S]*?typedName !== confirmationName/);
  assert.match(panel, /setCleanupResult\(result\)/);
  assert.match(panel, /cleanupResult\.deleted\.length/);
  assert.match(panel, /cleanupResult\.failed\.length/);
  assert.match(panel, /await refreshStatus\(\)/);
  assert.match(panel, /autoFocus/);
  assert.match(panel, /backupKindLabelKey\(backup\.kind\)/);
  assert.match(panel, /data\.staging_leftovers/);
});

test('all Chinese strings in the panel and helper have English catalog entries', () => {
  const strings = new Set();
  for (const source of [panel, helper]) {
    for (const match of source.matchAll(/['"]([^'"\n]*[\u3400-\u9fff][^'"\n]*)['"]/g)) {
      strings.add(match[1]);
    }
  }
  assert.ok(strings.size > 0);
  const missing = [...strings].filter((source) => !ENGLISH_PHRASES[source]);
  assert.deepEqual(missing, []);
  const leaked = [...strings]
    .map((source) => ENGLISH_PHRASES[source])
    .filter((value) => value && cjk.test(value));
  assert.deepEqual(leaked, []);
});

test('AdminApp wires the unified panel into the long-term memory tab', () => {
  assert.match(adminApp, /import \{ MemoryMigrationPanel \} from '\.\/MemoryMigrationPanel';/);
  assert.match(adminApp, /className="page-stack memory-long-page"/);
  assert.match(
    adminApp,
    /<MemoryMigrationPanel confirmationName=\{confirmationName\} spriteId=\{subject\.subjectId\} \/>/,
  );
  assert.doesNotMatch(adminApp, /MemoryReembedPanel/);
});

test('admin styles provide responsive migration cards, embedder selector, and progress', () => {
  assert.match(
    styles,
    /\.migration-collections \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 10px; \}/,
  );
  assert.match(styles, /\.migration-actions \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 12px; \}/);
  assert.match(styles, /\.migration-embedder/);
  assert.match(styles, /\.migration-backup-kind/);
  assert.match(styles, /\.migration-progress-track/);
  assert.match(styles, /@media \(max-width: 980px\) \{\s*\.migration-collections \{ grid-template-columns: 1fr; \}/);
  assert.match(styles, /@media \(max-width: 560px\) \{[\s\S]*?\.migration-backups \{ grid-template-columns: 1fr; \}/);
  assert.doesNotMatch(styles, /\.reembed-/);
  assert.doesNotMatch(styles, /@keyframes reembed-/);
});
