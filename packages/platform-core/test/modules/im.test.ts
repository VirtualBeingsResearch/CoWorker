/**
 * The `im` module: the chats of a Space, read and shown the way every other
 * object is. What was said in a chat is the host's to tell; the module says
 * so when the host cannot, and nothing less than everything.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { objectUri } from '../../src/uri.js'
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
} from './harness.js'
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

const at = (minute: number) => `2026-12-12T09:${String(minute).padStart(2, '0')}:00.000Z`
const LEVELS = ['view', 'comment', 'suggest', 'edit', 'approve', 'admin'] as const

/** What an account holds on a chat, capability by capability. */
const held = async (who: ReturnType<typeof actor>, uri: string) => {
  const holds: Record<(typeof LEVELS)[number], boolean> = {
    view: false,
    comment: false,
    suggest: false,
    edit: false,
    approve: false,
    admin: false,
  }
  for (const level of LEVELS) holds[level] = await h.kernel.access.can(who, uri, level)
  return holds
}

describe('a chat', () => {
  it('is read as what was said in it, each message where it stands', async () => {
    h.chat.set('room_general', [
      { seq: 1, at: at(0), actor_id: OTHER.account_id, text: 'Morning.' },
      { seq: 2, at: at(1), actor_id: AGENT.account_id, text: 'On CORE-1:\n- found the cause' },
      { seq: 3, at: at(2), actor_id: OTHER.account_id, text: 'Good.' },
    ])
    const shown = await h.modules.im.projectObject(actor(AGENT2), GENERAL, {})
    expect(shown).toMatchObject({
      object_uri: GENERAL,
      module: 'im',
      version: 3,
      etag: 's3',
      mode: 'full',
      truncated: false,
    })
    expect(shown.frontmatter).toEqual({
      uri: GENERAL,
      kind: 'group',
      name: 'general',
      host_node_id: NODE,
      security_tier: 'tier1_workspace',
      latest_seq: 3,
    })
    expect(shown.body_markdown).toBe(
      [
        '<!-- msg:1 -->',
        `- at=${at(0)} by=@peer@team-a.com\n  Morning.`,
        '<!-- msg:2 -->',
        `- at=${at(1)} by=@coworker-agnt@team-a.com\n  On CORE-1:\n  - found the cause`,
        '<!-- msg:3 -->',
        `- at=${at(2)} by=@peer@team-a.com\n  Good.`,
      ].join('\n'),
    )
    // Read since the message the reader already has: only what was said after it.
    const since = await h.modules.im.projectObject(actor(AGENT2), GENERAL, { since_version: 2 })
    expect(since.body_markdown).toBe(`<!-- msg:3 -->\n- at=${at(2)} by=@peer@team-a.com\n  Good.`)
    expect(
      await outcome(() =>
        h.modules.im.projectObject(actor(AGENT2), GENERAL, { since_version: -1 }),
      ),
    ).toMatchObject({
      code: 'invalid_params',
    })
    // A chat nothing was said in is read as empty, and is there all the same.
    const quiet = await h.modules.im.projectObject(actor(AGENT2), GENERAL, { since_version: 3 })
    expect(quiet).toMatchObject({ body_markdown: '', total_chars: 0, truncated: false })
  })

  it('is read by whoever may see it, and by nobody else', async () => {
    h.chat.set('room_core', [
      { seq: 1, at: at(0), actor_id: OTHER.account_id, text: 'For the core team.' },
    ])
    const shown = await h.modules.im.projectObject(actor(AGENT), `${CORE_ROOM}#msg_1`, {})
    expect(shown.object_uri).toBe(CORE_ROOM)
    expect(shown.body_markdown).toContain('For the core team.')
    for (const who of [AGENT2, OUTSIDER])
      expect(
        await outcome(() => h.modules.im.projectObject(actor(who), CORE_ROOM, {})),
      ).toMatchObject({
        code: 'permission_denied',
      })
    // A room that is not a child of the Space is not there, whatever its address says. It is
    // told of exactly as a room the account may not see, so that neither says which it is.
    const nowhere = `obj:im:${SPACE}:room_nowhere`
    expect(await outcome(() => h.modules.im.projectObject(actor(NICK), nowhere, {}))).toMatchObject(
      {
        code: 'permission_denied',
      },
    )
    expect((await h.kernel.modules.resolveCards([nowhere], actor(NICK)))[0]).toEqual({
      object_uri: nowhere,
      state: 'forbidden',
    })
    expect(await h.kernel.modules.objectTitle(nowhere)).toBeNull()
    expect(await h.kernel.modules.objectTitle(CORE_ROOM)).toBe('core')
    expect(await h.kernel.access.can(actor(OTHER), nowhere, 'view')).toBe(false)
  })

  it('is not read through the platform when the host keeps no plain words of it', async () => {
    const sealed = await openModules({ chatHistory: false })
    try {
      expect(
        await outcome(() => sealed.modules.im.projectObject(actor(OTHER), GENERAL, {})),
      ).toMatchObject({
        code: 'host_capability_unavailable',
        details: { capability: 'im.history' },
      })
      // The chat is still an object of the Space: it has a card, and it may be talked about.
      expect((await sealed.kernel.modules.resolveCards([GENERAL], actor(OTHER)))[0]).toMatchObject({
        state: 'ok',
        title: 'general',
      })
    } finally {
      await sealed.close()
    }
  })

  it('is said by the host to be in whichever tier its content is', async () => {
    const tiers = await openModules({
      im: { tierOf: (room) => (room.kind === 'channel' ? 'tier2_e2ee' : 'tier1_workspace') },
    })
    try {
      const cards = await tiers.kernel.modules.resolveCards([CORE_ROOM, GENERAL], actor(OTHER))
      expect(cards.map(({ security_tier }) => security_tier)).toEqual([
        'tier2_e2ee',
        'tier1_workspace',
      ])
      expect(
        (await tiers.modules.im.projectObject(actor(OTHER), CORE_ROOM, {})).frontmatter[
          'security_tier'
        ],
      ).toBe('tier2_e2ee')
    } finally {
      await tiers.close()
    }
  })
})

describe('what an account may do with a chat', () => {
  it('is read and spoken in by whoever passes its Tags, and never rewritten through the platform', async () => {
    // The same answer for a person and for an agent.
    expect(await held(actor(OTHER), GENERAL)).toEqual({
      view: true,
      comment: true,
      suggest: false,
      edit: false,
      approve: false,
      admin: false,
    })
    expect(await held(actor(AGENT2), GENERAL)).toEqual(await held(actor(OTHER), GENERAL))
    expect((await held(actor(AGENT2), CORE_ROOM)).view).toBe(false)
    expect((await held(actor(OUTSIDER), GENERAL)).view).toBe(false)
    // Whoever owns the Space administers it; whoever administers it holds every capability there.
    expect(await held(actor(NICK), CORE_ROOM)).toMatchObject({
      view: true,
      comment: true,
      admin: true,
    })
    expect((await held(actor(ADMIN), CORE_ROOM)).edit).toBe(false)
    // A grant on a chat reaches whoever it names.
    await h.grant(CORE_ROOM, { account: AGENT2.account_id }, 'comment')
    expect(await held(actor(AGENT2), CORE_ROOM)).toMatchObject({
      view: true,
      comment: true,
      edit: false,
    })
  })

  it('is talked about: a discussion on a chat is a thread on an object, and what it names is linked', async () => {
    const project = await h.modules.work.projects.createProject(actor(NICK), {
      space_id: SPACE,
      project_key: 'core',
      name: 'Core',
    })
    const task = await h.modules.work.items.create(actor(ADMIN), {
      project_id: project.project_id,
      title: 'Mentioned in the chat',
    })
    const thread = await h.kernel.threads.open(actor(AGENT2), {
      space_id: SPACE,
      object_uri: GENERAL,
    })
    await h.kernel.threads.comment(
      actor(AGENT2),
      thread.thread_id,
      'This is what came of it: tracks #CORE-1.',
    )
    const edges = await h.kernel.graph.graph(SPACE, GENERAL)
    expect(
      edges.map(({ direction, relation, other_uri }) => ({ direction, relation, other_uri })),
    ).toEqual([
      {
        direction: 'out',
        relation: 'mentions',
        other_uri: objectUri('work', SPACE, task.item_id),
      },
    ])
    // What is said about a chat someone may not see is not linked from theirs.
    expect(
      await outcome(() =>
        h.kernel.threads.open(actor(OUTSIDER), { space_id: SPACE, object_uri: GENERAL }),
      ),
    ).toMatchObject({
      code: 'permission_denied',
    })
  })
})
