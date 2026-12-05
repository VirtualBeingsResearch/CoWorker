import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClientMessageStore } from '../src/host/storage/clientStore.js'
import { MediaCache } from '../src/host/storage/mediaCache.js'
import { MAX_STICKER_BYTES, StickerStore } from '../src/host/storage/stickerStore.js'

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-client-storage-'))
  roots.push(root)
  return root
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

function message(overrides: Record<string, unknown> = {}) {
  return {
    coworkerId: 'c1',
    channelId: 'room:lobby',
    messageId: 'm1',
    seq: 1,
    actor: 'main',
    actorName: 'Atlas',
    text: '项目周报总结',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('ClientMessageStore', () => {
  it('persists channel metadata and transcripts across a reopen', () => {
    const file = path.join(tempRoot(), 'client.sqlite')
    const store = new ClientMessageStore(file)
    store.upsertChannel('c1', 'room:lobby', {
      kind: 'group',
      label: 'Lobby',
      room: { id: 'lobby', name: 'Lobby', kind: 'group' },
      latestSeq: 2,
    })
    store.upsertMessages([
      message({ messageId: 'm1', seq: 1 }),
      message({
        messageId: 'm2',
        seq: 2,
        actor: 'user',
        text: 'hello world',
        fromUser: true,
        timestamp: '2026-01-02T00:00:00.000Z',
      }),
    ])
    expect(store.latestSeq('c1', 'room:lobby')).toBe(2)
    store.close()

    const reopened = new ClientMessageStore(file)
    const listed = reopened.listMessages('c1', 'room:lobby')
    expect(listed.map((item) => item.messageId)).toEqual(['m1', 'm2'])
    expect(listed[0]?.text).toBe('项目周报总结')
    expect(reopened.getChannel('c1', 'room:lobby')?.label).toBe('Lobby')
    expect(reopened.latestSeq('c1', 'room:lobby')).toBe(2)
    reopened.close()
  })

  it('returns the whole channel transcript, its directory, and one message', () => {
    const store = new ClientMessageStore(':memory:')
    store.upsertMessages(
      Array.from({ length: 150 }, (_, index) =>
        message({
          messageId: `m${index + 1}`,
          seq: index + 1,
          timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        }),
      ),
    )
    expect(store.listMessages('c1', 'room:lobby')).toHaveLength(100)
    const all = store.listAllMessages('c1', 'room:lobby')
    expect(all).toHaveLength(150)
    expect(all[0]?.messageId).toBe('m1')
    expect(all.at(-1)?.messageId).toBe('m150')

    store.upsertMessage(message({ channelId: 'main', messageId: 'dm1', seq: 1, fromUser: true }))
    const channels = store.listMessageChannels('c1')
    expect(channels.map((entry) => entry.channelId).sort()).toEqual(['main', 'room:lobby'])
    expect(channels.find((entry) => entry.channelId === 'main')?.messageCount).toBe(1)

    expect(store.getMessage('c1', 'main', 'dm1')?.messageId).toBe('dm1')
    expect(store.getMessage('c1', 'main', 'dm1')?.fromUser).toBe(true)
    expect(store.getMessage('c1', 'main', 'missing')).toBeNull()
    store.close()
  })

  it('searches with FTS5 and a CJK substring fallback', () => {
    const store = new ClientMessageStore(':memory:')
    store.upsertMessages([
      message({ messageId: 'm1', text: '项目周报总结' }),
      message({ messageId: 'm2', text: 'weekly report ready', seq: 2 }),
      message({ messageId: 'm3', text: 'unrelated note', seq: 3 }),
    ])
    expect(store.searchMessages('c1', 'room:lobby', { q: 'report' })).toHaveLength(1)
    // `unicode61` treats the whole CJK run as one token; LIKE must still find
    // the substring inside a longer phrase.
    expect(store.searchMessages('c1', 'room:lobby', { q: '周报' })[0]?.messageId).toBe('m1')
    expect(store.searchMessages('c1', 'room:lobby', { q: '"quoted' })).toHaveLength(0)
    store.close()
  })

  it('applies edits, recalls, and reactions without leaking recalled text', () => {
    const store = new ClientMessageStore(':memory:')
    store.upsertMessage(message({ messageId: 'm1' }))
    store.applyEdit('c1', 'room:lobby', 'm1', {
      text: 'edited body',
      editedAt: '2026-01-03T00:00:00.000Z',
      editVersion: 2,
      editHistory: [
        {
          version: 1,
          content: 'first',
          edited_at: '2026-01-02T00:00:00.000Z',
          edited_by: 'main',
        },
      ],
    })
    let stored = store.listMessages('c1', 'room:lobby')[0]!
    expect(stored.text).toBe('edited body')
    expect(stored.editVersion).toBe(2)
    expect(stored.editHistory).toHaveLength(1)
    expect(store.searchMessages('c1', 'room:lobby', { q: 'edited' })[0]?.messageId).toBe('m1')

    store.applyReactions('c1', 'room:lobby', 'm1', { '👍': ['user'] })
    stored = store.listMessages('c1', 'room:lobby')[0]!
    expect(stored.reactions?.['👍']).toEqual(['user'])

    store.applyRecall('c1', 'room:lobby', 'm1', {
      recalledAt: '2026-01-04T00:00:00.000Z',
      recalledBy: 'user',
    })
    stored = store.listMessages('c1', 'room:lobby')[0]!
    expect(stored.text).toBe('')
    expect(stored.recalledAt).toBe('2026-01-04T00:00:00.000Z')
    expect(store.searchMessages('c1', 'room:lobby', { q: 'edited' })).toHaveLength(0)
    store.close()
  })

  it('keeps left/kicked channels readable and searchable while archived', () => {
    const store = new ClientMessageStore(':memory:')
    store.upsertChannel('c1', 'room:lobby', { kind: 'group', label: 'Lobby' })
    store.upsertMessages([
      message({ messageId: 'm1', text: 'archived 周报' }),
      message({ messageId: 'm2', text: 'another', seq: 2 }),
    ])
    store.archiveChannel('c1', 'room:lobby', 'kicked')
    expect(store.isArchived('c1', 'room:lobby')).toBe(true)
    const archived = store.listArchivedChannels('c1')
    expect(archived).toHaveLength(1)
    expect(archived[0]?.archivedReason).toBe('kicked')
    expect(store.listMessages('c1', 'room:lobby')).toHaveLength(2)
    expect(store.searchMessages('c1', 'room:lobby', { q: '周报' })[0]?.messageId).toBe('m1')

    store.deleteChannel('c1', 'room:lobby')
    expect(store.listMessages('c1', 'room:lobby')).toHaveLength(0)
    expect(store.listArchivedChannels('c1')).toHaveLength(0)
    store.close()
  })

  it('hydrates thread rollups and filters replies by thread root', () => {
    const store = new ClientMessageStore(':memory:')
    store.upsertMessages([
      message({ messageId: 'root', seq: 1 }),
      message({
        messageId: 'reply-1',
        seq: 2,
        text: 'first reply',
        threadRootId: 'root',
        actorName: 'Sprite',
      }),
      message({
        messageId: 'reply-2',
        seq: 3,
        text: 'second reply',
        threadRootId: 'root',
        actorName: 'Atlas',
      }),
    ])
    const main = store.listMessages('c1', 'room:lobby')
    expect(main.map((item) => item.messageId)).toEqual(['root'])
    expect(main[0]?.threadReplyCount).toBe(2)
    expect(main[0]?.threadLatestSpeaker).toBe('Atlas')
    const thread = store.listMessages('c1', 'room:lobby', { threadRootId: 'root' })
    expect(thread.map((item) => item.messageId)).toEqual(['reply-1', 'reply-2'])
    store.close()
  })
})

describe('MediaCache', () => {
  it('stores buffers, resolves entries, reports stats, and prunes by size', async () => {
    const dir = path.join(tempRoot(), 'media')
    const cache = new MediaCache({ cacheDir: dir })
    const entry = cache.putBuffer(
      {
        coworkerId: 'c1',
        roomId: 'lobby',
        attachmentId: 'a1',
        filename: 'report.pdf',
        mediaType: 'application/pdf',
      },
      Buffer.from('hello world'),
    )
    expect(entry.size).toBe(11)
    const resolved = cache.getByLocation('c1', 'lobby', 'a1')
    expect(resolved?.filename).toBe('report.pdf')
    expect(cache.stats()).toEqual({ fileCount: 1, totalBytes: 11 })

    const streamed = await cache.putStream(
      {
        coworkerId: 'c1',
        roomId: 'lobby',
        attachmentId: 'a2',
        filename: 'photo.png',
        mediaType: 'image/png',
      },
      (await import('node:stream')).Readable.from([Buffer.from('123456')]),
    )
    expect(streamed.size).toBe(6)
    expect(cache.stats()).toEqual({ fileCount: 2, totalBytes: 17 })

    const pruned = cache.prune({ maxBytes: 0 })
    expect(pruned.removedCount).toBe(2)
    expect(pruned.freedBytes).toBe(17)
    expect(cache.stats()).toEqual({ fileCount: 0, totalBytes: 0 })
  })

  it('keeps delimiter-bearing room and attachment IDs distinct across reloads', () => {
    const dir = path.join(tempRoot(), 'media-ambiguous-ids')
    const cache = new MediaCache({ cacheDir: dir })
    cache.putBuffer(
      {
        coworkerId: 'c',
        roomId: 'a',
        attachmentId: 'b::room:c',
        filename: 'first.bin',
        mediaType: 'application/octet-stream',
      },
      Buffer.from('first'),
    )
    cache.putBuffer(
      {
        coworkerId: 'c',
        roomId: 'a::room:b',
        attachmentId: 'c',
        filename: 'second.bin',
        mediaType: 'application/octet-stream',
      },
      Buffer.from('second'),
    )

    const reopened = new MediaCache({ cacheDir: dir })
    expect(reopened.getByLocation('c', 'a', 'b::room:c')?.filename).toBe('first.bin')
    expect(reopened.getByLocation('c', 'a::room:b', 'c')?.filename).toBe('second.bin')
    expect(reopened.stats()).toEqual({ fileCount: 2, totalBytes: 11 })
  })

  it('drops entries whose file disappeared from disk', () => {
    const dir = path.join(tempRoot(), 'media')
    const cache = new MediaCache({ cacheDir: dir })
    const entry = cache.putBuffer(
      {
        coworkerId: 'c1',
        roomId: 'lobby',
        attachmentId: 'gone',
        filename: 'gone.bin',
        mediaType: 'application/octet-stream',
      },
      Buffer.from('gone'),
    )
    rmSync(entry.localPath, { force: true })
    expect(cache.get(entry.key)).toBeNull()
    expect(cache.stats().fileCount).toBe(0)
  })
})

describe('StickerStore', () => {
  it('adds, lists, reads, and removes a sticker', () => {
    const store = new StickerStore({ directory: path.join(tempRoot(), 'stickers') })
    const sticker = store.add({
      name: 'hello',
      filename: 'hello.png',
      mediaType: 'image/png',
      dataBase64: Buffer.from('PNGDATA').toString('base64'),
    })
    expect(store.list()).toHaveLength(1)
    expect(store.readBinary(sticker.id)?.data.toString()).toBe('PNGDATA')
    expect(store.stats()).toEqual({ fileCount: 1, totalBytes: 7 })
    expect(store.remove(sticker.id)).toBe(true)
    expect(store.list()).toHaveLength(0)
  })

  it('rejects unsupported media types and oversized files', () => {
    const store = new StickerStore({ directory: path.join(tempRoot(), 'stickers') })
    expect(() =>
      store.add({
        name: 'bad',
        mediaType: 'image/svg+xml',
        dataBase64: Buffer.from('<svg/>').toString('base64'),
      }),
    ).toThrow(/PNG, JPEG, GIF, or WebP/)
    expect(() =>
      store.add({
        name: 'big',
        mediaType: 'image/png',
        dataBase64: Buffer.alloc(MAX_STICKER_BYTES + 1).toString('base64'),
      }),
    ).toThrow(/limit/)
  })
})
