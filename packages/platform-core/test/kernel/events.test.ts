/**
 * The event bus and the loop breaker (TC-MOD-06).
 *
 * Two collaborators can answer each other's writes without end. What is
 * asserted here is where such a chain is cut, who is told of it, and that a
 * person taking part starts everything over.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLATFORM_EVENT } from '../../src/events.js'
import { inboxCategoryOf, type EventPlan } from '../../src/kernel/index.js'
import { DOC, ITEM, SPACE, actor, openHarness, type Harness } from './harness.js'
import { AGENT, AGENT2, ADMIN, NICK } from './harness.js'

type Account = typeof AGENT

const plan = (account: Account | typeof NICK, objectUri: string = ITEM): EventPlan => ({
  event_type: PLATFORM_EVENT.WORK_UPDATED,
  actor: actor(account),
  space_id: SPACE,
  object_uri: objectUri,
})

type Plan = EventPlan

/** The event of a write the loop breaker let through. */
async function toldOf(harness: Harness, eventPlan: Plan) {
  const result = await harness.kernel.events.emit(eventPlan)
  if (result.tripped) throw new Error(`The write was cut: ${result.trip.reason}`)
  return result.event
}

/** Runs two agents answering each other on one object until the chain is cut. */
async function runaway(harness: Harness) {
  const depths: number[] = []
  for (let hop = 0; hop < 12; hop += 1) {
    const result = await harness.kernel.events.emit(plan(hop % 2 === 0 ? AGENT : AGENT2))
    if (result.tripped) return { depths, trip: result.trip }
    depths.push(result.event.agent_hop_depth)
  }
  throw new Error('The chain was never cut')
}

let h: Harness
beforeEach(async () => {
  h = await openHarness()
})
afterEach(async () => {
  await h.close()
})

describe('the loop breaker', () => {
  it('cuts an automated chain at the depth the Space allows', async () => {
    const { depths, trip } = await runaway(h)
    // Five links are told of. The sixth is where the Space says a chain ends.
    expect(depths).toEqual([0, 1, 2, 3, 4, 5])
    expect(trip).toMatchObject({ reason: 'hop_depth', reached: 6, limit: 6, notified: true })
    expect(h.events.map(({ actor_id, agent_hop_depth }) => [actor_id, agent_hop_depth])).toEqual([
      [AGENT.account_id, 0],
      [AGENT2.account_id, 1],
      [AGENT.account_id, 2],
      [AGENT2.account_id, 3],
      [AGENT.account_id, 4],
      [AGENT2.account_id, 5],
    ])
  })

  it('leaves the notice with those who govern the Space, and with nobody else', async () => {
    const { trip } = await runaway(h)
    // The owner and the admin are the ones asked to look.
    const notices = await h.kernel.inbox.list({ recipient_id: NICK.account_id })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      category: 'invite_system',
      event_type: PLATFORM_EVENT.LOOP_BREAKER,
      source_domain: 'platform',
      space_id: SPACE,
      object_uri: ITEM,
      // Whose write was the one cut, and not who wrote before it.
      actor_id: AGENT.account_id,
      payload: { reason: 'hop_depth', reached: 6, limit: 6, correlation_id: trip.correlation_id },
    })
    expect(await h.kernel.inbox.list({ recipient_id: ADMIN.account_id })).toHaveLength(1)
    for (const member of [AGENT, AGENT2])
      expect(await h.kernel.inbox.list({ recipient_id: member.account_id })).toHaveLength(0)
  })

  it('leaves one notice for one chain, and another for the next one on the same object', async () => {
    await runaway(h)
    await runaway(h)
    const notices = await h.kernel.inbox.list({ recipient_id: NICK.account_id })
    expect(notices).toHaveLength(2)
    // Each says which chain it was: a chain cut later is not the one cut before.
    expect(new Set(notices.map(({ dedup_key }) => dedup_key)).size).toBe(2)
  })

  it('starts every chain over when a person takes part', async () => {
    expect((await toldOf(h, plan(AGENT))).agent_hop_depth).toBe(0)
    expect((await toldOf(h, plan(AGENT2))).agent_hop_depth).toBe(1)
    expect((await toldOf(h, plan(AGENT))).agent_hop_depth).toBe(2)
    // A person's write is where a chain starts, however deep the one before was.
    expect((await toldOf(h, plan(NICK))).agent_hop_depth).toBe(0)
    expect((await toldOf(h, plan(AGENT))).agent_hop_depth).toBe(1)
    expect((await toldOf(h, plan(AGENT2))).agent_hop_depth).toBe(2)
  })

  it('reads the depth a Space allows from its own configuration', async () => {
    await h.close()
    h = await openHarness({ maxAgentHopDepth: 2 })
    const { depths, trip } = await runaway(h)
    expect(depths).toEqual([0, 1])
    expect(trip).toMatchObject({ reason: 'hop_depth', reached: 2, limit: 2 })
  })

  it('reads a limit of 0 as leaving no room for a chain, while a first write is never a link', async () => {
    await h.close()
    h = await openHarness({ maxAgentHopDepth: 0 })
    await toldOf(h, plan(AGENT))
    expect(await h.kernel.events.emit(plan(AGENT2))).toMatchObject({
      tripped: true,
      trip: { reason: 'hop_depth', reached: 1, limit: 0 },
    })
  })

  it('counts a write made while an event is being handled as one link deeper, whoever makes it', async () => {
    // A module that answers each event by writing again, as the same account:
    // the chain grows although nobody else takes part.
    const stop = h.kernel.events.on({
      name: 'answering module',
      listener: (event) => {
        const hop = Number(event.payload.hop ?? 0)
        return hop < 4
          ? h.kernel.events
              .emit({ ...plan(AGENT), payload: { hop: hop + 1 } })
              .then(() => undefined)
          : Promise.resolve()
      },
    })
    try {
      await toldOf(h, { ...plan(AGENT), payload: { hop: 0 } })
    } finally {
      stop()
    }
    expect(h.events.map(({ agent_hop_depth }) => agent_hop_depth)).toEqual([0, 1, 2, 3, 4])
    // Each link answers the one before it, and the chain keeps the id it began with.
    expect(h.events.slice(1).map(({ causation_id }) => causation_id)).toEqual(
      h.events.slice(0, -1).map(({ event_id }) => event_id),
    )
    expect(new Set(h.events.map(({ correlation_id }) => correlation_id)).size).toBe(1)
    expect(h.failures).toEqual([])
  })

  it('lets a write made while an event is handled stand on its own when told to', async () => {
    let own:
      { agent_hop_depth: number; causation_id: string | null; correlation_id: string } | undefined
    const stop = h.kernel.events.on({
      name: 'a module',
      listener: () =>
        h.kernel.events.emit({ ...plan(AGENT), payload: {}, in_reply_to: null }).then((result) => {
          if (!result.tripped) own = result.event
        }),
    })
    try {
      await toldOf(h, plan(AGENT))
    } finally {
      stop()
    }
    expect(own).toMatchObject({ agent_hop_depth: 0, causation_id: null })
    expect(own!.correlation_id).not.toBe(h.events[0]!.correlation_id)
  })

  it('does not read an account’s own next write to an object as an answer to something', async () => {
    // An agent working through a task writes the same object many times in a
    // row. None of that is a chain.
    const depths: number[] = []
    for (let write = 0; write < 9; write += 1)
      depths.push((await toldOf(h, plan(AGENT))).agent_hop_depth)
    expect(depths).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0])
  })

  it('keeps the chains of two objects apart', async () => {
    await toldOf(h, plan(AGENT))
    expect((await toldOf(h, plan(AGENT2, DOC))).agent_hop_depth).toBe(0)
    expect((await toldOf(h, plan(AGENT2))).agent_hop_depth).toBe(1)
  })

  it('cuts an agent that writes one object too often, says it once per window, and never cuts a person for writing', async () => {
    let clock = Date.parse('2026-12-12T09:00:00.000Z')
    await h.close()
    h = await openHarness({
      limits: { windowMs: 60_000, maxPerWindow: 3 },
      now: () => new Date(clock),
    })
    const writes = async (count: number) => {
      const outcomes: string[] = []
      for (let write = 0; write < count; write += 1) {
        const result = await h.kernel.events.emit(plan(AGENT))
        outcomes.push(result.tripped ? `cut:${result.trip.notified}` : 'told')
      }
      return outcomes
    }
    // Every write past the limit is cut. The first cut is said; the ones
    // behind it inside the window are the same thing said again.
    expect(await writes(6)).toEqual(['told', 'told', 'told', 'cut:true', 'cut:false', 'cut:false'])
    expect(await h.kernel.inbox.list({ recipient_id: NICK.account_id })).toHaveLength(1)

    // The window over, the account may write again, and is told of again when cut.
    clock += 60_001
    expect(await writes(4)).toEqual(['told', 'told', 'told', 'cut:true'])
    expect(await h.kernel.inbox.list({ recipient_id: NICK.account_id })).toHaveLength(2)

    // A person writing as often is working, not looping.
    for (let write = 0; write < 12; write += 1) await toldOf(h, plan(NICK))
  })
})

describe('the event bus', () => {
  it('carries what was written, by whom, and when, and tells only the listeners of its type', async () => {
    const told: string[] = []
    const stopWork = h.kernel.events.on(
      { name: 'work listener', listener: (event) => void told.push(`work:${event.event_type}`) },
      PLATFORM_EVENT.WORK_UPDATED,
    )
    const stopAll = h.kernel.events.on({
      listener: (event) => void told.push(`all:${event.event_type}`),
    })
    try {
      const event = await toldOf(h, {
        event_type: PLATFORM_EVENT.DOC_UPDATED,
        actor: actor(NICK),
        space_id: SPACE,
        object_uri: ITEM,
        payload: { version: 4, nested: { a: [1, 2] } },
      })
      await toldOf(h, plan(AGENT))
      expect(event).toMatchObject({
        event_type: PLATFORM_EVENT.DOC_UPDATED,
        space_id: SPACE,
        object_uri: ITEM,
        actor_id: NICK.account_id,
        actor_kind: 'human',
        payload: { version: 4, nested: { a: [1, 2] } },
        agent_hop_depth: 0,
        causation_id: null,
      })
      expect(Number.isFinite(Date.parse(event.occurred_at))).toBe(true)
    } finally {
      stopWork()
      stopAll()
    }
    // Listeners are told in the order they asked to be, and only those of the type.
    expect(told).toEqual([
      `all:${PLATFORM_EVENT.DOC_UPDATED}`,
      `work:${PLATFORM_EVENT.WORK_UPDATED}`,
      `all:${PLATFORM_EVENT.WORK_UPDATED}`,
    ])
  })

  it('keeps one listener’s failure from the others and from the writer, and says what it was', async () => {
    const stopFailing = h.kernel.events.on({
      name: 'the failing one',
      listener: () => {
        throw new Error('the push channel is gone')
      },
    })
    const stopLate = h.kernel.events.on({
      listener: () => Promise.reject(new Error('told too late')),
    })
    try {
      await toldOf(h, plan(NICK))
    } finally {
      stopFailing()
      stopLate()
    }
    expect(h.failures.map(({ name, error }) => [name, (error as Error).message])).toEqual([
      ['the failing one', 'the push channel is gone'],
      [undefined, 'told too late'],
    ])
    expect(h.events).toHaveLength(1)
  })

  it('gives every event that goes to an inbox its group, and no other', () => {
    expect(inboxCategoryOf(PLATFORM_EVENT.PROPOSAL_REQUESTED)).toBe('approval')
    for (const eventType of [
      PLATFORM_EVENT.WORK_ASSIGNED,
      PLATFORM_EVENT.OBJECT_MENTIONED,
      PLATFORM_EVENT.DOC_SUGGESTION_CREATED,
      PLATFORM_EVENT.PROPOSAL_DECIDED,
      PLATFORM_EVENT.FEDERATED_NOTICE,
    ])
      expect(inboxCategoryOf(eventType), eventType).toBe('assign_mention')
    for (const eventType of [
      PLATFORM_EVENT.IM_INVITE_RECEIVED,
      PLATFORM_EVENT.IM_HOST_EVICTION,
      PLATFORM_EVENT.LOOP_BREAKER,
    ])
      expect(inboxCategoryOf(eventType), eventType).toBe('invite_system')
    // An event that is only a push frame is not a notice, and nor is anything that is not an event.
    expect(inboxCategoryOf(PLATFORM_EVENT.DOC_UPDATED)).toBeUndefined()
    expect(inboxCategoryOf('toString')).toBeUndefined()
  })
})
