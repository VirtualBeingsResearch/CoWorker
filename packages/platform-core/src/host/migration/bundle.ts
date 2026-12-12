/**
 * A Space's bundle: what it is made of, and what is accepted as one.
 *
 * A bundle is a tar archive compressed with zstd — `.cwspace.tar.zst` — of
 * plain files and nothing else:
 *
 *   manifest.json             what the bundle holds, file by file, signed by the host that exported it
 *   im_space_snapshot.json    the Space as `im-proto` has it: its name, its Tags, its members, its chats
 *   accounts.ndjson           the accounts the Space names, as anybody may read them
 *   records/<table>.ndjson    the rows of the platform's tables, one row a line
 *   blobs/<sha256>            file content, by the hash of its bytes
 *
 * It is read as it arrives and written as it is read. Nothing is written
 * before the name it is written under is shown to be one a bundle has, and
 * no name is ever used to say where a file goes: each name is matched whole
 * against the few a bundle may have, and what it matches decides the place.
 * Every file is checked against the manifest as its last byte arrives, and
 * the manifest is checked against a signature before anything else is read.
 * A file longer than the manifest says is stopped at the byte the manifest
 * named, and never read whole to find out.
 */
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { createZstdCompress, createZstdDecompress } from 'node:zlib'
import { IM_NODE_ID_PATTERN } from '@virtualbeings/im-proto'
import type { JWK } from 'jose'
import { isSigningKey, verifiedDocument, type SigningPublic } from './signing.js'
import { BundleFault, carriedByName, stableText } from './records.js'
import { TarReader } from './tar.js'

export const BUNDLE_FORMAT = 'cwspace'
export const BUNDLE_VERSION = 1
/** How a bundle is named and what it is said to be. */
export const BUNDLE_SUFFIX = '.cwspace.tar.zst'
export const BUNDLE_MEDIA_TYPE = 'application/vnd.coworker.space-bundle'

const MANIFEST = 'manifest.json'
const SNAPSHOT = 'im_space_snapshot.json'
const ACCOUNTS = 'accounts.ndjson'
const RECORDS = /^records\/([a-z][a-z0-9_]{0,63})\.ndjson$/
const BLOB = /^blobs\/([0-9a-f]{64})$/

/** A `room_id` as `im-proto` spells one, which is what a Space id is. */
export const SPACE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/
const SHA256 = /^[0-9a-f]{64}$/
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

/** Where a file of a bundle goes, told by its name alone. */
export type BundlePlace =
  | { kind: 'manifest' }
  | { kind: 'snapshot' }
  | { kind: 'accounts' }
  | { kind: 'records'; table: string }
  | { kind: 'blob'; sha256: string }

/** The names of the files that are not many. */
export const bundlePath = {
  manifest: MANIFEST,
  snapshot: SNAPSHOT,
  accounts: ACCOUNTS,
  records: (table: string): string => `records/${table}.ndjson`,
  blob: (sha256: string): string => `blobs/${sha256}`,
}

/**
 * What a name is in a bundle. A name that is not one of these is not a file
 * of a bundle, whatever else it looks like: no `..` reaches here, because a
 * name is matched whole and these have no room for one.
 */
export function placeOf(path: string): BundlePlace | undefined {
  if (path === MANIFEST) return { kind: 'manifest' }
  if (path === SNAPSHOT) return { kind: 'snapshot' }
  if (path === ACCOUNTS) return { kind: 'accounts' }
  const records = RECORDS.exec(path)
  if (records) return { kind: 'records', table: records[1]! }
  const blob = BLOB.exec(path)
  if (blob) return { kind: 'blob', sha256: blob[1]! }
  return undefined
}

/** What a host will take of one bundle. Anything past a limit is refused as it arrives, and before it is held. */
export interface MigrationLimits {
  /** Any one file of a bundle. */
  maxFileBytes: number
  /** A blob, which is also a file a host takes. */
  maxBlobBytes: number
  /** Everything in a bundle, once it is unpacked. */
  maxTotalBytes: number
  /** The files of a bundle. */
  maxFiles: number
  /** The manifest itself. */
  maxManifestBytes: number
}

export const MIGRATION_LIMITS: MigrationLimits = {
  maxFileBytes: 512 * 1024 * 1024,
  maxBlobBytes: 512 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxFiles: 100_000,
  maxManifestBytes: 8 * 1024 * 1024,
}

export interface BundleFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

/** The platform's own settings of the Space, as its new host writes them back. */
export interface BundleConfig {
  readonly slug: string | null
  readonly enabled_modules_json: string
  readonly max_agent_hop_depth: number
  readonly created_at: string
}

/** The manifest without its signature: what is signed. */
export interface ManifestFields {
  readonly format: typeof BUNDLE_FORMAT
  readonly version: typeof BUNDLE_VERSION
  readonly space_id: string
  readonly name: string
  /** The host that exported the Space. */
  readonly from: { readonly host_domain: string; readonly im_node_id: string }
  readonly exported_at: string
  readonly config: BundleConfig
  /** How many rows of each table, and how many blobs. */
  readonly counts: Record<string, number>
  readonly not_carried: readonly { readonly table: string; readonly reason: string }[]
  readonly files: readonly BundleFile[]
  readonly total_bytes: number
  readonly signer: SigningPublic
}

export interface BundleManifest extends ManifestFields {
  /** A compact JWS of everything else in the manifest, made with the signer's key. */
  readonly signature: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !value.includes('\0')

const fault = (reason: string, detail: Record<string, unknown> = {}): BundleFault =>
  new BundleFault(reason, detail)

/** A manifest as it was written, before anything of it is believed. */
function fieldsOf(value: unknown): ManifestFields {
  if (!isRecord(value)) throw fault('not_a_manifest')
  if (value['format'] !== BUNDLE_FORMAT) throw fault('not_a_bundle')
  if (value['version'] !== BUNDLE_VERSION)
    throw fault('another_version', { version: value['version'] })
  const space_id = value['space_id']
  if (typeof space_id !== 'string' || !SPACE_ID.test(space_id))
    throw fault('not_a_space', { where: 'space_id' })
  const from = value['from']
  if (
    !isRecord(from) ||
    !text(from['host_domain'], 253) ||
    !from['host_domain'] ||
    typeof from['im_node_id'] !== 'string' ||
    !IM_NODE_ID_PATTERN.test(from['im_node_id'])
  )
    throw fault('not_a_host', { where: 'from' })
  const exported_at = value['exported_at']
  if (typeof exported_at !== 'string' || !TIME.test(exported_at))
    throw fault('not_a_time', { where: 'exported_at' })
  const config = value['config']
  if (
    !isRecord(config) ||
    !(config['slug'] === null || text(config['slug'], 253)) ||
    typeof config['enabled_modules_json'] !== 'string' ||
    config['enabled_modules_json'].length > 200 ||
    !whole(config['max_agent_hop_depth'], 1, 100) ||
    typeof config['created_at'] !== 'string' ||
    !TIME.test(config['created_at'])
  )
    throw fault('not_a_config')
  const signer = value['signer']
  if (
    !isRecord(signer) ||
    !text(signer['kid'], 128) ||
    !signer['kid'] ||
    !isSigningKey(signer['key'])
  )
    throw fault('not_signed')
  const counts = value['counts']
  if (!isRecord(counts) || !Object.values(counts).every((count) => whole(count, 0, 1e9)))
    throw fault('not_counts')
  const notCarried = value['not_carried']
  if (
    !Array.isArray(notCarried) ||
    notCarried.length > 50 ||
    !notCarried.every(
      (entry) =>
        isRecord(entry) &&
        text(entry['table'], 64) &&
        text(entry['reason'], 64) &&
        !carriedByName(String(entry['table'])),
    )
  )
    throw fault('not_carried')
  const files = value['files']
  if (!Array.isArray(files) || files.length > 100_000) throw fault('not_files')
  const seen = new Set<string>()
  const listed: BundleFile[] = []
  for (const file of files) {
    if (
      !isRecord(file) ||
      typeof file['path'] !== 'string' ||
      !placeOf(file['path']) ||
      file['path'] === MANIFEST ||
      !whole(file['bytes'], 0, Number.MAX_SAFE_INTEGER) ||
      typeof file['sha256'] !== 'string' ||
      !SHA256.test(file['sha256']) ||
      seen.has(file['path'])
    )
      throw fault('not_a_file_list', { path: isRecord(file) ? String(file['path']) : '' })
    seen.add(file['path'])
    listed.push({ path: file['path'], bytes: file['bytes'], sha256: file['sha256'] })
  }
  if (!seen.has(SNAPSHOT) || !seen.has(ACCOUNTS)) throw fault('file_missing')
  const total = listed.reduce((sum, { bytes }) => sum + bytes, 0)
  if (value['total_bytes'] !== total) throw fault('not_a_total')
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    space_id,
    name: text(value['name'], 120) ? value['name'] : '',
    from: { host_domain: from['host_domain'], im_node_id: from['im_node_id'] },
    exported_at,
    config: {
      slug: config['slug'],
      enabled_modules_json: config['enabled_modules_json'],
      max_agent_hop_depth: config['max_agent_hop_depth'],
      created_at: config['created_at'],
    },
    counts: Object.fromEntries(
      Object.entries(counts).map(([table, count]) => [table, count as number]),
    ),
    not_carried: notCarried.map((entry) => ({
      table: String((entry as Record<string, unknown>)['table']),
      reason: String((entry as Record<string, unknown>)['reason']),
    })),
    files: listed,
    total_bytes: total,
    signer: { kid: signer['kid'], key: signer['key'] as JWK },
  }
}

/** Whether two values are the same JSON, whatever order their keys were written in. */
const same = (left: unknown, right: unknown): boolean => stableText(left) === stableText(right)

/**
 * The manifest of a bundle, checked. What was signed must be what is written
 * beside the signature, so that nothing in the manifest can be changed after
 * it was signed — and the signature must be the signer's own.
 */
export async function readManifest(text: string): Promise<BundleManifest> {
  let read: unknown
  try {
    read = JSON.parse(text)
  } catch {
    throw fault('not_a_manifest')
  }
  if (!isRecord(read)) throw fault('not_a_manifest')
  if (typeof read['signature'] !== 'string' || read['signature'].length > 16_384)
    throw fault('not_signed')
  const fields = fieldsOf(read)
  let signed: unknown
  try {
    signed = await verifiedDocument(read['signature'], fields.signer)
  } catch {
    throw fault('signature_refused')
  }
  const { signature, ...written } = read
  if (!same(signed, written)) throw fault('manifest_changed')
  return { ...fields, signature }
}

// ---- The bytes -------------------------------------------------------------------------------

const asError = (thrown: unknown): Error =>
  thrown instanceof Error ? thrown : new Error(String(thrown))

/** Bytes a browser or a client sends, as Node reads them. */
export function readableOf(body: ReadableStream<Uint8Array>): Readable {
  return Readable.fromWeb(body as unknown as WebReadableStream<Uint8Array>)
}

/** Compresses the pieces as they come. The source is pulled only as the compressed bytes are read. */
export async function* zstdOf(pieces: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const zip = createZstdCompress()
  const feeding = (async () => {
    for await (const piece of pieces) {
      if (!zip.write(piece)) await once(zip, 'drain')
    }
    zip.end()
  })().catch((error: unknown) => zip.destroy(asError(error)))
  try {
    for await (const chunk of zip) yield chunk
    await feeding
  } finally {
    zip.destroy()
  }
}

/** Unpacks what was compressed with zstd, a piece at a time. Anything else is refused as it is read. */
export async function* zstdFrom(bytes: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const unzip = createZstdDecompress()
  const feeding = (async () => {
    for await (const piece of bytes) {
      if (!unzip.write(piece)) await once(unzip, 'drain')
    }
    unzip.end()
  })().catch((error: unknown) => unzip.destroy(asError(error)))
  try {
    for await (const chunk of unzip) yield chunk
    await feeding
  } catch (thrown) {
    // Whatever went wrong in the compressed bytes, they are not an archive of anything.
    if (thrown instanceof BundleFault) throw thrown
    throw fault('not_an_archive')
  } finally {
    unzip.destroy()
  }
}

/** The bytes as they pass, hashed; the hash is whole once the last piece has passed. */
async function* hashed(chunks: AsyncIterable<Uint8Array>, hash: Hash): AsyncGenerator<Uint8Array> {
  for await (const chunk of chunks) {
    hash.update(chunk)
    yield chunk
  }
}

type Hash = ReturnType<typeof createHash>

/** What a host does with a bundle as it is unpacked. A refusal from either throws, and nothing more is read. */
export interface UnpackTo {
  /**
   * The manifest was checked. What depends on the host is asked here, before
   * a second file is read. The manifest is also given as it was written, for a
   * host that keeps it.
   */
  accept(manifest: BundleManifest, text: string): Promise<void>
  /** One file's bytes, as they come. They are all read before this resolves. */
  take(
    file: BundleFile,
    place: Exclude<BundlePlace, { kind: 'manifest' }>,
    chunks: AsyncIterable<Uint8Array>,
  ): Promise<void>
}

/**
 * Reads a bundle as its compressed bytes arrive, checking each file against
 * the manifest as its last byte arrives. Resolves to the manifest once the
 * whole bundle was read and every file was what the manifest said.
 */
export async function unpackBundle(
  compressed: AsyncIterable<Uint8Array>,
  limits: MigrationLimits,
  to: UnpackTo,
): Promise<BundleManifest> {
  const reader = new TarReader(zstdFrom(compressed))
  const head = await reader.next()
  if (!head || head.path !== MANIFEST) throw fault('manifest_not_first')
  if (head.size > limits.maxManifestBytes) throw fault('too_large', { path: MANIFEST })
  const parts: Buffer[] = []
  for (let piece = await reader.read(); piece !== null; piece = await reader.read())
    parts.push(Buffer.from(piece))
  const text = Buffer.concat(parts).toString('utf8')
  const manifest = await readManifest(text)
  for (const file of manifest.files)
    if (
      file.bytes > (placeOf(file.path)?.kind === 'blob' ? limits.maxBlobBytes : limits.maxFileBytes)
    )
      throw fault('too_large', { path: file.path })
  if (manifest.total_bytes > limits.maxTotalBytes) throw fault('too_large', { where: 'bundle' })
  await to.accept(manifest, text)

  const listed = new Map(manifest.files.map((file) => [file.path, file]))
  const seen = new Set<string>()
  let total = 0
  for (let next = await reader.next(); next; next = await reader.next()) {
    const file = listed.get(next.path)
    // A file the manifest does not name is not read at all.
    if (!file) throw fault('file_unlisted', { path: next.path })
    if (seen.has(next.path)) throw fault('file_twice', { path: next.path })
    seen.add(next.path)
    // Longer than the manifest said: stopped here, at the header, before a byte of it is read.
    if (next.size !== file.bytes) throw fault('size_mismatch', { path: next.path })
    total += next.size
    if (total > limits.maxTotalBytes) throw fault('too_large', { where: 'bundle' })
    if (seen.size > limits.maxFiles) throw fault('too_many_files')
    const place = placeOf(next.path)!
    if (place.kind === 'records' && !carriedByName(place.table))
      throw fault('not_a_bundle_file', { path: next.path })
    const hash = createHash('sha256')
    const pieces = (async function* () {
      for (let piece = await reader.read(); piece !== null; piece = await reader.read()) yield piece
    })()
    await to.take(file, place as Exclude<BundlePlace, { kind: 'manifest' }>, hashed(pieces, hash))
    // Every byte has passed, and there were as many as the manifest said (the archive checks the rest).
    if (hash.digest('hex') !== file.sha256) throw fault('file_changed', { path: next.path })
  }
  for (const path of listed.keys()) if (!seen.has(path)) throw fault('file_missing', { path })
  return manifest
}
