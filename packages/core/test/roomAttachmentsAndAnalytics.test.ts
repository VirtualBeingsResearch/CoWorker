import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AnalyticsStore, analyticsDatabasePath } from '../src/analytics/analyticsStore.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.()
    } catch {
      /* Best-effort cleanup. */
    }
  }
})
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('AnalyticsStore dual-layer metadata-only analytics', () => {
  it('aggregates room and member stats without storing any message text', () => {
    const dataDir = tempDir('coworker-room-analytics-')
    const clock = new Date('2026-01-02T10:00:00.000Z')
    const store = new AnalyticsStore({ dataDir, now: () => clock })
    cleanups.push(() => store.close())
    store.recordRoomMessage({
      roomId: 'r1',
      memberId: 'alice',
      speakerKind: 'user',
      isThread: false,
      createdAt: '2026-01-01T09:00:00.000Z',
    })
    store.recordRoomMessage({
      roomId: 'r1',
      memberId: 'main',
      speakerKind: 'main',
      isThread: true,
      createdAt: '2026-01-02T09:00:00.000Z',
    })
    store.recordRoomMessage({
      roomId: 'r1',
      memberId: 'main',
      speakerKind: 'main',
      isThread: false,
      createdAt: '2026-01-02T09:05:00.000Z',
    })
    store.recordRoomEvent({ roomId: 'r1', kind: 'edit', createdAt: '2026-01-02T09:10:00.000Z' })
    store.recordRoomEvent({ roomId: 'r1', kind: 'reaction', createdAt: '2026-01-02T09:11:00.000Z' })
    store.recordRoomEvent({
      roomId: 'r1',
      kind: 'attachment',
      bytes: 100,
      createdAt: '2026-01-02T09:12:00.000Z',
    })
    const storageStats = {
      total_bytes: 100,
      file_count: 1,
      by_kind: { file: { count: 1, bytes: 100 } },
    }
    const report = store.getRoomAnalytics('r1', { days: 2, storageStats })
    expect(report.room_id).toBe('r1')
    expect(report.days).toBe(2)
    expect(report.daily).toHaveLength(2)
    expect(report.daily[0]).toMatchObject({ day: '2026-01-01', message_count: 1 })
    expect(report.daily[1]).toMatchObject({
      day: '2026-01-02',
      message_count: 2,
      thread_message_count: 1,
      edit_count: 1,
      reaction_count: 1,
      attachment_count: 1,
      attachment_bytes: 100,
    })
    expect(report.totals).toEqual({
      message_count: 3,
      thread_message_count: 1,
      edit_count: 1,
      reaction_count: 1,
      attachment_count: 1,
      attachment_bytes: 100,
    })
    expect(report.top_members).toEqual([
      {
        member_id: 'main',
        speaker_kind: 'main',
        message_count: 2,
        last_active_at: '2026-01-02T09:05:00.000Z',
      },
      {
        member_id: 'alice',
        speaker_kind: 'user',
        message_count: 1,
        last_active_at: '2026-01-01T09:00:00.000Z',
      },
    ])
    expect(report.storage).toEqual(storageStats)
    store.recordNodeUsage({
      ownerId: 'main',
      channelKey: 'room:r1',
      promptTokens: 10,
      completionTokens: 5,
      createdAt: '2026-01-02T09:20:00.000Z',
    })
    store.recordNodeUsage({
      ownerId: 'main',
      channelKey: 'room:r1',
      promptTokens: 7,
      completionTokens: 3,
      createdAt: '2026-01-02T09:21:00.000Z',
    })
    store.recordNodeUsage({
      ownerId: 'sprite:spr_a',
      channelKey: 'wecom:group:1',
      promptTokens: 4,
      completionTokens: 1,
      createdAt: '2026-01-02T09:22:00.000Z',
    })
    store.recordAttentionRoute({
      ownerId: 'main',
      route: 'immediate',
      createdAt: '2026-01-02T09:23:00.000Z',
    })
    store.recordAttentionRoute({
      ownerId: 'main',
      route: 'immediate',
      createdAt: '2026-01-02T09:24:00.000Z',
    })
    store.recordAttentionRoute({
      ownerId: 'main',
      route: 'badge',
      createdAt: '2026-01-02T09:25:00.000Z',
    })
    const summary = store.getNodeAnalyticsSummary({ days: 2 })
    expect(summary.since_day).toBe('2026-01-01')
    expect(summary.token_usage).toEqual({
      prompt_tokens: 21,
      completion_tokens: 9,
      total_tokens: 30,
      call_count: 3,
    })
    expect(summary.by_owner).toEqual([
      { owner_id: 'main', prompt_tokens: 17, completion_tokens: 8, call_count: 2 },
      { owner_id: 'sprite:spr_a', prompt_tokens: 4, completion_tokens: 1, call_count: 1 },
    ])
    expect(summary.by_channel).toEqual([
      { channel_key: 'room:r1', prompt_tokens: 17, completion_tokens: 8, call_count: 2 },
      { channel_key: 'wecom:group:1', prompt_tokens: 4, completion_tokens: 1, call_count: 1 },
    ])
    expect(summary.attention_routes).toEqual([
      { route: 'immediate', count: 2 },
      { route: 'badge', count: 1 },
    ])
    expect(summary.room_activity).toEqual(report.totals)
    store.deleteRoomAnalytics('r1')
    expect(store.getRoomAnalytics('r1', { days: 2 }).totals.message_count).toBe(0)
    expect(store.getRoomAnalytics('r1', { days: 2 }).top_members).toEqual([])
    expect(store.getNodeAnalyticsSummary({ days: 2 }).token_usage.total_tokens).toBe(30)
    const schemaDb = new DatabaseSync(analyticsDatabasePath(dataDir))
    try {
      const tables = schemaDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<Record<string, unknown>>
      const columnNames: string[] = []
      for (const table of tables) {
        const name = String(table['name'] ?? '')
        if (!name || name.startsWith('sqlite_')) continue
        const columns = schemaDb.prepare(`PRAGMA table_info(${name})`).all() as Array<
          Record<string, unknown>
        >
        for (const column of columns) columnNames.push(`${name}.${String(column['name'] ?? '')}`)
      }
      expect(
        columnNames.filter((name) =>
          ['content', 'text', 'message', 'body', 'excerpt'].includes(name.split('.')[1] ?? ''),
        ),
      ).toEqual([])
    } finally {
      schemaDb.close()
    }
  })
})
