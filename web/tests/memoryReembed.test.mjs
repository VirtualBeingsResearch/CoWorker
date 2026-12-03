import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { ENGLISH_PHRASES } from '../src/i18n/catalog.ts';
import {
  EMBEDDER_COMPATIBILITY_STATES,
  REEMBED_PHASES,
  backupSourceLabelKey,
  collectionLabelKey,
  collectionStatusLabelKey,
  hasCleanupTargets,
  reembedNeedsAttention,
  reembedPercent,
  reembedPhaseLabelKey,
  reembedSummaryLabelKey,
  reembedSummaryTone,
} from '../src/admin/memoryReembed.ts';

const cjk = /[\u3400-\u9fff]/;
const panel = await readFile(
  new URL('../src/admin/MemoryReembedPanel.tsx', import.meta.url),
  'utf8',
);
const helper = await readFile(new URL('../src/admin/memoryReembed.ts', import.meta.url), 'utf8');
const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8');
const styles = await readFile(new URL('../src/admin/admin.css', import.meta.url), 'utf8');

function job(overrides = {}) {
  return {
    state: 'running',
    run_id: 'run-1',
    phase: 'reembedding_memories',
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
    supported: true,
    store_name: 'chroma',
    current_embedder: {
      kind: 'openai',
      model: 'text-embedding-3-small',
      dimension: 1536,
      fingerprint: 'fp-demo',
    },
    needs_migration: false,
    can_start: true,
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
  name: 'memories_migration_backup',
  source_collection: 'memories',
  id: 'backup-1',
  record_count: 10,
  dimension: 1536,
  embedder_model: 'text-embedding-3-small',
  created_at: '2026-01-02T03:04:05.000Z',
};

test('reembedPercent reports clamped whole-number progress', () => {
  assert.equal(reembedPercent(job({ total_records: 100, processed_records: 25 })), 25);
  assert.equal(reembedPercent(job({ total_records: 3, processed_records: 1 })), 33);
  assert.equal(reembedPercent(job({ total_records: 0, processed_records: 0 })), 0);
  assert.equal(reembedPercent(job({ total_records: 10, processed_records: -4 })), 0);
  assert.equal(reembedPercent(job({ total_records: 10, processed_records: 99 })), 100);
  assert.equal(
    reembedPercent(job({ state: 'completed', phase: 'completed', total_records: 0, processed_records: 0 })),
    100,
  );
});

test('reembedSummaryTone distinguishes healthy, warning, running, and unsupported', () => {
  assert.equal(reembedSummaryTone(status()), 'ok');
  assert.equal(reembedSummaryTone(status({ supported: false })), 'muted');
  assert.equal(reembedSummaryTone(status({ job: job() })), 'running');
  assert.equal(reembedSummaryTone(status({ needs_migration: true })), 'warn');
  assert.equal(reembedSummaryTone(status({ backups: [backup] })), 'warn');
  assert.equal(reembedSummaryTone(status({ staging_leftovers: ['orphan_staging'] })), 'warn');
  assert.equal(
    reembedSummaryTone(status({ collections: [collection({ status: 'embedder_unavailable' })] })),
    'warn',
  );
  assert.equal(
    reembedSummaryTone(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    'warn',
  );
});

test('reembedSummaryLabelKey names every compatibility outcome', () => {
  assert.equal(reembedSummaryLabelKey(status()), '正常');
  assert.equal(reembedSummaryLabelKey(status({ job: job() })), '正在迁移');
  assert.equal(
    reembedSummaryLabelKey(status({ collections: [collection({ status: 'embedder_unavailable' })] })),
    '模型不可用',
  );
  assert.equal(reembedSummaryLabelKey(status({ needs_migration: true })), '需要迁移');
  assert.equal(reembedSummaryLabelKey(status({ backups: [backup] })), '有待清理备份');
  assert.equal(
    reembedSummaryLabelKey(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    '迁移失败',
  );
  assert.equal(
    reembedSummaryLabelKey(status({ job: job({ state: 'cancelled', phase: 'cancelled' }) })),
    '迁移已取消',
  );
});

test('every helper label is a translated, CJK-free English catalog value', () => {
  const labelKeys = [
    ...EMBEDDER_COMPATIBILITY_STATES.map(collectionStatusLabelKey),
    ...REEMBED_PHASES.map(reembedPhaseLabelKey),
    collectionLabelKey('memories'),
    collectionLabelKey('graph_edges'),
    backupSourceLabelKey('memories'),
    backupSourceLabelKey('graph_edges'),
    reembedSummaryLabelKey(status()),
    reembedSummaryLabelKey(status({ job: job() })),
    reembedSummaryLabelKey(status({ needs_migration: true })),
    reembedSummaryLabelKey(status({ backups: [backup] })),
  ];
  for (const key of labelKeys) {
    assert.ok(ENGLISH_PHRASES[key], `missing English translation for ${key}`);
    assert.ok(!cjk.test(ENGLISH_PHRASES[key]), `untranslated Chinese in ${key}`);
  }
  assert.equal(collectionStatusLabelKey('legacy_unverified'), '旧库指纹未记录');
  assert.equal(reembedPhaseLabelKey('reconciling_delta'), '正在追平增量写入');
  assert.equal(collectionLabelKey('memories'), '长期记忆集合 (memories)');
  assert.equal(collectionLabelKey('custom_collection'), 'custom_collection');
  assert.equal(backupSourceLabelKey('graph_edges'), '关系图集合');
});

test('cleanup targets and attention follow backups, staging, migration, and failures', () => {
  assert.equal(hasCleanupTargets(status()), false);
  assert.equal(hasCleanupTargets(status({ backups: [backup] })), true);
  assert.equal(hasCleanupTargets(status({ staging_leftovers: ['orphan_staging'] })), true);

  assert.equal(reembedNeedsAttention(status()), false);
  assert.equal(reembedNeedsAttention(status({ needs_migration: true })), true);
  assert.equal(reembedNeedsAttention(status({ backups: [backup] })), true);
  assert.equal(reembedNeedsAttention(status({ staging_leftovers: ['orphan_staging'] })), true);
  assert.equal(
    reembedNeedsAttention(status({ job: job({ state: 'failed', phase: 'failed' }) })),
    true,
  );
  assert.equal(
    reembedNeedsAttention(
      status({ job: job({ state: 'completed', phase: 'completed', processed_records: 100 }) }),
    ),
    false,
  );
});

test('MemoryReembedPanel polls while running and calls every reembed endpoint', () => {
  assert.match(panel, /\/api\/admin\/memory\/reembed\?probe=1/);
  assert.match(panel, /\/api\/admin\/memory\/reembed\/start/);
  assert.match(panel, /\/api\/admin\/memory\/reembed\/cancel/);
  assert.match(panel, /\/api\/admin\/memory\/reembed\/backups\/cleanup/);
  assert.match(panel, /window\.setInterval\([\s\S]*?\}, 1500\)/);
  assert.match(panel, /window\.clearInterval\(timer\)/);
  assert.match(panel, /data\?\.job\.state === 'running'/);
  assert.match(panel, /role="progressbar"/);
  assert.match(panel, /aria-valuenow=\{percent\}/);
  assert.match(panel, /reembedPhaseLabelKey\(data\.job\.phase\)/);
  assert.match(panel, /disabled=\{!data\.can_start \|\| running \|\| starting\}/);
  assert.match(panel, /disabled=\{cancelling\}/);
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

test('AdminApp wires the panel into the long-term memory tab', () => {
  assert.match(adminApp, /import \{ MemoryReembedPanel \} from '\.\/MemoryReembedPanel';/);
  assert.match(adminApp, /className="page-stack memory-long-page"/);
  assert.match(
    adminApp,
    /<MemoryReembedPanel confirmationName=\{confirmationName\} spriteId=\{subject\.subjectId\} \/>/,
  );
});

test('admin styles provide responsive migration cards and progress', () => {
  assert.match(
    styles,
    /\.reembed-collections \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 10px; \}/,
  );
  assert.match(styles, /\.reembed-progress-track/);
  assert.match(styles, /@media \(max-width: 980px\) \{\s*\.reembed-collections \{ grid-template-columns: 1fr; \}/);
  assert.match(styles, /@media \(max-width: 560px\) \{[\s\S]*?\.reembed-backups \{ grid-template-columns: 1fr; \}/);
});
