/**
 * The action catalog, asked of a Space and of its documents: what every
 * caller asks for, answered the same to a person and to an agent, and only
 * with what the one asking may see.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccountRecord } from '../../src/account.js'
import { isPlatformError } from '../../src/errors.js'
import type { ActionHelp } from '../../src/host/actions.js'
import {
  ADMIN,
  AGENT,
  AGENT2,
  CORE_ROOM,
  GENERAL,
  NODE,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
  field,
  listOf,
  openHost,
  recordOf,
  type HostHarness,
  type Json,
} from './harness.js'

let h: HostHarness
beforeEach(async () => {
  h = await openHost()
  // A Space is a chat before it is a platform Space: its owner turns the rest on.
  await h.call('POST', `/platform/v1/spaces/${SPACE}/enable-platform`, {
    token: await h.token(NICK),
  })
})
afterEach(async () => {
  await h.close()
})

const run = (who: AccountRecord, target: string, action: string, input?: unknown): Promise<Json> =>
  h.platform.actions
    .run(h.platform.scope, actor(who), { target, action, input })
    .then((result) => recordOf(result))

/** What a refused action threw; `passed` when it was not refused. */
const outcome = async (work: () => Promise<unknown>): Promise<unknown> => {
  try {
    await work()
    return 'passed'
  } catch (thrown) {
    return thrown
  }
}
const codeOf = async (work: () => Promise<unknown>): Promise<unknown> => {
  const thrown = await outcome(work)
  return isPlatformError(thrown) ? thrown.code : thrown
}
const help = (who: AccountRecord, target: string): Promise<ActionHelp> =>
  run(who, target, 'help') as unknown as Promise<ActionHelp>
const names = (asked: ActionHelp) => asked.actions.map(({ name }) => name)
const only = (admin: string[]) =>
  admin.filter((name) => /project\.create|preview_by_tags|grant\.|webhook\./.test(name))
const blockId = (body: unknown): string => {
  const found = /<!-- blk:([A-Za-z0-9_-]+) -->/.exec(String(body))
  if (!found) throw new Error(`no block in: ${String(body)}`)
  return found[1]!
}

describe('help', () => {
  it('tells each account what it may do with a Space, and nothing of what it may not', async () => {
    const owner = await help(NICK, `space:${SPACE}`)
    expect(owner.target).toBe(`space:${SPACE}`)
    expect(owner.role).toBe('owner')
    expect(names(owner)).toEqual(
      expect.arrayContaining([
        'space.info',
        'space.tree',
        'space.search',
        'space.project.create',
        'space.preview_by_tags',
        'space.grant.set',
        'space.webhook.register',
      ]),
    )
    const member = await help(OTHER, `space:${SPACE}`)
    expect(member.role).toBe('member')
    expect(names(member)).toEqual(
      expect.arrayContaining([
        'space.info',
        'space.members.list',
        'space.tree',
        'space.search',
        'space.doc.create',
        'space.project.list',
        'space.drive.create_folder',
      ]),
    )
    expect(only(names(owner))).not.toEqual([])
    for (const name of only(names(owner))) expect(names(member)).not.toContain(name)
    // Whoever is not in the Space is told it is not here.
    expect(await codeOf(() => run(OUTSIDER, `space:${SPACE}`, 'help'))).toBe('not_found')
  })

  it('is data: a name, whether it writes, and what it takes', async () => {
    const asked = await help(OTHER, `space:${SPACE}`)
    for (const action of asked.actions) {
      expect(Object.keys(action).sort()).toEqual(['name', 'params', 'writes'])
      expect(action.name).toMatch(/^[a-z]+\.[a-z_.]+$/)
      for (const param of action.params) {
        expect(Object.keys(param).sort()).toEqual(expect.arrayContaining(['name', 'type']))
        expect(['string', 'number', 'boolean', 'object', 'array']).toContain(param.type)
        expect(
          Object.keys(param).every((key) => ['name', 'type', 'values', 'required'].includes(key)),
        ).toBe(true)
      }
    }
    const patch = asked.actions.find(({ name }) => name === 'space.doc.create')
    expect(patch?.writes).toBe(true)
    expect(patch?.params.map(({ name }) => name)).toEqual([
      'title',
      'markdown',
      'collection_id',
      'parent_doc_id',
      'kind',
    ])
    expect(patch?.params[0]?.required).toBe(true)
  })

  it('tells a person and an agent the same thing when they hold the same Tags', async () => {
    const person = await help(OTHER, CORE_ROOM)
    const agent = await help(AGENT, CORE_ROOM)
    expect(person.role).toBeUndefined()
    expect(person.permissions).toEqual(['view', 'comment'])
    expect(agent.permissions).toEqual(person.permissions)
    expect(names(agent)).toEqual(names(person))
    // Neither rewrites a chat through the platform: the one thing asked of a chat that writes is saying something in it.
    expect(names(person)).toEqual(['im.read', 'im.messages', 'im.send', 'im.links'])
  })

  it('lists on an object only what the account holds there', async () => {
    const member = await help(OTHER, GENERAL)
    expect(names(member)).toEqual(['im.read', 'im.messages', 'im.send', 'im.links'])
    // A member who does not pass a chat's Tags holds nothing in it.
    const outside = await help(AGENT2, CORE_ROOM)
    expect(outside.permissions).toEqual([])
    expect(outside.actions).toEqual([])
    // An address that is no address is refused as such.
    expect(await codeOf(() => run(NICK, 'team', 'help'))).toBe('invalid_params')
  })
})

describe('a Space', () => {
  it('says what it is, and who is in it when it shows its members', async () => {
    const info = await run(OTHER, `space:${SPACE}`, 'space.info')
    expect(info['name']).toBe('Core Engineering Space')
    expect(info['role']).toBe('member')
    expect(info['host_domain']).toBe(`${NODE}.local`)
    expect(info['enabled_modules']).toEqual(['im', 'doc', 'work', 'drive'])
    expect(listOf(info['tags']).map(({ tag_id }) => tag_id)).toEqual(['tag_core', 'tag_docs'])

    const members = await run(OTHER, `space:${SPACE}`, 'space.members.list')
    expect(
      listOf(members['members'])
        .map(({ role }) => role)
        .sort(),
    ).toEqual(['admin', 'member', 'member', 'member', 'owner'])
    // A Space may hide who is in it. Its admins are still told.
    h.space.members_visible = false
    expect(await codeOf(() => run(OTHER, `space:${SPACE}`, 'space.members.list'))).toBe(
      'permission_denied',
    )
    expect(
      listOf((await run(NICK, `space:${SPACE}`, 'space.members.list'))['members']),
    ).toHaveLength(5)
    expect((await help(OTHER, `space:${SPACE}`)).actions.map(({ name }) => name)).not.toContain(
      'space.members.list',
    )
  })

  it('names the accounts a member reads in it, whether or not the Space shows who is in it', async () => {
    h.space.members_visible = false
    const said = await run(OTHER, `space:${SPACE}`, 'space.members.describe', {
      account_ids: [NICK.account_id, ADMIN.account_id, NICK.account_id, 'acc_nobody_here'],
    })
    const accounts = listOf(said['accounts'])
    expect(accounts.map(({ handle }) => handle).sort()).toEqual([ADMIN.handle, NICK.handle].sort())
    // What anybody may read of an account, and nothing else: no kind, no status, no credential.
    expect(Object.keys(accounts[0]!).sort()).toEqual([
      'account_id',
      'avatar_url',
      'display_name',
      'handle',
      'home_domain',
    ])
    expect(
      await codeOf(() =>
        run(OTHER, `space:${SPACE}`, 'space.members.describe', { account_ids: 'nick' }),
      ),
    ).toBe('invalid_params')
  })

  it('shows each account the tree as that account may see it', async () => {
    const page = await run(NICK, `space:${SPACE}`, 'space.doc.create', { title: 'Onboarding' })
    const project = await run(ADMIN, `space:${SPACE}`, 'space.project.create', {
      project_key: 'core',
      name: 'Core',
    })
    const folder = await run(OTHER, `space:${SPACE}`, 'space.drive.create_folder', {
      name: 'specs',
    })

    const tree = await run(OTHER, `space:${SPACE}`, 'space.tree')
    expect(
      listOf(tree['rooms'])
        .map(({ uri }) => uri)
        .sort(),
    ).toEqual([CORE_ROOM, GENERAL].sort())
    expect(listOf(tree['pages']).map(({ title }) => title)).toEqual(['Onboarding'])
    expect(listOf(tree['projects']).map(({ project_key }) => project_key)).toEqual(['CORE'])
    expect(listOf(tree['drive']).map(({ name }) => name)).toEqual(['specs'])
    expect(field(listOf(tree['projects'])[0], 'permissions')).toEqual([
      'view',
      'comment',
      'suggest',
      'edit',
    ])

    // A member who does not pass a chat's Tags does not see the chat — and it is not counted.
    const theirs = await run(AGENT2, `space:${SPACE}`, 'space.tree')
    expect(listOf(theirs['rooms']).map(({ uri }) => uri)).toEqual([GENERAL])
    expect(field(listOf(theirs['rooms'])[0], 'permissions')).toEqual(['view', 'comment'])
    expect(field(listOf(theirs['projects'])[0], 'permissions')).toEqual([
      'view',
      'comment',
      'suggest',
      'edit',
    ])
    expect(project['project_key']).toBe('CORE')
    expect(folder['name']).toBe('specs')
    expect(field(page, 'uri')).toMatch(/^obj:doc:team:doc_/)
    // Whoever is not in the Space is told it is not here.
    expect(await codeOf(() => run(OUTSIDER, `space:${SPACE}`, 'space.tree'))).toBe('not_found')
  })

  it('includes a restricted collection document in space.tree when the member holds an explicit object grant', async () => {
    await h.store.repos.docs.putCollection({
      collection_id: 'col_restricted',
      space_id: SPACE,
      name: 'Restricted',
      icon: null,
      access_tags: ['tag_core'],
      tag_match_mode: 'any',
      default_member_permission: 'edit',
      tag_permissions: {},
      sort_order: 0,
      created_by: NICK.account_id,
      created_at: '2026-12-12T09:00:00.000Z',
    })
    const secret = await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      collection_id: 'col_restricted',
      title: 'Secret Note',
      markdown: 'Private',
    })
    const shared = await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      collection_id: 'col_restricted',
      title: 'Shared With Agent2',
      markdown: 'Explicitly shared',
    })
    await run(ADMIN, `space:${SPACE}`, 'space.grant.set', {
      object_uri: `obj:doc:${SPACE}:${shared.doc_id}`,
      principal_type: 'account',
      principal_id: AGENT2.account_id,
      permission: 'view',
      override_mode: 'grant',
    })
    const tree = await run(AGENT2, `space:${SPACE}`, 'space.tree')
    const cols = listOf(tree['collections'])
    expect(cols).toHaveLength(1)
    expect(listOf(cols[0]!['documents']).map(({ title }) => title)).toEqual(['Shared With Agent2'])
    expect(secret.doc_id).toBeTruthy()
  })

  it('indexes object_links backlinks when im.send mentions a document URI', async () => {
    const doc = await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      title: 'Spec',
      markdown: 'Hello',
    })
    const docUri = `obj:doc:${SPACE}:${doc.doc_id}`
    await run(OTHER, GENERAL, 'im.send', { text: `Please check ${docUri}` })
    const links = await run(OTHER, docUri, 'doc.links')
    expect(listOf(links['edges'])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          direction: 'in',
          relation: 'mentions',
          other_uri: GENERAL,
        }),
      ]),
    )
  })

  it('finds what an account may see, and says nothing of the rest', async () => {
    await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      title: 'Release checklist',
      markdown: 'Tag the release',
    })
    await h.store.repos.docs.putCollection({
      collection_id: 'col_core',
      space_id: SPACE,
      name: 'Core',
      icon: null,
      access_tags: ['tag_core'],
      tag_match_mode: 'any',
      default_member_permission: 'edit',
      tag_permissions: {},
      sort_order: 0,
      created_by: NICK.account_id,
      created_at: '2026-12-12T09:00:00.000Z',
    })
    await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      collection_id: 'col_core',
      title: 'Release internals',
      markdown: 'The key rotation',
    })

    const found = await run(OTHER, `space:${SPACE}`, 'space.search', { q: 'Release' })
    expect(listOf(found['hits']).map(({ object_uri }) => object_uri)).toHaveLength(2)
    expect(found['total']).toBe(2)
    // For the other member there is one answer, and the count says nothing of the second.
    const theirs = await run(AGENT2, `space:${SPACE}`, 'space.search', { q: 'Release' })
    expect(theirs['total']).toBe(1)
    expect(field(listOf(theirs['hits'])[0], 'title')).toBe('Release checklist')
    const scoped = await run(OTHER, `space:${SPACE}`, 'space.search', {
      q: 'Release',
      modules: ['drive'],
    })
    expect(scoped['total']).toBe(0)
    expect(await codeOf(() => run(OTHER, `space:${SPACE}`, 'space.search', { q: 7 }))).toBe(
      'invalid_params',
    )
  })

  it('is previewed by Tags by whoever administers it', async () => {
    const preview = await run(ADMIN, `space:${SPACE}`, 'space.preview_by_tags', {
      tag_ids: ['tag_core'],
    })
    const entries = listOf(preview['entries'])
    const room = (uri: string) => entries.find((entry) => entry['uri'] === uri)
    expect(room(CORE_ROOM)).toMatchObject({ visible: true })
    expect(room(GENERAL)).toMatchObject({ visible: true })
    const bare = listOf(
      (await run(NICK, `space:${SPACE}`, 'space.preview_by_tags', { tag_ids: [] }))['entries'],
    )
    expect(bare.find((entry) => entry['uri'] === CORE_ROOM)).toMatchObject({ visible: false })
    expect(
      await codeOf(() => run(OTHER, `space:${SPACE}`, 'space.preview_by_tags', { tag_ids: [] })),
    ).toBe('permission_denied')
    expect(
      await codeOf(() =>
        run(ADMIN, `space:${SPACE}`, 'space.preview_by_tags', { tag_ids: ['tag_nope'] }),
      ),
    ).toBe('invalid_params')
    // Each chat is said once, and as a request to read it would be answered.
    const chats = async (tagIds: string[]): Promise<Json[]> =>
      listOf(
        (await run(ADMIN, `space:${SPACE}`, 'space.preview_by_tags', { tag_ids: tagIds }))[
          'entries'
        ],
      ).filter((entry) => String(entry['uri']).startsWith('obj:im:'))
    const said = await chats(['tag_core'])
    expect(new Set(said.map((entry) => entry['uri'])).size).toBe(said.length)
    await run(ADMIN, `space:${SPACE}`, 'space.grant.set', {
      object_uri: GENERAL,
      principal_type: 'tag',
      principal_id: 'tag_core',
      permission: 'view',
      override_mode: 'restrict',
    })
    const general = (entries: Json[]): Json[] => entries.filter((entry) => entry['uri'] === GENERAL)
    expect(general(await chats(['tag_core']))).toMatchObject([{ visible: true }])
    expect(general(await chats([]))).toMatchObject([{ visible: false }])
  })

  it('is previewed by Tags down to its pages', async () => {
    // A page outside every collection is under the Space's own rule, which no
    // Tag narrows: what the overview shows is what every Tag sees.
    const made = await run(NICK, `space:${SPACE}`, 'space.doc.create', {
      title: 'Release notes',
      markdown: 'Notes.',
    })
    const page =
      typeof made['uri'] === 'string' ? made['uri'] : `obj:doc:${SPACE}:${made['doc_id']}`
    for (const tagIds of [['tag_core'], []]) {
      const preview = await run(ADMIN, `space:${SPACE}`, 'space.preview_by_tags', {
        tag_ids: tagIds,
      })
      expect(listOf(preview['entries']).find((entry) => entry['uri'] === page)).toMatchObject({
        visible: true,
      })
    }
  })

  it('has projects made by whoever administers it', async () => {
    expect(
      await codeOf(() =>
        run(OTHER, `space:${SPACE}`, 'space.project.create', { project_key: 'ops', name: 'Ops' }),
      ),
    ).toBe('permission_denied')
    const made = await run(ADMIN, `space:${SPACE}`, 'space.project.create', {
      project_key: 'ops',
      name: 'Ops',
      access_tags: ['tag_docs'],
      default_member_permission: 'comment',
    })
    expect(made['uri']).toBe(`project:${SPACE}:${String(made['project_id'])}`)
    expect(made['project_key']).toBe('OPS')
    const listed = await run(NICK, `space:${SPACE}`, 'space.project.list')
    expect(listOf(listed['projects']).map(({ name }) => name)).toEqual(['Ops'])
    // Whoever does not pass the project's Tags is not told it is there.
    expect((await run(AGENT2, `space:${SPACE}`, 'space.project.list'))['projects']).toEqual([])
    expect(
      await codeOf(() =>
        run(ADMIN, `space:${SPACE}`, 'space.project.create', { project_key: 'x', name: '' }),
      ),
    ).toBe('invalid_params')
  })
})

describe('a document', () => {
  const make = (markdown = 'First paragraph.\n\nSecond paragraph.') =>
    run(NICK, `space:${SPACE}`, 'space.doc.create', { title: 'Spec', markdown })

  it('is made in a Space, read as it was made, and changed block by block', async () => {
    const page = await make()
    const uri = String(page['uri'])

    const read = await run(OTHER, uri, 'doc.read')
    expect(read).toMatchObject({
      object_uri: uri,
      module: 'doc',
      version: 1,
      mode: 'full',
      truncated: false,
    })
    expect(String(read['etag'])).toMatch(/^v1:/)
    expect(String(read['body_markdown'])).toContain('First paragraph.')
    expect(field(recordOf(read['frontmatter']), 'title')).toBe('Spec')
    const ids = [...String(read['body_markdown']).matchAll(/<!-- blk:([A-Za-z0-9_-]+) -->/g)].map(
      ([, id]) => id,
    )
    expect(ids).toHaveLength(2)

    const patched = await run(OTHER, uri, 'doc.patch_blocks', {
      ops: [
        { op: 'replace', block_id: ids[0], markdown: 'First paragraph, changed.' },
        { op: 'insert', block_id: ids[1], where: 'after', markdown: 'A third one.' },
      ],
      expected_version: 1,
    })
    expect(patched).toMatchObject({ uri, version: 2, mode: 'direct', ops: 2 })

    // Read since the version the reader has: only what moved, with room around it.
    const since = await run(AGENT2, uri, 'doc.read', { since_version: 1 })
    expect(since['mode']).toBe('diff')
    expect(String(since['body_markdown'])).toContain('First paragraph, changed.')
    expect((await run(AGENT2, uri, 'doc.read', { limit: 5 })).truncated).toBe(true)
    // Whoever is not in the Space is told the document is not here.
    expect(await codeOf(() => run(OUTSIDER, uri, 'doc.read'))).toBe('not_found')
  })

  it('is not changed by a patch that read another version', async () => {
    const uri = String((await make('One.'))['uri'])
    const block = blockId((await run(OTHER, uri, 'doc.read'))['body_markdown'])
    await run(OTHER, uri, 'doc.patch_blocks', {
      ops: [{ op: 'replace', block_id: block, markdown: 'Two.' }],
      expected_version: 1,
    })
    const stale = await outcome(() =>
      run(OTHER, uri, 'doc.patch_blocks', {
        ops: [{ op: 'replace', block_id: block, markdown: 'Three.' }],
        expected_version: 1,
      }),
    )
    expect(stale).toMatchObject({ code: 'block_or_version_conflict', details: { version: 2 } })
    expect(String((await run(OTHER, uri, 'doc.read'))['body_markdown'])).toContain('Two.')
    // An op that names no block is refused before the document is asked.
    expect(
      await codeOf(() => run(OTHER, uri, 'doc.patch_blocks', { ops: [{ op: 'delete' }] })),
    ).toBe('invalid_params')
  })

  it('is renamed without moving its history version', async () => {
    const uri = String((await make('One.'))['uri'])
    const renamed = await run(OTHER, uri, 'doc.rename', { title: '  A better name  ' })
    expect(renamed).toMatchObject({ uri, title: 'A better name', version: 1 })
    const read = await run(AGENT2, uri, 'doc.read')
    expect(read).toMatchObject({ version: 1, frontmatter: { title: 'A better name' } })
    expect(String(read['etag'])).toMatch(/^v1:/)
    expect(await codeOf(() => run(OTHER, uri, 'doc.rename', { title: '   ' }))).toBe(
      'invalid_params',
    )
    expect(await codeOf(() => run(OTHER, uri, 'doc.rename', { title: 'x'.repeat(201) }))).toBe(
      'invalid_params',
    )
    // A member who may only suggest does not rename.
    await run(NICK, `space:${SPACE}`, 'space.grant.set', {
      object_uri: uri,
      principal_type: 'account',
      principal_id: OTHER.account_id,
      override_mode: 'restrict',
      permission: 'suggest',
    })
    expect(await codeOf(() => run(OTHER, uri, 'doc.rename', { title: 'Not mine' }))).toBe(
      'permission_denied',
    )
    expect((await run(OTHER, uri, 'doc.read'))['frontmatter']).toMatchObject({
      title: 'A better name',
    })
  })

  it('takes a suggestion from whoever may only suggest, and the suggestion is decided', async () => {
    const uri = String((await make('The old wording.'))['uri'])
    // On this document the member may only suggest.
    const grant = await run(NICK, `space:${SPACE}`, 'space.grant.set', {
      object_uri: uri,
      principal_type: 'account',
      principal_id: OTHER.account_id,
      override_mode: 'restrict',
      permission: 'suggest',
    })
    expect(grant['permission']).toBe('suggest')
    expect((await help(OTHER, uri)).permissions).toEqual(['view', 'comment', 'suggest'])

    const block = blockId((await run(OTHER, uri, 'doc.read'))['body_markdown'])
    expect(
      await codeOf(() =>
        run(OTHER, uri, 'doc.patch_blocks', {
          ops: [{ op: 'replace', block_id: block, markdown: 'Not mine to write.' }],
        }),
      ),
    ).toBe('permission_denied')
    const offered = await run(OTHER, uri, 'doc.patch_blocks', {
      ops: [{ op: 'replace', block_id: block, markdown: 'The new wording.' }],
      mode: 'suggestion',
    })
    expect(offered['suggestion_id']).toMatch(/^sug_/)
    expect(offered['version']).toBe(2)
    expect(String((await run(OTHER, uri, 'doc.read'))['body_markdown'])).toContain(
      'The old wording.',
    )

    const open = await run(OTHER, uri, 'doc.suggestion.list', { status: 'open' })
    expect(listOf(open['suggestions']).map(({ suggestion_id }) => suggestion_id)).toEqual([
      offered['suggestion_id'],
    ])
    // Whoever may only suggest does not decide.
    expect(
      await codeOf(() =>
        run(OTHER, uri, 'doc.suggestion.decide', {
          suggestion_id: offered['suggestion_id'],
          decision: 'accept',
        }),
      ),
    ).toBe('permission_denied')
    const decided = await run(NICK, uri, 'doc.suggestion.decide', {
      suggestion_id: offered['suggestion_id'],
      decision: 'accept',
      expected_version: 2,
    })
    expect(decided['decision']).toBe('accepted')
    expect(String((await run(OTHER, uri, 'doc.read'))['body_markdown'])).toContain(
      'The new wording.',
    )
    expect(
      (await run(OTHER, uri, 'doc.suggestion.list', { status: 'open' }))['suggestions'],
    ).toEqual([])
    // A suggestion is decided once.
    expect(
      await codeOf(() =>
        run(NICK, uri, 'doc.suggestion.decide', {
          suggestion_id: offered['suggestion_id'],
          decision: 'accept',
        }),
      ),
    ).toBe('block_or_version_conflict')
    // And a decision is one of two things.
    expect(
      await codeOf(() =>
        run(NICK, uri, 'doc.suggestion.decide', { suggestion_id: 'sug_nope', decision: 'maybe' }),
      ),
    ).toBe('invalid_params')
  })

  it('is talked about: a discussion is opened on it and closed again', async () => {
    const uri = String((await make())['uri'])
    const words = '@nick@team-a.com, is the second paragraph right?'
    const first = await run(OTHER, uri, 'doc.comment', { text: words })
    const thread = recordOf(first['thread'])
    expect(thread['status']).toBe('open')
    expect(field(recordOf(first['comment']), 'body_md')).toBe(words)

    const talked = listOf((await run(AGENT2, uri, 'doc.comments'))['threads'])
    expect(talked).toHaveLength(1)
    expect(field(talked[0], 'thread')).toMatchObject({ thread_id: thread['thread_id'] })
    expect(listOf(field(talked[0], 'comments'))).toHaveLength(1)
    // Whoever the comment calls is told of it in the inbox.
    const inbox = await h.platform.kernel.inbox.list({ recipient_id: NICK.account_id })
    expect(inbox.map(({ event_type, object_uri }) => ({ event_type, object_uri }))).toContainEqual({
      event_type: 'object.mentioned',
      object_uri: uri,
    })
    const closed = await run(NICK, uri, 'doc.comment.resolve', {
      thread_id: thread['thread_id'],
    })
    expect(closed['status']).toBe('resolved')
  })

  it('anchors a comment to a passage and says where that passage is now', async () => {
    const page = await make('First paragraph.\n\nSecond paragraph.')
    const uri = String(page['uri'])
    const read = await run(OTHER, uri, 'doc.read')
    const firstBlock = blockId(read['body_markdown'])
    const made = await run(OTHER, uri, 'doc.comment', {
      text: 'A note on the opening words.',
      anchor: { block_id: firstBlock, quote_text: 'First' },
    })
    expect(field(recordOf(made['thread']), 'anchor')).toMatchObject({
      block_id: firstBlock,
      quote_text: 'First',
    })
    const talked = listOf((await run(AGENT2, uri, 'doc.comments'))['threads'])
    expect(field(talked[0], 'anchor')).toMatchObject({
      block_id: firstBlock,
      quote_text: 'First',
    })
    expect(field(talked[0], 'passage')).toMatchObject({
      block_id: firstBlock,
      from: 0,
      to: 5,
      status: 'attached',
    })
    // A block that is not there is refused before anything is said.
    expect(
      await codeOf(() =>
        run(OTHER, uri, 'doc.comment', {
          text: 'Lost.',
          anchor: { block_id: 'blk_01HZX0GONE000000000000000' },
        }),
      ),
    ).toBe('block_or_version_conflict')
  })

  it('is linked from what names it, and from what it names', async () => {
    const uri = String((await make())['uri'])
    await run(NICK, `space:${SPACE}`, 'space.project.create', { project_key: 'core', name: 'Core' })
    const project = recordOf(
      listOf((await run(NICK, `space:${SPACE}`, 'space.project.list'))['projects'])[0],
    )
    const item = await run(ADMIN, String(project['uri']), 'work.create', {
      title: 'Write the spec',
    })
    await run(ADMIN, uri, 'doc.comment', {
      text: `This is what #${String(item['item_key'])} needs.`,
    })

    const links = await run(AGENT2, uri, 'doc.links')
    expect(
      listOf(links['edges']).map(({ direction, relation, other_uri }) => ({
        direction,
        relation,
        other_uri,
      })),
    ).toEqual([{ direction: 'out', relation: 'mentions', other_uri: item['uri'] }])
    // A grant on the document, and the list of grants, are the admins' to see.
    expect(await codeOf(() => run(OTHER, `space:${SPACE}`, 'space.grant.list'))).toBe(
      'permission_denied',
    )
    // A grant is on one object of this Space and on nothing else, and only its admins write one.
    expect(
      await codeOf(() =>
        run(NICK, `space:${SPACE}`, 'space.grant.set', {
          object_uri: 'obj:doc:elsewhere:doc_01HZX0ELSEWHERE00000000',
          principal_type: 'account',
          principal_id: OTHER.account_id,
          permission: 'edit',
        }),
      ),
    ).toBe('invalid_params')
    expect(
      await codeOf(() =>
        run(OTHER, `space:${SPACE}`, 'space.grant.set', {
          object_uri: uri,
          principal_type: 'tag',
          principal_id: 'tag_core',
          permission: 'edit',
        }),
      ),
    ).toBe('permission_denied')
  })
})
