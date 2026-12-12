/**
 * The action catalog, asked of a project, a work item, a folder, a chat and a
 * proposal: what a write amounts to, and what is refused.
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
  NICK,
  NODE,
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
let project: string
beforeEach(async () => {
  h = await openHost()
  await h.call('POST', `/platform/v1/spaces/${SPACE}/enable-platform`, {
    token: await h.token(NICK),
  })
  project = String(
    (
      await run(ADMIN, `space:${SPACE}`, 'space.project.create', {
        project_key: 'core',
        name: 'Core',
      })
    )['uri'],
  )
})
afterEach(async () => {
  await h.close()
})

const run = (who: AccountRecord, target: string, action: string, input?: unknown): Promise<Json> =>
  h.platform.actions
    .run(h.platform.scope, actor(who), { target, action, input })
    .then((result) => recordOf(result))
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
/** What another host answered an action with: its refusal, or `passed`. */
const askedOf = async (
  host: HostHarness,
  who: AccountRecord,
  target: string,
  action: string,
  input?: unknown,
): Promise<unknown> =>
  outcome(() =>
    host.platform.actions.run(host.platform.scope, actor(who), { target, action, input }),
  )
const help = (who: AccountRecord, target: string): Promise<ActionHelp> =>
  run(who, target, 'help') as unknown as Promise<ActionHelp>
const names = (asked: ActionHelp) => asked.actions.map(({ name }) => name)
/** Makes a work item, as a member would, and gives its address and its id. */
const item = async (title: string, input: Record<string, unknown> = {}) => {
  const made = await run(OTHER, project, 'work.create', { title, ...input })
  return { uri: String(made['uri']), id: String(made['item_id']), made }
}
const statusOf = async (uri: string): Promise<unknown> =>
  field(
    listOf((await run(OTHER, project, 'work.list'))['items']).find((at) => at['uri'] === uri),
    'status',
  )

describe('a project', () => {
  it('says what it is and what the account may do in it', async () => {
    const info = await run(OTHER, project, 'project.info')
    expect(info['uri']).toBe(project)
    expect(field(recordOf(info['project']), 'project_key')).toBe('CORE')
    expect(info['permissions']).toEqual(['view', 'comment', 'suggest', 'edit'])
    expect(info['cycles']).toEqual([])
    // Whoever administers the Space holds every capability in it.
    expect((await run(ADMIN, project, 'project.info'))['permissions']).toEqual([
      'view',
      'comment',
      'suggest',
      'edit',
      'approve',
      'admin',
    ])
    expect(field(await run(ADMIN, project, 'cycle.create', { name: 'Sprint 1' }), 'name')).toBe(
      'Sprint 1',
    )
    expect(listOf((await run(OTHER, project, 'cycle.list'))['cycles'])).toHaveLength(1)
    expect(await codeOf(() => run(OTHER, project, 'cycle.create', { name: 'Sprint 2' }))).toBe(
      'permission_denied',
    )
  })

  it('is changed by whoever administers it, and not by a member', async () => {
    expect(await codeOf(() => run(OTHER, project, 'project.update', { name: 'Nope' }))).toBe(
      'permission_denied',
    )
    expect((await run(ADMIN, project, 'project.update', { name: 'Core work' }))['name']).toBe(
      'Core work',
    )
    const view = await run(OTHER, project, 'view.save', { name: 'Mine', visibility: 'private' })
    expect(field(view, 'view_id')).toMatch(/^vw_/)
    // A private view is its maker's; whoever else is in the project does not see it.
    expect(listOf((await run(AGENT, project, 'view.list'))['views'])).toEqual([])
    expect(listOf((await run(OTHER, project, 'view.list'))['views'])).toHaveLength(1)
  })

  it('is not there for an account that does not pass its Tags', async () => {
    const hidden = String(
      (
        await run(ADMIN, `space:${SPACE}`, 'space.project.create', {
          project_key: 'sec',
          name: 'Secret',
          access_tags: ['tag_core'],
        })
      )['uri'],
    )
    expect((await help(AGENT2, hidden)).actions).toEqual([])
    expect(await codeOf(() => run(AGENT2, hidden, 'project.info'))).toBe('permission_denied')
    expect(names(await help(OTHER, hidden))).toContain('work.create')
  })
})

/** Keeps an item from everybody but the one account a grant on it names. */
const keepFromOthers = async (uri: string): Promise<Json> =>
  run(ADMIN, `space:${SPACE}`, 'space.grant.set', {
    object_uri: uri,
    principal_type: 'account',
    principal_id: AGENT.account_id,
    permission: 'view',
    override_mode: 'restrict',
  })
const urisOf = (items: unknown): string[] => listOf(items).map((at) => String(at['uri']))

describe('a work item', () => {
  it('is left out of a list for an account that a grant on it alone keeps from it', async () => {
    const shown = await item('Everybody in the project')
    const kept = await item('Only whoever the grant names')
    await keepFromOthers(kept.uri)
    // Refused on its own, and not among what a list answers.
    expect(await codeOf(() => run(OTHER, kept.uri, 'work.read'))).toBe('permission_denied')
    expect(urisOf((await run(OTHER, project, 'work.list'))['items'])).toEqual([shown.uri])
    // The restriction keeps an administrator out as well, when it does not name them.
    expect(urisOf((await run(ADMIN, project, 'work.list'))['items'])).toEqual([shown.uri])
    // Whoever it names sees the item, in a list as on its own.
    expect(urisOf((await run(AGENT, project, 'work.list'))['items'])).toEqual([shown.uri, kept.uri])
    expect((await run(AGENT, kept.uri, 'work.read'))['object_uri']).toBe(kept.uri)
  })

  it('does not shorten a page by what was left out of it', async () => {
    const first = await item('First')
    const kept = await item('Second')
    const third = await item('Third')
    await keepFromOthers(kept.uri)
    // Two were asked for. The one that may not be shown is not counted as one of the two.
    expect(urisOf((await run(OTHER, project, 'work.list', { limit: 2 }))['items'])).toEqual([
      first.uri,
      third.uri,
    ])
    // Nothing of the filter is lost when the rest of the project is read.
    expect(urisOf((await run(OTHER, project, 'work.list', { limit: 1 }))['items'])).toEqual([
      first.uri,
    ])
  })
  it('is made in a project, read with its body, and changed field by field', async () => {
    const { uri, made } = await item('Write the spec', {
      markdown: 'It says what the thing does.',
      priority: 'p1',
      assignee_ids: [AGENT.account_id],
      source_uri: GENERAL,
    })
    expect(made).toMatchObject({
      item_key: 'CORE-1',
      project_uri: project,
      status: 'backlog',
      version: 1,
    })
    expect(made['body_doc_uri']).toMatch(/^obj:doc:team:doc_/)

    const read = await run(AGENT, uri, 'work.read')
    expect(read).toMatchObject({ object_uri: uri, module: 'work', version: 1, etag: 'v1' })
    expect(String(read['body_markdown'])).toContain('It says what the thing does.')
    expect(String(read['body_markdown'])).toContain(
      `<!-- body_doc: ${String(made['body_doc_uri'])} -->`,
    )
    const front = recordOf(read['frontmatter'])
    expect(front['key']).toBe('CORE-1')
    // Who is named is named by the handle every account is known by, whatever its kind.
    expect(front['assignees']).toEqual(['@coworker-agnt@team-a.com'])
    expect(front['pending_proposals']).toBe(0)

    expect(
      listOf(
        (await run(AGENT2, project, 'work.list', { assignee_id: AGENT.account_id }))['items'],
      ).map(({ uri: at }) => at),
    ).toEqual([uri])
    expect((await run(AGENT2, project, 'work.list', { status: ['todo'] }))['items']).toEqual([])

    const changed = await run(AGENT, uri, 'work.update', {
      title: 'Write the spec, briefly',
      priority: 'p0',
      expected_version: 1,
    })
    expect(changed).toMatchObject({ version: 2, priority: 'p0' })
    expect(
      await outcome(() => run(AGENT, uri, 'work.update', { title: 'Late', expected_version: 1 })),
    ).toMatchObject({ code: 'block_or_version_conflict' })
    // A field that is not one of the item's is refused before anything is written.
    expect(await codeOf(() => run(AGENT, uri, 'work.update', { priority: 'urgent' }))).toBe(
      'invalid_params',
    )
  })

  it('moves along the workflow, and off it only by whoever administers the project', async () => {
    const { uri } = await item('Ship it')
    expect((await run(OTHER, uri, 'work.transition', { status: 'todo' }))['status']).toBe('todo')
    expect(
      await outcome(() => run(OTHER, uri, 'work.transition', { status: 'done' })),
    ).toMatchObject({ code: 'invalid_params' })
    // Whoever administers the project insists, and the item goes.
    const forced = await run(ADMIN, uri, 'work.transition', { status: 'done', force: true })
    expect(forced['status']).toBe('done')
    expect(forced['blocked_by_open']).toEqual([])
  })

  it('is told what stands in its way, and moves all the same', async () => {
    const blocker = await item('First')
    const moving = await item('Second')
    await run(OTHER, moving.uri, 'work.block', { blocker_item_id: blocker.id })
    // What is over no longer stands in the way; what is not over does.
    const stepped = await run(OTHER, moving.uri, 'work.transition', { status: 'todo' })
    expect(stepped['status']).toBe('todo')
    expect(stepped['blocked_by_open']).toEqual([blocker.uri])
    expect(
      (await run(OTHER, moving.uri, 'work.unblock', { blocker_item_id: blocker.id }))['removed'],
    ).toBe(true)
    expect(
      (await run(OTHER, moving.uri, 'work.unblock', { blocker_item_id: blocker.id }))['removed'],
    ).toBe(false)
    expect(
      await codeOf(() => run(OTHER, moving.uri, 'work.block', { blocker_item_id: 'wrk_nope' })),
    ).toBe('not_found')
  })

  it('has work reported on it, step by step', async () => {
    const { uri } = await item('Find the flake')
    const first = await run(AGENT, uri, 'work.progress.upsert', {
      title: 'Chasing the flake',
      step: { label: 'Read the trace' },
    })
    const report = recordOf(first['run'])
    const runId = String(report['run_id'])
    expect(report).toMatchObject({
      target_uri: uri,
      actor_id: AGENT.account_id,
      status: 'in_progress',
    })
    expect(field(recordOf(first['step']), 'label')).toBe('Read the trace')

    const next = await run(AGENT, uri, 'work.progress.upsert', {
      run_id: runId,
      status: 'completed',
      summary: 'A clock that was read twice.',
      step: { label: 'Name the cause', status: 'completed' },
    })
    expect(field(recordOf(next['run']), 'status')).toBe('completed')
    expect(field(recordOf(next['step']), 'seq')).toBe(2)
    expect(field(recordOf(next['step']), 'run_id')).toBe(runId)
    // The report shows in the reading of the item when asked for.
    const withRuns = await run(OTHER, uri, 'work.read', { include: ['runs'] })
    expect(String(withRuns['body_markdown'])).toContain('Chasing the flake')
    expect(await codeOf(() => run(OUTSIDER, uri, 'work.progress.upsert', { title: 'No' }))).toBe(
      'not_found',
    )
  })

  it('is linked to what it has to do with another system', async () => {
    const { uri } = await item('Fix the login')
    const link = await run(AGENT, uri, 'work.link.add', {
      provider: 'github',
      kind: 'pr',
      external_ref: '412',
      url: 'https://github.com/acme/widgets/pull/412',
      title: 'Fix the login redirect',
    })
    expect(link).toMatchObject({ provider: 'github', kind: 'pr', external_ref: '412' })
    expect(
      listOf((await run(AGENT2, uri, 'work.links'))['external']).map(
        ({ ext_link_id }) => ext_link_id,
      ),
    ).toEqual([link['ext_link_id']])
    expect(
      (await run(OTHER, uri, 'work.link.remove', { ext_link_id: link['ext_link_id'] }))['removed'],
    ).toBe(true)
    expect((await run(OTHER, uri, 'work.links'))['external']).toEqual([])
    expect(
      await codeOf(() => run(OTHER, uri, 'work.link.add', { external_ref: '1', url: 'nope' })),
    ).toBe('invalid_params')
  })

  it('is asked to change by a proposal, which is decided once', async () => {
    const { uri } = await item('Close the release')
    const proposed = await run(AGENT, uri, 'proposal.create', {
      title: 'Close the release',
      summary: 'Everything in it has shipped.',
      actions: [{ type: 'work.transition', item_uri: uri, status: 'done' }],
      reviewer_ids: [NICK.account_id, ADMIN.account_id],
    })
    const at = String(proposed['uri'])
    expect(at).toMatch(/^proposal:team:prop_/)
    expect(proposed['status']).toBe('pending')
    expect((await run(NICK, at, 'proposal.read'))['reviewer_ids']).toEqual([
      NICK.account_id,
      ADMIN.account_id,
    ])
    // Whoever is asked to decide finds the request in the inbox.
    const inbox = await h.platform.kernel.inbox.list({ recipient_id: NICK.account_id })
    expect(inbox.map(({ event_type, object_uri }) => ({ event_type, object_uri }))).toContainEqual({
      event_type: 'proposal.requested',
      object_uri: uri,
    })

    // Whoever wrote a proposal does not decide it, and whoever may not approve does not either.
    expect(await codeOf(() => run(AGENT, at, 'proposal.approve'))).toBe('permission_denied')
    expect(await codeOf(() => run(AGENT2, at, 'proposal.approve'))).toBe('permission_denied')
    expect(await codeOf(() => run(OUTSIDER, at, 'proposal.read'))).toBe('not_found')

    const decided = await run(ADMIN, at, 'proposal.approve', { note: 'Ship it.' })
    expect(decided['status']).toBe('approved')
    // The approval carried out the change the proposal asked for.
    expect(await statusOf(uri)).toBe('done')
    // And it is not decided again.
    expect(await codeOf(() => run(NICK, at, 'proposal.reject'))).toBe('block_or_version_conflict')

    // Only whoever wrote a proposal takes it back.
    const second = String(
      (
        await run(AGENT, uri, 'proposal.create', {
          title: 'Reopen',
          actions: [{ type: 'work.transition', item_uri: uri, status: 'in_progress' }],
          reviewer_ids: [NICK.account_id],
        })
      )['uri'],
    )
    expect(await codeOf(() => run(NICK, second, 'proposal.withdraw'))).toBe('permission_denied')
    expect((await run(AGENT, second, 'proposal.withdraw'))['status']).toBe('withdrawn')
    const third = String(
      (
        await run(AGENT, uri, 'proposal.create', {
          title: 'Once more',
          actions: [{ type: 'work.transition', item_uri: uri, status: 'todo' }],
          reviewer_ids: [NICK.account_id],
        })
      )['uri'],
    )
    expect(
      (await run(NICK, third, 'proposal.request_changes', { note: 'Not like this.' }))['status'],
    ).toBe('changes_requested')
    // A proposal is asked only for what a module can carry out.
    expect(
      await codeOf(() =>
        run(AGENT, uri, 'proposal.create', {
          title: 'Nothing',
          actions: [{ type: 'work.teleport', item_uri: uri }],
          reviewer_ids: [NICK.account_id],
        }),
      ),
    ).toBe('invalid_params')
  })

  it('reads the same to a person and to an agent who hold the same Tags', async () => {
    const { uri } = await item('Either of us')
    const person = names(await help(OTHER, uri))
    expect(names(await help(AGENT, uri))).toEqual(person)
    expect(person).toEqual(
      expect.arrayContaining([
        'work.read',
        'work.update',
        'work.transition',
        'work.move',
        'work.comment',
        'work.progress.upsert',
        'work.link.add',
        'work.link.remove',
        'work.links',
        'proposal.create',
      ]),
    )
    // Whoever is not in the Space is told it is not here.
    expect(await codeOf(() => run(OUTSIDER, uri, 'work.read'))).toBe('not_found')
  })
})

describe('a folder in the drive', () => {
  it('is made at the root, holds folders and files, and is renamed and removed', async () => {
    const specs = await run(OTHER, `space:${SPACE}`, 'space.drive.create_folder', { name: 'specs' })
    const at = String(specs['uri'])
    expect(specs['kind']).toBe('folder')
    expect((await run(AGENT, `space:${SPACE}`, 'space.drive.list'))['nodes']).toHaveLength(1)

    const inner = await run(AGENT, at, 'drive.create_folder', { name: 'design' })
    expect(field(inner, 'parent_id')).toBe(specs['node_id'])

    const file = await h.platform.modules.drive.drive.upload(actor(OTHER), {
      space_id: SPACE,
      parent_id: String(specs['node_id']),
      name: 'notes.txt',
      data: new TextEncoder().encode('Meeting notes.\nSecond line.'),
      mime_type: 'text/plain',
    })
    const read = await run(AGENT2, `obj:drive:${SPACE}:${file.node_id}`, 'drive.read')
    expect(read).toMatchObject({ module: 'drive', mode: 'full' })
    expect(String(read['body_markdown'])).toContain('Meeting notes.')
    expect(field(recordOf(read['frontmatter']), 'sha256')).toBe(file.latest_sha256)

    // A file that arrived in a chat is kept by its hash, without being sent again.
    const archived = await run(AGENT, at, 'drive.archive_from_im', {
      sha256: file.latest_sha256,
      name: 'from-the-chat.txt',
      source_uri: `${GENERAL}#msg_7`,
    })
    expect(field(archived, 'sha256')).toBe(file.latest_sha256)
    expect(
      listOf((await run(OTHER, at, 'drive.list'))['nodes'])
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['design', 'from-the-chat.txt', 'notes.txt'])

    expect((await run(OTHER, at, 'drive.links'))['external']).toEqual([])
    expect(field(await run(OTHER, at, 'drive.update', { name: 'specifications' }), 'name')).toBe(
      'specifications',
    )
    // The folder goes with everything in it: a folder, two files.
    expect((await run(OTHER, at, 'drive.remove'))['removed']).toBe(4)
    expect((await run(OTHER, `space:${SPACE}`, 'space.drive.list'))['nodes']).toEqual([])
    // A folder that is gone is not here, and nothing is listed in it.
    expect(await codeOf(() => run(OTHER, at, 'drive.list'))).toBe('not_found')
  })
})

describe('a chat', () => {
  it('is read as what was said in it, by whoever passes its Tags', async () => {
    const at = '2026-12-12T09:00:00.000Z'
    h.chat.set('room_general', [
      { seq: 1, at, actor_id: OTHER.account_id, text: 'Morning.' },
      { seq: 2, at, actor_id: AGENT.account_id, text: 'On it.' },
    ])
    const read = await run(AGENT2, GENERAL, 'im.read')
    expect(read).toMatchObject({ object_uri: GENERAL, module: 'im', version: 2, etag: 's2' })
    expect(String(read['body_markdown'])).toContain('Morning.')
    expect(field(recordOf(read['frontmatter']), 'security_tier')).toBe('tier1_workspace')
    // The platform never rewrites a chat: the one thing asked of a chat that writes is saying something in it.
    expect(
      (await help(OTHER, CORE_ROOM)).actions.filter(({ writes }) => writes).map(({ name }) => name),
    ).toEqual(['im.send'])
    expect(await codeOf(() => run(AGENT2, CORE_ROOM, 'im.read'))).toBe('permission_denied')

    const sealed = await openHost({ chatHistory: false })
    try {
      expect(
        await outcome(() =>
          sealed.platform.actions.run(sealed.platform.scope, actor(OTHER), {
            target: GENERAL,
            action: 'im.read',
          }),
        ),
      ).toMatchObject({
        code: 'host_capability_unavailable',
        details: { capability: 'im.history' },
      })
      // Nor is it shown as data.
      expect(await askedOf(sealed, OTHER, GENERAL, 'im.messages')).toMatchObject({
        code: 'host_capability_unavailable',
        details: { capability: 'im.history' },
      })
    } finally {
      await sealed.close()
    }
  })

  it('is shown as what was said in it, each message with who said it, for a client that shows the chat', async () => {
    const at = '2026-12-12T09:00:00.000Z'
    h.chat.set('room_general', [
      { seq: 1, at, actor_id: OTHER.account_id, text: 'Morning.' },
      { seq: 2, at, actor_id: AGENT.account_id, text: 'On it.' },
      // Taken back: told of by no read.
      { seq: 3, at, actor_id: OTHER.account_id, text: 'Never mind.', recalled_at: at },
    ])
    const page = recordOf(await run(OTHER, GENERAL, 'im.messages'))
    expect(page).toEqual({
      uri: GENERAL,
      room: {
        kind: 'group',
        name: 'general',
        host_node_id: NODE,
        security_tier: 'tier1_workspace',
      },
      latest_seq: 3,
      messages: [
        {
          seq: 1,
          at,
          actor_id: OTHER.account_id,
          actor_name: OTHER.display_name,
          text: 'Morning.',
        },
        { seq: 2, at, actor_id: AGENT.account_id, actor_name: AGENT.display_name, text: 'On it.' },
      ],
    })
    // Only what was said after what the client already has, and only as much of it as it asks for.
    expect(
      listOf((await run(OTHER, GENERAL, 'im.messages', { since_seq: 1 }))['messages']).map(
        ({ seq }) => seq,
      ),
    ).toEqual([2])
    expect(
      listOf((await run(OTHER, GENERAL, 'im.messages', { since_seq: 2 }))['messages']),
    ).toEqual([])
    // Asked of from the start, the newest is answered — and the newest that still stands.
    expect(
      listOf((await run(OTHER, GENERAL, 'im.messages', { limit: 1 }))['messages']).map(
        ({ seq }) => seq,
      ),
    ).toEqual([2])
    expect(await codeOf(() => run(OTHER, GENERAL, 'im.messages', { since_seq: -1 }))).toBe(
      'invalid_params',
    )
    expect(await codeOf(() => run(OTHER, GENERAL, 'im.messages', { limit: 0 }))).toBe(
      'invalid_params',
    )
    // Whoever does not pass a chat's Tags is told nothing of it.
    expect(await codeOf(() => run(AGENT2, CORE_ROOM, 'im.messages'))).toBe('permission_denied')
  })

  it('is said in by whoever may speak there, as that account — and by nobody else, and not through a host that says nothing', async () => {
    // A host with no way to say something in a chat offers none.
    const silent = await openHost({ chatWrite: false })
    try {
      expect(await askedOf(silent, OTHER, GENERAL, 'im.send', { text: 'Hello.' })).toMatchObject({
        code: 'host_capability_unavailable',
      })
    } finally {
      await silent.close()
    }
    const asked: Array<{ room: string; account: string; host: string; text: string }> = []
    const host = await openHost({
      mount: {
        im: {
          send: async (_space, roomId, who, said) => {
            asked.push({
              room: roomId,
              account: who.account_id,
              host: said.host_node_id,
              text: said.text,
            })
            const kept = [
              ...(host.chat.get(roomId) ?? []),
              {
                seq: (host.chat.get(roomId) ?? []).length + 1,
                at: '2026-12-12T09:30:00.000Z',
                actor_id: who.account_id,
                text: said.text,
              },
            ]
            host.chat.set(roomId, kept)
            return kept.at(-1)!
          },
        },
      },
    })
    try {
      const told: string[] = []
      host.platform.kernel.events.on({
        name: 'test',
        listener: (event) => void told.push(event.event_type),
      })
      const sent = recordOf(
        await host.platform.actions.run(host.platform.scope, actor(OTHER), {
          target: GENERAL,
          action: 'im.send',
          input: { text: 'Hello.' },
        }),
      )
      expect(sent['message']).toMatchObject({
        seq: 1,
        actor_id: OTHER.account_id,
        actor_name: OTHER.display_name,
        text: 'Hello.',
      })
      // Said as the account, in that chat and on the node that hosts it.
      expect(asked).toEqual([
        { room: 'room_general', account: OTHER.account_id, host: NODE, text: 'Hello.' },
      ])
      // It stands in the chat, and whoever shows the chat is told that something was said in it.
      expect(
        listOf(
          recordOf(
            await host.platform.actions.run(host.platform.scope, actor(OTHER), {
              target: GENERAL,
              action: 'im.messages',
            }),
          )['messages'],
        ).map(({ text }) => text),
      ).toEqual(['Hello.'])
      expect(told).toEqual(['im.message'])
      // Whoever does not pass a chat's Tags says nothing in it; nothing empty is said anywhere.
      expect(
        await askedOf(host, AGENT2, CORE_ROOM, 'im.send', { text: 'Let me in.' }),
      ).toMatchObject({ code: 'permission_denied' })
      for (const input of [{ text: '   ' }, { text: '' }, {}, { text: 7 }]) {
        expect(
          await askedOf(host, OTHER, GENERAL, 'im.send', input),
          JSON.stringify(input),
        ).toMatchObject({
          code: 'invalid_params',
        })
      }
      expect(asked).toHaveLength(1)
    } finally {
      await host.close()
    }
  })
})

describe('what is refused before anything is asked of a module', () => {
  it('is an action there is not, or one asked of the wrong kind of address', async () => {
    const { uri } = await item('Addressed')
    expect(await codeOf(() => run(OTHER, uri, 'doc.read'))).toBe('invalid_params')
    expect(await codeOf(() => run(OTHER, `space:${SPACE}`, 'work.read'))).toBe('invalid_params')
    expect(await codeOf(() => run(OTHER, uri, 'teleport'))).toBe('invalid_params')
    expect(await codeOf(() => run(OTHER, uri, ''))).toBe('invalid_params')
    expect(await codeOf(() => run(OTHER, 'team', 'help'))).toBe('invalid_params')
    expect(await codeOf(() => run(OTHER, uri, 'work.read', 'a string'))).toBe('invalid_params')
    // An address in a Space this host does not have names nothing here.
    expect(
      await codeOf(() => run(OTHER, 'obj:work:elsewhere:wrk_01HZX0ELSEWHERE0000000', 'work.read')),
    ).toBe('not_found')
  })

  it('marks view.save as a write action with accurate layout and visibility parameter contracts', async () => {
    const helpDoc = await help(OTHER, project)
    const save = helpDoc.actions.find((action) => action.name === 'view.save')
    expect(save?.writes).toBe(true)
    expect(save?.params.find((p) => p.name === 'layout')).toMatchObject({
      type: 'string',
      values: expect.arrayContaining(['list', 'kanban', 'table', 'timeline']),
    })
    expect(save?.params.find((p) => p.name === 'visibility')).toMatchObject({
      type: 'string',
      values: ['private', 'space'],
    })
  })

  it('rejects cross-target thread_id, run_id, and ext_link_id references with not_found', async () => {
    const first = await item('First item')
    const second = await item('Second item')
    const started = recordOf(
      await run(OTHER, first.uri, 'work.progress.upsert', { title: 'Run on first' }),
    )
    const runId = String(recordOf(started['run'])['run_id'])
    expect(
      await codeOf(() =>
        run(OTHER, second.uri, 'work.progress.upsert', { run_id: runId, summary: 'Wrong item' }),
      ),
    ).toBe('not_found')

    const linked = recordOf(
      await run(OTHER, first.uri, 'work.link.add', {
        external_ref: 'PR #1',
        url: 'https://github.com/org/repo/pull/1',
      }),
    )
    const extLinkId = String(linked['ext_link_id'])
    expect(
      await codeOf(() => run(OTHER, second.uri, 'work.link.remove', { ext_link_id: extLinkId })),
    ).toBe('not_found')

    const d1 = await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      title: 'Doc 1',
      markdown: 'Body 1',
    })
    const d2 = await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      title: 'Doc 2',
      markdown: 'Body 2',
    })
    const d1Uri = `obj:doc:${SPACE}:${d1.doc_id}`
    const d2Uri = `obj:doc:${SPACE}:${d2.doc_id}`
    const commented = recordOf(await run(OTHER, d1Uri, 'doc.comment', { text: 'Hello' }))
    const threadId = String(recordOf(commented['thread'])['thread_id'])
    expect(
      await codeOf(() => run(OTHER, d2Uri, 'doc.comment.resolve', { thread_id: threadId })),
    ).toBe('not_found')
  })
})
