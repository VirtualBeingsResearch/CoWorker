import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
