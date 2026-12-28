import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { PluginHttpDispatcher, PluginUpgradeDispatcher } from '../src/plugins/index.js'

describe('PluginHttpDispatcher', () => {
  it('matches static > param > wildcard routes, enforces reserved/duplicate checks, and removes on dispose', async () => {
    const dispatcher = new PluginHttpDispatcher({
      reservedPrefixes: ['/health', '/api/admin/config'],
    })

    expect(() =>
      dispatcher.register('builtin:bad', {
        method: 'GET',
        path: '/health',
        handler: () => new Response('nope'),
      }),
    ).toThrow(/reserved path/)

    const disposeWildcard = dispatcher.register('builtin:a', {
      method: 'GET',
      path: '/items/*',
      handler: ({ params }) => new Response(`wild:${params['*']}`),
    })
    const disposeParam = dispatcher.register('builtin:a', {
      method: 'GET',
      path: '/items/:id',
      handler: ({ params }) => new Response(`param:${params['id']}`),
    })
    const disposeStatic = dispatcher.register('builtin:a', {
      method: 'GET',
      path: '/items/special',
      allowBeforeSetup: true,
      handler: () => new Response('static'),
    })

    expect(() =>
      dispatcher.register('builtin:b', {
        method: 'GET',
        path: '/items/special',
        handler: () => new Response('dup'),
      }),
    ).toThrow(/conflicts/)

    expect(() =>
      dispatcher.register('builtin:b', {
        method: 'GET',
        path: '/items/:itemId',
        handler: () => new Response('dup-param'),
      }),
    ).toThrow(/conflicts/)

    expect(() =>
      dispatcher.register('builtin:b', {
        method: 'GET',
        path: '/*',
        handler: () => new Response('root-wild'),
      }),
    ).toThrow(/Root wildcard/)

    expect(() =>
      dispatcher.register('builtin:b', {
        method: 'GET',
        path: '/items/../secret',
        handler: () => new Response('dot'),
      }),
    ).toThrow(/Dot segment/)

    expect(dispatcher.isAllowedBeforeSetup('GET', '/items/special')).toBe(true)
    expect(dispatcher.isAllowedBeforeSetup('GET', '/items/123')).toBe(false)

    const r1 = await dispatcher.dispatch(new Request('http://127.0.0.1/items/special'))
    expect(await r1?.text()).toBe('static')

    const r2 = await dispatcher.dispatch(new Request('http://127.0.0.1/items/42'))
    expect(await r2?.text()).toBe('param:42')

    const r3 = await dispatcher.dispatch(new Request('http://127.0.0.1/items/a/b'))
    expect(await r3?.text()).toBe('wild:a/b')

    disposeStatic()
    const r4 = await dispatcher.dispatch(new Request('http://127.0.0.1/items/special'))
    expect(await r4?.text()).toBe('param:special')

    disposeParam()
    disposeWildcard()
    expect(await dispatcher.dispatch(new Request('http://127.0.0.1/items/special'))).toBeNull()
  })

  it('enforces per-owner reserved route handover and blocks unauthorized hijackers', async () => {
    const dispatcher = new PluginHttpDispatcher({
      reservedPrefixes: ['/v1', '/health'],
      reservedOwners: [
        {
          prefix: '/v1',
          ownerPluginId: 'builtin:channel-openai-compat',
          methods: ['GET', 'POST'],
        },
      ],
    })

    // Unrelated plugin cannot register under /v1 even when owner has not registered yet.
    expect(() =>
      dispatcher.register('local:hijacker', {
        method: 'GET',
        path: '/v1/models',
        handler: () => new Response('hijack'),
      }),
    ).toThrow(/reserved exclusively/)

    // Owner plugin cannot register a disallowed HTTP method under /v1.
    expect(() =>
      dispatcher.register('builtin:channel-openai-compat', {
        method: 'DELETE',
        path: '/v1/models',
        handler: () => new Response('nope'),
      }),
    ).toThrow(/reserved exclusively/)

    // Owner plugin registers permitted GET /v1/models cleanly.
    const dispose = dispatcher.register('builtin:channel-openai-compat', {
      method: 'GET',
      path: '/v1/models',
      handler: () => new Response('models-ok'),
    })
    const res = await dispatcher.dispatch(new Request('http://127.0.0.1/v1/models'))
    expect(await res?.text()).toBe('models-ok')

    // After owner unloads, /v1 remains locked against hijackers.
    dispose()
    expect(() =>
      dispatcher.register('local:hijacker', {
        method: 'GET',
        path: '/v1/models',
        handler: () => new Response('hijack2'),
      }),
    ).toThrow(/reserved exclusively/)
  })
})

describe('PluginUpgradeDispatcher', () => {
  it('matches longest prefix first, blocks reserved prefixes, and cleanly unregisters handlers', async () => {
    const dispatcher = new PluginUpgradeDispatcher()
    const hits: string[] = []

    expect(() =>
      dispatcher.register('builtin:bad', {
        pathPrefix: '/',
        handle: () => true,
      }),
    ).toThrow(/reserved/)

    expect(() =>
      dispatcher.register('builtin:bad', {
        pathPrefix: '/ws',
        handle: () => true,
      }),
    ).toThrow(/reserved/)

    const disposeBase = dispatcher.register('builtin:a', {
      pathPrefix: '/ws/collab',
      handle: () => {
        hits.push('base')
        return true
      },
    })
    const disposeV2 = dispatcher.register('builtin:b', {
      pathPrefix: '/ws/collab/v2',
      handle: () => {
        hits.push('v2')
        return true
      },
    })

    const fakeSocket = {} as Duplex
    const handled1 = await dispatcher.dispatch(
      { url: '/ws/collab/v2/room-1?token=abc' } as IncomingMessage,
      fakeSocket,
      Buffer.alloc(0),
    )
    expect(handled1).toBe(true)
    expect(hits).toEqual(['v2'])

    disposeV2()
    const handled2 = await dispatcher.dispatch(
      { url: '/ws/collab/v2/room-1' } as IncomingMessage,
      fakeSocket,
      Buffer.alloc(0),
    )
    expect(handled2).toBe(true)
    expect(hits).toEqual(['v2', 'base'])

    disposeBase()
    const handled3 = await dispatcher.dispatch(
      { url: '/ws/collab/v2/room-1' } as IncomingMessage,
      fakeSocket,
      Buffer.alloc(0),
    )
    expect(handled3).toBe(false)
  })
})
