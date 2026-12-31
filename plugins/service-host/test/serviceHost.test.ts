import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { withLocale } from '@coworker/i18n'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommunicationTokenRegistry } from '@coworker/core'
import { ServiceAuthenticator } from '../src/auth.js'
import { serveStatic } from '../src/staticServer.js'
import { HostedServiceStore, validateSlug } from '../src/store.js'
import { ServiceSupervisor } from '../src/supervisor.js'
import type { HostedServiceSpec } from '../src/types.js'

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
