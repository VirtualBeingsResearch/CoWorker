/**
 * Blobs as files: `<root>/<space_id>/<first two hex digits>/<sha256>`.
 *
 * A file is written whole under a temporary name and then renamed into
 * place, so a reader never sees half a blob and a blob, once named by its
 * hash, never changes under that name.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createWriteStream } from 'node:fs'
import { once } from 'node:events'
import type { BlobBytes } from './blob.js'

/** `<space_id>/<sha256>`: both parts are fixed alphabets, so a key cannot climb out of its folder. */
const KEY = /^[a-z0-9][a-z0-9_-]{0,47}\/[0-9a-f]{64}$/

export class LocalBlobBytes implements BlobBytes {
  constructor(readonly root: string) {}

  async write(key: string, data: Uint8Array): Promise<void> {
    const file = this.file(key)
    await mkdir(path.dirname(file), { recursive: true })
    const partial = `${file}.${randomBytes(6).toString('hex')}.partial`
    await writeFile(partial, data)
    await rename(partial, file)
  }

  async writeStream(key: string, chunks: AsyncIterable<Uint8Array>, size: number): Promise<void> {
    const file = this.file(key)
    await mkdir(path.dirname(file), { recursive: true })
    const partial = `${file}.${randomBytes(6).toString('hex')}.partial`
    try {
      const sink = createWriteStream(partial)
      let written = 0
      for await (const chunk of chunks) {
        written += chunk.byteLength
        // What was not said to be there is not written, and what was said to be there is all of it.
        if (written > size) throw new RangeError('More bytes than the blob was said to have')
        if (!sink.write(chunk)) await once(sink, 'drain')
      }
      if (written !== size) throw new RangeError('Fewer bytes than the blob was said to have')
      sink.end()
      // `once` is told of an error on the way to the end as well.
      await once(sink, 'finish')
      await rename(partial, file)
    } catch (thrown) {
      await rm(partial, { force: true }).catch(() => undefined)
      throw thrown
    }
  }

  async read(key: string, range?: { start: number; end: number }): Promise<Uint8Array | undefined> {
    const file = this.file(key)
    let handle
    try {
      handle = await open(file, 'r')
    } catch (thrown) {
      if (isMissing(thrown)) return undefined
      throw thrown
    }
    try {
      const { size } = await handle.stat()
      // A range is cut to the content: past its end there is nothing, which is empty and not a failure.
      const start = Math.min(size, Math.max(0, Math.trunc(range?.start ?? 0)))
      const end = Math.max(start, Math.min(size, Math.trunc(range?.end ?? size)))
      const bytes = Buffer.alloc(end - start)
      if (bytes.byteLength > 0) await handle.read(bytes, 0, bytes.byteLength, start)
      return bytes
    } finally {
      await handle.close()
    }
  }

  async remove(key: string): Promise<boolean> {
    try {
      await rm(this.file(key))
      return true
    } catch (thrown) {
      if (isMissing(thrown)) return false
      throw thrown
    }
  }

  private file(key: string): string {
    if (!KEY.test(key)) throw new TypeError('Not a blob key')
    const [space, sha256] = key.split('/') as [string, string]
    return path.join(this.root, space, sha256.slice(0, 2), sha256)
  }
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT'
