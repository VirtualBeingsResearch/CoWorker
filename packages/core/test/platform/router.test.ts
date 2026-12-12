import { describe, expect, it } from 'vitest'
import { tr, withLocale } from '@coworker/i18n'
import { parse } from 'yaml'
import {
  PlatformRefused,
  PlatformRouter,
  PlatformUnreachable,
  ProjectionIntros,
  claimsPlatform,
  isPlatformDestination,
  type PlatformCall,
  type PlatformTransport,
} from '../../src/index.js'

type Request = Parameters<PlatformRouter['send']>[0]

/** A platform that answers what it is told to, and remembers what it was asked. */
function platform(answer: (call: PlatformCall) => unknown = () => ({})) {
  const calls: PlatformCall[] = []
  const transport: PlatformTransport = {
    where: 'https://platform.example',
    async run(call) {
      calls.push(call)
      return await answer(call)
    },
  }
  return { calls, transport }
}

const ask = (participant_id: string, extra?: Record<string, unknown>, actor?: string): Request => ({
  participant_id,
  message: '',
  ...(extra ? { extra } : {}),
  ...(actor ? { actor } : {}),
})

const routerOf = (
  answer?: (call: PlatformCall) => unknown,
  intros?: ProjectionIntros,
): { router: PlatformRouter; calls: PlatformCall[] } => {
  const { calls, transport } = platform(answer)
  return {
    calls,
    router: new PlatformRouter({
      transport,
      listSpaces: async () => [],
      ...(intros ? { intros } : {}),
    }),
  }
}

/** Asks in English, as every answer below is read in English. */
const say = (router: PlatformRouter, request: Request): Promise<string> =>
  withLocale('en', () => router.send(request))

describe('the platform as a communicate destination', () => {
  it('claims the addresses that are the platform’s, and a Space only when the IM network does not answer', () => {
    for (const address of [
      'space:spc_1',
      'obj:doc:spc_1:doc_1',
      'obj:work:spc_1:wrk_1',
      'obj:drive:spc_1:nd_1',
      'project:spc_1:prj_1',
      'proposal:spc_1:prop_1',
    ]) {
      expect(claimsPlatform(ask(address)), address).toBe(true)
      expect(isPlatformDestination(address), address).toBe(true)
    }
    // A Space's governance is the IM network's, at the same address.
    for (const action of ['space.info', 'space.list_rooms', 'space.leave', 'space.migrate'])
      expect(claimsPlatform(ask('space:spc_1', { action })), action).toBe(false)
    // Everything else asked of a Space is the platform's.
    expect(claimsPlatform(ask('space:spc_1', { action: 'space.tree' }))).toBe(true)
    for (const address of [
      'main',
      'sprite:helper',
      'bubble:bbl_1',
      'attention:control',
      'room:room_1',
      'peer:im_abcdefghij:main',
    ])
      expect(claimsPlatform(ask(address)), address).toBe(false)
    expect(isPlatformDestination(' space:spc_1 ')).toBe(true)
  })

  it('asks of an address what is read there when nothing is asked, and what may be asked of a Space', async () => {
    const { router, calls } = routerOf()
    await router.send(ask('space:spc_1'))
    // The host a Space's address carries on first contact is not part of the address.
    await router.send(ask('space:spc_1@im_abcdefghij'))
    await router.send(ask('obj:doc:spc_1:doc_1'))
    await router.send(ask('obj:work:spc_1:wrk_1'))
    await router.send(ask('obj:drive:spc_1:nd_1'))
    await router.send(ask('project:spc_1:prj_1'))
    await router.send(ask('proposal:spc_1:prop_1'))
    expect(calls).toEqual([
      { target: 'space:spc_1', action: 'help', input: undefined },
      { target: 'space:spc_1', action: 'help', input: undefined },
      { target: 'obj:doc:spc_1:doc_1', action: 'doc.read', input: undefined },
      { target: 'obj:work:spc_1:wrk_1', action: 'work.read', input: undefined },
      { target: 'obj:drive:spc_1:nd_1', action: 'drive.read', input: undefined },
      { target: 'project:spc_1:prj_1', action: 'project.info', input: undefined },
      { target: 'proposal:spc_1:prop_1', action: 'proposal.read', input: undefined },
    ])
  })

  it('carries the parameters as they were given: `input` when it is there, and otherwise the rest of `extra`', async () => {
    const { router, calls } = routerOf()
    const ops = [{ op: 'replace', block_id: 'blk_1', markdown: 'Changed' }]
    await router.send(
      ask('obj:doc:spc_1:doc_1', { action: 'doc.patch_blocks', ops, mode: 'direct' }),
    )
    await router.send(
      ask('obj:doc:spc_1:doc_1', { action: 'doc.read', input: { since_version: 3 } }),
    )
    await router.send(ask('space:spc_1', { action: 'space.search', q: 'network' }))
    await router.send(ask('space:spc_1', { action: 'space.search', input: [] }))
    expect(calls).toEqual([
      { target: 'obj:doc:spc_1:doc_1', action: 'doc.patch_blocks', input: { ops, mode: 'direct' } },
      { target: 'obj:doc:spc_1:doc_1', action: 'doc.read', input: { since_version: 3 } },
      { target: 'space:spc_1', action: 'space.search', input: { q: 'network' } },
      { target: 'space:spc_1', action: 'space.search', input: undefined },
    ])
  })
})

describe('help', () => {
  const HELP = {
    target: 'obj:doc:spc_1:doc_1',
    kind: 'object',
    permissions: ['view', 'edit'],
    actions: [
      {
        name: 'doc.read',
        writes: false,
        params: [
          { name: 'since_version', type: 'number' },
          { name: 'offset', type: 'number' },
        ],
      },
      {
        name: 'doc.patch_blocks',
        writes: true,
        params: [
          { name: 'ops', type: 'array', required: true },
          { name: 'mode', type: 'string', values: ['direct', 'suggestion'] },
        ],
      },
    ],
  }
  const header = (target: string) => `Actions available to this account on ${target}:`
  const imActions =
    'Space governance actions (space.info, space.list_rooms, space.issue_invite, space.leave, …) are provided by the IM network at the same address.'

  it('says what the account may do, each with whether it writes and what it takes', async () => {
    const { router } = routerOf(() => HELP)
    expect(await say(router, ask('obj:doc:spc_1:doc_1', { action: 'help' }))).toBe(
      [
        header('obj:doc:spc_1:doc_1'),
        '- doc.read (read · since_version?, offset?)',
        '- doc.patch_blocks (write · ops, mode?)',
      ].join('\n'),
    )
  })

  it('says that nothing may be done, and of a Space that its governance is the IM network’s', async () => {
    const { router } = routerOf(() => ({
      target: 'space:spc_1',
      kind: 'space',
      role: 'member',
      actions: [],
    }))
    expect(await say(router, ask('space:spc_1'))).toBe(
      [
        header('space:spc_1'),
        '(This account has no available action on this address.)',
        imActions,
      ].join('\n'),
    )
  })

  it('of a Space lists what the platform answers there, and then says where its governance is answered', async () => {
    const { router } = routerOf(() => ({
      target: 'space:spc_1',
      kind: 'space',
      role: 'admin',
      actions: [
        {
          name: 'space.doc.create',
          writes: true,
          params: [{ name: 'title', type: 'string', required: true }],
        },
      ],
    }))
    expect(await say(router, ask('space:spc_1'))).toBe(
      [header('space:spc_1'), '- space.doc.create (write · title)', imActions].join('\n'),
    )
  })

  it('lists only what the platform listed: an action it did not list is not spoken of', async () => {
    const { router } = routerOf(() => ({ ...HELP, actions: HELP.actions.slice(0, 1) }))
    const said = await say(router, ask('obj:doc:spc_1:doc_1', { action: 'help' }))
    expect(said).toContain('doc.read')
    expect(said).not.toContain('patch_blocks')
  })
})

describe('a projection', () => {
  /** A document as the platform answers `doc.read`: what it keeps of the document, and the document itself. */
  const DOC = {
    object_uri: 'obj:doc:spc_1:doc_1',
    module: 'doc',
    version: 2,
    etag: 'v2',
    frontmatter: {
      uri: 'obj:doc:spc_1:doc_1',
      title: 'Title',
      version: 2,
      kind: 'page',
      collection_id: null,
      access_tags: [],
    },
    body_markdown: '<!-- blk:blk_1 -->\n# Title\n\nBody',
    mode: 'full',
    truncated: false,
    total_chars: 29,
  }
  const FRONT = [
    '---',
    'uri: obj:doc:spc_1:doc_1',
    'title: Title',
    'version: 2',
    'kind: page',
    'access_tags: []',
    '---',
  ].join('\n')
  const BODY = '<!-- blk:blk_1 -->\n# Title\n\nBody'
  const ADDRESS = ask('obj:doc:spc_1:doc_1', undefined, 'main')
  const notes = (module: string): string =>
    withLocale('en', () => tr(`platform.projection_intro.${module}`))

  it('has the notes of its module above it the first time a context reads it, and not the second', async () => {
    const intros = new ProjectionIntros()
    const { router } = routerOf(() => DOC, intros)
    const first = await say(router, ADDRESS)
    expect(first).toBe(`${notes('doc')}\n\n${FRONT}\n\n${BODY}`)
    expect(await say(router, ADDRESS)).toBe(`${FRONT}\n\n${BODY}`)
  })

  it('is read by each context on its own', async () => {
    const { router } = routerOf(() => DOC, new ProjectionIntros())
    const main = await say(router, ADDRESS)
    const sprite = await say(router, ask('obj:doc:spc_1:doc_1', undefined, 'sprite:helper'))
    expect(sprite).toBe(main)
    expect(await say(router, ask('obj:doc:spc_1:doc_1', undefined, 'sprite:helper'))).not.toBe(main)
  })

  it('has the notes again once its context forgot what it read', async () => {
    const intros = new ProjectionIntros()
    const { router } = routerOf(() => DOC, intros)
    const first = await say(router, ADDRESS)
    await say(router, ADDRESS)
    intros.forget('main')
    expect(await say(router, ADDRESS)).toBe(first)
  })

  it('has the notes of its own module, and of a module alone', async () => {
    const { router } = routerOf(
      (call) => ({
        module: call.target.split(':')[1],
        frontmatter: {},
        body_markdown: 'text',
        truncated: false,
      }),
      new ProjectionIntros(),
    )
    expect(await say(router, ADDRESS)).toBe(`${notes('doc')}\n\ntext`)
    expect(await say(router, ask('obj:work:spc_1:wrk_1', undefined, 'main'))).toBe(
      `${notes('work')}\n\ntext`,
    )
    expect(await say(router, ask('obj:drive:spc_1:nd_1', undefined, 'main'))).toBe(
      `${notes('drive')}\n\ntext`,
    )
  })

  it('is its frontmatter and its body as they are, with nothing of the answer around them', async () => {
    const kept = {
      uri: 'obj:doc:spc_1:doc_1',
      title: 'Release: the plan',
      tags: ['core', '#核心研发'],
      open_suggestions: 0,
      archived: false,
      'updated-at': '2026-12-11T14:32:00Z',
      when: '2026-12-11',
      yes: 'true',
      note: 'a #note\nand a "quote"',
      spaced: ' padded ',
      empty: '',
      核心研发: '可见',
      archived_at: null,
      parent_doc_id: null,
    }
    const { router } = routerOf(() => ({ ...DOC, frontmatter: kept }), new ProjectionIntros())
    const said = await say(router, ADDRESS)
    const lines = said.split('\n')
    const from = lines.indexOf('---')
    const to = lines.lastIndexOf('---')
    expect(from).toBeGreaterThan(0)
    // The frontmatter is a block of it above the body, and reads back as what the host wrote.
    const read = parse(lines.slice(from + 1, to).join('\n')) as Record<string, unknown>
    expect(read).toEqual({ ...kept, archived_at: undefined, parent_doc_id: undefined })
    // After the frontmatter there is the body and nothing else.
    const after = said.slice(said.lastIndexOf('\n---\n') + 5).replace(/^\n/, '')
    expect(after.startsWith(BODY)).toBe(true)
    // The body is the Markdown itself — not a string inside a document of JSON — and nothing else of the answer is in it.
    for (const notSaid of ['body_markdown', 'object_uri', '"etag"', '"module"', 'total_chars'])
      expect(said).not.toContain(notSaid)
    expect(after).not.toContain('\\n')
  })

  it('is said as it was answered, when what names a module is not a projection', async () => {
    const { router } = routerOf(() => ({ module: 'drive', version: 4 }), new ProjectionIntros())
    expect(await say(router, ask('obj:drive:spc_1:nd_1', undefined, 'main'))).toBe(
      `${notes('drive')}\n\n{\n  "module": "drive",\n  "version": 4\n}`,
    )
  })

  it('says where the rest of a body is read from, when the host cut it', async () => {
    const body = 'x'.repeat(3000)
    const { router } = routerOf(
      () => ({
        ...DOC,
        frontmatter: {},
        body_markdown: body,
        truncated: true,
        total_chars: 9000,
        next_offset: 3000,
      }),
      new ProjectionIntros(),
    )
    const more = withLocale('en', () =>
      tr('platform.projection.more', { total: '9000', shown: '3000', offset: '3000' }),
    )
    expect(await say(router, ADDRESS)).toBe(`${notes('doc')}\n\n${body}\n\n${more}`)
  })

  it('is not paged in characters, but cut where a response ends, and says to page it as the platform does', async () => {
    const { router } = routerOf(
      () => ({ ...DOC, frontmatter: {}, body_markdown: 'x'.repeat(40_000) }),
      new ProjectionIntros(),
    )
    const said = await say(router, ADDRESS)
    const whole = `${notes('doc')}\n\n${'x'.repeat(40_000)}`
    expect(said).toBe(
      `${whole.slice(0, 10_000)}\n${withLocale('en', () =>
        tr('platform.receipt.truncated', { total: String(whole.length), shown: '10000' }),
      )}`,
    )
    expect(said).not.toContain('offset=')
  })
})

describe('what a write answered', () => {
  const TARGET = 'obj:doc:spc_1:doc_1'
  const receipt = async (action: string, answered: unknown): Promise<string> => {
    const { router } = routerOf(() => answered)
    return say(router, ask(TARGET, { action }))
  }

  it('a patched document: how many blocks, and at what version', async () => {
    expect(
      await receipt('doc.patch_blocks', {
        uri: TARGET,
        mode: 'direct',
        doc_id: 'doc_1',
        version: 7,
        block_ids: ['blk_1', 'blk_2'],
        suggestion_id: null,
        ops: 3,
      }),
    ).toBe('Updated obj:doc:spc_1:doc_1 (v7), changing 3 blocks.')
  })

  it('a suggestion: which one, and how many changes it holds', async () => {
    expect(
      await receipt('doc.patch_blocks', {
        uri: TARGET,
        mode: 'suggestion',
        version: 8,
        block_ids: ['blk_1'],
        suggestion_id: 'sug_1',
        ops: 1,
      }),
    ).toBe(
      'Submitted suggestion [suggestion_id=sug_1] to obj:doc:spc_1:doc_1 (1 changes, awaiting review).',
    )
  })

  it('a work item made or changed: its key, its status, its version', async () => {
    const item = {
      uri: 'obj:work:spc_1:wrk_1',
      item_key: 'CORE-7',
      status: 'in_progress',
      version: 3,
    }
    expect(await receipt('work.create', item)).toBe(
      'Created work item CORE-7 (obj:work:spc_1:wrk_1, status=in_progress, v3).',
    )
    expect(await receipt('work.update', { ...item, version: 4 })).toBe(
      'Updated work item CORE-7 (obj:work:spc_1:wrk_1, status=in_progress, v4).',
    )
    expect(await receipt('work.transition', { ...item, status: 'done', version: 5 })).toBe(
      'Updated work item CORE-7 (obj:work:spc_1:wrk_1, status=done, v5).',
    )
  })

  it('work progress: the run, and where it stands', async () => {
    expect(
      await receipt('work.progress.upsert', {
        run: { run_id: 'run_1', status: 'running', phase_label: 'Finding the cause', title: 'Fix' },
        step: { step_id: 'stp_1', label: 'Read the logs', status: 'done' },
      }),
    ).toBe(
      'Updated work progress on obj:doc:spc_1:doc_1 [run_id=run_1, current step=Read the logs (done)].',
    )
    expect(
      await receipt('work.progress.upsert', {
        run: { run_id: 'run_2', status: 'running', phase_label: null, title: 'Fix again' },
      }),
    ).toBe(
      'Updated work progress on obj:doc:spc_1:doc_1 [run_id=run_2, current step=Fix again (running)].',
    )
  })

  it('a proposal: what became of it, and what it touches', async () => {
    expect(
      await receipt('proposal.approve', {
        uri: 'proposal:spc_1:prop_1',
        status: 'approved',
        primary_uri: 'obj:work:spc_1:wrk_1',
        actions: [{ type: 'work.transition', target_uri: 'obj:work:spc_1:wrk_1' }],
      }),
    ).toBe('Proposal proposal:spc_1:prop_1 was approved (affected objects: obj:work:spc_1:wrk_1).')
  })

  it('otherwise that it was done, and what was answered', async () => {
    const said = await receipt('space.doc.create', { uri: 'obj:doc:spc_1:doc_2', title: 'Notes' })
    expect(said).toBe(
      `Done: space.doc.create · ${TARGET}\n{\n  "uri": "obj:doc:spc_1:doc_2",\n  "title": "Notes"\n}`,
    )
  })
})

describe('a refusal', () => {
  const TARGET = 'obj:doc:spc_1:doc_1'
  const refused = async (error: unknown): Promise<string> => {
    const { router } = routerOf(() => {
      throw error
    })
    return say(router, ask(TARGET, { action: 'doc.patch_blocks' }))
  }

  it('a missing permission names what was refused, and not what the object holds', async () => {
    const said = await refused(
      new PlatformRefused('permission_denied', 403, { action: 'doc.patch_blocks' }),
    )
    expect(said).toBe(
      'Refused [error=permission_denied]: this account lacks the doc.patch_blocks permission on obj:doc:spc_1:doc_1.',
    )
  })

  it('an address that is not there says so, and why that may be', async () => {
    expect(await refused(new PlatformRefused('not_found', 404))).toBe(
      'Not applied [error=not_found]: obj:doc:spc_1:doc_1 does not exist, or this account is not in its Space.',
    )
  })

  it('a version that moved on says to read again first', async () => {
    const said = await refused(
      new PlatformRefused('block_or_version_conflict', 409, { block_id: 'blk_1' }),
    )
    expect(said).toContain('[error=block_or_version_conflict]')
    expect(said).not.toContain('blk_1')
  })

  it('a host that did not answer says where, and how long it waited', async () => {
    expect(await refused(new PlatformUnreachable('https://platform.example', 5_000))).toBe(
      'Waited 5000ms for host https://platform.example with no answer [error=upstream_unreachable]; the request was neither delivered nor queued — try again later.',
    )
  })

  it('a Space that has moved says where to ask for it, and one that is moving says why nothing was written', async () => {
    // The host that has it now is said by its domain, which is what a person recognizes.
    expect(
      await refused(
        new PlatformRefused('space_host_mismatch', 409, {
          space_id: 'spc_1',
          to: {
            host_domain: 'team-b.com',
            im_node_id: 'im_0teamb00000',
            public_url: 'https://team-b.com',
          },
          from: { host_domain: 'team-a.com', im_node_id: 'im_0teama00000' },
          moved_at: '2026-12-12T09:00:00.000Z',
          bundle_sha256: 'a'.repeat(64),
          receipt: 'ey.jws',
          key: { kty: 'OKP', crv: 'Ed25519', x: '…' },
        }),
      ),
    ).toBe(
      'Not applied [error=space_host_mismatch]: obj:doc:spc_1:doc_1 is hosted by team-b.com now. Ask for it there.',
    )
    // Nothing else the host said — the receipt, the key, the node — is repeated to the model.
    const said = await say(
      routerOf(() => {
        throw new PlatformRefused('space_host_mismatch', 409, {
          to: { host_domain: 'team-b.com', im_node_id: 'im_0teamb00000' },
          receipt: 'ey.jws',
        })
      }).router,
      ask(TARGET, { action: 'doc.patch_blocks' }),
    )
    expect(said).not.toContain('ey.jws')
    expect(said).not.toContain('im_0teamb00000')
    // A Space that is moving is said to be readable, and not written to, until the move is over.
    expect(
      await refused(new PlatformRefused('space_migration_pending', 409, { space_id: 'spc_1' })),
    ).toBe(
      'Not applied [error=space_migration_pending]: obj:doc:spc_1:doc_1 is moving to another host, and can only be read until the move is completed or given up.',
    )
  })

  it('a Space that is only a chat says what turns it on', async () => {
    const said = await refused(
      new PlatformRefused('host_capability_unavailable', 501, {
        capability: 'platform_modules',
        space_id: 'spc_1',
      }),
    )
    expect(said).toBe(
      `Not applied: the Space of ${TARGET} has not turned its platform on yet — it is only a chat. If this account owns or administers the Space, turn it on first with extra={"action":"space.enable_platform"}; otherwise one of its owners or admins has to.`,
    )
    // Any other capability the host lacks is said as it is.
    expect(
      await refused(new PlatformRefused('host_capability_unavailable', 501, { capability: 's3' })),
    ).toContain('[error=host_capability_unavailable]')
  })

  it('anything else says the code, and what was added to it', async () => {
    expect(await refused(new PlatformRefused('invalid_params', 400, { ops: 'required' }))).toBe(
      'Not applied [error=invalid_params]: {\n  "ops": "required"\n}',
    )
    expect(await refused(new PlatformRefused('rate_limited', 429))).toBe(
      'Not applied [error=rate_limited]: ',
    )
  })
})

describe('list_connections', () => {
  it('shows each of the account’s Spaces as one line: its name, its role, and the modules it has', async () => {
    const { transport } = platform()
    const router = new PlatformRouter({
      transport,
      listSpaces: async () => [
        {
          space_id: 'spc_1',
          name: 'Core Engineering Space',
          role: 'admin',
          modules: ['doc', 'work'],
        },
        { space_id: 'spc_2', name: 'Notes', role: 'member' },
      ],
    })
    expect(await withLocale('en', () => router.listConnections())).toEqual([
      {
        participant_id: 'space:spc_1',
        channel: 'platform',
        kind: 'space',
        display_name: 'Core Engineering Space (admin · modules: doc, work)',
        active: true,
        last_sent_at: null,
        last_received_at: null,
      },
      {
        participant_id: 'space:spc_2',
        channel: 'platform',
        kind: 'space',
        display_name: 'Notes (member · modules: -)',
        active: true,
        last_sent_at: null,
        last_received_at: null,
      },
    ])
  })
})

describe('multi-host routing and 409 migration redirect', () => {
  it('follows a verified 409 space_host_mismatch receipt to the new host transport and caches the route', async () => {
    const callsOld: Array<string | undefined> = []
    const callsNew: Array<string | undefined> = []
    const oldTransport: PlatformTransport = {
      where: 'https://team-a.com',
      run: async (call) => {
        callsOld.push(call.action)
        throw new PlatformRefused('space_host_mismatch', 409, {
          space_id: 'spc_moved',
          to: {
            host_domain: 'team-b.com',
            im_node_id: 'im_0teamb00000',
            public_url: 'https://team-b.com',
          },
          receipt: 'signed.receipt.jws',
        })
      },
    }
    const newTransport: PlatformTransport = {
      where: 'https://team-b.com',
      run: async (call) => {
        callsNew.push(call.action)
        return { space_id: 'spc_moved', name: 'Moved Space' }
      },
    }
    const router = new PlatformRouter({
      transport: oldTransport,
      listSpaces: async () => [],
      verifyMigrationReceipt: async (details) =>
        (details as Record<string, unknown>)['receipt'] === 'signed.receipt.jws',
      resolveTransport: async (_spaceId, destination) =>
        destination?.host_domain === 'team-b.com' ? newTransport : undefined,
    })

    // First call hits old host -> gets 409 -> verifies receipt -> retries on new host.
    const first = await say(router, ask('space:spc_moved', { action: 'space.info' }))
    expect(first).toContain('Moved Space')
    expect(callsOld).toEqual(['space.info'])
    expect(callsNew).toEqual(['space.info'])

    // Second call uses the cached route directly without hitting the old host again.
    const second = await say(router, ask('space:spc_moved', { action: 'space.info' }))
    expect(second).toContain('Moved Space')
    expect(callsOld).toEqual(['space.info'])
    expect(callsNew).toEqual(['space.info', 'space.info'])
  })

  it('refuses to follow a 409 redirect when receipt verification fails', async () => {
    const callsNew: string[] = []
    const router = new PlatformRouter({
      transport: {
        where: 'https://team-a.com',
        run: async () => {
          throw new PlatformRefused('space_host_mismatch', 409, {
            space_id: 'spc_forged',
            to: { host_domain: 'evil.example', im_node_id: 'im_0evil000000' },
            receipt: 'forged.jws',
          })
        },
      },
      listSpaces: async () => [],
      verifyMigrationReceipt: async () => false,
      resolveTransport: async (_spaceId, destination) =>
        destination
          ? {
              where: 'https://evil.example',
              run: async () => {
                callsNew.push('should_not_run')
                return {}
              },
            }
          : undefined,
    })
    const said = await say(router, ask('space:spc_forged', { action: 'space.info' }))
    expect(said).toContain('space_host_mismatch')
    expect(callsNew).toEqual([])
  })
})
