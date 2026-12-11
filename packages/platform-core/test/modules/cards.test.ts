/**
 * A card of an object of each of the four modules, for each of four readers:
 * whoever owns the Space, whoever administers it, a member, and someone
 * outside it — and a member who lacks the Tag a thing is kept for.
 *
 * A card is answered by the module that owns the object, from the one
 * authority on who may see it. What may not be seen is told of only as that:
 * no title, and not whether the thing is there at all (TC-CARDS-01).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ActorContext } from '../../src/account.js'
import type { DocCollection } from '../../src/storage/index.js'
import {
  ADMIN,
  AGENT2,
  CORE_ROOM,
  GENERAL,
  NICK,
  NODE,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
} from './harness.js'
import { openModules, type ModulesHarness } from './harness.js'

let h: ModulesHarness
/** A thing every member may see, and a thing kept for `tag_core`, for each module. */
let open: Record<'doc' | 'work' | 'drive' | 'im', { uri: string; title: string }>
let kept: Record<'doc' | 'work' | 'drive' | 'im', { uri: string; title: string }>

beforeEach(async () => {
  h = await openModules()
  const admin = actor(ADMIN)
  // Documents: one in the root of the library, one in a collection kept for `tag_core`.
  const page = await h.modules.doc.docs.create(admin, {
    space_id: SPACE,
    title: 'Welcome to the Space',
    markdown: 'Read this first.',
  })
  const collection: DocCollection = {
    collection_id: 'col_01HZX0CORE00000000000000',
    space_id: SPACE,
    name: '核心文档',
    icon: null,
    access_tags: ['tag_core'],
    tag_match_mode: 'any',
    default_member_permission: 'edit',
    tag_permissions: {},
    sort_order: 0,
    created_by: NICK.account_id,
    created_at: '2026-12-12T09:00:00.000Z',
  }
  await h.kernel.repos.docs.putCollection(collection)
  const private_page = await h.modules.doc.docs.create(admin, {
    space_id: SPACE,
    collection_id: collection.collection_id,
    title: 'The core design',
    markdown: 'For the core team.',
  })
  // Work items: one in a project of everyone's, one in a project kept for `tag_core`.
  const all = await h.modules.work.projects.createProject(actor(NICK), {
    space_id: SPACE,
    project_key: 'all',
    name: 'For everyone',
  })
  const core = await h.modules.work.projects.createProject(actor(NICK), {
    space_id: SPACE,
    project_key: 'core',
    name: 'Core',
    access_tags: ['tag_core'],
  })
  const task = await h.modules.work.items.create(admin, {
    project_id: all.project_id,
    title: 'Tidy the library',
  })
  const core_task = await h.modules.work.items.create(admin, {
    project_id: core.project_id,
    title: 'Fix the reconnect loop',
  })
  // Files: one in the root of the drive, one in a folder kept for `tag_core`.
  const notes = await h.modules.drive.drive.upload(admin, {
    space_id: SPACE,
    name: 'notes.md',
    data: new TextEncoder().encode('# Notes'),
  })
  const folder = await h.modules.drive.drive.createFolder(actor(NICK), {
    space_id: SPACE,
    name: 'core',
    access_tags: ['tag_core'],
  })
  const design = await h.modules.drive.drive.upload(admin, {
    space_id: SPACE,
    parent_id: folder.node_id,
    name: 'design.md',
    data: new TextEncoder().encode('# Design'),
  })
  const uri = {
    doc: (id: string) => `obj:doc:${SPACE}:${id}`,
    work: (id: string) => `obj:work:${SPACE}:${id}`,
    drive: (id: string) => `obj:drive:${SPACE}:${id}`,
  }
  open = {
    doc: { uri: uri.doc(page.doc_id), title: 'Welcome to the Space' },
    work: { uri: uri.work(task.item_id), title: 'Tidy the library' },
    drive: { uri: uri.drive(notes.node_id), title: 'notes.md' },
    im: { uri: GENERAL, title: 'general' },
  }
  kept = {
    doc: { uri: uri.doc(private_page.doc_id), title: 'The core design' },
    work: { uri: uri.work(core_task.item_id), title: 'Fix the reconnect loop' },
    drive: { uri: uri.drive(design.node_id), title: 'design.md' },
    im: { uri: CORE_ROOM, title: 'core' },
  }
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

/** Four readers, and a fifth: a member who holds no Tag. */
const READERS: Array<[string, ActorContext, boolean, boolean]> = [
  ['whoever owns the Space', actor(NICK), true, true],
  ['whoever administers it', actor(ADMIN), true, true],
  ['a member who holds the Tag', actor(OTHER), true, true],
  ['someone outside the Space', actor(OUTSIDER), false, false],
  ['a member who holds no Tag', actor(AGENT2), true, false],
]

const MODULES = ['doc', 'work', 'drive', 'im'] as const

describe('the card of an object', () => {
  for (const [who, reader, seesOpen, seesKept] of READERS)
    it(`is answered for ${who}, for each of the four modules`, async () => {
      for (const module of MODULES) {
        for (const [thing, seen] of [
          [open[module], seesOpen],
          [kept[module], seesKept],
        ] as const) {
          const [card] = await h.kernel.modules.resolveCards([thing.uri], reader)
          if (seen)
            expect(card, `${module}: ${thing.title}`).toMatchObject({
              object_uri: thing.uri,
              state: 'ok',
              module,
              title: thing.title,
              security_tier: 'tier1_workspace',
            })
          else {
            // Nothing about the thing but that it may not be seen: its card is two fields, and the thing's own words are in neither.
            expect(card, `${module}: ${thing.title}`).toEqual({
              object_uri: thing.uri,
              state: 'forbidden',
            })
            expect(Object.keys(card!).sort()).toEqual(['object_uri', 'state'])
          }
        }
      }
    })

  it('says nothing of what may not be seen, wherever the address points', async () => {
    const outsider = actor(OUTSIDER)
    const things = Object.values(kept)
    const cards = await h.kernel.modules.resolveCards(
      [
        ...things.map(({ uri }) => `${uri}?via=team-a.com`),
        ...things.map(({ uri }) => `${uri}#blk_0002`),
        ...things.map(({ uri }) => uri),
      ],
      outsider,
    )
    // Each object once, as the object itself, in the order first asked for.
    expect(cards.map(({ object_uri }) => object_uri)).toEqual(things.map(({ uri }) => uri))
    for (const card of cards) expect(Object.keys(card!).sort()).toEqual(['object_uri', 'state'])
    // No title of anything kept for the Tag is in what was answered.
    const answered = JSON.stringify(cards)
    for (const title of ['The core design', 'Fix the reconnect loop', 'design.md'])
      expect(answered).not.toContain(title)
  })

  it('is not found for an address that names no object, and not seen for an object of a kind that is gone', async () => {
    const mounted = h.kernel.modules.list().map(({ id }) => id)
    expect(mounted).toEqual(['im', 'doc', 'work', 'drive'])
    // A card of an address that names no object of any mounted module.
    const cards = await h.kernel.modules.resolveCards(
      ['https://team-a.com/doc/1', `space:${SPACE}`, 'obj:work:team:wrk_01HZX0NOWHERE0000000000'],
      actor(NICK),
    )
    expect(cards.map(({ state }) => state)).toEqual(['not_found', 'not_found', 'forbidden'])
  })
})

describe('an object as every collaborator reads it', () => {
  it('is read by each module the same way: its address, its kind, and all of it', async () => {
    for (const [who, reader, seesOpen, seesKept] of READERS)
      for (const module of MODULES)
        for (const [thing, seen] of [
          [open[module], seesOpen],
          [kept[module], seesKept],
        ] as const) {
          const owner = h.kernel.modules.ownerOf(thing.uri)!
          const read = owner.projectObject(reader, `${thing.uri}?via=team-a.com`, {})
          if (seen) {
            const shown = await read
            expect(shown, `${who}: ${module}`).toMatchObject({
              object_uri: thing.uri,
              module,
              mode: 'full',
              truncated: false,
            })
            expect(shown.frontmatter['uri']).toBe(thing.uri)
          } else
            expect(await outcome(() => read), `${who}: ${module}`).toMatchObject({
              code: 'permission_denied',
            })
        }
  })

  it('is answered, for a member, with what each module says of its own', async () => {
    const member = actor(OTHER)
    const page = await h.modules.doc.projectObject(member, kept.doc.uri, {})
    expect(page.frontmatter).toMatchObject({ title: 'The core design' })
    expect(page.body_markdown).toContain('For the core team.')
    const item = await h.modules.work.projectObject(member, kept.work.uri, {})
    expect(item.frontmatter).toMatchObject({
      key: 'CORE-1',
      title: 'Fix the reconnect loop',
      status: 'backlog',
    })
    const file = await h.modules.drive.projectObject(member, kept.drive.uri, {})
    expect(file.frontmatter).toMatchObject({ kind: 'file', name: 'design.md' })
    expect(file.body_markdown).toBe('# Design')
    const room = await h.modules.im.projectObject(member, kept.im.uri, {})
    expect(room.frontmatter).toMatchObject({
      kind: 'channel',
      name: 'core',
      host_node_id: NODE,
      latest_seq: null,
    })
  })
})
