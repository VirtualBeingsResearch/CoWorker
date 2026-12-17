/**
 * What a bundle looks like from the outside, for tests that send ones no host
 * wrote: the archive taken apart and put back together, the compression taken
 * off and put back on, and a key that is nobody's.
 */
import { createHash } from 'node:crypto'
import * as jose from 'jose'
import { zstdFrom, zstdOf } from '../../../src/host/migration/index.js'

/** One entry of an archive, as its header and its bytes say. */
export interface Entry {
  readonly name: string
  /** `0` a file, `2` a symbolic link, `1` a hard link, `5` a directory, `x` and `g` extension headers, `L` and `K` GNU long names. */
  readonly type?: string
  readonly data?: Uint8Array
  /** What a link points at. */
  readonly link?: string
  /** Written into the `prefix` field, which joins the name with a `/`. */
  readonly prefix?: string
  /** A size written in the header other than the file's own. */
  readonly saidSize?: number
  readonly mtime?: number
  /** The name as bytes, for a name that is not text: a test writes what no name should be. */
  readonly rawName?: Uint8Array
}

const BLOCK = 512

const octal = (value: number, length: number): string =>
  `${value.toString(8).padStart(length - 1, '0')}\0`

/** The header of one entry, as an archive writer would write it — or as a hostile one would. */
const headerOf = (entry: Entry): Buffer => {
  const block = Buffer.alloc(BLOCK)
  const name =
    entry.rawName === undefined
      ? Buffer.from(entry.name, 'utf8')
      : Buffer.from(entry.rawName.buffer, entry.rawName.byteOffset, entry.rawName.byteLength)
  name.copy(block, 0, 0, Math.min(name.length, 100))
  block.write(octal(entry.mtime ?? 0, 8), 136)
  block.write(octal(entry.saidSize ?? entry.data?.byteLength ?? 0, 12), 124)
  block[156] = (entry.type ?? '0').charCodeAt(0)
  if (entry.link) Buffer.from(entry.link, 'utf8').copy(block, 157)
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  if (entry.prefix) Buffer.from(entry.prefix, 'utf8').copy(block, 345)
  block.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return block
}

/** An archive of entries, padded as archives are and ended as archives end. */
export const tarOf = (entries: readonly Entry[]): Buffer => {
  const parts: Buffer[] = []
  for (const entry of entries) {
    parts.push(headerOf(entry))
    const data = Buffer.from(entry.data ?? new Uint8Array())
    parts.push(data)
    const padding = (BLOCK - (data.length % BLOCK)) % BLOCK
    if (padding) parts.push(Buffer.alloc(padding))
  }
  parts.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(parts)
}

/** The entries of an archive, in the order they are written. Anything after the end is left out. */
export const entriesOf = (archive: Uint8Array): Entry[] => {
  const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength)
  const out: Entry[] = []
  for (let at = 0; at + BLOCK <= bytes.length;) {
    const block = bytes.subarray(at, at + BLOCK)
    if (block.every((byte) => byte === 0)) break
    const size = Number.parseInt(
      block.subarray(124, 136).toString('ascii').replace(/\0.*/s, '').trim(),
      8,
    )
    const end = (from: number, length: number): string => {
      const raw = block.subarray(from, from + length)
      const stop = raw.indexOf(0)
      return (stop === -1 ? raw : raw.subarray(0, stop)).toString('utf8')
    }
    const prefix = end(345, 155)
    out.push({
      name: prefix ? `${prefix}/${end(0, 100)}` : end(0, 100),
      type: String.fromCharCode(block[156]!),
      data: Buffer.from(bytes.subarray(at + BLOCK, at + BLOCK + size)),
      link: end(157, 100) || undefined,
    })
    at += BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK)
  }
  return out
}

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

/** Compresses bytes as a host compresses a bundle. */
export const zstd = async (bytes: Uint8Array): Promise<Buffer> => {
  const parts: Uint8Array[] = []
  for await (const piece of zstdOf(
    (async function* () {
      yield bytes
    })(),
  ))
    parts.push(piece)
  return Buffer.concat(parts)
}

/** Takes the compression off, as a host does as a bundle arrives. */
export const unzstd = async (bytes: Uint8Array): Promise<Buffer> => {
  const parts: Uint8Array[] = []
  for await (const piece of zstdFrom(
    (async function* () {
      yield bytes
    })(),
  ))
    parts.push(piece)
  return Buffer.concat(parts)
}

/** A key that is no host's, and signs with it as a host signs a manifest. */
export const nobody = async (): Promise<{
  kid: string
  key: jose.JWK
  sign: (fields: Record<string, unknown>) => Promise<string>
}> => {
  const pair = await jose.generateKeyPair('EdDSA', { extractable: true })
  const kid = `pkey_nobody_${Math.random().toString(36).slice(2, 10)}`
  return {
    kid,
    key: { ...(await jose.exportJWK(pair.publicKey)), kid, alg: 'EdDSA', use: 'sig' },
    sign: (fields) =>
      new jose.SignJWT(fields as jose.JWTPayload)
        .setProtectedHeader({ alg: 'EdDSA', kid })
        .sign(pair.privateKey),
  }
}

/** A manifest signed by `nobody`, saying of the files what is given. */
export const manifestBy = async (
  who: Awaited<ReturnType<typeof nobody>>,
  said: Partial<Record<string, unknown>> & { space_id: string },
  files: readonly { path: string; bytes: number; sha256: string }[],
): Promise<string> => {
  const fields = {
    format: 'cwspace',
    version: 1,
    name: 'A Space nobody has',
    from: { host_domain: 'nobody.test', im_node_id: 'im_0nobody00000' },
    exported_at: '2026-12-12T09:00:00.000Z',
    config: {
      slug: null,
      enabled_modules_json: '["doc","work","drive","im"]',
      max_agent_hop_depth: 4,
      created_at: '2026-12-12T09:00:00.000Z',
    },
    counts: {},
    not_carried: [
      { table: 'webhook_endpoints', reason: 'secret_sealed' },
      { table: 'webhook_deliveries', reason: 'ledger_of_the_source_host' },
    ],
    total_bytes: files.reduce((sum, { bytes }) => sum + bytes, 0),
    signer: { kid: who.kid, key: who.key },
    ...said,
    files,
  }
  return `${JSON.stringify({ ...fields, signature: await who.sign(fields) })}\n`
}

/** The entries of a bundle that says of itself it is whole, for a host to take apart. */
export const file = (name: string, data: Uint8Array | string): Entry => ({
  name,
  data: typeof data === 'string' ? Buffer.from(data, 'utf8') : data,
})

/** A bundle's files as a host sends them: an archive of plain files, in the order given, squeezed. */
export const packed = async (
  files: ReadonlyMap<string, Buffer>,
  order: readonly string[],
): Promise<Uint8Array<ArrayBuffer>> =>
  zstd(tarOf(order.map((name) => file(name, files.get(name)!)))) as unknown as Promise<
    Uint8Array<ArrayBuffer>
  >

/**
 * The manifest of a bundle written again — by a key that is nobody's, saying
 * of the files what they now are — for a test that changed a file and wants
 * the change to be the only thing wrong with the bundle. (A host believes of
 * a signature that what arrived is what was signed; whose it is, it is told
 * by the manifest itself.)
 */
export const resigned = async (
  who: Awaited<ReturnType<typeof nobody>>,
  spaceId: string,
  name: string,
  from: { host_domain: string; im_node_id: string },
  files: ReadonlyMap<string, Buffer>,
  order: readonly string[],
): Promise<Map<string, Buffer>> => {
  const listed = order
    .filter((path) => path !== 'manifest.json')
    .map((path) => ({ path, bytes: files.get(path)!.byteLength, sha256: sha256(files.get(path)!) }))
  const manifest = await manifestBy(who, { space_id: spaceId, name, from }, listed)
  return new Map([
    ...order
      .filter((path) => path !== 'manifest.json')
      .map((path) => [path, files.get(path)!] as [string, Buffer]),
    ['manifest.json', Buffer.from(manifest, 'utf8')],
  ])
}
