import { unlinkSync } from 'node:fs'
import { type TrafficDirection, type TrafficStatus } from '@coworker/channels'
import { tr } from '@coworker/core'
import { type Hono } from 'hono'
import { listAllBackupEntries, restoreEmergencyBackup } from '../../backupHelpers.js'
import {
  buildRuntimeDiagnostics,
  mergeRuntimeDiagnosticContributions,
} from '../../runtimeDiagnostics.js'
import {
  INTERACTION_TIME_RANGE_MS,
  formatInteractionContextItems,
  boundedInteractionValue,
} from './helpers.js'
import { RUNTIME_DIAGNOSTICS_EXTENSION_POINT } from '@coworker/server-contracts'
import { type AdminContext } from './context.js'

export function registerBackupsAndDiagnosticsRoutes(app: Hono, ctx: AdminContext): void {
  const {
    runtime,
    channels,
    progressCoordinator,
    bubbles,
    auditStore,
    trafficStore,
    backupDirs,
    checkConfirmName,
    resolveBackupFile,
    resolveAdminSubject,
    audit,
  } = ctx

  app.get('/backups', async (c) => {
    return c.json({ backups: await listAllBackupEntries(backupDirs) })
  })

  app.post('/backups/restore', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      filename?: unknown
      mode?: unknown
      confirm_name?: unknown
    } | null
    // Python `BackupRestorePayload`: `filename` is a string and `mode` is
    // `full` (default) or `summarize`; anything else is a validation error.
    const filename = typeof body?.filename === 'string' ? body.filename.trim() : ''
    const rawMode = body?.mode ?? 'full'
    if (
      !body ||
      typeof body.filename !== 'string' ||
      (rawMode !== 'full' && rawMode !== 'summarize')
    ) {
      return c.json({ detail: tr('api.admin.backup_restore_invalid') }, 422)
    }
    const mode = rawMode
    if (mode === 'full') {
      const errDetail = checkConfirmName(body?.confirm_name)
      if (errDetail) return c.json({ detail: errDetail }, 400)
    }
    // Same restore routine as the public `POST /backups/restore`, with its response shape.
    const outcome = await restoreEmergencyBackup({
      runtime,
      backupDir: backupDirs,
      filename,
      mode,
    })
    if (!outcome.ok) return c.json({ detail: outcome.detail }, outcome.status)
    audit(c, 'backup.restore', filename, 'ok', `mode=${mode}`)
    return c.json(outcome.body)
  })

  app.delete('/backups/:filename', async (c) => {
    const filename = c.req.param('filename')
    const body = (await c.req.json().catch(() => null)) as { confirm_name?: unknown } | null
    const errDetail = checkConfirmName(body?.confirm_name)
    if (errDetail) return c.json({ detail: errDetail }, 400)
    const resolved = resolveBackupFile(filename)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    unlinkSync(resolved.filePath)
    audit(c, 'backup.delete', filename)
    return c.json({ deleted: true, filename })
  })

  app.get('/interactions', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const { subject } = resolved
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 100
    const cursor = c.req.query('cursor') || null
    const eventType = c.req.query('event_type') || ''
    const q = (c.req.query('q') || '').slice(0, 500)
    const rawSeqStart = c.req.query('seq_start')
    const rawSeqEnd = c.req.query('seq_end')
    const seqStart =
      rawSeqStart !== undefined && rawSeqStart !== '' ? Number.parseInt(rawSeqStart, 10) : null
    const seqEnd =
      rawSeqEnd !== undefined && rawSeqEnd !== '' ? Number.parseInt(rawSeqEnd, 10) : null
    if (
      (seqStart !== null && (!Number.isInteger(seqStart) || seqStart < 0)) ||
      (seqEnd !== null && (!Number.isInteger(seqEnd) || seqEnd < 0)) ||
      (seqStart !== null && seqEnd !== null && seqStart > seqEnd)
    ) {
      return c.json({ detail: 'Invalid sequence range' }, 400)
    }

    const rawStartTime = c.req.query('start_time')?.trim() || ''
    const rawEndTime = c.req.query('end_time')?.trim() || ''
    if (Boolean(rawStartTime) !== Boolean(rawEndTime)) {
      return c.json({ detail: 'Both start_time and end_time are required' }, 422)
    }
    let startTimeMs: number | null = null
    let endTimeMs: number | null = null
    let timeRange: Record<string, string> | undefined
    if (rawStartTime && rawEndTime) {
      const sMs = Date.parse(rawStartTime)
      const eMs = Date.parse(rawEndTime)
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || sMs > eMs) {
        return c.json({ detail: 'Invalid log time range' }, 422)
      }
      if (eMs - sMs > INTERACTION_TIME_RANGE_MS) {
        return c.json({ detail: 'Log time range exceeds 24 hours' }, 422)
      }
      startTimeMs = sMs
      endTimeMs = eMs
      timeRange = { start_time: rawStartTime, end_time: rawEndTime }
    }

    try {
      const page = subject.interactionLogStore.readHistoryPage({
        limit,
        cursor,
        eventType,
        q,
        seqStart,
        seqEnd,
        startTimeMs,
        endTimeMs,
      })
      return c.json({
        events: formatInteractionContextItems(page.entries),
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
        scanned_bytes: page.scannedBytes,
        sequence: page.sequence,
        ...(timeRange ? { time_range: timeRange } : {}),
      })
    } catch {
      return c.json({ detail: 'Invalid log cursor' }, 400)
    }
  })

  app.get('/interactions/:seq', (c) => {
    const resolved = resolveAdminSubject(c.req.query('sprite'))
    if (!resolved.ok) return c.json(resolved.body, resolved.status)
    const raw = c.req.param('seq')
    const seq = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : -1
    if (seq < 0) {
      return c.json({ detail: 'Log entry not found' }, 404)
    }
    const entry = resolved.subject.interactionLogStore.readBySeq(seq)
    if (!entry) {
      return c.json({ detail: 'Log entry not found' }, 404)
    }
    const state = { truncated: false }
    return c.json({
      entry: boundedInteractionValue(entry, state),
      truncated: state.truncated,
    })
  })

  app.get('/diagnostics/tasks', async (c) => {
    const result = buildRuntimeDiagnostics({
      runtime,
      channels,
      progressCoordinator: progressCoordinator ?? channels?.progress ?? undefined,
      bubbles,
      currentRequestName: 'admin-diagnostics-tasks',
    })
    // Runtime diagnostics are plugin-contributed since the relay/tunnel moved
    // into plugins; merge their entries after the core tasks.
    const entries = ctx.pluginHost?.extensionPoints.listEntries(RUNTIME_DIAGNOSTICS_EXTENSION_POINT)
    return c.json(await mergeRuntimeDiagnosticContributions(result, entries ?? []))
  })

  app.get('/audit', async (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '100')
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 100
    return c.json({ entries: await auditStore.recent(limit) })
  })

  app.get('/channel-traffic', (c) => {
    const rawLimit = Number(c.req.query('limit') ?? '300')
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(1000, Math.trunc(rawLimit)))
      : 300
    const rawDir = c.req.query('direction')
    const direction: TrafficDirection | null =
      rawDir === 'inbound' || rawDir === 'outbound' ? rawDir : null
    const rawStatus = c.req.query('status')
    const status: TrafficStatus | null =
      rawStatus === 'received' ||
      rawStatus === 'sent' ||
      rawStatus === 'denied' ||
      rawStatus === 'failed' ||
      rawStatus === 'duplicate'
        ? rawStatus
        : null
    const channel = (c.req.query('channel') ?? '').slice(0, 80)
    const actor = (c.req.query('actor') ?? '').slice(0, 120)
    const entries = trafficStore
      ? trafficStore.recent(limit, { direction, status, channel, actor })
      : []
    return c.json({ entries })
  })
}
