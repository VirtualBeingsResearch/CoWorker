/**
 * What a host refuses of a bundle, and how it refuses it (TC-SEC-06).
 *
 * A bundle is a file somebody brings. It is read as it arrives, and nothing
 * is written anywhere from a name in it: each name is matched whole against
 * the few a bundle may have, and what it matches says where the file goes. An
 * archive that says a file is somewhere other than where it appears to be — a
 * link, an extension header — is refused as it is read. Anything past a limit
 * is stopped where it is, and never read whole to find out.
 */
import { describe, expect, it } from 'vitest'
import {
  MIGRATION_LIMITS,
  TarReader,
  unpackBundle,
  zstdFrom,
  zstdOf,
  type BundlePlace,
  type MigrationLimits,
} from '../../../src/host/migration/index.js'
import {
  CARRIED,
  BundleFault,
  accountsNamed,
  holdsDocument,
  paramsOf,
} from '../../../src/host/migration/records.js'
import {
  DOC_COLLECTIONS,
  DOC_YJS_UPDATES,
  DOCUMENTS,
  OBJECT_GRANTS,
  WORK_ITEMS,
  type Table,
} from '../../../src/storage/index.js'
import {
  entriesOf,
  file,
  manifestBy,
  nobody,
  sha256,
  tarOf,
  unzstd,
  zstd,
  type Entry,
} from './archives.js'

const SPACE = '0a1b2c3d-0000-4000-8000-000000000001'
const BLOCK = 512
const KIB = 1024

/** A host's side of a bundle being read: where it put what. */
const sink = () => {
  const written = new Map<string, number>()
  return {
    written,
    to: {
      accept: async () => undefined,
      take: async (_file: unknown, place: BundlePlace, chunks: AsyncIterable<Uint8Array>) => {
        let size = 0
        for await (const chunk of chunks) size += chunk.byteLength
        written.set(JSON.stringify(place), size)
      },
    },
  }
}

/**
 * Reads an archive as a host would — compressed, and pulled in pieces — and
 * says why it was refused, or `taken` when it was not.
 */
const reasonOf = async (
  archive: Uint8Array,
  limits: MigrationLimits = MIGRATION_LIMITS,
): Promise<{ reason: string; written: Map<string, number>; taken: number }> => {
  const host = sink()
  const compressed = await zstd(archive)
  let taken = 0
  let reason = 'taken'
  try {
    await unpackBundle(
      (async function* () {
        for (let at = 0; at < compressed.length; at += 4096) {
          taken += Math.min(4096, compressed.length - at)
          yield compressed.subarray(at, at + 4096)
        }
      })(),
      limits,
      host.to,
    )
  } catch (error) {
    if (!(error instanceof Error)) throw error
    reason = (error as { reason?: string }).reason ?? String(error)
  }
  return { reason, written: host.written, taken }
}

const SNAPSHOT = JSON.stringify({
  space_id: SPACE,
  host_node_id: 'im_0nobody00000',
  name: 'A Space nobody has',
  description: null,
  members_visible: true,
  tags: [],
  accounts: [],
  others: [],
  children: [],
  settings: {
    allow_member_dm: true,
    read_receipts_enabled: false,
    post_policy: 'all',
    invite_policy: 'all_members',
    allow_comments: true,
    allow_multi_hop: false,
    slow_mode_seconds: 0,
    voice_speak_policy: 'all',
    max_attachment_bytes: 0,
  },
  room_state_version: 1,
})

const DOCUMENTS_FILE = { path: 'records/documents.ndjson', data: Buffer.from('{"a":1}\n') }
const DOCUMENTS_LISTED = {
  path: DOCUMENTS_FILE.path,
  bytes: DOCUMENTS_FILE.data.byteLength,
  sha256: sha256(DOCUMENTS_FILE.data),
}
const BASE_LISTED = [
  { path: 'im_space_snapshot.json', bytes: Buffer.byteLength(SNAPSHOT), sha256: sha256(SNAPSHOT) },
  { path: 'accounts.ndjson', bytes: 0, sha256: sha256('') },
]

/** A bundle that is whole, signed by nobody: the two files every bundle has, and whatever else is given. */
const bundleOf = async (more: { path: string; data: Uint8Array }[] = []) => {
  const who = await nobody()
  const files = [
    file('im_space_snapshot.json', SNAPSHOT),
    file('accounts.ndjson', ''),
    ...more.map(({ path, data }) => file(path, data)),
  ]
  const listed = files.map(({ name, data }) => ({
    path: name,
    bytes: data!.byteLength,
    sha256: sha256(data!),
  }))
  const manifest = await manifestBy(who, { space_id: SPACE }, listed)
  return { manifest, listed, entries: [file('manifest.json', manifest), ...files] }
}

describe('a bundle a host reads', () => {
  it('is taken as it is when every file is what the manifest says', async () => {
    const read = await reasonOf(tarOf((await bundleOf()).entries))
    expect(read.reason).toBe('taken')
    // The manifest is handed over and written by nobody; every other file was read whole.
    expect(read.written.get(JSON.stringify({ kind: 'snapshot' }))).toBe(Buffer.byteLength(SNAPSHOT))
    expect(read.written.get(JSON.stringify({ kind: 'accounts' }))).toBe(0)
    expect((await reasonOf(tarOf((await bundleOf([DOCUMENTS_FILE])).entries))).reason).toBe('taken')
  })

  it('refuses a name that would reach outside the bundle, wherever it is written', async () => {
    // In the archive, beside a manifest that says nothing of it: refused at its header, before a byte is read.
    const { entries } = await bundleOf()
    for (const name of [
      '../../etc/passwd',
      '/etc/passwd',
      'records/../../etc/passwd.ndjson',
      'blobs/../../etc/passwd',
      'records/./documents.ndjson',
      'records//documents.ndjson',
      '..\\..\\windows\\win.ini',
      'C:/Windows/win.ini',
      'manifest.json/../x',
      './manifest.json',
    ]) {
      const read = await reasonOf(tarOf([...entries, file(name, 'pwned')]))
      expect([read.reason, read.written.size], name).toEqual(['file_unlisted', 2])
    }
    // And in the manifest itself, which is read before anything else is: its list is a list of a bundle's
    // files, or it is nothing.
    const who = await nobody()
    for (const path of [
      '../../etc/passwd',
      'records/../../x.ndjson',
      `blobs/../${'0'.repeat(64)}`,
      'records/Secrets.ndjson',
      'records/../manifest.json',
      'manifest.json',
      '',
    ]) {
      const manifest = await manifestBy(who, { space_id: SPACE }, [
        { path, bytes: 0, sha256: '0'.repeat(64) },
      ])
      expect((await reasonOf(tarOf([file('manifest.json', manifest)]))).reason, path).toBe(
        'not_a_file_list',
      )
    }
  })

  it('refuses an entry that says a file is somewhere other than where it appears to be', async () => {
    const who = await nobody()
    const said = await manifestBy(who, { space_id: SPACE }, [...BASE_LISTED, DOCUMENTS_LISTED])
    // Each takes the place of a file the manifest lists, and is called by its name.
    const at = (entry: Omit<Entry, 'name'> & { name?: string }): Entry => ({
      ...entry,
      name: entry.name ?? DOCUMENTS_FILE.path,
    })
    const hostile: [Entry, string][] = [
      // Links: to a file outside the bundle, and to one inside it.
      [at({ type: '2', link: '/etc/passwd' }), 'archive_link_or_directory'],
      [at({ type: '1', link: 'manifest.json' }), 'archive_link_or_directory'],
      // A directory, and the headers that say where a file "really" is.
      [at({ type: '5', data: new Uint8Array() }), 'archive_link_or_directory'],
      [at({ type: 'x', data: Buffer.from('25 path=/etc/passwd\n') }), 'archive_link_or_directory'],
      [at({ type: 'g', data: Buffer.from('25 path=/etc/passwd\n') }), 'archive_link_or_directory'],
      [at({ type: 'L', data: Buffer.from('/etc/passwd\0') }), 'archive_link_or_directory'],
      [at({ type: 'K', data: Buffer.from('/etc/passwd\0') }), 'archive_link_or_directory'],
      // A regular file that carries a link name all the same.
      [
        at({ type: '0', link: '/etc/passwd', data: DOCUMENTS_FILE.data }),
        'archive_link_or_directory',
      ],
      // A name split over the prefix field: joined, it reads `../../../etc/documents.ndjson`.
      [
        at({
          type: '0',
          prefix: '../../../etc',
          name: 'documents.ndjson',
          data: DOCUMENTS_FILE.data,
        }),
        'file_unlisted',
      ],
      // A name that is not text at all.
      [
        at({
          type: '0',
          rawName: Buffer.from([0x72, 0x65, 0x63, 0x80, 0xfe, 0xff]),
          data: DOCUMENTS_FILE.data,
        }),
        'archive_not_plain',
      ],
      // A name that is no name.
      [
        at({ type: '0', rawName: new Uint8Array(), data: DOCUMENTS_FILE.data }),
        'archive_not_plain',
      ],
    ]
    for (const [entry, reason] of hostile) {
      const read = await reasonOf(tarOf([file('manifest.json', said), entry]))
      expect(read.reason, `${entry.type} ${entry.name}`).toBe(reason)
      expect(read.written.size, `${entry.type} wrote something`).toBe(0)
    }
    // A header whose checksum is not the checksum of that header, and one that says it is no format of
    // ours — in any file's header, and refused at that header: what was read before it was read, and
    // nothing after it.
    const files = [
      file('manifest.json', said),
      file('im_space_snapshot.json', SNAPSHOT),
      file('accounts.ndjson', ''),
      file(DOCUMENTS_FILE.path, DOCUMENTS_FILE.data),
    ]
    const whole = tarOf(files)
    expect((await reasonOf(whole)).reason).toBe('taken')
    // Where each file's header is: after the header and the padded bytes of every file before it.
    const headerAt = (nth: number): number => {
      let at = 0
      for (const entry of files.slice(0, nth))
        at += BLOCK + Math.ceil(entry.data!.byteLength / BLOCK) * BLOCK
      return at
    }
    const spoiled = (nth: number, write: (header: Buffer) => void): Uint8Array => {
      const at = headerAt(nth)
      const header = Buffer.from(whole.subarray(at, at + BLOCK))
      // Written after the checksum was, so that the header no longer says of itself what it is.
      write(header)
      return Buffer.concat([whole.subarray(0, at), header, whole.subarray(at + BLOCK)])
    }
    for (const nth of [1, 2, 3]) {
      const name = files[nth]!.name
      expect(
        (await reasonOf(spoiled(nth, (header) => header.write('777777\0 ', 148, 'ascii')))).reason,
        `checksum of ${name}`,
      ).toBe('archive_not_plain')
      expect(
        (await reasonOf(spoiled(nth, (header) => header.write('nottar', 257, 'ascii')))).reason,
        `format of ${name}`,
      ).toBe('archive_not_plain')
    }
    expect(
      (await reasonOf(spoiled(1, (header) => header.write('nottar', 257, 'ascii')))).written.size,
    ).toBe(0)
  })

  it('stops a bundle past its limits as it arrives, before it is held', async () => {
    const small: MigrationLimits = {
      ...MIGRATION_LIMITS,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 1024 * 1024,
    }
    // Said in the manifest: refused before a byte of the bundle is read.
    const said = await bundleOf([
      { path: DOCUMENTS_FILE.path, data: Buffer.alloc(8 * 1024 * 1024, 7) },
    ])
    const refused = await reasonOf(tarOf(said.entries), small)
    expect([refused.reason, refused.written.size]).toEqual(['too_large', 0])
    // Not said in the manifest: a header says more than the manifest did, and is stopped at the header.
    const { entries } = await bundleOf()
    const bigger = entries.map((entry) =>
      entry.name === 'manifest.json' ? entry : { ...entry, saidSize: 512 * 1024 * 1024 },
    )
    const atHeader = await reasonOf(tarOf(bigger), small)
    expect([atHeader.reason, atHeader.written.size]).toEqual(['size_mismatch', 0])
    // A manifest that is past what a host reads of one.
    const inflated = entries.map((entry) =>
      entry.name === 'manifest.json'
        ? file('manifest.json', Buffer.concat([entry.data!, Buffer.alloc(9 * 1024 * 1024, 32)]))
        : entry,
    )
    expect((await reasonOf(tarOf(inflated))).reason).toBe('too_large')
  })

  it('is not fooled by bytes that stand for far more than was sent: it stops, and takes no more', async () => {
    // A block of bytes that cannot be squeezed, said a thousand times over in one zstd frame; and that
    // frame thirty-two times over, as zstd reads one frame after another. It comes to 2 GiB.
    const block = Buffer.alloc(64 * KIB)
    let seed = 20261212
    for (let at = 0; at < block.length; at++) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      block[at] = seed % 256
    }
    const squeeze = async (times: number): Promise<Buffer> => {
      const parts: Uint8Array[] = []
      for await (const piece of zstdOf(
        (async function* () {
          for (let at = 0; at < times; at++) yield block
        })(),
      ))
        parts.push(piece)
      return Buffer.concat(parts)
    }
    const frame = await squeeze(1024)
    const compressed = Buffer.concat(Array.from({ length: 32 }, () => frame))
    // A megabyte on the wire at most, for two gigabytes; and two frames are read as the two they are.
    expect(compressed.byteLength).toBeLessThan(KIB * KIB)
    const small = await squeeze(8)
    expect((await unzstd(Buffer.concat([small, small]))).byteLength).toBe(16 * 64 * KIB)
    const pieces = async function* (): AsyncGenerator<Uint8Array> {
      for (let at = 0; at < compressed.length; at += 4096)
        yield compressed.subarray(at, Math.min(compressed.length, at + 4096))
    }

    let taken = 0
    let reason = 'taken'
    const host = sink()
    try {
      await unpackBundle(
        (async function* () {
          for await (const piece of pieces()) {
            taken += piece.byteLength
            yield piece
          }
        })(),
        MIGRATION_LIMITS,
        host.to,
      )
    } catch (error) {
      if (!(error instanceof Error)) throw error
      reason = (error as { reason?: string }).reason ?? String(error)
    }
    // What came out of it was no archive with a manifest in it; the reader said so and let go.
    expect([
      'manifest_not_first',
      'archive_not_plain',
      'archive_truncated',
      'archive_trailing',
    ]).toContain(reason)
    // It took what it needed to find that out, and not the rest of what was sent; and it wrote nothing.
    expect(host.written.size).toBe(0)
    expect(taken, 'compressed bytes taken').toBeLessThan(compressed.byteLength / 2)
    // And of what was sent it stood for one header's worth, and not two gigabytes.
    let stood = 0
    const reader = new TarReader(
      (async function* () {
        for await (const piece of zstdFrom(pieces())) {
          stood += piece.byteLength
          yield piece
        }
      })(),
    )
    await expect(reader.next()).rejects.toMatchObject({ reason })
    expect(stood, 'bytes stood for').toBeLessThan(KIB * KIB)
  })

  it('refuses an archive that was cut, padded with something else, or that is not an archive', async () => {
    const whole = tarOf((await bundleOf([DOCUMENTS_FILE])).entries)
    expect((await reasonOf(whole)).reason).toBe('taken')
    for (const cut of [whole.length - 1, whole.length - 1024, whole.length - 2048, 1024, 511])
      expect(
        ['archive_truncated', 'archive_trailing'],
        `cut at ${cut} of ${whole.length}`,
      ).toContain((await reasonOf(whole.subarray(0, cut))).reason)
    // Bytes after the end of the archive that are neither empty nor padding.
    expect((await reasonOf(Buffer.concat([whole, Buffer.alloc(40 * 1024, 1)]))).reason).toBe(
      'archive_trailing',
    )
    // Not zstd at all: a zip file, a tar file, and nothing.
    for (const notArchive of [Buffer.from('PK\u0003\u0004 not a bundle'), whole, new Uint8Array()])
      await expect(
        unpackBundle(
          (async function* () {
            yield notArchive
          })(),
          MIGRATION_LIMITS,
          { accept: async () => undefined, take: async () => undefined },
        ),
      ).rejects.toMatchObject({ reason: 'not_an_archive' })
  })

  it('refuses a manifest that was changed after it was signed, or signed by another key', async () => {
    const { manifest, entries } = await bundleOf()
    const said = JSON.parse(manifest) as Record<string, unknown>
    const withManifest = (changed: unknown) =>
      tarOf(
        entries.map((entry) =>
          entry.name === 'manifest.json' ? file('manifest.json', JSON.stringify(changed)) : entry,
        ),
      )
    // One word of it, after the signature was made.
    expect((await reasonOf(withManifest({ ...said, name: 'Somebody else’s Space' }))).reason).toBe(
      'manifest_changed',
    )
    expect(
      (await reasonOf(withManifest({ ...said, space_id: '0a1b2c3d-0000-4000-8000-000000000002' })))
        .reason,
    ).toBe('manifest_changed')
    // A file added to the list, under the signature of the list without it.
    // (Said to weigh nothing, so that the total is still the total: only the signature knows it was added.)
    const added = { path: `blobs/${'a'.repeat(64)}`, bytes: 0, sha256: sha256('') }
    expect(
      (await reasonOf(withManifest({ ...said, files: [...(said['files'] as unknown[]), added] })))
        .reason,
    ).toBe('manifest_changed')
    // Signed with another key than the one the manifest names; and not signed at all.
    const other = await nobody()
    expect(
      (await reasonOf(withManifest({ ...said, signature: await other.sign(said) }))).reason,
    ).toBe('signature_refused')
    for (const signature of ['', 'not.a.token'])
      expect((await reasonOf(withManifest({ ...said, signature }))).reason).toBe(
        'signature_refused',
      )
    expect((await reasonOf(withManifest({ ...said, signature: 'x'.repeat(20_000) }))).reason).toBe(
      'not_signed',
    )
    // A signer that is not a public Ed25519 key: one with its private half in it, another kind, or too short.
    for (const key of [
      { kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(43), d: 'B'.repeat(43) },
      { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'B'.repeat(43) },
      { kty: 'OKP', crv: 'Ed25519', x: 'too short' },
      'not a key',
    ])
      expect(
        (await reasonOf(withManifest({ ...said, signer: { kid: other.kid, key } }))).reason,
      ).toBe('not_signed')
    // Not a manifest: something else, nothing, and a document with no end. A document that is no
    // manifest says nothing of who signed it; and one that is signed says it is no bundle of ours.
    for (const [notManifest, reason] of [
      ['', 'not_a_manifest'],
      ['[]', 'not_a_manifest'],
      ['null', 'not_a_manifest'],
      ['{"format":"cwspace",', 'not_a_manifest'],
      ['{}', 'not_signed'],
      ['{"signature":5}', 'not_signed'],
      ['{"signature":"a.b.c"}', 'not_a_bundle'],
      ['{"signature":"a.b.c","format":"cwspace","version":2}', 'another_version'],
    ] as const)
      expect(
        (await reasonOf(tarOf([file('manifest.json', notManifest), ...entries.slice(1)]))).reason,
        notManifest,
      ).toBe(reason)
  })

  it('refuses a file that is not what the manifest said, and one nobody listed', async () => {
    const { entries } = await bundleOf([DOCUMENTS_FILE])
    const others = entries.filter(({ name }) => name !== DOCUMENTS_FILE.path)
    // Changed after the manifest was signed: caught as its last byte arrives.
    expect(
      (await reasonOf(tarOf([...others, file(DOCUMENTS_FILE.path, '{"a":2}\n')]))).reason,
    ).toBe('file_changed')
    // Longer than was said, and shorter.
    expect(
      (await reasonOf(tarOf([...others, file(DOCUMENTS_FILE.path, '{"a":1}\n{"b":2}\n')]))).reason,
    ).toBe('size_mismatch')
    expect((await reasonOf(tarOf([...others, file(DOCUMENTS_FILE.path, '{"a":1}')]))).reason).toBe(
      'size_mismatch',
    )
    // Twice.
    expect(
      (await reasonOf(tarOf([...entries, file(DOCUMENTS_FILE.path, DOCUMENTS_FILE.data)]))).reason,
    ).toBe('file_twice')
    // Not listed at all: under a name a bundle may have, and under one it may not.
    expect(
      (await reasonOf(tarOf([...entries, file('records/work_items.ndjson', '')]))).reason,
    ).toBe('file_unlisted')
    expect(
      (await reasonOf(tarOf([...entries, file('records/webhook_endpoints.ndjson', '')]))).reason,
    ).toBe('file_unlisted')
    // Listed, and not there.
    expect((await reasonOf(tarOf(others))).reason).toBe('file_missing')
    // The manifest not first, and no manifest at all.
    expect((await reasonOf(tarOf([...entries.slice(1), entries[0]!]))).reason).toBe(
      'manifest_not_first',
    )
    expect((await reasonOf(tarOf(entries.slice(1)))).reason).toBe('manifest_not_first')
  })

  it("reads back what it wrote, so that a test's hostile archives are the archives it means", async () => {
    const { entries } = await bundleOf([DOCUMENTS_FILE])
    const archive = tarOf(entries)
    const read = entriesOf(archive)
    expect(read.map(({ name, type }) => [name, type])).toEqual([
      ['manifest.json', '0'],
      ['im_space_snapshot.json', '0'],
      ['accounts.ndjson', '0'],
      [DOCUMENTS_FILE.path, '0'],
    ])
    expect(Buffer.from(read[3]!.data!).equals(DOCUMENTS_FILE.data)).toBe(true)
    // The compression a host takes off is the compression a host puts on.
    expect((await unzstd(await zstd(archive))).equals(archive)).toBe(true)
  })
})

describe('a row of a bundle', () => {
  /** A row with a value of every column's kind, as a bundle writes it. */
  const blank = (table: Table): Record<string, unknown> =>
    Object.fromEntries(
      table.columns.map((column) => [
        column.name,
        holdsDocument(column)
          ? '{}'
          : column.type === 'text'
            ? 'x'
            : column.type === 'integer'
              ? 1
              : column.type === 'boolean'
                ? 1
                : column.type === 'time'
                  ? '2026-12-12T09:00:00.000Z'
                  : null,
      ]),
    )

  it('is written back as the parameters of an insert, each of its column’s kind', () => {
    // Every table that moves has a row that is written back, with a parameter for each of its columns.
    for (const { table } of CARRIED)
      expect(paramsOf(table, blank(table)), table.name).toHaveLength(table.columns.length)
    // Bytes go back as the bytes they were, in the place of their column.
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255])
    const row = blank(DOC_YJS_UPDATES)
    row['payload'] = { $bytes: Buffer.from(bytes).toString('base64') }
    const at = DOC_YJS_UPDATES.columns.findIndex(({ name }) => name === 'payload')
    expect((paramsOf(DOC_YJS_UPDATES, row) as unknown[])[at]).toEqual(bytes)
  })

  it('reads a document row written before the schema version column as schema 1', () => {
    const old = blank(DOCUMENTS)
    delete old['schema_version']
    const params = paramsOf(DOCUMENTS, old) as unknown[]
    const at = DOCUMENTS.columns.findIndex(({ name }) => name === 'schema_version')
    expect(params[at]).toBe(1)
  })

  it('is refused whole when it is not of the table’s schema, or a value is of another kind', () => {
    const wrong: [string, unknown][] = [
      ['doc_id', 5],
      ['doc_id', {}],
      ['version', 'one'],
      ['version', 1.5],
      ['version', Number.MAX_SAFE_INTEGER + 2],
      ['archived_at', 'yesterday'],
      ['created_at', 1765520400000],
      ['title', { a: 1 }],
      ['space_id', undefined],
    ]
    for (const [column, value] of wrong) {
      const row = blank(DOCUMENTS)
      row[column] = value
      expect(() => paramsOf(DOCUMENTS, row), `${column}: ${JSON.stringify(value)}`).toThrow(
        BundleFault,
      )
    }
    // A column the table has not, and one fewer than it has.
    expect(() => paramsOf(DOCUMENTS, { ...blank(DOCUMENTS), extra: 1 })).toThrow('not_this_schema')
    const fewer = blank(DOCUMENTS)
    delete fewer['title']
    expect(() => paramsOf(DOCUMENTS, fewer)).toThrow('not_this_schema')
    expect(() => paramsOf(DOCUMENTS, [blank(DOCUMENTS)])).toThrow('not_a_row')
    // A flag is `0` or `1`, and nothing else — not the boolean a careless writer would send.
    for (const value of ['yes', 2, true, null])
      expect(() =>
        paramsOf(DOC_YJS_UPDATES, { ...blank(DOC_YJS_UPDATES), is_snapshot: value }),
      ).toThrow('not_a_flag')
  })

  it('says which accounts a row names, and nothing else it names', () => {
    const item: Record<string, unknown> = { ...blank(WORK_ITEMS), reporter_id: 'acc_reporter' }
    expect(accountsNamed(WORK_ITEMS, item)).toEqual(['acc_reporter'])
    item['assignee_ids_json'] = '["acc_a","acc_b"]'
    expect(accountsNamed(WORK_ITEMS, item)).toEqual(['acc_reporter', 'acc_a', 'acc_b'])
    // A grant's principal is an account only when it says so; the rest of the time it is a Tag, or a link's token.
    const grant: Record<string, unknown> = { ...blank(OBJECT_GRANTS), created_by: null }
    grant['principal_id'] = 'tag_frontend'
    expect(accountsNamed(OBJECT_GRANTS, grant)).toEqual([])
    grant['principal_type'] = 'account'
    expect(accountsNamed(OBJECT_GRANTS, grant)).toEqual(['tag_frontend'])
    // A Tag a work item has, and a cycle it is in, are not accounts whatever they are called.
    item['tag_ids_json'] = '["tag_frontend"]'
    item['cycle_id'] = 'cyc_1'
    expect(accountsNamed(WORK_ITEMS, item)).toEqual(['acc_reporter', 'acc_a', 'acc_b'])
  })

  it("refuses a document that isn't one, and bytes under any other spelling", () => {
    // A collection's rule for Tags is a document that the model types as text: it is read as one all the same.
    const collections = blank(DOC_COLLECTIONS)
    const column = DOC_COLLECTIONS.columns.find(({ name }) => name === 'tag_permissions_json')!
    expect(column.type).toBe('text')
    expect(() => paramsOf(DOC_COLLECTIONS, { ...collections, [column.name]: '[not json' })).toThrow(
      'not_a_document',
    )
    for (const value of [5, { a: 1 }, ['a'], true])
      expect(() => paramsOf(DOC_COLLECTIONS, { ...collections, [column.name]: value })).toThrow(
        'not_a_text',
      )
    const updates = blank(DOC_YJS_UPDATES)
    for (const value of [
      'bytes',
      { $bytes: 'not base64!' },
      { $bytes: 'QQ', other: 1 },
      { bytes: 'QQ==' },
      ['QQ=='],
      7,
    ])
      expect(() => paramsOf(DOC_YJS_UPDATES, { ...updates, payload: value })).toThrow('not_bytes')
    expect(() =>
      paramsOf(DOC_YJS_UPDATES, { ...updates, payload: { $bytes: 'AA==' } }),
    ).not.toThrow()
  })
})
