/**
 * Work items: projects, the items in them, where an item stands on a board,
 * and everything that hangs on one.
 *
 * What is asserted here is the permission matrix of a project (TC-PERM-02),
 * that a hundred moves keep the order asked for (TC-MOD-04), that a decision
 * moves an item where the workflow alone would not lead (TC-MOD-02), and that
 * an item reads the same for whoever reads it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLATFORM_EVENT } from '../../src/events.js'
import type { ProjectRecord, WorkItemRecord } from '../../src/storage/index.js'
import { objectUri, projectUri } from '../../src/uri.js'
import { compareRanks, TRANSITION } from '../../src/work/index.js'
import { ADMIN, AGENT, AGENT2, GENERAL, NICK, OTHER, OUTSIDER, SPACE, actor } from './harness.js'
import { openModules, type ModulesHarness } from './harness.js'

let h: ModulesHarness
beforeEach(async () => {
  h = await openModules()
})
afterEach(async () => {
  await h.close()
})

/** What a call ended in: `'passed'`, or what was thrown. */
const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'passed'
  } catch (thrown) {
    return thrown
  }
}

const admin = actor(ADMIN)
const uriOf = (item: WorkItemRecord) => objectUri('work', SPACE, item.item_id)

const project = async (extra: Record<string, unknown> = {}): Promise<ProjectRecord> =>
  h.modules.work.projects.createProject(actor(NICK), {
    space_id: SPACE,
    project_key: 'core',
    name: 'Core',
    ...extra,
  })

const item = async (projectId: string, title: string, extra: Record<string, unknown> = {}) =>
  h.modules.work.items.create(admin, { project_id: projectId, title, ...extra })

/** What an account may do with an object. */
const held = async (who: ReturnType<typeof actor>, uri: string) => ({
  view: await h.kernel.access.can(who, uri, 'view'),
  comment: await h.kernel.access.can(who, uri, 'comment'),
  edit: await h.kernel.access.can(who, uri, 'edit'),
  approve: await h.kernel.access.can(who, uri, 'approve'),
})

describe('projects', () => {
  it('are made by whoever administers the Space, and a key is one project’s in a Space', async () => {
    const made = await project()
    expect(made).toMatchObject({
      project_key: 'CORE',
      default_member_permission: 'edit',
      workflow: { initial: 'backlog' },
    })
    expect(
      await outcome(() =>
        h.modules.work.projects.createProject(actor(OTHER), {
          space_id: SPACE,
          project_key: 'other',
          name: 'Not theirs to make',
        }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'admin' } })
    expect(await outcome(() => project())).toMatchObject({
      code: 'block_or_version_conflict',
      details: { project_key: 'taken' },
    })
    expect(
      await outcome(() => project({ project_key: 'not a key', name: 'Bad key' })),
    ).toMatchObject({ code: 'invalid_params', details: { project_key: 'not_a_project_key' } })
  })

  it('keep a key that is not changed by what was typed around it', async () => {
    expect(await project({ project_key: ' core ' })).toMatchObject({ project_key: 'CORE' })
  })
})

describe('what an account may do in a project (TC-PERM-02)', () => {
  it('is decided by role and Tag, and the same for a person and for an agent', async () => {
    // Seen by `tag_core` only; a member may read there, and whoever holds the Tag may edit.
    const made = await project({
      access_tags: ['tag_core'],
      default_member_permission: 'view',
      tag_permissions: { tag_core: 'edit' },
    })
    const first = await item(made.project_id, 'Matrix')
    const uri = uriOf(first)

    expect(await held(actor(OTHER), uri)).toEqual({
      view: true,
      comment: true,
      edit: true,
      approve: false,
    })
    // An agent with the same Tag is told exactly what the person is told.
    expect(await held(actor(AGENT), uri)).toEqual(await held(actor(OTHER), uri))
    // A member without the Tag sees nothing of the project, and neither does someone outside the Space.
    expect(await held(actor(AGENT2), uri)).toEqual({
      view: false,
      comment: false,
      edit: false,
      approve: false,
    })
    expect(await held(actor(OUTSIDER), uri)).toEqual(await held(actor(AGENT2), uri))
    // Whoever owns or administers the Space holds everything in it, and reviewing too.
    expect(await held(actor(NICK), uri)).toEqual({
      view: true,
      comment: true,
      edit: true,
      approve: true,
    })
    expect(await held(actor(ADMIN), uri)).toEqual(await held(actor(NICK), uri))

    expect(await h.modules.work.projects.listProjects(actor(AGENT2), SPACE)).toEqual([])
    expect(
      (await h.modules.work.projects.listProjects(actor(OTHER), SPACE)).map(
        ({ project_id }) => project_id,
      ),
    ).toEqual([made.project_id])
    // What may not be seen is not said to be there.
    expect(
      await outcome(() => h.modules.work.items.get(actor(AGENT2), first.item_id)),
    ).toMatchObject({ code: 'permission_denied' })
    expect(
      await outcome(() => h.modules.work.items.get(actor(AGENT2), 'wrk_nowhere')),
    ).toMatchObject({
      code: 'not_found',
    })
  })

  it('is given by the rule of the project unless a grant on one item says otherwise', async () => {
    const made = await project({ default_member_permission: 'comment' })
    const first = await item(made.project_id, 'Granted')
    const second = await item(made.project_id, 'As the project has it')
    const uri = uriOf(first)
    expect(await held(actor(OTHER), uri)).toEqual({
      view: true,
      comment: true,
      edit: false,
      approve: false,
    })

    // A grant on an account reaches that item alone.
    await h.grant(uri, { account: OTHER.account_id }, 'edit')
    expect((await held(actor(OTHER), uri)).edit).toBe(true)
    expect((await held(actor(OTHER), uriOf(second))).edit).toBe(false)
    // Another account is given nothing by it.
    expect((await held(actor(AGENT), uri)).edit).toBe(false)

    // A `restrict` entry cuts what the project gives: only what is written for the account applies, and to an admin as well.
    await h.grant(uriOf(second), { account: ADMIN.account_id }, 'view', 'restrict')
    expect(await held(actor(ADMIN), uriOf(second))).toEqual({
      view: true,
      comment: false,
      edit: false,
      approve: false,
    })
    // Whoever owns the Space is never shut out of it.
    expect(await held(actor(NICK), uriOf(second))).toEqual({
      view: true,
      comment: true,
      edit: true,
      approve: true,
    })
  })
})

describe('work items', () => {
  it('are numbered in their project, and their body is a document that is not in the library’s tree', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Reconnect with backoff', {
      markdown: 'Try again, quietly.',
    })
    const second = await item(made.project_id, 'Second')
    expect(first).toMatchObject({
      item_key: 'CORE-1',
      status: 'backlog',
      status_category: 'backlog',
      priority: 'p2',
      reporter_id: ADMIN.account_id,
      version: 1,
      archived_at: null,
    })
    expect(second.item_key).toBe('CORE-2')
    const body = await h.modules.doc.docs.get(first.description_doc_id)
    expect(body).toMatchObject({
      kind: 'work_item_body',
      title: 'Reconnect with backoff',
      collection_id: null,
    })
    // The body is reached through the item, and is not listed among the pages.
    expect(await h.modules.doc.docs.listForTree(actor(OTHER), SPACE, null)).toEqual([])
    // The body is read by whoever may read the item, and by nobody else.
    expect(
      await outcome(() =>
        h.modules.doc.docs.patch(actor(OTHER), first.description_doc_id, {
          ops: [{ op: 'insert', where: 'end', markdown: 'and slower each time' }],
        }),
      ),
    ).toBe('passed')
    expect(await h.modules.doc.docs.bodyOf(first.description_doc_id)).toMatchObject({
      body_markdown: expect.stringContaining('slower each time'),
    })
    // Someone outside the Space is refused, and nothing is written.
    expect(
      await outcome(() =>
        h.modules.doc.docs.patch(actor(OUTSIDER), first.description_doc_id, {
          ops: [{ op: 'insert', where: 'end', markdown: 'not theirs to write' }],
        }),
      ),
    ).toMatchObject({ code: 'permission_denied' })
    expect(await h.modules.doc.docs.bodyOf(first.description_doc_id)).not.toMatchObject({
      body_markdown: expect.stringContaining('not theirs to write'),
    })
  })

  it('say what was done to them in the words of the item, and only while the version is the one read', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Before')
    const changed = await h.modules.work.items.update(admin, first.item_id, {
      title: 'After',
      priority: 'p0',
      expected_version: 1,
    })
    expect(changed).toMatchObject({ title: 'After', priority: 'p0', version: 2 })
    // Nothing was asked for that is not already so: nothing is written.
    expect(
      await h.modules.work.items.update(admin, first.item_id, { title: 'After' }),
    ).toMatchObject({
      version: 2,
    })
    expect(
      await outcome(() =>
        h.modules.work.items.update(admin, first.item_id, { title: 'Stale', expected_version: 1 }),
      ),
    ).toMatchObject({ code: 'block_or_version_conflict' })
    expect((await h.modules.work.items.item(first.item_id)).title).toBe('After')
    // An item may not be put under itself.
    expect(
      await outcome(() =>
        h.modules.work.items.update(admin, first.item_id, { parent_item_id: first.item_id }),
      ),
    ).toMatchObject({ code: 'invalid_params' })
  })

  it('keep the order a hundred moves asked for, with ranks that stay short and ordered (TC-MOD-04)', async () => {
    const made = await project()
    const items: WorkItemRecord[] = []
    for (let n = 0; n < 12; n++) items.push(await item(made.project_id, `Item ${n}`))
    const order = items.map(({ item_id }) => item_id)
    // A fixed sequence of moves, so that the same hundred are made every time.
    let seed = 20261212
    const random = (upTo: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % upTo
    }
    for (let turn = 0; turn < 100; turn++) {
      const [moved] = order.splice(random(order.length), 1)
      const at = random(order.length + 1)
      const version = (await h.modules.work.items.item(moved!)).version
      await h.modules.work.items.move(admin, moved!, {
        before_item_id: at === order.length ? null : (order[at] ?? null),
        expected_version: version,
      })
      order.splice(at, 0, moved!)
    }
    const column = await h.modules.work.items.list(admin, { project_id: made.project_id })
    expect(column.map(({ item_id }) => item_id)).toEqual(order)
    for (let n = 1; n < column.length; n++) {
      const before = column[n - 1]!.sort_rank
      const after = column[n]!.sort_rank
      expect(compareRanks(before, after)).toBeLessThan(0)
      // Compared as text, on any database: the order of the ranks is the order of the column.
      expect(before < after).toBe(true)
    }
    expect(column.every(({ sort_rank }) => sort_rank.length <= 9)).toBe(true)
  })

  it('move between columns where the workflow leads, and refuse where it does not', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Lead me')
    const toTodo = await h.modules.work.items.move(admin, first.item_id, { status: 'todo' })
    expect(toTodo).toMatchObject({ status: 'todo', status_category: 'todo', version: 2 })
    expect(
      await h.modules.work.items.list(admin, { project_id: made.project_id, status: 'todo' }),
    ).toHaveLength(1)
    expect(
      await h.modules.work.items.list(admin, { project_id: made.project_id, status: 'backlog' }),
    ).toEqual([])
    expect(
      await outcome(() => h.modules.work.items.transition(admin, first.item_id, 'done')),
    ).toMatchObject({
      code: 'invalid_params',
      details: { status: 'transition_not_allowed', from: 'todo', to: 'done' },
    })
    expect(
      await outcome(() => h.modules.work.items.transition(admin, first.item_id, 'later')),
    ).toMatchObject({
      code: 'invalid_params',
    })
    // An item that is put before one that is not in its column is not moved.
    const other = await item(made.project_id, 'Stays in the backlog')
    expect(
      await outcome(() =>
        h.modules.work.items.move(admin, other.item_id, { before_item_id: first.item_id }),
      ),
    ).toMatchObject({
      code: 'block_or_version_conflict',
      details: { item_id: first.item_id, reason: 'not_in_this_column' },
    })
  })

  it('are moved on while something blocks them, and say what does', async () => {
    const made = await project()
    const blocked = await item(made.project_id, 'Waiting')
    const blocker = await item(made.project_id, 'In the way')
    const over = await item(made.project_id, 'Over already')
    await h.modules.work.items.block(admin, blocked.item_id, blocker.item_id)
    await h.modules.work.items.block(admin, blocked.item_id, over.item_id)
    // What is over no longer stands in the way: once it is done, it is not named.
    for (const status of ['todo', 'in_progress', 'in_review', 'done'])
      await h.modules.work.items.transition(admin, over.item_id, status)
    expect(await h.modules.work.items.blockedBy(blocked)).toEqual([uriOf(blocker)])
    const moved = await h.modules.work.items.transition(admin, blocked.item_id, 'todo')
    expect(moved.item.status).toBe('todo')
    // The item is moved all the same, and what is not over is named.
    expect(moved.blocked_by_open).toEqual([uriOf(blocker)])
    expect(h.told(PLATFORM_EVENT.WORK_UPDATED).at(-1)?.payload).toMatchObject({
      from: 'backlog',
      blocked_by_open: [uriOf(blocker)],
    })
    await h.modules.work.items.unblock(admin, blocked.item_id, blocker.item_id)
    expect(await h.modules.work.items.blockedBy(blocked)).toEqual([])
  })
})

describe('a proposal that moves a work item (TC-MOD-02)', () => {
  it('moves it where the workflow does not lead, once it is approved', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Straight to review')
    const uri = uriOf(first)
    // Whoever holds `tag_core` may review the item.
    await h.grant(uri, { tag: 'tag_core' }, 'approve')
    const proposal = await h.kernel.proposals.create(actor(AGENT), {
      space_id: SPACE,
      title: 'Send CORE-1 to review',
      primary_uri: uri,
      actions: [{ type: TRANSITION, item_uri: uri, status: 'in_review', expected_version: 1 }],
      reviewer_ids: [OTHER.account_id],
    })
    // Until it is decided, the item is where it was.
    expect((await h.modules.work.items.item(first.item_id)).status).toBe('backlog')
    const decided = await h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved')
    expect(decided.status).toBe('approved')
    expect(await h.modules.work.items.item(first.item_id)).toMatchObject({
      status: 'in_review',
      status_category: 'in_review',
      version: 2,
    })
    expect(h.told(PLATFORM_EVENT.WORK_UPDATED).at(-1)?.payload).toMatchObject({
      from: 'backlog',
      status: 'in_review',
    })
  })

  it('is refused when it is asked for, if what it would do cannot be done', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Reviewed')
    const uri = uriOf(first)
    await h.grant(uri, { tag: 'tag_core' }, 'approve')
    const ask = (action: Record<string, unknown>) =>
      h.kernel.proposals.create(actor(AGENT), {
        space_id: SPACE,
        title: 'Move it',
        primary_uri: uri,
        actions: [{ type: TRANSITION, item_uri: uri, ...action }],
        reviewer_ids: [OTHER.account_id],
      })
    expect(await outcome(() => ask({ status: 'later' }))).toMatchObject({
      code: 'invalid_params',
      details: { status: 'unknown_value' },
    })
    expect(await outcome(() => ask({ status: 'done', expected_version: 0 }))).toMatchObject({
      code: 'invalid_params',
      details: { expected_version: 'not_a_version' },
    })
    expect(
      await outcome(() =>
        ask({ status: 'done', item_uri: objectUri('work', 'elsewhere', first.item_id) }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { item_uri: 'not_in_this_space' } })
  })

  it('leaves the item where it was when the item moved on after the proposal was made', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Moved under the proposal')
    const uri = uriOf(first)
    await h.grant(uri, { tag: 'tag_core' }, 'approve')
    const proposal = await h.kernel.proposals.create(actor(AGENT), {
      space_id: SPACE,
      title: 'Send it to review',
      primary_uri: uri,
      actions: [{ type: TRANSITION, item_uri: uri, status: 'in_review', expected_version: 1 }],
      reviewer_ids: [OTHER.account_id],
    })
    await h.modules.work.items.update(admin, first.item_id, { title: 'Changed since' })
    await expect(
      h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved'),
    ).rejects.toMatchObject({ code: 'block_or_version_conflict' })
    expect(await h.modules.work.items.item(first.item_id)).toMatchObject({
      status: 'backlog',
      title: 'Changed since',
    })
  })

  it('lets an approve-only reviewer (without edit) approve a work.transition proposal', async () => {
    const made = await project({
      access_tags: ['tag_core', 'tag_docs'],
      default_member_permission: 'view',
      tag_permissions: { tag_core: 'suggest', tag_docs: 'approve' },
    })
    const first = await item(made.project_id, 'Reviewer-only approval')
    const uri = uriOf(first)
    // Grant OTHER approve-only on this item (no edit).
    await h.grant(uri, { account: OTHER.account_id }, 'approve', 'restrict')
    await h.grant(uri, { account: AGENT.account_id }, 'suggest', 'restrict')
    const proposal = await h.kernel.proposals.create(actor(AGENT), {
      space_id: SPACE,
      title: 'Close with reviewer approval',
      primary_uri: uri,
      actions: [{ type: TRANSITION, item_uri: uri, status: 'done', expected_version: 1 }],
      reviewer_ids: [OTHER.account_id],
    })
    const decided = await h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved')
    expect(decided.status).toBe('approved')
    expect(await h.modules.work.items.item(first.item_id)).toMatchObject({
      status: 'done',
      status_category: 'done',
      version: 2,
    })
  })

  it('refuses a work.transition proposal action targeting an item the proposer cannot access without leaking workflow states', async () => {
    const publicProj = await project({ project_key: 'PUB', name: 'Public' })
    const secretProj = await project({
      project_key: 'SEC',
      name: 'Secret',
      access_tags: ['tag_docs'],
      default_member_permission: 'edit',
    })
    const pubItem = await item(publicProj.project_id, 'Public item')
    const secretItem = await item(secretProj.project_id, 'Secret item')
    // OTHER does not hold tag_docs, so probing secretItem via a proposal on pubItem must fail as unknown (never reveal invalid status).
    const probe = await outcome(() =>
      h.kernel.proposals.create(actor(OTHER), {
        space_id: SPACE,
        title: 'Probe secret item',
        primary_uri: uriOf(pubItem),
        actions: [{ type: TRANSITION, item_uri: uriOf(secretItem), status: 'not_a_real_state' }],
        reviewer_ids: [ADMIN.account_id],
      }),
    )
    expect(probe).toMatchObject({ code: 'invalid_params', details: { item_uri: 'unknown' } })
  })
})

describe('what hangs on an item', () => {
  it('is told to whoever was given it, once for each time it was given', async () => {
    const made = await project()
    const first = await item(made.project_id, 'For the agent', {
      assignee_ids: [AGENT.account_id],
      markdown: 'The body, in a word or two.',
    })
    const notices = await h.kernel.inbox.list({ recipient_id: AGENT.account_id })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      event_type: PLATFORM_EVENT.WORK_ASSIGNED,
      category: 'assign_mention',
      object_uri: uriOf(first),
      title: 'For the agent',
      dedup_key: `work.assigned:${first.item_id}:v1`,
    })
    // Giving it to the same account again tells them nothing new; giving it to another tells that one.
    await h.modules.work.items.update(admin, first.item_id, {
      assignee_ids: [AGENT.account_id, OTHER.account_id],
    })
    expect(await h.kernel.inbox.list({ recipient_id: AGENT.account_id })).toHaveLength(1)
    const theirs = await h.kernel.inbox.list({ recipient_id: OTHER.account_id })
    expect(theirs).toHaveLength(1)
    expect(theirs[0]?.dedup_key).toBe(`work.assigned:${first.item_id}:v2`)
    // An account outside the Space cannot be given work in it.
    expect(
      await outcome(() =>
        h.modules.work.items.update(admin, first.item_id, { assignee_ids: [OUTSIDER.account_id] }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { assignee_ids: 'not_a_member' } })
    // Whoever gave the item is not told of their own doing.
    expect(await h.kernel.inbox.list({ recipient_id: ADMIN.account_id })).toEqual([])
  })

  it('is linked to what it was made from and to what its words name', async () => {
    const made = await project()
    const first = await item(made.project_id, 'The first', { source_uri: GENERAL })
    // A short key in the body, with or without its `#`, names an item of the Space.
    const second = await item(made.project_id, 'The second', {
      markdown: 'Follows on from #CORE-1 and from obj:doc:team:doc_01HZX0NOWHERE0000000000.',
    })
    const edges = (await h.modules.work.items.links(admin, first.item_id)).edges
    expect(
      edges.map(({ direction, relation, other_uri }) => ({ direction, relation, other_uri })),
    ).toEqual([
      { direction: 'out', relation: 'derived_from', other_uri: GENERAL },
      { direction: 'in', relation: 'mentions', other_uri: uriOf(second) },
    ])
    // What is no object of the Space is not linked, and the words are still written.
    const own = (await h.modules.work.items.links(admin, second.item_id)).edges
    expect(own).toHaveLength(1)
    expect(own[0]).toMatchObject({
      direction: 'out',
      relation: 'mentions',
      other_uri: uriOf(first),
    })
    expect(own[0]?.context_snippet ?? '').toContain('CORE-1')
    expect(await h.modules.doc.docs.bodyOf(second.description_doc_id)).toMatchObject({
      body_markdown: expect.stringContaining('obj:doc:team:doc_01HZX0NOWHERE0000000000'),
    })
  })

  it('is discussed, and the discussion is read with the item by whoever may read it', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Talked about')
    const uri = uriOf(first)
    const thread = await h.kernel.threads.open(actor(AGENT), { space_id: SPACE, object_uri: uri })
    await h.kernel.threads.comment(actor(AGENT), thread.thread_id, 'What does close mean here?')
    const shown = await h.modules.work.projectObject(actor(OTHER), uri, { include: ['comments'] })
    expect(shown.body_markdown).toContain('<!-- comments -->')
    expect(shown.body_markdown).toContain('What does close mean here?')
    expect(shown.body_markdown).toContain(`@coworker-agnt@team-a.com`)
    // Someone outside the project is told nothing of the item at all.
    expect(
      await outcome(() => h.modules.work.projectObject(actor(OUTSIDER), uri, {})),
    ).toMatchObject({
      code: 'permission_denied',
    })
  })

  it('keeps what another system has to do with it, once, however often it is reported', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Linked')
    const link = await h.modules.work.items.addExternalLink(actor(AGENT), {
      item_id: first.item_id,
      provider: 'github',
      kind: 'pr',
      external_ref: '#7',
      title: 'Fix: reconnect with backoff',
      url: 'https://github.com/acme/core/pull/7',
      status: 'open',
    })
    const again = await h.modules.work.items.addExternalLink(actor(AGENT), {
      item_id: first.item_id,
      provider: 'github',
      kind: 'pr',
      external_ref: '#7',
      url: 'https://github.com/acme/core/pull/7',
      status: 'merged',
    })
    expect(again.ext_link_id).toBe(link.ext_link_id)
    expect((await h.modules.work.items.links(admin, first.item_id)).external).toMatchObject([
      { status: 'merged', title: '' },
    ])
    expect(h.told(PLATFORM_EVENT.EXTERNAL_LINK_UPDATED)).toHaveLength(2)
    // A link is to a page on the web, and not to a scheme that runs something.
    expect(
      await outcome(() =>
        h.modules.work.items.addExternalLink(actor(AGENT), {
          item_id: first.item_id,
          external_ref: 'x',
          url: 'javascript:alert(1)',
        }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { url: 'not_a_web_address' } })
    expect(
      await outcome(() =>
        h.modules.work.items.addExternalLink(actor(AGENT), {
          item_id: first.item_id,
          external_ref: 'y',
          url: 'https://nick:secret@example.test/',
        }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { url: 'credentials_in_url' } })
    // Someone who may only read the project does not link things to its items.
    const read_only = await h.modules.work.projects.createProject(actor(NICK), {
      space_id: SPACE,
      project_key: 'ro',
      name: 'Read only',
      default_member_permission: 'view',
    })
    const there = await item(read_only.project_id, 'Read only')
    expect(
      await outcome(() =>
        h.modules.work.items.addExternalLink(actor(AGENT), {
          item_id: there.item_id,
          external_ref: 'z',
          url: 'https://example.test/',
        }),
      ),
    ).toMatchObject({ code: 'permission_denied' })
    expect(await h.modules.work.items.removeExternalLink(actor(AGENT), link.ext_link_id)).toBe(true)
    expect((await h.modules.work.items.links(admin, first.item_id)).external).toEqual([])
  })
})

describe('cycles and views', () => {
  it('keep a cycle of a project, and a view for the Space or for one account', async () => {
    const made = await project()
    const cycle = await h.modules.work.projects.createCycle(admin, {
      project_id: made.project_id,
      name: 'December',
      kind: 'milestone',
      starts_at: '2026-12-01T00:00:00.000Z',
      ends_at: '2026-12-31T00:00:00.000Z',
    })
    expect(await h.modules.work.projects.listCycles(actor(OTHER), made.project_id)).toEqual([cycle])
    expect(
      await outcome(() =>
        h.modules.work.projects.createCycle(actor(OTHER), {
          project_id: made.project_id,
          name: 'No',
        }),
      ),
    ).toMatchObject({ code: 'permission_denied' })
    const first = await item(made.project_id, 'In the cycle', { cycle_id: cycle.cycle_id })
    expect(first.cycle_id).toBe(cycle.cycle_id)
    expect(
      await h.modules.work.items.list(admin, {
        project_id: made.project_id,
        cycle_id: cycle.cycle_id,
      }),
    ).toHaveLength(1)

    const shared = await h.modules.work.projects.saveView(actor(OTHER), {
      project_id: made.project_id,
      name: 'What is in progress',
      layout: 'kanban',
      filter: { status: 'in_progress' },
    })
    const mine = await h.modules.work.projects.saveView(actor(OTHER), {
      project_id: made.project_id,
      name: 'Mine',
      visibility: 'private',
    })
    expect(shared.visibility).toBe('space')
    // Read as their names read: the Space's and the account's own, in one order.
    expect(
      (await h.modules.work.projects.listViews(actor(OTHER), made.project_id)).map(
        ({ name }) => name,
      ),
    ).toEqual(['Mine', 'What is in progress'])
    // A private view is the account's own; another account does not see it, or change it.
    expect(
      (await h.modules.work.projects.listViews(actor(AGENT), made.project_id)).map(
        ({ name }) => name,
      ),
    ).toEqual(['What is in progress'])
    expect(
      await outcome(() =>
        h.modules.work.projects.saveView(actor(AGENT), { view_id: mine.view_id, name: 'Theirs' }),
      ),
    ).toMatchObject({ code: 'permission_denied' })
    expect(await h.modules.work.projects.deleteView(actor(OTHER), mine.view_id)).toBe(true)
    // One of the Space's that someone else kept is removed by whoever administers the Space.
    expect(
      await outcome(() => h.modules.work.projects.deleteView(actor(AGENT), shared.view_id)),
    ).toMatchObject({ code: 'permission_denied' })
    // Whoever kept a view removes their own, shared or private.
    expect(await h.modules.work.projects.deleteView(actor(OTHER), shared.view_id)).toBe(true)
  })
})

describe('an item as every collaborator reads it', () => {
  it('is structured data and its body, with what was asked for beside it', async () => {
    const made = await project()
    const cycle = await h.modules.work.projects.createCycle(admin, {
      project_id: made.project_id,
      name: 'Sprint',
    })
    const first = await item(made.project_id, 'Read me', {
      markdown: 'The body, as it was written.',
      assignee_ids: [AGENT.account_id],
      priority: 'p1',
      cycle_id: cycle.cycle_id,
      tag_ids: ['tag_core'],
    })
    const uri = uriOf(first)
    const shown = await h.modules.work.projectObject(actor(AGENT2), uri, {
      include: ['runs', 'external_links', 'backlinks', 'suggestions', 'comments'],
    })
    expect(shown).toMatchObject({
      object_uri: uri,
      module: 'work',
      version: 1,
      etag: 'v1',
      mode: 'full',
      truncated: false,
    })
    expect(shown.frontmatter).toEqual({
      uri,
      key: 'CORE-1',
      type: 'task',
      title: 'Read me',
      status: 'backlog',
      status_category: 'backlog',
      priority: 'p1',
      assignees: ['@coworker-agnt@team-a.com'],
      reporter: '@admin@team-a.com',
      cycle: 'Sprint',
      tags: ['tag_core'],
      pending_proposals: 0,
      version: 1,
      project: projectUri(SPACE, made.project_id),
      parent: null,
      due_at: null,
      body_doc: objectUri('doc', SPACE, first.description_doc_id),
      body_version: expect.any(Number),
      archived_at: null,
      created_at: first.created_at,
      updated_at: first.updated_at,
    })
    expect(
      shown.body_markdown.startsWith(`<!-- body_doc: obj:doc:team:${first.description_doc_id} -->`),
    ).toBe(true)
    expect(shown.body_markdown).toContain('The body, as it was written.')
    for (const section of [
      '<!-- runs -->',
      '<!-- external_links -->',
      '<!-- backlinks -->',
      '<!-- comments -->',
      '<!-- suggestions -->',
    ])
      expect(shown.body_markdown).toContain(section)
    // Read since the version the reader has: nothing of the item's own is sent again.
    const since = await h.modules.work.projectObject(actor(AGENT2), uri, { since_version: 1 })
    expect(since.mode).toBe('diff')
    expect(since.body_markdown).toContain('<!-- body: deferred uri=')
    expect(
      await outcome(() => h.modules.work.projectObject(actor(AGENT2), uri, { since_version: 2 })),
    ).toMatchObject({
      code: 'invalid_params',
    })
  })

  it('is cut to a page, and the next page goes on where the first ended', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Long', {
      markdown: Array.from({ length: 200 }, (_, n) => `Paragraph ${n} of the body.`).join('\n\n'),
    })
    const uri = uriOf(first)
    const whole = await h.modules.work.projectObject(actor(OTHER), uri, {})
    expect(whole.truncated).toBe(true)
    expect(whole.total_chars).toBeGreaterThan(3000)
    const rest = await h.modules.work.projectObject(actor(OTHER), uri, {
      offset: whole.next_offset,
    })
    // Asked for all at once, the item is the two pages set end to end, with nothing lost between them.
    const all = await h.modules.work.projectObject(actor(OTHER), uri, { limit: 10000 })
    expect(all.truncated).toBe(false)
    expect(all.body_markdown.startsWith(whole.body_markdown)).toBe(true)
    expect(all.body_markdown.slice(whole.next_offset).startsWith(rest.body_markdown)).toBe(true)
    expect(whole.body_markdown.length).toBeLessThanOrEqual(3000)
    expect(rest.body_markdown.length).toBeGreaterThan(0)
    expect(
      await outcome(() =>
        h.modules.work.projectObject(actor(OTHER), uri, { offset: whole.total_chars + 10 }),
      ),
    ).toMatchObject({
      code: 'invalid_params',
    })
  })

  it('shows on a card what it is called and where it stands, and nothing to whoever may not see it', async () => {
    const made = await project({ access_tags: ['tag_core'] })
    const first = await item(made.project_id, 'Card me', {
      priority: 'p0',
      markdown: 'The first words of the body.',
    })
    await h.modules.work.items.transition(admin, first.item_id, 'todo')
    const uri = uriOf(first)
    expect(
      (await h.kernel.modules.resolveCards([`${uri}?via=team-a.com`], actor(AGENT)))[0],
    ).toEqual({
      object_uri: uri,
      state: 'ok',
      module: 'work',
      title: 'Card me',
      subtitle: 'The first words of the body.',
      status: { label: 'todo', tone: 'info' },
      badges: ['CORE-1', 'p0'],
      security_tier: 'tier1_workspace',
      updated_at: expect.any(String),
    })
    for (const who of [AGENT2, OUTSIDER]) {
      const card = (await h.kernel.modules.resolveCards([uri], actor(who)))[0]
      expect(card).toEqual({ object_uri: uri, state: 'forbidden' })
      expect(JSON.stringify(card)).not.toContain('Card me')
    }
    // An address that is no object is not found, and does not keep the others from being answered.
    expect(
      (await h.kernel.modules.resolveCards(['not an address', uri], actor(AGENT))).map(
        ({ state }) => state,
      ),
    ).toEqual(['not_found', 'ok'])
  })

  it('is found by what its body says, as soon as the body is kept', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Indexed', { markdown: 'Nothing of the word yet.' })
    await h.modules.doc.docs.patch(actor(OTHER), first.description_doc_id, {
      ops: [{ op: 'insert', where: 'end', markdown: 'quokka' }],
    })
    // The item is told of the body after the write is committed.
    for (let wait = 0; wait < 50; wait++) {
      if ((await h.modules.work.items.item(first.item_id)).search_tokens.includes('quokka')) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect((await h.modules.work.items.item(first.item_id)).search_tokens).toContain('quokka')
    expect(h.failures).toEqual([])
  })
})

describe('removing a project', () => {
  it('takes its items and their bodies with it, and what referred to them', async () => {
    const made = await project()
    const first = await item(made.project_id, 'Goes with the project', { source_uri: GENERAL })
    const body = await h.modules.doc.docs.get(first.description_doc_id)
    expect(
      await outcome(() =>
        h.modules.work.projects.deleteProject(actor(OTHER), made.project_id, h.modules.doc.docs),
      ),
    ).toMatchObject({ code: 'permission_denied' })
    expect(
      await h.modules.work.projects.deleteProject(admin, made.project_id, h.modules.doc.docs),
    ).toEqual({ items: 1 })
    expect(await h.kernel.repos.works.getItem(first.item_id)).toBeUndefined()
    expect(await h.modules.doc.docs.get(body!.doc_id)).toBeUndefined()
    expect(await h.kernel.graph.graph(SPACE, GENERAL)).toEqual([])
    // An item that is gone is told of as one that may not be seen: nothing says it was ever there.
    expect((await h.kernel.modules.resolveCards([uriOf(first)], actor(ADMIN)))[0]?.state).toBe(
      'forbidden',
    )
  })
})

describe('a Tag that is gone', () => {
  it('is forgotten by the projects and the items that named it', async () => {
    const made = await project({ access_tags: ['tag_core'], tag_permissions: { tag_core: 'edit' } })
    const first = await item(made.project_id, 'Tagged', { tag_ids: ['tag_core'] })
    expect(await h.kernel.forgetTag(SPACE, 'tag_core')).toEqual({
      collections: 0,
      projects: 1,
      items: 1,
      folders: 0,
    })
    expect(await h.kernel.repos.projects.getProject(made.project_id)).toMatchObject({
      access_tags: [],
      tag_permissions: {},
    })
    expect((await h.modules.work.items.item(first.item_id)).tag_ids).toEqual([])
    // Forgetting what nothing names changes nothing.
    expect(await h.kernel.forgetTag(SPACE, 'tag_core')).toEqual({
      collections: 0,
      projects: 0,
      items: 0,
      folders: 0,
    })
  })
})
