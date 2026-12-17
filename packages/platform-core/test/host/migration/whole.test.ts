/**
 * A Space moves whole: everything of it that a bundle carries is on the other
 * host afterwards, byte for byte where it is bytes and row for row where it is
 * rows, whatever either host keeps its store in (TC-HOST-05).
 */
import { createHash } from 'node:crypto'
import * as Y from 'yjs'
import { describe, expect, it } from 'vitest'
import { actorOf, type AccountRecord } from '../../../src/account.js'
import { BUNDLE_MEDIA_TYPE } from '../../../src/host/migration/index.js'
import { FILE, bundleOf, fill, filesOf, linesOf, rowsOf, vectorOf } from './content.js'
import {
  HAS_POSTGRES,
  openMoveHost,
  recordOf,
  refusalOf,
  type MoveHost,
  type StoreKind,
} from './harness.js'

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const listOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(recordOf) : []

const word = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('not a string')
  return value
}

/** The document of a host, as text: two hosts with the same text have the same page. */
const textOf = async (host: MoveHost, docId: string): Promise<string> => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, await host.platform.modules.doc.docs.stateOf(docId))
  return JSON.stringify(doc.store.clients)
}

/** The answer a route gives when it is what was asked; otherwise the answer itself, to be read. */
const answered = (
  answer: { status: number; body: unknown },
  status: number,
  what: string,
): void => {
  if (answer.status !== status)
    throw new Error(`${what}: ${answer.status} ${JSON.stringify(answer.body)}`)
  expect(answer.status).toBe(status)
}

/** Moves a filled Space from a host on one store to a host on another, and checks that it arrived whole. */
const moved = async (from: StoreKind, to: StoreKind): Promise<void> => {
  const a = await openMoveHost({
    store: from,
    domain: 'team-a.com',
    publicUrl: 'https://team-a.com',
  })
  const b = await openMoveHost({ store: to, domain: 'team-b.com', publicUrl: 'https://team-b.com' })
  try {
    const nick = await a.account('nick')
    const peer = await a.account('peer')
    const opened = await a.openSpace(nick, 'C Core Engineering Space')
    const filled = await fill(a, nick, peer, opened.space_id)
    const { spaceId } = filled
    const token = await a.token(nick)
    const space = `space:${spaceId}`

    // ---- What is there before -------------------------------------------------------------------
    const before = await rowsOf(a, spaceId)
    const filledTables = [
      'documents',
      'doc_yjs_updates',
      'projects',
      'work_items',
      'threads',
      'comments',
      'work_runs',
      'work_run_steps',
      'drive_nodes',
      'drive_node_versions',
      'external_links',
      'object_grants',
      'object_links',
      'inbox_items',
      'audit_logs',
      'blobs',
      'blob_refs',
    ]
    for (const table of filledTables) expect(before[table]?.length, table).toBeGreaterThan(0)

    // ---- Leaving --------------------------------------------------------------------------------
    const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
    expect(exported.status).toBe(200)
    expect(exported.headers.get('content-type')).toBe(BUNDLE_MEDIA_TYPE)
    const first = await bundleOf(exported)
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/)
    const files = await filesOf(first.bytes)
    const manifest = recordOf(JSON.parse(files.get('manifest.json')!.toString('utf8')))
    expect(manifest).toMatchObject({
      format: 'cwspace',
      version: 1,
      space_id: spaceId,
      name: 'C Core Engineering Space',
      from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
      not_carried: [
        { table: 'webhook_endpoints', reason: 'secret_sealed' },
        { table: 'webhook_deliveries', reason: 'ledger_of_the_source_host' },
      ],
    })
    // The manifest says of every table what the Space has in it.
    for (const [table, rows] of Object.entries(before))
      expect(recordOf(manifest['counts'])[table], table).toBe(rows.length)
    expect(recordOf(manifest['counts'])['blobs']).toBe(2)
    // A file is carried by the hash of its bytes, and the bytes are the bytes.
    expect(files.get(`blobs/${filled.fileSha256}`)?.equals(FILE)).toBe(true)
    expect(sha256(files.get(`blobs/${filled.fileSha256}`)!)).toBe(filled.fileSha256)
    // The Space as `im-proto` keeps it: its Tag, who holds it, the chat the Tag opens.
    const snapshot = recordOf(JSON.parse(files.get('im_space_snapshot.json')!.toString('utf8')))
    expect(snapshot).toMatchObject({
      space_id: spaceId,
      name: 'C Core Engineering Space',
      description: '核心研发团队的空间',
      tags: [{ tag_id: 'frontend', name: '前端', color: '#3366FF' }],
      children: [
        {
          room_id: 'design',
          host_node_id: a.host.node_id,
          kind: 'group',
          name: '设计评审',
          access_tags: ['frontend'],
          tag_match_mode: 'any',
        },
      ],
    })
    expect(listOf(snapshot['accounts'])).toEqual([
      { account_id: nick.account_id, role: 'owner', tag_ids: [] },
      { account_id: peer.account_id, role: 'admin', tag_ids: ['frontend'] },
    ])
    // Accounts travel as anybody may read them — and with nothing anybody could sign in with.
    const accounts = linesOf(files.get('accounts.ndjson')).map((line) => recordOf(JSON.parse(line)))
    expect(accounts.map(({ account_id }) => account_id).sort()).toEqual(
      [nick.account_id, peer.account_id].sort(),
    )
    for (const account of accounts)
      expect(Object.keys(account).sort()).toEqual(
        [
          'account_id',
          'avatar_url',
          'created_at',
          'display_name',
          'handle',
          'home_domain',
          'kind',
          'merged_into_id',
          'status',
          'updated_at',
        ].sort(),
      )

    // ---- Arriving -------------------------------------------------------------------------------
    const there = await b.account('nick')
    const tokenB = await b.token(there)
    const staged = await b.call('POST', '/platform/v1/spaces/imports', {
      token: tokenB,
      body: new Blob([first.bytes as unknown as BlobPart]).stream(),
    })
    answered(staged, 201, 'the bundle was not taken in')
    expect(staged.body).toMatchObject({
      space_id: spaceId,
      stage: 'staged',
      name: 'C Core Engineering Space',
      from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
      bundle_sha256: first.sha256,
    })
    // The owner of the bundle is offered the account of this host with the same handle; nobody else is.
    const offered = listOf(recordOf(staged.body)['accounts'])
    expect(offered).toHaveLength(2)
    expect(offered.find(({ account_id }) => account_id === nick.account_id)).toMatchObject({
      handle: 'nick',
      role: 'owner',
      matches: [
        { account_id: there.account_id, handle: 'nick', home_domain: `${b.host.node_id}.local` },
      ],
    })
    expect(offered.find(({ account_id }) => account_id === peer.account_id)).toMatchObject({
      handle: 'peer',
      role: 'admin',
      matches: [],
    })

    // Nobody but the owner may put it in, and the owner may not be anybody else.
    const stranger = await b.account('stranger')
    expect(
      recordOf(
        (
          await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/commit`, {
            token: await b.token(stranger),
            json: {},
          })
        ).body,
      )['error'],
    ).toMatchObject({ code: 'not_found' })
    const committed = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/commit`, {
      token: tokenB,
      json: { accounts: { [nick.account_id]: there.account_id } },
    })
    answered(committed, 200, 'the Space was not put in')
    expect(committed.body).toMatchObject({ stage: 'committed' })
    // Put in, and not yet made this host's: `im-proto` does not have it, so nothing here reads it.
    expect(await b.host.rooms.hostedRoom(spaceId)).toBeUndefined()
    expect(await refusalOf(() => b.run(there, space, 'space.tree'))).toMatchObject({
      code: 'not_found',
    })

    const activated = await b.call('POST', `/platform/v1/spaces/imports/${spaceId}/activate`, {
      token: tokenB,
    })
    answered(activated, 200, "the Space was not made this host's")
    const taken = recordOf(activated.body)
    const receipt = recordOf(taken['receipt'])
    expect(receipt).toMatchObject({
      type: 'space.migration.receipt',
      space_id: spaceId,
      bundle_sha256: first.sha256,
      from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
      to: {
        host_domain: 'team-b.com',
        im_node_id: b.host.node_id,
        public_url: 'https://team-b.com',
      },
    })
    expect(taken).toMatchObject({ invited_again: 0, not_invited: [], left_out: [] })

    // ---- Row for row ----------------------------------------------------------------------------
    const after = await rowsOf(b, spaceId)
    for (const table of Object.keys(before)) {
      if (table === 'audit_logs') {
        // The trail came along whole, and says besides what was done to bring the Space here.
        for (const row of before['audit_logs']!) expect(after['audit_logs']).toContain(row)
        expect(after['audit_logs']!.length).toBeGreaterThan(before['audit_logs']!.length)
        continue
      }
      expect(after[table], table).toEqual(before[table])
    }
    // Every document is the document it was: the same state, which no two different documents share.
    for (const doc of [filled.page, filled.child]) {
      expect(await vectorOf(b, doc.doc_id)).toEqual(await vectorOf(a, doc.doc_id))
      expect(await textOf(b, doc.doc_id)).toEqual(await textOf(a, doc.doc_id))
    }
    // The file is the file, by the hash it is kept by.
    const content = await b.platform.modules.drive.drive.content(actorOf(there), filled.fileNodeId)
    expect(Buffer.from(content.bytes!).equals(FILE)).toBe(true)
    expect(sha256(content.bytes!)).toBe(filled.fileSha256)
    expect(await b.store.repos.blobs.stat(spaceId, filled.fileSha256)).toMatchObject({
      size: FILE.byteLength,
      media_type: 'application/pdf',
    })
    const byHttp = await b.fetch(
      'GET',
      `/platform/v1/drive/${spaceId}/${filled.fileNodeId}/content`,
      { token: tokenB },
    )
    expect([byHttp.status, Buffer.from(await byHttp.arrayBuffer()).equals(FILE)]).toEqual([
      200,
      true,
    ])

    // ---- Address for address --------------------------------------------------------------------
    // A `obj:` URI named an object by its Space and its id, and names the same object on the other host.
    const page = await b.run(there, filled.pageUri, 'doc.read')
    expect([page['object_uri'], page['etag']]).toEqual([
      filled.pageUri,
      (await a.run(nick, filled.pageUri, 'doc.read'))['etag'],
    ])
    expect(JSON.stringify(page)).toContain('im-proto 网络规范')
    const item = await b.run(there, filled.itemUri, 'work.read')
    expect(item['object_uri']).toBe(filled.itemUri)
    expect(JSON.stringify(item)).toContain('PendingJoin')
    expect(JSON.stringify(await b.run(there, filled.itemUri, 'work.comments'))).toContain(
      '我先看一下 relay 的日志。',
    )
    expect(JSON.stringify(await b.run(there, filled.taskUri, 'work.read'))).toContain(
      '补一条回归测试',
    )
    expect(JSON.stringify(await b.run(there, filled.itemUri, 'work.links'))).toContain('/pull/482')
    // The Tag still opens the chat, for whoever holds it, and for nobody else — exactly as it did where the Space was.
    const peerThere = (await b.store.repos.accounts.getAccount(peer.account_id))!
    const chats = (host: MoveHost, who: AccountRecord) =>
      host.run(who, space, 'space.tree').then((tree) =>
        listOf(tree['rooms'])
          .map(({ uri }) => uri)
          .sort(),
      )
    expect(await chats(b, peerThere)).toEqual(await chats(a, peer))
    expect(await chats(b, there)).toEqual(await chats(a, nick))
    expect(await chats(b, peerThere)).toContain(`obj:im:${spaceId}:design`)
    // What the Space is, as `im-proto` now keeps it here, under the id it had.
    const room = b.host.rooms.hostedRoom(spaceId)!
    expect(room.kind).toBe('space')
    expect(room.tags).toEqual([{ tag_id: 'frontend', name: '前端', color: '#3366FF' }])
    expect(room.description).toBe('核心研发团队的空间')
    expect(
      room.members.map(({ actor, role, tag_ids }) => ({ actor, role, tag_ids: [...tag_ids] })),
    ).toEqual([
      { actor: there.account_id, role: 'owner', tag_ids: [] },
      { actor: peer.account_id, role: 'admin', tag_ids: ['frontend'] },
    ])
    expect(room.children).toEqual([
      expect.objectContaining({
        room_id: 'design',
        host_node_id: b.host.node_id,
        kind: 'group',
        name: '设计评审',
        access_tags: ['frontend'],
        tag_match_mode: 'any',
      }),
    ])
    // A chat the old host kept is made again, with the id it had and as empty as it began.
    expect(b.host.rooms.hostedRoom('design')?.kind).toBe('group')
    // The owner's old account is a duplicate of their account here, which is how the platform always keeps one.
    expect(await b.store.repos.accounts.getAccount(nick.account_id)).toMatchObject({
      status: 'merged',
      merged_into_id: there.account_id,
    })
    expect(await b.store.repos.accounts.getAccount(peer.account_id)).toMatchObject({
      status: 'active',
      home_platform_node_id: b.host.node_id,
      handle: 'peer',
      home_domain: `${a.host.node_id}.local`,
    })

    // ---- Once more, from the other host ---------------------------------------------------------
    // What the second host would give a third is what the first gave it.
    const again = await b.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token: tokenB })
    expect(again.status).toBe(200)
    const second = await bundleOf(again)
    expect(second.sha256).not.toBe(first.sha256)
    const theirs = await filesOf(second.bytes)
    const theirsManifest = recordOf(JSON.parse(theirs.get('manifest.json')!.toString('utf8')))
    expect(theirsManifest['from']).toEqual({
      host_domain: 'team-b.com',
      im_node_id: b.host.node_id,
    })
    for (const table of Object.keys(before)) {
      if (table === 'audit_logs') continue
      expect(linesOf(theirs.get(`records/${table}.ndjson`)).sort(), table).toEqual(
        linesOf(files.get(`records/${table}.ndjson`)).sort(),
      )
    }
    for (const [path, file] of files) {
      if (path.startsWith('blobs/')) expect(theirs.get(path)?.equals(file), path).toBe(true)
    }
    const theirsSnapshot = recordOf(
      JSON.parse(theirs.get('im_space_snapshot.json')!.toString('utf8')),
    )
    expect(listOf(theirsSnapshot['accounts'])).toEqual(
      expect.arrayContaining([
        { account_id: there.account_id, role: 'owner', tag_ids: [] },
        { account_id: peer.account_id, role: 'admin', tag_ids: ['frontend'] },
      ]),
    )

    // ---- The host it left -----------------------------------------------------------------------
    const kid = word(recordOf(theirsManifest['signer'])['kid'])
    const done = await a.call('POST', `/platform/v1/spaces/${spaceId}/migration/complete`, {
      token,
      json: { signature: receipt['signature'], key: receipt['key'], kid },
    })
    answered(done, 200, 'the move was not completed')
    expect(done.body).toMatchObject({
      space_id: spaceId,
      state: 'gone',
      to: { host_domain: 'team-b.com', im_node_id: b.host.node_id },
    })
    // Whoever asks for the Space here now is told where it went, on the word of the host that has it.
    const asked = await a.call(
      'GET',
      `/platform/v1/actions/help?target=${encodeURIComponent(space)}`,
      { token },
    )
    expect(asked.status).toBe(409)
    expect(recordOf(asked.body)['error']).toMatchObject({
      code: 'space_host_mismatch',
      details: {
        space_id: spaceId,
        to: {
          host_domain: 'team-b.com',
          im_node_id: b.host.node_id,
          public_url: 'https://team-b.com',
        },
        from: { host_domain: 'team-a.com', im_node_id: a.host.node_id },
        bundle_sha256: first.sha256,
        receipt: receipt['signature'],
      },
    })
    expect(
      recordOf(
        (
          await a.call('POST', '/platform/v1/actions', {
            token,
            json: { target: space, action: 'space.doc.create', input: { title: 'Late' } },
          })
        ).body,
      )['error'],
    ).toMatchObject({ code: 'space_host_mismatch' })
    // A member's list says of it that it is gone, and where.
    const me = recordOf((await a.call('GET', '/platform/v1/me', { token })).body)
    expect(
      listOf(me['spaces']).find(({ space_id }) => space_id === spaceId)?.['moving'],
    ).toMatchObject({
      state: 'gone',
      to: { host_domain: 'team-b.com' },
    })
    // What was there is still there: a move takes nothing away from the host it left.
    const kept = await rowsOf(a, spaceId)
    for (const table of Object.keys(before)) {
      if (table === 'audit_logs') continue
      expect(kept[table], table).toEqual(before[table])
    }
    // Nobody is told anything of it who is not in it.
    const outsider = await a.account('outsider')
    expect(
      recordOf(
        (
          await a.call('GET', `/platform/v1/actions/help?target=${encodeURIComponent(space)}`, {
            token: await a.token(outsider),
          })
        ).body,
      )['error'],
    ).toMatchObject({ code: 'not_found' })

    expect(await b.leftBehind()).toEqual([])
    expect(a.failures).toEqual([])
    expect(b.failures).toEqual([])
  } finally {
    await a.close()
    await b.close()
  }
}

describe('a Space moving whole', () => {
  it('from SQLite to SQLite', async () => moved('sqlite', 'sqlite'))
  describe.skipIf(!HAS_POSTGRES)('with PostgreSQL', () => {
    it('from SQLite to PostgreSQL', async () => moved('sqlite', 'postgres'), 60_000)
    it('from PostgreSQL to SQLite', async () => moved('postgres', 'sqlite'), 60_000)
    it('from PostgreSQL to PostgreSQL', async () => moved('postgres', 'postgres'), 60_000)
  })
})
