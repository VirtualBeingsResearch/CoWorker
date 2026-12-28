import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  PLUGIN_API_VERSION,
  defineEventToken,
  defineExtensionPoint,
  defineServiceToken,
  type CoworkerPlugin,
  type ExtendedPluginContext,
  type PluginConfigSchema,
  type PluginHostContext,
  type PluginLogger,
} from '@coworker/plugin-sdk'
import { CoworkerPluginHost } from '../src/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SDK_DIST_DIR = path.resolve(__dirname, '../../plugin-sdk/dist')
const SERVER_CONTRACTS_DIST_DIR = path.resolve(__dirname, '../../server-contracts/dist')

function silentLogger(): { logger: PluginLogger; warnings: string[]; errors: string[] } {
  const warnings: string[] = []
  const errors: string[] = []
  const logger: PluginLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (msg) => warnings.push(msg),
    error: (msg) => errors.push(msg),
    child: () => logger,
  }
  return { logger, warnings, errors }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

function createHost(
  overrides: Partial<ConstructorParameters<typeof CoworkerPluginHost>[0]> = {},
): CoworkerPluginHost {
  const { logger } = silentLogger()
  return new CoworkerPluginHost({
    dataDir: '/tmp/coworker-test-data',
    workspaceRoot: '/tmp/coworker-test-ws',
    logger,
    startupTimeoutMs: 2_000,
    effectTimeoutMs: 250,
    ...overrides,
  })
}

function makePlugin<TConfig = Record<string, unknown>>(
  id: string,
  apply: CoworkerPlugin<TConfig>['apply'],
  extra: Partial<CoworkerPlugin<TConfig>['manifest']> = {},
  extras: Pick<CoworkerPlugin<TConfig>, 'configSchema' | 'initialConfig'> = {},
): CoworkerPlugin<TConfig> {
  return {
    manifest: {
      id,
      version: '0.6.1',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: id.startsWith('builtin:') ? 'builtin' : 'local',
      displayName: id,
      ...extra,
    },
    ...extras,
    apply,
  }
}

interface WidgetService {
  register(id: string, label: string): () => void | Promise<void>
  list(): readonly { owner: string; id: string; label: string }[]
  scopeTag(): string
}

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly testWidgets?: WidgetService
  }
}

describe('CoworkerPluginHost (Cordis 4.0.0-rc.16 native-first)', () => {
  it('keeps @coworker/plugin-sdk and @coworker/server-contracts .d.ts free of Cordis leaks', () => {
    const leakRe = /\bcordis\b|@cordisjs\/core/i
    const sdkPkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../plugin-sdk/package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> }
    expect(sdkPkg.dependencies).toEqual({})

    const hostPkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> }
    expect(hostPkg.dependencies['cordis']).toBe('4.0.0-rc.16')
    expect(hostPkg.dependencies['@cordisjs/core']).toBeUndefined()

    for (const file of fs.readdirSync(SDK_DIST_DIR).filter((f) => f.endsWith('.d.ts'))) {
      const code = stripComments(fs.readFileSync(path.join(SDK_DIST_DIR, file), 'utf8'))
      expect(leakRe.test(code), `sdk ${file} leaked Cordis`).toBe(false)
      expect(
        /ChannelAdapter|AttentionRouter|ToolRegistry|PluginCoreServices|ImRuntime/.test(code),
      ).toBe(false)
    }
    for (const file of fs
      .readdirSync(SERVER_CONTRACTS_DIST_DIR)
      .filter((f) => f.endsWith('.d.ts'))) {
      const code = stripComments(
        fs.readFileSync(path.join(SERVER_CONTRACTS_DIST_DIR, file), 'utf8'),
      )
      expect(leakRe.test(code), `server-contracts ${file} leaked Cordis`).toBe(false)
    }
  })

  it('rejects API v1 plugins before apply() with explicit rejected status', async () => {
    let applied = false
    const host = createHost()
    host.register({
      manifest: {
        id: 'local:legacy-v1',
        version: '0.1.0',
        // Deliberately simulate a legacy v1 manifest at runtime.
        apiVersion: 1 as unknown as typeof PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Legacy v1',
      },
      apply() {
        applied = true
      },
    })

    await host.start()
    expect(applied).toBe(false)
    const status = host.getStatus('local:legacy-v1')
    expect(status?.state).toBe('rejected')
    expect(status?.error?.message).toMatch(/expected 2, got 1/)
    await expect(host.enable('local:legacy-v1')).rejects.toThrow(/expected 2, got 1/)
    await host.shutdown()
  })

  it('activates hard-dep chains in order, stops consumers before providers, and recovers once', async () => {
    const log: string[] = []
    const svcA = defineServiceToken<string>('demo:svc-a')
    const svcB = defineServiceToken<string>('demo:svc-b')
    let cActivations = 0

    const host = createHost()
    // Register in worst order: C2 -> P -> C1
    host.register(
      makePlugin(
        'builtin:chain-c',
        (ctx) => {
          cActivations += 1
          log.push(`start:c(${ctx.services.require(svcB)})`)
          return async () => {
            log.push('stop:c:start')
            await delay(10)
            log.push('stop:c:end')
          }
        },
        { requires: [svcB.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:chain-a',
        (ctx) => {
          log.push('start:a')
          ctx.services.provide(svcA, 'A')
          return async () => {
            log.push('stop:a:start')
            await delay(10)
            log.push('stop:a:end')
          }
        },
        { providesServices: [svcA.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:chain-b',
        (ctx) => {
          const a = ctx.services.require(svcA)
          log.push(`start:b(${a})`)
          ctx.services.provide(svcB, `${a}->B`)
          return async () => {
            log.push('stop:b:start')
            await delay(10)
            log.push('stop:b:end')
          }
        },
        { requires: [svcA.id], providesServices: [svcB.id] },
      ),
    )

    await host.start()
    expect(log).toEqual(['start:a', 'start:b(A)', 'start:c(A->B)'])
    expect(host.previewDisable('builtin:chain-a')).toEqual(['builtin:chain-b', 'builtin:chain-c'])

    // Disable A -> consumers exit strictly before A
    log.length = 0
    await host.disable('builtin:chain-a')
    expect(log).toEqual([
      'stop:c:start',
      'stop:c:end',
      'stop:b:start',
      'stop:b:end',
      'stop:a:start',
      'stop:a:end',
    ])
    expect(host.getStatus('builtin:chain-a')?.state).toBe('disabled')
    expect(host.getStatus('builtin:chain-b')?.state).toBe('waiting_deps')
    expect(host.getStatus('builtin:chain-c')?.state).toBe('waiting_deps')

    // Re-enable A -> C activates once more
    await host.enable('builtin:chain-a')
    expect(cActivations).toBe(2)
    expect(host.getStatus('builtin:chain-c')?.state).toBe('active')

    // Shutdown exits strictly reverse order
    log.length = 0
    await host.shutdown()
    expect(log).toEqual([
      'stop:c:start',
      'stop:c:end',
      'stop:b:start',
      'stop:b:end',
      'stop:a:start',
      'stop:a:end',
    ])
  })

  it('never exposes half-initialized service when provider throws after provide()', async () => {
    const svc = defineServiceToken<{ ok: boolean }>('demo:half-svc')
    let consumerRan = false
    let probeFn: (() => unknown) | undefined
    const host = createHost()

    host.register(
      makePlugin(
        'builtin:bad-provider',
        async (ctx) => {
          ctx.services.provide(svc, { ok: false })
          await delay(10)
          throw new Error('boom after provide')
        },
        { providesServices: [svc.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:half-consumer',
        () => {
          consumerRan = true
        },
        { requires: [svc.id] },
      ),
    )
    host.register(
      makePlugin('builtin:probe', (ctx) => {
        probeFn = () => ctx.services.get(svc)
      }),
    )

    await host.start()
    expect(consumerRan).toBe(false)
    expect(host.getStatus('builtin:bad-provider')?.state).toBe('failed')
    expect(host.getStatus('builtin:half-consumer')?.state).toBe('waiting_deps')
    expect(probeFn?.()).toBeUndefined()
    await host.shutdown()
  })

  it('supports optional dependency cycles without restarting the parent plugin', async () => {
    const relaySvc = defineServiceToken<{ url: string }>('demo:relay')
    let imStarts = 0
    let bindingStarts = 0
    let bindingStops = 0
    const listeners = new Set<() => void>()

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:im-mock',
        (ctx) => {
          imStarts += 1
          ctx.services.inject([relaySvc], (childCtx) => {
            bindingStarts += 1
            const relay = childCtx.services.require(relaySvc)
            const fn = () => void relay.url
            listeners.add(fn)
            return () => {
              bindingStops += 1
              listeners.delete(fn)
            }
          })
        },
        { optionalRequires: [relaySvc.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:relay-mock',
        (ctx) => {
          ctx.services.provide(relaySvc, { url: 'wss://relay.example' })
        },
        { providesServices: [relaySvc.id] },
      ),
    )

    await host.start()
    for (let i = 1; i <= 3; i += 1) {
      await host.disable('builtin:relay-mock')
      expect(imStarts).toBe(1)
      expect(bindingStops).toBe(i)
      expect(listeners.size).toBe(0)
      await host.enable('builtin:relay-mock')
      expect(imStarts).toBe(1)
      expect(bindingStarts).toBe(i + 1)
      expect(listeners.size).toBe(1)
    }
    await host.shutdown()
    expect(listeners.size).toBe(0)
  })

  it('supports mid-run service revoke and restore without restarting the provider', async () => {
    const svc = defineServiceToken<number>('demo:live-svc')
    let providerStarts = 0
    let consumerStarts = 0
    let consumerStops = 0
    let revoke: (() => void | Promise<void>) | undefined
    let restore: (() => void) | undefined

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:live-provider',
        (ctx) => {
          providerStarts += 1
          let current = ctx.services.provide(svc, 1)
          revoke = () => current()
          restore = () => {
            current = ctx.services.provide(svc, 2)
          }
        },
        { providesServices: [svc.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:live-consumer',
        () => {
          consumerStarts += 1
          return async () => {
            await delay(10)
            consumerStops += 1
          }
        },
        { requires: [svc.id] },
      ),
    )

    await host.start()
    expect(providerStarts).toBe(1)
    expect(consumerStarts).toBe(1)

    await revoke?.()
    await delay(15)
    expect(host.getStatus('builtin:live-provider')?.state).toBe('active')
    expect(host.getStatus('builtin:live-consumer')?.state).toBe('waiting_deps')
    expect(consumerStops).toBe(1)

    restore?.()
    await delay(25)
    expect(host.getStatus('builtin:live-provider')?.state).toBe('active')
    expect(host.getStatus('builtin:live-consumer')?.state).toBe('active')
    expect(consumerStarts).toBe(2)
    expect(providerStarts).toBe(1)
    await host.shutdown()
  })

  it('isolates same-named provideBound services and shortcuts across multiple scopes (Phase 1a #1)', async () => {
    const WIDGET_SVC = defineServiceToken<WidgetService>('demo:scoped-widgets')
    const makeFactory = (
      tag: string,
      store: Map<string, { owner: string; id: string; label: string }>,
    ) => {
      return (callerCtx: PluginHostContext): WidgetService => ({
        register(id, label) {
          const key = `${callerCtx.pluginId}:${id}`
          store.set(key, { owner: callerCtx.pluginId, id, label })
          const remove = () => {
            store.delete(key)
          }
          return callerCtx.effect(() => remove, `widget:${id}`)
        },
        list: () => [...store.values()],
        scopeTag: () => `${tag}@${callerCtx.pluginId}`,
      })
    }

    const rootStore = new Map<string, { owner: string; id: string; label: string }>()
    const aStore = new Map<string, { owner: string; id: string; label: string }>()
    const bStore = new Map<string, { owner: string; id: string; label: string }>()

    const observed: Record<string, string> = {}
    let disposeScopeA: (() => Promise<void>) | undefined

    const host = createHost()
    host.register(
      makePlugin('builtin:multi-bound', async (ctx: ExtendedPluginContext) => {
        ctx.services.provideBound(WIDGET_SVC, makeFactory('root', rootStore), {
          shortcut: 'testWidgets',
        })
        observed['root'] = ctx.testWidgets!.scopeTag()
        ctx.testWidgets!.register('w-root', 'R')

        const scopeA = await ctx.createScope('scope-a', [WIDGET_SVC])
        disposeScopeA = () => scopeA.dispose()
        scopeA.ctx.services.provideBound(WIDGET_SVC, makeFactory('A', aStore), {
          shortcut: 'testWidgets',
        })
        const ctxA = scopeA.ctx as ExtendedPluginContext
        observed['A-shortcut'] = ctxA.testWidgets!.scopeTag()
        observed['A-token'] = scopeA.ctx.services.require(WIDGET_SVC).scopeTag()
        // Detached destructured method still binds strictly to scope-a!
        const { register: regA } = ctxA.testWidgets!
        regA('w-a', 'A')

        const scopeB = await ctx.createScope('scope-b', [WIDGET_SVC])
        scopeB.ctx.services.provideBound(WIDGET_SVC, makeFactory('B', bStore), {
          shortcut: 'testWidgets',
        })
        const ctxB = scopeB.ctx as ExtendedPluginContext
        observed['B-shortcut'] = ctxB.testWidgets!.scopeTag()
        observed['B-token'] = scopeB.ctx.services.require(WIDGET_SVC).scopeTag()
        ctxB.testWidgets!.register('w-b', 'B')
      }),
    )

    await host.start()
    expect(observed['root']).toBe('root@builtin:multi-bound')
    expect(observed['A-shortcut']).toBe('A@builtin:multi-bound:scope-a')
    expect(observed['A-token']).toBe('A@builtin:multi-bound:scope-a')
    expect(observed['B-shortcut']).toBe('B@builtin:multi-bound:scope-b')
    expect(observed['B-token']).toBe('B@builtin:multi-bound:scope-b')
    expect(rootStore.size).toBe(1)
    expect(aStore.size).toBe(1)
    expect(bStore.size).toBe(1)

    // Disposing scope-a must revoke ONLY A's entries without affecting root or scope-b.
    await disposeScopeA?.()
    expect(aStore.size).toBe(0)
    expect(rootStore.size).toBe(1)
    expect(bStore.size).toBe(1)

    await host.shutdown()
    expect(rootStore.size).toBe(0)
    expect(bStore.size).toBe(0)
  })

  it('keeps ctx.config.get() consistent after hot updates, failures, supersede, and restart failure (Phase 1a #2)', async () => {
    interface Cfg {
      mode: string
      port: number
      validateDelayMs?: number
      failApply?: boolean
      crashOnRestart?: boolean
    }
    const schema: PluginConfigSchema<Cfg> = {
      async validate(raw) {
        const obj = raw as Partial<Cfg>
        if (obj.validateDelayMs) await delay(obj.validateDelayMs)
        if (typeof obj.mode !== 'string' || !obj.mode) {
          return { ok: false, reason: 'mode must be non-empty' }
        }
        if (typeof obj.port !== 'number' || obj.port < 1 || obj.port > 65535) {
          return { ok: false, reason: 'port out of range' }
        }
        return { ok: true, value: obj as Cfg }
      },
    }

    let readLiveConfig: (() => Cfg) | undefined
    let starts = 0
    const host = createHost()
    host.register<Cfg>(
      makePlugin(
        'builtin:cfg-live',
        (ctx) => {
          starts += 1
          const initial = ctx.config.get()
          if (initial.crashOnRestart) {
            throw new Error('restart crash')
          }
          readLiveConfig = () => ctx.config.get()
          ctx.config.onUpdate(async (next, prev, controls) => {
            if (next.failApply) throw new Error('apply failed')
            if (next.port !== prev.port) {
              await controls.requestRestart()
            }
          })
        },
        {},
        { configSchema: schema, initialConfig: { mode: 'v1', port: 3000 } },
      ),
    )

    await host.start()
    expect(readLiveConfig?.()).toEqual({ mode: 'v1', port: 3000 })

    // 1. Validation failure keeps live config unchanged.
    const bad = await host.updateConfig('builtin:cfg-live', { mode: '', port: 99999 })
    expect(bad.status).toBe('validation_failed')
    expect(bad.accepted).toBe(false)
    expect(readLiveConfig?.().mode).toBe('v1')

    // 2. In-place hot update immediately updates ctx.config.get() inside running instance!
    const okHot = await host.updateConfig('builtin:cfg-live', { mode: 'v2', port: 3000 })
    expect(okHot.status).toBe('applied_now')
    expect(okHot.mode).toBe('in_place')
    expect(starts).toBe(1)
    expect(readLiveConfig?.()).toEqual({ mode: 'v2', port: 3000 })

    // 3. Failed in-place update keeps ctx.config.get() at v2!
    const failHot = await host.updateConfig('builtin:cfg-live', {
      mode: 'broken',
      port: 3000,
      failApply: true,
    })
    expect(failHot.status).toBe('apply_failed')
    expect(failHot.accepted).toBe(true)
    expect(failHot.applied).toBe(false)
    expect(readLiveConfig?.().mode).toBe('v2')

    // 4. Concurrent async validation supersedes slow earlier request.
    const pSlow = host.updateConfig('builtin:cfg-live', {
      mode: 'slow-old',
      port: 3000,
      validateDelayMs: 60,
    })
    await delay(10)
    const pFast = host.updateConfig('builtin:cfg-live', {
      mode: 'fast-new',
      port: 3000,
      validateDelayMs: 5,
    })
    const [rSlow, rFast] = await Promise.all([pSlow, pFast])
    expect(rFast.status).toBe('applied_now')
    expect(rSlow.status).toBe('superseded')
    expect(readLiveConfig?.().mode).toBe('fast-new')

    // 5. Restart failure surfaces apply_failed + FAILED state and does not advance appliedConfig.
    const crashRestart = await host.updateConfig('builtin:cfg-live', {
      mode: 'crash',
      port: 4000,
      crashOnRestart: true,
    })
    expect(crashRestart.status).toBe('apply_failed')
    expect(crashRestart.applied).toBe(false)
    const status = host.getStatus('builtin:cfg-live')!
    expect(status.state).toBe('failed')
    expect((status.appliedConfig as Cfg | undefined)?.port).toBe(3000)
    expect((status.desiredConfig as Cfg | undefined)?.port).toBe(4000)

    await host.shutdown()
  })

  it('runs async cleanups strictly serially LIFO and isolates throwing cleanup (Phase 1a #3)', async () => {
    const log: string[] = []
    const host = createHost()
    host.register(
      makePlugin('builtin:serial-err', (ctx) => {
        ctx.effect(
          () => async () => {
            log.push('e1:start')
            await delay(10)
            log.push('e1:end')
          },
          'e1',
        )
        ctx.effect(
          () => async () => {
            log.push('e2:start')
            await delay(10)
            log.push('e2:throw')
            throw new Error('e2 cleanup exploded')
          },
          'e2',
        )
        ctx.effect(
          () => async () => {
            log.push('e3:start')
            await delay(10)
            log.push('e3:end')
          },
          'e3',
        )
      }),
    )

    await host.start()
    await host.disable('builtin:serial-err')

    expect(log).toEqual(['e3:start', 'e3:end', 'e2:start', 'e2:throw', 'e1:start', 'e1:end'])
    const report = host.getLastTeardownReport('builtin:serial-err')
    expect(report?.errors.some((e) => e.includes('e2 cleanup exploded'))).toBe(true)
    await host.shutdown()
  })

  it('rejects every side-effect entrypoint on stale Context after Fiber restart (Phase 1a #4)', async () => {
    const svc = defineServiceToken<string>('demo:stale-svc')
    const ext = defineExtensionPoint<string>('demo:stale-ext')
    const ev = defineEventToken<string>('demo:stale-ev')
    let staleCtx!: PluginHostContext

    const host = createHost()
    host.register(
      makePlugin('builtin:restart-stale', (ctx) => {
        if (!staleCtx) staleCtx = ctx
      }),
    )

    await host.start()
    await host.reload('builtin:restart-stale')
    expect(host.getStatus('builtin:restart-stale')?.state).toBe('active')
    expect(staleCtx.isLive()).toBe(false)

    expect(() => staleCtx.services.provide(svc, 'bad')).toThrow(/inactive context/)
    expect(() => staleCtx.services.provideBound(svc, () => 'bad')).toThrow(/inactive context/)
    expect(() => staleCtx.services.inject([svc], () => undefined)).toThrow(/inactive context/)
    expect(() => staleCtx.extensionPoints.define(ext)).toThrow(/inactive context/)
    expect(() => staleCtx.extensionPoints.contribute(ext, 'bad')).toThrow(/inactive context/)
    expect(() => staleCtx.extensionPoints.onChange(ext, () => undefined)).toThrow(
      /inactive context/,
    )
    expect(() => staleCtx.events.on(ev, () => undefined)).toThrow(/inactive context/)
    expect(() => staleCtx.config.onUpdate(() => undefined)).toThrow(/inactive context/)
    expect(() => staleCtx.effect(() => undefined, 'bad')).toThrow(/inactive context/)
    await expect(staleCtx.task(() => 'bad', 'bad')).rejects.toThrow(/inactive context/)
    await expect(staleCtx.createScope('bad')).rejects.toThrow(/inactive context/)
    await expect(
      staleCtx.plugins.mount(makePlugin('builtin:sub-bad', () => undefined)),
    ).rejects.toThrow(/inactive context/)

    await host.shutdown()
  })

  it('diagnoses plugin-ID hard dependencies and enforces service-capability consistency (Phase 1a #5)', async () => {
    const { logger, warnings } = silentLogger()
    const svc = defineServiceToken<string>('demo:capability')
    const host = createHost({ logger })

    host.register(
      makePlugin(
        'builtin:cap-provider',
        (ctx) => {
          ctx.services.provide(svc, 'ok')
        },
        { providesServices: [svc.id] },
      ),
    )
    host.register(
      makePlugin('builtin:bad-plugin-dep', () => undefined, {
        requires: ['builtin:cap-provider'],
      }),
    )
    host.register(
      makePlugin('builtin:good-cap-dep', () => undefined, {
        requires: [svc.id],
      }),
    )

    const issues = host.diagnoseDependencyDeclarations()
    expect(issues).toEqual([
      { pluginId: 'builtin:bad-plugin-dep', invalidRequires: ['builtin:cap-provider'] },
    ])

    await host.start()
    expect(warnings.some((w) => w.includes('service capability token IDs'))).toBe(true)
    expect(host.getStatus('builtin:good-cap-dep')?.state).toBe('active')
    // Because runtime injects strictly by service capability key, plugin ID does NOT satisfy it.
    expect(host.getStatus('builtin:bad-plugin-dep')?.state).toBe('waiting_deps')
    await host.shutdown()
  })

  it('handles startup timeout, late registration rejection, cancellable task, and hanging task diagnostics', async () => {
    const lateSvc = defineServiceToken<boolean>('demo:late')
    const gate = createDeferred<void>()
    const leak = createDeferred<void>()
    let lateRejected = false
    let aborted = false
    let taskDone = false
    let cleanupCount = 0

    const host = createHost({ startupTimeoutMs: 40, effectTimeoutMs: 80 })
    host.register(
      makePlugin('builtin:slow-start', async (ctx) => {
        await gate.promise
        try {
          ctx.services.provide(lateSvc, true)
        } catch {
          lateRejected = true
        }
      }),
    )
    host.register(
      makePlugin('builtin:cancel-task', (ctx) => {
        void ctx.task(async (signal) => {
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                aborted = true
                resolve()
              },
              { once: true },
            )
          })
          await delay(10)
          taskDone = true
        }, 'cancellable')
        return async () => {
          cleanupCount += 1
          await delay(5)
        }
      }),
    )
    host.register(
      makePlugin('builtin:hanging', (ctx) => {
        void ctx.task(async () => {
          await leak.promise
        }, 'unstoppable')
      }),
    )

    await host.start()
    expect(host.getStatus('builtin:slow-start')?.state).toBe('failed')
    gate.resolve()
    await delay(20)
    expect(lateRejected).toBe(true)
    expect(host.getService(lateSvc)).toBeUndefined()

    await Promise.all([host.disable('builtin:cancel-task'), host.disable('builtin:cancel-task')])
    expect(aborted).toBe(true)
    expect(taskDone).toBe(true)
    expect(cleanupCount).toBe(1)

    const hangStatus = await host.disable('builtin:hanging')
    expect(hangStatus.cleanupTimedOut).toBe(true)
    expect(hangStatus.residualTasks).toContain('unstoppable')
    leak.resolve()
    await host.shutdown()
  })

  it('preserves user disabled intent across dependency recovery and enforces ExtensionPointBus v2 semantics', async () => {
    const ext = defineExtensionPoint<{ id: string; value: number }>('demo:ext-v2')
    const emptyExt = defineExtensionPoint<string>('demo:ext-empty')
    const svc = defineServiceToken<string>('demo:ext-svc')
    let disabledStarts = 0
    const replayed: Array<readonly { id: string; value: number }[]> = []
    const emptyReplayed: Array<readonly string[]> = []

    const host = createHost()
    // Deferred invalid + valid contributions registered BEFORE define executes!
    host.register(
      makePlugin('builtin:ext-contrib-early', (ctx) => {
        ctx.extensionPoints.contribute(ext, { id: 'bad', value: -1 }, { key: 'bad', priority: 10 })
        ctx.extensionPoints.contribute(ext, { id: 'low', value: 1 }, { key: 'low', priority: 1 })
        ctx.extensionPoints.contribute(ext, { id: 'high', value: 2 }, { key: 'high', priority: 10 })
        expect(() =>
          ctx.extensionPoints.contribute(ext, { id: 'dup', value: 3 }, { key: 'high' }),
        ).toThrow(/already contributed key/)
      }),
    )
    host.register(
      makePlugin(
        'builtin:ext-owner',
        (ctx) => {
          ctx.services.provide(svc, 'ok')
          ctx.extensionPoints.define(ext, {
            validate: (item) =>
              item.value >= 0 ? { ok: true } : { ok: false, reason: 'value must be non-negative' },
          })
          ctx.extensionPoints.define(emptyExt)
          ctx.extensionPoints.onChange(ext, (items) => replayed.push(items), { immediate: true })
          ctx.extensionPoints.onChange(emptyExt, (items) => emptyReplayed.push(items), {
            immediate: true,
          })
        },
        { providesServices: [svc.id], definesExtensionPoints: [ext.id, emptyExt.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:user-off',
        () => {
          disabledStarts += 1
        },
        { requires: [svc.id] },
      ),
    )

    await host.start()
    expect(emptyReplayed[0]).toEqual([])
    expect(replayed[0]?.map((e) => e.id)).toEqual(['high', 'low'])
    const entries = host.extensionPoints.listEntries(ext)
    expect(entries.map((e) => e.key)).toEqual(['high', 'low'])
    expect(entries[0]?.pluginId).toBe('builtin:ext-contrib-early')
    const snap = host.extensionPoints.snapshot()
    expect(snap.rejected).toHaveLength(1)
    expect(snap.rejected[0]?.pluginId).toBe('builtin:ext-contrib-early')

    // Disable consumer, cycle provider -> consumer MUST stay disabled!
    await host.disable('builtin:user-off')
    await host.disable('builtin:ext-owner')
    await host.enable('builtin:ext-owner')
    expect(disabledStarts).toBe(1)
    expect(host.getStatus('builtin:user-off')?.state).toBe('disabled')

    await host.shutdown()
  })
})
