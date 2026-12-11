/**
 * The modules that are mounted, and the questions handed to the one that owns
 * an object.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Hono } from 'hono'
import { PLATFORM_EVENT } from '../../src/events.js'
import {
  ModuleRegistry,
  type DomainEventEnvelope,
  type SpaceModule,
} from '../../src/kernel/index.js'
import { DOC, FILE, ITEM, NICK, OTHER, SPACE, actor, openHarness, type Harness } from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await openHarness()
  h.access.allow(NICK.account_id, DOC, 'view')
  h.access.allow(NICK.account_id, ITEM, 'view')
  h.modules.doc.titles.set(DOC, 'im-proto 网络规范')
  h.modules.work.titles.set(ITEM, 'CORE-108')
})
afterEach(async () => {
  await h.close()
})

describe('the mounted modules', () => {
  it('are mounted once each, and listed in the order the URI scheme names them', () => {
    expect(() => h.kernel.modules.register(h.modules.work)).toThrow('mounted twice')
    expect(h.kernel.modules.list().map(({ id }) => id)).toEqual(['doc', 'work', 'drive'])
    expect(h.kernel.modules.get('doc')).toBe(h.modules.doc)
    expect(h.kernel.modules.get('im')).toBeUndefined()
  })

  it('hand a question about an object to the module that owns it, whatever else the address carries', () => {
    expect(h.kernel.modules.ownerOf(`${DOC}#blk_0002?via=team-a.com`)).toBe(h.modules.doc)
    expect(h.kernel.modules.ownerOf(ITEM)).toBe(h.modules.work)
    expect(h.kernel.modules.ownerOf(FILE)).toBe(h.modules.drive)
    // Not an object, or an object of a module that is not mounted.
    expect(h.kernel.modules.ownerOf(`space:${SPACE}`)).toBeUndefined()
    expect(h.kernel.modules.ownerOf('obj:im:team:room_general')).toBeUndefined()
    expect(h.kernel.modules.ownerOf('https://team-a.com/doc/1')).toBeUndefined()
  })

  it('answer for one account, and say what an object is called', async () => {
    expect(await h.kernel.access.can(actor(NICK), DOC, 'view')).toBe(true)
    expect(await h.kernel.access.can(actor(OTHER), DOC, 'view')).toBe(false)
    // An object of a module that is not mounted is nobody's to let anyone do anything with.
    expect(await h.kernel.access.can(actor(NICK), 'obj:im:team:room_general', 'view')).toBe(false)
    expect(await h.kernel.modules.objectTitle(`${DOC}#blk_0002`)).toBe('im-proto 网络规范')
    expect(await h.kernel.modules.objectTitle('obj:im:team:room_general')).toBeNull()
  })

  it('answer the cards of several objects, each once and in the order asked', async () => {
    const cards = await h.kernel.modules.resolveCards(
      [`${DOC}?via=team-a.com`, ITEM, `${DOC}#blk_0002`, ITEM],
      actor(NICK),
    )
    expect(cards).toEqual([
      { object_uri: DOC, state: 'ok', module: 'doc', title: 'im-proto 网络规范' },
      { object_uri: ITEM, state: 'ok', module: 'work', title: 'CORE-108' },
    ])
  })

  it('answer an account that may not see an object with a card that says nothing else', async () => {
    const [card] = await h.kernel.modules.resolveCards([DOC], actor(OTHER))
    // Not its title, and not whether it is there at all.
    expect(card).toEqual({ object_uri: DOC, state: 'forbidden' })
    expect(Object.keys(card!).sort()).toEqual(['object_uri', 'state'])
    expect(JSON.stringify(card)).not.toContain('im-proto')
  })

  it('answer for an object nobody owns that it is not found', async () => {
    expect(await h.kernel.modules.resolveCards(['obj:im:team:room_general'], actor(NICK))).toEqual([
      { object_uri: 'obj:im:team:room_general', state: 'not_found' },
    ])
    // Not an address at all is no object either, and does not stop the others being answered.
    expect(await h.kernel.modules.resolveCards(['not an address', ITEM], actor(NICK))).toEqual([
      { object_uri: 'not an address', state: 'not_found' },
      { object_uri: ITEM, state: 'ok', module: 'work', title: 'CORE-108' },
    ])
  })

  it('let one module failing to answer keep the others from nothing, and say that it failed', async () => {
    h.modules.doc.failFor = DOC
    const cards = await h.kernel.modules.resolveCards([DOC, ITEM], actor(NICK))
    expect(cards).toEqual([
      { object_uri: DOC, state: 'not_found' },
      { object_uri: ITEM, state: 'ok', module: 'work', title: 'CORE-108' },
    ])
    expect((h.afterCommitErrors[0] as Error).message).toBe('the module failed')
  })
})

describe('modules that act on what was written', () => {
  it('are told of every event after the write, each on its own', async () => {
    await h.kernel.events.emit({
      event_type: PLATFORM_EVENT.WORK_UPDATED,
      actor: actor(NICK),
      space_id: SPACE,
      object_uri: ITEM,
      payload: { version: 2 },
    })
    expect(h.modules.doc.told).toHaveLength(1)
    expect(h.modules.work.told).toMatchObject([
      { event_type: PLATFORM_EVENT.WORK_UPDATED, payload: { version: 2 } },
    ])
    expect(h.modules.drive.told).toHaveLength(1)
  })

  it('keep one module failing from the others, and from the writer', async () => {
    h.modules.work.failFor = ITEM
    expect(
      (
        await h.kernel.events.emit({
          event_type: PLATFORM_EVENT.WORK_UPDATED,
          actor: actor(NICK),
          space_id: SPACE,
          object_uri: ITEM,
        })
      ).tripped,
    ).toBe(false)
    expect(h.modules.doc.told).toHaveLength(1)
    expect(h.modules.drive.told).toHaveLength(1)
    expect(h.modules.work.told).toEqual([])
    expect((h.afterCommitErrors[0] as Error).message).toBe('the module failed')
  })

  it('are asked through the registry, which a module that is not mounted is never', async () => {
    const told: string[] = []
    const registry = new ModuleRegistry()
    const listening: SpaceModule = {
      id: 'im',
      registerRoutes(_app: Hono) {},
      projectObject: () => Promise.reject(new Error('never asked')),
      resolveCardSummary: (uri) =>
        Promise.resolve({ object_uri: uri, state: 'not_found' as const }),
      checkAccess: () => Promise.resolve(false),
      async onDomainEvent(event) {
        told.push(event.event_type)
      },
    }
    const event: DomainEventEnvelope = {
      event_id: 'evt_01HZX0EVENT000000000000',
      event_type: PLATFORM_EVENT.WORK_UPDATED,
      space_id: SPACE,
      object_uri: ITEM,
      actor_id: NICK.account_id,
      actor_kind: 'human',
      payload: {},
      occurred_at: '2026-12-12T09:00:00.000Z',
      correlation_id: 'cor_01HZX0EVENT000000000000',
      causation_id: null,
      agent_hop_depth: 0,
    }
    await registry.dispatch(event)
    expect(told).toEqual([])
    registry.register(listening)
    await registry.dispatch(event)
    expect(told).toEqual([PLATFORM_EVENT.WORK_UPDATED])
  })
})
