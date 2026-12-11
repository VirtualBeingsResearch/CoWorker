/**
 * Work runs: the progress of a piece of work on an object.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPlatformError } from '../../src/errors.js'
import { PLATFORM_EVENT } from '../../src/events.js'
import { ITEM, NICK, OTHER, OUTSIDER, SPACE, actor, openHarness, type Harness } from './harness.js'
import { AGENT } from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await openHarness()
  h.access.allow(AGENT.account_id, ITEM, 'comment')
  h.access.allow(NICK.account_id, ITEM, 'admin')
  h.access.allow(OTHER.account_id, ITEM, 'view')
})
afterEach(async () => {
  await h.close()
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

const start = () =>
  h.kernel.runs.start(actor(AGENT), {
    space_id: SPACE,
    target_uri: ITEM,
    title: '定位断链根因',
    phase_label: '定位根因',
    external_session_ref: 'sess_01',
  })

describe('work runs', () => {
  it('keeps a run in the collaborator’s own words, and its steps in order with whoever reported them', async () => {
    const run = await start()
    expect(run).toMatchObject({
      space_id: SPACE,
      target_uri: ITEM,
      actor_id: AGENT.account_id,
      title: '定位断链根因',
      status: 'in_progress',
      phase_label: '定位根因',
      external_session_ref: 'sess_01',
      artifacts: [],
      finished_at: null,
    })
    // Whoever reports a step is recorded with it, and it need not be who started the run.
    const first = await h.kernel.runs.step(actor(NICK), run.run_id, {
      label: '复现问题',
      detail: '3 次中有 1 次失败',
    })
    const second = await h.kernel.runs.step(actor(AGENT), run.run_id, {
      label: '提出修复',
      status: 'running',
    })
    expect(first).toMatchObject({ seq: 1, status: 'completed', actor_id: NICK.account_id })
    expect(second).toMatchObject({
      seq: 2,
      status: 'running',
      actor_id: AGENT.account_id,
      detail: null,
    })

    // A step reported again replaces itself, where it was.
    const again = await h.kernel.runs.step(actor(AGENT), run.run_id, {
      step_id: second.step_id,
      label: '提出修复并通过自测',
      status: 'completed',
    })
    expect(again).toMatchObject({ step_id: second.step_id, seq: 2, status: 'completed' })
    expect(await h.kernel.runs.steps(actor(OTHER), run.run_id)).toEqual([first, again])

    // Another step where a number is taken is refused, and the number it keeps is its own.
    expect(
      await outcome(() =>
        h.kernel.runs.step(actor(AGENT), run.run_id, { label: '挤进来', seq: 2 }),
      ),
    ).toBe('invalid_params {"seq":"work_run_step_seq_taken"}')
    expect(
      await outcome(() =>
        h.kernel.runs.step(actor(AGENT), run.run_id, {
          step_id: second.step_id,
          label: '挪位置',
          seq: 3,
        }),
      ),
    ).toBe('invalid_params {"seq":"the_step_keeps_its_number"}')
    expect(h.events.at(-1)).toMatchObject({
      event_type: PLATFORM_EVENT.WORK_RUN_UPDATED,
      actor_id: AGENT.account_id,
      object_uri: ITEM,
      payload: { run_id: run.run_id, status: 'in_progress', step_id: again.step_id, seq: 2 },
    })
    // A step of another run is not this run's to report again.
    const otherRun = await start()
    expect(
      await outcome(() =>
        h.kernel.runs.step(actor(AGENT), otherRun.run_id, { step_id: first.step_id, label: 'x' }),
      ),
    ).toBe('not_found')
    expect(await h.kernel.runs.steps(actor(OTHER), otherRun.run_id)).toEqual([])
  })

  it('moves a run through its stages, and leaves what finished as a record', async () => {
    const run = await start()
    const waiting = await h.kernel.runs.update(actor(AGENT), run.run_id, {
      status: 'waiting_approval',
      phase_label: '等待审阅',
      summary: '已修复',
    })
    expect(waiting).toMatchObject({
      status: 'waiting_approval',
      phase_label: '等待审阅',
      summary: '已修复',
      finished_at: null,
    })
    const done = await h.kernel.runs.update(actor(AGENT), run.run_id, {
      status: 'completed',
      phase_label: null,
      artifacts: [{ uri: 'obj:drive:team:drv_01HZX0FILE000000000000' }],
    })
    expect(done).toMatchObject({
      status: 'completed',
      phase_label: null,
      artifacts: [{ uri: 'obj:drive:team:drv_01HZX0FILE000000000000' }],
      summary: '已修复',
    })
    expect(done.finished_at).not.toBeNull()

    // What finished is a record. It is not brought back by editing it.
    expect(
      await outcome(() =>
        h.kernel.runs.update(actor(AGENT), run.run_id, { status: 'in_progress' }),
      ),
    ).toBe('block_or_version_conflict')
    expect((await h.kernel.repos.runs.getRun(run.run_id))!.status).toBe('completed')
    // Its steps may still grow: a report that arrives late is still a report.
    expect(
      await h.kernel.runs.step(actor(NICK), run.run_id, { label: ' CI 通过', detail: 'build 412' }),
    ).toMatchObject({
      seq: 1,
      label: 'CI 通过',
      detail: 'build 412',
    })
    expect(await h.kernel.runs.list(actor(OTHER), ITEM)).toEqual([done])
    expect(await h.kernel.runs.steps(actor(OTHER), run.run_id)).toHaveLength(1)
  })

  it('is told of by an account that may comment on the object, and read by one that may see it', async () => {
    const run = await start()
    for (const refused of [
      () => h.kernel.runs.start(actor(OUTSIDER), { space_id: SPACE, target_uri: ITEM, title: 'x' }),
      () => h.kernel.runs.update(actor(OTHER), run.run_id, { summary: '只读' }),
      () => h.kernel.runs.step(actor(OTHER), run.run_id, { label: '只读' }),
    ])
      expect(await outcome(refused)).toBe('permission_denied {"action":"comment"}')
    expect(await outcome(() => h.kernel.runs.list(actor(OUTSIDER), ITEM))).toBe(
      'permission_denied {"action":"view"}',
    )
    expect(await outcome(() => h.kernel.runs.steps(actor(OUTSIDER), run.run_id))).toBe(
      'permission_denied {"action":"view"}',
    )
    expect(await outcome(() => h.kernel.runs.list(actor(OTHER), 'not an address'))).toBe(
      'permission_denied {"action":"view"}',
    )
    expect(await outcome(() => h.kernel.runs.steps(actor(OTHER), 'run_nowhere'))).toBe('not_found')
  })

  it('refuses what is not a run, a step or a stage before anything is written', async () => {
    const run = await start()
    expect(
      await outcome(() =>
        h.kernel.runs.start(actor(AGENT), { space_id: SPACE, target_uri: ITEM, title: '  ' }),
      ),
    ).toBe('invalid_params {"title":"empty"}')
    expect(
      await outcome(() =>
        h.kernel.runs.start(actor(AGENT), {
          space_id: SPACE,
          target_uri: ITEM,
          title: 'x',
          status: 'finished' as never,
        }),
      ),
    ).toBe('invalid_params {"status":"unknown_value"}')
    expect(
      await outcome(() =>
        h.kernel.runs.update(actor(AGENT), run.run_id, { artifacts: 'a file' as never }),
      ),
    ).toBe('invalid_params {"artifacts":"not_a_list"}')
    expect(
      await outcome(() => h.kernel.runs.step(actor(AGENT), run.run_id, { label: 'x', seq: 0 })),
    ).toBe('invalid_params {"seq":"not_a_step_number"}')
    expect(
      await outcome(() => h.kernel.runs.step(actor(AGENT), 'run_nowhere', { label: 'x' })),
    ).toBe('not_found')
    expect(await h.kernel.repos.runs.listRuns(SPACE, ITEM)).toHaveLength(1)
    expect(await h.kernel.repos.runs.listSteps(run.run_id)).toEqual([])
  })

  it('keeps the stage a run was at on record', async () => {
    const run = await start()
    await h.kernel.runs.update(actor(AGENT), run.run_id, {
      status: 'waiting_approval',
      phase_label: '法务审阅',
    })
    const entries = await h.kernel.repos.audit.list(SPACE, { target_uri: ITEM })
    expect(
      entries.map(({ action, before_summary, after_summary }) => [
        action,
        before_summary,
        after_summary,
      ]),
    ).toEqual([
      [
        'work.run.update',
        '{"status":"in_progress","phase_label":"定位根因"}',
        '{"status":"waiting_approval","phase_label":"法务审阅"}',
      ],
      ['work.run.start', null, '{"run_id":"' + run.run_id + '","status":"in_progress"}'],
    ])
  })
})
