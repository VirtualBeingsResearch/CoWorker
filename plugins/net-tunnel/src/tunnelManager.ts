import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { trTunnel as tr } from './i18n.js'
import { getLogger, type RuntimeConfig } from '@coworker/core'

const log = getLogger('core.tunnel')

export type TunnelMode = 'quick' | 'named'
export type TunnelPhase = 'stopped' | 'starting' | 'running' | 'failed'

export const QUICK_URL_PATTERN = /https:\/\/([a-z0-9][a-z0-9-]*)\.trycloudflare\.com/gi
export const QUICK_URL_BLOCKLIST = new Set([
  'api',
  'www',
  'dash',
  'docs',
  'developers',
  'blog',
  'status',
])
export const CONNECTED_LOG_PATTERN = /Registered tunnel connection|registered with protocol/i

const URL_TIMEOUT_MS = 30_000
const READY_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 10_000
const HEALTH_INTERVAL_MS = 60_000
const HEALTH_FAILURE_LIMIT = 2
const RESTART_BASE_MS = 5_000
const RESTART_MAX_MS = 60_000
const BINARY_PROBE_TIMEOUT_MS = 10_000
const TERMINATE_TIMEOUT_MS = 5_000
const LOG_TAIL_LINES = 40

export function quickTunnelUrl(text: string): string | null {
  QUICK_URL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = QUICK_URL_PATTERN.exec(text)) !== null) {
    const label = match[1]!.toLowerCase()
    if (QUICK_URL_BLOCKLIST.has(label)) continue
    return `https://${label}.trycloudflare.com`
  }
  return null
}

export class TunnelError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TunnelError'
  }
}

export interface TunnelTarget {
  mode: TunnelMode
  public_url: string
  token: string
  allowed_emails: string[]
}

export interface TunnelProcessHandle {
  readonly pid?: number
  onStderrLine(cb: (line: string) => void): void
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void
  kill(signal?: NodeJS.Signals): void
}

export interface TunnelManagerOptions {
  config: RuntimeConfig
  port?: number
  recordPath?: string
  /** Legacy record paths cleared alongside `recordPath` during cleanup/recovery. */
  readonly legacyRecordPaths?: readonly string[]
  whichImpl?: (bin: string) => string | null
  probeBinaryImpl?: (binPath: string) => Promise<string | null>
  spawnImpl?: (
    binPath: string,
    args: string[],
    env: Record<string, string | undefined>,
  ) => TunnelProcessHandle
  probeUrlImpl?: (url: string) => Promise<{ reachable: boolean; status: number; latencyMs: number }>
  healthIntervalMs?: number
  urlTimeoutMs?: number
  readyTimeoutMs?: number
}

function defaultWhich(bin: string): string | null {
  const cmd = process.platform === 'win32' ? 'where' : 'which'
  const res = spawnSync(cmd, [bin], { encoding: 'utf8', windowsHide: true })
  if (res.status !== 0 || !res.stdout) return null
  const first = res.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
  return first || null
}

async function defaultProbeBinaryVersion(binPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(binPath, ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      resolve(null)
      return
    }
    const chunks: Buffer[] = []
    let settled = false
    const done = (val: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(val)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      done(null)
    }, BINARY_PROBE_TIMEOUT_MS)
    timer.unref?.()
    child.stdout?.on('data', (d: Buffer) => chunks.push(d))
    child.stderr?.on('data', (d: Buffer) => chunks.push(d))
    child.on('error', () => done(null))
    child.on('close', (code) => {
      if (code !== 0) {
        done(null)
        return
      }
      const text = Buffer.concat(chunks).toString('utf8').trim()
      const firstLine = text.split(/\r?\n/)[0]?.trim()
      done(firstLine || 'unknown')
    })
  })
}

function defaultSpawnProcess(
  binPath: string,
  args: string[],
  env: Record<string, string | undefined>,
): TunnelProcessHandle {
  const child = spawn(binPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: env as NodeJS.ProcessEnv,
    windowsHide: true,
  })
  const lineListeners: Array<(line: string) => void> = []
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  let remainder = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    remainder += chunk.toString('utf8')
    const lines = remainder.split(/\r?\n/)
    remainder = lines.pop() ?? ''
    for (const line of lines) {
      for (const cb of lineListeners) cb(line)
    }
  })
  child.stderr?.on('end', () => {
    if (remainder) {
      const tail = remainder
      remainder = ''
      for (const cb of lineListeners) cb(tail)
    }
  })
  child.on('exit', (code, signal) => {
    for (const cb of exitListeners) cb(code, signal)
  })
  child.on('error', () => {
    for (const cb of exitListeners) cb(1, null)
  })
  return {
    get pid() {
      return child.pid
    },
    onStderrLine(cb) {
      lineListeners.push(cb)
    },
    onExit(cb) {
      exitListeners.push(cb)
    },
    kill(signal) {
      try {
        child.kill(signal)
      } catch {
        // ignore
      }
    },
  }
}

async function defaultProbeUrl(
  url: string,
): Promise<{ reachable: boolean; status: number; latencyMs: number }> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), PROBE_TIMEOUT_MS)
  timer.unref?.()
  try {
    const res = await fetch(url, { redirect: 'manual', signal: controller.signal })
    return {
      reachable: res.status < 500,
      status: res.status,
      latencyMs: Math.max(0, Date.now() - started),
    }
  } catch {
    return {
      reachable: false,
      status: 0,
      latencyMs: Math.max(0, Date.now() - started),
    }
  } finally {
    clearTimeout(timer)
  }
}

export class TunnelManager {
  private readonly config: RuntimeConfig
  private readonly port: number
  private readonly recordPath: string
  private readonly legacyRecordPaths: readonly string[]
  private readonly whichImpl: (bin: string) => string | null
  private readonly probeBinaryImpl: (binPath: string) => Promise<string | null>
  private readonly spawnImpl: (
    binPath: string,
    args: string[],
    env: Record<string, string | undefined>,
  ) => TunnelProcessHandle
  private readonly probeUrlImpl: (
    url: string,
  ) => Promise<{ reachable: boolean; status: number; latencyMs: number }>
  private readonly healthIntervalMs: number
  private readonly urlTimeoutMs: number
  private readonly readyTimeoutMs: number

  private _phase: TunnelPhase = 'stopped'
  private _url = ''
  private _error = ''
  private _startedAt = ''
  private _binary: { found: boolean; path: string; version: string } = {
    found: false,
    path: '',
    version: '',
  }
  private _binaryChecked = false
  private _health: { last_probe_at: string; failures: number; latency_ms: number } = {
    last_probe_at: '',
    failures: 0,
    latency_ms: 0,
  }
  private _target: TunnelTarget | null = null
  private _process: TunnelProcessHandle | null = null
  private _generation = 0
  private _stopping = false
  private _attempts = 0
  private _logTail: string[] = []
  private _mintedUrl = ''
  private _connected = false
  private _urlWaiters: Array<(url: string) => void> = []
  private _connectedWaiters: Array<() => void> = []
  private _healthTimer: NodeJS.Timeout | null = null
  private _restartTimer: NodeJS.Timeout | null = null

  constructor(options: TunnelManagerOptions) {
    this.config = options.config
    this.port = options.port || options.config.api.port
    this.recordPath =
      options.recordPath ?? path.join(options.config.dataDir, 'run', 'cloudflared-child.json')
    this.legacyRecordPaths = options.legacyRecordPaths ?? []
    this.whichImpl = options.whichImpl ?? defaultWhich
    this.probeBinaryImpl = options.probeBinaryImpl ?? defaultProbeBinaryVersion
    this.spawnImpl = options.spawnImpl ?? defaultSpawnProcess
    this.probeUrlImpl = options.probeUrlImpl ?? defaultProbeUrl
    this.healthIntervalMs = options.healthIntervalMs ?? HEALTH_INTERVAL_MS
    this.urlTimeoutMs = options.urlTimeoutMs ?? URL_TIMEOUT_MS
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS
  }

  get phase(): TunnelPhase {
    return this._phase
  }

  get url(): string {
    return this._url
  }

  snapshot(): Record<string, unknown> {
    const target = this._target
    const settings = this.config.tunnel
    const mode = target ? target.mode : settings.mode
    const publicUrl = target ? target.public_url : settings.publicUrl
    const tokenConfigured = Boolean((target ? target.token : settings.token).trim())
    return {
      mode,
      configured: mode !== 'off',
      phase: this._phase,
      url: this._url,
      public_url: publicUrl,
      token_configured: tokenConfigured,
      quick_allowed_emails: [...settings.quickAllowedEmails],
      protocol: settings.protocol,
      error: this._error,
      started_at: this._startedAt,
      attempts: this._attempts,
      binary: {
        found: this._binary.found,
        checked: this._binaryChecked,
        path: this._binary.path,
        version: this._binary.version,
      },
      config: {
        mode,
        public_url: publicUrl,
        protocol: settings.protocol,
        binary: settings.binary,
        token_configured: tokenConfigured,
        quick_allowed_emails: [...settings.quickAllowedEmails],
      },
      health: { ...this._health },
    }
  }

  configuredTarget(): TunnelTarget | null {
    const settings = this.config.tunnel
    if (settings.mode === 'named') {
      if (!settings.token.trim() || !settings.publicUrl.trim()) return null
      return {
        mode: 'named',
        public_url: settings.publicUrl.trim().replace(/\/+$/, ''),
        token: settings.token.trim(),
        allowed_emails: [],
      }
    }
    if (settings.mode === 'quick') {
      return {
        mode: 'quick',
        public_url: '',
        token: '',
        allowed_emails: [...settings.quickAllowedEmails],
      }
    }
    return null
  }

  async refreshBinary(force = false): Promise<{ found: boolean; path: string; version: string }> {
    const configured = this.config.tunnel.binary.trim()
    let resolvedPath: string
    let missingHint: string
    if (configured) {
      resolvedPath = existsSync(configured) ? configured : ''
      missingHint = configured
    } else {
      resolvedPath = this.whichImpl('cloudflared') ?? ''
      missingHint = 'cloudflared'
    }
    if (!resolvedPath) {
      this._binary = { found: false, path: missingHint, version: '' }
      this._binaryChecked = true
      return { ...this._binary }
    }
    if (!force && this._binaryChecked && this._binary.found && this._binary.path === resolvedPath) {
      return { ...this._binary }
    }
    const version = await this.probeBinaryImpl(resolvedPath)
    this._binary = {
      found: version !== null,
      path: resolvedPath,
      version: version ?? '',
    }
    this._binaryChecked = true
    return { ...this._binary }
  }

  private async ensureBinary(): Promise<void> {
    const info = await this.refreshBinary(true)
    if (info.found) return
    if (info.path && info.path !== 'cloudflared' && existsSync(info.path)) {
      throw new TunnelError(tr('tunnel.binary_not_executable', { path: info.path }))
    }
    throw new TunnelError(tr('tunnel.binary_missing', { path: info.path || 'cloudflared' }))
  }

  async startFromConfig(): Promise<void> {
    const target = this.configuredTarget()
    if (!target) return
    try {
      await this.start(target)
    } catch (err) {
      // non-fatal during startup
      log.warn('Cloudflare Tunnel not started:', err)
    }
  }

  async start(target: TunnelTarget): Promise<Record<string, unknown>> {
    if (
      this._target &&
      this._target.mode === target.mode &&
      this._target.public_url === target.public_url &&
      this._target.token === target.token &&
      (this._phase === 'starting' || this._phase === 'running')
    ) {
      return this.snapshot()
    }
    await this.stopInternal()
    this._target = target
    this._stopping = false
    this._generation += 1
    this._attempts = 0
    this._error = ''
    this._mintedUrl = ''
    this._connected = false
    const generation = this._generation
    void this.runGeneration(generation)
    return this.snapshot()
  }

  async connect(options: {
    mode: TunnelMode
    token?: string
    publicUrl?: string
    allowedEmails?: string[]
  }): Promise<Record<string, unknown>> {
    const emails = (options.allowedEmails ?? []).map((s) => String(s).trim()).filter(Boolean)
    const settings = this.config.tunnel
    let target: TunnelTarget
    if (options.mode === 'named') {
      const resolvedToken = (options.token ?? '').trim() || settings.token.trim()
      const resolvedUrl =
        (options.publicUrl ?? '').trim().replace(/\/+$/, '') ||
        settings.publicUrl.trim().replace(/\/+$/, '')
      if (!resolvedToken) {
        throw new TunnelError(tr('tunnel.named_token_required'))
      }
      if (!resolvedUrl) {
        throw new TunnelError(tr('tunnel.named_public_url_required'))
      }
      target = {
        mode: 'named',
        public_url: resolvedUrl,
        token: resolvedToken,
        allowed_emails: [],
      }
    } else if (options.mode === 'quick') {
      target = {
        mode: 'quick',
        public_url: '',
        token: '',
        allowed_emails: emails,
      }
    } else {
      throw new TunnelError(tr('tunnel.invalid_mode', { mode: options.mode }))
    }
    await this.ensureBinary()
    return this.start(target)
  }

  async reconnect(): Promise<Record<string, unknown>> {
    const target = this._target ?? this.configuredTarget()
    if (!target) {
      throw new TunnelError(tr('tunnel.not_configured'))
    }
    await this.stopInternal()
    return this.start(target)
  }

  async test(): Promise<Record<string, unknown>> {
    const url = this._url || this._target?.public_url || this.config.tunnel.publicUrl.trim()
    if (!url) {
      throw new TunnelError(tr('tunnel.no_url'))
    }
    const probe = await this.probeUrlImpl(url)
    return {
      url,
      reachable: probe.reachable,
      status: probe.status,
      latency_ms: probe.latencyMs,
    }
  }

  async stop(): Promise<void> {
    await this.stopInternal()
  }

  private async runGeneration(generation: number): Promise<void> {
    const target = this._target
    if (!target || generation !== this._generation || this._stopping) return
    this._phase = 'starting'
    try {
      await this.ensureBinary()
      if (generation !== this._generation || this._stopping) return
      const proc = this.spawnTarget(target, generation)
      const resolvedUrl =
        target.mode === 'quick' ? await this.awaitMintedUrl(generation) : target.public_url
      if (generation !== this._generation || this._stopping) return
      this._url = resolvedUrl
      const ready = await this.awaitReady(resolvedUrl, generation)
      if (generation !== this._generation || this._stopping) return
      if (!ready) {
        throw new TunnelError(tr('tunnel.url_timeout', { url: resolvedUrl }))
      }
      this._startedAt = new Date().toISOString().slice(0, 19)
      this._error = ''
      this._attempts = 0
      this._health = {
        last_probe_at: this._startedAt,
        failures: 0,
        latency_ms: this._health.latency_ms,
      }
      this._phase = 'running'
      this.startHealthLoop(resolvedUrl, generation)
      void proc
    } catch (err) {
      if (generation !== this._generation || this._stopping) return
      const message =
        err instanceof TunnelError
          ? err.message
          : this.failureDetail(err instanceof Error ? err.message : String(err))
      this.failGeneration(message, generation)
    }
  }

  private spawnTarget(target: TunnelTarget, generation: number): TunnelProcessHandle {
    const args = ['tunnel', '--no-autoupdate', '--protocol', this.config.tunnel.protocol]
    const env: Record<string, string | undefined> = { ...process.env }
    if (target.mode === 'quick') {
      args.push('--url', `http://127.0.0.1:${this.port}`)
      for (const email of target.allowed_emails) {
        args.push('--allowed-mail', email)
      }
    } else {
      args.push('run')
      env['TUNNEL_TOKEN'] = target.token
    }

    this._logTail = []
    this._mintedUrl = ''
    this._connected = false
    const proc = this.spawnImpl(this._binary.path, args, env)
    this._process = proc
    this.recordChild(proc, args)

    proc.onStderrLine((rawLine) => {
      if (generation !== this._generation || this._stopping) return
      const text = this.redact(rawLine.trim(), target)
      if (!text) return
      this._logTail.push(text)
      if (this._logTail.length > LOG_TAIL_LINES) {
        this._logTail = this._logTail.slice(-LOG_TAIL_LINES)
      }
      if (target.mode === 'quick' && !this._mintedUrl) {
        const minted = quickTunnelUrl(text)
        if (minted) {
          this._mintedUrl = minted
          const waiters = this._urlWaiters.splice(0)
          for (const w of waiters) w(minted)
        }
      }
      if (!this._connected && CONNECTED_LOG_PATTERN.test(text)) {
        this._connected = true
        const waiters = this._connectedWaiters.splice(0)
        for (const w of waiters) w()
      }
      log.debug(`cloudflared: ${text}`)
    })

    proc.onExit(() => {
      if (generation !== this._generation || this._stopping) return
      if (this._process === proc) {
        this._process = null
      }
      this.failGeneration(this.failureDetail(tr('tunnel.process_exited')), generation)
    })

    return proc
  }

  private awaitMintedUrl(generation: number): Promise<string> {
    if (this._mintedUrl) return Promise.resolve(this._mintedUrl)
    return new Promise<string>((resolve, reject) => {
      const onUrl = (url: string) => {
        clearTimeout(timer)
        resolve(url)
      }
      const timer = setTimeout(() => {
        this._urlWaiters = this._urlWaiters.filter((w) => w !== onUrl)
        if (generation !== this._generation || this._stopping) {
          reject(new TunnelError('stopped'))
        } else {
          reject(new TunnelError(this.failureDetail(tr('tunnel.url_timeout_short'))))
        }
      }, this.urlTimeoutMs)
      timer.unref?.()
      this._urlWaiters.push(onUrl)
    })
  }

  private async awaitReady(url: string, generation: number): Promise<boolean> {
    const deadline = Date.now() + this.readyTimeoutMs
    while (Date.now() < deadline) {
      if (generation !== this._generation || this._stopping) return false
      if (this._connected) return true
      const probe = await this.probeUrlImpl(url)
      this._health.latency_ms = probe.latencyMs
      if (probe.reachable) return true
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(t)
          resolve()
        }
        const t = setTimeout(finish, 1000)
        t.unref?.()
        this._connectedWaiters.push(finish)
      })
      if (this._connected) return true
    }
    return this._connected
  }

  private startHealthLoop(url: string, generation: number): void {
    this.stopHealthLoop()
    this._healthTimer = setInterval(() => {
      if (this._stopping || generation !== this._generation || this._url !== url) {
        this.stopHealthLoop()
        return
      }
      void (async () => {
        const probe = await this.probeUrlImpl(url)
        if (this._stopping || generation !== this._generation || this._url !== url) return
        this._health.last_probe_at = new Date().toISOString().slice(0, 19)
        this._health.latency_ms = probe.latencyMs
        if (probe.reachable) {
          this._health.failures = 0
          return
        }
        this._health.failures += 1
        if (this._health.failures >= HEALTH_FAILURE_LIMIT) {
          this.failGeneration(this.failureDetail(tr('tunnel.unhealthy', { url })), generation)
        }
      })()
    }, this.healthIntervalMs)
    this._healthTimer.unref?.()
  }

  private stopHealthLoop(): void {
    if (this._healthTimer) {
      clearInterval(this._healthTimer)
      this._healthTimer = null
    }
  }

  private failGeneration(message: string, generation: number): void {
    if (this._stopping || generation !== this._generation || this._phase === 'failed') return
    this._error = message
    this._url = ''
    this._health.failures = 0
    this.stopHealthLoop()
    this.terminateProcess()
    this._phase = 'failed'
    this._attempts += 1
    const delayMs = Math.min(RESTART_BASE_MS * 2 ** Math.max(0, this._attempts - 1), RESTART_MAX_MS)
    log.warn(
      `Cloudflare Tunnel failed (attempt ${this._attempts}); retrying in ${Math.round(delayMs / 1000)}s: ${message}`,
    )
    if (this._restartTimer) clearTimeout(this._restartTimer)
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null
      if (!this._stopping && generation === this._generation) {
        void this.runGeneration(generation)
      }
    }, delayMs)
    this._restartTimer.unref?.()
  }

  private terminateProcess(): void {
    const proc = this._process
    this._process = null
    if (proc) {
      proc.kill('SIGTERM')
      const killTimer = setTimeout(() => {
        proc.kill('SIGKILL')
      }, TERMINATE_TIMEOUT_MS)
      killTimer.unref?.()
    }
  }

  private async stopInternal(): Promise<void> {
    this._stopping = true
    this._generation += 1
    this.stopHealthLoop()
    if (this._restartTimer) {
      clearTimeout(this._restartTimer)
      this._restartTimer = null
    }
    this._urlWaiters = []
    this._connectedWaiters = []
    this.terminateProcess()
    this.clearRecord()
    this._target = null
    this._url = ''
    this._error = ''
    this._startedAt = ''
    this._attempts = 0
    this._health = { last_probe_at: '', failures: 0, latency_ms: 0 }
    this._phase = 'stopped'
  }

  private recordChild(proc: TunnelProcessHandle, argv: string[]): void {
    if (!proc.pid) return
    try {
      mkdirSync(path.dirname(this.recordPath), { recursive: true })
      writeFileSync(
        this.recordPath,
        JSON.stringify({ pid: proc.pid, created_at: Date.now(), argv }),
        'utf8',
      )
    } catch {
      // ignore disk errors
    }
  }

  private clearRecord(): void {
    for (const recordPath of [this.recordPath, ...this.legacyRecordPaths]) {
      try {
        if (existsSync(recordPath)) unlinkSync(recordPath)
      } catch {
        // ignore
      }
    }
  }

  private failureDetail(base: string): string {
    const tail = this._logTail[this._logTail.length - 1] ?? ''
    if (tail.includes('flag provided but not defined')) {
      return tr('tunnel.binary_outdated')
    }
    return tail ? `${base} · ${tail}` : base
  }

  private redact(text: string, target: TunnelTarget): string {
    if (target.token && text.includes(target.token)) {
      return text.split(target.token).join('***')
    }
    return text
  }
}
