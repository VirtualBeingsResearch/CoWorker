import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { withLocale } from '@coworker/i18n'
import { trServiceHost as tr } from '../src/i18n.js'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommunicationTokenRegistry, ToolRegistry, type Tool } from '@coworker/core'
import { ServiceAuthenticator } from '../src/auth.js'
import { HOSTED_SERVICE_TOOL_NAME, toolBundle } from '../src/plugin.js'
import { ServiceConnections } from '../src/proxy.js'
import { serveStatic } from '../src/staticServer.js'
import { HostedServiceStore, validateSlug } from '../src/store.js'
import { ServiceSupervisor } from '../src/supervisor.js'
import type { HostedServiceSpec, ServiceHostConfig } from '../src/types.js'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-service-host-'))
  tempDirs.push(dir)
  return dir
}

function staticSpec(rootDir: string): HostedServiceSpec {
  const now = new Date().toISOString()
  return {
    slug: 'demo',
    name: 'Demo',
    mode: 'static',
    access: 'authenticated',
    enabled: true,
    stripPrefix: true,
    createdAt: now,
    updatedAt: now,
    staticConfig: { rootDir, spaFallback: true },
  }
}

describe('service-host store and static server', () => {
  it('validates reserved slugs and persists service records atomically', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'plugin', 'services.json')
    const store = await HostedServiceStore.open(file)
    expect(() => validateSlug('../bad')).toThrow()
    expect(() => validateSlug('admin')).toThrow()
    const written = await store.put({
      slug: 'demo',
      name: 'Demo',
      mode: 'external',
      access: 'authenticated',
      enabled: true,
      stripPrefix: true,
      externalConfig: { targetUrl: 'http://127.0.0.1:3000/' },
    })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1)
    expect((await HostedServiceStore.open(file)).get('demo')).toEqual(written)
    expect(await store.delete('demo')).toBe(true)
    expect(await HostedServiceStore.open(file).then((reopened) => reopened.list())).toEqual([])
  })

  it('serves files inside the configured root and blocks path traversal', async () => {
    const dir = tempDir()
    const root = path.join(dir, 'site')
    mkdirSync(root)
    writeFileSync(path.join(root, 'index.html'), '<h1>site</h1>')
    writeFileSync(path.join(dir, 'secret.txt'), 'private')
    const spec = staticSpec(root)

    const index = await serveStatic(spec, '/', '', 'GET', [root])
    expect(index.status).toBe(200)
    expect(await index.text()).toBe('<h1>site</h1>')
    const traversal = await serveStatic(spec, '/%2e%2e/secret.txt', '', 'GET', [root])
    expect(traversal.status).toBe(404)
    const head = await serveStatic(spec, '/', '', 'HEAD', [root])
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
  })
})

describe('service-host authentication', () => {
  it('issues a scoped, signed HttpOnly session after verifying the communication token', async () => {
    const tokens = new CommunicationTokenRegistry({ primaryToken: 'communication-secret' })
    const auth = new ServiceAuthenticator(tokens, () => 'admin-secret')
    const spec = staticSpec('C:/site')
    expect(auth.authorized(new Request('https://demo.localhost/'), spec)).toBe(false)
    expect(
      auth.ownsAuthorization(
        new Request('https://demo.localhost/', {
          headers: { authorization: 'Bearer communication-secret' },
        }),
      ),
    ).toBe(true)
    expect(
      auth.ownsAuthorization(
        new Request('https://demo.localhost/', {
          headers: { authorization: 'Bearer application-token' },
        }),
      ),
    ).toBe(false)
    const login = await auth.login(
      new Request('https://demo.localhost/__cw_auth', {
        method: 'POST',
        body: new URLSearchParams({ token: 'communication-secret' }),
      }),
      spec,
      '/',
    )
    expect(login.status).toBe(303)
    const cookie = login.headers.get('set-cookie')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).not.toContain('communication-secret')
    const session = new Request('https://demo.localhost/', {
      headers: { cookie: cookie!.split(';')[0]! },
    })
    expect(auth.authorized(session, spec)).toBe(true)
    expect(
      auth.authorized(new Request('https://attacker.example/'), { ...spec, access: 'local_only' }),
    ).toBe(false)
    expect(
      auth.authorized(
        new Request('http://demo.localhost/', { headers: { 'x-forwarded-for': '203.0.113.2' } }),
        { ...spec, access: 'local_only' },
      ),
    ).toBe(false)
    expect(
      auth.authorized(
        new Request('http://demo.localhost/'),
        { ...spec, access: 'local_only' },
        '203.0.113.2',
      ),
    ).toBe(false)
    expect(
      auth.authorized(
        new Request('http://demo.localhost/'),
        { ...spec, access: 'local_only' },
        '127.0.0.1',
      ),
    ).toBe(true)
  })
})

describe('hosted_service tool', () => {
  const quote = (value: string) => `"${value.replaceAll('"', '\\"')}"`
  const parameterNames = [
    'action',
    'slug',
    'name',
    'mode',
    'access',
    'ttl_seconds',
    'strip_prefix',
    'root_dir',
    'spa_fallback',
    'command',
    'cwd',
    'env',
    'health_path',
    'restart_policy',
    'auto_start',
    'startup_timeout_ms',
    'preferred_port',
    'target_url',
    'status',
    'tail',
    'stream',
  ]
  const CJK = /[\u3400-\u9fff]/u

  async function openHostedTool(overrides: Partial<ServiceHostConfig> = {}) {
    const root = tempDir()
    const sites = path.join(root, 'sites')
    mkdirSync(sites, { recursive: true })
    const store = await HostedServiceStore.open(path.join(root, 'plugin', 'services.json'))
    const supervisor = new ServiceSupervisor({ start: 30600, end: 30700 }, [root, sites])
    const connections = new ServiceConnections()
    const config: ServiceHostConfig = {
      allowedUpstreamHosts: ['example.invalid'],
      ...overrides,
    }
    const bundle = toolBundle(
      store,
      supervisor,
      () => config,
      [root, sites],
      18080,
      (slug) => [`http://${slug}.localhost:18080/`],
      connections,
    )
    const tool = bundle.tools.find((item) => item.definition.name === HOSTED_SERVICE_TOOL_NAME)
    if (!tool) throw new Error('hosted_service tool not exposed')
    return {
      root,
      sites,
      store,
      supervisor,
      tool,
      async dispose() {
        connections.close()
        await supervisor.dispose()
      },
    }
  }

  async function callTool(tool: Tool, args: Record<string, unknown>): Promise<string> {
    const result = await tool.execute(args, {})
    return typeof result === 'string' ? result : result.content
  }

  it('exposes a single hosted_service tool with action routing and 21 parameters', async () => {
    const { tool, dispose } = await openHostedTool()
    try {
      expect(tool.definition.name).toBe(HOSTED_SERVICE_TOOL_NAME)
      const properties = tool.definition.parameters['properties'] as Record<string, unknown>
      expect(Object.keys(properties).sort()).toEqual([...parameterNames].sort())
      expect(tool.definition.parameters['required']).toEqual(['action'])
    } finally {
      await dispose()
    }
  })

  it('deploys static and external services and filters them with list', async () => {
    const { root, store, tool, dispose } = await openHostedTool()
    try {
      const site = path.join(root, 'site')
      mkdirSync(site)
      writeFileSync(path.join(site, 'index.html'), '<h1>docs</h1>')
      const deployed = JSON.parse(
        await callTool(tool, {
          action: 'deploy',
          slug: 'docs',
          name: 'Docs',
          mode: 'static',
          rootDir: 'site',
          spaFallback: false,
        }),
      ) as {
        status: string
        urls: string[]
        spec: HostedServiceSpec
      }
      expect(deployed.status).toBe('running')
      expect(deployed.urls).toEqual(['http://docs.localhost:18080/'])
      expect(deployed.spec.staticConfig?.rootDir).toBe(realpathSync(site))
      expect(deployed.spec.staticConfig?.spaFallback).toBe(false)

      const external = JSON.parse(
        await callTool(tool, {
          action: 'deploy',
          slug: 'external-demo',
          name: 'External',
          mode: 'external',
          targetUrl: 'http://example.invalid:3000',
        }),
      ) as { status: string; spec: HostedServiceSpec }
      expect(external.status).toBe('running')
      expect(external.spec.mode).toBe('external')
      expect(external.spec.externalConfig?.targetUrl).toBe('http://example.invalid:3000/')
      expect(store.list()).toHaveLength(2)

      const slugs = (result: string) =>
        (JSON.parse(result) as Array<{ spec: HostedServiceSpec }>).map((item) => item.spec.slug)
      expect(slugs(await callTool(tool, { action: 'list' }))).toEqual(['docs', 'external-demo'])
      expect(slugs(await callTool(tool, { action: 'list', mode: 'external' }))).toEqual([
        'external-demo',
      ])
      expect(slugs(await callTool(tool, { action: 'list', mode: 'static' }))).toEqual(['docs'])
      expect(slugs(await callTool(tool, { action: 'list', status: 'running' }))).toEqual([
        'docs',
        'external-demo',
      ])
      expect(slugs(await callTool(tool, { action: 'list', status: 'stopped' }))).toEqual([])
    } finally {
      await dispose()
    }
  })

  it('rejects an unknown action', async () => {
    const { tool, dispose } = await openHostedTool()
    try {
      const expected = withLocale('en', () => tr('service_host.error.invalid_action'))
      await expect(withLocale('en', () => tool.execute({ action: 'explode' }, {}))).rejects.toThrow(
        expected,
      )
    } finally {
      await dispose()
    }
  })

  it('reports not_found when logs targets a missing slug', async () => {
    const { tool, dispose } = await openHostedTool()
    try {
      const expected = withLocale('en', () => tr('service_host.error.not_found'))
      await expect(
        withLocale('en', () => callTool(tool, { action: 'logs', slug: 'missing' })),
      ).rejects.toThrow(expected)
    } finally {
      await dispose()
    }
  })

  it('manages a managed service through logs, stop, start, restart, set_access, and delete', async () => {
    const { root, store, tool, dispose } = await openHostedTool()
    try {
      const cwd = path.join(root, 'services', 'worker')
      mkdirSync(cwd, { recursive: true })
      const script = path.join(cwd, 'server.mjs')
      writeFileSync(
        script,
        "import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1', () => { console.log('ready'); console.error('warn-line'); }); setInterval(() => {}, 10000);",
      )
      const deployed = JSON.parse(
        await callTool(tool, {
          action: 'deploy',
          slug: 'worker',
          name: 'Worker',
          mode: 'managed',
          command: `${quote(process.execPath)} ${quote(script)}`,
          cwd: 'services/worker',
          startup_timeout_ms: 5000,
        }),
      ) as { status: string; port: number | null }
      expect(deployed.status).toBe('running')
      expect(deployed.port).toBeGreaterThanOrEqual(30600)

      await vi.waitFor(
        async () => {
          const entries = JSON.parse(
            await callTool(tool, { action: 'logs', slug: 'worker', tail: 10 }),
          ) as Array<{ stream: string; line: string }>
          expect(entries.some((entry) => entry.line.includes('ready'))).toBe(true)
          expect(entries.some((entry) => entry.line.includes('warn-line'))).toBe(true)
        },
        { timeout: 5000, interval: 100 },
      )
      const stdout = JSON.parse(
        await callTool(tool, { action: 'logs', slug: 'worker', tail: 10, stream: 'stdout' }),
      ) as Array<{ stream: string; line: string }>
      expect(stdout.length).toBeGreaterThan(0)
      expect(stdout.every((entry) => entry.stream === 'stdout')).toBe(true)
      const stderr = JSON.parse(
        await callTool(tool, { action: 'logs', slug: 'worker', tail: 10, stream: 'stderr' }),
      ) as Array<{ stream: string; line: string }>
      expect(stderr.some((entry) => entry.line.includes('warn-line'))).toBe(true)
      expect(
        JSON.parse(await callTool(tool, { action: 'logs', slug: 'worker', tail: 1 })),
      ).toHaveLength(1)

      const stopped = JSON.parse(await callTool(tool, { action: 'stop', slug: 'worker' })) as {
        status: string
        spec: { enabled: boolean }
      }
      expect(stopped.status).toBe('stopped')
      expect(stopped.spec.enabled).toBe(false)

      const started = JSON.parse(await callTool(tool, { action: 'start', slug: 'worker' })) as {
        status: string
        spec: { enabled: boolean }
      }
      expect(started.status).toBe('running')
      expect(started.spec.enabled).toBe(true)

      const restarted = JSON.parse(await callTool(tool, { action: 'restart', slug: 'worker' })) as {
        status: string
      }
      expect(restarted.status).toBe('running')

      const access = JSON.parse(
        await callTool(tool, { action: 'set_access', slug: 'worker', access: 'admin' }),
      ) as { spec: { access: string } }
      expect(access.spec.access).toBe('admin')

      const deleted = JSON.parse(await callTool(tool, { action: 'delete', slug: 'worker' })) as {
        deleted: boolean
        slug: string
      }
      expect(deleted).toEqual({ deleted: true, slug: 'worker' })
      expect(store.get('worker')).toBeNull()
    } finally {
      await dispose()
    }
  }, 20_000)

  it('keeps read-only list and logs off the store write lock while write ops wait', async () => {
    const { tool, store, dispose } = await openHostedTool()
    try {
      await callTool(tool, {
        action: 'deploy',
        slug: 'static-demo',
        name: 'Static',
        mode: 'static',
        root_dir: '.',
      })
      const listBlocked = new Promise<string>((_, reject) => {
        setTimeout(() => reject(new Error('list blocked on write lock')), 1000)
      })
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let acquired!: () => void
      const lockAcquired = new Promise<void>((resolve) => {
        acquired = resolve
      })
      const holding = store.exclusive(async () => {
        acquired()
        await gate
      })
      await lockAcquired
      try {
        const listResult = await Promise.race([callTool(tool, { action: 'list' }), listBlocked])
        expect(JSON.parse(listResult)).toHaveLength(1)
        const logsResult = await callTool(tool, { action: 'logs', slug: 'static-demo' })
        expect(JSON.parse(logsResult)).toEqual([])
        let writeSettled = false
        const write = callTool(tool, {
          action: 'set_access',
          slug: 'static-demo',
          access: 'admin',
        }).then(() => {
          writeSettled = true
        })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(writeSettled).toBe(false)
        release()
        await holding
        await write
        expect(store.get('static-demo')?.access).toBe('admin')
      } finally {
        release()
      }
    } finally {
      await dispose()
    }
  })

  it('localizes the tool and all 21 parameter descriptions for zh-CN and en', async () => {
    const { tool, dispose } = await openHostedTool()
    try {
      const registry = new ToolRegistry()
      registry.register(tool)
      const definition = (locale: 'zh-CN' | 'en') =>
        withLocale(locale, () =>
          registry.definitions().find((item) => item.name === HOSTED_SERVICE_TOOL_NAME),
        )!
      const zh = definition('zh-CN')
      const en = definition('en')
      expect(zh.description).toBe(
        withLocale('zh-CN', () => tr('tool_schema.description.hosted_service')),
      )
      expect(en.description).toBe(
        withLocale('en', () => tr('tool_schema.description.hosted_service')),
      )
      expect(zh.description).not.toBe('tool_schema.description.hosted_service')
      expect(en.description).not.toBe('tool_schema.description.hosted_service')
      expect(zh.description).toMatch(CJK)
      expect(en.description).not.toMatch(CJK)

      const zhProps = zh.parameters['properties'] as Record<string, { description?: string }>
      const enProps = en.parameters['properties'] as Record<string, { description?: string }>
      expect(Object.keys(zhProps).sort()).toEqual([...parameterNames].sort())
      for (const name of parameterNames) {
        const key = `tool_schema.parameter.hosted_service.${name}`
        const zhDescription = withLocale('zh-CN', () => tr(key))
        const enDescription = withLocale('en', () => tr(key))
        expect(zhDescription, key).not.toBe(key)
        expect(enDescription, key).not.toBe(key)
        expect(zhProps[name]?.description, key).toBe(zhDescription)
        expect(enProps[name]?.description, key).toBe(enDescription)
        expect(enProps[name]?.description, key).not.toMatch(CJK)
      }
    } finally {
      await dispose()
    }
  })
})

describe('managed service supervision', () => {
  it('starts a process on a loopback port, captures logs, and stops it', async () => {
    const dir = tempDir()
    const script = path.join(dir, 'server.mjs')
    writeFileSync(
      script,
      "import net from 'node:net'; const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready', process.env.COWORKER_TEST_PRIVATE ?? 'isolated', process.env.EXPLICIT_VALUE ?? 'missing')); setInterval(() => {}, 10000);",
    )
    const quote = (value: string) => `"${value.replaceAll('"', '\\"')}"`
    const supervisor = new ServiceSupervisor({ start: 30200, end: 30300 }, [dir])
    const now = new Date().toISOString()
    const spec: HostedServiceSpec = {
      slug: 'managed-demo',
      name: 'Managed demo',
      mode: 'managed',
      access: 'authenticated',
      enabled: true,
      stripPrefix: true,
      createdAt: now,
      updatedAt: now,
      managedConfig: {
        command: `${quote(process.execPath)} ${quote(script)}`,
        cwd: dir,
        startupTimeoutMs: 5000,
      },
    }
    const oldSecret = process.env['COWORKER_TEST_PRIVATE']
    process.env['COWORKER_TEST_PRIVATE'] = 'parent-secret'
    try {
      const [started, duplicate] = await Promise.all([
        supervisor.start(spec),
        supervisor.start(spec),
      ])
      expect(duplicate.pid).toBe(started.pid)
      expect(duplicate.port).toBe(started.port)
      expect(started.status).toBe('running')
      expect(started.port).toBeGreaterThanOrEqual(30200)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(
        supervisor.logs(spec.slug).some((entry) => entry.line.includes('ready isolated')),
      ).toBe(true)
      expect(JSON.stringify(supervisor.logs(spec.slug))).not.toContain('parent-secret')
    } finally {
      if (oldSecret === undefined) delete process.env['COWORKER_TEST_PRIVATE']
      else process.env['COWORKER_TEST_PRIVATE'] = oldSecret
      await supervisor.stop(spec.slug)
    }
    expect(supervisor.snapshot(spec).status).toBe('stopped')
    await supervisor.dispose()
    await expect(supervisor.start(spec)).rejects.toThrow()
  }, 15_000)
})

describe('hosted service security boundaries', () => {
  it('rejects a junction or symlink that points outside the static root', async () => {
    const dir = tempDir()
    const root = path.join(dir, 'site')
    const outside = path.join(dir, 'outside')
    mkdirSync(root)
    mkdirSync(outside)
    writeFileSync(path.join(outside, 'index.html'), 'private')
    symlinkSync(
      outside,
      path.join(root, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    expect(
      (await serveStatic(staticSpec(root), '/escape/', '/apps/demo', 'GET', [root])).status,
    ).toBe(404)
  })
  it.each(['en', 'zh-CN'] as const)('renders a localized login page in %s', async (locale) => {
    const auth = new ServiceAuthenticator(
      new CommunicationTokenRegistry({ primaryToken: 'test-token' }),
      () => 'admin-token',
    )
    const response = await withLocale(locale, () =>
      auth.login(new Request('https://demo.example.test/__cw_auth'), staticSpec('unused'), '/'),
    )
    expect(await response.text()).toContain(locale === 'en' ? 'Access token' : '访问令牌')
  })
  it('serializes read-modify-write operations and enforces scoped auth sessions', async () => {
    const store = await HostedServiceStore.open(path.join(tempDir(), 'services.json'))
    const operations: string[] = []
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        store.exclusive(async () => {
          operations.push(`start-${index}`)
          await new Promise((resolve) => setTimeout(resolve, 5))
          operations.push(`end-${index}`)
        }),
      ),
    )
    expect(operations).toEqual(
      Array.from({ length: 5 }, (_, index) => [`start-${index}`, `end-${index}`]).flat(),
    )
    const auth = new ServiceAuthenticator(
      new CommunicationTokenRegistry({ primaryToken: 'test-token' }),
      () => 'admin-token',
    )
    const spec = staticSpec('unused')
    const response = await auth.login(
      new Request('https://demo.example.test/__cw_auth', {
        method: 'POST',
        body: new URLSearchParams({ token: 'test-token' }),
      }),
      spec,
      '/',
    )
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    const request = new Request('https://other.example.test/', { headers: { cookie } })
    expect(auth.authorized(request, { ...spec, slug: 'other' })).toBe(false)
    expect(auth.authorized(request, { ...spec, access: 'admin' })).toBe(false)
  })
})

describe('managed process recovery', () => {
  it('restarts a crashed service and stops future restarts when stopped', async () => {
    const dir = tempDir()
    const script = path.join(dir, 'restart.mjs')
    writeFileSync(
      script,
      "import net from 'node:net'; import fs from 'node:fs'; const file = 'started'; const first = !fs.existsSync(file); fs.writeFileSync(file, '1'); const server = net.createServer(); server.listen(Number(process.env.PORT), '127.0.0.1', () => { if (first) setTimeout(() => process.exit(1), 500); });",
    )
    const supervisor = new ServiceSupervisor({ start: 30400, end: 30500 }, [dir])
    const spec: HostedServiceSpec = {
      ...staticSpec(dir),
      mode: 'managed',
      managedConfig: {
        cwd: dir,
        command: `"${process.execPath}" "${script}"`,
        startupTimeoutMs: 5000,
      },
    }
    try {
      await supervisor.start(spec)
      await vi.waitFor(
        () => {
          expect(supervisor.snapshot(spec).restartCount).toBe(1)
          expect(supervisor.snapshot(spec).status).toBe('running')
        },
        { timeout: 7000, interval: 100 },
      )
      await supervisor.stop(spec.slug)
      expect(supervisor.snapshot(spec).status).toBe('stopped')
    } finally {
      await supervisor.stopAll()
    }
  }, 15_000)
  it('reclaims the child process tree when the owner IPC channel disconnects', async () => {
    const dir = tempDir()
    const script = path.join(dir, 'child.mjs')
    const pidFile = path.join(dir, 'pid')
    writeFileSync(
      script,
      "import fs from 'node:fs'; fs.writeFileSync('pid', String(process.pid)); setInterval(() => {}, 10000);",
    )
    const launcher = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../dist/managedLauncher.js', import.meta.url)),
        `"${process.execPath}" "${script}"`,
      ],
      {
        cwd: dir,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      },
    )
    let pid: number | undefined
    const alive = () => {
      try {
        process.kill(pid!, 0)
        return true
      } catch {
        return false
      }
    }
    try {
      await vi.waitFor(
        () => {
          pid = Number(readFileSync(pidFile, 'utf8'))
          expect(pid).toBeGreaterThan(0)
        },
        { timeout: 5000 },
      )
      const exited = new Promise((resolve) => launcher.once('exit', resolve))
      launcher.disconnect()
      await exited
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 5000 })
    } finally {
      if (launcher.connected) launcher.disconnect()
      if (pid && alive()) process.kill(pid, 'SIGKILL')
    }
  }, 15_000)
})
