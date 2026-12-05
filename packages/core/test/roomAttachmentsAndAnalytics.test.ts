import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AnalyticsStore, RoomAttachmentStore, analyticsDatabasePath, tr } from '../src/index.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.()
    } catch {
      // Best-effort test cleanup.
    }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function clockStore() {
  const dataDir = tempDir('coworker-room-attachments-')
  let clock = new Date('2026-01-01T00:00:00.000Z')
  const now = () => clock
  const store = new RoomAttachmentStore({ dataDir, now })
  cleanups.push(() => store.close())
  return {
    dataDir,
    store,
    now,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms)
    },
  }
}

async function upload(
  store: RoomAttachmentStore,
  input: {
    roomId?: string
    filename?: string
    data: Buffer
    kind?: string
    maxFileBytes?: number
    maxRoomBytes?: number
  },
) {
  const init = store.initUpload({
    roomId: input.roomId ?? 'room-a',
    filename: input.filename ?? 'file.bin',
    expectedSize: input.data.byteLength,
    uploaderId: 'alice',
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.maxFileBytes !== undefined ? { maxFileBytes: input.maxFileBytes } : {}),
    ...(input.maxRoomBytes !== undefined ? { maxRoomBytes: input.maxRoomBytes } : {}),
  })
  expect(init.chunk_size).toBe(4 * 1024 * 1024)
  expect(store.appendChunk(init.upload_id, 0, input.data).uploaded_bytes).toBe(
    input.data.byteLength,
  )
  return await store.completeUpload(init.upload_id)
}

describe('RoomAttachmentStore chunked content-addressed attachments', () => {
  it('streams sequential chunks, survives a restart, and dedups identical blobs by SHA-256', async () => {
    const dataDir = tempDir('coworker-room-attachments-resume-')
    const content = Buffer.from('0123456789abcdef')
    const first = new RoomAttachmentStore({ dataDir })
    const init = first.initUpload({
      roomId: 'room-a',
      filename: 'resume.bin',
      mediaType: 'application/octet-stream',
      expectedSize: content.byteLength,
      uploaderId: 'alice',
    })
    expect(first.appendChunk(init.upload_id, 0, content.subarray(0, 8)).uploaded_bytes).toBe(8)
    expect(() => first.appendChunk(init.upload_id, 0, Buffer.from('x'))).toThrow(
      tr('room.attachment.offset_invalid', { offset: '0', expected: 8 }),
    )
    first.close()

    const resumed = new RoomAttachmentStore({ dataDir })
    cleanups.push(() => resumed.close())
    expect(resumed.appendChunk(init.upload_id, 8, content.subarray(8)).uploaded_bytes).toBe(
      content.byteLength,
    )
    const record = await resumed.completeUpload(init.upload_id)
    expect(record.size).toBe(content.byteLength)
    expect(record.sha256).toBe(sha256(content))
    expect(record.uploader_id).toBe('alice')
    expect(record.filename).toBe('resume.bin')
    const blobPath = path.join(resumed.rootDir, 'room-a', 'blobs', record.sha256)
    expect(existsSync(blobPath)).toBe(true)
    expect(statSync(blobPath).size).toBe(content.byteLength)

    const duplicate = await upload(resumed, {
      roomId: 'room-a',
      filename: 'same-content-copy.bin',
      data: content,
    })
    expect(duplicate.sha256).toBe(record.sha256)
    expect(duplicate.attachment_id).not.toBe(record.attachment_id)
    const stats = resumed.getRoomStorageStats('room-a')
    expect(stats).toMatchObject({ total_bytes: content.byteLength, file_count: 1 })
    expect(stats.by_kind['file']).toEqual({
      count: 2,
      bytes: content.byteLength * 2,
    })

    const withPath = resumed.getAttachment('room-a', duplicate.attachment_id)
    expect(withPath?.blobPath).toBe(blobPath)
    expect(resumed.getAttachment('room-a', 'att_missing')).toBeNull()

    resumed.deleteRoomAttachments('room-a')
    expect(resumed.getRoomStorageStats('room-a')).toEqual({
      total_bytes: 0,
      file_count: 0,
      by_kind: {},
    })
    expect(existsSync(path.join(resumed.rootDir, 'room-a'))).toBe(false)
  })

  it('rejects oversized files, incomplete uploads, and over-quota rooms', async () => {
    const { store } = clockStore()
    expect(() =>
      store.initUpload({
        roomId: 'room-a',
        filename: 'too-big.bin',
        expectedSize: 11,
        uploaderId: 'alice',
        maxFileBytes: 10,
      }),
    ).toThrow(tr('room.attachment.file_too_large', { size: 11, limit: 10 }))
    expect(() =>
      store.initUpload({
        roomId: 'room-a',
        filename: 'empty.bin',
        expectedSize: 0,
        uploaderId: 'alice',
      }),
    ).toThrow(tr('room.attachment.invalid_size'))

    await upload(store, { roomId: 'room-a', data: Buffer.from('abcd'), maxRoomBytes: 8 })
    expect(() =>
      store.initUpload({
        roomId: 'room-a',
        filename: 'quota.bin',
        expectedSize: 5,
        uploaderId: 'alice',
        maxRoomBytes: 8,
      }),
    ).toThrow(tr('room.attachment.quota_exceeded', { requested: 5, used: 4, limit: 8 }))

    const init = store.initUpload({
      roomId: 'room-b',
      filename: 'incomplete.bin',
      expectedSize: 4,
      uploaderId: 'alice',
    })
    store.appendChunk(init.upload_id, 0, Buffer.from('ab'))
    await expect(store.completeUpload(init.upload_id)).rejects.toThrow(
      tr('room.attachment.incomplete', { id: init.upload_id, uploaded: 2, expected: 4 }),
    )
    expect(() => store.appendChunk(init.upload_id, 2, Buffer.from('cde'))).toThrow(
      tr('room.attachment.size_exceeded', { expected: 4 }),
    )
    expect(() => store.appendChunk('upl_missing', 0, Buffer.from('x'))).toThrow(
      tr('room.attachment.upload_missing', { id: 'upl_missing' }),
    )
  })

  it('reserves pending bytes across store instances and checks safe integer sizes and offsets', () => {
    const { store, dataDir, now } = clockStore()
    const other = new RoomAttachmentStore({ dataDir, now })
    cleanups.push(() => other.close())
    const input = {
      roomId: 'room-a',
      filename: 'f',
      uploaderId: 'alice',
      expectedSize: 4,
      maxRoomBytes: 6,
    }
    for (const expectedSize of [0.5, 1.9, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => store.initUpload({ ...input, expectedSize })).toThrow(
        tr('room.attachment.invalid_size'),
      )
    }
    const { upload_id } = other.initUpload(input)
    expect(() => store.initUpload(input)).toThrow(
      tr('room.attachment.quota_exceeded', { requested: 4, used: 4, limit: 6 }),
    )
    expect(() => store.appendChunk(upload_id, 0.9, Buffer.from('a'))).toThrow(
      tr('room.attachment.offset_invalid', { offset: '0.9', expected: 0 }),
    )
    expect(store.getUpload(upload_id)?.uploaded_bytes).toBe(0)
  })

  it('verifies supplied digests before promotion and releases rejected stages', async () => {
    const { store } = clockStore()
    const data = Buffer.from('abcd')
    const input = {
      roomId: 'room-a',
      filename: 'f',
      uploaderId: 'alice',
      expectedSize: 4,
      maxRoomBytes: 4,
    }
    expect(() => store.initUpload({ ...input, sha256: 'abc' })).toThrow(
      tr('room.attachment.invalid_sha256'),
    )
    const bad = store.initUpload({ ...input, sha256: '0'.repeat(64) })
    store.appendChunk(bad.upload_id, 0, data)
    await expect(store.completeUpload(bad.upload_id)).rejects.toThrow(
      tr('room.attachment.sha256_mismatch'),
    )
    expect(store.getUpload(bad.upload_id)).toBeNull()
    expect(existsSync(path.join(store.rootDir, 'room-a', 'uploads', `${bad.upload_id}.part`))).toBe(
      false,
    )
    expect(existsSync(path.join(store.rootDir, 'room-a', 'blobs', sha256(data)))).toBe(false)
    const good = store.initUpload({ ...input, sha256: sha256(data).toUpperCase() })
    store.appendChunk(good.upload_id, 0, data)
    await expect(
      store.completeUpload(good.upload_id, () => {
        throw new Error('denied')
      }),
    ).rejects.toThrow('denied')
    expect(store.listRoomAttachments('room-a')).toEqual([])
    const record = await store.completeUpload(good.upload_id)
    expect(record.sha256).toBe(sha256(data))
    expect(store.getAttachment('room-a', record.attachment_id)?.message_seq).toBeNull()
    expect(store.listRoomAttachments('room-a')[0]?.message_seq).toBeNull()
  })

  it('replays identical preserved ids at quota, but never publishes a colliding blob', async () => {
    const { store } = clockStore()
    const input = {
      roomId: 'room-a',
      filename: 'f',
      uploaderId: 'alice',
      expectedSize: 4,
      maxRoomBytes: 4,
      attachmentId: 'att_preserved',
    }
    const data = Buffer.from('abcd')
    const first = store.initUpload(input)
    const crossRoom = store.initUpload({ ...input, roomId: 'room-b' })
    store.appendChunk(first.upload_id, 0, data)
    store.appendChunk(crossRoom.upload_id, 0, data)
    const original = await store.completeUpload(first.upload_id)
    const conflict = tr('room.attachment.id_conflict', { id: input.attachmentId })
    await expect(store.completeUpload(crossRoom.upload_id)).rejects.toThrow(conflict)
    expect(() => store.initUpload({ ...input, roomId: 'room-b' })).toThrow(conflict)
    expect(existsSync(path.join(store.rootDir, 'room-b', 'blobs', sha256(data)))).toBe(false)
    const changed = Buffer.from('abce')
    const mismatch = store.initUpload(input)
    store.appendChunk(mismatch.upload_id, 0, changed)
    await expect(store.completeUpload(mismatch.upload_id)).rejects.toThrow(conflict)
    expect(existsSync(path.join(store.rootDir, 'room-a', 'blobs', sha256(changed)))).toBe(false)
    const replay = store.initUpload(input)
    store.appendChunk(replay.upload_id, 0, data)
    expect(await store.completeUpload(replay.upload_id)).toEqual(original)
    expect(store.listRoomAttachments('room-a')).toEqual([original])
  })

  it('overwrites unacknowledged staging bytes and never publishes a short stage', async () => {
    const { store } = clockStore()
    const input = { roomId: 'room-a', filename: 'f', uploaderId: 'alice', expectedSize: 4 }
    const { upload_id } = store.initUpload(input)
    const part = path.join(store.rootDir, 'room-a', 'uploads', `${upload_id}.part`)
    store.appendChunk(upload_id, 0, Buffer.from('ab'))
    appendFileSync(part, 'unacknowledged')
    store.appendChunk(upload_id, 2, Buffer.from('cd'))
    expect(readFileSync(part, 'utf8')).toBe('abcd')
    truncateSync(part, 1)
    await expect(store.completeUpload(upload_id)).rejects.toThrow(
      tr('room.attachment.staging_inconsistent'),
    )
    expect(store.getUpload(upload_id)).toBeNull()
    expect(store.listRoomAttachments('room-a')).toEqual([])
  })

  it('prunes LRU unpinned attachments, respects excludes and pins, and frees orphan blobs', async () => {
    const { store, advance } = clockStore()
    const a1 = await upload(store, { data: Buffer.from('1111') })
    advance(60_000)
    const a2 = await upload(store, { data: Buffer.from('2222') })
    advance(60_000)
    const a3 = await upload(store, { data: Buffer.from('3333') })
    const blobOf = (id: string) =>
      path.join(store.rootDir, 'room-a', 'blobs', store.getAttachment('room-a', id)!.sha256)
    expect(blobOf(a1.attachment_id)).toBeTruthy()
    expect(existsSync(blobOf(a1.attachment_id))).toBe(true)

    const firstPrune = store.pruneRoomAttachments('room-a', {
      maxBytes: 8,
      excludeIds: new Set([a2.attachment_id]),
    })
    expect(firstPrune.evicted).toBe(1)
    expect(firstPrune.freed_bytes).toBe(4)
    expect(store.getAttachment('room-a', a1.attachment_id)).toBeNull()
    expect(existsSync(blobOf(a2.attachment_id))).toBe(true)
    expect(existsSync(blobOf(a3.attachment_id))).toBe(true)

    // A pinned attachment is never evicted, even when the byte target is zero.
    expect(store.attachToMessage('room-a', a2.attachment_id, 7)).toBe(true)
    const pinnedPrune = store.pruneRoomAttachments('room-a', { maxBytes: 0 })
    expect(pinnedPrune.evicted).toBe(1)
    expect(store.getAttachment('room-a', a2.attachment_id)).not.toBeNull()
    expect(store.getAttachment('room-a', a3.attachment_id)).toBeNull()
    expect(store.getRoomStorageStats('room-a').total_bytes).toBe(4)

    const noEvict = store.pruneRoomAttachments('room-a', {
      olderThanIso: '2027-01-01T00:00:00.000Z',
    })
    expect(noEvict.evicted).toBe(0)
    expect(store.getRoomStorageStats('room-a').total_bytes).toBe(4)
  })

  it('stops pruning at the logical byte target when the oldest blob is already missing', async () => {
    const { store, advance } = clockStore()
    const first = await upload(store, { data: Buffer.from('1111') })
    advance(1000)
    const second = await upload(store, { data: Buffer.from('2222') })
    const firstPath = store.getAttachment('room-a', first.attachment_id, false)!.blobPath
    rmSync(firstPath)
    expect(store.pruneRoomAttachments('room-a', { maxBytes: 4 })).toEqual({
      evicted: 1,
      freed_bytes: 0,
    })
    expect(store.hasAttachment('room-a', second.attachment_id)).toBe(true)
    expect(store.getRoomUsageBytes('room-a')).toBe(4)
  })

  it('removes abandoned upload parts older than 24 hours and leaves fresh uploads alone', async () => {
    const { store, advance } = clockStore()
    const stale = store.initUpload({
      roomId: 'room-a',
      filename: 'stale.bin',
      expectedSize: 10,
      uploaderId: 'alice',
    })
    store.appendChunk(stale.upload_id, 0, Buffer.from('abcd'))
    const fresh = store.initUpload({
      roomId: 'room-a',
      filename: 'fresh.bin',
      expectedSize: 10,
      uploaderId: 'alice',
    })
    const stalePart = path.join(store.rootDir, 'room-a', 'uploads', `${stale.upload_id}.part`)
    const freshPart = path.join(store.rootDir, 'room-a', 'uploads', `${fresh.upload_id}.part`)
    expect(existsSync(stalePart)).toBe(true)
    expect(existsSync(freshPart)).toBe(true)
    advance(23 * 60 * 60 * 1000)
    store.appendChunk(fresh.upload_id, 0, Buffer.from('abcd'))
    advance(2 * 60 * 60 * 1000)
    store.initUpload({
      roomId: 'room-a',
      filename: 'next',
      expectedSize: 1,
      maxRoomBytes: 11,
      uploaderId: 'alice',
    })
    expect(store.gcStaleUploads()).toBe(0)
    expect(existsSync(stalePart)).toBe(false)
    expect(existsSync(freshPart)).toBe(true)
    expect(() => store.appendChunk(stale.upload_id, 4, Buffer.from('x'))).toThrow(
      tr('room.attachment.upload_missing', { id: stale.upload_id }),
    )
  })
})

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
    store.recordRoomEvent({
      roomId: 'r1',
      kind: 'reaction',
      createdAt: '2026-01-02T09:11:00.000Z',
    })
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
    // Node-private usage belongs to this node and survives a room deletion.
    expect(store.getNodeAnalyticsSummary({ days: 2 }).token_usage.total_tokens).toBe(30)

    // The persisted schema has no content/message text column anywhere.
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
