import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { trServiceHost as tr } from './i18n.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, connect } from 'node:net'
import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { HostedServiceSpec, HostedServiceSnapshot } from './types.js'

const SAFE_ENV = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'SystemRoot',
  'ComSpec',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'VIRTUAL_ENV',
  'PYTHONHOME',
  'PYTHONPATH',
  'APPDATA',
  'LOCALAPPDATA',
])
const MAX_LOG_LINES = 500
const MAX_LINE_LENGTH = 4096

type RunningChild = {
  child: ChildProcess
  port: number
  startedAt: string
  lines: Array<{ ts: string; stream: 'stdout' | 'stderr'; line: string }>
  status: HostedServiceSnapshot['status']
  error: string | null
  restartCount: number
}

function safeEnvironment(custom: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      [...SAFE_ENV].some((safe) => safe.toLowerCase() === key.toLowerCase()) &&
      value !== undefined
    )
      env[key] = value
  }
  for (const [key, value] of Object.entries(custom ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) || typeof value !== 'string') {
      throw new Error(tr('service_host.error.env_denied', { key }))
    }
    env[key] = value
  }
  return env
}

async function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

export class ServiceSupervisor {
  private disposed = false
  private readonly children = new Map<string, RunningChild>()
  private readonly portRange: { start: number; end: number }
  private readonly allowedRoots: readonly string[]
  private readonly reservations = new Set<number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly failures = new Map<string, number[]>()
  private readonly operations = new Map<string, Promise<HostedServiceSnapshot>>()
  private readonly stopped = new Set<string>()

  constructor(
    portRange: { start: number; end: number },
    allowedRoots: readonly string[] = [],
    private readonly publicUrl: (slug: string) => string = () => '',
  ) {
    this.portRange = portRange
    this.allowedRoots = allowedRoots
  }

  snapshot(spec: HostedServiceSpec): HostedServiceSnapshot {
    const running = this.children.get(spec.slug)
    return {
      spec,
      status: !spec.enabled
        ? 'stopped'
        : spec.mode !== 'managed'
          ? 'running'
          : (running?.status ?? 'stopped'),
      port: running?.status === 'running' || running?.status === 'starting' ? running.port : null,
      pid:
        running && (running.status === 'running' || running.status === 'starting')
          ? (running.child.pid ?? null)
          : null,
      restartCount: running?.restartCount ?? 0,
      startedAt: running?.startedAt ?? null,
      error: running?.error ?? null,
    }
  }

  logs(slug: string, tail = 100, stream: 'all' | 'stdout' | 'stderr' = 'all') {
    const running = this.children.get(slug)
    if (!running) return []
    return running.lines.filter((item) => stream === 'all' || item.stream === stream).slice(-tail)
  }

  async start(spec: HostedServiceSpec): Promise<HostedServiceSnapshot> {
    if (this.disposed) throw new Error(tr('service_host.error.startup_exit'))
    this.stopped.delete(spec.slug)
    const existing = this.operations.get(spec.slug)
    if (existing) return existing
    const timer = this.timers.get(spec.slug)
    if (timer) clearTimeout(timer)
    this.timers.delete(spec.slug)
    const operation = this.launch(spec)
    this.operations.set(spec.slug, operation)
    try {
      return await operation
    } finally {
      this.operations.delete(spec.slug)
    }
  }

  reconfigure(portRange: { start: number; end: number }): void {
    this.portRange.start = portRange.start
    this.portRange.end = portRange.end
  }

  private async launch(spec: HostedServiceSpec): Promise<HostedServiceSnapshot> {
    if (spec.mode !== 'managed' || !spec.managedConfig)
      throw new Error(tr('service_host.error.managed_only'))
    const previous = this.children.get(spec.slug)
    if (previous?.status === 'running') return this.snapshot(spec)
    const config = spec.managedConfig
    const cwd = await realpath(config.cwd)
    if (!serviceCwdIsAllowed(cwd, this.allowedRoots)) {
      throw new Error(tr('service_host.error.cwd_denied'))
    }
    const env = safeEnvironment(config.env)
    let port: number | undefined
    const first = config.preferredPort ?? this.portRange.start
    const last = config.preferredPort ?? this.portRange.end
    if (!Number.isInteger(first) || first < this.portRange.start || last > this.portRange.end) {
      throw new Error(tr('service_host.error.port_unavailable', { port: first }))
    }
    for (let candidate = first; candidate <= last; candidate += 1) {
      if (this.reservations.has(candidate)) continue
      this.reservations.add(candidate)
      if (await isPortAvailable(candidate)) {
        port = candidate
        break
      }
      this.reservations.delete(candidate)
    }
    if (port === undefined) throw new Error(tr('service_host.error.port_exhausted'))
    if (this.disposed || this.stopped.has(spec.slug)) {
      this.reservations.delete(port)
      throw new Error(tr('service_host.error.startup_exit'))
    }
    Object.assign(env, {
      PORT: String(port),
      HOST: '127.0.0.1',
      COWORKER_PUBLIC_URL: this.publicUrl(spec.slug),
      COWORKER_SERVICE_SLUG: spec.slug,
      COWORKER_BASE_PATH: `/apps/${spec.slug}`,
    })
    const compiledLauncher = fileURLToPath(new URL('./managedLauncher.js', import.meta.url))
    const launcher = existsSync(compiledLauncher)
      ? compiledLauncher
      : fileURLToPath(new URL('../dist/managedLauncher.js', import.meta.url))
    const child = spawn(process.execPath, [launcher, config.command], {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    const running: RunningChild = {
      child,
      port,
      startedAt: new Date().toISOString(),
      lines: previous?.lines ?? [],
      status: 'starting',
      error: null,
      restartCount: previous ? previous.restartCount + 1 : 0,
    }
    this.children.set(spec.slug, running)
    const pending = { stdout: '', stderr: '' }
    const append = (stream: 'stdout' | 'stderr', line: string) => {
      if (!line) return
      running.lines.push({
        ts: new Date().toISOString(),
        stream,
        line: line.slice(0, MAX_LINE_LENGTH),
      })
      if (running.lines.length > MAX_LOG_LINES)
        running.lines.splice(0, running.lines.length - MAX_LOG_LINES)
    }
    const capture = (stream: 'stdout' | 'stderr', text: string) => {
      const lines = (pending[stream] + text).split(/\r?\n/u)
      pending[stream] = lines.pop() ?? ''
      for (const line of lines) append(stream, line)
      if (pending[stream].length >= MAX_LINE_LENGTH) {
        append(stream, pending[stream])
        pending[stream] = ''
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (text: string) => capture('stdout', text))
    child.stderr?.on('data', (text: string) => capture('stderr', text))
    child.once('close', () => {
      append('stdout', pending.stdout)
      append('stderr', pending.stderr)
    })
    child.once('error', (error) => {
      running.status = 'failed'
      running.error = error.message
    })
    child.once('exit', (code, signal) => {
      this.reservations.delete(running.port)
      const wasRunning = running.status === 'running'
      if (running.status !== 'stopped') {
        running.status = 'failed'
        running.error ??= tr('service_host.error.process_exit', {
          code: String(code),
          signal: String(signal),
        })
      }
      if (
        wasRunning &&
        !this.stopped.has(spec.slug) &&
        config.restartPolicy !== 'never' &&
        (code !== 0 || config.restartPolicy === 'always')
      ) {
        this.scheduleRestart(spec)
      }
    })

    const deadline = Date.now() + Math.max(1000, config.startupTimeoutMs ?? 15_000)
    while (Date.now() < deadline) {
      if (this.stopped.has(spec.slug) || running.status === 'failed') {
        const error = running.error ?? tr('service_host.error.startup_exit')
        await this.stop(spec.slug, false, false)
        running.status = 'failed'
        throw new Error(error)
      }
      const ready = config.healthPath
        ? await fetch(`http://127.0.0.1:${port}${config.healthPath}`, {
            signal: AbortSignal.timeout(500),
          })
            .then(async (response) => {
              await response.body?.cancel()
              return response.ok
            })
            .catch(() => false)
        : await new Promise<boolean>((resolve) => {
            const socket = connect(port, '127.0.0.1')
            const done = (value: boolean) => {
              socket.destroy()
              resolve(value)
            }
            socket.setTimeout(200, () => done(false))
            socket.once('connect', () => done(true))
            socket.once('error', () => done(false))
          })
      if (ready && running.status === 'starting') {
        running.status = 'running'
        return this.snapshot(spec)
      }
      await sleep(100)
    }
    running.error = tr('service_host.error.startup_timeout')
    await this.stop(spec.slug, false, false)
    running.status = 'failed'
    running.error = tr('service_host.error.startup_timeout')
    throw new Error(running.error)
  }

  private scheduleRestart(spec: HostedServiceSpec): void {
    if (this.disposed || this.stopped.has(spec.slug)) return
    const recent = (this.failures.get(spec.slug) ?? []).filter((time) => time > Date.now() - 60_000)
    recent.push(Date.now())
    this.failures.set(spec.slug, recent)
    if (recent.length >= 5) return
    const timer = setTimeout(
      () => {
        this.timers.delete(spec.slug)
        if (!this.stopped.has(spec.slug))
          void this.start(spec).catch(() => this.scheduleRestart(spec))
      },
      Math.min(30_000, 1000 * 2 ** (recent.length - 1)),
    )
    timer.unref()
    this.timers.set(spec.slug, timer)
  }

  async stop(slug: string, waitForStart = true, markStopped = true): Promise<void> {
    if (markStopped) this.stopped.add(slug)
    const timer = this.timers.get(slug)
    if (timer) clearTimeout(timer)
    this.timers.delete(slug)
    if (waitForStart) await this.operations.get(slug)?.catch(() => {})
    const running = this.children.get(slug)
    if (!running) return
    running.status = 'stopped'
    const child = running.child
    this.reservations.delete(running.port)
    if (child.exitCode !== null || child.signalCode !== null) {
      return
    }
    try {
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
        await new Promise<void>((resolve) => {
          killer.once('exit', () => resolve())
          killer.once('error', () => resolve())
        })
      } else if (child.pid) {
        process.kill(-child.pid, 'SIGTERM')
        await Promise.race([
          new Promise<void>((resolve) => child.once('exit', () => resolve())),
          sleep(3000),
        ])
        if (child.exitCode === null) process.kill(-child.pid, 'SIGKILL')
      }
    } catch {
      child.kill('SIGKILL')
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.stopAll()
  }

  async stopAll(): Promise<void> {
    await Promise.all(
      [...new Set([...this.children.keys(), ...this.operations.keys()])].map((slug) =>
        this.stop(slug),
      ),
    )
  }
}

export function serviceCwdIsAllowed(cwd: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(cwd)
  return roots.some((root) => {
    const allowed = path.resolve(root)
    return resolved === allowed || resolved.startsWith(`${allowed}${path.sep}`)
  })
}
