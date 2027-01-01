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

    // 4. Concurrent async validation supersedes slow earlier request (and aborts superseded handler signal).
    let abortedSlowHandler = false
    const slowHandlerGate = createDeferred<void>()
    const hostAbort = createHost()
    hostAbort.register<{ step: string }>(
      makePlugin(
        'builtin:cfg-abort-signal',
        (ctx) => {
          ctx.config.onUpdate(async (next, _prev, controls) => {
            if (next.step === 'slow') {
              controls.signal.addEventListener(
                'abort',
                () => {
                  abortedSlowHandler = true
                },
                { once: true },
              )
              await slowHandlerGate.promise
            }
          })
        },
        {},
        { initialConfig: { step: 'init' } },
      ),
    )
    await hostAbort.start()
    const slowInPlace = hostAbort.updateConfig('builtin:cfg-abort-signal', { step: 'slow' })
    await delay(10)
    const fastInPlace = hostAbort.updateConfig('builtin:cfg-abort-signal', { step: 'fast' })
    slowHandlerGate.resolve()
    await Promise.all([slowInPlace, fastInPlace])
    expect(abortedSlowHandler).toBe(true)
    await hostAbort.shutdown()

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
    expect(() => staleCtx.events.emit(ev, 'bad')).toThrow(/inactive context/)
    await expect(staleCtx.events.emitAsync(ev, 'bad')).rejects.toThrow(/inactive context/)
    await expect(staleCtx.events.bailAsync(ev, 'bad')).rejects.toThrow(/inactive context/)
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

  it('redacts secretConfigPaths in status snapshots across list, get, enable, disable, and reload', async () => {
    const host = createHost({
      pluginConfigs: {
        'com.acme.secret': {
          endpoint: 'https://api.example.com',
          auth: { token: 'top-secret-value-1234' },
        },
      },
    })
    host.register(
      makePlugin('com.acme.secret', () => undefined, { secretConfigPaths: ['auth.token'] }),
    )

    await host.start()
    const checkMasked = (snap: ReturnType<CoworkerPluginHost['getStatus']>) => {
      const desired = snap?.desiredConfig as { endpoint?: string; auth?: { token?: string } }
      const applied = snap?.appliedConfig as { endpoint?: string; auth?: { token?: string } }
      expect(desired?.endpoint).toBe('https://api.example.com')
      expect(desired?.auth?.token).toBe('')
      expect(applied?.auth?.token).toBe('')
    }

    checkMasked(host.getStatus('com.acme.secret'))
    checkMasked(host.listStatuses().find((p) => p.id === 'com.acme.secret'))
    checkMasked(await host.disable('com.acme.secret'))
    checkMasked(await host.enable('com.acme.secret'))
    checkMasked(await host.reload('com.acme.secret'))
    await host.shutdown()
  })

  it('omits unsafe docsUrl values from rejected plugin snapshots', async () => {
    const host = createHost()
    host.register(
      makePlugin('local:unsafe-docs', () => undefined, { docsUrl: 'javascript:alert(1)' }),
    )
    await host.start()
    const status = host.getStatus('local:unsafe-docs')
    expect(status?.state).toBe('rejected')
    expect(status?.docsUrl).toBeUndefined()
    expect(JSON.stringify(host.listStatuses())).not.toContain('javascript:')
    await host.shutdown()
  })

  it('propagates category, localized text, and docsUrl metadata into status snapshots', async () => {
    const host = createHost()
    const metadata = {
      category: 'tools',
      localizedDisplayName: { 'zh-CN': '示例工具', en: 'Sample Tools' },
      localizedDescription: { 'zh-CN': '示例描述', en: 'Sample description' },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/sample/README.md',
    }
    host.register(makePlugin('builtin:meta-snapshot', () => undefined, metadata))
    await host.start()

    for (const snap of [
      host.getStatus('builtin:meta-snapshot'),
      host.listStatuses().find((item) => item.id === 'builtin:meta-snapshot'),
    ]) {
      expect(snap).toMatchObject(metadata)
    }
    await host.shutdown()
  })

  it('lists atomic config map paths declared via manifest.atomicConfigPaths', async () => {
    const host = createHost()
    host.register(makePlugin('com.acme.atomic', () => undefined, { atomicConfigPaths: ['bots'] }))
    host.register(makePlugin('com.acme.plain', () => undefined))
    await host.start()

    expect(host.listAtomicConfigDescriptors()).toEqual([
      { pluginId: 'com.acme.atomic', relPath: 'bots' },
    ])
    expect(host.listAtomicConfigPaths()).toEqual(['plugins.config.com.acme.atomic.bots'])
    await host.shutdown()
  })

  it('does not adopt failed restart config on reload and applies latest config updated while waiting_deps', async () => {
    interface Cfg {
      mode: string
      port: number
      crash?: boolean
    }
    const depSvc = defineServiceToken<string>('demo:late-cfg-dep')
    let lastStartedCfg: Cfg | undefined

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:dep-provider',
        (ctx) => {
          ctx.services.provide(depSvc, 'ready')
        },
        { providesServices: [depSvc.id], defaultEnabled: false },
      ),
    )
    host.register<Cfg>(
      makePlugin(
        'builtin:cfg-edge',
        (ctx) => {
          const cfg = ctx.config.get()
          lastStartedCfg = cfg
          if (cfg.crash) throw new Error('bad restart config')
          ctx.config.onUpdate(async (next, prev, controls) => {
            if (next.port !== prev.port) await controls.requestRestart()
          })
        },
        { requires: [depSvc.id] },
        { initialConfig: { mode: 'init', port: 3000 } as Cfg },
      ),
    )

    await host.start()
    expect(host.getStatus('builtin:cfg-edge')?.state).toBe('waiting_deps')

    // Update config while waiting_deps -> must be used when dependency arrives!
    const waitingPatch = await host.updateConfig('builtin:cfg-edge', {
      mode: 'updated-while-waiting',
      port: 3001,
    })
    expect(waitingPatch.status).toBe('pending_enable')
    await host.enable('builtin:dep-provider')
    expect(host.getStatus('builtin:cfg-edge')?.state).toBe('active')
    expect(lastStartedCfg).toEqual({ mode: 'updated-while-waiting', port: 3001 })

    // Trigger failing restart update -> reload() must recover using LAST COMMITTED config (3001), NOT failed (4000)!
    const failRes = await host.updateConfig('builtin:cfg-edge', {
      mode: 'bad-mode',
      port: 4000,
      crash: true,
    })
    expect(failRes.status).toBe('apply_failed')
    expect(host.getStatus('builtin:cfg-edge')?.state).toBe('failed')

    const reloaded = await host.reload('builtin:cfg-edge')
    expect(reloaded.state).toBe('active')
    expect(lastStartedCfg).toEqual({ mode: 'updated-while-waiting', port: 3001 })
    await host.shutdown()
  })

  it('enforces startup timeout and rejects late registration during delayed dependency recovery', async () => {
    const depSvc = defineServiceToken<string>('demo:delay-dep')
    const lateSvc = defineServiceToken<boolean>('demo:delay-late-svc')
    const gate = createDeferred<void>()
    let lateRejected = false

    const host = createHost({ startupTimeoutMs: 40, effectTimeoutMs: 80 })
    host.register(
      makePlugin(
        'builtin:delay-provider',
        (ctx) => {
          ctx.services.provide(depSvc, 'ready')
        },
        { providesServices: [depSvc.id], defaultEnabled: false },
      ),
    )
    host.register(
      makePlugin(
        'builtin:delay-consumer',
        async (ctx) => {
          await gate.promise
          try {
            ctx.services.provide(lateSvc, true)
          } catch {
            lateRejected = true
          }
        },
        { requires: [depSvc.id], providesServices: [lateSvc.id] },
      ),
    )

    await host.start()
    expect(host.getStatus('builtin:delay-consumer')?.state).toBe('waiting_deps')

    // Enable provider -> consumer wakes up late, hangs, MUST time out & block late registration!
    await host.enable('builtin:delay-provider')
    expect(host.getStatus('builtin:delay-consumer')?.state).toBe('failed')

    gate.resolve()
    await delay(20)
    expect(lateRejected).toBe(true)
    expect(host.getService(lateSvc)).toBeUndefined()
    await host.shutdown()
  })

  it('preserves explicit enable of defaultEnabled=false nested sub-plugin across parent reload', async () => {
    let subStarts = 0
    const host = createHost()
    host.register(
      makePlugin('builtin:parent-rel', async (ctx) => {
        await ctx.plugins.mount(
          makePlugin(
            'builtin:parent-rel/opt-child',
            () => {
              subStarts += 1
            },
            { defaultEnabled: false },
          ),
        )
      }),
    )

    await host.start()
    expect(host.getStatus('builtin:parent-rel/opt-child')?.state).toBe('disabled')
    expect(subStarts).toBe(0)

    await host.enable('builtin:parent-rel/opt-child')
    expect(host.getStatus('builtin:parent-rel/opt-child')?.state).toBe('active')
    expect(subStarts).toBe(1)

    await host.reload('builtin:parent-rel')
    expect(host.getStatus('builtin:parent-rel/opt-child')?.state).toBe('active')
    expect(subStarts).toBe(2)
    await host.shutdown()
  })

  it('warns on dangling pending extension-point contributions after start() converges', async () => {
    const { logger, warnings } = silentLogger()
    const dangling = defineExtensionPoint<string>('demo:undefined-point')
    const host = createHost({ logger })
    host.register(
      makePlugin('builtin:dangler', (ctx) => {
        ctx.extensionPoints.contribute(dangling, 'orphan', { key: 'orphan' })
      }),
    )

    await host.start()
    expect(
      warnings.some((w) => w.includes('demo:undefined-point') && w.includes('builtin:dangler')),
    ).toBe(true)
    await host.shutdown()
  })

  it('handles diamond dependencies, circular dependency diagnosis, events.bailAsync, and critical failure abort', async () => {
    const svcA = defineServiceToken<string>('demo:diamond-a')
    const svcB = defineServiceToken<string>('demo:diamond-b')
    const svcC = defineServiceToken<string>('demo:diamond-c')
    const evt = defineEventToken<{ value: number }, string | undefined>('demo:bail-evt')
    const starts: Record<string, number> = {}
    const stops: string[] = []
    const bump = (id: string) => {
      starts[id] = (starts[id] ?? 0) + 1
    }

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:d-a',
        (ctx) => {
          bump('a')
          ctx.services.provide(svcA, 'A')
          return () => {
            stops.push('a')
          }
        },
        { providesServices: [svcA.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:d-b',
        (ctx) => {
          bump('b')
          ctx.services.provide(svcB, `${ctx.services.require(svcA)}->B`)
          return () => {
            stops.push('b')
          }
        },
        { requires: [svcA.id], providesServices: [svcB.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:d-c',
        (ctx) => {
          bump('c')
          ctx.services.provide(svcC, `${ctx.services.require(svcA)}->C`)
          return () => {
            stops.push('c')
          }
        },
        { requires: [svcA.id], providesServices: [svcC.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:d-d',
        (ctx) => {
          bump('d')
          expect(ctx.services.require(svcB)).toBe('A->B')
          expect(ctx.services.require(svcC)).toBe('A->C')
          ctx.events.on(evt, () => {
            throw new Error('isolated listener failure')
          })
          ctx.events.on(evt, ({ value }) => (value > 10 ? `handled:${value}` : undefined))
          ctx.events.on(evt, ({ value }) => `fallback:${value}`)
          return () => {
            stops.push('d')
          }
        },
        { requires: [svcB.id, svcC.id] },
      ),
    )

    await host.start()
    expect(starts).toEqual({ a: 1, b: 1, c: 1, d: 1 })
    expect(await host.events.bailAsync(evt, { value: 20 })).toBe('handled:20')
    expect(await host.events.bailAsync(evt, { value: 5 })).toBe('fallback:5')

    await host.shutdown()
    expect(stops[0]).toBe('d')
    expect(stops[stops.length - 1]).toBe('a')
    expect(stops.filter((x) => x === 'a')).toHaveLength(1)

    // Circular dependency diagnosis & warning
    const cyc1 = defineServiceToken<string>('demo:cyc-1')
    const cyc2 = defineServiceToken<string>('demo:cyc-2')
    const { logger: cycLogger, warnings: cycWarnings } = silentLogger()
    const cycHost = createHost({ logger: cycLogger })
    cycHost.register(
      makePlugin('builtin:cyc-a', () => undefined, {
        requires: [cyc2.id],
        providesServices: [cyc1.id],
      }),
    )
    cycHost.register(
      makePlugin('builtin:cyc-b', () => undefined, {
        requires: [cyc1.id],
        providesServices: [cyc2.id],
      }),
    )
    expect(cycHost.diagnoseCircularDependencies()).toEqual([
      ['builtin:cyc-a', 'builtin:cyc-b', 'builtin:cyc-a'],
    ])
    await cycHost.start()
    expect(cycHost.getStatus('builtin:cyc-a')?.state).toBe('waiting_deps')
    expect(cycHost.getStatus('builtin:cyc-b')?.state).toBe('waiting_deps')
    expect(cycWarnings.some((w) => w.includes('Circular plugin dependency detected'))).toBe(true)
    await cycHost.shutdown()

    // Critical plugin failure aborts startup
    const critHost = createHost()
    critHost.register(
      makePlugin(
        'builtin:critical-boom',
        () => {
          throw new Error('critical startup failure')
        },
        { critical: true },
      ),
    )
    await expect(critHost.start()).rejects.toThrow(/critical startup failure/)
    await critHost.shutdown()
  })

  it('enforces requireKey on prompt-style extension points for deterministic stable ordering', async () => {
    const promptExt = defineExtensionPoint<{ id: string; resolve(): string }>('demo:prompt.stable')
    const host = createHost()
    host.register(
      makePlugin('builtin:prompt-owner', (ctx) => {
        ctx.extensionPoints.define(promptExt, {
          requireKey: true,
          validate: (item) => Boolean(item.id.trim() && typeof item.resolve === 'function'),
        })
      }),
    )
    host.register(
      makePlugin(
        'builtin:prompt-contrib',
        (ctx) => {
          expect(() =>
            ctx.extensionPoints.contribute(promptExt, { id: 'no-key', resolve: () => 'bad' }),
          ).toThrow(/requires a non-empty stable key/)
          ctx.extensionPoints.contribute(
            promptExt,
            { id: 'b', resolve: () => 'B' },
            { key: 'b', priority: 10 },
          )
          ctx.extensionPoints.contribute(
            promptExt,
            { id: 'a', resolve: () => 'A' },
            { key: 'a', priority: 10 },
          )
          ctx.extensionPoints.contribute(
            promptExt,
            { id: 'c', resolve: () => 'C' },
            { key: 'c', priority: 1 },
          )
        },
        { requires: [] },
      ),
    )

    await host.start()
    expect(host.extensionPoints.listEntries(promptExt).map((e) => e.key)).toEqual(['a', 'b', 'c'])
    await host.disable('builtin:prompt-contrib')
    expect(host.extensionPoints.list(promptExt)).toEqual([])
    await host.shutdown()
  })

  it('applies config updated while disabled on enable() and adopts fixed config after restart failure', async () => {
    interface Cfg {
      v: number
      crash?: boolean
    }
    const seen: Cfg[] = []
    const host = createHost()
    host.register<Cfg>(
      makePlugin(
        'builtin:cfg-recovery',
        (ctx) => {
          const cfg = ctx.config.get()
          seen.push(cfg)
          if (cfg.crash) throw new Error('boom')
          ctx.config.onUpdate(async (next, prev, controls) => {
            if (next.v !== prev.v) await controls.requestRestart()
          })
        },
        {},
        { initialConfig: { v: 1 } as Cfg },
      ),
    )

    await host.start()
    expect(seen).toEqual([{ v: 1 }])

    // 1. Update while disabled -> enable() MUST launch with the new valid config { v: 2 }!
    await host.disable('builtin:cfg-recovery')
    const disabledPatch = await host.updateConfig('builtin:cfg-recovery', { v: 2 })
    expect(disabledPatch.status).toBe('pending_enable')
    const reEnabled = await host.enable('builtin:cfg-recovery')
    expect(reEnabled.state).toBe('active')
    expect(seen[seen.length - 1]).toEqual({ v: 2 })
    expect(reEnabled.appliedConfig).toEqual({ v: 2 })

    // 2. Restart fails -> user supplies fixed config { v: 3 } -> plugin recovers with { v: 3 } and reload keeps { v: 3 }!
    const failPatch = await host.updateConfig('builtin:cfg-recovery', { v: 99, crash: true })
    expect(failPatch.status).toBe('apply_failed')
    expect(host.getStatus('builtin:cfg-recovery')?.state).toBe('failed')

    const fixPatch = await host.updateConfig('builtin:cfg-recovery', { v: 3 })
    expect(fixPatch.accepted).toBe(true)
    const afterReload = await host.reload('builtin:cfg-recovery')
    expect(afterReload.state).toBe('active')
    expect(seen[seen.length - 1]).toEqual({ v: 3 })
    expect(afterReload.appliedConfig).toEqual({ v: 3 })

    await host.shutdown()
  })

  it('enforces startupTimeoutMs on config-triggered restart and blocks late registrations when inject() was called', async () => {
    const depSvc = defineServiceToken<string>('demo:timeout-dep')
    const lateSvc = defineServiceToken<string>('demo:timeout-late-svc')
    const restartGate = createDeferred<void>()
    const injectHangGate = createDeferred<void>()
    const asyncEffectGate = createDeferred<void>()
    let lateIsLive = true
    let lateProvideThrew = false
    let lateAsyncEffectCleaned = false

    const host = createHost({ startupTimeoutMs: 40, effectTimeoutMs: 60 })
    host.register(
      makePlugin(
        'builtin:timeout-dep',
        (ctx) => {
          ctx.services.provide(depSvc, 'ok')
        },
        { providesServices: [depSvc.id] },
      ),
    )
    interface HangCfg {
      port: number
      hang?: boolean
    }
    host.register<HangCfg>(
      makePlugin<HangCfg>(
        'builtin:cfg-restart-hang',
        async (ctx) => {
          const cfg = ctx.config.get()
          if (cfg.hang) await restartGate.promise
          ctx.config.onUpdate(async (next, prev, controls) => {
            if (next.port !== prev.port) await controls.requestRestart()
          })
        },
        {},
        { initialConfig: { port: 3000 } as HangCfg },
      ),
    )
    host.register(
      makePlugin(
        'builtin:inject-then-hang',
        async (ctx) => {
          ctx.services.inject([depSvc], () => undefined)
          ctx.effect(async () => {
            await asyncEffectGate.promise
            return () => {
              lateAsyncEffectCleaned = true
            }
          }, 'late-async-effect')
          await injectHangGate.promise
          lateIsLive = ctx.isLive()
          try {
            ctx.services.provide(lateSvc, 'RESURRECTED')
          } catch {
            lateProvideThrew = true
          }
        },
        { requires: [depSvc.id] },
      ),
    )

    await host.start()
    expect(host.getStatus('builtin:inject-then-hang')?.state).toBe('failed')
    injectHangGate.resolve()
    asyncEffectGate.resolve()
    await delay(25)
    expect(lateIsLive).toBe(false)
    expect(lateProvideThrew).toBe(true)
    expect(lateAsyncEffectCleaned).toBe(true)
    expect(host.getStatus('builtin:inject-then-hang')?.appliedConfig).toBeUndefined()

    // Config-triggered restart hang MUST time out instead of hanging indefinitely.
    const restartResult = await Promise.race([
      host.updateConfig('builtin:cfg-restart-hang', { port: 4000, hang: true }),
      delay(300).then(() => null),
    ])
    expect(restartResult).not.toBeNull()
    expect(restartResult?.status).toBe('apply_failed')
    expect(host.getStatus('builtin:cfg-restart-hang')?.state).toBe('failed')
    restartGate.resolve()
    await delay(20)
    await host.shutdown()
  })

  it('rejects stale provideBound handles after provider disable or mid-run revoke', async () => {
    const svc = defineServiceToken<{ ping(tag: string): string }>('demo:bound-liveness')
    const calls: string[] = []
    let revokeService: (() => void | Promise<void>) | undefined
    let cachedHandle: { ping(tag: string): string } | undefined

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:bound-prov',
        (ctx) => {
          revokeService = ctx.services.provideBound(svc, (callerCtx) => ({
            ping(tag) {
              calls.push(`${callerCtx.pluginId}:${tag}`)
              return tag
            },
          }))
        },
        { providesServices: [svc.id] },
      ),
    )
    host.register(
      makePlugin(
        'builtin:bound-cons',
        (ctx) => {
          cachedHandle = ctx.services.get(svc)
        },
        { defaultEnabled: false },
      ),
    )

    await host.start()
    await host.enable('builtin:bound-cons')
    expect(cachedHandle?.ping('ok')).toBe('ok')

    // Mid-run revoke invalidates previously obtained handle.
    await revokeService?.()
    expect(() => cachedHandle?.ping('after-revoke')).toThrow(/no longer active/)
    expect(calls).toEqual(['builtin:bound-cons:ok'])

    // Re-reload provider, re-obtain handle, then disable provider -> handle must reject.
    await host.reload('builtin:bound-prov')
    await host.reload('builtin:bound-cons')
    expect(cachedHandle?.ping('ok2')).toBe('ok2')
    await host.disable('builtin:bound-prov')
    expect(() => cachedHandle?.ping('after-disable')).toThrow(/no longer active/)
    expect(calls).toEqual(['builtin:bound-cons:ok', 'builtin:bound-cons:ok2'])
    await host.shutdown()
  })

  it('does not pollute disabledIds with defaultEnabled=false plugins, rolls back partial apply, bounds hung effect cleanup, and supports nested sub-plugin lifecycle', async () => {
    const persistedDisabled: string[][] = []
    const parentSvc = defineServiceToken<string>('demo:nested-parent-svc')
    const ev = defineEventToken<string>('demo:partial-ev')
    const ext = defineExtensionPoint<string>('demo:partial-ext')
    const hungCleanupGate = createDeferred<void>()
    let parentStarts = 0
    let childStarts = 0
    let childLastCfg: Record<string, unknown> | undefined
    let evCount = 0
    let partialEffectCleaned = false
    let partialSubCleaned = false

    const host = createHost({
      effectTimeoutMs: 40,
      onDisabledChange: (ids) => {
        persistedDisabled.push(ids)
      },
    })
    host.register(makePlugin('builtin:opt-off', () => undefined, { defaultEnabled: false }))
    host.register(makePlugin('builtin:toggle-me', () => undefined))
    host.register(
      makePlugin(
        'builtin:nested-parent',
        async (ctx) => {
          parentStarts += 1
          ctx.services.provide(parentSvc, 'from-parent')
          await ctx.plugins.mount(
            makePlugin(
              'builtin:nested-parent/child',
              (childCtx) => {
                childStarts += 1
                childLastCfg = childCtx.config.get()
                expect(childCtx.services.require(parentSvc)).toBe('from-parent')
              },
              { requires: [parentSvc.id] },
              { initialConfig: { label: 'init' } },
            ),
          )
        },
        { providesServices: [parentSvc.id] },
      ),
    )
    host.register(
      makePlugin('builtin:partial-rollback', async (ctx) => {
        ctx.effect(() => () => {
          partialEffectCleaned = true
        })
        ctx.events.on(ev, () => {
          evCount += 1
        })
        ctx.extensionPoints.contribute(ext, 'orphan', { key: 'k' })
        await ctx.plugins.mount(
          makePlugin('builtin:partial-rollback/sub', () => () => {
            partialSubCleaned = true
          }),
        )
        throw new Error('halfway failure')
      }),
    )
    host.register(
      makePlugin('builtin:hung-effect', (ctx) => {
        ctx.effect(
          () => async () => {
            await hungCleanupGate.promise
          },
          'stuck-effect-cleanup',
        )
      }),
    )

    await host.start()
    expect(host.getStatus('builtin:opt-off')?.state).toBe('disabled')
    await host.disable('builtin:toggle-me')
    expect(persistedDisabled).toEqual([['builtin:toggle-me']])

    // Partial apply rollback left zero leaks.
    expect(host.getStatus('builtin:partial-rollback')?.state).toBe('failed')
    expect(partialEffectCleaned).toBe(true)
    expect(partialSubCleaned).toBe(true)
    expect(host.getStatus('builtin:partial-rollback/sub')).toBeUndefined()
    host.events.emit(ev, 'ping')
    expect(evCount).toBe(0)
    expect(host.extensionPoints.snapshot().pending).toEqual([])

    // Nested sub-plugin independent toggle, config restart when no onUpdate is
    // registered, config persistence across parent reload, and cascade disable.
    expect(parentStarts).toBe(1)
    expect(childStarts).toBe(1)
    const childUpd = await host.updateConfig('builtin:nested-parent/child', { label: 'updated' })
    expect(childUpd.status).toBe('applied_now')
    expect(childUpd.mode).toBe('restart')
    expect(childStarts).toBe(2)
    expect(childLastCfg).toEqual({ label: 'updated' })
    await host.disable('builtin:nested-parent/child')
    expect(parentStarts).toBe(1)
    expect(host.getStatus('builtin:nested-parent')?.state).toBe('active')
    await host.enable('builtin:nested-parent/child')
    expect(parentStarts).toBe(1)
    expect(childStarts).toBe(3)
    expect(childLastCfg).toEqual({ label: 'updated' })
    await host.reload('builtin:nested-parent')
    expect(childStarts).toBe(4)
    expect(childLastCfg).toEqual({ label: 'updated' })
    await host.disable('builtin:nested-parent')
    expect(host.getStatus('builtin:nested-parent/child')).toBeUndefined()

    // Hung effect cleanup bounded by effectTimeoutMs.
    await host.disable('builtin:hung-effect')
    const report = host.getLastTeardownReport('builtin:hung-effect')
    expect(
      report?.errors.some((e) => e.includes('stuck-effect-cleanup') && e.includes('timed out')),
    ).toBe(true)
    hungCleanupGate.resolve()
    await host.shutdown()
  })

  it('protects critical plugins from disable(), blocks reserved shortcut names without leaking services, and prunes stale extension rejections on unload', async () => {
    const svc = defineServiceToken<string>('demo:reserved-shortcut')
    const boundSvc = defineServiceToken<{ ok: boolean }>('demo:reserved-bound-shortcut')
    const ownerSvc = defineServiceToken<string>('demo:shortcut-owner')
    const dupSvc = defineServiceToken<string>('demo:shortcut-dup')
    const ext = defineExtensionPoint<{ ok: boolean }>('demo:prune-rejected')
    let criticalStopped = false

    const host = createHost()
    host.register(
      makePlugin(
        'builtin:core-crit',
        (ctx) => {
          ctx.extensionPoints.define(ext, { validate: (item) => item.ok })
          ctx.services.provide(ownerSvc, 'owner', { shortcut: 'takenAlias' })
          expect(() => ctx.services.provide(svc, 'bad', { shortcut: 'services' })).toThrow(
            /reserved/i,
          )
          expect(() => ctx.services.provide(svc, 'bad', { shortcut: 'then' })).toThrow(/reserved/i)
          expect(() => ctx.services.provide(svc, 'bad', { shortcut: 'toString' })).toThrow(
            /reserved/i,
          )
          expect(() => ctx.services.provide(svc, 'bad', { shortcut: '' })).toThrow(/reserved/i)
          expect(() =>
            ctx.services.provideBound(boundSvc, () => ({ ok: true }), { shortcut: 'services' }),
          ).toThrow(/reserved/i)
          expect(() => ctx.services.provide(dupSvc, 'dup', { shortcut: 'takenAlias' })).toThrow(
            /already bound/i,
          )
          return () => {
            criticalStopped = true
          }
        },
        { critical: true, definesExtensionPoints: [ext.id], providesServices: [ownerSvc.id] },
      ),
    )
    host.register(
      makePlugin('builtin:bad-deferred', (ctx) => {
        ctx.extensionPoints.contribute(ext, { ok: false }, { key: 'bad' })
      }),
    )

    await host.start()
    // Rejected shortcut registrations must NOT leak the underlying service into the realm.
    expect(host.getService(ownerSvc)).toBe('owner')
    expect(host.getService(svc)).toBeUndefined()
    expect(host.getService(boundSvc)).toBeUndefined()
    expect(host.getService(dupSvc)).toBeUndefined()

    // Disabling a critical plugin must fail with critical_plugin_protected.
    await expect(host.disable('builtin:core-crit')).rejects.toThrow(/critical/i)
    expect(host.getStatus('builtin:core-crit')?.state).toBe('active')
    expect(criticalStopped).toBe(false)

    // Disabling a plugin with rejected deferred contributions prunes its stale rejection diagnostics.
    const host2 = createHost()
    host2.register(
      makePlugin('builtin:early-bad', (ctx) => {
        ctx.extensionPoints.contribute(ext, { ok: false }, { key: 'bad-key' })
      }),
    )
    host2.register(
      makePlugin(
        'builtin:late-def',
        (ctx) => {
          ctx.extensionPoints.define(ext, { validate: (item) => item.ok })
        },
        { definesExtensionPoints: [ext.id] },
      ),
    )
    await host2.start()
    expect(host2.extensionPoints.snapshot().rejected).toHaveLength(1)
    await host2.disable('builtin:early-bad')
    expect(host2.extensionPoints.snapshot().rejected).toHaveLength(0)

    await host2.shutdown()
    await host.shutdown()
    expect(criticalStopped).toBe(true)
  })

  it('persists explicit enables of defaultEnabled=false plugins across restarts with disabled fail-safe precedence and surfaces external load failures', async () => {
    const snapshots: Array<{ disabled: string[]; enabled: string[] }> = []
    const host1 = createHost({
      onToggleStateChange: (state) => {
        snapshots.push(state)
      },
      loadFailures: [
        {
          specifier: '/opt/bad/legacy-v1.mjs',
          message: 'Unsupported plugin apiVersion: expected 2, got 1',
        },
      ],
    })
    host1.register(makePlugin('builtin:opt-feature', () => undefined, { defaultEnabled: false }))
    host1.register(makePlugin('builtin:default-on', () => undefined))

    await host1.start()
    expect(host1.getStatus('builtin:opt-feature')?.state).toBe('disabled')
    const failedSnap = host1.getStatus('/opt/bad/legacy-v1.mjs')
    expect(failedSnap?.state).toBe('rejected')
    expect(failedSnap?.trustTier).toBe('local')
    expect(failedSnap?.error?.message).toMatch(/expected 2, got 1/)
    expect(host1.listStatuses().some((p) => p.id === '/opt/bad/legacy-v1.mjs')).toBe(true)
    await expect(host1.enable('/opt/bad/legacy-v1.mjs')).rejects.toThrow(/expected 2, got 1/)
    await expect(host1.disable('/opt/bad/legacy-v1.mjs')).rejects.toThrow(/expected 2, got 1/)
    await expect(host1.reload('/opt/bad/legacy-v1.mjs')).rejects.toThrow(/expected 2, got 1/)

    // Enable defaultEnabled=false plugin -> persisted in `enabled`, while `defaultEnabled=true` is not bloated into `enabled`.
    await host1.enable('builtin:opt-feature')
    await host1.disable('builtin:default-on')
    await host1.enable('builtin:default-on')
    const lastState = snapshots[snapshots.length - 1]!
    expect(lastState).toEqual({ disabled: [], enabled: ['builtin:opt-feature'] })
    await host1.shutdown()

    // Simulated restart restores `builtin:opt-feature` as active.
    let restartedOptRuns = 0
    const host2 = createHost({
      disabledPlugins: lastState.disabled,
      enabledPlugins: lastState.enabled,
    })
    host2.register(
      makePlugin(
        'builtin:opt-feature',
        () => {
          restartedOptRuns += 1
        },
        { defaultEnabled: false },
      ),
    )
    await host2.start()
    expect(host2.getStatus('builtin:opt-feature')?.state).toBe('active')
    expect(restartedOptRuns).toBe(1)
    await host2.shutdown()

    // Conflict fail-safe: if an ID is in BOTH disabledPlugins and enabledPlugins, disabled wins.
    const host3 = createHost({
      disabledPlugins: ['builtin:opt-feature'],
      enabledPlugins: ['builtin:opt-feature'],
    })
    host3.register(makePlugin('builtin:opt-feature', () => undefined, { defaultEnabled: false }))
    await host3.start()
    expect(host3.getStatus('builtin:opt-feature')?.state).toBe('disabled')
    await host3.shutdown()
  })

  it('guards concurrent updateConfig vs disable, propagates services.inject cleanup diagnostics, and clears stale rejections on recovery', async () => {
    const depSvc = defineServiceToken<string>('demo:inject-diag-dep')
    const ext = defineExtensionPoint<{ valid: boolean }>('demo:recover-rejections')
    const updateEntered = createDeferred<void>()
    const updateGate = createDeferred<void>()
    const hungInjectCleanup = createDeferred<void>()

    const host = createHost({ effectTimeoutMs: 40, startupTimeoutMs: 200 })
    host.register(
      makePlugin(
        'builtin:diag-provider',
        (ctx) => {
          ctx.services.provide(depSvc, 'up')
          ctx.extensionPoints.define(ext, {
            requireKey: true,
            validate: (item) => item.valid,
          })
        },
        { providesServices: [depSvc.id], definesExtensionPoints: [ext.id] },
      ),
    )
    host.register<{ v: number }>(
      makePlugin(
        'builtin:racy-updater',
        (ctx) => {
          ctx.config.onUpdate(async () => {
            updateEntered.resolve()
            await updateGate.promise
          })
        },
        {},
        { initialConfig: { v: 1 } },
      ),
    )
    host.register(
      makePlugin('builtin:inject-hung', (ctx) => {
        ctx.services.inject([depSvc], (subCtx) => {
          subCtx.effect(
            () => async () => {
              await hungInjectCleanup.promise
            },
            'inject-stuck-cleanup',
          )
        })
      }),
    )
    host.register<{ valid: boolean }>(
      makePlugin(
        'builtin:recover-ext',
        (ctx) => {
          const cfg = ctx.config.get()
          ctx.extensionPoints.contribute(ext, { valid: cfg.valid }, { key: 'item' })
        },
        { requires: [depSvc.id] },
        { initialConfig: { valid: false } },
      ),
    )

    await host.start()

    // 1. Failed apply recorded an extension rejection; recovering via updateConfig clears the stale rejection.
    expect(host.getStatus('builtin:recover-ext')?.state).toBe('failed')
    expect(
      host.extensionPoints.snapshot().rejected.some((r) => r.pluginId === 'builtin:recover-ext'),
    ).toBe(true)
    const recovered = await host.updateConfig('builtin:recover-ext', { valid: true })
    expect(recovered.status).toBe('applied_now')
    expect(host.getStatus('builtin:recover-ext')?.state).toBe('active')
    expect(
      host.extensionPoints.snapshot().rejected.some((r) => r.pluginId === 'builtin:recover-ext'),
    ).toBe(false)

    // 2. Concurrent updateConfig() + disable() resolves cleanly without null-fiber TypeError.
    const updatePromise = host.updateConfig('builtin:racy-updater', { v: 2 })
    await updateEntered.promise
    const disablePromise = host.disable('builtin:racy-updater')
    updateGate.resolve()
    const [updateRes, disabledSnap] = await Promise.all([updatePromise, disablePromise])
    expect(updateRes.status).toBe('superseded')
    expect(disabledSnap.state).toBe('disabled')

    // 3. Hung cleanup inside ctx.services.inject() surfaces in teardown report & status snapshot.
    const injectSnap = await host.disable('builtin:inject-hung')
    expect(injectSnap.cleanupTimedOut).toBe(true)
    expect(injectSnap.residualTasks).toContain('inject-stuck-cleanup')
    expect(
      host
        .getLastTeardownReport('builtin:inject-hung')
        ?.errors.some((e) => e.includes('inject-stuck-cleanup')),
    ).toBe(true)

    hungInjectCleanup.resolve()
    await host.shutdown()
  })

  it('rejects updateConfig on invalid manifests, blocks disabling upstream of critical plugins, handles async effect rejections, and ref-counts duplicate scope names', async () => {
    const baseSvc = defineServiceToken<string>('demo:crit-upstream')
    let scopeHandles: Array<{ dispose: () => Promise<void> }> = []
    let unhandledTriggered = false
    const onUnhandled = () => {
      unhandledTriggered = true
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const host = createHost()
      host.register({
        manifest: {
          id: 'com.acme.invalid-cfg',
          version: '1.0.0',
          apiVersion: 1 as unknown as typeof PLUGIN_API_VERSION,
          trustTier: 'local',
          displayName: 'Invalid v1',
        },
        apply: () => undefined,
      })
      host.register(
        makePlugin(
          'builtin:upstream-svc',
          (ctx) => {
            ctx.services.provide(baseSvc, 'ok')
          },
          { providesServices: [baseSvc.id] },
        ),
      )
      host.register(
        makePlugin('builtin:crit-consumer', () => undefined, {
          requires: [baseSvc.id],
          critical: true,
        }),
      )
      host.register(
        makePlugin('builtin:async-effect-and-scopes', async (ctx) => {
          ctx.effect(async () => {
            await delay(5)
            throw new Error('async-init-boom')
          }, 'failing-async-effect')
          const s1 = await ctx.createScope('bubble')
          const s2 = await ctx.createScope('bubble')
          scopeHandles = [s1, s2]
        }),
      )

      await host.start()
      await delay(20)

      // 1. updateConfig on an invalid-manifest plugin must throw invalid_manifest (not bump configRevision).
      await expect(host.updateConfig('com.acme.invalid-cfg', { x: 1 })).rejects.toThrow(
        /apiVersion/i,
      )
      expect(host.getStatus('com.acme.invalid-cfg')?.configRevision).toBe(0)

      // 2. Disabling an upstream provider required by a critical plugin must fail with critical_plugin_protected.
      await expect(host.disable('builtin:upstream-svc')).rejects.toThrow(/critical/i)
      expect(host.getStatus('builtin:upstream-svc')?.state).toBe('active')
      expect(host.getStatus('builtin:crit-consumer')?.state).toBe('active')

      // 3. Duplicate scope names stay listed until every instance is disposed.
      expect(host.getStatus('builtin:async-effect-and-scopes')?.activeScopes).toEqual(['bubble'])
      await scopeHandles[0]!.dispose()
      expect(host.getStatus('builtin:async-effect-and-scopes')?.activeScopes).toEqual(['bubble'])
      await scopeHandles[1]!.dispose()
      expect(host.getStatus('builtin:async-effect-and-scopes')?.activeScopes).toEqual([])

      // 4. Async ctx.effect() rejection did NOT escape as an unhandledRejection and is recorded in teardown report.
      await host.disable('builtin:async-effect-and-scopes')
      expect(unhandledTriggered).toBe(false)
      expect(
        host
          .getLastTeardownReport('builtin:async-effect-and-scopes')
          ?.errors.some((e) => e.includes('failing-async-effect') && e.includes('async-init-boom')),
      ).toBe(true)

      await host.shutdown()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
