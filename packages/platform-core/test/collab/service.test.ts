/**
 * Documents on the server: made, read, patched, decided, kept — and kept
 * before anyone is shown a change.
 */
import * as Y from 'yjs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPlatformError } from '../../src/errors.js'
import { PLATFORM_EVENT } from '../../src/events.js'
import { ACCEPT_SUGGESTION } from '../../src/collab/module.js'
import {
  blocksOf,
  changeDocument,
  documentText,
  idOf,
  patchBlocks,
  readDocument,
} from '../../src/collab/transform.js'
import { createPlatformDocSchema } from '../../src/collab/schema.js'
import {
  ADMIN,
  AGENT,
  NICK,
  OTHER,
  OUTSIDER,
  READER_ACTOR,
  SPACE,
  actor,
  collection,
  openCollab,
  type CollabHarness,
} from './harness.js'

const uriOf = (docId: string): string => `obj:doc:${SPACE}:${docId}`

/** The account every projection is read for in these tests: one that may see every document. */
const READER = actor(ADMIN)

const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'done'
  } catch (thrown) {
    if (!isPlatformError(thrown)) return `driver error: ${String(thrown)}`
    return thrown.details ? `${thrown.code} ${JSON.stringify(thrown.details)}` : thrown.code
  }
}

/** A document's blocks as the server has them. */
const read = async (h: CollabHarness, docId: string) => {
  const yDoc = new Y.Doc()
  Y.applyUpdate(yDoc, await h.docs.stateOf(docId))
  return readDocument(yDoc).doc
}
/** The ids of a document's blocks. Every document the tests read three of has three. */
const idsOf = async (
  h: CollabHarness,
  docId: string,
): Promise<[string, string, string, ...string[]]> =>
  blocksOf(await read(h, docId)).map((block) => idOf(block.node)) as [
    string,
    string,
    string,
    ...string[],
  ]
const textOf = async (h: CollabHarness, docId: string): Promise<string> =>
  documentText(await read(h, docId))

const textOfBlock = (yDoc: Y.Doc, block: number): Y.XmlText =>
  (yDoc.getXmlFragment('default').get(block) as Y.XmlElement).get(0) as Y.XmlText

/** What an editor sends: the update of a change made on a copy of `state`. */
const wrote = (state: Uint8Array, edit: (copy: Y.Doc) => void): Uint8Array => {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, state)
  const before = Y.encodeStateVector(copy)
  edit(copy)
  return Y.encodeStateAsUpdate(copy, before)
}

/** The document as it is in the database alone, read update by update. */
const fromDatabase = async (h: CollabHarness, docId: string) => {
  const yDoc = new Y.Doc()
  for (const row of await h.kernel.repos.docs.updatesAfter(docId, 0))
    Y.applyUpdate(yDoc, row.payload)
  return documentText(readDocument(yDoc).doc)
}

const make = (h: CollabHarness, markdown = '第一段。', by = actor(AGENT)) =>
  h.docs.create(by, {
    space_id: SPACE,
    collection_id: collection.collection_id,
    title: '说明',
    markdown,
  })

let h: CollabHarness
beforeEach(async () => {
  h = await openCollab()
})
afterEach(async () => {
  await h.close()
})

describe('a document', () => {
  it('is made by whoever may edit where it goes, and read the same by whoever may see it', async () => {
    const doc = await make(h, '# 标题\n\n第一段，有这几个字。')
    expect(doc).toMatchObject({
      space_id: SPACE,
      collection_id: collection.collection_id,
      kind: 'page',
      title: '说明',
      version: 1,
      created_by: AGENT.account_id,
      archived_at: null,
    })
    expect(doc.plain_text_cache).toBe('# 标题\n\n第一段，有这几个字。')
    const uri = uriOf(doc.doc_id)

    const whole = await h.module.projectObject(READER, uri, {})
    expect(whole).toMatchObject({
      object_uri: uri,
      module: 'doc',
      version: 1,
      etag: `v1:${doc.updated_at}`,
      mode: 'full',
      truncated: false,
    })
    expect(whole.frontmatter).toMatchObject({
      uri,
      title: '说明',
      version: 1,
      access_tags: [],
      updated_by: '@coworker-agnt@team-a.com',
      open_suggestions: 0,
    })
    const ids = await idsOf(h, doc.doc_id)
    expect(whole.body_markdown).toBe(
      `<!-- blk:${ids[0]} -->\n# 标题\n\n<!-- blk:${ids[1]} -->\n第一段，有这几个字。`,
    )

    // In a collection a member may suggest; editing and reading are by Tag; whoever is outside sees nothing.
    for (const [who, level, answer] of [
      [actor(OTHER), 'suggest', true],
      [actor(OTHER), 'edit', false],
      [READER_ACTOR, 'view', true],
      [READER_ACTOR, 'suggest', false],
      [actor(ADMIN), 'approve', true],
      [actor(NICK), 'admin', true],
      [actor(OUTSIDER), 'view', false],
    ] as const)
      expect(await h.kernel.access.can(who, uri, level)).toBe(answer)
    expect(await h.kernel.access.can(actor(OUTSIDER), `${uri}:elsewhere`, 'view')).toBe(false)

    const found = await h.kernel.search.search(READER_ACTOR, { space_id: SPACE, q: '这几个字' })
    expect(found.hits.map((hit) => hit.object_uri)).toEqual([uri])
    expect(
      await h.kernel.search.search(actor(OUTSIDER), { space_id: SPACE, q: '这几个字' }),
    ).toEqual({
      hits: [],
      total: 0,
    })

    // Outside a collection the rule is the Space's own: every member may edit, and nobody else.
    const loose = await h.docs.create(actor(OTHER), { space_id: SPACE, title: '随手记' })
    expect(await h.kernel.access.can(actor(OTHER), uriOf(loose.doc_id), 'edit')).toBe(true)
    expect(
      await outcome(() => h.docs.create(actor(OUTSIDER), { space_id: SPACE, title: '陌生人的' })),
    ).toBe('permission_denied {"action":"edit"}')
  })

  it('is refused before anything is written when what was asked for is not a document', async () => {
    expect(await outcome(() => make(h, '正文', actor(OTHER)))).toBe(
      'permission_denied {"action":"edit"}',
    )
    expect(await outcome(() => make(h, '正文', actor(OUTSIDER)))).toBe(
      'permission_denied {"action":"edit"}',
    )
    expect(await outcome(() => h.docs.create(actor(AGENT), { space_id: SPACE, title: '  ' }))).toBe(
      'invalid_params {"title":"empty"}',
    )
    // A collection or a parent that is not there is refused, not said to be not there.
    expect(
      await outcome(() =>
        h.docs.create(actor(AGENT), { space_id: SPACE, title: 'x', collection_id: 'col_nowhere' }),
      ),
    ).toBe('permission_denied {"action":"edit"}')
    expect(
      await outcome(() =>
        h.docs.create(actor(AGENT), { space_id: SPACE, title: 'x', parent_doc_id: 'doc_nowhere' }),
      ),
    ).toBe('permission_denied {"action":"edit"}')
    expect(
      await outcome(() => h.docs.create(actor(AGENT), { space_id: 'nowhere', title: 'x' })),
    ).toBe('not_found')
    expect(await h.kernel.repos.docs.listDocuments(SPACE, null)).toEqual([])
    const elsewhere = await h.docs
      .project(
        'obj:doc:nowhere:doc_01HZX0NOWHERE000000000',
        'nowhere',
        'doc_01HZX0NOWHERE000000000',
      )
      .then(
        () => 'answered',
        (error: unknown) => (isPlatformError(error) ? error.code : String(error)),
      )
    expect(elsewhere).toBe('not_found')
  })

  it('is archived by whoever administers the Space, and is then a record', async () => {
    const doc = await make(h)
    const [id] = await idsOf(h, doc.doc_id)
    expect(await outcome(() => h.docs.archive(actor(AGENT), doc.doc_id, true))).toBe(
      'permission_denied {"action":"admin"}',
    )
    const archived = await h.docs.archive(actor(ADMIN), doc.doc_id, true)
    expect(archived.archived_at).not.toBeNull()
    expect(await h.kernel.access.can(actor(AGENT), uriOf(doc.doc_id), 'view')).toBe(true)
    expect(
      await outcome(() =>
        h.docs.patch(actor(AGENT), doc.doc_id, { ops: [{ op: 'delete', block_id: id }] }),
      ),
    ).toBe('permission_denied {"action":"edit"}')
    // An administrator may still put a document right.
    expect(
      (
        await h.docs.patch(actor(ADMIN), doc.doc_id, {
          ops: [{ op: 'insert', where: 'end', markdown: '补记。' }],
        })
      )?.version,
    ).toBe(2)
    expect(
      (await h.module.projectObject(READER, uriOf(doc.doc_id), {})).frontmatter['archived_at'],
    ).toBe(archived.archived_at)
    expect((await h.docs.archive(actor(ADMIN), doc.doc_id, false)).archived_at).toBeNull()
    expect(h.told(PLATFORM_EVENT.DOC_UPDATED).map((event) => event.payload)).toEqual([
      { doc_id: doc.doc_id, version: 1, created: true },
      { doc_id: doc.doc_id, archived: true },
      {
        doc_id: doc.doc_id,
        version: 2,
        mode: 'direct',
        block_ids: expect.any(Array),
        suggestion_id: null,
      },
      { doc_id: doc.doc_id, archived: false },
    ])
  })
})

describe('patching blocks', () => {
  it('changes the document for whoever may edit, and keeps a block’s id through being replaced', async () => {
    const doc = await make(h, '第一段。\n\n第二段。')
    const [first, second] = await idsOf(h, doc.doc_id)
    expect(
      await outcome(() =>
        h.docs.patch(actor(OTHER), doc.doc_id, { ops: [{ op: 'delete', block_id: first }] }),
      ),
    ).toBe('permission_denied {"action":"edit"}')
    const patched = await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [{ op: 'replace', block_id: first, markdown: '## 改成标题' }],
    })
    expect(patched).toMatchObject({ version: 2, block_ids: [first], suggestion_id: null })
    expect(await idsOf(h, doc.doc_id)).toEqual([first, second])
    expect((await h.module.projectObject(READER, uriOf(doc.doc_id), {})).body_markdown).toBe(
      `<!-- blk:${first} -->\n## 改成标题\n\n<!-- blk:${second} -->\n第二段。`,
    )
    const entries = await h.kernel.repos.audit.list(SPACE, { target_uri: uriOf(doc.doc_id) })
    expect(entries[0]).toMatchObject({ action: 'doc.patch_blocks', actor_id: AGENT.account_id })
  })

  it('writes nothing when a block is gone or the document moved on', async () => {
    const doc = await make(h, '第一段。\n\n第二段。')
    const [first] = await idsOf(h, doc.doc_id)
    const gone = 'blk_01HZX0GONE000000000000000'
    expect(
      await outcome(() =>
        h.docs.patch(actor(AGENT), doc.doc_id, {
          ops: [
            { op: 'replace', block_id: first, markdown: '改了。' },
            { op: 'delete', block_id: gone },
          ],
        }),
      ),
    ).toBe(`block_or_version_conflict {"block_id":"${gone}"}`)
    expect(
      await outcome(() =>
        h.docs.patch(actor(AGENT), doc.doc_id, {
          ops: [{ op: 'replace', block_id: first, markdown: '改了。' }],
          expected_version: 5,
        }),
      ),
    ).toBe('block_or_version_conflict {"expected_version":5,"version":1}')
    expect((await h.docs.get(doc.doc_id))!.version).toBe(1)
    expect(await fromDatabase(h, doc.doc_id)).toBe('第一段。\n\n第二段。')
    expect(await h.kernel.repos.audit.list(SPACE, { target_uri: uriOf(doc.doc_id) })).toHaveLength(
      1,
    )
    expect(h.told(PLATFORM_EVENT.DOC_UPDATED)).toHaveLength(1)
    expect(await outcome(() => h.docs.patch(actor(AGENT), doc.doc_id, { ops: [] }))).toBe(
      'invalid_params {"ops":"not_between_1_and_200"}',
    )
    expect(
      await outcome(() =>
        h.docs.patch(actor(AGENT), 'doc_nowhere', { ops: [{ op: 'delete', block_id: gone }] }),
      ),
    ).toBe('not_found')
  })

  it('is offered as a suggestion by whoever may only suggest, and changes nothing until decided', async () => {
    const doc = await make(h, '结论：暂缓。')
    const [only] = await idsOf(h, doc.doc_id)
    expect(
      await outcome(() => h.docs.patch(READER_ACTOR, doc.doc_id, { mode: 'suggestion', ops: [] })),
    ).toBe('permission_denied {"action":"suggest"}')
    const offered = await h.docs.patch(actor(OTHER), doc.doc_id, {
      mode: 'suggestion',
      ops: [
        { op: 'replace', block_id: only, markdown: '结论：本周发布。' },
        { op: 'insert', where: 'end', markdown: '风险：无。' },
      ],
    })
    expect(offered).toMatchObject({
      version: 2,
      // The block proposed to be replaced, the words proposed in its place, and the paragraph proposed to be added.
      block_ids: [only, expect.stringMatching(/^blk_/), expect.stringMatching(/^blk_/)],
      suggestion_id: expect.stringMatching(/^sug_/),
    })
    const suggestion_id = offered!.suggestion_id!
    const replacement = offered!.block_ids[1]!
    const added = offered!.block_ids[2]!

    // As it stands the document is what it was, and the suggestion is shown for what it would change.
    const standing = await h.module.projectObject(READER, uriOf(doc.doc_id), {})
    expect(standing.frontmatter['open_suggestions']).toBe(1)
    expect(standing.body_markdown).toBe(
      [
        `<!-- blk:${only} -->`,
        '结论：暂缓。',
        '',
        // The words proposed in place of the block are all proposal, and say nothing as it stands.
        `<!-- blk:${replacement} -->`,
        '',
        `<!-- blk:${added} -->`,
        `~~~suggestion id=${suggestion_id} author=@peer@team-a.com`,
        '<<<',
        '结论：暂缓。',
        '===',
        '结论：本周发布。',
        '',
        '风险：无。',
        '>>>',
        '~~~',
      ].join('\n'),
    )
    expect(await textOf(h, doc.doc_id)).toBe('结论：暂缓。')
    expect(await h.kernel.repos.docs.getSuggestion(suggestion_id)).toMatchObject({
      doc_id: doc.doc_id,
      author_id: OTHER.account_id,
      status: 'open',
      summary: '结论：本周发布。风险：无。',
    })
    // Whoever may approve is told; the author is not told of their own suggestion.
    const notices = async (accountId: string) =>
      (await h.kernel.inbox.list({ recipient_id: accountId })).map((item) => item.event_type)
    expect(await notices(NICK.account_id)).toEqual([PLATFORM_EVENT.DOC_SUGGESTION_CREATED])
    expect(await notices(ADMIN.account_id)).toEqual([PLATFORM_EVENT.DOC_SUGGESTION_CREATED])
    expect(await notices(OTHER.account_id)).toEqual([])
    expect(h.told(PLATFORM_EVENT.DOC_SUGGESTION_CREATED).map((event) => event.actor_id)).toEqual([
      OTHER.account_id,
    ])
  })

  it('is decided once, by whoever may approve or by its author taking it back', async () => {
    const doc = await make(h, '结论：暂缓。')
    const [only] = await idsOf(h, doc.doc_id)
    const ask = async () =>
      (await h.docs.patch(actor(OTHER), doc.doc_id, {
        mode: 'suggestion',
        ops: [{ op: 'replace', block_id: only, markdown: '结论：本周发布。' }],
      }))!.suggestion_id!
    const first = await ask()

    expect(await outcome(() => h.docs.decide(actor(OTHER), doc.doc_id, first, 'accepted'))).toBe(
      'permission_denied {"action":"approve"}',
    )
    expect(await outcome(() => h.docs.decide(READER_ACTOR, doc.doc_id, first, 'rejected'))).toBe(
      'permission_denied {"action":"approve"}',
    )
    expect(
      await outcome(() =>
        h.docs.decide(actor(ADMIN), doc.doc_id, 'sug_01HZX0NOWHERE000000000', 'accepted'),
      ),
    ).toBe('not_found')

    expect(await h.docs.decide(actor(ADMIN), doc.doc_id, first, 'accepted')).toEqual({
      doc_id: doc.doc_id,
      suggestion_id: first,
      decision: 'accepted',
      version: 3,
    })
    expect(await textOf(h, doc.doc_id)).toBe('结论：本周发布。')
    // The words proposed in place of the block took its id over.
    expect((await h.module.projectObject(READER, uriOf(doc.doc_id), {})).body_markdown).toBe(
      `<!-- blk:${only} -->\n结论：本周发布。`,
    )
    // Decided once: the row, the words and the audit say the same.
    expect(await h.kernel.repos.docs.getSuggestion(first)).toMatchObject({
      status: 'accepted',
      decided_by: ADMIN.account_id,
    })
    expect(
      (await h.kernel.repos.audit.list(SPACE, { target_uri: uriOf(doc.doc_id) }))[0],
    ).toMatchObject({
      action: 'doc.suggestion.accept',
      actor_id: ADMIN.account_id,
    })
    expect(
      (await h.kernel.inbox.list({ recipient_id: OTHER.account_id })).map((item) => [
        item.event_type,
        item.payload,
      ]),
    ).toEqual([
      [
        PLATFORM_EVENT.DOC_SUGGESTION_DECIDED,
        { doc_id: doc.doc_id, suggestion_id: first, decision: 'accepted' },
      ],
    ])
    expect(await outcome(() => h.docs.decide(actor(ADMIN), doc.doc_id, first, 'rejected'))).toBe(
      `block_or_version_conflict {"suggestion_id":"${first}","status":"accepted"}`,
    )

    // The author may take a suggestion back, and nothing of it is left in the document.
    const second = await ask()
    expect(await outcome(() => h.docs.decide(actor(OTHER), doc.doc_id, second, 'accepted'))).toBe(
      'permission_denied {"action":"approve"}',
    )
    expect(await h.docs.decide(actor(OTHER), doc.doc_id, second, 'rejected')).toMatchObject({
      version: 5,
    })
    expect(await textOf(h, doc.doc_id)).toBe('结论：本周发布。')
    expect((await h.kernel.repos.docs.getSuggestion(second))?.status).toBe('rejected')
    // The author is not told of their own decision.
    expect(await h.kernel.inbox.list({ recipient_id: OTHER.account_id })).toHaveLength(1)
  })

  it('leaves nothing behind when the decision cannot be written', async () => {
    const doc = await make(h, '结论：暂缓。')
    const [only] = await idsOf(h, doc.doc_id)
    const suggestion_id = (await h.docs.patch(actor(OTHER), doc.doc_id, {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: only, markdown: '结论：本周发布。' }],
    }))!.suggestion_id!
    const before = await h.module.projectObject(READER, uriOf(doc.doc_id), {})
    const told = h.events.length
    const inbox = await h.kernel.inbox.list({ recipient_id: OTHER.account_id })
    const changes = await h.kernel.repos.docs.countUpdates(doc.doc_id)
    // The row is decided by someone else between the look and the write: what the write finds is that the suggestion is no longer open.
    const store = h.kernel.repos.docs
    const decideRow = store.decideSuggestion.bind(store)
    store.decideSuggestion = async () => false
    try {
      expect(
        await outcome(() => h.docs.decide(actor(ADMIN), doc.doc_id, suggestion_id, 'accepted')),
      ).toBe(`block_or_version_conflict {"suggestion_id":"${suggestion_id}"}`)
    } finally {
      store.decideSuggestion = decideRow
    }
    // Not the update, not the audit, not the words in memory, not an event, not a notice.
    expect((await h.docs.get(doc.doc_id))!.version).toBe(before.version)
    expect(await h.kernel.repos.docs.countUpdates(doc.doc_id)).toBe(changes)
    expect(await h.kernel.repos.audit.list(SPACE, { target_uri: uriOf(doc.doc_id) })).toHaveLength(
      2,
    )
    expect(await h.module.projectObject(READER, uriOf(doc.doc_id), {})).toEqual(before)
    expect(h.events).toHaveLength(told)
    expect(await h.kernel.inbox.list({ recipient_id: OTHER.account_id })).toEqual(inbox)
  })
})

describe('kept before shown', () => {
  it('says a change is kept only once the database has it', async () => {
    const doc = await make(h)
    const [id] = await idsOf(h, doc.doc_id)
    await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [{ op: 'insert', block_id: id, markdown: '加一段。' }],
    })
    await h.docs.changed(
      doc.doc_id,
      wrote(await h.docs.stateOf(doc.doc_id), (copy) =>
        textOfBlock(copy, 0).insert(4, '有人刚写的。'),
      ),
      actor(AGENT),
    )
    await h.docs.flush(doc.doc_id)
    await h.drain()
    // Only the server's own change is said to be kept: an editor's is shown by the connection it came from.
    expect(h.kept).toEqual([{ docId: doc.doc_id, version: 2, inDatabase: 2 }])
    expect((await h.docs.get(doc.doc_id))!.version).toBe(3)
  })

  it('keeps an editor’s update that comes in while another is being kept', async () => {
    const doc = await make(h)
    const state = await h.docs.stateOf(doc.doc_id)
    const first = wrote(state, (copy) => textOfBlock(copy, 0).insert(4, '第一次。'))
    const second = wrote(state, (copy) => textOfBlock(copy, 0).insert(0, '后来。'))

    // The database is slow for a moment, and an editor writes in that moment.
    const store = h.kernel.repos.docs
    const append = store.appendUpdate.bind(store)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => void (release = resolve))
    const writing = new Promise<void>((resolve) => void (entered = resolve))
    store.appendUpdate = async (row) => {
      entered()
      await gate
      await append(row)
    }
    try {
      h.docs.changed(doc.doc_id, first, actor(AGENT))
      const keeping = h.docs.flush(doc.doc_id)
      await writing
      h.docs.changed(doc.doc_id, second, actor(AGENT))
      release()
      expect(await keeping).toBe(2)
    } finally {
      store.appendUpdate = append
    }
    // What came in while the first was being written is not kept by it, and is kept next.
    expect(await h.docs.flush(doc.doc_id)).toBe(3)
    expect((await h.docs.get(doc.doc_id))!.version).toBe(3)
    expect(await fromDatabase(h, doc.doc_id)).toBe('后来。第一段。第一次。')
  })

  it('writes a change of its own on top of what is kept, never on top of what is only in memory', async () => {
    const doc = await make(h)
    await h.docs.changed(
      doc.doc_id,
      wrote(await h.docs.stateOf(doc.doc_id), (copy) =>
        textOfBlock(copy, 0).insert(4, '有人刚写的。'),
      ),
      actor(AGENT),
    )
    const patched = await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [{ op: 'insert', where: 'end', markdown: '服务端加的。' }],
    })
    // The editor's update was kept first, under the server's.
    expect(patched?.version).toBe(3)
    expect((await h.kernel.repos.docs.updatesAfter(doc.doc_id, 0)).map((row) => row.seq)).toEqual([
      1, 2, 3,
    ])
    expect(await fromDatabase(h, doc.doc_id)).toBe('第一段。有人刚写的。\n\n服务端加的。')

    await h.restart()
    expect(await textOf(h, doc.doc_id)).toBe('第一段。有人刚写的。\n\n服务端加的。')
    expect((await h.docs.get(doc.doc_id))!.updated_by).toBe(AGENT.account_id)
  })

  it('reads the same after the history is folded and the host started again', async () => {
    await h.close()
    h = await openCollab({ compactAfter: 4 })
    const doc = await make(h, '一。\n\n二。\n\n三。')
    const [first] = await idsOf(h, doc.doc_id)
    for (let round = 1; round <= 9; round += 1)
      await h.docs.patch(actor(AGENT), doc.doc_id, {
        ops: [{ op: 'replace', block_id: first, markdown: `第 ${round} 稿。` }],
      })

    const before = await h.module.projectObject(READER, uriOf(doc.doc_id), {})
    expect(before.version).toBe(10)
    // Ten updates are not ten rows: the history is folded into a snapshot every few updates, and only milestones are kept for good.
    const rows = await h.kernel.repos.docs.updatesAfter(doc.doc_id, 0)
    expect(rows.map((row) => [row.seq, row.is_snapshot])).toEqual([
      [1, true],
      [9, true],
      [10, false],
    ])

    await h.restart()
    expect(await h.module.projectObject(READER, uriOf(doc.doc_id), {})).toEqual(before)
    expect(await textOf(h, doc.doc_id)).toBe('第 9 稿。\n\n二。\n\n三。')
    // The first state is kept for good, so there is still a diff from it.
    const diff = await h.module.projectObject(READER, uriOf(doc.doc_id), { since_version: 1 })
    expect(diff.mode).toBe('diff')
    expect(diff.body_markdown).toContain('<!-- diff: 1 blocks changed, 0 removed -->')
    expect(diff.body_markdown).toContain(`<!-- blk:${first} -->\n第 9 稿。`)
    expect(diff.body_markdown).toContain('<!-- unchanged: 1 blocks -->')
    // From a version the history was folded past there is no diff: the whole document is given.
    expect(
      (await h.module.projectObject(READER, uriOf(doc.doc_id), { since_version: 3 })).mode,
    ).toBe('full')
    expect(
      (
        await h.docs.patch(actor(AGENT), doc.doc_id, {
          ops: [{ op: 'insert', where: 'end', markdown: '再一段。' }],
        })
      )?.version,
    ).toBe(11)
    expect(await fromDatabase(h, doc.doc_id)).toBe('第 9 稿。\n\n二。\n\n三。\n\n再一段。')
  })

  it('gives a long document a page at a time, each page ending where a block ends', async () => {
    const doc = await make(
      h,
      Array.from({ length: 12 }, (_empty, at) => `第 ${at} 段。`).join('\n\n'),
    )
    const uri = uriOf(doc.doc_id)
    const whole = await h.module.projectObject(READER, uri, {})
    expect(whole.truncated).toBe(false)

    const page = await h.module.projectObject(READER, uri, { limit: 60 })
    expect(page.truncated).toBe(true)
    // The page is the document from its start up to the end of a block.
    expect(page.body_markdown.startsWith('<!-- blk:')).toBe(true)
    expect(page.next_offset).toBe(page.body_markdown.length)
    expect(whole.body_markdown.startsWith(page.body_markdown + '\n\n<!-- blk:')).toBe(true)

    const rest = await h.module.projectObject(READER, uri, { limit: 60, offset: page.next_offset })
    expect(rest.body_markdown.startsWith('<!-- blk:')).toBe(true)
    expect(rest.mode).toBe('full')
    expect(rest.total_chars).toBe(whole.total_chars)
    expect(whole.body_markdown.startsWith(page.body_markdown + '\n\n' + rest.body_markdown)).toBe(
      true,
    )

    // From the block asked for.
    const ids = await idsOf(h, doc.doc_id)
    const section = await h.module.projectObject(READER, uri, { section_block_id: ids[4] })
    expect(section.body_markdown.startsWith(`<!-- blk:${ids[4]} -->`)).toBe(true)
    expect(section.total_chars).toBeLessThan(whole.total_chars)
  })
})

describe('a discussion anchor', () => {
  it('follows its words through edits, and says when they or its block are gone', async () => {
    const doc = await make(h, '第一段。\n\n第二段，有这几个字。\n\n第三段。')
    const [first, second, third] = await idsOf(h, doc.doc_id)
    const anchor = await h.docs.anchor(doc.doc_id, { block_id: second, from: 4, to: 8 })
    expect(anchor).toMatchObject({ block_id: second, quote_text: '有这几个' })
    expect(await h.docs.passage(doc.doc_id, anchor)).toEqual({ block_id: second, from: 4, to: 8 })
    // By the words themselves.
    const byWords = await h.docs.anchor(doc.doc_id, { block_id: third, quote_text: '第三段' })
    expect(await h.docs.passage(doc.doc_id, byWords)).toEqual({ block_id: third, from: 0, to: 3 })
    expect(
      await outcome(() => h.docs.anchor(doc.doc_id, { block_id: third, quote_text: '没有的话' })),
    ).toBe(`block_or_version_conflict {"block_id":"${third}","reason":"quote_not_found"}`)
    expect(
      await outcome(() =>
        h.docs.anchor(doc.doc_id, { block_id: 'blk_01HZX0GONE000000000000000', from: 0 }),
      ),
    ).toBe('block_or_version_conflict {"block_id":"blk_01HZX0GONE000000000000000"}')

    // A paragraph put in before moves nothing. Words put in before the passage, in its own paragraph, move it by exactly their number.
    await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [{ op: 'insert', where: 'start', markdown: '最前面的一段。' }],
    })
    await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [{ op: 'replace', block_id: second, markdown: '第二段，前面补了几个字。有这几个字。' }],
    })
    expect(await h.docs.passage(doc.doc_id, anchor)).toEqual({ block_id: second, from: 12, to: 16 })

    // Words written over: the anchor is on what is there now, which is not what it quoted — that is how a reader knows.
    const onFirst = await h.docs.anchor(doc.doc_id, { block_id: first, quote_text: '第一段' })
    const onThird = await h.docs.anchor(doc.doc_id, { block_id: third, quote_text: '第三段' })
    await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [
        { op: 'replace', block_id: first, markdown: '换掉了。' },
        { op: 'delete', block_id: third },
      ],
    })
    expect(await h.docs.passage(doc.doc_id, onFirst)).toEqual({ block_id: first, from: 0, to: 3 })
    // A block that is gone takes its anchors with it.
    expect(await h.docs.passage(doc.doc_id, onThird)).toBeNull()
    expect(await h.docs.passage(doc.doc_id, null)).toBeNull()
  })

  it('hangs a block with no words by its block alone, and becomes an orphan when the block goes', async () => {
    const doc = await make(h, '第一段。\n\n---\n\n第三段。')
    const [, rule] = await idsOf(h, doc.doc_id)
    const anchor = await h.docs.anchor(doc.doc_id, { block_id: rule })
    expect(anchor).toEqual({
      block_id: rule,
      quote_text: null,
      yjs_rel_start_b64: null,
      yjs_rel_end_b64: null,
    })
    expect(await h.docs.passage(doc.doc_id, anchor)).toEqual({
      block_id: rule,
      from: null,
      to: null,
    })
    await h.docs.patch(actor(AGENT), doc.doc_id, {
      ops: [{ op: 'delete', block_id: rule }],
    })
    expect(await h.docs.passage(doc.doc_id, anchor)).toBeNull()
  })
})

describe('accepting a suggestion through a proposal', () => {
  const offer = async (docId: string, blockId: string) =>
    (await h.docs.patch(actor(OTHER), docId, {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: blockId, markdown: '结论：本周发布。' }],
    }))!.suggestion_id!

  it('is carried out with the rest of the proposal, or not at all', async () => {
    const doc = await make(h, '结论：暂缓。')
    const [only] = await idsOf(h, doc.doc_id)
    const uri = uriOf(doc.doc_id)
    const proposal = await h.kernel.proposals.create(actor(OTHER), {
      space_id: SPACE,
      title: '采纳发布结论',
      primary_uri: uri,
      reviewer_ids: [ADMIN.account_id],
      actions: [{ type: ACCEPT_SUGGESTION, suggestion_id: await offer(doc.doc_id, only) }],
    })
    expect(
      (await h.kernel.proposals.decide(actor(ADMIN), proposal.proposal_id, 'approved')).status,
    ).toBe('approved')
    expect(await textOf(h, doc.doc_id)).toBe('结论：本周发布。')
    expect(await h.kernel.repos.docs.listSuggestions(doc.doc_id)).toMatchObject([
      { status: 'accepted', decided_by: ADMIN.account_id },
    ])
    // One transaction wrote the words, the row and the audit of both.
    const entries = await h.kernel.repos.audit.list(SPACE, { proposal_id: proposal.proposal_id })
    expect(entries.map((entry) => entry.action)).toEqual([
      'proposal.approve',
      'doc.accept_suggestion',
    ])
    expect(
      (await h.kernel.inbox.list({ recipient_id: OTHER.account_id })).map(
        (item) => item.event_type,
      ),
    ).toContain(PLATFORM_EVENT.DOC_SUGGESTION_DECIDED)
    await h.drain()
    expect(h.kept.at(-1)).toEqual({ docId: doc.doc_id, version: 3, inDatabase: 3 })

    // A proposal with something in it that cannot be done does none of it.
    h.kernel.actions.register({
      type: 'test.boom',
      run: () => {
        throw new Error('nothing can be built on this')
      },
    })
    const second = await make(h, '结论：待定。')
    const [block] = await idsOf(h, second.doc_id)
    const blown = await h.kernel.proposals.create(actor(OTHER), {
      space_id: SPACE,
      title: '一起做两件事',
      primary_uri: uriOf(second.doc_id),
      reviewer_ids: [ADMIN.account_id],
      actions: [
        { type: ACCEPT_SUGGESTION, suggestion_id: await offer(second.doc_id, block) },
        { type: 'test.boom' },
      ],
    })
    const before = await h.module.projectObject(READER, uriOf(second.doc_id), {})
    expect(
      await h.kernel.proposals.decide(actor(ADMIN), blown.proposal_id, 'approved').then(
        () => 'done',
        () => 'not done',
      ),
    ).toBe('not done')
    expect(await h.module.projectObject(READER, uriOf(second.doc_id), {})).toEqual(before)
    expect(
      (await h.kernel.repos.docs.listSuggestions(second.doc_id)).map((row) => row.status),
    ).toEqual(['open'])
    expect(
      (await h.kernel.repos.audit.list(SPACE, { proposal_id: blown.proposal_id })).map(
        (entry) => entry.action,
      ),
    ).not.toContain('doc.accept_suggestion')
    expect((await h.kernel.proposals.get(actor(ADMIN), blown.proposal_id)).status).toBe('pending')
    expect(h.told(PLATFORM_EVENT.DOC_SUGGESTION_DECIDED).map((event) => event.object_uri)).toEqual([
      uri,
    ])
  })

  it('is refused before the proposal is made when there is nothing to accept', async () => {
    const doc = await make(h, '结论：暂缓。')
    const [only] = await idsOf(h, doc.doc_id)
    const uri = uriOf(doc.doc_id)
    const ask = (suggestion_id: unknown) =>
      outcome(() =>
        h.kernel.proposals.create(actor(OTHER), {
          space_id: SPACE,
          title: '采纳',
          primary_uri: uri,
          reviewer_ids: [ADMIN.account_id],
          actions: [{ type: ACCEPT_SUGGESTION, suggestion_id }],
        }),
      )
    expect(await ask('sug_01HZX0NOWHERE000000000')).toBe(
      'invalid_params {"suggestion_id":"unknown"}',
    )
    expect(await ask('')).toBe('invalid_params {"suggestion_id":"required"}')
    expect(await ask({ no: 'id' })).toBe('invalid_params {"suggestion_id":"required"}')
    const decided = await offer(doc.doc_id, only)
    await h.docs.decide(actor(ADMIN), doc.doc_id, decided, 'accepted')
    expect(await ask(decided)).toBe('invalid_params {"suggestion_id":"not_open"}')
    expect(
      (await h.kernel.repos.audit.list(SPACE, { target_uri: uri })).map((entry) => entry.action),
    ).not.toContain('proposal.create')
  })

  it('accepts suggestions across two different documents in one atomic proposal', async () => {
    const firstDoc = await make(h, '文档一：旧内容。')
    const secondDoc = await make(h, '文档二：旧内容。')
    const [b1] = await idsOf(h, firstDoc.doc_id)
    const [b2] = await idsOf(h, secondDoc.doc_id)
    const s1 = await offer(firstDoc.doc_id, b1)
    const s2 = await offer(secondDoc.doc_id, b2)
    const proposal = await h.kernel.proposals.create(actor(OTHER), {
      space_id: SPACE,
      title: '跨文档联合采纳',
      primary_uri: uriOf(firstDoc.doc_id),
      reviewer_ids: [ADMIN.account_id],
      actions: [
        { type: ACCEPT_SUGGESTION, suggestion_id: s1 },
        { type: ACCEPT_SUGGESTION, suggestion_id: s2 },
      ],
    })
    const decided = await h.kernel.proposals.decide(actor(ADMIN), proposal.proposal_id, 'approved')
    expect(decided.status).toBe('approved')
    expect(await textOf(h, firstDoc.doc_id)).toBe('结论：本周发布。')
    expect(await textOf(h, secondDoc.doc_id)).toBe('结论：本周发布。')
  })

  it('refuses proposing a suggestion on a restricted document the proposer cannot access', async () => {
    const pubDoc = await make(h, '公开文档。')
    const secretDoc = await make(h, '受限文档。')
    const [secretBlock] = await idsOf(h, secretDoc.doc_id)
    // Admin creates a suggestion on secretDoc, then restricts secretDoc to ADMIN only.
    const secretSug = (await h.docs.patch(actor(ADMIN), secretDoc.doc_id, {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: secretBlock, markdown: '机密改动。' }],
    }))!.suggestion_id!
    await h.kernel.repos.grants.put({
      grant_id: 'grt_secret_doc_only_admin',
      space_id: SPACE,
      object_uri: uriOf(secretDoc.doc_id),
      principal_type: 'account',
      principal_id: ADMIN.account_id,
      override_mode: 'restrict',
      permission: 'admin',
      expires_at: null,
      created_by: ADMIN.account_id,
      created_at: '2026-12-12T00:00:00.000Z',
    })
    // OTHER has suggest on pubDoc, NOT on secretDoc. Must not be able to probe or leak secretDoc's doc_id.
    expect(
      await outcome(() =>
        h.kernel.proposals.create(actor(OTHER), {
          space_id: SPACE,
          title: '探测受限建议',
          primary_uri: uriOf(pubDoc.doc_id),
          reviewer_ids: [ADMIN.account_id],
          actions: [{ type: ACCEPT_SUGGESTION, suggestion_id: secretSug }],
        }),
      ),
    ).toBe('invalid_params {"suggestion_id":"unknown"}')
  })

  it('accepts two suggestions on the same document in one atomic proposal without deadlocking or losing updates', async () => {
    const doc = await make(h, '第一段：旧。\n\n第二段：旧。')
    const [b1, b2] = await idsOf(h, doc.doc_id)
    const s1 = (await h.docs.patch(actor(OTHER), doc.doc_id, {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: b1, markdown: '第一段：新。' }],
    }))!.suggestion_id!
    const s2 = (await h.docs.patch(actor(OTHER), doc.doc_id, {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: b2, markdown: '第二段：新。' }],
    }))!.suggestion_id!

    const proposal = await h.kernel.proposals.create(actor(OTHER), {
      space_id: SPACE,
      title: '同文档双建议原子采纳',
      primary_uri: uriOf(doc.doc_id),
      reviewer_ids: [ADMIN.account_id],
      actions: [
        { type: ACCEPT_SUGGESTION, suggestion_id: s1 },
        { type: ACCEPT_SUGGESTION, suggestion_id: s2 },
      ],
    })
    const decided = await h.kernel.proposals.decide(actor(ADMIN), proposal.proposal_id, 'approved')
    expect(decided.status).toBe('approved')
    expect(await textOf(h, doc.doc_id)).toBe('第一段：新。\n\n第二段：新。')
    expect(await fromDatabase(h, doc.doc_id)).toBe('第一段：新。\n\n第二段：新。')
    expect((await h.docs.get(doc.doc_id))!.plain_text_cache).toBe('第一段：新。\n\n第二段：新。')
  })

  it('approves a suggestion cleanly even when the document has unsaved live editor edits', async () => {
    const doc = await make(h, '第一段：旧。\n\n第二段：原。')
    const [b1, b2] = await idsOf(h, doc.doc_id)
    const s1 = (await h.docs.patch(actor(OTHER), doc.doc_id, {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: b1, markdown: '第一段：新。' }],
    }))!.suggestion_id!
    // Simulate an unsaved live editor edit sitting in memory before the proposal is approved.
    const liveCopy = new Y.Doc()
    Y.applyUpdate(liveCopy, await h.docs.stateOf(doc.doc_id))
    const liveEdit = patchBlocks(
      liveCopy,
      [{ op: 'replace', block_id: b2, markdown: '第二段：实时编辑。' }],
      {
        mode: 'direct',
        authorId: AGENT.account_id,
        suggestionId: 'unused-for-direct-edit',
        createdAt: doc.updated_at,
      },
    )
    h.docs.changed(doc.doc_id, liveEdit.update!, actor(AGENT))

    const proposal = await h.kernel.proposals.create(actor(OTHER), {
      space_id: SPACE,
      title: '带实时脏编辑采纳建议',
      primary_uri: uriOf(doc.doc_id),
      reviewer_ids: [ADMIN.account_id],
      actions: [{ type: ACCEPT_SUGGESTION, suggestion_id: s1 }],
    })
    const decided = await h.kernel.proposals.decide(actor(ADMIN), proposal.proposal_id, 'approved')
    expect(decided.status).toBe('approved')
    expect(await textOf(h, doc.doc_id)).toBe('第一段：新。\n\n第二段：实时编辑。')
    expect(await fromDatabase(h, doc.doc_id)).toBe('第一段：新。\n\n第二段：实时编辑。')
  })
})

describe('renaming a document', () => {
  it('keeps the history version, changes the ETag, and searches the new title and whole text', async () => {
    const doc = await make(h, '原来的正文，记着几个字。')
    const uri = uriOf(doc.doc_id)
    await new Promise((done) => setTimeout(done, 5))
    const before = await h.module.projectObject(READER, uri, {})
    const renamed = await h.docs.rename(actor(ADMIN), doc.doc_id, '  新的标题  ')
    expect(renamed).toMatchObject({ title: '新的标题', version: 1, updated_by: ADMIN.account_id })
    const after = await h.module.projectObject(READER, uri, {})
    expect(after).toMatchObject({ version: 1, frontmatter: { title: '新的标题' } })
    expect(after.etag).not.toBe(before.etag)
    expect(after.etag).toBe(`v1:${renamed.updated_at}`)
    const found = await h.kernel.search.search(READER_ACTOR, { space_id: SPACE, q: '新的标题' })
    expect(found.hits.map((hit) => hit.object_uri)).toEqual([uri])
    const entries = await h.kernel.repos.audit.list(SPACE, { target_uri: uri })
    expect(entries[0]).toMatchObject({ action: 'doc.rename', actor_id: ADMIN.account_id })
    expect(h.told(PLATFORM_EVENT.DOC_UPDATED).at(-1)?.payload).toEqual({
      doc_id: doc.doc_id,
      title: '新的标题',
    })

    // Whoever may only suggest does not rename; an empty or too long title is refused.
    expect(await outcome(() => h.docs.rename(actor(OTHER), doc.doc_id, '别人的'))).toBe(
      'permission_denied {"action":"edit"}',
    )
    expect(await outcome(() => h.docs.rename(actor(ADMIN), doc.doc_id, '   '))).toBe(
      'invalid_params {"title":"empty"}',
    )
    expect(await outcome(() => h.docs.rename(actor(ADMIN), doc.doc_id, 'x'.repeat(201)))).toBe(
      'invalid_params {"title":"too_long"}',
    )
    const body = await h.docs.createOwned(actor(AGENT), {
      space_id: SPACE,
      kind: 'work_item_body',
      title: '工作项正文',
      markdown: '正文。',
    })
    expect(await outcome(() => h.docs.rename(actor(ADMIN), body.doc_id, '不许改名'))).toBe(
      'invalid_params {"kind":"kept_by_a_module"}',
    )
  })

  it('searches the new title and text written by an editor before the edit was kept', async () => {
    const doc = await make(h, '原来的一句话。')
    const uri = uriOf(doc.doc_id)
    const liveCopy = new Y.Doc()
    Y.applyUpdate(liveCopy, await h.docs.stateOf(doc.doc_id))
    const first = idOf(blocksOf(readDocument(liveCopy).doc)[0]!.node)
    const liveEdit = patchBlocks(
      liveCopy,
      [{ op: 'replace', block_id: first, markdown: '刚输入的一句话。' }],
      {
        mode: 'direct',
        authorId: AGENT.account_id,
        suggestionId: 'unused-for-live-edit',
        createdAt: doc.updated_at,
      },
    )
    h.docs.changed(doc.doc_id, liveEdit.update!, actor(AGENT))
    const renamed = await h.docs.rename(actor(ADMIN), doc.doc_id, '刚落盘之前改的名')
    expect(renamed.version).toBe(1)
    expect((await h.docs.get(doc.doc_id))!.version).toBe(1)
    expect(
      (
        await h.kernel.search.search(READER_ACTOR, { space_id: SPACE, q: '刚落盘之前改的名' })
      ).hits.map((hit) => hit.object_uri),
    ).toEqual([uri])
    expect(
      (await h.kernel.search.search(READER_ACTOR, { space_id: SPACE, q: '刚输入的一句话' })).hits.map(
        (hit) => hit.object_uri,
      ),
    ).toEqual([uri])
  })
})

describe('a document from before blocks carried ids', () => {
  it('writes nothing when read, and gives an old horizontal rule a stable id on the next write', async () => {
    const doc = await make(h, '第一段。')
    const yDoc = new Y.Doc()
    Y.applyUpdate(yDoc, await h.docs.stateOf(doc.doc_id))
    const schema = createPlatformDocSchema()
    const changed = changeDocument(yDoc, ({ state }) => {
      const tr = state.tr
      tr.insert(state.doc.content.size, schema.nodes.horizontalRule!.create())
      return tr.doc
    })
    h.docs.changed(doc.doc_id, changed.update!, actor(AGENT))
    await h.docs.flush(doc.doc_id)
    const before = (await h.docs.get(doc.doc_id))!
    expect(before.schema_version).toBe(1)
    const updateCount = async () =>
      (await h.kernel.repos.docs.updatesAfter(doc.doc_id, 0)).length
    const updates = await updateCount()
    // Reading the projection writes nothing.
    await h.module.projectObject(READER, uriOf(doc.doc_id), {})
    expect(await updateCount()).toBe(updates)
    expect((await h.docs.get(doc.doc_id))!.version).toBe(before.version)

    // A writable operation migrates the rule first, and its id stays the same.
    const [firstBlock] = await idsOf(h, doc.doc_id)
    await h.docs.patch(actor(ADMIN), doc.doc_id, {
      ops: [{ op: 'replace', block_id: firstBlock, markdown: '改了。' }],
    })
    const after = (await h.docs.get(doc.doc_id))!
    expect(after.schema_version).toBe(3)
    const rule = blocksOf(await read(h, doc.doc_id)).find(
      (block) => block.node.type.name === 'horizontalRule',
    )!
    const ruleId = idOf(rule.node)
    expect(ruleId).toMatch(/^blk_/)
    const once = await h.module.projectObject(READER, uriOf(doc.doc_id), {})
    const twice = await h.module.projectObject(READER, uriOf(doc.doc_id), {})
    expect(once.body_markdown).toContain(`<!-- blk:${ruleId} -->`)
    expect(twice.body_markdown).toBe(once.body_markdown)
    // The id the projection named is the id a patch addresses.
    await h.docs.patch(actor(ADMIN), doc.doc_id, {
      ops: [{ op: 'delete', block_id: ruleId }],
    })
    expect(
      blocksOf(await read(h, doc.doc_id)).some((block) => block.node.type.name === 'horizontalRule'),
    ).toBe(false)
  })
})

describe('a suggestion of text only', () => {
  it('does not take or change a structure block', async () => {
    const doc = await make(h, '第一段。')
    const yDoc = new Y.Doc()
    Y.applyUpdate(yDoc, await h.docs.stateOf(doc.doc_id))
    const schema = createPlatformDocSchema()
    const ruleId = 'blk_01HZX0RULE00000000000000AB'
    const changed = changeDocument(yDoc, ({ state }) => {
      const tr = state.tr
      tr.insert(
        state.doc.content.size,
        schema.nodes.horizontalRule!.create({ block_id: ruleId }),
      )
      return tr.doc
    })
    h.docs.changed(doc.doc_id, changed.update!, actor(AGENT))
    await h.docs.flush(doc.doc_id)
    expect(
      await outcome(() =>
        h.docs.patch(actor(OTHER), doc.doc_id, {
          mode: 'suggestion',
          ops: [{ op: 'delete', block_id: ruleId }],
        }),
      ),
    ).toBe('invalid_params {"ops":"suggestion_text_only"}')
  })
})
