/**
 * Binary content (a file version, an image, an attachment) is kept apart from
 * the SQL tables and addressed by the hash of its bytes: two uploads of the
 * same content are one blob, a blob is never changed in place, and a Space
 * that moves to another host can have its blobs checked byte for byte.
 *
 * `BlobBytes` is what a host provides (a directory, an S3 bucket). What a
 * blob is, where it is used and whether it may be deleted is kept here, in
 * the tables, so both hosts answer the same way.
 */
import { createHash } from 'node:crypto'
import { cell, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table } from './table.js'

export interface BlobMeta {
  space_id: string
  /** The lowercase hex SHA-256 of the content. */
  sha256: string
  size: number
  media_type: string | null
  created_at: string
}

/** Stores bytes under a key of `<space_id>/<sha256>`. */
export interface BlobBytes {
  write(key: string, data: Uint8Array): Promise<void>
  /**
   * Writes content that has not arrived whole — a file being carried into a
   * Space — under the name it will have. `size` is how many bytes there are,
   * and no more and no fewer are written. Left out, the content is gathered
   * first and written whole.
   */
  writeStream?(key: string, chunks: AsyncIterable<Uint8Array>, size: number): Promise<void>
  /** The bytes under a key, or the part from `start` up to `end` (exclusive). */
  read(key: string, range?: { start: number; end: number }): Promise<Uint8Array | undefined>
  remove(key: string): Promise<boolean>
}

export interface BlobStore {
  /** Where the content is, for what writes or reads it in pieces. */
  readonly bytes: BlobBytes
  /** Stores content under its hash. Storing it again changes nothing. */
  put(spaceId: string, data: Uint8Array, mediaType?: string | null): Promise<BlobMeta>
  stat(spaceId: string, sha256: string): Promise<BlobMeta | undefined>
  /** The content, or a part of it, by hash. */
  read(
    spaceId: string,
    sha256: string,
    range?: { start: number; end: number },
  ): Promise<Uint8Array | undefined>
  /** Every blob of a Space, oldest first. */
  list(spaceId: string): Promise<BlobMeta[]>
  /** Records that the object at `objectUri` holds the blob. */
  retain(spaceId: string, sha256: string, objectUri: string): Promise<void>
  /** Forgets that the object at `objectUri` holds the blob. Resolves whether it did. */
  release(spaceId: string, sha256: string, objectUri: string): Promise<boolean>
  /** Removes a blob that nothing refers to any more. Resolves whether there was one. */
  delete(spaceId: string, sha256: string): Promise<boolean>
}

export const BLOBS = table(
  'blobs',
  [
    c.text('space_id'),
    c.text('sha256'),
    c.integer('size'),
    c.text('media_type'),
    c.time('created_at'),
  ],
  ['space_id', 'sha256'],
)

export const BLOB_REFS = table(
  'blob_refs',
  [c.text('space_id'), c.text('sha256'), c.text('object_uri')],
  ['space_id', 'sha256', 'object_uri'],
)

export const SHA256_PATTERN = /^[0-9a-f]{64}$/
/** A Space id is an `im-proto` room id; a key built of these two cannot leave its directory. */
const SPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/

/** `<space_id>/<sha256>`: the key a blob is kept under, which is the same on every host. */
export const blobKey = (spaceId: string, sha256: string): string => {
  if (!SPACE_ID_PATTERN.test(spaceId)) throw new TypeError('Not a Space id')
  if (!SHA256_PATTERN.test(sha256)) throw new TypeError('Not a SHA-256 digest')
  return `${spaceId}/${sha256}`
}

/** How much of a blob is read at a time when one is carried out of a Space. */
export const BLOB_PIECE_BYTES = 1024 * 1024

/**
 * Writes content that arrives in pieces, as the store can take it. The
 * pieces are read once, and none of them is kept longer than the store keeps it.
 */
export async function writeInPieces(
  bytes: BlobBytes,
  key: string,
  chunks: AsyncIterable<Uint8Array>,
  size: number,
): Promise<void> {
  if (bytes.writeStream) return bytes.writeStream(key, chunks, size)
  const parts: Uint8Array[] = []
  let total = 0
  for await (const chunk of chunks) {
    total += chunk.byteLength
    if (total > size) throw new RangeError('More bytes than the blob was said to have')
    parts.push(chunk)
  }
  if (total !== size) throw new RangeError('Fewer bytes than the blob was said to have')
  const whole = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.byteLength
  }
  await bytes.write(key, whole)
}

export const sha256Hex = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex')

const metaOf = (row: SqlRow): BlobMeta => ({
  space_id: cell.text(row.space_id)!,
  sha256: cell.text(row.sha256)!,
  size: cell.int(row.size),
  media_type: cell.text(row.media_type),
  created_at: cell.time(row.created_at)!,
})

export class SqlBlobStore implements BlobStore {
  constructor(
    private readonly db: SqlDatabase,
    readonly bytes: BlobBytes,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async put(spaceId: string, data: Uint8Array, mediaType: string | null = null): Promise<BlobMeta> {
    const sha256 = sha256Hex(data)
    // The bytes are written first: a row that names content is never ahead of the content.
    await this.bytes.write(blobKey(spaceId, sha256), data)
    const meta: BlobMeta = {
      space_id: spaceId,
      sha256,
      size: data.byteLength,
      media_type: mediaType,
      created_at: this.now().toISOString(),
    }
    const statement = BLOBS.insertOrIgnore({
      space_id: spaceId,
      sha256,
      size: data.byteLength,
      media_type: mediaType,
      created_at: meta.created_at,
    })
    await this.db.run(statement.sql, statement.params)
    return meta
  }

  async stat(spaceId: string, sha256: string): Promise<BlobMeta | undefined> {
    const statement = BLOBS.selectByKey({ space_id: spaceId, sha256 })
    const row = await this.db.get(statement.sql, statement.params)
    return row && metaOf(row)
  }

  async read(
    spaceId: string,
    sha256: string,
    range?: { start: number; end: number },
  ): Promise<Uint8Array | undefined> {
    return this.bytes.read(blobKey(spaceId, sha256), range)
  }

  async list(spaceId: string): Promise<BlobMeta[]> {
    const statement = BLOBS.select({ space_id: spaceId }, { order: '"created_at", "sha256"' })
    return (await this.db.all(statement.sql, statement.params)).map(metaOf)
  }

  async retain(spaceId: string, sha256: string, objectUri: string): Promise<void> {
    blobKey(spaceId, sha256)
    if (objectUri.length === 0)
      throw new TypeError('A blob is retained by an object, which has a URI')
    const statement = BLOB_REFS.insertOrIgnore({ space_id: spaceId, sha256, object_uri: objectUri })
    await this.db.run(statement.sql, statement.params)
  }

  async release(spaceId: string, sha256: string, objectUri: string): Promise<boolean> {
    blobKey(spaceId, sha256)
    const statement = BLOB_REFS.deleteByKey({ space_id: spaceId, sha256, object_uri: objectUri })
    return (await this.db.run(statement.sql, statement.params)) > 0
  }

  async delete(spaceId: string, sha256: string): Promise<boolean> {
    const key = blobKey(spaceId, sha256)
    const held = BLOB_REFS.select({ space_id: spaceId, sha256 }, { limit: 1 })
    if ((await this.db.all(held.sql, held.params)).length > 0) return false
    const removed = await this.db.transaction(async (tx) => {
      const statement = BLOBS.deleteByKey({ space_id: spaceId, sha256 })
      const rows = await tx.run(statement.sql, statement.params)
      if (rows === 0) return false
      const refs = BLOB_REFS.delete({ space_id: spaceId, sha256 })
      await tx.run(refs.sql, refs.params)
      await this.bytes.remove(key)
      return true
    })
    return removed
  }
}
