/**
 * The drive of a Space: folders and files, the versions of a file, the rule a
 * folder states for what is inside it, how much a Space may keep, and what a
 * name may be (TC-SEC-06).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../../src/storage/index.js'
import { objectUri } from '../../src/uri.js'
import { ADMIN, AGENT, AGENT2, GENERAL, NICK, OTHER, OUTSIDER, SPACE, actor } from './harness.js'
import { openModules, type ModulesHarness } from './harness.js'

let h: ModulesHarness
beforeEach(async () => {
  h = await openModules()
})
afterEach(async () => {
  await h.close()
})

const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'passed'
  } catch (thrown) {
    return thrown
  }
}

const admin = actor(ADMIN)
const bytes = (text: string) => new TextEncoder().encode(text)
const uriOf = (nodeId: string) => objectUri('drive', SPACE, nodeId)
/** The first bytes of a PNG, and nothing after them that is text. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3])

const folder = (name: string, extra: Record<string, unknown> = {}) =>
  h.modules.drive.drive.createFolder(actor(NICK), { space_id: SPACE, name, ...extra })

const upload = (name: string, data: Uint8Array, extra: Record<string, unknown> = {}) =>
  h.modules.drive.drive.upload(actor(AGENT), { space_id: SPACE, name, data, ...extra })

describe('a name', () => {
  it('is one path segment, and nothing a host would write somewhere else (TC-SEC-06)', async () => {
    const refused: Array<[string, string]> = [
      ['../etc/passwd', 'not_a_name'],
      ['..', 'not_a_name'],
      ['.', 'not_a_name'],
      ['a/b', 'not_a_name'],
      ['a\\b', 'not_a_name'],
      ['..\\..\\win.ini', 'not_a_name'],
      ['trailing.', 'not_a_name'],
      ['trailing ', 'not_a_name'],
      [' leading space', 'not_a_name'],
      ['nul\u0000byte', 'not_a_name'],
      ['line\u001fbreak', 'not_a_name'],
      ['hide\u200bdirection', 'invisible_characters'],
      ['\u202egnp.exe', 'invisible_characters'],
      ['', 'not_a_name'],
      ['x'.repeat(256), 'not_a_name'],
      ['CON', 'reserved'],
      ['nul.txt', 'reserved'],
      ['COM1', 'reserved'],
      ['lpt9.log', 'reserved'],
    ]
    for (const [name, reason] of refused) {
      expect(await outcome(() => folder(name)), name).toMatchObject({
        code: 'invalid_params',
        details: { name: reason },
      })
      expect(await outcome(() => upload(name, bytes('x'))), name).toMatchObject({
        code: 'invalid_params',
        details: { name: reason },
      })
    }
    expect(await outcome(() => folder(42 as never))).toMatchObject({
      code: 'invalid_params',
      details: { name: 'not_text' },
    })
    // What a name may be: anything else, in any script, with its dots where it wants them.
    for (const name of ['报告 2026.md', 'console', 'a.b.c', '.env', 'C# notes', 'x'.repeat(255)])
      expect((await folder(name)).name).toBe(name)
    // Nothing was written by what was refused.
    expect(await h.modules.drive.drive.list(admin, { space_id: SPACE })).toHaveLength(6)
  })

  it('says one media type, and nothing that could be read as a header', async () => {
    const kept = await upload('a.md', bytes('# A'), { mime_type: 'Text/Markdown' })
    expect(kept.mime_type).toBe('text/markdown')
    expect(
      await outcome(() =>
        upload('b.md', bytes('x'), { mime_type: 'text/markdown; charset=utf-8' }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { mime_type: 'not_a_media_type' } })
    expect(
      await outcome(() =>
        upload('c.md', bytes('x'), { mime_type: 'text/markdown\r\nSet-Cookie: a=b' }),
      ),
    ).toMatchObject({ code: 'invalid_params' })
    // With no media type said, the first bytes of the file are looked at.
    expect((await upload('plain.txt', bytes('just words'))).mime_type).toBe('text/plain')
    expect((await upload('shot.png', PNG)).mime_type).toBe('image/png')
  })
})

describe('folders and files', () => {
  it('are made by whoever may edit where they go, and a name is taken only once in a folder', async () => {
    const docs = await folder('docs')
    const notes = await upload('notes.md', bytes('# Notes\nHello.'), {
      parent_id: docs.node_id,
      mime_type: 'text/markdown',
    })
    expect(notes).toMatchObject({
      kind: 'file',
      version: 1,
      parent_id: docs.node_id,
      latest_sha256: sha256Hex(bytes('# Notes\nHello.')),
      created_by: AGENT.account_id,
    })
    expect(
      await outcome(() => upload('notes.md', bytes('# Other notes'), { parent_id: docs.node_id })),
    ).toMatchObject({ code: 'block_or_version_conflict', details: { name: 'taken' } })
    // The same name in another folder, or in the root, is another file.
    expect((await upload('notes.md', bytes('# Root notes'))).parent_id).toBeNull()
    // A file is not a folder.
    expect(await outcome(() => folder('inside', { parent_id: notes.node_id }))).toMatchObject({
      code: 'invalid_params',
      details: { parent_id: 'not_a_folder' },
    })
    // A folder of another Space is not found, and is not said to be there.
    expect(
      await outcome(() => folder('inside', { parent_id: 'drv_01HZX0ELSEWHERE000000000' })),
    ).toMatchObject({ code: 'not_found' })
    // Read as a person reads a folder: the folders, then the files, each as their names read.
    expect(
      (await h.modules.drive.drive.list(admin, { space_id: SPACE })).map(({ name }) => name),
    ).toEqual(['docs', 'notes.md'])
    expect(
      (await h.modules.drive.drive.list(admin, { space_id: SPACE, parent_id: docs.node_id })).map(
        ({ name }) => name,
      ),
    ).toEqual(['notes.md'])
  })

  it('keep every version of a file, each by the hash of its bytes', async () => {
    const notes = await upload('notes.md', bytes('first'), { mime_type: 'text/markdown' })
    const firstHash = notes.latest_sha256!
    const second = await h.modules.drive.drive.newVersion(actor(OTHER), notes.node_id, {
      data: bytes('second'),
    })
    expect(second).toMatchObject({ version: 2, size_bytes: 6, updated_by: OTHER.account_id })
    // A version that says no media type leaves the file as it was said to be.
    expect(second.mime_type).toBe('text/markdown')
    expect(await h.modules.drive.drive.versions(admin, notes.node_id)).toMatchObject([
      { version: 1, sha256: firstHash },
      { version: 2, sha256: sha256Hex(bytes('second')) },
    ])
    const { bytes: content } = await h.modules.drive.drive.content(admin, notes.node_id)
    expect(new TextDecoder().decode(content!)).toBe('second')
    // Both versions still hold what they are: neither blob can be removed.
    expect(await h.kernel.repos.blobs.delete(SPACE, firstHash)).toBe(false)
    expect(await h.kernel.repos.blobs.delete(SPACE, second.latest_sha256!)).toBe(false)
    // A folder has no versions, and no content.
    const docs = await folder('docs')
    expect(
      await outcome(() =>
        h.modules.drive.drive.newVersion(admin, docs.node_id, { data: bytes('x') }),
      ),
    ).toMatchObject({
      code: 'invalid_params',
      details: { node_id: 'not_a_file' },
    })
  })

  it('are renamed and moved, and a folder is not put inside itself', async () => {
    const outer = await folder('outer')
    const inner = await folder('inner', { parent_id: outer.node_id })
    const notes = await upload('notes.md', bytes('# Notes'))
    expect(
      await h.modules.drive.drive.update(actor(AGENT), notes.node_id, {
        name: 'README.md',
        parent_id: inner.node_id,
      }),
    ).toMatchObject({
      name: 'README.md',
      parent_id: inner.node_id,
      updated_by: AGENT.account_id,
    })
    expect((await h.modules.drive.drive.get(admin, inner.node_id)).kind).toBe('folder')
    expect(
      (await h.modules.drive.drive.list(admin, { space_id: SPACE, parent_id: inner.node_id })).map(
        ({ name }) => name,
      ),
    ).toEqual(['README.md'])
    // Into itself, or into something that is inside it.
    for (const parentId of [outer.node_id, inner.node_id])
      expect(
        await outcome(() =>
          h.modules.drive.drive.update(admin, outer.node_id, { parent_id: parentId }),
        ),
      ).toMatchObject({ code: 'invalid_params', details: { parent_id: 'inside_itself' } })
    expect(
      await outcome(() =>
        h.modules.drive.drive.update(admin, inner.node_id, { parent_id: inner.node_id }),
      ),
    ).toMatchObject({
      code: 'invalid_params',
      details: { parent_id: 'inside_itself' },
    })
    // Onto a name that is taken where it goes.
    await upload('README.md', bytes('# Another'), { parent_id: outer.node_id })
    expect(
      await outcome(() =>
        h.modules.drive.drive.update(admin, inner.node_id, { name: 'README.md' }),
      ),
    ).toMatchObject({ code: 'block_or_version_conflict', details: { name: 'taken' } })
  })

  it('are removed with what is inside them, and stop holding what they kept', async () => {
    const docs = await folder('docs')
    const notes = await upload('notes.md', bytes('# Notes'), { parent_id: docs.node_id })
    const firstHash = notes.latest_sha256!
    const secondHash = sha256Hex(bytes('# Notes, again'))
    await h.modules.drive.drive.newVersion(admin, notes.node_id, { data: bytes('# Notes, again') })
    // Someone who may only read does not remove.
    const readOnly = await folder('read-only', { default_member_permission: 'view' })
    const there = await h.modules.drive.drive.upload(admin, {
      space_id: SPACE,
      parent_id: readOnly.node_id,
      name: 'there.md',
      data: bytes('# There'),
    })
    expect(
      await outcome(() => h.modules.drive.drive.remove(actor(AGENT2), there.node_id)),
    ).toMatchObject({
      code: 'permission_denied',
      details: { action: 'edit' },
    })
    // The folder, and what was inside it.
    expect(await h.modules.drive.drive.remove(admin, docs.node_id)).toEqual({ removed: 2 })
    expect(await h.kernel.repos.drive.getNode(notes.node_id)).toBeUndefined()
    expect(await h.kernel.repos.drive.listVersions(notes.node_id)).toEqual([])
    // Nothing holds either version's bytes any more, and each can be removed.
    expect(await h.kernel.repos.blobs.delete(SPACE, firstHash)).toBe(true)
    expect(await h.kernel.repos.blobs.delete(SPACE, secondHash)).toBe(true)
    // An account that may not see a node is told nothing about it but that.
    const card = (
      await h.kernel.modules.resolveCards([uriOf(readOnly.node_id)], actor(OUTSIDER))
    )[0]
    expect(card).toEqual({ object_uri: uriOf(readOnly.node_id), state: 'forbidden' })
    expect(await h.kernel.repos.drive.getNode(there.node_id)).toBeDefined()
  })
})

describe('the rule a folder states', () => {
  it('stands for the folder and for what is inside it, down to the next folder that states one', async () => {
    const core = await folder('core', {
      access_tags: ['tag_core'],
      default_member_permission: 'edit',
    })
    const inside = await upload('inside.md', bytes('# Inside'), { parent_id: core.node_id })
    const nested = await folder('nested', { parent_id: core.node_id })
    const deep = await upload('deep.md', bytes('# Deep'), { parent_id: nested.node_id })
    await folder('open')
    await upload('everyones.md', bytes('# Everyones'))

    // A member without the Tag sees neither the folder nor what is in it.
    expect(
      await outcome(() => h.modules.drive.drive.get(actor(AGENT2), core.node_id)),
    ).toMatchObject({ code: 'permission_denied' })
    expect(
      await outcome(() => h.modules.drive.drive.get(actor(AGENT2), deep.node_id)),
    ).toMatchObject({ code: 'permission_denied' })
    expect(
      (await h.modules.drive.drive.list(actor(AGENT2), { space_id: SPACE })).map(
        ({ name }) => name,
      ),
    ).toEqual(['open', 'everyones.md'])
    // Whoever holds the Tag does, a person and an agent alike.
    expect(await h.modules.drive.drive.may(actor(OTHER), SPACE, deep.node_id, 'edit')).toBe(true)
    expect(await h.modules.drive.drive.may(actor(AGENT), SPACE, deep.node_id, 'edit')).toBe(true)
    expect(await h.kernel.access.can(actor(OTHER), uriOf(deep.node_id), 'view')).toBe(true)
    expect(await h.kernel.access.can(actor(AGENT2), uriOf(inside.node_id), 'view')).toBe(false)
    // The rule is read as it is now, not as it was.
    await h.modules.drive.drive.update(admin, core.node_id, { access_tags: [] })
    expect(await h.modules.drive.drive.may(actor(AGENT2), SPACE, inside.node_id, 'edit')).toBe(true)
  })

  it('is what the folder states and not the file: a file inherits, whoever may see the folder may change what is in it', async () => {
    const readOnly = await folder('read-only', {
      default_member_permission: 'view',
      tag_permissions: { tag_core: 'edit' },
    })
    // Whoever holds the Tag may put things in it; another member may only read.
    expect(
      await outcome(() => upload('theirs.md', bytes('# Theirs'), { parent_id: readOnly.node_id })),
    ).toBe('passed')
    expect(
      await outcome(() =>
        h.modules.drive.drive.upload(actor(AGENT2), {
          space_id: SPACE,
          parent_id: readOnly.node_id,
          name: 'not-theirs.md',
          data: bytes('# No'),
        }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'edit' } })
    // A grant on one file does not reach its folder.
    const theirs = await h.kernel.repos.drive.childNamed(SPACE, readOnly.node_id, 'theirs.md')
    await h.grant(uriOf(theirs!.node_id), { account: AGENT2.account_id }, 'edit')
    expect(await h.kernel.access.can(actor(AGENT2), uriOf(theirs!.node_id), 'edit')).toBe(true)
    expect(await h.kernel.access.can(actor(AGENT2), uriOf(readOnly.node_id), 'edit')).toBe(false)
    // A folder's rule names Tags the Space has.
    expect(await outcome(() => folder('bad', { access_tags: ['tag_nowhere'] }))).toMatchObject({
      code: 'invalid_params',
      details: { access_tags: 'unknown_tag' },
    })
  })

  it('requires edit on the destination folder when moving, and admin to set or change folder access rules', async () => {
    const restricted = await folder('restricted', {
      access_tags: ['tag_core'],
      default_member_permission: 'edit',
    })
    const open = await folder('open-src')
    const mine = await h.modules.drive.drive.upload(actor(AGENT2), {
      space_id: SPACE,
      parent_id: open.node_id,
      name: 'mine.txt',
      data: bytes('hello'),
    })
    // AGENT2 has edit on open-src but NO access to restricted: moving into restricted must be denied.
    expect(
      await outcome(() =>
        h.modules.drive.drive.update(actor(AGENT2), mine.node_id, {
          parent_id: restricted.node_id,
        }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'edit' } })
    expect((await h.kernel.repos.drive.getNode(mine.node_id))?.parent_id).toBe(open.node_id)

    // Non-admin member cannot lock down a folder's access rules on create or update.
    expect(
      await outcome(() =>
        h.modules.drive.drive.createFolder(actor(OTHER), {
          space_id: SPACE,
          name: 'locked-by-member',
          access_tags: ['tag_core'],
        }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'admin' } })
    expect(
      await outcome(() =>
        h.modules.drive.drive.update(actor(OTHER), open.node_id, {
          default_member_permission: 'view',
        }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'admin' } })
  })
})

describe('how much a Space keeps', () => {
  it('is refused as too large a file, or too much for the Space, before anything is written', async () => {
    const tight = await openModules({ drive: { limits: { maxFileBytes: 10, maxSpaceBytes: 25 } } })
    try {
      const drive = tight.modules.drive.drive
      const put = (who: ReturnType<typeof actor>, name: string, data: Uint8Array) =>
        drive.upload(who, { space_id: SPACE, name, data })
      const node = async (name: string) =>
        (await tight.kernel.repos.drive.childNamed(SPACE, null, name))!
      expect(await outcome(() => put(actor(AGENT), 'big.md', bytes('x'.repeat(11))))).toMatchObject(
        {
          code: 'payload_too_large',
          details: { limit: 'file', max_bytes: 10 },
        },
      )
      expect(await tight.kernel.repos.drive.childNamed(SPACE, null, 'big.md')).toBeUndefined()
      for (const name of ['a.md', 'b.md']) await put(actor(AGENT), name, bytes('x'.repeat(10)))
      // Twenty bytes are kept of twenty-five: ten more are too much for the Space.
      expect(await outcome(() => put(actor(AGENT), 'c.md', bytes('x'.repeat(10))))).toMatchObject({
        code: 'payload_too_large',
        details: { limit: 'space', max_bytes: 25, used_bytes: 20 },
      })
      // A version that is smaller than what it replaces frees room, and what is kept is counted again.
      await drive.newVersion(actor(AGENT), (await node('a.md')).node_id, {
        data: bytes('x'.repeat(5)),
      })
      expect(
        await outcome(async () =>
          drive.newVersion(actor(AGENT), (await node('b.md')).node_id, {
            data: bytes('x'.repeat(16)),
          }),
        ),
      ).toMatchObject({ code: 'payload_too_large', details: { limit: 'file', max_bytes: 10 } })
      await put(actor(AGENT), 'c.md', bytes('x'.repeat(10)))
      expect(await tight.kernel.repos.drive.usage(SPACE)).toBe(25)
      await drive.remove(actor(AGENT), (await node('c.md')).node_id)
      await drive.newVersion(actor(AGENT), (await node('b.md')).node_id, {
        data: bytes('x'.repeat(9)),
      })
      expect(await tight.kernel.repos.drive.usage(SPACE)).toBe(14)
      expect((await tight.kernel.repos.drive.listFiles(SPACE)).map(({ name }) => name)).toEqual([
        'a.md',
        'b.md',
      ])
    } finally {
      await tight.close()
    }
  })
})

describe('a file made from what the Space already keeps', () => {
  it('is made by the hash of bytes that are the Space’s own, and linked to where it came from', async () => {
    const data = PNG
    const blob = await h.kernel.repos.blobs.put(SPACE, data, 'image/png')
    const shot = await h.modules.drive.drive.archiveFromIm(actor(OTHER), {
      space_id: SPACE,
      name: 'shot.png',
      sha256: blob.sha256.toUpperCase(),
      source_uri: GENERAL,
    })
    expect(shot).toMatchObject({
      kind: 'file',
      latest_sha256: blob.sha256,
      mime_type: 'image/png',
      size_bytes: data.byteLength,
    })
    const edges = (await h.modules.drive.drive.links(admin, shot.node_id)).edges
    expect(edges.map(({ relation, other_uri }) => ({ relation, other_uri }))).toEqual([
      { relation: 'derived_from', other_uri: GENERAL },
    ])
    expect(
      await outcome(() =>
        h.modules.drive.drive.archiveFromIm(actor(OTHER), {
          space_id: SPACE,
          name: 'nowhere.png',
          sha256: sha256Hex(bytes('never uploaded')),
        }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { sha256: 'not_uploaded' } })
    expect(
      await outcome(() =>
        h.modules.drive.drive.archiveFromIm(actor(OTHER), {
          space_id: SPACE,
          name: 'bad.png',
          sha256: 'nothash',
        }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { sha256: 'not_a_sha256' } })
  })

  it('refuses archiving a blob held only by an object the caller cannot view, or from an unreadable source_uri', async () => {
    const secretFolder = await folder('secret', { access_tags: ['tag_core'] })
    const secretFile = await h.modules.drive.drive.upload(actor(OTHER), {
      space_id: SPACE,
      parent_id: secretFolder.node_id,
      name: 'payroll.txt',
      data: bytes('top-secret-payroll-bytes'),
    })
    // AGENT2 cannot see secretFolder/secretFile, so archiving its sha256 into root must fail.
    expect(
      await outcome(() =>
        h.modules.drive.drive.archiveFromIm(actor(AGENT2), {
          space_id: SPACE,
          name: 'stolen.txt',
          sha256: secretFile.latest_sha256!,
        }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { sha256: 'not_uploaded' } })

    // Archiving a fresh IM blob while naming an unreadable source_uri (room_core) must be denied.
    const fresh = await h.kernel.repos.blobs.put(SPACE, bytes('core-only-attachment'), 'text/plain')
    expect(
      await outcome(() =>
        h.modules.drive.drive.archiveFromIm(actor(AGENT2), {
          space_id: SPACE,
          name: 'from-core.txt',
          sha256: fresh.sha256,
          source_uri: 'obj:im:team:room_core',
        }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'view' } })
  })
})

describe('a node as every collaborator reads it', () => {
  it('is the words of a small text file, and what is known about any other file', async () => {
    const notes = await upload('notes.md', bytes('# Notes\n\n- first\n- second'), {
      mime_type: 'text/markdown',
    })
    const shown = await h.modules.drive.projectObject(actor(AGENT2), uriOf(notes.node_id), {})
    expect(shown).toMatchObject({
      object_uri: uriOf(notes.node_id),
      module: 'drive',
      version: 1,
      mode: 'full',
      truncated: false,
    })
    expect(shown.body_markdown).toBe('# Notes\n\n- first\n- second')
    expect(shown.frontmatter).toMatchObject({
      uri: uriOf(notes.node_id),
      kind: 'file',
      name: 'notes.md',
      mime_type: 'text/markdown',
      size_bytes: notes.size_bytes,
      sha256: notes.latest_sha256,
      parent_id: null,
      updated_by: '@coworker-agnt@team-a.com',
    })
    const shot = await upload('shot.png', PNG)
    const binary = await h.modules.drive.projectObject(actor(AGENT2), uriOf(shot.node_id), {})
    expect(binary.body_markdown).toMatch(/^<!-- binary size_bytes=\d+ sha256=[0-9a-f]{64} -->$/)
    const docs = await folder('docs')
    await h.modules.drive.drive.update(actor(AGENT), notes.node_id, { parent_id: docs.node_id })
    const listing = await h.modules.drive.projectObject(actor(AGENT2), uriOf(docs.node_id), {
      include: ['backlinks', 'external_links'],
    })
    expect(listing.body_markdown).toContain(`<!-- node:${notes.node_id} -->`)
    expect(listing.body_markdown).toContain('- file notes.md size_bytes=')
    expect(listing.body_markdown).toContain('<!-- backlinks -->')
    expect(listing.body_markdown).toContain('<!-- external_links -->')
  })

  it('shows on a card its name and how large it is, and nothing to whoever may not see it', async () => {
    const notes = await upload('notes.md', bytes('# Notes'))
    const docs = await folder('docs', { access_tags: ['tag_core'] })
    const uri = uriOf(notes.node_id)
    expect((await h.kernel.modules.resolveCards([`${uri}#blk_0002`], actor(AGENT)))[0]).toEqual({
      object_uri: uri,
      state: 'ok',
      module: 'drive',
      title: 'notes.md',
      // How large it is, and what it was said to be.
      subtitle: '7 B text/plain',
      badges: ['file'],
      security_tier: 'tier1_workspace',
      updated_at: expect.any(String),
    })
    // A passage of a file is the file: the card is the file's, as the object itself.
    expect(
      (await h.kernel.modules.resolveCards([`${uri}#blk_0002`], actor(AGENT)))[0]?.object_uri,
    ).toBe(uri)
    const folderCard = (await h.kernel.modules.resolveCards([uriOf(docs.node_id)], actor(AGENT)))[0]
    expect(folderCard).toMatchObject({ state: 'ok', title: 'docs', badges: ['folder'] })
    expect('subtitle' in folderCard!).toBe(false)
    for (const who of [AGENT2, OUTSIDER]) {
      const card = (await h.kernel.modules.resolveCards([uriOf(docs.node_id)], actor(who)))[0]
      expect(card).toEqual({ object_uri: uriOf(docs.node_id), state: 'forbidden' })
      expect(JSON.stringify(card)).not.toContain('docs')
    }
    expect(
      await outcome(() => h.modules.drive.projectObject(actor(AGENT2), uriOf(docs.node_id), {})),
    ).toMatchObject({
      code: 'permission_denied',
    })
  })
})
