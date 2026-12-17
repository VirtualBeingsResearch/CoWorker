/**
 * The live connection of an editor: who is let in, what they may send, what
 * they are shown, and what happens to them when what they may do changes.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import WebSocket, { WebSocketServer } from 'ws'
import type { ActorContext } from '../../src/account.js'
import { COLLAB_PATH, CollabServer, collabDocumentName } from '../../src/collab/server.js'
import { changeDocument, documentText, readDocument } from '../../src/collab/transform.js'
import {
  ADMIN,
  AGENT,
  NICK,
  OTHER,
  OUTSIDER,
  READER,
  SPACE,
  actor,
  collection,
  openCollab,
  type CollabHarness,
} from './harness.js'
import { Editor, until, wordsOf, type Answer } from './editor.js'

const AT = '2026-12-12T09:00:00.000Z'

/** Says who a token is for. Anything else is nobody's. */
const authenticate = async (token: string): Promise<ActorContext> => {
  const who = {
    nick: NICK,
    admin: ADMIN,
    other: OTHER,
    reader: READER,
    agent: AGENT,
    stranger: OUTSIDER,
  }[token]
  if (!who) throw new Error('not a token')
  return actor(who)
}

let h: CollabHarness
let server: Server
let collab: CollabServer
let base: string
let address: string
let stop: () => void
const editors: Editor[] = []
const refused: Array<{ account: string; docId: string; wrong: string }> = []

const make = async () =>
  h.docs.create(actor(ADMIN), {
    space_id: SPACE,
    collection_id: collection.collection_id,
    title: '协作',
    markdown: '第一段。',
  })

/** What the server has of a document, as it stands. */
const words = async (docId: string): Promise<string> => {
  const yDoc = new Y.Doc()
  Y.applyUpdate(yDoc, await h.docs.stateOf(docId))
  return documentText(readDocument(yDoc).doc)
}

/** What an editor has of a document, as it stands. */
const seenBy = (editor: Editor): string => documentText(readDocument(editor.doc).doc)

/** Knocks, and waits for the server to say whether that is allowed. */
const knock = async (
  token: string,
  name: string,
  schemaVersion?: number,
): Promise<{ editor: Editor; answer: Answer }> => {
  const editor = await Editor.connect(address, name, token, schemaVersion)
  editors.push(editor)
  return { editor, answer: await editor.next() }
}

/** Is let in, and brings the document over. */
const enter = async (
  token: string,
  name: string,
  schemaVersion?: number,
): Promise<{ editor: Editor; scope: string }> => {
  const { editor, answer } = await knock(token, name, schemaVersion)
  if (answer.kind !== 'authenticated') throw new Error(`Not let in: ${JSON.stringify(answer)}`)
  await editor.synced()
  return { editor, scope: answer.scope }
}

beforeEach(async () => {
  h = await openCollab({ debounceMs: 20 })
  refused.length = 0
  editors.length = 0
  collab = new CollabServer({
    docs: h.docs,
    authenticate,
    debounce: 20,
    maxDebounce: 50,
    onRefused: (who, docId, wrong) => void refused.push({ account: who.account_id, docId, wrong }),
  })
  server = createServer()
  stop = collab.attach(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  address = base + COLLAB_PATH
})

afterEach(async () => {
  for (const editor of editors) editor.close()
  stop()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await h.close()
})

describe('the live connection', () => {
  it('refuses whoever may not see the document, and says the same to everyone it refuses', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    for (const [token, asked] of [
      // Not in the Space.
      ['stranger', name],
      // Not a token.
      ['nobody', name],
      // A document that is not there, and something that is not a document.
      ['other', 'obj:doc:team:doc_01HZX0NOWHERE000000000'],
      ['other', 'obj:work:team:wrk_01HZX0NOWHERE000000000'],
    ] as const) {
      const { editor, answer } = await knock(token, asked)
      expect(answer).toEqual({ kind: 'denied', reason: 'Forbidden' })
      editor.close()
    }
    expect(collab.openDocuments()).toEqual([])
    expect((await h.docs.get(doc.doc_id))!.version).toBe(1)
  })

  it('answers only on its own path', async () => {
    // Someone else's connection on the same port.
    const others = new WebSocketServer({ noServer: true })
    server.on('upgrade', (request, socket, head) => {
      if (request.url === '/ws/other')
        others.handleUpgrade(request, socket, head, (ws) => ws.send('other'))
    })
    const heard = new Promise<string>((resolve) => {
      const socket = new WebSocket(`${base}/ws/other`)
      socket.on('message', (data) => {
        socket.close()
        resolve(String(data))
      })
      socket.on('error', () => undefined)
    })
    expect(await heard).toBe('other')
    await new Promise<void>((resolve) => others.close(() => resolve()))
  })

  it('keeps a client of an older schema read-only on a newer document, and closes the connection when the document is upgraded', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    const old = await Editor.connect(address, name, 'admin')
    editors.push(old)
    expect(await old.next()).toEqual({ kind: 'authenticated', scope: 'read-write' })
    await old.synced()

    const yDoc = new Y.Doc()
    Y.applyUpdate(yDoc, await h.docs.stateOf(doc.doc_id))
    const made = changeDocument(yDoc, ({ state, schema }) => {
      let from = -1
      let to = -1
      state.doc.descendants((node, pos) => {
        if (from < 0 && node.isText) {
          from = pos
          to = pos + node.nodeSize
          return false
        }
        return true
      })
      if (from < 0) return null
      return state.tr.addMark(
        from,
        to,
        schema.marks.link!.create({ href: 'https://example.test/' }),
      ).doc
    })
    h.docs.changed(doc.doc_id, made.update!, actor(ADMIN))
    await h.docs.flush(doc.doc_id)
    expect(await h.docs.get(doc.doc_id)).toMatchObject({ schema_version: 2, version: 2 })

    // The open old client is closed with the schema reason.
    expect(await old.waitClosed()).toBe('schema_upgrade_required')
    // The same client coming back reads the document and may not write.
    const { editor: back, answer } = await knock('admin', name)
    expect(answer).toEqual({ kind: 'authenticated', scope: 'readonly' })
    expect(JSON.parse(await back.waitStateless())).toEqual({
      type: 'schema_upgrade_required',
      required: 2,
      current: 1,
    })
    await back.synced()
    // A client of the current schema keeps writing.
    const { editor: current, scope } = await enter('admin', name, 2)
    expect(scope).toBe('read-write')
    expect(current.open).toBe(true)
  })

  it('gives whoever may only read the document, and lets nothing of theirs in', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    const { editor: reader, scope } = await enter('reader', name)
    expect(scope).toBe('readonly')
    expect(seenBy(reader)).toBe('第一段。')

    // What a reader writes is not taken. (The test editor types anyway: a real one would not let it.)
    reader.write((copy) => wordsOf(copy, 0).insert(4, '只读的人写的。'))
    expect(await reader.next()).toEqual({ kind: 'status', saved: false })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect((await h.docs.get(doc.doc_id))!.version).toBe(1)
    expect(await words(doc.doc_id)).toBe('第一段。')

    // What the server changes still reaches a reader.
    await h.docs.patch(actor(ADMIN), doc.doc_id, {
      ops: [{ op: 'insert', where: 'end', markdown: '补一段。' }],
    })
    await reader.syncedTo((doc) => documentText(readDocument(doc).doc).includes('补一段。'))
    expect((await h.docs.get(doc.doc_id))!.version).toBe(2)
  })

  it('takes a suggestion from whoever may only suggest, and nothing else', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    const { editor: suggester, scope } = await enter('other', name)
    expect(scope).toBe('read-write')

    // A suggestion stays, is kept, and whoever may approve hears of it.
    const suggestion_id = 'sug_01HZX0LIVE000000000000'
    suggester.write((copy) =>
      wordsOf(copy, 0).insert(4, '建议加的。', {
        suggestion_insert: {
          suggestionId: suggestion_id,
          authorId: OTHER.account_id,
          createdAt: AT,
          linkedUri: null,
        },
      }),
    )
    await until(async () => (await h.docs.get(doc.doc_id))!.version === 2)
    expect(await words(doc.doc_id)).toBe('第一段。')
    expect(await h.kernel.repos.docs.getSuggestion(suggestion_id)).toMatchObject({
      status: 'open',
      author_id: OTHER.account_id,
    })
    expect(
      (await h.kernel.inbox.list({ recipient_id: ADMIN.account_id })).map(
        (item) => item.event_type,
      ),
    ).toContain('doc.suggestion.created')

    // A change to the document as it stands closes the connection, and is not applied.
    suggester.write((copy) => wordsOf(copy, 0).insert(0, '直接改的。'))
    expect(await suggester.waitClosed()).toBe('Reset Connection')
    expect(refused).toEqual([
      { account: OTHER.account_id, docId: doc.doc_id, wrong: 'more_than_a_suggestion' },
    ])
    expect(await words(doc.doc_id)).toBe('第一段。')
    expect((await h.docs.get(doc.doc_id))!.version).toBe(2)

    // Another connection of the same account is not touched.
    expect((await enter('other', name)).scope).toBe('read-write')
  })

  it('lets whoever may edit write, keeps it, and shows a change of the server only once it is kept', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    const { editor: writer } = await enter('agent', name)
    const { editor: watcher } = await enter('admin', name)

    writer.write((copy) => wordsOf(copy, 0).insert(4, '有人刚写的。'))
    await watcher.syncedTo((doc) => documentText(readDocument(doc).doc) === '第一段。有人刚写的。')
    await until(async () => (await h.docs.get(doc.doc_id))!.version === 2)
    expect((await h.docs.get(doc.doc_id))!.updated_by).toBe(AGENT.account_id)

    // The database has the server's change before any editor is shown it.
    const patching = h.docs.patch(actor(ADMIN), doc.doc_id, {
      ops: [{ op: 'insert', where: 'end', markdown: '服务端加的。' }],
    })
    await watcher.syncedTo((doc) => documentText(readDocument(doc).doc).includes('服务端加的。'))
    expect((await h.docs.get(doc.doc_id))!.version).toBe(3)
    expect((await patching)?.version).toBe(3)
    await writer.syncedTo((doc) => documentText(readDocument(doc).doc).includes('服务端加的。'))
    expect(seenBy(writer)).toBe('第一段。有人刚写的。\n\n服务端加的。')
  })

  it('looks again when the Space changes, and cuts off whoever may no longer see a document', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    const { editor: demoted } = await enter('agent', name)
    const { editor: watcher } = await enter('admin', name)

    // Demoted to reading only: the connection stays, and what it sends is not taken.
    h.space.members = h.space.members.map((member) =>
      member.actor === AGENT.account_id ? { ...member, tag_ids: ['tag_reader'] } : member,
    )
    await collab.recheck(SPACE)
    expect(demoted.open).toBe(true)
    demoted.write((copy) => wordsOf(copy, 0).insert(0, '降权后写的。'))
    expect(await demoted.next()).toEqual({ kind: 'status', saved: false })

    // Taken out of the Space: the connection is cut, and nobody else's is.
    h.space.members = h.space.members.filter((member) => member.actor !== AGENT.account_id)
    await collab.recheck(SPACE)
    expect(await demoted.waitClosed()).toBe('Forbidden')
    expect(watcher.open).toBe(true)
    expect(await words(doc.doc_id)).toBe('第一段。')

    // An archived document is read-only for everyone but an admin, connection or not.
    const { editor: member } = await enter('other', name)
    await h.docs.archive(actor(ADMIN), doc.doc_id, true)
    await collab.recheck(SPACE)
    member.write((copy) =>
      wordsOf(copy, 0).insert(0, '归档后建议的。', {
        suggestion_insert: {
          suggestionId: 'sug_01HZX0AFTER000000000000',
          authorId: OTHER.account_id,
          createdAt: AT,
          linkedUri: null,
        },
      }),
    )
    expect(await member.next()).toEqual({ kind: 'status', saved: false })
    expect(await words(doc.doc_id)).toBe('第一段。')
  })

  it('lets go of a document when told, keeping what was written', async () => {
    const doc = await make()
    const name = collabDocumentName(SPACE, doc.doc_id)
    const { editor } = await enter('admin', name)
    editor.write((copy) => wordsOf(copy, 0).insert(4, '还没落盘的。'))
    await until(async () => (await words(doc.doc_id)) === '第一段。还没落盘的。')

    await collab.evict(doc.doc_id)
    expect(await editor.waitClosed()).toBe('Reset Connection')
    expect((await h.docs.get(doc.doc_id))!.version).toBe(2)
    await until(async () => collab.openDocuments().length === 0)

    // What was written is what the next connection is given.
    const { editor: again } = await enter('admin', name)
    expect(seenBy(again)).toBe('第一段。还没落盘的。')
  })

  it('indexes object_links backlinks when live Hocuspocus edits mention another object URI', async () => {
    const targetDoc = await make()
    const doc = await make()
    const targetUri = collabDocumentName(SPACE, targetDoc.doc_id)
    const docUri = collabDocumentName(SPACE, doc.doc_id)
    const { editor } = await enter('agent', docUri)
    editor.write((copy) => wordsOf(copy, 0).insert(4, ` 关联 ${targetUri}`))
    await until(async () => (await h.docs.get(doc.doc_id))!.version === 2)
    const edges = await h.kernel.graph.graph(SPACE, targetUri, async () => true)
    expect(edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          direction: 'in',
          relation: 'mentions',
          other_uri: docUri,
        }),
      ]),
    )
  })
})
