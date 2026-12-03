/**
 * Pure helpers for the unified long-term memory migration panel.
 *
 * Keeping this module free of React, DOM, and i18n imports lets `node --test`
 * import it directly, like `triggers.ts`. Every human-readable phrase is a
 * Chinese source key; the React panel passes each key through `t()` so the same
 * model renders in both console languages. Percentages, tones, and label keys
 * stay deterministic so the panel remains a thin view.
 */
import type {
  CollectionEmbedderStatusInfo,
  EmbedderCompatibilityState,
  MemoryBackendOptionInfo,
  MemoryBackupKind,
  MemoryMigrationPhase,
  MemoryMigrationProgressInfo,
  MemoryMigrationStatus,
} from '../api/types';

/** The broad visual family of the compatibility badge. */
export type MigrationSummaryTone = 'ok' | 'warn' | 'running' | 'muted';

export const EMBEDDER_COMPATIBILITY_STATES: readonly EmbedderCompatibilityState[] = [
  'compatible',
  'dimension_mismatch',
  'model_mismatch',
  'legacy_unverified',
  'pending_lexical',
  'embedder_unavailable',
];

export const MEMORY_MIGRATION_PHASES: readonly MemoryMigrationPhase[] = [
  'idle',
  'probing',
  'migrating_memories',
  'migrating_graph',
  'reconciling_delta',
  'swapping',
  'completed',
  'failed',
  'cancelled',
];

export const MEMORY_BACKUP_KINDS: readonly MemoryBackupKind[] = [
  'chroma_collection',
  'file_directory',
  'chroma_directory',
];

const COLLECTION_STATUS_LABEL: Record<EmbedderCompatibilityState, string> = {
  compatible: '与当前嵌入模型一致',
  dimension_mismatch: '向量维度不匹配',
  model_mismatch: '嵌入模型不一致',
  legacy_unverified: '旧库指纹未记录',
  pending_lexical: '有词法暂存待迁移',
  embedder_unavailable: '嵌入模型不可用',
};

const MIGRATION_PHASE_LABEL: Record<MemoryMigrationPhase, string> = {
  idle: '尚未开始',
  probing: '正在探测嵌入模型',
  migrating_memories: '正在迁移长期记忆',
  migrating_graph: '正在迁移关系图',
  reconciling_delta: '正在追平增量写入',
  swapping: '正在热切换存储',
  completed: '迁移完成',
  failed: '迁移失败',
  cancelled: '迁移已取消',
};

const COLLECTION_LABEL: Record<string, string> = {
  memories: '长期记忆集合 (memories)',
  graph_edges: '关系图集合 (graph_edges)',
  long_term: 'Markdown 记忆文件',
  entities: '实体关系卡',
};

const BACKEND_LABEL: Record<string, string> = {
  file: 'Markdown 文件（file）',
  mem0: 'Chroma 向量库（mem0）',
};

const BACKUP_KIND_LABEL: Record<MemoryBackupKind, string> = {
  chroma_collection: 'Chroma 集合备份',
  file_directory: 'Markdown 目录备份',
  chroma_directory: 'Chroma 数据目录备份',
};

/**
 * Migration progress as an integer percentage. Completed runs are always 100%
 * (even for an empty store); a live run rounds down so the bar never claims
 * completion before the swap.
 */
export function migrationPercent(job: MemoryMigrationProgressInfo): number {
  if (job.state === 'completed') return 100;
  const total = Number(job.total_records);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const processed = Number(job.processed_records);
  if (!Number.isFinite(processed) || processed <= 0) return 0;
  const ratio = Math.min(1, processed / total);
  return Math.max(0, Math.min(100, Math.floor(ratio * 100)));
}

/** Old collections and staging leftovers both need explicit cleanup. */
export function hasCleanupTargets(status: MemoryMigrationStatus): boolean {
  return (status.backups?.length ?? 0) > 0 || (status.staging_leftovers?.length ?? 0) > 0;
}

/** The compatibility badge family: healthy, attention, live, or not applicable. */
export function migrationSummaryTone(status: MemoryMigrationStatus): MigrationSummaryTone {
  if (status.job.state === 'running') return 'running';
  if (status.collections.some((collection) => collection.status === 'embedder_unavailable')) {
    return 'warn';
  }
  if (status.needs_reembed) return 'warn';
  if (hasCleanupTargets(status)) return 'warn';
  if (status.job.state === 'failed' || status.job.state === 'cancelled') return 'warn';
  if (status.current_backend === 'file') return 'muted';
  return 'ok';
}

/** The short badge label; `t()` owns the final wording. */
export function migrationSummaryLabelKey(status: MemoryMigrationStatus): string {
  if (status.job.state === 'running') return '正在迁移';
  if (status.collections.some((collection) => collection.status === 'embedder_unavailable')) {
    return '模型不可用';
  }
  if (status.needs_reembed) return '需要迁移';
  if (hasCleanupTargets(status)) return '有待清理备份';
  if (status.job.state === 'failed') return '迁移失败';
  if (status.job.state === 'cancelled') return '迁移已取消';
  if (status.current_backend === 'file') return '无需向量索引';
  return '正常';
}

export function collectionStatusLabelKey(status: EmbedderCompatibilityState): string {
  return COLLECTION_STATUS_LABEL[status];
}

export function migrationPhaseLabelKey(phase: MemoryMigrationPhase): string {
  return MIGRATION_PHASE_LABEL[phase];
}

/** A friendly backend name, with the raw enum value kept beside it in the UI. */
export function backendLabelKey(backend: string): string {
  return BACKEND_LABEL[backend] ?? backend;
}

/** A friendly collection name, with the raw name kept beside it in the UI. */
export function collectionNameLabelKey(name: CollectionEmbedderStatusInfo['name']): string {
  return COLLECTION_LABEL[name] ?? name;
}

/** The location family of one backup, used for the badge on its card. */
export function backupKindLabelKey(kind: MemoryBackupKind): string {
  return BACKUP_KIND_LABEL[kind] ?? kind;
}

/**
 * The backend a hot swap would move to. The coordinator always reports both
 * options; a missing entry still disables the action in the panel.
 */
export function otherBackendOption(
  status: MemoryMigrationStatus,
): MemoryBackendOptionInfo | undefined {
  const target = status.current_backend === 'mem0' ? 'file' : 'mem0';
  return (status.available_backends ?? []).find((option) => option.backend === target);
}
