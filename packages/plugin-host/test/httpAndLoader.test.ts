import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { PluginHttpDispatcher, PluginUpgradeDispatcher, loadExternalPlugins } from '../src/index.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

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
})

describe('PluginUpgradeDispatcher', () => {
  it('matches longest prefix first and cleanly unregisters handlers', async () => {
    const dispatcher = new PluginUpgradeDispatcher()
    const hits: string[] = []

    const disposeRoot = dispatcher.register('builtin:a', {
      pathPrefix: '/ws',
      handle: () => {
        hits.push('root')
        return true
      },
    })
    const disposeCollab = dispatcher.register('builtin:b', {
      pathPrefix: '/ws/collab',
      handle: () => {
        hits.push('collab')
        return true
      },
    })

    const fakeSocket = {} as Duplex
    const handled1 = await dispatcher.dispatch(
      { url: '/ws/collab/room-1?token=abc' } as IncomingMessage,
      fakeSocket,
      Buffer.alloc(0),
    )
    expect(handled1).toBe(true)
    expect(hits).toEqual(['collab'])

    disposeCollab()
    const handled2 = await dispatcher.dispatch(
      { url: '/ws/collab/room-1' } as IncomingMessage,
      fakeSocket,
      Buffer.alloc(0),
    )
    expect(handled2).toBe(true)
    expect(hits).toEqual(['collab', 'root'])

    disposeRoot()
    const handled3 = await dispatcher.dispatch(
      { url: '/ws/collab/room-1' } as IncomingMessage,
      fakeSocket,
      Buffer.alloc(0),
    )
    expect(handled3).toBe(false)
  })
})

describe('loadExternalPlugins double-gated whitelist', () => {
  it('refuses loading when allowExternal is false', async () => {
    const result = await loadExternalPlugins({
      allowExternal: false,
      entries: ['/nonexistent/plugin.mjs'],
    })
    expect(result.loaded).toEqual([])
    expect(result.failed).toEqual([])
  })

  it('loads valid local plugin and isolates invalid/reserved entries', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-ext-plugin-'))
    tempDirs.push(dir)

    const validPath = path.join(dir, 'valid.mjs')
    writeFileSync(
      validPath,
      `export default {
        manifest: {
          id: 'local:sample-ext',
          version: '1.0.0',
          apiVersion: 1,
          trustTier: 'local',
          displayName: 'Sample Ext',
        },
        apply() {},
      }\n`,
      'utf8',
    )

    const forgedBuiltinPath = path.join(dir, 'forged.mjs')
    writeFileSync(
      forgedBuiltinPath,
      `export default {
        manifest: {
          id: 'builtin:forged',
          version: '1.0.0',
          apiVersion: 1,
          trustTier: 'local',
          displayName: 'Forged',
        },
        apply() {},
      }\n`,
      'utf8',
    )

    const result = await loadExternalPlugins({
      allowExternal: true,
      entries: [validPath, forgedBuiltinPath, './relative.mjs', '/tmp/*.mjs'],
    })

    expect(result.loaded.map((p) => p.manifest.id)).toEqual(['local:sample-ext'])
    expect(result.failed).toHaveLength(3)
    expect(result.failed[0]?.message).toMatch(/reserved "builtin:"/)
    expect(result.failed[1]?.message).toMatch(/Relative path/)
    expect(result.failed[2]?.message).toMatch(/Wildcard/)
  })
})
