import type { Hono } from 'hono'
import { tr } from '@coworker/i18n'
import type { MemoryMigrationProgress } from '@coworker/memory'
import {
  MemoryMigrationCoordinator,
  type MemoryMigrationInspection,
  type MemoryMigrationStartReason,
  type MemoryMigrationTargetRequest,
} from '../../memorySetup.js'
import { buildEffectiveConfig } from '../../adminConfigSnapshot.js'
import { memoryDbDirOf } from '../../backupHelpers.js'
import type { AdminContext } from './context.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
/** The snake_case progress shape shared by the admin API and the migration CLI. */
export function serializeMemoryMigrationProgress(
  job: MemoryMigrationProgress,
): Record<string, unknown> {
  return {
    state: job.state,
    run_id: job.runId,
    mode: job.mode,
    source_backend: job.sourceBackend,
    target_backend: job.targetBackend,
    target_embedder: job.targetEmbedder
      ? {
          kind: job.targetEmbedder.kind,
          model: job.targetEmbedder.model,
          dimension: job.targetEmbedder.dimension,
          fingerprint: job.targetEmbedder.fingerprint,
        }
      : null,
    phase: job.phase,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    total_records: job.totalRecords,
    processed_records: job.processedRecords,
    memories_total: job.memoriesTotal,
    memories_processed: job.memoriesProcessed,
    graph_total: job.graphTotal,
    graph_processed: job.graphProcessed,
    delta_reconciled: job.deltaReconciled,
    backups_created: job.backupsCreated.map((backup) => backup.name),
    hot_swapped: job.hotSwapped,
    error: job.error,
  }
}

/** The snake_case status shape shared by the admin API and `--memory-migrate-check`. */
export function serializeMemoryMigrationSnapshot(
  status: MemoryMigrationInspection,
): Record<string, unknown> {
  return {
    current_backend: status.currentBackend,
    store_name: status.storeName,
    current_embedder: {
      kind: status.currentEmbedder.kind,
      model: status.currentEmbedder.model,
      dimension: status.currentEmbedder.dimension,
      fingerprint: status.currentEmbedder.fingerprint,
    },
    available_backends: [
      { backend: 'file', available: true, reason: null },
      {
        backend: 'mem0',
        available: status.chromaAvailable,
        reason: status.chromaUnavailableReason,
      },
    ],
    needs_reembed: status.needsReembed,
    can_reembed: status.canReembed,
    collections: status.collections.map((collection) => ({
      name: collection.name,
      record_count: collection.recordCount,
      staged_lexical_count: collection.stagedLexicalCount,
      dimension: collection.dimension,
      embedder_kind: collection.embedderKind,
      embedder_model: collection.embedderModel,
      embedder_fingerprint: collection.embedderFingerprint,
      status: collection.status,
    })),
    backups: status.backups.map((backup) => ({
      id: backup.id,
      kind: backup.kind,
      name: backup.name,
      source: backup.source,
      record_count: backup.recordCount,
      dimension: backup.dimension,
      embedder_model: backup.embedderModel,
      created_at: backup.createdAt,
    })),
    staging_leftovers: status.stagingLeftovers,
    job: serializeMemoryMigrationProgress(status.job),
  }
}

export function registerMemoryMigrationRoutes(app: Hono, ctx: AdminContext): void {
  const {
    options,
    config,
    inheritedConfig,
    adminToken,
    workspaceRoot,
    runtime,
    audit,
    checkConfirmName,
  } = ctx
  // The runtime normally supplies the coordinator so teardown can stop it;
  // direct `createApp` callers get a store-backed default on first use.
  let defaultMemoryMigration: MemoryMigrationCoordinator | null = null
  const memoryMigration = (): MemoryMigrationCoordinator => {
    if (options.memoryMigration) return options.memoryMigration
    if (!defaultMemoryMigration) {
      const effective = buildEffectiveConfig(options.inheritedConfig ?? inheritedConfig, adminToken)
        .effective['memory']
      defaultMemoryMigration = new MemoryMigrationCoordinator({
        memory: runtime.memory,
        config,
        memoryDbPath: memoryDbDirOf({
          config,
          inheritedConfig: options.inheritedConfig ?? inheritedConfig,
          adminToken,
          workspaceRoot,
        }),
        managedChromaHolder: { current: null },
        effMemory:
          effective && typeof effective === 'object' && !Array.isArray(effective)
            ? (effective as Record<string, unknown>)
            : {},
      })
    }
    return defaultMemoryMigration
  }

  const memoryMigrationStartFailure = (
    reason: MemoryMigrationStartReason,
    detail?: string,
  ): { status: 400 | 409; body: { detail: string } } => {
    if (reason === 'running') {
      return { status: 409, body: { detail: tr('api.admin.memory_migration_running') } }
    }
    if (reason === 'unavailable') {
      return { status: 400, body: { detail: tr('api.admin.memory_migration_unavailable') } }
    }
    if (reason === 'invalid_target') {
      return {
        status: 400,
        body: {
          detail: tr('api.admin.memory_migration_invalid_target', {
            detail: detail ?? '',
          }),
        },
      }
    }
    return { status: 400, body: { detail: tr('api.admin.memory_migration_unsupported') } }
  }

  app.get('/memory/migration', async (c) => {
    const probe = c.req.query('probe') === '1' || c.req.query('probe') === 'true'
    const status = await memoryMigration().inspect({ probe })
    return c.json(serializeMemoryMigrationSnapshot(status))
  })

  app.post('/memory/migration/start', async (c) => {
    const migration = memoryMigration()
    if (migration.running) {
      return c.json({ detail: tr('api.admin.memory_migration_running') }, 409)
    }
    const rawBody = (await c.req.json().catch(() => null)) as unknown
    if (rawBody !== null && rawBody !== undefined && !isRecord(rawBody)) {
      const failure = memoryMigrationStartFailure('invalid_target', 'body')
      return c.json(failure.body, failure.status)
    }
    const body = isRecord(rawBody) ? rawBody : {}
    const rawTarget = body['target_backend']
    if (rawTarget !== undefined && rawTarget !== 'file' && rawTarget !== 'mem0') {
      const failure = memoryMigrationStartFailure(
        'invalid_target',
        `target_backend=${String(rawTarget)}`,
      )
      return c.json(failure.body, failure.status)
    }
    let embedder: MemoryMigrationTargetRequest['embedder']
    const rawEmbedder = body['embedder']
    if (rawEmbedder !== undefined && rawEmbedder !== null) {
      if (!isRecord(rawEmbedder)) {
        const failure = memoryMigrationStartFailure('invalid_target', 'embedder')
        return c.json(failure.body, failure.status)
      }
      const kind = rawEmbedder['kind']
      if (kind !== undefined && kind !== 'local' && kind !== 'openai_compat' && kind !== 'noop') {
        const failure = memoryMigrationStartFailure(
          'invalid_target',
          `embedder.kind=${String(kind)}`,
        )
        return c.json(failure.body, failure.status)
      }
      for (const field of ['model', 'base_url', 'api_key'] as const) {
        const value = rawEmbedder[field]
        if (value !== undefined && typeof value !== 'string') {
          const failure = memoryMigrationStartFailure('invalid_target', `embedder.${field}`)
          return c.json(failure.body, failure.status)
        }
      }
      embedder = {
        ...(kind !== undefined
          ? { kind: kind as NonNullable<MemoryMigrationTargetRequest['embedder']>['kind'] }
          : {}),
        ...(typeof rawEmbedder['model'] === 'string' ? { model: rawEmbedder['model'] } : {}),
        ...(typeof rawEmbedder['base_url'] === 'string'
          ? { baseUrl: rawEmbedder['base_url'] }
          : {}),
        ...(typeof rawEmbedder['api_key'] === 'string' ? { apiKey: rawEmbedder['api_key'] } : {}),
      }
    }
    const request: MemoryMigrationTargetRequest = {
      ...(typeof rawTarget === 'string'
        ? { targetBackend: rawTarget as MemoryMigrationTargetRequest['targetBackend'] }
        : {}),
      ...(embedder ? { embedder } : {}),
    }
    const result = migration.start(request)
    if (!result.started) {
      const failure = memoryMigrationStartFailure(result.reason ?? 'unsupported', result.detail)
      return c.json(failure.body, failure.status)
    }
    audit(c, 'memory.migration.start', result.job.targetBackend ?? runtime.memory.storeName)
    return c.json(
      {
        started: true,
        job: serializeMemoryMigrationProgress(result.job),
      },
      202,
    )
  })

  app.post('/memory/migration/cancel', (c) => {
    const migration = memoryMigration()
    if (!migration.cancel()) {
      return c.json({ detail: tr('api.admin.memory_migration_not_running') }, 409)
    }
    audit(c, 'memory.migration.cancel', runtime.memory.storeName)
    return c.json({
      cancelled: true,
      job: serializeMemoryMigrationProgress(migration.job),
    })
  })

  app.post('/memory/migration/backups/cleanup', async (c) => {
    const migration = memoryMigration()
    const body = (await c.req.json().catch(() => null)) as {
      confirm_name?: unknown
      names?: unknown
      include_staging_leftovers?: unknown
    } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    if (migration.running || migration.job.state === 'running') {
      return c.json({ detail: tr('api.admin.memory_migration_cleanup_while_running') }, 409)
    }
    const names = Array.isArray(body?.names)
      ? body.names
          .filter((name): name is string => typeof name === 'string')
          .map((name) => name.trim())
          .filter(Boolean)
      : undefined
    const includeStagingLeftovers = body?.include_staging_leftovers === true
    const result = await migration.cleanupBackups({
      ...(names ? { names } : {}),
      includeStagingLeftovers,
    })
    if (result.refused) {
      return c.json({ detail: tr('api.admin.memory_migration_cleanup_while_running') }, 409)
    }
    audit(
      c,
      'memory.migration.cleanup_backups',
      runtime.memory.storeName,
      'ok',
      `deleted=${result.deleted.length},failed=${result.failed.length}`,
    )
    return c.json({ deleted: result.deleted, failed: result.failed })
  })
}
