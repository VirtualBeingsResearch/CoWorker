import { describe, expect, it, vi } from 'vitest'
import {
  PLUGIN_API_VERSION,
  PROMPT_INSTRUCTIONS_EXTENSION_POINT,
  defineEventToken,
  defineExtensionPoint,
  defineServiceToken,
  type CoworkerPlugin,
  type PluginLogger,
} from '@coworker/plugin-sdk'
import { CoworkerPluginHost } from '../src/index.js'

function silentLogger(): PluginLogger {
  const logger: PluginLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  }
  return logger
}

function createHost(
  overrides: Partial<ConstructorParameters<typeof CoworkerPluginHost>[0]> = {},
): CoworkerPluginHost {
  return new CoworkerPluginHost({
    dataDir: '/tmp/coworker-test-data',
    workspaceRoot: '/tmp/coworker-test-ws',
    logger: silentLogger(),
    startupTimeoutMs: 2_000,
    effectTimeoutMs: 200,
    ...overrides,
  })
}

function makePlugin(
  id: string,
  apply: CoworkerPlugin['apply'],
  extra: Partial<CoworkerPlugin['manifest']> = {},
): CoworkerPlugin {
  return {
    manifest: {
      id,
      version: '0.6.0',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: id.startsWith('builtin:') ? 'builtin' : 'local',
      displayName: id,
      ...extra,
    },
    apply,
  }
}

describe('CoworkerPluginHost lifecycle, DAG chaining, and nested sub-plugins', () => {
  it('activates multi-level DAG chains in order and cascades disable/re-enable cleanly', async () => {
    const order: string[] = []
    const svcA = defineServiceToken<string>('svc.a')
    const svcB = defineServiceToken<string>('svc.b')

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:c',
        (ctx) => {
          order.push(`start:c(${ctx.services.use(svcB)})`)
          ctx.effect(
            () => () => {
              order.push('stop:c')
            },
            'c',
          )
        },
        { requires: ['builtin:b'] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:a',
        (ctx) => {
          order.push('start:a')
          ctx.services.provide(svcA, 'A')
          ctx.effect(
            () => () => {
              order.push('stop:a')
            },
            'a',
          )
        },
        { providesServices: [svcA.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:b',
        (ctx) => {
          const aVal = ctx.services.use(svcA)
          order.push(`start:b(${aVal})`)
          ctx.services.provide(svcB, `${aVal}->B`)
          ctx.effect(
            () => () => {
              order.push('stop:b')
            },
            'b',
          )
        },
        { requires: [svcA.id], providesServices: [svcB.id] },
      ),
    )

    await host.start()
    expect(order).toEqual(['start:a', 'start:b(A)', 'start:c(A->B)'])
    expect(host.previewDisable('builtin:a')).toEqual(['builtin:c', 'builtin:b'])

    await host.disable('builtin:a')
    expect(order).toEqual(['start:a', 'start:b(A)', 'start:c(A->B)', 'stop:c', 'stop:b', 'stop:a'])
    expect(host.getStatus('builtin:a')?.state).toBe('disabled')
    expect(host.getStatus('builtin:b')?.state).toBe('waiting_deps')
    expect(host.getStatus('builtin:c')?.state).toBe('waiting_deps')

    // Re-enabling A automatically wakes B and C in dependency order.
    order.length = 0
    await host.enable('builtin:a')
    expect(order).toEqual(['start:a', 'start:b(A)', 'start:c(A->B)'])
    expect(host.getStatus('builtin:c')?.state).toBe('active')

    await host.shutdown()
  })

  it('handles diamond dependencies with single initialization and single reverse teardown', async () => {
    const starts: string[] = []
    const stops: string[] = []
    const host = createHost()

    const plugin = (id: string, requires: string[] = []) =>
      makePlugin(
        id,
        (ctx) => {
          starts.push(id)
          ctx.effect(
            () => () => {
              stops.push(id)
            },
            id,
          )
        },
        { requires },
      )

    host.register(plugin('builtin:base'))
    host.register(plugin('builtin:left', ['builtin:base']))
    host.register(plugin('builtin:right', ['builtin:base']))
    host.register(plugin('builtin:top', ['builtin:left', 'builtin:right']))

    await host.start()
    expect(starts[0]).toBe('builtin:base')
    expect(starts[starts.length - 1]).toBe('builtin:top')
    expect(new Set(starts).size).toBe(4)

    await host.disable('builtin:base')
    expect(stops[0]).toBe('builtin:top')
    expect(stops[stops.length - 1]).toBe('builtin:base')
    expect(stops).toHaveLength(4)
    expect(new Set(stops).size).toBe(4)

    await host.shutdown()
  })

  it('detects circular dependencies and isolates non-critical cycles as degraded', async () => {
    const host = createHost()
    host.register(makePlugin('builtin:x', () => undefined, { requires: ['builtin:y'] }))
    host.register(makePlugin('builtin:y', () => undefined, { requires: ['builtin:x'] }))
    host.register(makePlugin('builtin:healthy', () => undefined))

    await host.start()
    expect(host.getStatus('builtin:x')?.state).toBe('degraded')
    expect(host.getStatus('builtin:x')?.error?.message).toMatch(/Circular plugin dependency/)
    expect(host.getStatus('builtin:y')?.state).toBe('degraded')
    expect(host.getStatus('builtin:healthy')?.state).toBe('active')

    await host.shutdown()
  })

  it('supports nested sub-plugins with subtree-scoped services, external chaining, and independent toggle', async () => {
    const events: string[] = []
    const privateSvc = defineServiceToken<string>('platform.internal')
    const docSvc = defineServiceToken<string>('platform.doc')
    const host = createHost()

    host.register(
      makePlugin('builtin:platform', async (ctx) => {
        events.push('start:platform')
        ctx.services.provide(privateSvc, 'secret-kernel', { scope: 'subtree' })
        ctx.effect(
          () => () => {
            events.push('stop:platform')
          },
          'platform',
        )

        await ctx.plugins.mount(
          makePlugin(
            'builtin:platform/doc',
            (subCtx) => {
              const kernel = subCtx.services.use(privateSvc)
              events.push(`start:doc(${kernel})`)
              subCtx.services.provide(docSvc, 'doc-api')
              subCtx.effect(
                () => () => {
                  events.push('stop:doc')
                },
                'doc',
              )
            },
            { providesServices: [docSvc.id] },
          ),
        )

        // Non-critical broken child must not fail parent.
        await ctx.plugins.mount(
          makePlugin('builtin:platform/broken', () => {
            throw new Error('child boom')
          }),
        )
      }),
    )

    // External top-level plugin depends on the nested child's global service,
    // and must NOT see the parent's subtree-scoped private service.
    let siblingSawPrivate: string | undefined = 'unset'
    host.register(
      makePlugin(
        'local:doc-mermaid',
        (ctx) => {
          siblingSawPrivate = ctx.services.optional(privateSvc)
          events.push(`start:mermaid(${ctx.services.use(docSvc)})`)
          ctx.effect(
            () => () => {
              events.push('stop:mermaid')
            },
            'mermaid',
          )
        },
        { requires: ['builtin:platform/doc'] },
      ),
    )

    await host.start()
    expect(host.getStatus('builtin:platform')?.state).toBe('active')
    expect(host.getStatus('builtin:platform')?.children).toEqual([
      'builtin:platform/broken',
      'builtin:platform/doc',
    ])
    expect(host.getStatus('builtin:platform/doc')?.parentId).toBe('builtin:platform')
    expect(host.getStatus('builtin:platform/broken')?.state).toBe('degraded')
    expect(host.getStatus('local:doc-mermaid')?.state).toBe('active')
    expect(siblingSawPrivate).toBeUndefined()

    // Disabling just the nested child stops its external dependent without stopping parent.
    events.length = 0
    await host.disable('builtin:platform/doc')
    expect(events).toEqual(['stop:mermaid', 'stop:doc'])
    expect(host.getStatus('builtin:platform')?.state).toBe('active')
    expect(host.getStatus('builtin:platform/doc')?.state).toBe('disabled')
    expect(host.getStatus('local:doc-mermaid')?.state).toBe('waiting_deps')

    // Re-enabling nested child brings external dependent back.
    events.length = 0
    await host.enable('builtin:platform/doc')
    expect(events).toEqual(['start:doc(secret-kernel)', 'start:mermaid(doc-api)'])

    // Disabling parent stops external dependent + nested children before parent itself.
    events.length = 0
    await host.disable('builtin:platform')
    expect(events).toEqual(['stop:mermaid', 'stop:doc', 'stop:platform'])
    expect(host.getStatus('builtin:platform/doc')).toBeUndefined()
    expect(host.getStatus('local:doc-mermaid')?.state).toBe('waiting_deps')

    await host.shutdown()
  })

  it('rolls back partial registrations on apply failure and isolates non-critical failures', async () => {
    const unregistered: string[] = []
    const host = createHost({
      tools: {
        registerMany: () => undefined,
        unregister: (names) => unregistered.push(...names),
      },
    })

    host.register(
      makePlugin('builtin:flaky', (ctx) => {
        ctx.http.registerRoute({
          method: 'GET',
          path: '/flaky/ping',
          handler: () => new Response('pong'),
        })
        ctx.tools.register([
          {
            definition: { name: 'flaky_tool', description: 'test', parameters: { type: 'object' } },
            execute: async () => 'ok',
          },
        ])
        throw new Error('startup explosion')
      }),
    )
    host.register(makePlugin('builtin:ok', () => undefined))

    await host.start()
    expect(host.getStatus('builtin:flaky')?.state).toBe('degraded')
    expect(host.getStatus('builtin:flaky')?.error?.message).toContain('startup explosion')
    expect(host.getStatus('builtin:ok')?.state).toBe('active')
    expect(host.publicHttp.size).toBe(0)
    expect(unregistered).toEqual(['flaky_tool'])

    await host.shutdown()
  })

  it('bounds hung cleanup steps with effectTimeoutMs', async () => {
    const host = createHost({ effectTimeoutMs: 50 })
    host.register(
      makePlugin('builtin:hung', (ctx) => {
        ctx.effect(
          () => async () => {
            await new Promise(() => undefined)
          },
          'never-resolves',
        )
      }),
    )

    await host.start()
    const startedAt = Date.now()
    await host.disable('builtin:hung')
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(1_000)
    expect(host.getStatus('builtin:hung')?.state).toBe('disabled')

    await host.shutdown()
  })

  it('clears managed timers, unsubscribes typed events, and supports bailAsync & extensionPoints', async () => {
    const tick = vi.fn()
    const evt = defineEventToken<{ value: number }, string | undefined>('test.hook')
    const ext = defineExtensionPoint<string>('doc.block')
    const optSvc = defineServiceToken<string>('opt.svc')
    const observedExt: string[][] = []
    const optLifecycle: string[] = []

    const host = createHost()
    host.register(
      makePlugin('builtin:owner', (ctx) => {
        ctx.extensionPoints.define(ext)
        ctx.extensionPoints.onChange(ext, (items) => observedExt.push([...items]))
        ctx.services.whenAvailable(optSvc, (val) => {
          optLifecycle.push(`up:${val}`)
          return () => {
            optLifecycle.push(`down:${val}`)
          }
        })
        ctx.events.on(evt, () => {
          throw new Error('bad listener isolated')
        })
        ctx.events.on(evt, ({ value }) => (value > 10 ? `handled:${value}` : undefined))
      }),
    )
    host.register(
      makePlugin('builtin:worker', (ctx) => {
        ctx.timers.setInterval(() => tick(), 20)
        ctx.extensionPoints.contribute(ext, 'mermaid')
        ctx.services.provide(optSvc, 'ready')
        ctx.events.on(evt, ({ value }) => `fallback:${value}`)
      }),
    )

    await host.start()
    expect(host.extensionPoints.list(ext)).toEqual(['mermaid'])
    expect(optLifecycle).toEqual(['up:ready'])
    expect(await host.events.bailAsync(evt, { value: 20 })).toBe('handled:20')
    expect(await host.events.bailAsync(evt, { value: 5 })).toBe('fallback:5')

    await new Promise((r) => setTimeout(r, 70))
    expect(tick.mock.calls.length).toBeGreaterThanOrEqual(1)

    await host.disable('builtin:worker')
    const callsAfterDisable = tick.mock.calls.length
    await new Promise((r) => setTimeout(r, 70))
    expect(tick.mock.calls.length).toBe(callsAfterDisable)
    expect(host.extensionPoints.list(ext)).toEqual([])
    expect(optLifecycle).toEqual(['up:ready', 'down:ready'])
    expect(await host.events.bailAsync(evt, { value: 5 })).toBeUndefined()
    expect(observedExt.at(-1)).toEqual([])

    await host.shutdown()
  })

  it('refuses to enable/reload plugins with invalid manifests and preserves explicit child enable across parent reload', async () => {
    const host = createHost()
    const badApply = vi.fn()
    host.register({
      manifest: {
        id: 'builtin:bad/../id',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Bad ID',
      },
      apply: badApply,
    })

    const subSvc = defineServiceToken<string>('subtree.late')
    const childWatched: string[] = []
    const outsiderWatched: string[] = []
    let provideLate: (() => void) | undefined

    host.register(
      makePlugin('builtin:parent', async (ctx) => {
        await ctx.plugins.mount(
          makePlugin(
            'builtin:parent/opt-child',
            (childCtx) => {
              childCtx.services.whenAvailable(subSvc, (val) => {
                childWatched.push(`up:${val}`)
                return () => {
                  childWatched.push(`down:${val}`)
                }
              })
            },
            { defaultEnabled: false },
          ),
        )
        provideLate = () => {
          ctx.services.provide(subSvc, 'scoped', { scope: 'subtree' })
        }
      }),
    )
    host.register(
      makePlugin('builtin:outsider', (ctx) => {
        ctx.services.whenAvailable(subSvc, (val) => {
          outsiderWatched.push(`up:${val}`)
        })
      }),
    )

    await host.start()
    await expect(host.enable('builtin:bad/../id')).rejects.toThrow(/invalid/i)
    await expect(host.reload('builtin:bad/../id')).rejects.toThrow(/invalid/i)
    expect(badApply).not.toHaveBeenCalled()

    expect(host.getStatus('builtin:parent/opt-child')?.state).toBe('disabled')
    await host.enable('builtin:parent/opt-child')
    expect(host.getStatus('builtin:parent/opt-child')?.state).toBe('active')

    provideLate?.()
    expect(childWatched).toEqual(['up:scoped'])
    expect(outsiderWatched).toEqual([])

    await host.reload('builtin:parent')
    expect(host.getStatus('builtin:parent/opt-child')?.state).toBe('active')
    expect(childWatched).toEqual(['up:scoped', 'down:scoped'])

    await host.shutdown()
  })

  it('cleans up late-resolving async effects after degraded startup and awaits channel startOne', async () => {
    let resolveLateEffect: ((cleanup: () => void) => void) | undefined
    const lateCleanup = vi.fn()
    const channelUnregistered: string[] = []

    const host = createHost({
      channels: {
        register: () => undefined,
        startOne: async () => {
          throw new Error('channel bind failed')
        },
        stopOne: async () => undefined,
        unregister: (name) => {
          channelUnregistered.push(name)
        },
        isStarted: () => true,
      },
    })

    host.register(
      makePlugin('builtin:late-effect', (ctx) => {
        ctx.effect(
          () =>
            new Promise<() => void>((resolve) => {
              resolveLateEffect = resolve
            }),
          'late',
        )
        throw new Error('sync fail after launching async effect')
      }),
    )

    host.register(
      makePlugin('builtin:bad-channel', (ctx) => {
        ctx.channels.register({
          name: 'broken-chan',
          participantPrefix: 'broken:',
          requiresKnownParticipant: false,
          start: async () => undefined,
          stop: async () => undefined,
          send: async () => undefined,
          status: () => ({ name: 'broken-chan', running: false }),
        })
      }),
    )

    await host.start()
    expect(host.getStatus('builtin:late-effect')?.state).toBe('degraded')
    resolveLateEffect?.(lateCleanup)
    await new Promise((r) => setTimeout(r, 10))
    expect(lateCleanup).toHaveBeenCalledTimes(1)

    expect(host.getStatus('builtin:bad-channel')?.state).toBe('degraded')
    expect(host.getStatus('builtin:bad-channel')?.error?.message).toContain('channel bind failed')
    expect(channelUnregistered).toEqual(['broken-chan'])

    await host.shutdown()
  })

  it('resolves built-in prompt.instructions deterministically, isolates throwing contributors, and cleans up on disable', async () => {
    const host = createHost()

    host.register(
      makePlugin('builtin:prompt-low', (ctx) => {
        ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
          id: 'b-same-priority',
          priority: 0,
          resolve: () => '  Instruction B  ',
        })
        ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
          id: 'a-same-priority',
          priority: 0,
          resolve: () => ['Instruction A1', '', '  Instruction A2  '],
        })
      }),
    )

    host.register(
      makePlugin('builtin:prompt-high', (ctx) => {
        ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
          id: 'high',
          priority: 10,
          resolve: () => 'Instruction High',
        })
        ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
          id: 'broken',
          priority: 20,
          resolve: () => {
            throw new Error('broken prompt contributor')
          },
        })
        ctx.extensionPoints.contribute(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
          id: 'omitted',
          priority: 5,
          resolve: () => null,
        })
      }),
    )

    await host.start()
    expect(host.resolvePromptInstructions()).toEqual([
      'Instruction High',
      'Instruction A1',
      'Instruction A2',
      'Instruction B',
    ])

    await host.disable('builtin:prompt-high')
    expect(host.resolvePromptInstructions()).toEqual([
      'Instruction A1',
      'Instruction A2',
      'Instruction B',
    ])

    await host.enable('builtin:prompt-high')
    expect(host.resolvePromptInstructions()).toEqual([
      'Instruction High',
      'Instruction A1',
      'Instruction A2',
      'Instruction B',
    ])

    await host.shutdown()
    expect(host.resolvePromptInstructions()).toEqual([])
  })
})
