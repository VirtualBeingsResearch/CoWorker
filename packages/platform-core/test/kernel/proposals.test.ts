/**
 * Proposals, and approving one in two parts (TC-MOD-02).
 *
 * Everything that is kept is written in one transaction. Only once that has
 * committed is anything told of it that cannot be taken back. What is asserted
 * here is that order, and that a failure before the commit leaves nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLATFORM_EVENT } from '../../src/events.js'
import { isPlatformError, PlatformError } from '../../src/errors.js'
import type { ActionContext, ActionExecutor } from '../../src/kernel/index.js'
import type { ProposalAction } from '../../src/storage/index.js'
import { proposalUri } from '../../src/uri.js'
import {
  AGENT,
  DOC,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
  openHarness,
  type Harness,
} from './harness.js'

const config = (spaceId: string) => ({
  space_id: spaceId,
  slug: null,
  host_domain: 'team-a.com',
  enabled_modules_json: '["im"]',
  max_agent_hop_depth: 6,
  migrated_to_json: null,
  created_at: '2026-12-12T09:00:00.000Z',
  updated_at: '2026-12-12T09:00:00.000Z',
})

interface RecorderOptions {
  type?: string
  /** What the action locks, when it locks something. */
  lock?: string
  /** What makes carrying it fail, after it has written, while it says so. */
  fail?: () => Error | undefined
  /** A row the action writes before it fails or finishes. */
  write?: string
}

let h: Harness

/** An action that writes a row, and says where it was when. */
function recorder(log: string[], options: RecorderOptions = {}): ActionExecutor {
  const type = options.type ?? 'test.record'
  return {
    type,
    lockKey: () => options.lock ?? null,
    async serialise<T>(_action: ProposalAction, _context: ActionContext, work: () => Promise<T>) {
      log.push(`hold:${options.lock}:${h.kernel.db.inTransaction}`)
      try {
        return await work()
      } finally {
        log.push(`release:${options.lock}`)
      }
    },
    async run(_action, context) {
      log.push(`run:${type}:${h.kernel.db.inTransaction}:${context.proposal.status}`)
      if (options.write) await h.kernel.repos.spaceConfigs.put(config(options.write))
      const failure = options.fail?.()
      if (failure) throw failure
      return {
        affected_uris: [DOC],
        summary: '{"recorded":true}',
        afterCommit: () => void log.push(`afterCommit:${type}:${h.kernel.db.inTransaction}`),
        event: { event_type: PLATFORM_EVENT.DOC_UPDATED, object_uri: DOC, payload: { by: type } },
      }
    },
  }
}

const ask = (extra: Partial<Parameters<typeof h.kernel.proposals.create>[1]> = {}) =>
  h.kernel.proposals.create(actor(AGENT), {
    space_id: SPACE,
    title: '关闭 CORE-108',
    summary: '采纳修订建议后关闭',
    primary_uri: DOC,
    actions: [{ type: 'test.record' }],
    reviewer_ids: [OTHER.account_id],
    ...extra,
  })

const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'passed'
  } catch (thrown) {
    if (!isPlatformError(thrown)) return `driver error: ${String(thrown)}`
    return thrown.details ? `${thrown.code} ${JSON.stringify(thrown.details)}` : thrown.code
  }
}

beforeEach(async () => {
  h = await openHarness()
  h.access.allow(AGENT.account_id, DOC, 'suggest')
  h.access.allow(OTHER.account_id, DOC, 'approve')
  h.kernel.actions.register(recorder([]))
})
afterEach(async () => {
  await h.close()
})

describe('asking for a change', () => {
  it('puts the proposal in the inbox of those asked to decide, in the same transaction as the asking', async () => {
    const proposal = await ask({ reviewer_ids: [OTHER.account_id, OTHER.account_id] })
    expect(proposal).toMatchObject({
      space_id: SPACE,
      title: '关闭 CORE-108',
      proposer_id: AGENT.account_id,
      primary_uri: DOC,
      actions: [{ type: 'test.record' }],
      reviewer_ids: [OTHER.account_id],
      status: 'pending',
    })
    expect(await h.kernel.repos.proposals.get(proposal.proposal_id)).toEqual(proposal)
    const [request] = await h.kernel.inbox.list({ recipient_id: OTHER.account_id })
    expect(request).toMatchObject({
      category: 'approval',
      event_type: PLATFORM_EVENT.PROPOSAL_REQUESTED,
      source_domain: 'proposal',
      object_uri: DOC,
      title: '关闭 CORE-108',
      summary: '采纳修订建议后关闭',
      actor_id: AGENT.account_id,
      payload: { proposal_uri: proposalUri(SPACE, proposal.proposal_id) },
    })
    // Whoever asked is not asked to decide their own proposal.
    expect(await h.kernel.inbox.list({ recipient_id: AGENT.account_id })).toEqual([])
    expect(h.events.map(({ event_type, payload }) => [event_type, payload.proposal_uri])).toEqual([
      [PLATFORM_EVENT.PROPOSAL_REQUESTED, proposalUri(SPACE, proposal.proposal_id)],
    ])
    expect(await h.kernel.repos.audit.list(SPACE)).toMatchObject([
      {
        action: 'proposal.create',
        actor_id: AGENT.account_id,
        actor_kind: 'agent',
        target_uri: DOC,
      },
    ])
  })

  it('is refused before anything is written when it asks for what no module can carry out', async () => {
    expect(await outcome(() => ask({ actions: [{ type: 'doc.delete_everything' }] }))).toBe(
      'invalid_params {"actions":"no_module_carries_this_out"}',
    )
    expect(
      await outcome(() => ask({ actions: [{ what: 'no type' }] as unknown as ProposalAction[] })),
    ).toBe('invalid_params {"actions":"an_action_has_no_type"}')
    expect(await outcome(() => ask({ actions: [] }))).toBe('invalid_params {"actions":"no_action"}')
    expect(await outcome(() => ask({ reviewer_ids: [] }))).toBe(
      'invalid_params {"reviewer_ids":"nobody_is_asked"}',
    )
    expect(await outcome(() => ask({ reviewer_ids: ['acc_01HZX0GHST00000000000000'] }))).toBe(
      'invalid_params {"reviewer_ids":"not_an_account"}',
    )
    expect(await outcome(() => ask({ reviewer_ids: [OUTSIDER.account_id] }))).toBe(
      'invalid_params {"reviewer_ids":"not_an_account"}',
    )
    await h.kernel.repos.accounts.putAccount({ ...NICK, status: 'suspended' })
    h.access.allow(NICK.account_id, DOC, 'approve')
    expect(await outcome(() => ask({ reviewer_ids: [NICK.account_id] }))).toBe(
      'invalid_params {"reviewer_ids":"not_an_account"}',
    )
    await h.kernel.repos.accounts.putAccount(NICK)
    expect(
      await outcome(() => ask({ primary_uri: 'obj:doc:elsewhere:doc_01HZX0ELSEWHERE0000000' })),
    ).toBe('invalid_params {"primary_uri":"not_in_this_space"}')
    expect(await outcome(() => ask({ primary_uri: `space:${SPACE}` }))).toBe(
      'invalid_params {"primary_uri":"not_an_object_uri"}',
    )
    expect(await outcome(() => ask({ title: '   ' }))).toBe('invalid_params {"title":"empty"}')
    expect(await h.kernel.repos.proposals.list(SPACE)).toEqual([])
    expect(h.events).toEqual([])
  })

  it('is refused when an action cannot be carried out as written, before anything is written', async () => {
    h.kernel.actions.register({
      type: 'test.stale',
      async validate() {
        throw new PlatformError('block_or_version_conflict')
      },
      async run() {
        throw new Error('never reached')
      },
    })
    const before = h.events.length
    expect(await outcome(() => ask({ actions: [{ type: 'test.stale' }] }))).toBe(
      'block_or_version_conflict',
    )
    expect(h.events).toHaveLength(before)
    expect(await h.kernel.repos.proposals.list(SPACE)).toEqual([])
  })

  it('takes the suggest capability on the object', async () => {
    expect(await outcome(() => ask())).toBe('passed')
    h.access.allow(NICK.account_id, DOC, 'view')
    await expect(
      h.kernel.proposals.create(actor(NICK), {
        space_id: SPACE,
        title: '关闭 CORE-108',
        primary_uri: DOC,
        actions: [{ type: 'test.record' }],
        reviewer_ids: [OTHER.account_id],
      }),
    ).rejects.toMatchObject({ code: 'permission_denied', details: { action: 'suggest' } })
  })
})

describe('approving a proposal', () => {
  it('keeps everything in one transaction, and only then does what cannot be taken back', async () => {
    const log: string[] = []
    h.kernel.actions.register(recorder(log, { type: 'test.write', write: 'kept' }))
    const proposal = await ask({ actions: [{ type: 'test.write' }] })
    const toldBefore = h.events.length

    const approved = await h.kernel.proposals.decide(
      actor(OTHER),
      proposal.proposal_id,
      'approved',
      '同意',
    )
    expect(approved).toMatchObject({
      status: 'approved',
      decided_by: OTHER.account_id,
      decision_note: '同意',
    })
    // The action ran inside the transaction, after the decision was written.
    // What cannot be taken back ran after the transaction, and not before.
    expect(log).toEqual(['run:test.write:true:approved', 'afterCommit:test.write:false'])
    expect(await h.kernel.repos.spaceConfigs.get('kept')).toEqual(config('kept'))

    // The decision is on record, with what it did and the proposal it was.
    const entries = await h.kernel.repos.audit.list(SPACE, { proposal_id: proposal.proposal_id })
    expect(
      entries.map(({ action, target_uri, actor_id, after_summary }) => [
        action,
        target_uri,
        actor_id,
        after_summary,
      ]),
    ).toEqual([
      ['proposal.approve', DOC, OTHER.account_id, '{"status":"approved"}'],
      ['test.write', DOC, OTHER.account_id, '{"recorded":true}'],
    ])
    // Whoever asked is told the outcome.
    expect(await h.kernel.inbox.list({ recipient_id: AGENT.account_id })).toMatchObject([
      {
        event_type: PLATFORM_EVENT.PROPOSAL_DECIDED,
        summary: '同意',
        actor_id: OTHER.account_id,
        payload: { decision: 'approved', note: '同意' },
      },
    ])
    // The action's event goes out before the decision's, and both after the commit.
    expect(
      h.events
        .slice(toldBefore)
        .map(({ event_type, payload }) => [event_type, payload.by ?? payload.decision]),
    ).toEqual([
      [PLATFORM_EVENT.DOC_UPDATED, 'test.write'],
      [PLATFORM_EVENT.PROPOSAL_DECIDED, 'approved'],
    ])
    expect(h.events.at(-1)!.payload.affected_uris).toEqual([DOC])
  })

  it('rolls back everything, and tells no connection, when an action cannot be carried out', async () => {
    const log: string[] = []
    let failure: Error | undefined = new PlatformError('block_or_version_conflict')
    h.kernel.actions.register(
      recorder(log, { type: 'test.write', write: 'kept', fail: () => failure }),
    )
    const proposal = await ask({ actions: [{ type: 'test.write' }] })
    const toldBefore = h.events.length

    await expect(
      h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved'),
    ).rejects.toMatchObject({ code: 'block_or_version_conflict' })
    // Nothing the action wrote is kept, and nothing was told of it.
    expect(log).toEqual(['run:test.write:true:approved'])
    expect(await h.kernel.repos.spaceConfigs.get('kept')).toBeUndefined()
    expect(await h.kernel.repos.proposals.get(proposal.proposal_id)).toMatchObject({
      status: 'pending',
    })
    expect(await h.kernel.inbox.list({ recipient_id: AGENT.account_id })).toEqual([])
    expect(h.events).toHaveLength(toldBefore)
    expect(await h.kernel.repos.audit.list(SPACE, { proposal_id: proposal.proposal_id })).toEqual(
      [],
    )

    // The proposal is still waiting, and is approved once the action can be carried out.
    failure = undefined
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved'),
      ),
    ).toBe('passed')
  })

  it('lets a proposal be decided once, by one of two who decide at the same time', async () => {
    const log: string[] = []
    h.kernel.actions.register(recorder(log, { type: 'other' }))
    const proposal = await ask({ actions: [{ type: 'other' }] })
    const decided = await Promise.allSettled([
      h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved'),
      h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'rejected'),
    ])
    expect(decided.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    const refused = decided.find((entry) => entry.status === 'rejected')
    expect(isPlatformError(refused!.reason) && refused!.reason.code).toBe(
      'block_or_version_conflict',
    )
    // The action was carried out once, and the one decision is whole.
    expect(log.filter((entry) => entry.startsWith('run:'))).toHaveLength(1)
    expect(await h.kernel.repos.proposals.get(proposal.proposal_id)).toMatchObject({
      status: 'approved',
    })
  })

  it('holds what an action locks from before the transaction opens until what follows the commit has run', async () => {
    const log: string[] = []
    h.kernel.actions.register(recorder(log, { type: 'first', lock: 'doc:b' }))
    h.kernel.actions.register(recorder(log, { type: 'second', lock: 'doc:a' }))
    const proposal = await ask({
      actions: [{ type: 'first' }, { type: 'second' }],
    })
    await h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved')
    // Locks are taken least name first whatever order the actions were asked
    // in, so that two decisions cannot each wait for what the other holds.
    // The actions themselves run in the order they were asked for.
    expect(log).toEqual([
      'hold:doc:a:false',
      'hold:doc:b:false',
      'run:first:true:approved',
      'run:second:true:approved',
      'afterCommit:first:false',
      'afterCommit:second:false',
      'release:doc:b',
      'release:doc:a',
    ])
  })

  it('acquires a shared lockKey only once when multiple actions target the same object', async () => {
    const log: string[] = []
    h.kernel.actions.register(recorder(log, { type: 'same.first', lock: 'doc:same' }))
    h.kernel.actions.register(recorder(log, { type: 'same.second', lock: 'doc:same' }))
    const proposal = await ask({
      actions: [{ type: 'same.first' }, { type: 'same.second' }],
    })
    await h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved')
    expect(log).toEqual([
      'hold:doc:same:false',
      'run:same.first:true:approved',
      'run:same.second:true:approved',
      'afterCommit:same.first:false',
      'afterCommit:same.second:false',
      'release:doc:same',
    ])
  })

  it('goes on when what cannot be taken back fails, says so, and keeps the approval', async () => {
    h.kernel.actions.register({
      type: 'test.unreachable',
      async run() {
        return {
          affected_uris: [],
          summary: '{}',
          afterCommit: () => {
            throw new Error('the live document is gone')
          },
        }
      },
    })
    const proposal = await ask({ actions: [{ type: 'test.unreachable' }, { type: 'test.record' }] })
    const approved = await h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved')
    expect(approved.status).toBe('approved')
    expect(h.afterCommitErrors.map((error) => (error as Error).message)).toEqual([
      'the live document is gone',
    ])
    // The decision is still told of.
    expect(h.events.at(-1)).toMatchObject({ event_type: PLATFORM_EVENT.PROPOSAL_DECIDED })
  })
})

describe('who may decide', () => {
  it('takes the approve capability, and leaves a writer no say on their own proposal', async () => {
    const proposal = await ask()
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(AGENT), proposal.proposal_id, 'approved'),
      ),
    ).toBe('permission_denied {"action":"approved"}')
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(AGENT), proposal.proposal_id, 'rejected'),
      ),
    ).toBe('permission_denied {"action":"rejected"}')
    h.access.allow(NICK.account_id, DOC, 'edit')
    // Editing is not reviewing: `edit` does not cover `approve`.
    expect(
      await outcome(() => h.kernel.proposals.decide(actor(NICK), proposal.proposal_id, 'approved')),
    ).toBe('permission_denied {"action":"approve"}')
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'withdrawn'),
      ),
    ).toBe('invalid_params {"decision":"a_proposal_is_withdrawn_by_its_writer"}')
    expect(await h.kernel.repos.proposals.get(proposal.proposal_id)).toMatchObject({
      status: 'pending',
    })
  })

  it('tells an account that may not see the object that the proposal is not there', async () => {
    const proposal = await ask()
    expect(await outcome(() => h.kernel.proposals.get(actor(OUTSIDER), proposal.proposal_id))).toBe(
      'not_found',
    )
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(OUTSIDER), proposal.proposal_id, 'approved'),
      ),
    ).toBe('not_found')
    expect(await h.kernel.proposals.list(actor(OUTSIDER), SPACE)).toEqual([])
    // Whoever asked, whoever was asked to decide, and whoever may see the object.
    h.access.allow(NICK.account_id, DOC, 'view')
    expect(await h.kernel.proposals.list(actor(AGENT), SPACE)).toHaveLength(1)
    expect(await h.kernel.proposals.list(actor(OTHER), SPACE)).toHaveLength(1)
    expect(await h.kernel.proposals.list(actor(NICK), SPACE)).toHaveLength(1)
    expect(await h.kernel.proposals.list(actor(NICK), 'elsewhere')).toEqual([])

    // Revoking view access hides the proposal even from its proposer and reviewer.
    h.access.revoke(AGENT.account_id, DOC)
    h.access.revoke(OTHER.account_id, DOC)
    expect(await outcome(() => h.kernel.proposals.get(actor(AGENT), proposal.proposal_id))).toBe(
      'not_found',
    )
    expect(await outcome(() => h.kernel.proposals.get(actor(OTHER), proposal.proposal_id))).toBe(
      'not_found',
    )
    expect(await h.kernel.proposals.list(actor(AGENT), SPACE)).toEqual([])
    expect(await h.kernel.proposals.list(actor(OTHER), SPACE)).toEqual([])
  })

  it('closes a proposal without carrying anything out, and tells whoever wrote it', async () => {
    const proposal = await ask()
    const refused = await h.kernel.proposals.decide(
      actor(OTHER),
      proposal.proposal_id,
      'changes_requested',
      '再补一段测试',
    )
    expect(refused).toMatchObject({ status: 'changes_requested', decision_note: '再补一段测试' })
    expect(await h.kernel.inbox.list({ recipient_id: AGENT.account_id })).toMatchObject([
      { event_type: PLATFORM_EVENT.PROPOSAL_DECIDED, payload: { decision: 'changes_requested' } },
    ])
    // A proposal that is decided is not decided again.
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved'),
      ),
    ).toBe('block_or_version_conflict')
    expect(h.events.filter(({ event_type }) => event_type === PLATFORM_EVENT.DOC_UPDATED)).toEqual(
      [],
    )
  })

  it('is taken back only by whoever wrote it', async () => {
    const proposal = await ask()
    expect(
      await outcome(() => h.kernel.proposals.withdraw(actor(OTHER), proposal.proposal_id)),
    ).toBe('permission_denied {"action":"withdraw"}')
    expect(await h.kernel.proposals.withdraw(actor(AGENT), proposal.proposal_id)).toMatchObject({
      status: 'withdrawn',
      decided_by: AGENT.account_id,
    })
    // Taken back, it is no longer waiting to be decided.
    expect(
      await outcome(() =>
        h.kernel.proposals.decide(actor(OTHER), proposal.proposal_id, 'approved'),
      ),
    ).toBe('block_or_version_conflict')
    expect(
      await outcome(() => h.kernel.proposals.withdraw(actor(AGENT), proposal.proposal_id)),
    ).toBe('block_or_version_conflict')
    expect(
      await outcome(() => h.kernel.proposals.decide(actor(OTHER), 'prop_nowhere', 'approved')),
    ).toBe('not_found')
  })
})
