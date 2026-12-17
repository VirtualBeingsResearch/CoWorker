/**
 * A Space that is leaving its host, and one that has left.
 *
 * Exporting a Space is the last write in it on that host. From that moment
 * the Space is read and not written — by anyone, through anything: the
 * catalog, the object routes, the files, the governance route, the editors'
 * channel — until the owner gives the move up, when it is written to again,
 * or completes it with the host's receipt, when whoever asks for the Space
 * here is told where it went. Whoever follows the Space on the event channel
 * is told of each.
 */
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { COLLAB_PATH, collabDocumentName } from '../../../src/collab/server.js'
import { documentText, readDocument } from '../../../src/collab/transform.js'
import { BUNDLE_MEDIA_TYPE } from '../../../src/host/migration/index.js'
import { bundleOf, fill, filesOf, rowsOf } from './content.js'
import { openMoveHost, recordOf, type MoveHost } from './harness.js'
import { Editor, until, wordsOf } from '../../collab/editor.js'
import { Listener } from '../listener.js'
import { nobody } from './archives.js'

type Row = Record<string, unknown>

/** An answer as `{ status, body }`. */
interface Answer {
  readonly status: number
  readonly body: unknown
}

const errorOf = (answer: Answer): Row => recordOf(recordOf(answer.body)['error'])
/** What a refusal adds, or nothing where it adds nothing. */
const detailsOf = (answer: Answer): Row => {
  const details = errorOf(answer)['details']
  return details === undefined ? {} : recordOf(details)
}
const listOf = (value: unknown): Row[] => (Array.isArray(value) ? value.map(recordOf) : [])

/** The answer is a refusal of the code, with what it adds. */
const refusedWith = (answer: Answer, code: number, name: string, details: Row = {}): void => {
  expect([answer.status, errorOf(answer)['code']], JSON.stringify(answer.body)).toEqual([
    code,
    name,
  ])
  expect(detailsOf(answer), JSON.stringify(answer.body)).toMatchObject(details)
}

/** Asks the catalog for an action, as CoWorker does. */
const act = (host: MoveHost, token: string, target: string, action: string, input?: unknown) =>
  host.call('POST', '/platform/v1/actions', { token, json: { target, action, input } })

/** The Space of a bundle, put on the other host, and the receipt it gives for it. */
const takenIn = async (
  host: MoveHost,
  token: string,
  bytes: Uint8Array,
  accounts: Row,
): Promise<Row> => {
  const staged = await host.call('POST', '/platform/v1/spaces/imports', {
    token,
    body: new Blob([bytes as unknown as BlobPart]).stream(),
    headers: { 'content-type': BUNDLE_MEDIA_TYPE },
  })
  expect(staged.status, JSON.stringify(staged.body)).toBe(201)
  const { space_id } = recordOf(staged.body)
  const committed = await host.call('POST', `/platform/v1/spaces/imports/${space_id}/commit`, {
    token,
    json: { accounts },
  })
  expect(committed.status, JSON.stringify(committed.body)).toBe(200)
  const live = await host.call('POST', `/platform/v1/spaces/imports/${space_id}/activate`, {
    token,
  })
  expect(live.status, JSON.stringify(live.body)).toBe(200)
  return recordOf(recordOf(live.body)['receipt'])
}

describe('a Space that is leaving its host', () => {
  it('is read and not written, until the move is given up or is completed', async () => {
    const a = await openMoveHost({ domain: 'team-a.com', publicUrl: 'https://team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com', publicUrl: 'https://team-b.com' })
    try {
      const nick = await a.account('nick')
      const peer = await a.account('peer')
      const stranger = await a.account('stranger')
      const { spaceId, pageUri, projectUri, itemUri } = await fill(
        a,
        nick,
        peer,
        (await a.openSpace(nick, 'C Core Engineering Space')).space_id,
      )
      const space = `space:${spaceId}`
      const token = await a.token(nick)
      const tokenPeer = await a.token(peer)
      const tokenStranger = await a.token(stranger)
      const here = `/platform/v1/spaces/${spaceId}/migration`

      // ---- Leaving --------------------------------------------------------------------------------
      const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
      expect(exported.status).toBe(200)
      const bundle = await bundleOf(exported)
      expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/)

      // The owner is told what is going on. Whoever else is in the Space is told that it is the owner's to
      // ask, and whoever is not in it is told no more than that it is not theirs.
      const status = await a.call('GET', here, { token })
      expect(status.status).toBe(200)
      expect(status.body).toMatchObject({
        space_id: spaceId,
        state: 'leaving',
        exported_at: expect.stringMatching(/^\d{4}-/),
        bundle_sha256: bundle.sha256,
        files: expect.any(Number),
        bytes: expect.any(Number),
      })
      refusedWith(await a.call('GET', here, { token: tokenPeer }), 403, 'permission_denied', {
        action: 'space.migration',
      })
      refusedWith(await a.call('GET', here, { token: tokenStranger }), 404, 'not_found')
      // And whoever is in it is told, where the Space is listed, that it is moving.
      const me = await a.call('GET', '/platform/v1/me', { token })
      expect(
        listOf(recordOf(me.body)['spaces']).find(({ space_id }) => space_id === spaceId),
      ).toMatchObject({ space_id: spaceId, moving: { state: 'leaving' } })

      // It is read: the Space, a page, a work item, what the account was told.
      for (const [target, action] of [
        [space, 'space.tree'],
        [pageUri, 'doc.read'],
        [itemUri, 'work.read'],
        [itemUri, 'work.comments'],
      ] as const)
        expect((await act(a, token, target, action)).status, action).toBe(200)
      expect((await a.call('GET', '/platform/v1/inbox', { token })).status).toBe(200)

      // It is not written, through the catalog — by the owner any more than by anybody else.
      const pending = (answer: Answer, what: string): void =>
        expect([answer.status, errorOf(answer)['code']], what).toEqual([
          409,
          'space_migration_pending',
        ])
      for (const who of [token, tokenPeer]) {
        pending(
          await act(a, who, projectUri, 'work.create', { title: 'Not written' }),
          'work.create',
        )
        pending(
          await act(a, who, pageUri, 'doc.patch_blocks', {
            ops: [{ op: 'insert', where: 'end', markdown: 'Not written.' }],
          }),
          'doc.patch_blocks',
        )
        pending(
          await act(a, who, itemUri, 'work.comment', { text: 'Not written.' }),
          'work.comment',
        )
        pending(
          await act(a, who, space, 'space.drive.create_folder', { name: 'not-written' }),
          'space.drive.create_folder',
        )
        pending(
          await act(a, who, space, 'space.grant.set', {
            object_uri: pageUri,
            principal_type: 'account',
            principal_id: nick.account_id,
            permission: 'admin',
            override_mode: 'grant',
          }),
          'space.grant.set',
        )
        // Through a file route.
        pending(
          await a.call('POST', `/platform/v1/spaces/${spaceId}/drive/files?name=x.txt`, {
            token: who,
            body: new Blob(['not written']),
            headers: { 'content-type': 'text/plain' },
          }),
          'a file',
        )
        // And through the governance route: it is still asked what it is, and asked for nothing else.
        refusedWith(
          await a.call('POST', `/platform/v1/spaces/${spaceId}/governance`, {
            token: who,
            json: { action: 'space.update_meta', params: { description: 'Not written' } },
          }),
          409,
          'space_migration_pending',
        )
        expect(
          (
            await a.call('POST', `/platform/v1/spaces/${spaceId}/governance`, {
              token: who,
              json: { action: 'space.info' },
            })
          ).status,
          'space.info while leaving',
        ).toBe(200)
      }

      // What is offered is what may be done: what only reads, and what is of the move itself.
      const help = await a.call(
        'GET',
        `/platform/v1/actions/help?target=${encodeURIComponent(space)}`,
        {
          token,
        },
      )
      expect(help.status).toBe(200)
      const offered = listOf(recordOf(help.body)['actions'])
      expect(offered.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          'space.tree',
          'space.migration_status',
          'space.export_bundle',
          'space.migration_cancel',
          'space.migration_complete',
        ]),
      )
      expect(offered.map(({ name }) => name)).not.toContain('work.create')
      expect(offered.map(({ name }) => name)).not.toContain('space.enable_platform')
      // Nothing that writes is offered but what is of the move itself; and where the move may be asked
      // for, the Space is told to be leaving.
      const OF_THE_MOVE = [
        'space.export_bundle',
        'space.migration_cancel',
        'space.migration_complete',
      ]
      for (const action of offered)
        expect(action['writes'], String(action['name'])).toBe(
          OF_THE_MOVE.includes(String(action['name'])),
        )

      // ---- Given up -------------------------------------------------------------------------------
      // By the owner only.
      refusedWith(
        await a.call('POST', `${here}/cancel`, { token: tokenPeer }),
        403,
        'permission_denied',
      )
      const cancelled = await a.call('POST', `${here}/cancel`, { token })
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
      expect(cancelled.body).toEqual({ space_id: spaceId, state: 'here' })
      // And written to again, as if nothing had been asked.
      const written = await act(a, token, projectUri, 'work.create', { title: 'Written after all' })
      expect(written.status, JSON.stringify(written.body)).toBe(200)
      expect((await a.call('GET', '/platform/v1/me', { token })).status).toBe(200)
      expect(
        listOf(recordOf((await a.call('GET', '/platform/v1/me', { token })).body)['spaces']).find(
          ({ space_id }) => space_id === spaceId,
        ),
      ).not.toHaveProperty('moving')

      // ---- Leaving again, and completing ----------------------------------------------------------
      const kept = await rowsOf(a, spaceId)
      const again = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
      expect(again.status).toBe(200)
      const second = await bundleOf(again)
      // Another bundle than the first: the Space is not what it was.
      expect(second.sha256).not.toBe(bundle.sha256)
      const manifest = recordOf(
        JSON.parse((await filesOf(second.bytes)).get('manifest.json')!.toString('utf8')),
      )
      // Exporting is the owner's to ask; whoever else is not told that it could be.
      refusedWith(
        await a.call('POST', `/platform/v1/spaces/${spaceId}/export`, { token: tokenPeer }),
        403,
        'permission_denied',
      )
      refusedWith(
        await a.call('POST', `${here}/complete`, {
          token: tokenPeer,
          json: { signature: 'x', kid: 'k', key: {} },
        }),
        403,
        'permission_denied',
      )

      // The receipt is the other host's word about this bundle, and nothing else will do.
      const who = await nobody()
      const said = {
        type: 'space.migration.receipt',
        space_id: spaceId,
        bundle_sha256: second.sha256,
        from: manifest['from'],
        to: {
          host_domain: 'team-b.com',
          im_node_id: b.host.node_id,
          public_url: 'https://team-b.com',
        },
        issued_at: new Date().toISOString(),
      }
      const complete = (json: unknown): Promise<Answer> =>
        a.call('POST', `${here}/complete`, { token, json })
      refusedWith(
        await complete({ signature: 'not.a.token', kid: who.kid, key: who.key }),
        400,
        'invalid_params',
        { signature: 'not_signed' },
      )
      refusedWith(
        await complete({
          signature: await who.sign(said),
          kid: who.kid,
          key: { ...who.key, d: 'private' },
        }),
        400,
        'invalid_params',
        { key: 'not_a_signing_key' },
      )
      // A receipt about another bundle, another Space, or another host than the one the Space left.
      for (const changed of [
        { bundle_sha256: '0'.repeat(64) },
        { space_id: '0a1b2c3d-0000-4000-8000-00000000000f' },
        { from: { host_domain: 'team-z.com', im_node_id: b.host.node_id } },
        { from: { host_domain: 'team-a.com', im_node_id: b.host.node_id } },
        // Given before the bundle was: a receipt of something else, in the shape of this.
        { issued_at: '2020-01-01T00:00:00.000Z' },
      ])
        refusedWith(
          await complete({
            signature: await who.sign({ ...said, ...changed }),
            kid: who.kid,
            key: who.key,
          }),
          400,
          'invalid_params',
          { signature: 'about_another_space' },
        )
      // A document that is no receipt at all.
      refusedWith(
        await complete({
          signature: await who.sign({ hello: 'there' }),
          kid: who.kid,
          key: who.key,
        }),
        400,
        'invalid_params',
        { signature: 'not_a_receipt' },
      )
      // Signed with a key other than the one sent with it.
      refusedWith(
        await complete({
          signature: await who.sign(said),
          kid: who.kid,
          key: (await nobody()).key,
        }),
        400,
        'invalid_params',
        { signature: 'not_signed' },
      )
      // Nothing of the above changed anything: the Space is still leaving, and still here.
      expect(recordOf((await a.call('GET', here, { token })).body)['state']).toBe('leaving')

      // The other host takes the Space in, and gives the receipt for it.
      const nickThere = await b.account('nick')
      const receipt = await takenIn(b, await b.token(nickThere), second.bytes, {
        [nick.account_id]: nickThere.account_id,
      })
      const done = await complete({
        signature: receipt['signature'],
        kid: recordOf(receipt['key'])['kid'],
        key: receipt['key'],
      })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      expect(done.body).toEqual({
        space_id: spaceId,
        state: 'gone',
        to: said.to,
        from: manifest['from'],
        moved_at: receipt['issued_at'],
      })
      // Asked again, it says the same: a move that is completed is completed.
      expect(
        recordOf(
          (
            await complete({
              signature: receipt['signature'],
              kid: recordOf(receipt['key'])['kid'],
              key: receipt['key'],
            })
          ).body,
        )['moved_at'],
      ).toBe(receipt['issued_at'])

      // ---- Gone -----------------------------------------------------------------------------------
      const moved = {
        space_id: spaceId,
        to: said.to,
        from: manifest['from'],
        moved_at: receipt['issued_at'],
        bundle_sha256: second.sha256,
        receipt: receipt['signature'],
        key: receipt['key'],
      }
      // Whoever is in the Space and asks for it here — to read it or to write in it — is answered with
      // where it went, through the catalog and through the routes.
      for (const who of [token, tokenPeer]) {
        for (const [target, action, input] of [
          [space, 'space.tree', undefined],
          [pageUri, 'doc.read', undefined],
          [itemUri, 'work.read', undefined],
          [projectUri, 'work.create', { title: 'Not here' }],
          [pageUri, 'doc.patch_blocks', { ops: [{ op: 'insert', where: 'end', markdown: 'x' }] }],
        ] as const)
          refusedWith(await act(a, who, target, action, input), 409, 'space_host_mismatch', moved)
        refusedWith(
          await a.call('POST', `/platform/v1/spaces/${spaceId}/governance`, {
            token: who,
            json: { action: 'space.info' },
          }),
          409,
          'space_host_mismatch',
          moved,
        )
        // Not even what may be done is asked of it.
        refusedWith(
          await a.call('GET', `/platform/v1/actions/help?target=${encodeURIComponent(space)}`, {
            token: who,
          }),
          409,
          'space_host_mismatch',
          moved,
        )
      }
      // What was the owner's to ask is still the owner's to ask — and is answered about the move.
      const whereItWent = {
        space_id: spaceId,
        state: 'gone',
        moved: { to: said.to, from: manifest['from'], moved_at: receipt['issued_at'] },
      }
      refusedWith(
        await a.call('POST', `/platform/v1/spaces/${spaceId}/export`, { token }),
        409,
        'space_host_mismatch',
        moved,
      )
      refusedWith(
        await a.call('POST', `${here}/cancel`, { token }),
        409,
        'space_host_mismatch',
        moved,
      )
      // By the move's own address, and by the action CoWorker asks: where it went.
      const asked = await a.call('GET', here, { token })
      expect(asked.status).toBe(200)
      expect(asked.body).toEqual(whereItWent)
      expect(
        recordOf(recordOf((await act(a, token, space, 'space.migration_status')).body)['result']),
      ).toEqual(whereItWent)
      // Whoever else is in the Space is told that it is not theirs to ask, as they always were.
      for (const [answer, action] of [
        [
          await a.call('POST', `/platform/v1/spaces/${spaceId}/export`, { token: tokenPeer }),
          'space.migration',
        ],
        [await a.call('POST', `${here}/cancel`, { token: tokenPeer }), 'space.migration'],
        [await a.call('GET', here, { token: tokenPeer }), 'space.migration'],
        [await act(a, tokenPeer, space, 'space.migration_status'), 'space.migration_status'],
      ] as const)
        refusedWith(answer, 403, 'permission_denied', { action })
      // Somebody who was never in it is told no more than that it is not theirs.
      refusedWith(await act(a, tokenStranger, space, 'space.tree'), 404, 'not_found')
      // And the owner is told where it went, where the Space is listed.
      expect(
        listOf(recordOf((await a.call('GET', '/platform/v1/me', { token })).body)['spaces']).find(
          ({ space_id }) => space_id === spaceId,
        ),
      ).toMatchObject({
        moving: {
          state: 'gone',
          to: said.to,
          from: manifest['from'],
          moved_at: receipt['issued_at'],
        },
      })

      // What was in the Space is still on this host, behind the word that it moved: nothing was taken away.
      const after = await rowsOf(a, spaceId)
      for (const [table, rows] of Object.entries(kept))
        expect(after[table], table).toEqual(expect.arrayContaining(rows))
      expect(b.failures).toEqual([])
      expect(a.failures).toEqual([])
    } finally {
      await a.close()
      await b.close()
    }
  })

  it('is read by the editors that have it open as it leaves, written to again when it is given up, and let go once it has left', async () => {
    const a = await openMoveHost({ domain: 'team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com' })
    const server = await a.listen()
    const editors: Editor[] = []
    try {
      const nick = await a.account('nick')
      const { spaceId, page } = await fill(
        a,
        nick,
        await a.account('peer'),
        (await a.openSpace(nick, 'C Core Engineering Space')).space_id,
      )
      const token = await a.token(nick)
      const address = `${server.url}${COLLAB_PATH}`
      const name = collabDocumentName(spaceId, page.doc_id)
      const enter = async (): Promise<{ editor: Editor; answer: unknown }> => {
        const editor = await Editor.connect(address, name, token)
        editors.push(editor)
        return { editor, answer: await editor.next() }
      }
      /** The page as the host keeps it, as text. */
      const pageText = async (): Promise<string> => {
        const yDoc = new Y.Doc()
        Y.applyUpdate(yDoc, await a.platform.modules.doc.docs.stateOf(page.doc_id))
        return documentText(readDocument(yDoc).doc)
      }

      // An editor is let in to write.
      const first = await enter()
      expect(first.answer).toEqual({ kind: 'authenticated', scope: 'read-write' })
      await first.editor.synced()

      // The Space leaves. Whoever has a page of it open keeps the page and loses the pen — before anything
      // is read of it — and nothing of theirs is taken from that moment on.
      const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
      expect(exported.status).toBe(200)
      await exported.arrayBuffer()
      first.editor.write((copy) => wordsOf(copy, 0).insert(0, '只读的人写的。'))
      expect(await first.editor.next()).toEqual({ kind: 'status', saved: false })
      expect(first.editor.open).toBe(true)
      // And whoever opens it now is let in to read.
      const second = await enter()
      expect(second.answer).toEqual({ kind: 'authenticated', scope: 'readonly' })
      second.editor.close()

      // Given up, the pen is given back.
      expect(
        (await a.call('POST', `/platform/v1/spaces/${spaceId}/migration/cancel`, { token })).status,
      ).toBe(200)
      const third = await enter()
      expect(third.answer).toEqual({ kind: 'authenticated', scope: 'read-write' })
      await third.editor.synced()
      third.editor.write((copy) => wordsOf(copy, 0).insert(0, '又写的。'))
      // Hocuspocus 4 may send the save status before or after the update it echoes back.
      let saved = false
      let echoed = false
      for (;;) {
        const answer = await third.editor.next()
        if (answer.kind === 'closed') throw new Error(`The editor was let go: ${answer.reason}`)
        if (answer.kind === 'status') {
          expect(answer.saved).toBe(true)
          saved = true
        }
        if (answer.kind === 'update') echoed = true
        if (saved && echoed) break
      }
      await until(
        async () => (await a.platform.modules.doc.docs.get(page.doc_id))!.version > page.version,
      )
      first.editor.close()

      // It leaves for good: whoever has it open is let go, and nobody is let in.
      const again = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
      expect(again.status).toBe(200)
      const bundle = await bundleOf(again)
      third.editor.write((copy) => wordsOf(copy, 0).insert(0, '又没了。'))
      expect(await third.editor.next()).toEqual({ kind: 'status', saved: false })
      const nickThere = await b.account('nick')
      const receipt = await takenIn(b, await b.token(nickThere), bundle.bytes, {
        [nick.account_id]: nickThere.account_id,
      })
      const done = await a.call('POST', `/platform/v1/spaces/${spaceId}/migration/complete`, {
        token,
        json: {
          signature: receipt['signature'],
          kid: recordOf(receipt['key'])['kid'],
          key: receipt['key'],
        },
      })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      expect(await third.editor.waitClosed()).not.toBe('the socket closed')
      const last = await enter()
      expect(last.answer).toMatchObject({ kind: 'denied' })
      // And the page is what it was when it left: nothing sent while it was leaving was taken.
      expect(await pageText()).not.toContain('只读的人写的。')
      expect(await pageText()).not.toContain('又没了。')
      expect(await pageText()).toContain('又写的。')
      expect(a.failures).toEqual([])
    } finally {
      for (const editor of editors) editor.close()
      await server.close()
      await a.close()
      await b.close()
    }
  })

  it('is told of on the event channel, as it leaves, as it is given up, and as it is gone', async () => {
    const a = await openMoveHost({ domain: 'team-a.com' })
    const b = await openMoveHost({ domain: 'team-b.com', publicUrl: 'https://team-b.com' })
    const server = await a.listen()
    const followers: Listener[] = []
    try {
      const nick = await a.account('nick')
      const { spaceId } = await fill(
        a,
        nick,
        await a.account('peer'),
        (await a.openSpace(nick, 'C Core Engineering Space')).space_id,
      )
      const token = await a.token(nick)
      const follow = async (): Promise<Listener> => {
        const { listener, ready } = await Listener.enter(server.url, token)
        expect(ready).toMatchObject({ type: 'ready' })
        listener.send({ type: 'subscribe', space_ids: [spaceId] })
        expect(await listener.next()).toEqual({ type: 'subscribed', space_ids: [spaceId] })
        followers.push(listener)
        return listener
      }
      /** The next thing the channel says of the move — past whatever else it says of the Space. */
      const told = async (listener: Listener): Promise<Row> => {
        for (let waited = 0; waited < 200; waited++) {
          const frame = await Promise.race([
            listener.next(),
            new Promise<null>((done) => setTimeout(() => done(null), 25)),
          ])
          if (frame === null) break
          if (frame['type'] === 'migration') return frame
        }
        throw new Error('the channel said nothing of the move')
      }
      const owner = await follow()

      // It leaves: whoever follows it is told.
      const exported = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
      expect(exported.status).toBe(200)
      await exported.arrayBuffer()
      expect(await told(owner)).toEqual({
        type: 'migration',
        space_ids: [spaceId],
        state: 'leaving',
      })
      // Given up: told that too.
      expect(
        (await a.call('POST', `/platform/v1/spaces/${spaceId}/migration/cancel`, { token })).status,
      ).toBe(200)
      expect(await told(owner)).toEqual({ type: 'migration', space_ids: [spaceId], state: 'here' })

      // It leaves for good.
      const again = await a.fetch('POST', `/platform/v1/spaces/${spaceId}/export`, { token })
      const leaving = await bundleOf(again)
      expect(await told(owner)).toEqual({
        type: 'migration',
        space_ids: [spaceId],
        state: 'leaving',
      })
      const nickThere = await b.account('nick')
      const receipt = await takenIn(b, await b.token(nickThere), leaving.bytes, {
        [nick.account_id]: nickThere.account_id,
      })
      const done = await a.call('POST', `/platform/v1/spaces/${spaceId}/migration/complete`, {
        token,
        json: {
          signature: receipt['signature'],
          kid: recordOf(receipt['key'])['kid'],
          key: receipt['key'],
        },
      })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      // Whoever followed it is told that it is gone, and where it went.
      expect(await told(owner)).toEqual({
        type: 'migration',
        space_ids: [spaceId],
        state: 'gone',
        moved: {
          to: recordOf(receipt['to']),
          from: recordOf(receipt['from']),
          moved_at: receipt['issued_at'],
        },
      })
      // And whoever asks to follow it now is refused with the same.
      const late = await Listener.enter(server.url, token).then(({ listener }) => listener)
      followers.push(late)
      late.send({ type: 'subscribe', space_ids: [spaceId] })
      expect(await late.next()).toMatchObject({
        type: 'error',
        error: {
          code: 'space_host_mismatch',
          details: {
            space_id: spaceId,
            to: recordOf(receipt['to']),
            from: recordOf(receipt['from']),
          },
        },
        space_ids: [spaceId],
      })
      expect(a.failures).toEqual([])
    } finally {
      for (const follower of followers) follower.close()
      await server.close()
      await a.close()
      await b.close()
    }
  })
})
