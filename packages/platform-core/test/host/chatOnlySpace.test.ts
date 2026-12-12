/**
 * A Space that is only a chat, and what turns the rest on.
 *
 * A Space is a chat before it has documents, items and files. Until one of
 * its governors turns the platform on for it, nothing of the platform is
 * offered there and nothing is written — by a person in a route, or by an
 * agent through the catalog; and it is the same act, whoever asks.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPlatformError } from '../../src/errors.js'
import type { ActionHelp } from '../../src/host/actions.js'
import {
  ADMIN,
  NICK,
  OTHER,
  SPACE,
  actor,
  openHost,
  recordOf,
  type HostHarness,
  type Json,
} from './harness.js'

let h: HostHarness
beforeEach(async () => {
  // Opened, and the platform left off: the Space is only a chat.
  h = await openHost()
})
afterEach(async () => {
  await h.close()
})

const run = (
  who: Parameters<typeof actor>[0],
  target: string,
  action: string,
  input?: unknown,
): Promise<Json> =>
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
const help = (who: Parameters<typeof actor>[0], target = `space:${SPACE}`): Promise<ActionHelp> =>
  run(who, target, 'help') as unknown as Promise<ActionHelp>
const names = (asked: ActionHelp): string[] => asked.actions.map(({ name }) => name)
const writes = (asked: ActionHelp): string[] =>
  asked.actions.filter(({ writes }) => writes).map(({ name }) => name)

describe('a Space that is only a chat', () => {
  it('offers its owner what may be read, and one thing to write: turning the platform on', async () => {
    const asked = await help(NICK)
    expect(asked.role).toBe('owner')
    expect(writes(asked)).toEqual(['space.enable_platform'])
    expect(names(asked)).toEqual(
      expect.arrayContaining(['space.info', 'space.tree', 'space.search']),
    )
    expect(asked.actions.find(({ name }) => name === 'space.enable_platform')?.params).toEqual([
      { name: 'modules', type: 'array' },
    ])
  })

  it('offers whoever is in it and does not govern it nothing to write at all', async () => {
    for (const who of [OTHER]) {
      const asked = await help(who)
      expect(writes(asked), `${who.handle} is offered no write`).toEqual([])
    }
    // An admin may turn it on; a member may not.
    expect(names(await help(ADMIN))).toContain('space.enable_platform')
    expect(names(await help(OTHER))).not.toContain('space.enable_platform')
  })

  it('writes nothing there, and says what is missing rather than failing', async () => {
    const thrown = await outcome(() =>
      run(NICK, `space:${SPACE}`, 'space.doc.create', { title: 'Too soon' }),
    )
    expect(isPlatformError(thrown) && thrown.code).toBe('host_capability_unavailable')
    expect(isPlatformError(thrown) && thrown.details).toEqual({
      capability: 'platform_modules',
      space_id: SPACE,
    })
    expect(isPlatformError(thrown) && thrown.message).not.toBe(
      'This host does not offer this capability.',
    )
    // And so for anything the platform would keep in the Space.
    expect(
      await outcome(() =>
        run(NICK, `space:${SPACE}`, 'space.project.create', { project_key: 'CORE', name: 'Core' }),
      ),
    ).toMatchObject({ code: 'host_capability_unavailable' })
    // What may be read is read: there is nothing there yet.
    expect(recordOf(await run(NICK, `space:${SPACE}`, 'space.tree'))['collections']).toEqual([])
  })

  it('is turned on by whoever governs it, and not by whoever else is in it', async () => {
    const refused = await outcome(() => run(OTHER, `space:${SPACE}`, 'space.enable_platform'))
    expect(isPlatformError(refused) && refused.code).toBe('permission_denied')

    const turned = await run(NICK, `space:${SPACE}`, 'space.enable_platform')
    expect(turned).toEqual({
      space_id: SPACE,
      enabled: true,
      enabled_modules: ['im', 'doc', 'work', 'drive'],
    })
    // Asked again, nothing is written, and what is there is said.
    expect(await run(NICK, `space:${SPACE}`, 'space.enable_platform')).toMatchObject({
      enabled: false,
    })
    // And what was refused a moment ago is done.
    const made = await run(NICK, `space:${SPACE}`, 'space.doc.create', { title: 'Now' })
    expect(String(made['uri'])).toMatch(/^obj:doc:/)
    // Everything is offered again, to whoever may.
    expect(writes(await help(OTHER))).toContain('space.doc.create')
  })

  it('is chatted in all the same: something is said in one of its chats, and that is the only write', async () => {
    const said: string[] = []
    const chatting = await openHost({
      mount: {
        im: {
          send: async (_space, _roomId, who, { text }) => {
            said.push(`${who.account_id}: ${text}`)
            return { seq: 1, at: '2026-12-12T09:00:00.000Z', actor_id: who.account_id, text }
          },
        },
      },
    })
    try {
      const askedOf = (who: Parameters<typeof actor>[0], action: string, input?: unknown) =>
        chatting.platform.actions.run(chatting.platform.scope, actor(who), {
          target: `obj:im:${SPACE}:room_general`,
          action,
          input,
        })
      // The platform is still off there, and still nothing else is written.
      expect(writes(await help(NICK))).toEqual(['space.enable_platform'])
      expect(
        await outcome(() =>
          chatting.platform.actions.run(chatting.platform.scope, actor(NICK), {
            target: `space:${SPACE}`,
            action: 'space.doc.create',
            input: { title: 'Not yet' },
          }),
        ),
      ).toMatchObject({ code: 'host_capability_unavailable' })
      // …but it is a chat.
      const chat = await askedOf(OTHER, 'help')
      expect(
        (chat as ActionHelp).actions.filter(({ writes }) => writes).map(({ name }) => name),
      ).toEqual(['im.send'])
      expect(
        recordOf(await askedOf(OTHER, 'im.send', { text: 'Still here.' }))['message'],
      ).toMatchObject({ seq: 1, text: 'Still here.' })
      expect(said).toEqual([`${OTHER.account_id}: Still here.`])
    } finally {
      await chatting.close()
    }
  })

  it('is turned on for the modules asked for, and the chat is always among them', async () => {
    expect(
      await run(NICK, `space:${SPACE}`, 'space.enable_platform', { modules: ['doc'] }),
    ).toMatchObject({
      enabled: true,
      enabled_modules: ['im', 'doc'],
    })
  })

  it('is left as it is when asked for a module there is not', async () => {
    const wrong = await outcome(() =>
      run(NICK, `space:${SPACE}`, 'space.enable_platform', { modules: ['telepathy'] }),
    )
    expect(isPlatformError(wrong) && wrong.code).toBe('invalid_params')
    // Nothing was written: it is still only a chat.
    expect(writes(await help(NICK))).toEqual(['space.enable_platform'])
  })

  it('is turned on the same way by the host’s own route, by whoever is allowed there', async () => {
    const refused = await h.call('POST', `/platform/v1/spaces/${SPACE}/enable-platform`, {
      token: await h.token(OTHER),
    })
    expect(refused.status).toBe(403)

    const byRoute = await h.call('POST', `/platform/v1/spaces/${SPACE}/enable-platform`, {
      token: await h.token(NICK),
      body: { modules: ['work'] },
    })
    expect([byRoute.status, byRoute.body]).toMatchObject([
      200,
      { enabled: true, config: { enabled_modules_json: '["im","work"]' } },
    ])
    // The route and the catalog are the one act: asked again through the catalog, nothing is written.
    expect(await run(NICK, `space:${SPACE}`, 'space.enable_platform')).toMatchObject({
      enabled: false,
      enabled_modules: ['im', 'work'],
    })
  })

  it('keeps the audit trail of who turned it on', async () => {
    await run(ADMIN, `space:${SPACE}`, 'space.enable_platform')
    const trail = await h.store.repos.audit.list(SPACE)
    expect(
      trail
        .filter((entry) => entry.action === 'space.enable_platform')
        .map((entry) => entry.actor_id),
    ).toEqual([ADMIN.account_id])
  })
})
