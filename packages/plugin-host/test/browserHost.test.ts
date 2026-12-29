import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import {
  PLUGIN_API_VERSION,
  PluginHostError,
  type CoworkerPlugin,
  type PluginLogger,
} from '@coworker/plugin-sdk'
import { CoworkerPluginHost as BrowserPluginHost } from '../src/browser.js'
import { CoworkerPluginHost as NodePluginHost } from '../src/node.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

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

function makePlugin(id: string, target: CoworkerPlugin['manifest']['target']): CoworkerPlugin {
  return {
    manifest: {
      id,
      version: '1.0.0',
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'local',
      displayName: id,
      ...(target === undefined ? {} : { target }),
    },
    apply() {
      return () => undefined
    },
  }
}

describe('@coworker/plugin-host/browser isomorphic bundle', () => {
  it('bundles for platform browser with zero node builtins and a healthy size', async () => {
    // Bundling resolves every transitive import (cordis, plugin-sdk) with
    // browser conditions; a single unresolvable `node:*` import anywhere in
    // the graph fails this build under `platform: 'browser'`.
    const result = await build({
      entryPoints: [path.resolve(__dirname, '../src/browser.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      write: false,
      metafile: true,
      logLevel: 'silent',
      alias: {
        '@coworker/plugin-sdk': path.resolve(__dirname, '../../plugin-sdk/src/index.ts'),
      },
    })
    const js = result.outputFiles
      .filter((file) => file.path.endsWith('.js'))
      .map((file) => file.text)
      .join('\n')
    expect(js).not.toMatch(/(?:from|import)\s*["']node:[^"']+["']/)
    expect(js).not.toMatch(/\brequire\(/)
    const totalBytes = result.outputFiles.reduce((sum, file) => sum + file.contents.byteLength, 0)
    expect(totalBytes).toBeGreaterThan(0)
    expect(totalBytes).toBeLessThan(1024 * 1024)
  })

  it('defaults to target browser and rejects node-only plugins before start', async () => {
    const host = new BrowserPluginHost({ logger: silentLogger() })
    host.register(makePlugin('local:node-only', 'node'))
    host.register(makePlugin('local:isomorphic', 'isomorphic'))
    host.register(makePlugin('local:browser-only', 'browser'))
    await host.start()

    const rejected = host.getStatus('local:node-only')
    expect(rejected?.state).toBe('rejected')
    expect(rejected?.enabled).toBe(false)
    expect(rejected?.error?.message).toContain('incompatible with host target "browser"')

    expect(host.getStatus('local:isomorphic')?.state).toBe('active')
    expect(host.getStatus('local:browser-only')?.state).toBe('active')
    await host.shutdown()
  })

  it('rejects invalid target declarations as manifest issues', async () => {
    const host = new BrowserPluginHost({ logger: silentLogger() })
    host.register(makePlugin('local:bad-target', 'server' as never))
    await host.start()
    const status = host.getStatus('local:bad-target')
    expect(status?.state).toBe('rejected')
    expect(status?.error?.message).toContain('manifest.target must be')
    await host.shutdown()
  })

  it('rejects browser-only plugins on a node host and mismatched sub-plugins at mount time', async () => {
    const child = makePlugin('local:sub-child-browser', 'browser')
    const parent: CoworkerPlugin = {
      ...makePlugin('local:sub-parent', undefined),
      // A rejected sub-plugin mount rejects apply(), failing only this parent
      // fiber while the rest of the host keeps running.
      apply: (ctx) => ctx.plugins.mount(child).then(() => () => undefined),
    }
    const nodeHost = new NodePluginHost({ logger: silentLogger() })
    nodeHost.register(makePlugin('local:browser-only', 'browser'))
    nodeHost.register(parent)
    await nodeHost.start()

    const rejected = nodeHost.getStatus('local:browser-only')
    expect(rejected?.state).toBe('rejected')
    expect(rejected?.error?.message).toContain('incompatible with host target "node"')

    const parentStatus = nodeHost.getStatus('local:sub-parent')
    expect(parentStatus?.state).toBe('failed')
    expect(parentStatus?.error?.message).toContain('Incompatible sub-plugin target')
    await nodeHost.shutdown()
  })

  it('supports zero-argument construction, blocks lifecycle mutations on target-rejected plugins, throws for critical target mismatches, and handles malformed manifests without TypeError', async () => {
    const defaultBrowserHost = new BrowserPluginHost()
    const defaultNodeHost = new NodePluginHost()
    await defaultBrowserHost.start()
    await defaultNodeHost.start()
    await defaultBrowserHost.shutdown()
    await defaultNodeHost.shutdown()

    const host = new BrowserPluginHost({ logger: silentLogger() })
    host.register(makePlugin('local:node-only', 'node'))

    // Critical plugins with an incompatible target fail fast at register() time.
    let criticalErr: unknown
    try {
      host.register({
        manifest: {
          id: 'builtin:critical-node-only',
          version: '1.0.0',
          apiVersion: PLUGIN_API_VERSION,
          trustTier: 'builtin',
          target: 'node',
          displayName: 'Critical Node Plugin',
          critical: true,
        },
        apply: () => undefined,
      })
    } catch (error) {
      criticalErr = error
    }
    expect(criticalErr).toBeInstanceOf(PluginHostError)
    expect((criticalErr as PluginHostError).code).toBe('target_mismatch')

    // Missing/non-object manifests record rejected status without throwing TypeError.
    host.register({ manifest: undefined as unknown as CoworkerPlugin['manifest'], apply: () => {} })
    await host.start()

    for (const op of [
      () => host.enable('local:node-only'),
      () => host.reload('local:node-only'),
      () => host.updateConfig('local:node-only', { flag: true }),
    ]) {
      let err: unknown
      try {
        await op()
      } catch (error) {
        err = error
      }
      expect(err).toBeInstanceOf(PluginHostError)
      expect((err as PluginHostError).code).toBe('target_mismatch')
    }

    const malformed = host.listStatuses().find((s) => s.id.startsWith('invalid:'))
    expect(malformed?.state).toBe('rejected')
    expect(malformed?.error?.message).toContain('Plugin manifest must be an object')
    await host.shutdown()
  })
})
