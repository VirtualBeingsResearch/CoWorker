/**
 * Pure helpers for the unified long-term memory migration panel.
 *
 * Keeping this module free of React, DOM, and i18n imports lets `node --test`
 * import it directly, like `triggers.ts`. Human-readable labels use semantic
 * locale keys. The React panel resolves those keys through the active locale. Percentages, tones, and label keys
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
} from '../api/types'

/** The broad visual family of the compatibility badge. */
export type MigrationSummaryTone = 'ok' | 'warn' | 'running' | 'muted'

export const EMBEDDER_COMPATIBILITY_STATES: readonly EmbedderCompatibilityState[] = [
  'compatible',
  'dimension_mismatch',
  'model_mismatch',
  'legacy_unverified',
  'pending_lexical',
  'embedder_unavailable',
]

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
]

export const MEMORY_BACKUP_KINDS: readonly MemoryBackupKind[] = [
  'chroma_collection',
  'file_directory',
  'chroma_directory',
]

const COLLECTION_STATUS_LABEL: Record<EmbedderCompatibilityState, string> = {
  compatible: 'memory.migration_matches_the_current_embedding_model',
  dimension_mismatch: 'memory.migration_vector_dimensions_differ',
  model_mismatch: 'memory.migration_different_embedding_model',
  legacy_unverified: 'memory.migration_legacy_store_has_no_recorded_fingerprint',
  pending_lexical: 'memory.migration_lexical_records_are_waiting_to_be_migrated',
  embedder_unavailable: 'memory.migration_embedding_model_unavailable',
}

const MIGRATION_PHASE_LABEL: Record<MemoryMigrationPhase, string> = {
  idle: 'memory.migration_not_started',
  probing: 'memory.migration_probing_the_embedding_model',
  migrating_memories: 'memory.migration_migrating_long_term_memories',
  migrating_graph: 'memory.migration_migrating_the_relation_graph',
  reconciling_delta: 'memory.migration_reconciling_incremental_writes',
  swapping: 'memory.migration_hot_swapping_the_store',
  completed: 'memory.migration_migration_complete',
  failed: 'memory.migration_migration_failed',
  cancelled: 'memory.migration_migration_cancelled',
}

const COLLECTION_LABEL: Record<string, string> = {
  memories: 'memory.migration_long_term_memory_collection_memories',
  graph_edges: 'memory.migration_graph_collection_graph_edges',
  long_term: 'memory.migration_markdown_memory_files',
  entities: 'memory.migration_entity_relation_cards',
}

const BACKEND_LABEL: Record<string, string> = {
  file: 'memory.migration_markdown_files_file',
  mem0: 'memory.migration_chroma_vector_store_mem0',
}

const BACKUP_KIND_LABEL: Record<MemoryBackupKind, string> = {
  chroma_collection: 'memory.migration_chroma_collection_backup',
  file_directory: 'memory.migration_markdown_directory_backup',
  chroma_directory: 'memory.migration_chroma_data_directory_backup',
}

/**
 * Migration progress as an integer percentage. Completed runs are always 100%
 * (even for an empty store); a live run rounds down so the bar never claims
 * completion before the swap.
 */
export function migrationPercent(job: MemoryMigrationProgressInfo): number {
  if (job.state === 'completed') return 100
  const total = Number(job.total_records)
  if (!Number.isFinite(total) || total <= 0) return 0
  const processed = Number(job.processed_records)
  if (!Number.isFinite(processed) || processed <= 0) return 0
  const ratio = Math.min(1, processed / total)
  return Math.max(0, Math.min(100, Math.floor(ratio * 100)))
}

/** Old collections and staging leftovers both need explicit cleanup. */
export function hasCleanupTargets(status: MemoryMigrationStatus): boolean {
  return (status.backups?.length ?? 0) > 0 || (status.staging_leftovers?.length ?? 0) > 0
}

/** The compatibility badge family: healthy, attention, live, or not applicable. */
export function migrationSummaryTone(status: MemoryMigrationStatus): MigrationSummaryTone {
  if (status.job.state === 'running') return 'running'
  if (status.collections.some((collection) => collection.status === 'embedder_unavailable')) {
    return 'warn'
  }
  if (status.needs_reembed) return 'warn'
  if (hasCleanupTargets(status)) return 'warn'
  if (status.job.state === 'failed' || status.job.state === 'cancelled') return 'warn'
  if (status.current_backend === 'file') return 'muted'
  return 'ok'
}

/** The short badge label; `t()` owns the final wording. */
export function migrationSummaryLabelKey(status: MemoryMigrationStatus): string {
  if (status.job.state === 'running') return 'memory.migration_migrating'
  if (status.collections.some((collection) => collection.status === 'embedder_unavailable')) {
    return 'memory.migration_model_unavailable'
  }
  if (status.needs_reembed) return 'memory.migration_migration_needed'
  if (hasCleanupTargets(status)) return 'memory.migration_backups_pending_cleanup'
  if (status.job.state === 'failed') return 'memory.migration_migration_failed'
  if (status.job.state === 'cancelled') return 'memory.migration_migration_cancelled'
  if (status.current_backend === 'file') return 'memory.migration_no_vector_index_required'
  return 'memory.migration_healthy'
}

export function collectionStatusLabelKey(status: EmbedderCompatibilityState): string {
  return COLLECTION_STATUS_LABEL[status]
}

export function migrationPhaseLabelKey(phase: MemoryMigrationPhase): string {
  return MIGRATION_PHASE_LABEL[phase]
}

/** A friendly backend name, with the raw enum value kept beside it in the UI. */
export function backendLabelKey(backend: string): string {
  return BACKEND_LABEL[backend] ?? backend
}

/** A friendly collection name, with the raw name kept beside it in the UI. */
export function collectionNameLabelKey(name: CollectionEmbedderStatusInfo['name']): string {
  return COLLECTION_LABEL[name] ?? name
}

/** The location family of one backup, used for the badge on its card. */
export function backupKindLabelKey(kind: MemoryBackupKind): string {
  return BACKUP_KIND_LABEL[kind] ?? kind
}

/**
 * The backend a hot swap would move to. The coordinator always reports both
 * options; a missing entry still disables the action in the panel.
 */
export function otherBackendOption(
  status: MemoryMigrationStatus,
): MemoryBackendOptionInfo | undefined {
  const target = status.current_backend === 'mem0' ? 'file' : 'mem0'
  return (status.available_backends ?? []).find((option) => option.backend === target)
}
