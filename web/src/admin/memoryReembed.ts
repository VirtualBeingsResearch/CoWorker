/**
 * Pure helpers for the long-term memory vector-index migration panel.
 *
 * Keeping this module free of React, DOM, and i18n imports lets `node --test`
 * import it directly, like `triggers.ts`. Every human-readable phrase is a
 * Chinese source key; the React panel passes each key through `t()` so the same
 * model renders in both console languages. Percentages, tones, and label keys
 * stay deterministic so the panel remains a thin view.
 */
import type {
  BackupCollectionInfo,
  CollectionEmbedderStatusInfo,
  EmbedderCompatibilityState,
  MemoryReembedStatus,
  ReembedPhase,
  ReembedProgressInfo,
} from '../api/types';

/** The broad visual family of the compatibility badge. */
export type ReembedSummaryTone = 'ok' | 'warn' | 'running' | 'muted';

export const EMBEDDER_COMPATIBILITY_STATES: readonly EmbedderCompatibilityState[] = [
  'compatible',
  'dimension_mismatch',
  'model_mismatch',
  'legacy_unverified',
  'pending_lexical',
  'embedder_unavailable',
];

export const REEMBED_PHASES: readonly ReembedPhase[] = [
  'idle',
  'probing',
  'reembedding_memories',
  'reembedding_graph',
  'reconciling_delta',
  'swapping',
  'completed',
  'failed',
  'cancelled',
];

const COLLECTION_STATUS_LABEL: Record<EmbedderCompatibilityState, string> = {
  compatible: '与当前嵌入模型一致',
  dimension_mismatch: '向量维度不匹配',
  model_mismatch: '嵌入模型不一致',
  legacy_unverified: '旧库指纹未记录',
  pending_lexical: '有词法暂存待迁移',
  embedder_unavailable: '嵌入模型不可用',
};

const REEMBED_PHASE_LABEL: Record<ReembedPhase, string> = {
  idle: '尚未开始',
  probing: '正在探测嵌入模型',
  reembedding_memories: '正在重建长期记忆向量',
  reembedding_graph: '正在重建关系图向量',
  reconciling_delta: '正在追平增量写入',
  swapping: '正在切换新集合',
  completed: '迁移完成',
  failed: '迁移失败',
  cancelled: '迁移已取消',
};

const COLLECTION_LABEL: Record<string, string> = {
  memories: '长期记忆集合 (memories)',
  graph_edges: '关系图集合 (graph_edges)',
};

const BACKUP_SOURCE_LABEL: Record<BackupCollectionInfo['source_collection'], string> = {
  memories: '长期记忆集合',
  graph_edges: '关系图集合',
};

/**
 * Migration progress as an integer percentage. Completed runs are always 100%
 * (even for an empty store); a live run rounds down so the bar never claims
 * completion before the swap.
 */
export function reembedPercent(job: ReembedProgressInfo): number {
  if (job.state === 'completed') return 100;
  const total = Number(job.total_records);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const processed = Number(job.processed_records);
  if (!Number.isFinite(processed) || processed <= 0) return 0;
  const ratio = Math.min(1, processed / total);
  return Math.max(0, Math.min(100, Math.floor(ratio * 100)));
}

/** Old collections and staging leftovers both need explicit cleanup. */
export function hasCleanupTargets(status: MemoryReembedStatus): boolean {
  return (status.backups?.length ?? 0) > 0 || (status.staging_leftovers?.length ?? 0) > 0;
}

/** Anything an operator should not skip past on the memory page. */
export function reembedNeedsAttention(status: MemoryReembedStatus): boolean {
  return status.needs_migration || hasCleanupTargets(status) || status.job.state === 'failed';
}

/** The compatibility badge family: healthy, attention, live, or not applicable. */
export function reembedSummaryTone(status: MemoryReembedStatus): ReembedSummaryTone {
  if (!status.supported) return 'muted';
  if (status.job.state === 'running') return 'running';
  if (status.collections.some((collection) => collection.status === 'embedder_unavailable')) {
    return 'warn';
  }
  if (status.needs_migration) return 'warn';
  if (hasCleanupTargets(status)) return 'warn';
  if (status.job.state === 'failed' || status.job.state === 'cancelled') return 'warn';
  return 'ok';
}

/** The short badge label; `t()` owns the final wording. */
export function reembedSummaryLabelKey(status: MemoryReembedStatus): string {
  if (status.job.state === 'running') return '正在迁移';
  if (status.collections.some((collection) => collection.status === 'embedder_unavailable')) {
    return '模型不可用';
  }
  if (status.needs_migration) return '需要迁移';
  if (hasCleanupTargets(status)) return '有待清理备份';
  if (status.job.state === 'failed') return '迁移失败';
  if (status.job.state === 'cancelled') return '迁移已取消';
  return '正常';
}

export function collectionStatusLabelKey(status: EmbedderCompatibilityState): string {
  return COLLECTION_STATUS_LABEL[status];
}

export function reembedPhaseLabelKey(phase: ReembedPhase): string {
  return REEMBED_PHASE_LABEL[phase];
}

/** A friendly collection name, with the raw name kept beside it in the UI. */
export function collectionLabelKey(name: CollectionEmbedderStatusInfo['name']): string {
  return COLLECTION_LABEL[name] ?? name;
}

export function backupSourceLabelKey(source: BackupCollectionInfo['source_collection']): string {
  return BACKUP_SOURCE_LABEL[source] ?? source;
}
