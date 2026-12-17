/**
 * What a host does with a bundle that was written to hurt it (TC-SEC-06).
 *
 * A bundle is a file anybody can write. The signature on its manifest says
 * that what arrived is what was signed — and nothing about who signed: a host
 * takes a bundle on the word of the account that brings it, and reads every
 * byte of it as untrusted. A name is matched whole before anything is written
 * under it; a size is a limit and never a buffer; a row is a row of the Space
 * being taken in and of no other; an account a row names is one the bundle
 * carries. What is refused is refused as it is read, with a `400` and a
 * reason, and leaves nothing behind: no file, no row, no content.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { actorOf } from '../../../src/account.js'
import { BUNDLE_MEDIA_TYPE, zstdOf } from '../../../src/host/migration/index.js'
import {
  CARRIED,
  ROW_REFERENCES,
  accountsNamed,
  holdsDocument,
} from '../../../src/host/migration/records.js'
import { bundleOf, fill, filesOf, linesOf, rowsOf } from './content.js'
import { HAS_POSTGRES, openMoveHost, recordOf, type MoveHost, type StoreKind } from './harness.js'
import {
  entriesOf,
  file,
  nobody,
  packed,
  resigned,
  tarOf,
  unzstd,
  zstd,
  type Entry,
} from './archives.js'

type Row = Record<string, unknown>

const KIB = 1024

/** The stores a Space moves between; PostgreSQL where one can be reached. */
const STORES: readonly StoreKind[] = HAS_POSTGRES ? ['sqlite', 'postgres'] : ['sqlite']

/** What each of the model's column kinds is on PostgreSQL, where the kinds are not SQLite's. */
const ON_POSTGRES: Record<string, string> = {
  text: 'text',
  integer: 'integer',
  boolean: 'boolean',
  time: 'timestamp with time zone',
  json: 'jsonb',
  binary: 'bytea',
}

/** The same on SQLite, where everything but a number and a blob is text. */
const ON_SQLITE: Record<string, string> = {
  text: 'TEXT',
  integer: 'INTEGER',
  boolean: 'INTEGER',
  time: 'TEXT',
  json: 'TEXT',
  binary: 'BLOB',
}

/** Every foreign key of one carried table: its column, and the column of the table it names. */
const foreignKeysOf = async (
  host: MoveHost,
  table: string,
): Promise<{ from: string; to: string; on: string }[]> => {
  if (host.storeKind === 'sqlite') {
    const found = await host.store.db.all(`PRAGMA foreign_key_list(${table})`)
    return found.map((row) => ({
      from: String(row['from']),
      to: String(row['table']),
      on: String(row['to']),
    }))
  }
  const schema = String((await host.store.db.get('select current_schema() as s'))!['s'])
  const found = await host.store.db.all(
    `select pg_get_constraintdef(c.oid) as said from pg_constraint c` +
      ` join pg_class t on t.oid = c.conrelid join pg_namespace n on n.oid = t.relnamespace` +
      ` where c.contype = 'f' and t.relname = ? and n.nspname = ?`,
    [table, schema],
  )
  return found.map(({ said }) => {
    const match = /FOREIGN KEY \((\w+)\) REFERENCES (\w+)\((\w+)\)/.exec(String(said))
    if (!match) throw new Error(`A foreign key PostgreSQL describes otherwise: ${String(said)}`)
    return { from: match[1]!, to: match[2]!, on: match[3]! }
  })
}

describe.each(STORES)('the tables a bundle writes back to, on %s', (store: StoreKind) => {
  it('have each column of the kind a bundle writes it back as', async () => {
    const host = await openMoveHost({ store })
    try {
      const schema =
        store === 'postgres'
          ? String((await host.store.db.get('select current_schema() as s'))!['s'])
          : ''
      const expected = store === 'postgres' ? ON_POSTGRES : ON_SQLITE
      for (const { table } of CARRIED) {
        const found = new Map<string, string>()
        const columns =
          store === 'postgres'
            ? await host.store.db.all(
                `select column_name, data_type from information_schema.columns` +
                  ` where table_schema = ? and table_name = ? order by ordinal_position`,
                [schema, table.name],
              )
            : await host.store.db.all(`PRAGMA table_info(${table.name})`)
        for (const column of columns)
          found.set(
            String(column['column_name'] ?? column['name']),
            String(column['data_type'] ?? column['type']),
          )
        for (const column of table.columns)
          expect(found.get(column.name), `${table.name}.${column.name}`).toBe(
            holdsDocument(column) ? expected['json'] : expected[column.type],
          )
        // A document is the one value the two stores keep differently: it is kept as a document on
        // PostgreSQL — and as a document there, exactly where its name says so, and nowhere else.
        for (const [name, type] of found) {
          const column = table.columns.find(({ name: own }) => own === name)
          if (store === 'postgres')
            expect(type === 'jsonb', `${table.name}.${name} is a document`).toBe(
              column ? holdsDocument(column) : false,
            )
          else if (column && holdsDocument(column))
            expect(type, `${table.name}.${name}`).toBe('TEXT')
        }
      }
    } finally {
      await host.close()
    }
  })

  it('have no foreign key that a row of a bundle is not held to', async () => {
    const host = await openMoveHost({ store })
    try {
      for (const carried of CARRIED) {
        const { table, scope, within } = carried
        // A row with nothing in it, for a column to be given a name and be asked for.
        const blank: Row = Object.fromEntries(table.columns.map(({ name }) => [name, null]))
        for (const key of await foreignKeysOf(host, table.name)) {
          const named = `${table.name}.${key.from} → ${key.to}.${key.on}`
          const heldBy =
            // The row is a row of the Space being taken in.
            scope === 'space' && key.from === 'space_id' && key.to === 'space_platform_configs'
              ? 'its Space'
              : // … or hangs on a row that is.
                scope !== 'space' && key.from === scope.on && key.to === scope.parent.name
                ? 'the row it hangs on'
                : // … or names a row of its own table, which is checked once every row is there.
                  within === key.from && key.to === table.name
                  ? 'the row it is inside'
                  : // … or a row of another table, which must be the Space's too.
                    ROW_REFERENCES[table.name]?.some(
                        ({ column, table: to, on }) =>
                          column === key.from && to === key.to && on === key.on,
                      )
                    ? 'the row it names'
                    : // … or an account, which must be one the bundle carries.
                      key.to === 'accounts' &&
                        accountsNamed(table, { ...blank, [key.from]: 'acc_asked_for' }).includes(
                          'acc_asked_for',
                        )
                      ? 'the accounts it names'
                      : undefined
          expect(heldBy, named).toBeDefined()
        }
      }
    } finally {
      await host.close()
    }
  })
})

/** Bytes that stand for far more than they weigh: a block that will not squeeze, said over and over, in frame after frame. */
const bomb = async (): Promise<Buffer> => {
  const block = Buffer.alloc(64 * KIB)
  let seed = 20261212
  for (let at = 0; at < block.length; at++) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    block[at] = seed % 256
  }
  const parts: Uint8Array[] = []
  for await (const piece of zstdOf(
    (async function* () {
      for (let at = 0; at < 1024; at++) yield block
    })(),
  ))
    parts.push(piece)
  // Thirty-two frames of 64 MiB: two gigabytes, in a few hundred kilobytes.
  return Buffer.concat(Array.from({ length: 32 }, () => Buffer.concat(parts)))
}

/** An answer as `{ status, body }`. */
interface Answer {
  readonly status: number
  readonly body: unknown
}

const errorOf = (answer: Answer): Row => recordOf(recordOf(answer.body)['error'])
const detailsOf = (answer: Answer): Row => recordOf(errorOf(answer)['details'])

/** The answer says the bundle was not one this host can read, and why. */
const refusedBundle = (answer: Answer, reason: string | RegExp, details: Row = {}): void => {
  expect([answer.status, errorOf(answer)['code']], JSON.stringify(answer.body)).toEqual([
    400,
    'space_migration_bundle_invalid',
  ])
  const said = String(detailsOf(answer)['reason'])
  expect(
    typeof reason === 'string' ? said === reason : reason.test(said),
    JSON.stringify(answer.body),
  ).toBe(true)
  expect(detailsOf(answer), JSON.stringify(answer.body)).toMatchObject(details)
}

/** A Space on a host, with another Space beside it that nobody's bundle may touch. */
describe('a bundle a host is given', () => {
  it('is refused as it is read, with a reason, and leaves nothing behind', async () => {
    const a = await openMoveHost({ domain: 'team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com' })
    try {
      const nick = await a.account('nick')
      const peer = await a.account('peer')
      const opened = await a.openSpace(nick, 'C Core Engineering Space')
      const { spaceId } = await fill(a, nick, peer, opened.space_id)
      const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, {
        token: await a.token(nick),
      })
      expect(exported.status).toBe(200)
      expect(exported.headers.get('content-type')).toBe(BUNDLE_MEDIA_TYPE)
      const whole = await bundleOf(exported)
      const files = await filesOf(whole.bytes)
      const order = entriesOf(await unzstd(whole.bytes)).map(({ name }) => name)
      expect(order[0]).toBe('manifest.json')
      const entries: Entry[] = order.map((name) => file(name, files.get(name)!))
      const manifest = recordOf(JSON.parse(files.get('manifest.json')!.toString('utf8')))
      const name = String(manifest['name'])
      const from = recordOf(manifest['from']) as unknown as {
        host_domain: string
        im_node_id: string
      }

      const mallory = await b.account('mallory')
      const token = await b.token(mallory)
      const who = await nobody()
      const headers = { 'content-type': BUNDLE_MEDIA_TYPE }

      /** Sends bytes as a bundle, from a stream that counts how much of them was taken before the host answered. */
      const give = async (bytes: Uint8Array): Promise<{ answer: Answer; taken: number }> => {
        let at = 0
        let taken = 0
        const stream = new ReadableStream<Uint8Array>({
          pull: (controller) => {
            if (at >= bytes.byteLength) return controller.close()
            const piece = bytes.subarray(at, Math.min(bytes.byteLength, at + 4096))
            at += piece.byteLength
            taken += piece.byteLength
            controller.enqueue(piece)
          },
        })
        const answer = await b.call('POST', '/platform/v1/spaces/imports', {
          token,
          body: stream,
          headers,
        })
        return { answer, taken }
      }
      /** Nothing of a refused bundle is anywhere: no file, no row, no content — and no file outside the stage either. */
      const nothingLeft = async (id: string): Promise<void> => {
        expect(await b.leftBehind()).toEqual([])
        expect(await b.store.repos.spaceConfigs.get(id)).toBeUndefined()
        expect(await b.store.repos.blobs.list(id)).toEqual([])
        expect((await b.call('GET', `/platform/v1/spaces/imports/${id}`, { token })).status).toBe(
          404,
        )
        for (const outside of ['../../etc/passwd', '../../Windows/win.ini', '../passwd'])
          expect(existsSync(path.resolve(b.moves, outside)), outside).toBe(false)
        expect(b.failures).toEqual([])
      }

      // An entry that would reach outside the bundle, beside a manifest that says nothing of it: refused at
      // its header, after every file that was listed was read — and its content was taken away again.
      for (const outside of [
        '../../etc/passwd',
        '..\\..\\Windows\\win.ini',
        '/etc/passwd',
        'blobs/../../etc/passwd',
        './manifest.json',
      ]) {
        const { answer } = await give(await zstd(tarOf([...entries, file(outside, 'pwned')])))
        refusedBundle(answer, 'file_unlisted', { path: outside })
        await nothingLeft(spaceId)
      }
      // An entry that says a file is somewhere other than where it appears to be, in the place of a file the
      // manifest lists.
      for (const [entry, reason] of [
        [
          { ...file('im_space_snapshot.json', ''), type: '2', link: '/etc/passwd' },
          'archive_link_or_directory',
        ],
        [
          { ...file('im_space_snapshot.json', ''), type: '1', link: 'manifest.json' },
          'archive_link_or_directory',
        ],
        [{ ...file('im_space_snapshot.json', ''), type: '5' }, 'archive_link_or_directory'],
        [
          {
            ...file('im_space_snapshot.json', files.get('im_space_snapshot.json')!),
            type: 'x',
            data: Buffer.from('25 path=/etc/passwd\n'),
          },
          'archive_link_or_directory',
        ],
        [
          {
            ...file('im_space_snapshot.json', ''),
            rawName: Buffer.from([0x69, 0x6d, 0x5f, 0x80, 0xfe, 0xff]),
          },
          'archive_not_plain',
        ],
      ] as const) {
        const { answer } = await give(
          await zstd(tarOf([entries[0]!, entry as Entry, ...entries.slice(2)])),
        )
        refusedBundle(answer, reason)
        await nothingLeft(spaceId)
      }
      // A file nobody listed, under a name a bundle may have and under one it may not.
      for (const extra of ['records/work_items.ndjson', 'records/webhook_endpoints.ndjson']) {
        const { answer } = await give(await zstd(tarOf([...entries, file(extra, '')])))
        refusedBundle(answer, extra.includes('webhook') ? 'file_unlisted' : 'file_twice', {
          path: extra,
        })
        await nothingLeft(spaceId)
      }
      // The manifest itself, listing a path that is not a file of any bundle — wherever the `..` is written.
      for (const listed of [
        '../../etc/passwd',
        'records/../manifest.json',
        `blobs/../${'0'.repeat(64)}`,
        'records/Secrets.ndjson',
      ]) {
        const changed = new Map(files)
        changed.set(listed, Buffer.alloc(0))
        const { answer } = await give(
          await packed(await resigned(who, spaceId, name, from, changed, [...order, listed]), [
            ...order,
            listed,
          ]),
        )
        refusedBundle(answer, 'not_a_file_list')
        await nothingLeft(spaceId)
      }
      // Cut short — in the middle of a file, and in the manifest itself.
      for (const cut of [whole.bytes.byteLength - 1, whole.bytes.byteLength - 3000, 700]) {
        const { answer } = await give(whole.bytes.subarray(0, cut))
        refusedBundle(answer, /^(archive_truncated|not_an_archive)$/)
        await nothingLeft(spaceId)
      }
      // Not an archive of any kind: a zip, a text, nothing — and a whole archive that was not squeezed.
      for (const not of [
        Buffer.from('PK\u0003\u0004 this is not a bundle'),
        Buffer.from('hello'),
        new Uint8Array(),
        await unzstd(whole.bytes),
      ]) {
        const { answer } = await give(not)
        refusedBundle(answer, 'not_an_archive')
        await nothingLeft(spaceId)
      }

      // Changed after it was signed: one word of the manifest, and one byte of a file.
      const said = JSON.parse(files.get('manifest.json')!.toString('utf8')) as Row
      const renamed = new Map(files)
      renamed.set(
        'manifest.json',
        Buffer.from(JSON.stringify({ ...said, name: 'Somebody else’s Space' })),
      )
      refusedBundle((await give(await packed(renamed, order))).answer, 'manifest_changed')
      const edited = new Map(files)
      const rows = Buffer.from(files.get('records/documents.ndjson')!)
      rows[0] = 0x20
      edited.set('records/documents.ndjson', rows)
      refusedBundle((await give(await packed(edited, order))).answer, 'file_changed', {
        path: 'records/documents.ndjson',
      })
      await nothingLeft(spaceId)
      // Signed with a key other than the one it names; with none named that is a public one; and not at all.
      const other = await nobody()
      const stranger = new Map(files)
      stranger.set(
        'manifest.json',
        Buffer.from(JSON.stringify({ ...said, signer: { kid: other.kid, key: other.key } })),
      )
      refusedBundle((await give(await packed(stranger, order))).answer, 'signature_refused')
      const unkeyed = new Map(files)
      unkeyed.set('manifest.json', Buffer.from(JSON.stringify({ ...said, signature: undefined })))
      refusedBundle((await give(await packed(unkeyed, order))).answer, 'not_signed')
      const private_ = new Map(files)
      private_.set(
        'manifest.json',
        Buffer.from(
          JSON.stringify({
            ...said,
            signer: { kid: other.kid, key: { ...other.key, d: 'nobody’s' } },
          }),
        ),
      )
      refusedBundle((await give(await packed(private_, order))).answer, 'not_signed')
      await nothingLeft(spaceId)

      // A bomb: two gigabytes in a few hundred kilobytes on the wire. The host stops at the first header of
      // it — which is no header — having taken a fraction of what was sent, and holds nothing.
      const compressed = await bomb()
      expect(compressed.byteLength).toBeLessThan(KIB * KIB)
      const { answer, taken } = await give(compressed)
      refusedBundle(
        answer,
        /^(manifest_not_first|archive_not_plain|archive_truncated|archive_trailing|not_an_archive)$/,
      )
      expect(taken).toBeLessThan(compressed.byteLength / 2)
      await nothingLeft(spaceId)

      // And the bundle as it was written is taken in — so that what refused each of the above was what was
      // wrong with it, and nothing else.
      const honest = await b.call('POST', '/platform/v1/spaces/imports', {
        token,
        body: new Blob([whole.bytes as unknown as BlobPart]).stream(),
        headers,
      })
      expect(honest.status, JSON.stringify(honest.body)).toBe(201)
      expect(
        (await b.call('DELETE', `/platform/v1/spaces/imports/${spaceId}`, { token })).status,
      ).toBe(204)
      await nothingLeft(spaceId)
    } finally {
      await a.close()
      await b.close()
    }
  })
})

/** A row of a bundle that is not the Space's, or is in somebody's name who is not of it. */
describe.each(STORES)('rows a bundle brings, to %s', (store: StoreKind) => {
  it('are rows of the Space being taken in, and of nobody else’s', async () => {
    const a = await openMoveHost({ domain: 'team-a.com' })
    const b = await openMoveHost({ store, domain: 'team-b.com' })
    try {
      const nick = await a.account('nick')
      const peer = await a.account('peer')
      const opened = await a.openSpace(nick, 'C Core Engineering Space')
      const filled = await fill(a, nick, peer, opened.space_id)
      const { spaceId } = filled
      const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, {
        token: await a.token(nick),
      })
      expect(exported.status).toBe(200)
      const whole = (await bundleOf(exported)).bytes
      const base = await filesOf(whole)
      const order = entriesOf(await unzstd(whole)).map(({ name }) => name)
      const manifest = recordOf(JSON.parse(base.get('manifest.json')!.toString('utf8')))

      // Another Space on the host, with a page and a work item in it: nothing a bundle says may reach it.
      const mallory = await b.account('mallory')
      const victim = await b.account('victim')
      const token = await b.token(mallory)
      const headers = { 'content-type': BUNDLE_MEDIA_TYPE }
      const theirs = await b.openSpace(victim, 'Somebody else’s Space')
      const other = theirs.space_id
      const page = await b.platform.modules.doc.docs.create(actorOf(victim), {
        space_id: other,
        title: 'Not yours',
        markdown: '# Not yours\n',
      })
      const item = await b.run(victim, `space:${other}`, 'space.project.create', {
        project_key: 'theirs',
        name: 'Theirs',
      })
      const theirsItem = await b.run(victim, String(item['uri']), 'work.create', {
        title: 'Also not yours',
      })
      const pageThere = `obj:doc:${other}:${page.doc_id}`
      const before = await rowsOf(b, other)
      const stateThere = await b.platform.modules.doc.docs.stateOf(page.doc_id)
      expect(before['documents']?.length).toBeGreaterThan(0)
      expect(before['work_items']?.length).toBeGreaterThan(0)

      const who = await nobody()
      const accounts = { [nick.account_id]: mallory.account_id }
      let givenUp = 0
      const rowsIn = (files: ReadonlyMap<string, Buffer>, table: string): Row[] =>
        linesOf(files.get(`records/${table}.ndjson`)).map((line) => JSON.parse(line) as Row)
      const write = (files: Map<string, Buffer>, table: string, rows: readonly Row[]): void => {
        files.set(
          `records/${table}.ndjson`,
          Buffer.from(rows.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8'),
        )
      }

      /**
       * Takes in the Space with one thing changed in its rows, and asks to put it in. It is refused, and
       * nothing was written: not to the Space being taken in, and not to the other one.
       */
      const attempt = async (
        change: (files: Map<string, Buffer>) => void,
        reason: string,
        details: Row,
      ): Promise<void> => {
        const changed = new Map(base)
        change(changed)
        const staged = await b.call('POST', '/platform/v1/spaces/imports', {
          token,
          body: new Blob([
            await packed(
              await resigned(
                who,
                spaceId,
                String(manifest['name']),
                recordOf(manifest['from']) as unknown as {
                  host_domain: string
                  im_node_id: string
                },
                changed,
                order,
              ),
              order,
            ),
          ]).stream(),
          headers,
        })
        expect(staged.status, JSON.stringify(staged.body)).toBe(201)
        const committed = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/commit`, {
          token,
          json: { accounts },
        })
        refusedBundle(committed, reason, details)
        // Nothing was written. What the audit trail keeps, it keeps: that a bundle was given up is one
        // thing that was done, and it is the only thing that was.
        for (const [table, rows] of Object.entries(await rowsOf(b, spaceId))) {
          if (table === 'audit_logs') {
            expect(rows.length, 'records of what was done').toBe(givenUp)
            for (const row of rows) expect(row).toContain('"action":"space.import.discard"')
          } else expect(rows, table).toEqual([])
        }
        givenUp += 1
        expect(await rowsOf(b, other)).toEqual(before)
        expect(await b.platform.modules.doc.docs.stateOf(page.doc_id)).toEqual(stateThere)
        expect(await b.host.rooms.hostedRoom(spaceId)).toBeUndefined()
        // What was refused is still only staged; given up, it is gone.
        expect(
          (await b.call('DELETE', `/platform/v1/spaces/imports/${spaceId}`, { token })).status,
        ).toBe(204)
        expect(await b.leftBehind()).toEqual([])
        expect(await b.store.repos.spaceConfigs.get(spaceId)).toBeUndefined()
        expect(await b.store.repos.blobs.list(spaceId)).toEqual([])
        expect(b.failures).toEqual([])
      }
      const first = (files: ReadonlyMap<string, Buffer>, table: string): Row =>
        rowsIn(files, table)[0]!
      const itemOf = (files: ReadonlyMap<string, Buffer>, inside: boolean): Row =>
        rowsIn(files, 'work_items').find((row) => (row['parent_item_id'] !== null) === inside)!

      // A row that says it is another Space's.
      await attempt(
        (files) => {
          const rows = rowsIn(files, 'documents')
          rows[0] = { ...rows[0]!, space_id: other }
          write(files, 'documents', rows)
        },
        'another_space',
        { table: 'documents', column: 'space_id' },
      )
      // A work item whose text is another Space's page: to edit the one would be to edit the other.
      await attempt(
        (files) => {
          write(files, 'work_items', [
            { ...itemOf(files, false), description_doc_id: page.doc_id },
            ...rowsIn(files, 'work_items').slice(1),
          ])
        },
        'another_space',
        { table: 'work_items', column: 'description_doc_id' },
      )
      // A page's state for another Space's page, past its last version.
      await attempt(
        (files) => {
          const last = rowsIn(files, 'doc_yjs_updates').find((row) => row['is_snapshot'] === 1)!
          write(files, 'doc_yjs_updates', [
            ...rowsIn(files, 'doc_yjs_updates'),
            { ...last, doc_id: page.doc_id, seq: 1_000_000 },
          ])
        },
        'another_space',
        { table: 'doc_yjs_updates', column: 'doc_id' },
      )
      // A grant on another Space's page, and a back-reference to it.
      await attempt(
        (files) => {
          write(files, 'object_grants', [
            ...rowsIn(files, 'object_grants'),
            {
              ...first(files, 'object_grants'),
              grant_id: 'grant_from_a_bundle',
              object_uri: pageThere,
              principal_type: 'account',
              principal_id: nick.account_id,
              permission: 'admin',
            },
          ])
        },
        'another_space',
        { table: 'object_grants', column: 'object_uri' },
      )
      await attempt(
        (files) => {
          write(files, 'object_links', [
            ...rowsIn(files, 'object_links'),
            {
              ...first(files, 'object_links'),
              link_id: 'link_from_a_bundle',
              target_uri: pageThere,
            },
          ])
        },
        'another_space',
        { table: 'object_links', column: 'target_uri' },
      )
      // A task inside another Space's work item.
      await attempt(
        (files) => {
          const child = itemOf(files, true)
          write(files, 'work_items', [
            ...rowsIn(files, 'work_items').filter((row) => row['item_id'] !== child['item_id']),
            { ...child, parent_item_id: String(theirsItem['item_id']) },
          ])
        },
        'another_space',
        { table: 'work_items', column: 'parent_item_id' },
      )
      // A page under the id of another Space's page: neither replaced nor borrowed.
      await attempt(
        (files) => {
          const rows = rowsIn(files, 'documents')
          rows[0] = { ...rows[0]!, doc_id: page.doc_id }
          write(files, 'documents', rows)
        },
        'row_refused',
        {},
      )
      // In somebody's name who never wrote here; and in the inbox of somebody who was told nothing.
      await attempt(
        (files) => {
          const rows = rowsIn(files, 'comments')
          rows[0] = { ...rows[0]!, author_id: victim.account_id }
          write(files, 'comments', rows)
        },
        'not_an_account',
        { table: 'comments', account_id: victim.account_id },
      )
      await attempt(
        (files) => {
          const rows = rowsIn(files, 'inbox_items')
          rows[0] = { ...rows[0]!, recipient_id: victim.account_id }
          write(files, 'inbox_items', rows)
        },
        'not_an_account',
        { table: 'inbox_items', account_id: victim.account_id },
      )
      await attempt(
        (files) => {
          const rows = rowsIn(files, 'inbox_items')
          rows[0] = { ...rows[0]!, object_uri: pageThere }
          write(files, 'inbox_items', rows)
        },
        'another_space',
        { table: 'inbox_items', column: 'object_uri' },
      )
      // A row of another schema than the table has now.
      await attempt(
        (files) => {
          const rows = rowsIn(files, 'documents')
          rows[0] = { ...rows[0]!, extra: 1 }
          write(files, 'documents', rows)
        },
        'not_this_schema',
        { table: 'documents' },
      )

      // The audit trail is written after `im-proto` was asked for the Space — and is checked before: a record
      // of it in somebody's name is refused with nothing asked.
      const trail = new Map(base)
      write(trail, 'audit_logs', [
        ...rowsIn(trail, 'audit_logs'),
        {
          ...first(trail, 'audit_logs'),
          audit_id: 'audit_from_a_bundle',
          actor_id: victim.account_id,
        },
      ])
      const staged = await b.call('POST', '/platform/v1/spaces/imports', {
        token,
        body: new Blob([
          await packed(
            await resigned(
              who,
              spaceId,
              String(manifest['name']),
              recordOf(manifest['from']) as unknown as { host_domain: string; im_node_id: string },
              trail,
              order,
            ),
            order,
          ),
        ]).stream(),
        headers,
      })
      expect(staged.status, JSON.stringify(staged.body)).toBe(201)
      const committed = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/commit`, {
        token,
        json: { accounts },
      })
      expect(committed.status, JSON.stringify(committed.body)).toBe(200)
      refusedBundle(
        await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/activate`, { token }),
        'not_an_account',
        { table: 'audit_logs', account_id: victim.account_id },
      )
      expect(await b.host.rooms.hostedRoom(spaceId)).toBeUndefined()
      expect(await rowsOf(b, other)).toEqual(before)
      expect(
        (await b.call('DELETE', `/platform/v1/spaces/imports/${spaceId}`, { token })).status,
      ).toBe(204)
      // Given up, everything of it is gone — except what the audit trail keeps, as it keeps everything:
      // that each bundle was given up, and that this one was put in. Not a row of the bundle is among them,
      // and nothing in the name of the account the bundle tried to use.
      const left = await rowsOf(b, spaceId)
      for (const [table, rows] of Object.entries(left)) {
        if (table !== 'audit_logs') {
          expect(rows, table).toEqual([])
          continue
        }
        expect(rows).toHaveLength(givenUp + 2)
        expect(rows.filter((row) => row.includes('"action":"space.import.commit"'))).toHaveLength(1)
        for (const row of rows)
          expect(
            row.includes('"action":"space.import.discard"') ||
              row.includes('"action":"space.import.commit"'),
            row,
          ).toBe(true)
        expect(JSON.stringify(rows)).not.toContain(victim.account_id)
      }
      expect(await b.leftBehind()).toEqual([])

      // And with nothing changed, the same bundle — signed by nobody's key, on the word of the account
      // that brings it — is taken in whole: it is the rows that were refused above, and not the bundle.
      const honest = await b.call('POST', '/platform/v1/spaces/imports', {
        token,
        body: new Blob([
          await packed(
            await resigned(
              who,
              spaceId,
              String(manifest['name']),
              recordOf(manifest['from']) as unknown as { host_domain: string; im_node_id: string },
              new Map(base),
              order,
            ),
            order,
          ),
        ]).stream(),
        headers,
      })
      expect(honest.status, JSON.stringify(honest.body)).toBe(201)
      const put = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/commit`, {
        token,
        json: { accounts },
      })
      expect(put.status, JSON.stringify(put.body)).toBe(200)
      const live = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/activate`, {
        token,
      })
      expect(live.status, JSON.stringify(live.body)).toBe(200)
      expect((await b.host.rooms.hostedRoom(spaceId))?.kind).toBe('space')
      expect(await rowsOf(b, other)).toEqual(before)
    } finally {
      await a.close()
      await b.close()
    }
  })
})

/** An account of a bundle, as anybody may write one. */
describe('an account a bundle carries', () => {
  it('is what this host would have written for the same account, or the bundle is not one', async () => {
    const a = await openMoveHost({ domain: 'team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com' })
    try {
      const nick = await a.account('nick')
      const { space_id: spaceId } = await a.openSpace(nick, 'A Space')
      const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, {
        token: await a.token(nick),
      })
      expect(exported.status, await exported.clone().text()).toBe(200)
      const whole = (await bundleOf(exported)).bytes
      const base = await filesOf(whole)
      const order = entriesOf(await unzstd(whole)).map(({ name }) => name)
      const manifest = recordOf(JSON.parse(base.get('manifest.json')!.toString('utf8')))
      const from = recordOf(manifest['from']) as unknown as {
        host_domain: string
        im_node_id: string
      }
      const mallory = await b.account('mallory')
      const token = await b.token(mallory)
      const who = await nobody()
      const account = JSON.parse(linesOf(base.get('accounts.ndjson'))[0]!) as Row

      for (const [change, reason] of [
        // A handle that is not a handle, and a domain that is not a domain.
        [{ handle: '<img src=x onerror=alert(1)>' }, 'not_an_account'],
        [{ handle: 'NICK' }, 'not_an_account'],
        [{ home_domain: 'team-b.com\n' }, 'not_an_account'],
        [{ home_domain: '' }, 'not_an_account'],
        // A name that is none, and a kind that is none.
        [{ display_name: '   ' }, 'not_an_account'],
        [{ kind: 'system' }, 'not_an_account'],
        // A field nobody may carry — whatever it is called.
        [{ refresh_token: 'ey…' }, 'not_an_account'],
        [{ devices: [] }, 'not_an_account'],
      ] as const) {
        const changed = new Map(base)
        changed.set(
          'accounts.ndjson',
          Buffer.from(`${JSON.stringify({ ...account, ...change })}\n`, 'utf8'),
        )
        const answer = await b.call('POST', '/platform/v1/spaces/imports', {
          token,
          body: new Blob([
            await packed(
              await resigned(who, spaceId, String(manifest['name']), from, changed, order),
              order,
            ),
          ]).stream(),
          headers: { 'content-type': BUNDLE_MEDIA_TYPE },
        })
        refusedBundle(answer, reason, { where: 'accounts[0]' })
        expect(await b.leftBehind()).toEqual([])
        expect(await b.store.repos.spaceConfigs.get(spaceId)).toBeUndefined()
      }
      // An avatar that is not a picture at a web address is not carried — and the account is.
      const pictured = new Map(base)
      pictured.set(
        'accounts.ndjson',
        Buffer.from(
          `${JSON.stringify({ ...account, avatar_url: 'javascript:alert(1)', display_name: 'Nick' })}\n`,
          'utf8',
        ),
      )
      const taken = await b.call('POST', '/platform/v1/spaces/imports', {
        token,
        body: new Blob([
          await packed(
            await resigned(who, spaceId, String(manifest['name']), from, pictured, order),
            order,
          ),
        ]).stream(),
        headers: { 'content-type': BUNDLE_MEDIA_TYPE },
      })
      expect(taken.status, JSON.stringify(taken.body)).toBe(201)
      const put = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/commit`, {
        token,
        json: { accounts: { [String(account['account_id'])]: mallory.account_id } },
      })
      expect(put.status, JSON.stringify(put.body)).toBe(200)
      expect(await b.store.repos.accounts.getAccount(String(account['account_id']))).toMatchObject({
        avatar_url: null,
        display_name: 'Nick',
        status: 'merged',
      })
      expect(
        (await b.call('DELETE', `/platform/v1/spaces/imports/${spaceId}`, { token })).status,
      ).toBe(204)
      expect(await b.leftBehind()).toEqual([])
    } finally {
      await a.close()
      await b.close()
    }
  })
})
